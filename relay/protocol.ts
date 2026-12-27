/**
 * Binary multiplexed HTTP/SSE tunnel framing over a single WebSocket.
 *
 * Wire layout (5-byte header + payload):
 *   bytes 0..3 : streamId (uint32 BE; 0 reserved for connection-level frames)
 *   byte  4    : frameType (uint8)
 *   bytes 5..N : payload
 *
 * Keeping chunks small (64 KiB) with per-stream flow control prevents large file
 * uploads/downloads from starving interactive chat SSE events on the same tunnel.
 */

export const FRAME_HEADER_BYTES = 5;
export const MAX_CHUNK_BYTES = 64 * 1024;
export const INITIAL_STREAM_WINDOW = 512 * 1024;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_TIMEOUT_MS = 45_000;

export const FrameType = {
  REQ_HEAD: 0x01,
  REQ_BODY: 0x02,
  REQ_END: 0x03,
  RES_HEAD: 0x04,
  RES_BODY: 0x05,
  RES_END: 0x06,
  RST_STREAM: 0x07,
  WINDOW_UPDATE: 0x08,
  PING: 0x09,
  PONG: 0x0a,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

const VALID_FRAME_TYPES = new Set<number>(Object.values(FrameType));

export type WireHeaders = Record<string, string | string[]>;

export interface RequestHeadPayload {
  method: string;
  url: string;
  headers: WireHeaders;
}

export interface ResponseHeadPayload {
  status: number;
  statusMessage?: string;
  headers: WireHeaders;
}

export interface TunnelFrame {
  streamId: number;
  type: FrameTypeValue;
  payload: Buffer;
}

export interface AgentHandshakeMeta {
  agentId: string;
  hostname?: string;
  platform?: string;
  piWebVersion?: string;
  piVersion?: string;
}

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function isValidAgentId(value: string): boolean {
  return AGENT_ID_PATTERN.test(value);
}

export function normalizeAgentId(raw: string): string {
  return raw.trim().toLowerCase();
}

export function encodeFrame(
  streamId: number,
  type: FrameTypeValue,
  payload: Buffer | Uint8Array = Buffer.alloc(0),
): Buffer {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) {
    throw new RangeError(`Invalid streamId: ${streamId}`);
  }
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  frame.writeUInt32BE(streamId, 0);
  frame.writeUInt8(type, 4);
  if (body.length > 0) body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

export function decodeFrame(raw: Buffer | Uint8Array | ArrayBuffer): TunnelFrame {
  let buf: Buffer;
  if (Buffer.isBuffer(raw)) {
    buf = raw;
  } else if (raw instanceof ArrayBuffer) {
    buf = Buffer.from(raw);
  } else {
    buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (buf.length < FRAME_HEADER_BYTES) {
    throw new Error(`Truncated tunnel frame (${buf.length} bytes)`);
  }
  const streamId = buf.readUInt32BE(0);
  const rawType = buf.readUInt8(4);
  if (!VALID_FRAME_TYPES.has(rawType)) {
    throw new Error(`Unknown tunnel frame type: 0x${rawType.toString(16)}`);
  }
  return {
    streamId,
    type: rawType as FrameTypeValue,
    payload: buf.subarray(FRAME_HEADER_BYTES),
  };
}

export function encodeJsonFrame(streamId: number, type: FrameTypeValue, value: unknown): Buffer {
  return encodeFrame(streamId, type, Buffer.from(JSON.stringify(value), "utf8"));
}

export function decodeJsonPayload<T>(payload: Buffer): T {
  return JSON.parse(payload.toString("utf8")) as T;
}

export function encodeRstFrame(streamId: number, reason = ""): Buffer {
  return encodeFrame(streamId, FrameType.RST_STREAM, reason ? Buffer.from(reason, "utf8") : Buffer.alloc(0));
}

export function decodeRstReason(payload: Buffer): string {
  return payload.length > 0 ? payload.toString("utf8") : "";
}

export function encodeWindowUpdate(streamId: number, increment: number): Buffer {
  if (!Number.isInteger(increment) || increment <= 0 || increment > 0xffffffff) {
    throw new RangeError(`Invalid window increment: ${increment}`);
  }
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32BE(increment, 0);
  return encodeFrame(streamId, FrameType.WINDOW_UPDATE, payload);
}

export function decodeWindowUpdate(payload: Buffer): number {
  if (payload.length !== 4) {
    throw new Error(`Invalid WINDOW_UPDATE payload length: ${payload.length}`);
  }
  const increment = payload.readUInt32BE(0);
  if (increment <= 0) throw new Error("WINDOW_UPDATE increment must be positive");
  return increment;
}

export function encodePing(timestampMs = Date.now()): Buffer {
  const payload = Buffer.allocUnsafe(8);
  payload.writeDoubleBE(timestampMs, 0);
  return encodeFrame(0, FrameType.PING, payload);
}

export function encodePong(pingPayload: Buffer): Buffer {
  return encodeFrame(0, FrameType.PONG, pingPayload);
}

export function decodePingTimestamp(payload: Buffer): number {
  if (payload.length !== 8) return 0;
  return payload.readDoubleBE(0);
}

/**
 * Split a buffer into <= MAX_CHUNK_BYTES slices without copying.
 */
export function splitChunks(chunk: Buffer, maxBytes = MAX_CHUNK_BYTES): Buffer[] {
  if (chunk.length <= maxBytes) return [chunk];
  const parts: Buffer[] = [];
  for (let offset = 0; offset < chunk.length; offset += maxBytes) {
    parts.push(chunk.subarray(offset, Math.min(offset + maxBytes, chunk.length)));
  }
  return parts;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Normalize Node's IncomingHttpHeaders into clean wire headers, stripping
 * hop-by-hop headers (plus any headers named in `Connection: ...`) and
 * optional caller-specified names.
 */
export function sanitizeHeaders(
  headers: Record<string, string | string[] | undefined>,
  extraStrip?: ReadonlySet<string>,
): WireHeaders {
  const dynamicHopByHop = new Set<string>();
  const connection = headers.connection ?? headers.Connection;
  const connValues = Array.isArray(connection) ? connection : connection ? [connection] : [];
  for (const val of connValues) {
    for (const token of val.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) dynamicHopByHop.add(normalized);
    }
  }

  const out: WireHeaders = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || dynamicHopByHop.has(key) || extraStrip?.has(key)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Per-stream credit gate for sender-side flow control.
 */
export class StreamSendWindow {
  private available: number;
  private closed = false;
  private waiters: Array<(granted: boolean) => void> = [];

  constructor(initialWindow = INITIAL_STREAM_WINDOW) {
    this.available = initialWindow;
  }

  get remaining(): number {
    return this.available;
  }

  consume(bytes: number): boolean {
    if (this.closed) return false;
    if (bytes <= 0) return true;
    if (this.available >= bytes) {
      this.available -= bytes;
      return true;
    }
    return false;
  }

  waitForCredit(bytes: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (bytes <= 0 || this.available > 0) {
      this.available = Math.max(0, this.available - bytes);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      this.waiters.push((granted) => {
        if (!granted || this.closed) {
          resolve(false);
          return;
        }
        this.available = Math.max(0, this.available - bytes);
        resolve(true);
      });
    });
  }

  credit(increment: number): void {
    if (this.closed || increment <= 0) return;
    this.available += increment;
    while (this.available > 0 && this.waiters.length > 0) {
      const next = this.waiters.shift();
      next?.(true);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const next = this.waiters.shift();
      next?.(false);
    }
  }
}
