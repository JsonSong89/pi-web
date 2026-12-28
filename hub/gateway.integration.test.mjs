import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWebSessionToken, PI_WEB_SESSION_COOKIE } from "../lib/web-auth.ts";
import { RelayClient } from "../relay/client.ts";
import { HubRegistry } from "./registry.ts";
import { createHubServer } from "./server.ts";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return address.port;
}

function createMockNode(nodeName) {
  let sseAborted = false;
  let lastRequestHeaders = null;
  let lastRequestUrl = null;
  const server = http.createServer((req, res) => {
    lastRequestHeaders = req.headers;
    lastRequestUrl = req.url;

    if (req.url === "/api/whoami") {
      const body = JSON.stringify({ node: nodeName, host: req.headers.host });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (req.url === "/api/echo" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": body.length });
        res.end(body);
      });
      return;
    }

    if (req.url?.startsWith("/api/agent/s1/events")) {
      sseAborted = false;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
      });
      res.write(`data: ${JSON.stringify({ type: "connected", node: nodeName })}\n\n`);
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        res.write(`data: ${JSON.stringify({ type: "tick", node: nodeName })}\n\n`);
      }, 40);
      req.once("close", () => {
        sseAborted = true;
        clearInterval(timer);
      });
      return;
    }

    if (req.url === "/api/files/preview-grant") {
      const body = JSON.stringify({
        previewUrl: `/api/html-preview/tok_${nodeName}_12345678/index.html`,
      });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (req.url === `/api/html-preview/tok_${nodeName}_12345678/index.html`) {
      const html = `<h1>Preview from ${nodeName}</h1>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  return {
    server,
    wasSseAborted: () => sseAborted,
    getLastHeaders: () => lastRequestHeaders,
    getLastUrl: () => lastRequestUrl,
  };
}

function createMockUiServer() {
  return http.createServer((req, res) => {
    if (req.url === "/" || req.url?.startsWith("/?")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>Pi Web UI</title>");
      return;
    }
    if (req.url === "/api/web-auth") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ enabled: true, authenticated: true }));
      return;
    }
    res.writeHead(404);
    res.end("ui 404");
  });
}

test("Hub routes multi-agent HTTP, SSE abort, streaming upload, HTML preview, and enforces auth", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-test-"));
  const password = "super-secret-hub-pass";
  const sessionCookie = `${PI_WEB_SESSION_COOKIE}=${createWebSessionToken(password)}`;

  const uiServer = createMockUiServer();
  const nodeA = createMockNode("mac-mini");
  const nodeB = createMockNode("gpu-4090");

  const uiPort = await listen(uiServer);
  const portA = await listen(nodeA.server);
  const portB = await listen(nodeB.server);

  const registry = new HubRegistry(path.join(tmpDir, "agents.json"));
  const { token: tokenA } = registry.createAgent({ id: "mac-mini", displayName: "Mac Mini", description: "macOS dev box" });
  const { token: tokenB } = registry.createAgent({ id: "gpu-4090", displayName: "GPU 4090", description: "CUDA server" });

  const hub = createHubServer({
    uiTargetUrl: `http://127.0.0.1:${uiPort}`,
    registry,
    password,
    serverVersion: "0.25.0",
    heartbeatIntervalMs: 5_000,
    heartbeatTimeoutMs: 15_000,
  });
  const hubPort = await listen(hub.server);
  const hubBase = `http://127.0.0.1:${hubPort}`;

  const relayA = new RelayClient({
    hubUrl: `ws://127.0.0.1:${hubPort}`,
    agentId: "mac-mini",
    token: tokenA,
    targetUrl: `http://127.0.0.1:${portA}`,
    reconnect: false,
  });
  const relayB = new RelayClient({
    hubUrl: `ws://127.0.0.1:${hubPort}`,
    agentId: "gpu-4090",
    token: tokenB,
    targetUrl: `http://127.0.0.1:${portB}`,
    reconnect: false,
  });

  t.after(async () => {
    await relayA.stop();
    await relayB.stop();
    await hub.close();
    await new Promise((r) => uiServer.close(r));
    await new Promise((r) => nodeA.server.close(r));
    await new Promise((r) => nodeB.server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Offline agent returns 503 hub_agent_offline.
  const offlineRes = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: sessionCookie, "X-Pi-Agent": "mac-mini" },
  });
  assert.equal(offlineRes.status, 503);
  const offlineJson = await offlineRes.json();
  assert.equal(offlineJson.code, "hub_agent_offline");
  assert.equal(offlineJson.agentId, "mac-mini");

  // 2. Unauthenticated browser request is refused with 401.
  const unauthRes = await fetch(`${hubBase}/_hub/api/agents`);
  assert.equal(unauthRes.status, 401);

  // 3. Invalid relay token is rejected.
  const badRelay = new RelayClient({
    hubUrl: `ws://127.0.0.1:${hubPort}`,
    agentId: "mac-mini",
    token: "wrong-token",
    targetUrl: `http://127.0.0.1:${portA}`,
    reconnect: false,
  });
  badRelay.start();
  await assert.rejects(() => badRelay.waitUntilConnected(3_000));
  await badRelay.stop();

  // 4. Connect both valid relays.
  relayA.start();
  relayB.start();
  await Promise.all([relayA.waitUntilConnected(5_000), relayB.waitUntilConnected(5_000)]);

  // Hub lists both online.
  const listRes = await fetch(`${hubBase}/_hub/api/agents`, { headers: { Cookie: sessionCookie } });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.hub, true);
  assert.equal(listBody.agents.filter((a) => a.status === "online").length, 2);

  // 5. UI routes go directly to VPS UI server.
  const uiRes = await fetch(`${hubBase}/`, { headers: { Cookie: sessionCookie } });
  assert.equal(uiRes.status, 200);
  assert.match(await uiRes.text(), /Pi Web UI/);

  // 6. Multi-tab routing via X-Pi-Agent, __agent query, Referer, and Cookie.
  const resA = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: `${sessionCookie}; pi_hub_agent=gpu-4090`, "X-Pi-Agent": "mac-mini" },
  });
  assert.equal((await resA.json()).node, "mac-mini");
  // Sensitive browser headers must be stripped before reaching local node.
  assert.equal(nodeA.getLastHeaders().cookie, undefined);
  assert.equal(nodeA.getLastHeaders()["x-pi-agent"], undefined);

  const resBQuery = await fetch(`${hubBase}/api/whoami?__agent=gpu-4090`, {
    headers: { Cookie: sessionCookie },
  });
  assert.equal((await resBQuery.json()).node, "gpu-4090");
  // `__agent` must be stripped before forwarding to the node.
  assert.equal(nodeB.getLastUrl(), "/api/whoami");

  const resAReferer = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: sessionCookie, Referer: `${hubBase}/?agent=mac-mini&session=abc` },
  });
  assert.equal((await resAReferer.json()).node, "mac-mini");

  const resBCookie = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: `${sessionCookie}; pi_hub_agent=gpu-4090` },
  });
  assert.equal((await resBCookie.json()).node, "gpu-4090");

  // 7. Large streaming POST upload (1.2 MB) exercises chunking + WINDOW_UPDATE flow control.
  const bigPayload = Buffer.alloc(1_200_000, 0x5a);
  const echoRes = await fetch(`${hubBase}/api/echo`, {
    method: "POST",
    headers: { Cookie: sessionCookie, "X-Pi-Agent": "gpu-4090" },
    body: bigPayload,
  });
  assert.equal(echoRes.status, 200);
  const echoed = Buffer.from(await echoRes.arrayBuffer());
  assert.equal(echoed.length, bigPayload.length);
  assert.equal(echoed.equals(bigPayload), true);

  // 8. HTML preview token ownership routing (no Cookie, no Referer, no X-Pi-Agent).
  const grantRes = await fetch(`${hubBase}/api/files/preview-grant`, {
    headers: { Cookie: sessionCookie, "X-Pi-Agent": "gpu-4090" },
  });
  const { previewUrl } = await grantRes.json();
  const previewRes = await fetch(`${hubBase}${previewUrl}`);
  assert.equal(previewRes.status, 200);
  assert.equal(await previewRes.text(), "<h1>Preview from gpu-4090</h1>");

  // 9. SSE streaming + abort propagation (RST_STREAM -> remote req.close).
  const ac = new AbortController();
  const sseRes = await fetch(`${hubBase}/api/agent/s1/events?__agent=mac-mini`, {
    headers: { Cookie: sessionCookie },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const firstChunk = await reader.read();
  const text = new TextDecoder().decode(firstChunk.value);
  assert.match(text, /"node":"mac-mini"/);
  ac.abort();
  await reader.cancel().catch(() => {});

  // Wait briefly for RST_STREAM to propagate to mock node A.
  const deadline = Date.now() + 2_000;
  while (!nodeA.wasSseAborted() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(nodeA.wasSseAborted(), true);
});

test("Hub enforces multi-token per-agent authorization, admin boundaries, login cookies, and live SSE revocation", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-rbac-"));
  const masterPassword = "super-admin-password";

  const uiServer = createMockUiServer();
  const nodeA = createMockNode("mac-mini");
  const nodeB = createMockNode("gpu-4090");

  const uiPort = await listen(uiServer);
  const portA = await listen(nodeA.server);
  const portB = await listen(nodeB.server);

  const registry = new HubRegistry(path.join(tmpDir, "agents.json"));
  const { token: relayTokenA } = registry.createAgent({ id: "mac-mini", displayName: "Mac Mini" });
  const { token: relayTokenB } = registry.createAgent({ id: "gpu-4090", displayName: "GPU 4090" });

  const hub = createHubServer({
    uiTargetUrl: `http://127.0.0.1:${uiPort}`,
    registry,
    password: masterPassword,
    serverVersion: "0.26.4",
    heartbeatIntervalMs: 5_000,
    heartbeatTimeoutMs: 15_000,
  });
  const hubPort = await listen(hub.server);
  const hubBase = `http://127.0.0.1:${hubPort}`;

  const relayA = new RelayClient({
    hubUrl: `ws://127.0.0.1:${hubPort}`,
    agentId: "mac-mini",
    token: relayTokenA,
    targetUrl: `http://127.0.0.1:${portA}`,
    reconnect: false,
  });
  const relayB = new RelayClient({
    hubUrl: `ws://127.0.0.1:${hubPort}`,
    agentId: "gpu-4090",
    token: relayTokenB,
    targetUrl: `http://127.0.0.1:${portB}`,
    reconnect: false,
  });

  t.after(async () => {
    await relayA.stop();
    await relayB.stop();
    await hub.close();
    await new Promise((r) => uiServer.close(r));
    await new Promise((r) => nodeA.server.close(r));
    await new Promise((r) => nodeB.server.close(r));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  relayA.start();
  relayB.start();
  await Promise.all([relayA.waitUntilConnected(5_000), relayB.waitUntilConnected(5_000)]);

  // 1. Unauthenticated GET / redirects to /login.
  const unauthRoot = await fetch(`${hubBase}/`, { redirect: "manual" });
  assert.equal(unauthRoot.status, 302);
  assert.equal(unauthRoot.headers.get("location"), "/login");

  // 2. Admin logs in via POST /api/web-auth with PI_WEB_PASSWORD.
  const adminLogin = await fetch(`${hubBase}/api/web-auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: masterPassword }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookies = adminLogin.headers.getSetCookie();
  const adminSessionPair = adminCookies.find((c) => c.startsWith(`${PI_WEB_SESSION_COOKIE}=`))?.split(";")[0];
  assert.ok(adminSessionPair);

  // 3. Admin creates scoped member token (mac-mini only), wildcard member token (*), and admin token via /_hub/api/tokens.
  const createScopedRes = await fetch(`${hubBase}/_hub/api/tokens`, {
    method: "POST",
    headers: { Cookie: adminSessionPair, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Mac Only", role: "member", agents: ["mac-mini"] }),
  });
  assert.equal(createScopedRes.status, 201);
  const { accessToken: scopedInfo, token: scopedSecret } = await createScopedRes.json();

  const createWildRes = await fetch(`${hubBase}/_hub/api/tokens`, {
    method: "POST",
    headers: { Cookie: adminSessionPair, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "All Member", role: "member", agents: ["*"] }),
  });
  assert.equal(createWildRes.status, 201);
  const { token: wildSecret } = await createWildRes.json();

  const createAdminTokRes = await fetch(`${hubBase}/_hub/api/tokens`, {
    method: "POST",
    headers: { Cookie: adminSessionPair, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Co-Admin", role: "admin", agents: ["*"] }),
  });
  assert.equal(createAdminTokRes.status, 201);
  const { token: adminTokSecret } = await createAdminTokRes.json();

  // 4. Scoped member logs in via the SAME POST /api/web-auth endpoint!
  const scopedLogin = await fetch(`${hubBase}/api/web-auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: scopedSecret }),
  });
  assert.equal(scopedLogin.status, 200);
  const scopedCookiePair = scopedLogin.headers.getSetCookie()
    .find((c) => c.startsWith(`${PI_WEB_SESSION_COOKIE}=`))
    ?.split(";")[0];
  assert.ok(scopedCookiePair);

  // Scoped member can view `/` (200) and `GET /_hub/api/agents` ONLY returns `mac-mini`.
  const scopedRoot = await fetch(`${hubBase}/`, { headers: { Cookie: scopedCookiePair }, redirect: "manual" });
  assert.equal(scopedRoot.status, 200);

  const scopedAgentsRes = await fetch(`${hubBase}/_hub/api/agents`, { headers: { Cookie: scopedCookiePair } });
  assert.equal(scopedAgentsRes.status, 200);
  const scopedAgentsBody = await scopedAgentsRes.json();
  assert.equal(scopedAgentsBody.auth.role, "member");
  assert.deepEqual(scopedAgentsBody.agents.map((a) => a.id), ["mac-mini"]);
  assert.deepEqual(scopedAgentsBody.subagents, []);

  // Scoped member can reach mac-mini (200) but is blocked from gpu-4090 (403 hub_agent_forbidden).
  const allowA = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: scopedCookiePair, "X-Pi-Agent": "mac-mini" },
  });
  assert.equal(allowA.status, 200);
  assert.equal((await allowA.json()).node, "mac-mini");

  const denyB = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: scopedCookiePair, "X-Pi-Agent": "gpu-4090" },
  });
  assert.equal(denyB.status, 403);
  assert.equal((await denyB.json()).code, "hub_agent_forbidden");

  // Scoped member is blocked from all admin endpoints (nodes, subagents, tokens).
  for (const [method, endpoint] of [
    ["POST", "/_hub/api/agents"],
    ["GET", "/_hub/api/subagents"],
    ["GET", "/_hub/api/tokens"],
  ]) {
    const res = await fetch(`${hubBase}${endpoint}`, {
      method,
      headers: { Cookie: scopedCookiePair, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ id: "x" }) } : {}),
    });
    assert.equal(res.status, 403, `${method} ${endpoint} should be 403 for member`);
  }

  // 5. Wildcard member (*) via Bearer token can access BOTH agents, still 403 on admin endpoints.
  const wildA = await fetch(`${hubBase}/api/whoami`, {
    headers: { Authorization: `Bearer ${wildSecret}`, "X-Pi-Agent": "mac-mini" },
  });
  const wildB = await fetch(`${hubBase}/api/whoami`, {
    headers: { Authorization: `Bearer ${wildSecret}`, "X-Pi-Agent": "gpu-4090" },
  });
  assert.equal(wildA.status, 200);
  assert.equal(wildB.status, 200);
  const wildAdminDeny = await fetch(`${hubBase}/_hub/api/tokens`, {
    headers: { Authorization: `Bearer ${wildSecret}` },
  });
  assert.equal(wildAdminDeny.status, 403);

  // 6. Admin token via Bearer CAN manage tokens.
  const adminTokList = await fetch(`${hubBase}/_hub/api/tokens`, {
    headers: { Authorization: `Bearer ${adminTokSecret}` },
  });
  assert.equal(adminTokList.status, 200);
  assert.equal((await adminTokList.json()).tokens.length, 3);

  // 7. Live SSE revocation: open /_hub/api/events for scoped member, then disable token -> receives auth_revoked & closes!
  const sseRes = await fetch(`${hubBase}/_hub/api/events`, {
    headers: { Cookie: scopedCookiePair },
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();
  const initialChunk = new TextDecoder().decode((await sseReader.read()).value);
  assert.match(initialChunk, /"mac-mini"/);
  assert.doesNotMatch(initialChunk, /"gpu-4090"/);

  // Disable scoped token as admin.
  const disableRes = await fetch(`${hubBase}/_hub/api/tokens/${scopedInfo.id}`, {
    method: "PATCH",
    headers: { Cookie: adminSessionPair, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);

  const revokeChunk = new TextDecoder().decode((await sseReader.read()).value ?? new Uint8Array());
  assert.match(revokeChunk, /"auth_revoked"/);
  await sseReader.cancel().catch(() => {});

  // Subsequent API request with disabled token's cookie immediately fails with 401.
  const afterRevoke = await fetch(`${hubBase}/api/whoami`, {
    headers: { Cookie: scopedCookiePair, "X-Pi-Agent": "mac-mini" },
  });
  assert.equal(afterRevoke.status, 401);
});
