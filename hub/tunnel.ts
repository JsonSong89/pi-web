import type http from "node:http";
import WebSocket, { type RawData } from "ws";
import {
  decodeFrame,
  decodeJsonPayload,
  decodePingTimestamp,
  decodeRstReason,
  decodeWindowUpdate,
  encodeFrame,
  encodeJsonFrame,
  encodePing,
  encodePong,
  encodeRstFrame,
  encodeWindowUpdate,
  FrameType,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  INITIAL_STREAM_WINDOW,
  MAX_CHUNK_BYTES,
  sanitizeHeaders,
  splitChunks,
  StreamSendWindow,
  type RequestHeadPayload,
  type ResponseHeadPayload,
  type WireHeaders,
} from "../relay/protocol.ts";
import type { HubTunnelHandle } from "./registry.ts";

export interface TunnelRequestOptions {
  method: string;
  url: string;
  headers?: WireHeaders;
  body?: Buffer | string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TunnelResponse {
  status: number;
  statusMessage?: string;
  headers: WireHeaders;
  body: Buffer;
}

export interface TunnelSseOptions {
  url: string;
  headers?: WireHeaders;
  signal?: AbortSignal;
  onEvent: (data: string) => void;
  onError?: (error: Error) => void;
  onEnd?: () => void;
}

export interface TunnelSseHandle {
  close(): void;
}

export interface HubTunnelSessionOptions {
  agentId: string;
  ws: WebSocket;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  onRtt?: (rttMs: number) => void;
  onClose?: () => void;
}

export interface ForwardHttpOptions {
  /** Override request path/query forwarded to the remote node (e.g. stripped `__agent`). */
  rewrittenUrl?: string;
  /** Inspect small JSON responses (e.g. `/api/files/*`) for HTML preview tokens. */
  captureHtmlPreviewTokens?: (token: string) => void;
}

interface HubHttpStream {
  kind: "http";
  streamId: number;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  sendWindow: StreamSendWindow;
  recvConsumed: number;
  responseHeadReceived: boolean;
  closed: boolean;
  reqSendChain: Promise<void>;
  /** Small JSON capture buffer for extracting `/api/html-preview/<token>/` grants. */
  previewScanChunks: Buffer[] | null;
  previewScanBytes: number;
  onHtmlPreviewToken?: (token: string) => void;
  cleanupClientListeners: () => void;
}

interface HubInternalStream {
  kind: "internal";
  streamId: number;
  sendWindow: StreamSendWindow;
  recvConsumed: number;
  closed: boolean;
  onHead: (head: ResponseHeadPayload) => void;
  onData: (chunk: Buffer) => void;
  onEnd: () => void;
  onError: (error: Error) => void;
  cleanupAbort?: () => void;
}

type HubStream = HubHttpStream | HubInternalStream;

const CREDIT_REFILL_THRESHOLD = Math.floor(INITIAL_STREAM_WINDOW / 2);
const MAX_PREVIEW_SCAN_BYTES = 64 * 1024;
const HTML_PREVIEW_TOKEN_RE = /\/api\/html-preview\/([A-Za-z0-9_-]{8,128})\//g;

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export class HubTunnelSession implements HubTunnelHandle {
  readonly agentId: string;
  private readonly ws: WebSocket;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onRtt?: (rttMs: number) => void;
  private readonly onClose?: () => void;

  private nextStreamId = 1;
  private closed = false;
  private lastActivityAt = Date.now();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly streams = new Map<number, HubStream>();

  constructor(options: HubTunnelSessionOptions) {
    this.agentId = options.agentId;
    this.ws = options.ws;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.onRtt = options.onRtt;
    this.onClose = options.onClose;

    this.ws.on("message", (data, isBinary) => {
      this.lastActivityAt = Date.now();
      if (!isBinary) return;
      try {
        const frame = decodeFrame(rawDataToBuffer(data));
        this.handleFrame(frame.streamId, frame.type, frame.payload);
      } catch (error) {
        console.warn(`[pi-hub:${this.agentId}] malformed frame:`, error instanceof Error ? error.message : error);
      }
    });

    this.ws.on("close", () => this.handleSocketClosed());
    this.ws.on("error", () => this.handleSocketClosed());

    this.startHeartbeat();
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    this.failAllStreams(reason || "tunnel closed");
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(code, reason);
      }
    } catch {
      try { this.ws.terminate(); } catch { /* ignore */ }
    }
    this.onClose?.();
  }

  forwardHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    options: ForwardHttpOptions = {},
  ): void {
    if (!this.isOpen()) {
      this.writeUnavailable(res, "Agent tunnel is offline");
      return;
    }

    const streamId = this.allocateStreamId();
    const targetUrl = options.rewrittenUrl ?? req.url ?? "/";
    const reqHead: RequestHeadPayload = {
      method: req.method ?? "GET",
      url: targetUrl,
      headers: sanitizeHeaders(req.headers, new Set(["x-pi-agent"])),
    };

    const onClientAbort = () => {
      const current = this.streams.get(streamId);
      if (current && !current.closed) {
        this.finishStream(current, true, "browser disconnected");
      }
    };
    const onResponseClose = () => {
      if (!res.writableEnded) onClientAbort();
    };
    req.once("aborted", onClientAbort);
    res.once("close", onResponseClose);

    const stream: HubHttpStream = {
      kind: "http",
      streamId,
      req,
      res,
      sendWindow: new StreamSendWindow(INITIAL_STREAM_WINDOW),
      recvConsumed: 0,
      responseHeadReceived: false,
      closed: false,
      reqSendChain: Promise.resolve(),
      previewScanChunks: null,
      previewScanBytes: 0,
      onHtmlPreviewToken: options.captureHtmlPreviewTokens,
      cleanupClientListeners: () => {
        req.removeListener("aborted", onClientAbort);
        res.removeListener("close", onResponseClose);
      },
    };
    this.streams.set(streamId, stream);

    if (!this.sendRaw(encodeJsonFrame(streamId, FrameType.REQ_HEAD, reqHead))) {
      this.finishStream(stream, false, "tunnel send failed");
      this.writeUnavailable(res, "Agent tunnel disconnected");
      return;
    }

    req.on("data", (chunk: Buffer | string) => {
      if (stream.closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;

      req.pause();
      stream.reqSendChain = stream.reqSendChain.then(async () => {
        for (const part of splitChunks(buf, MAX_CHUNK_BYTES)) {
          if (stream.closed) return;
          const granted = await stream.sendWindow.waitForCredit(part.length);
          if (!granted || stream.closed) return;
          if (!this.sendRaw(encodeFrame(streamId, FrameType.REQ_BODY, part))) {
            this.finishStream(stream, false, "tunnel send failed");
            return;
          }
        }
        if (!stream.closed && !req.destroyed) req.resume();
      });
    });

    req.on("end", () => {
      stream.reqSendChain = stream.reqSendChain.then(() => {
        if (stream.closed) return;
        this.sendRaw(encodeFrame(streamId, FrameType.REQ_END));
      });
    });

    req.on("error", (err) => {
      if (!stream.closed) {
        this.finishStream(stream, true, err.message);
      }
    });
  }

  /**
   * Perform a programmatic HTTP request through the agent's multiplexed tunnel
   * (used by the Phase 2 Hub delegation orchestrator).
   */
  request(options: TunnelRequestOptions): Promise<TunnelResponse> {
    if (!this.isOpen()) {
      return Promise.reject(new Error(`Agent "${this.agentId}" tunnel is offline`));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error("Request aborted"));
    }

    return new Promise<TunnelResponse>((resolve, reject) => {
      const streamId = this.allocateStreamId();
      const bodyBuf = options.body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, "utf8");

      const headers: WireHeaders = { ...(options.headers ?? {}) };
      if (bodyBuf.length > 0 && !headers["content-length"]) {
        headers["content-length"] = String(bodyBuf.length);
      }

      let head: ResponseHeadPayload | null = null;
      const chunks: Buffer[] = [];
      let timer: ReturnType<typeof setTimeout> | null = null;

      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const onAbort = () => {
        clearTimer();
        this.finishStream(stream, true, "request aborted");
        reject(new Error("Request aborted"));
      };

      const stream: HubInternalStream = {
        kind: "internal",
        streamId,
        sendWindow: new StreamSendWindow(INITIAL_STREAM_WINDOW),
        recvConsumed: 0,
        closed: false,
        onHead: (h) => { head = h; },
        onData: (chunk) => { chunks.push(Buffer.from(chunk)); },
        onEnd: () => {
          clearTimer();
          resolve({
            status: head?.status ?? 502,
            statusMessage: head?.statusMessage,
            headers: head?.headers ?? {},
            body: Buffer.concat(chunks),
          });
        },
        onError: (error) => {
          clearTimer();
          reject(error);
        },
        cleanupAbort: () => {
          options.signal?.removeEventListener("abort", onAbort);
        },
      };

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.finishStream(stream, true, "request timeout");
          reject(new Error(`Tunnel request timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
        timer.unref?.();
      }

      this.streams.set(streamId, stream);
      const reqHead: RequestHeadPayload = {
        method: options.method,
        url: options.url,
        headers,
      };
      if (!this.sendRaw(encodeJsonFrame(streamId, FrameType.REQ_HEAD, reqHead))) {
        this.finishStream(stream, false, "tunnel send failed");
        clearTimer();
        reject(new Error(`Agent "${this.agentId}" tunnel disconnected`));
        return;
      }

      void (async () => {
        for (const part of splitChunks(bodyBuf, MAX_CHUNK_BYTES)) {
          if (stream.closed) return;
          const granted = await stream.sendWindow.waitForCredit(part.length);
          if (!granted || stream.closed) return;
          if (!this.sendRaw(encodeFrame(streamId, FrameType.REQ_BODY, part))) {
            this.finishStream(stream, false, "tunnel send failed");
            clearTimer();
            reject(new Error(`Agent "${this.agentId}" tunnel disconnected`));
            return;
          }
        }
        if (!stream.closed) {
          this.sendRaw(encodeFrame(streamId, FrameType.REQ_END));
        }
      })();
    });
  }

  /**
   * Open an internal SSE stream over the agent's tunnel and deliver parsed `data:` payloads.
   */
  streamSse(options: TunnelSseOptions): TunnelSseHandle {
    if (!this.isOpen()) {
      queueMicrotask(() => options.onError?.(new Error(`Agent "${this.agentId}" tunnel is offline`)));
      return { close: () => {} };
    }

    const streamId = this.allocateStreamId();
    let buffer = "";
    let eventLines: string[] = [];

    const flushEvent = () => {
      if (eventLines.length === 0) return;
      const data = eventLines.join("\n");
      eventLines = [];
      options.onEvent(data);
    };

    const parseChunk = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (line === "") {
          flushEvent();
        } else if (line.startsWith("data:")) {
          eventLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
        }
        newlineIdx = buffer.indexOf("\n");
      }
    };

    const onAbort = () => {
      this.finishStream(stream, true, "sse client aborted");
    };

    const stream: HubInternalStream = {
      kind: "internal",
      streamId,
      sendWindow: new StreamSendWindow(INITIAL_STREAM_WINDOW),
      recvConsumed: 0,
      closed: false,
      onHead: (head) => {
        if (head.status >= 400) {
          this.finishStream(stream, true, `HTTP ${head.status}`);
          options.onError?.(new Error(`SSE stream refused with HTTP ${head.status}`));
        }
      },
      onData: parseChunk,
      onEnd: () => {
        flushEvent();
        options.onEnd?.();
      },
      onError: (error) => {
        options.onError?.(error);
      },
      cleanupAbort: () => {
        options.signal?.removeEventListener("abort", onAbort);
      },
    };

    if (options.signal) {
      if (options.signal.aborted) {
        return { close: () => {} };
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    this.streams.set(streamId, stream);
    const reqHead: RequestHeadPayload = {
      method: "GET",
      url: options.url,
      headers: {
        accept: "text/event-stream",
        ...(options.headers ?? {}),
      },
    };
    if (!this.sendRaw(encodeJsonFrame(streamId, FrameType.REQ_HEAD, reqHead))) {
      this.finishStream(stream, false, "tunnel send failed");
      queueMicrotask(() => options.onError?.(new Error(`Agent "${this.agentId}" tunnel disconnected`)));
      return { close: () => {} };
    }
    this.sendRaw(encodeFrame(streamId, FrameType.REQ_END));

    return {
      close: () => {
        this.finishStream(stream, true, "sse closed");
      },
    };
  }

  private allocateStreamId(): number {
    const id = this.nextStreamId;
    this.nextStreamId = this.nextStreamId >= 0xfffffffe ? 1 : this.nextStreamId + 1;
    return id;
  }

  private sendRaw(frame: Buffer): boolean {
    if (!this.isOpen()) return false;
    try {
      this.ws.send(frame, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen()) return;
      if (Date.now() - this.lastActivityAt > this.heartbeatTimeoutMs) {
        console.warn(`[pi-hub:${this.agentId}] tunnel heartbeat timed out; disconnecting.`);
        this.ws.terminate();
        return;
      }
      this.sendRaw(encodePing(Date.now()));
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleSocketClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    this.failAllStreams("agent tunnel closed");
    this.onClose?.();
  }

  private handleFrame(streamId: number, type: number, payload: Buffer): void {
    if (type === FrameType.PING) {
      this.sendRaw(encodePong(payload));
      return;
    }
    if (type === FrameType.PONG) {
      const sentAt = decodePingTimestamp(payload);
      if (sentAt > 0) this.onRtt?.(Math.max(0, Date.now() - sentAt));
      return;
    }

    const stream = this.streams.get(streamId);
    if (!stream || stream.closed) return;

    if (type === FrameType.WINDOW_UPDATE) {
      stream.sendWindow.credit(decodeWindowUpdate(payload));
      return;
    }

    if (type === FrameType.RES_HEAD) {
      const head = decodeJsonPayload<ResponseHeadPayload>(payload);
      if (stream.kind === "internal") {
        stream.onHead(head);
        return;
      }

      stream.responseHeadReceived = true;
      const headers = sanitizeHeaders(head.headers);
      const contentType = Array.isArray(headers["content-type"])
        ? headers["content-type"][0]
        : headers["content-type"];

      // Capture small JSON replies on `/api/files/*` so the Hub learns
      // `/api/html-preview/<token>/` ownership for cookie-less sandboxed iframes.
      if (
        stream.onHtmlPreviewToken
        && (stream.req.url ?? "").startsWith("/api/files/")
        && typeof contentType === "string"
        && contentType.toLowerCase().includes("application/json")
      ) {
        stream.previewScanChunks = [];
      }

      if (!stream.res.headersSent) {
        stream.res.writeHead(head.status, head.statusMessage, headers);
        if (typeof contentType === "string" && contentType.toLowerCase().includes("text/event-stream")) {
          stream.res.flushHeaders();
        }
      }
      return;
    }

    if (type === FrameType.RES_BODY) {
      if (payload.length > 0) {
        if (stream.kind === "internal") {
          stream.onData(payload);
        } else {
          if (stream.previewScanChunks) {
            if (stream.previewScanBytes + payload.length <= MAX_PREVIEW_SCAN_BYTES) {
              stream.previewScanChunks.push(Buffer.from(payload));
              stream.previewScanBytes += payload.length;
            } else {
              stream.previewScanChunks = null;
            }
          }

          if (!stream.res.destroyed && !stream.res.writableEnded) {
            stream.res.write(payload);
          }
        }
        stream.recvConsumed += payload.length;
        if (stream.recvConsumed >= CREDIT_REFILL_THRESHOLD) {
          const credit = stream.recvConsumed;
          stream.recvConsumed = 0;
          this.sendRaw(encodeWindowUpdate(streamId, credit));
        }
      }
      return;
    }

    if (type === FrameType.RES_END) {
      if (stream.kind === "internal") {
        this.finishStream(stream, false, "");
        stream.onEnd();
        return;
      }
      if (stream.previewScanChunks && stream.onHtmlPreviewToken) {
        const text = Buffer.concat(stream.previewScanChunks).toString("utf8");
        HTML_PREVIEW_TOKEN_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = HTML_PREVIEW_TOKEN_RE.exec(text)) !== null) {
          stream.onHtmlPreviewToken(match[1]);
        }
      }
      this.finishStream(stream, false, "");
      if (!stream.res.destroyed && !stream.res.writableEnded) {
        stream.res.end();
      }
      return;
    }

    if (type === FrameType.RST_STREAM) {
      const reason = decodeRstReason(payload) || "stream reset by agent";
      if (stream.kind === "internal") {
        this.finishStream(stream, false, reason);
        stream.onError(new Error(reason));
        return;
      }
      const hadHead = stream.responseHeadReceived;
      this.finishStream(stream, false, reason);
      if (!hadHead && !stream.res.headersSent) {
        this.writeUnavailable(stream.res, reason, 502);
      } else if (!stream.res.destroyed && !stream.res.writableEnded) {
        stream.res.destroy();
      }
    }
  }

  private finishStream(stream: HubStream, notifyRemote: boolean, reason: string): void {
    if (stream.closed) return;
    stream.closed = true;
    stream.sendWindow.close();
    if (stream.kind === "http") stream.cleanupClientListeners();
    else stream.cleanupAbort?.();
    this.streams.delete(stream.streamId);
    if (notifyRemote) {
      this.sendRaw(encodeRstFrame(stream.streamId, reason));
    }
  }

  private failAllStreams(reason: string): void {
    for (const stream of Array.from(this.streams.values())) {
      if (stream.kind === "internal") {
        this.finishStream(stream, false, reason);
        stream.onError(new Error(reason));
        continue;
      }
      const hadHead = stream.responseHeadReceived;
      this.finishStream(stream, false, reason);
      if (!hadHead && !stream.res.headersSent) {
        this.writeUnavailable(stream.res, reason, 503);
      } else if (!stream.res.destroyed && !stream.res.writableEnded) {
        stream.res.destroy();
      }
    }
  }

  private writeUnavailable(res: http.ServerResponse, message: string, status = 503): void {
    if (res.headersSent || res.destroyed) return;
    const body = JSON.stringify({
      error: message,
      code: "hub_agent_offline",
      agentId: this.agentId,
    });
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
  }
}
