import assert from "node:assert/strict";
import test from "node:test";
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
  isValidAgentId,
  MAX_CHUNK_BYTES,
  sanitizeHeaders,
  splitChunks,
  StreamSendWindow,
} from "./protocol.ts";

test("encodes and decodes binary frames round-trip", () => {
  const payload = Buffer.from([0, 1, 2, 255, 42]);
  const encoded = encodeFrame(123456, FrameType.REQ_BODY, payload);
  const decoded = decodeFrame(encoded);
  assert.equal(decoded.streamId, 123456);
  assert.equal(decoded.type, FrameType.REQ_BODY);
  assert.deepEqual(decoded.payload, payload);
});

test("encodes and decodes JSON head frames and RST/PING/WINDOW_UPDATE frames", () => {
  const reqHead = { method: "POST", url: "/api/agent/abc", headers: { "content-type": "application/json" } };
  const frame = decodeFrame(encodeJsonFrame(7, FrameType.REQ_HEAD, reqHead));
  assert.equal(frame.streamId, 7);
  assert.equal(frame.type, FrameType.REQ_HEAD);
  assert.deepEqual(decodeJsonPayload(frame.payload), reqHead);

  const rst = decodeFrame(encodeRstFrame(7, "client aborted"));
  assert.equal(rst.type, FrameType.RST_STREAM);
  assert.equal(decodeRstReason(rst.payload), "client aborted");

  const win = decodeFrame(encodeWindowUpdate(7, 65536));
  assert.equal(win.type, FrameType.WINDOW_UPDATE);
  assert.equal(decodeWindowUpdate(win.payload), 65536);

  const now = 1_750_000_000_123;
  const ping = decodeFrame(encodePing(now));
  assert.equal(ping.streamId, 0);
  assert.equal(ping.type, FrameType.PING);
  assert.equal(decodePingTimestamp(ping.payload), now);

  const pong = decodeFrame(encodePong(ping.payload));
  assert.equal(pong.streamId, 0);
  assert.equal(pong.type, FrameType.PONG);
  assert.equal(decodePingTimestamp(pong.payload), now);
});

test("rejects truncated frames and unknown frame types", () => {
  assert.throws(() => decodeFrame(Buffer.from([0, 0, 1])), /Truncated/);
  assert.throws(() => decodeFrame(Buffer.from([0, 0, 0, 1, 0xff])), /Unknown tunnel frame type/);
});

test("splits large payloads into MAX_CHUNK_BYTES slices", () => {
  const big = Buffer.alloc(MAX_CHUNK_BYTES * 2 + 17, 0xab);
  const parts = splitChunks(big);
  assert.equal(parts.length, 3);
  assert.equal(parts[0].length, MAX_CHUNK_BYTES);
  assert.equal(parts[1].length, MAX_CHUNK_BYTES);
  assert.equal(parts[2].length, 17);
  assert.deepEqual(Buffer.concat(parts), big);
});

test("sanitizes hop-by-hop headers and caller-specified extra headers", () => {
  const cleaned = sanitizeHeaders(
    {
      Host: "hub.example.com",
      Connection: "keep-alive, x-custom-hop",
      "X-Custom-Hop": "drop-me",
      "Transfer-Encoding": "chunked",
      "Content-Type": "text/event-stream",
      "X-Pi-Agent": "gpu-4090",
    },
    new Set(["host", "x-pi-agent"]),
  );
  assert.deepEqual(cleaned, {
    "content-type": "text/event-stream",
  });
});

test("validates agent IDs as safe lowercase slugs", () => {
  assert.equal(isValidAgentId("mac-mini"), true);
  assert.equal(isValidAgentId("gpu_4090"), true);
  assert.equal(isValidAgentId("a"), true);
  assert.equal(isValidAgentId(""), false);
  assert.equal(isValidAgentId("-bad"), false);
  assert.equal(isValidAgentId("Upper"), false);
  assert.equal(isValidAgentId("bad/slash"), false);
  assert.equal(isValidAgentId("a".repeat(49)), false);
});

test("StreamSendWindow enforces backpressure and unblocks on credit or close", async () => {
  const win = new StreamSendWindow(100);
  assert.equal(await win.waitForCredit(100), true);
  assert.equal(win.remaining, 0);

  let resolved = false;
  const pending = win.waitForCredit(50).then((ok) => {
    resolved = true;
    return ok;
  });
  await Promise.resolve();
  assert.equal(resolved, false);

  win.credit(80);
  assert.equal(await pending, true);
  assert.equal(win.remaining, 30);

  // Closing wakes waiting senders with false.
  assert.equal(await win.waitForCredit(30), true);
  const blocked = win.waitForCredit(10);
  win.close();
  assert.equal(await blocked, false);
});
