import http from "node:http";
import https from "node:https";
import os from "node:os";
import WebSocket, { type RawData } from "ws";
import {
  decodeFrame,
  decodeJsonPayload,
  decodeRstReason,
  decodeWindowUpdate,
  encodeFrame,
  encodeJsonFrame,
  encodePong,
  encodeRstFrame,
  encodeWindowUpdate,
  FrameType,
  HEARTBEAT_TIMEOUT_MS,
  INITIAL_STREAM_WINDOW,
  isValidAgentId,
  MAX_CHUNK_BYTES,
  normalizeAgentId,
  sanitizeHeaders,
  splitChunks,
  StreamSendWindow,
  type AgentHandshakeMeta,
  type RequestHeadPayload,
  type ResponseHeadPayload,
} from "./protocol.ts";

export type RelayConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "stopped" | "auth_failed";

export interface RelayClientOptions {
  hubUrl: string;
  agentId: string;
  token: string;
  targetUrl?: string;
  /** Optional Basic auth password for a password-protected local target (e.g. VPS self-registration). */
  targetPassword?: string;
  meta?: Partial<Omit<AgentHandshakeMeta, "agentId">>;
  reconnect?: boolean;
  minReconnectMs?: number;
  maxReconnectMs?: number;
  heartbeatTimeoutMs?: number;
  onStateChange?: (state: RelayConnectionState, detail?: string) => void;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

interface LocalStream {
  streamId: number;
  req: http.ClientRequest;
  res: http.IncomingMessage | null;
  responseHeadSent: boolean;
  sendWindow: StreamSendWindow;
  recvConsumed: number;
  closed: boolean;
  /** Serializes chunk writes from `res` so order is strictly preserved during flow-control pauses. */
  sendChain: Promise<void>;
}

// Headers stripped before forwarding to the local loopback pi-web so its
// request-security / web-auth middleware treats tunnelled requests as trusted
// local loopback calls (browser auth & origin checks are enforced at the Hub).
const STRIP_FORWARD_REQUEST_HEADERS = new Set([
  "host",
  "origin",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
  "referer",
  "cookie",
  "authorization",
  "x-pi-agent",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

const CREDIT_REFILL_THRESHOLD = Math.floor(INITIAL_STREAM_WINDOW / 2);

/** Close codes emitted by the Hub when reconnecting would be futile. */
export const TUNNEL_CLOSE_UNAUTHORIZED = 4001;
export const TUNNEL_CLOSE_FORBIDDEN = 4003;
export const TUNNEL_CLOSE_REPLACED = 4009;

export function buildTunnelWebSocketUrl(hubUrl: string, meta: AgentHandshakeMeta): string {
  let normalized = hubUrl.trim();
  if (/^http:\/\//i.test(normalized)) normalized = `ws://${normalized.slice(7)}`;
  else if (/^https:\/\//i.test(normalized)) normalized = `wss://${normalized.slice(8)}`;
  else if (!/^wss?:\/\//i.test(normalized)) normalized = `wss://${normalized}`;

  const parsed = new URL(normalized);
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/_hub/tunnel";
  }
  parsed.searchParams.set("agent", meta.agentId);
  if (meta.hostname) parsed.searchParams.set("hostname", meta.hostname);
  if (meta.platform) parsed.searchParams.set("platform", meta.platform);
  if (meta.piWebVersion) parsed.searchParams.set("piWebVersion", meta.piWebVersion);
  if (meta.piVersion) parsed.searchParams.set("piVersion", meta.piVersion);
  return parsed.toString();
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export class RelayClient {
  private readonly agentId: string;
  private readonly token: string;
  private readonly targetUrl: URL;
  private readonly targetAuthorization: string | null;
  private readonly wsUrl: string;
  private readonly reconnectEnabled: boolean;
  private readonly minReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onStateChange?: (state: RelayConnectionState, detail?: string) => void;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;

  private ws: WebSocket | null = null;
  private state: RelayConnectionState = "idle";
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivityAt = 0;
  private readonly streams = new Map<number, LocalStream>();
  private connectWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(options: RelayClientOptions) {
    const agentId = normalizeAgentId(options.agentId);
    if (!isValidAgentId(agentId)) {
      throw new Error(`Invalid agent ID "${options.agentId}". Use lowercase letters, digits, "-" or "_" (1-48 chars).`);
    }
    if (!options.token?.trim()) {
      throw new Error("Relay token is required.");
    }
    this.agentId = agentId;
    this.token = options.token.trim();
    this.targetUrl = new URL(options.targetUrl ?? "http://127.0.0.1:30141");
    this.targetAuthorization = options.targetPassword
      ? `Basic ${Buffer.from(`pi:${options.targetPassword}`, "utf8").toString("base64")}`
      : null;
    this.reconnectEnabled = options.reconnect ?? true;
    this.minReconnectMs = options.minReconnectMs ?? 1_000;
    this.maxReconnectMs = options.maxReconnectMs ?? 30_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.onStateChange = options.onStateChange;
    this.logger = options.logger ?? console;

    this.wsUrl = buildTunnelWebSocketUrl(options.hubUrl, {
      agentId: this.agentId,
      hostname: options.meta?.hostname ?? os.hostname(),
      platform: options.meta?.platform ?? process.platform,
      piWebVersion: options.meta?.piWebVersion,
      piVersion: options.meta?.piVersion,
    });
  }

  getState(): RelayConnectionState {
    return this.state;
  }

  start(): void {
    if (this.state !== "idle" && this.state !== "stopped") return;
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.connect();
  }

  waitUntilConnected(timeoutMs = 15_000): Promise<void> {
    if (this.state === "connected") return Promise.resolve();
    if (this.stopped || this.state === "auth_failed") {
      return Promise.reject(new Error(`Relay cannot connect in state: ${this.state}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connectWaiters = this.connectWaiters.filter((w) => w !== waiter);
        reject(new Error(`Timed out waiting for relay "${this.agentId}" to connect`));
      }, timeoutMs);
      timer.unref?.();
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.connectWaiters.push(waiter);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.abortAllStreams("relay stopped");
    const socket = this.ws;
    this.ws = null;
    this.setState("stopped");
    this.rejectConnectWaiters(new Error("Relay stopped"));
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          socket.terminate();
          resolve();
        }, 1_500);
        timer.unref?.();
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          socket.close(1000, "relay shutting down");
        } catch {
          socket.terminate();
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  private setState(next: RelayConnectionState, detail?: string): void {
    this.state = next;
    this.onStateChange?.(next, detail);
  }

  private resolveConnectWaiters(): void {
    const waiters = this.connectWaiters;
    this.connectWaiters = [];
    for (const w of waiters) w.resolve();
  }

  private rejectConnectWaiters(error: Error): void {
    const waiters = this.connectWaiters;
    this.connectWaiters = [];
    for (const w of waiters) w.reject(error);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setState(this.reconnectAttempt === 0 ? "connecting" : "reconnecting");

    const ws = new WebSocket(this.wsUrl, {
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      perMessageDeflate: false,
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.lastActivityAt = Date.now();
      this.setState("connected");
      this.resolveConnectWaiters();
      this.startWatchdog(ws);
    });

    ws.on("message", (data, isBinary) => {
      if (this.ws !== ws) return;
      this.lastActivityAt = Date.now();
      if (!isBinary) return;
      try {
        const frame = decodeFrame(rawDataToBuffer(data));
        this.handleFrame(frame.streamId, frame.type, frame.payload);
      } catch (error) {
        this.logger.warn(`[pi-relay:${this.agentId}] malformed tunnel frame:`, error instanceof Error ? error.message : error);
      }
    });

    ws.on("error", (error) => {
      if (this.ws !== ws) return;
      this.logger.warn(`[pi-relay:${this.agentId}] tunnel error: ${error.message}`);
    });

    ws.on("close", (code, reasonBuf) => {
      if (this.ws !== ws) return;
      const reason = reasonBuf.toString("utf8");
      this.ws = null;
      this.clearTimers();
      this.abortAllStreams(`tunnel closed (${code})`);

      if (this.stopped) return;
      if (code === TUNNEL_CLOSE_UNAUTHORIZED || code === TUNNEL_CLOSE_FORBIDDEN) {
        const detail = reason || `authentication rejected (${code})`;
        this.setState("auth_failed", detail);
        this.rejectConnectWaiters(new Error(`Hub rejected relay credentials: ${detail}`));
        this.logger.error(`[pi-relay:${this.agentId}] ${detail}; stopping reconnect.`);
        return;
      }

      if (!this.reconnectEnabled) {
        this.setState("stopped", reason);
        this.rejectConnectWaiters(new Error(`Tunnel closed (${code}): ${reason}`));
        return;
      }

      this.scheduleReconnect(code, reason);
    });
  }

  private startWatchdog(ws: WebSocket): void {
    const intervalMs = Math.max(2_000, Math.floor(this.heartbeatTimeoutMs / 3));
    this.watchdogTimer = setInterval(() => {
      if (this.ws !== ws) return;
      if (Date.now() - this.lastActivityAt > this.heartbeatTimeoutMs) {
        this.logger.warn(`[pi-relay:${this.agentId}] heartbeat timeout; reconnecting tunnel.`);
        ws.terminate();
      }
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  private scheduleReconnect(code: number, reason: string): void {
    this.reconnectAttempt += 1;
    const baseDelay = Math.min(this.maxReconnectMs, this.minReconnectMs * Math.pow(2, Math.min(this.reconnectAttempt - 1, 6)));
    const jitter = Math.floor(Math.random() * Math.min(1_000, baseDelay * 0.25));
    const delayMs = baseDelay + jitter;
    this.setState("reconnecting", `closed (${code}${reason ? `: ${reason}` : ""}), retrying in ${delayMs}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    // Do NOT unref(): in standalone `pi-relay` mode there is no child process,
    // so this timer must keep the Node event loop alive until reconnect runs.
    // `stop()` explicitly clears `reconnectTimer` for clean shutdown.
  }

  private sendRaw(frame: Buffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(frame, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  private handleFrame(streamId: number, type: number, payload: Buffer): void {
    if (type === FrameType.PING) {
      this.sendRaw(encodePong(payload));
      return;
    }
    if (type === FrameType.PONG) {
      return;
    }
    if (type === FrameType.REQ_HEAD) {
      this.openLocalStream(streamId, decodeJsonPayload<RequestHeadPayload>(payload));
      return;
    }

    const stream = this.streams.get(streamId);
    if (!stream || stream.closed) return;

    if (type === FrameType.REQ_BODY) {
      if (payload.length > 0) {
        stream.req.write(payload);
        stream.recvConsumed += payload.length;
        if (stream.recvConsumed >= CREDIT_REFILL_THRESHOLD) {
          const credit = stream.recvConsumed;
          stream.recvConsumed = 0;
          this.sendRaw(encodeWindowUpdate(streamId, credit));
        }
      }
      return;
    }

    if (type === FrameType.REQ_END) {
      stream.req.end();
      return;
    }

    if (type === FrameType.WINDOW_UPDATE) {
      stream.sendWindow.credit(decodeWindowUpdate(payload));
      return;
    }

    if (type === FrameType.RST_STREAM) {
      const reason = decodeRstReason(payload);
      this.destroyLocalStream(stream, false, reason || "reset by hub");
    }
  }

  private openLocalStream(streamId: number, head: RequestHeadPayload): void {
    const forwardHeaders = sanitizeHeaders(head.headers, STRIP_FORWARD_REQUEST_HEADERS);
    forwardHeaders.host = this.targetUrl.host;
    if (this.targetAuthorization) {
      forwardHeaders.authorization = this.targetAuthorization;
    }

    const isHttps = this.targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const targetPath = head.url.startsWith("/") ? head.url : `/${head.url}`;

    const req = transport.request({
      protocol: this.targetUrl.protocol,
      hostname: this.targetUrl.hostname,
      port: this.targetUrl.port || (isHttps ? 443 : 80),
      method: head.method,
      path: targetPath,
      headers: forwardHeaders,
    });

    const stream: LocalStream = {
      streamId,
      req,
      res: null,
      responseHeadSent: false,
      sendWindow: new StreamSendWindow(INITIAL_STREAM_WINDOW),
      recvConsumed: 0,
      closed: false,
      sendChain: Promise.resolve(),
    };
    this.streams.set(streamId, stream);

    req.on("response", (res) => {
      if (stream.closed) {
        res.destroy();
        return;
      }
      stream.res = res;
      stream.responseHeadSent = true;

      const resHead: ResponseHeadPayload = {
        status: res.statusCode ?? 502,
        statusMessage: res.statusMessage,
        headers: sanitizeHeaders(res.headers),
      };
      if (!this.sendRaw(encodeJsonFrame(streamId, FrameType.RES_HEAD, resHead))) {
        this.destroyLocalStream(stream, false, "tunnel disconnected");
        return;
      }

      res.on("data", (chunk: Buffer | string) => {
        if (stream.closed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) return;

        // Pause the upstream socket while our send window drains so large
        // downloads apply backpressure without buffering unbounded RAM.
        res.pause();
        stream.sendChain = stream.sendChain.then(async () => {
          for (const part of splitChunks(buf, MAX_CHUNK_BYTES)) {
            if (stream.closed) return;
            const granted = await stream.sendWindow.waitForCredit(part.length);
            if (!granted || stream.closed) return;
            if (!this.sendRaw(encodeFrame(streamId, FrameType.RES_BODY, part))) {
              this.destroyLocalStream(stream, false, "tunnel disconnected");
              return;
            }
          }
          if (!stream.closed && !res.destroyed) res.resume();
        });
      });

      res.on("end", () => {
        stream.sendChain = stream.sendChain.then(() => {
          if (stream.closed) return;
          stream.closed = true;
          stream.sendWindow.close();
          this.streams.delete(streamId);
          this.sendRaw(encodeFrame(streamId, FrameType.RES_END));
        });
      });

      res.on("aborted", () => {
        if (!stream.closed) {
          this.destroyLocalStream(stream, true, "upstream response aborted");
        }
      });

      res.on("error", (err) => {
        if (!stream.closed) {
          this.destroyLocalStream(stream, true, err.message);
        }
      });
    });

    req.on("error", (err) => {
      if (stream.closed) return;
      if (!stream.responseHeadSent) {
        stream.responseHeadSent = true;
        const body = Buffer.from(JSON.stringify({
          error: "Local pi-web server unreachable",
          code: "relay_upstream_unreachable",
          detail: err.message,
        }), "utf8");
        const resHead: ResponseHeadPayload = {
          status: 502,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(body.length),
            "cache-control": "no-store",
          },
        };
        this.sendRaw(encodeJsonFrame(streamId, FrameType.RES_HEAD, resHead));
        this.sendRaw(encodeFrame(streamId, FrameType.RES_BODY, body));
        this.sendRaw(encodeFrame(streamId, FrameType.RES_END));
        this.destroyLocalStream(stream, false, err.message);
        return;
      }
      this.destroyLocalStream(stream, true, err.message);
    });
  }

  private destroyLocalStream(stream: LocalStream, notifyHub: boolean, reason: string): void {
    if (stream.closed) return;
    stream.closed = true;
    stream.sendWindow.close();
    this.streams.delete(stream.streamId);
    try { stream.req.destroy(); } catch { /* ignore */ }
    try { stream.res?.destroy(); } catch { /* ignore */ }
    if (notifyHub) {
      this.sendRaw(encodeRstFrame(stream.streamId, reason));
    }
  }

  private abortAllStreams(reason: string): void {
    for (const stream of Array.from(this.streams.values())) {
      this.destroyLocalStream(stream, false, reason);
    }
  }
}
