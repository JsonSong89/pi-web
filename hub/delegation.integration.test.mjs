import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { RelayClient } from "../relay/client.ts";
import { REMOTE_AGENT_NOTIFICATION_PREFIX } from "./delegation.ts";
import { HubRegistry } from "./registry.ts";
import { createHubServer } from "./server.ts";

const jiti = createJiti(import.meta.url);
const { registerHubRemoteAgentsTools } = await jiti.import("./extensions/pi-hub-remote-agents.ts");

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function createMockPiNode(name) {
  let seq = 0;
  const sessions = new Map();
  const createdRequests = [];
  const promptRequests = [];
  const parentDeliveries = [];
  const steeredMessages = [];
  const abortedSessions = [];
  const renamedSessions = [];

  const emitSse = (sessionId, evt) => {
    const sess = sessions.get(sessionId);
    if (!sess) return;
    const frame = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of Array.from(sess.streams)) {
      if (!res.destroyed && !res.writableEnded) res.write(frame);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/api/cwd/browse") {
      const requested = url.searchParams.get("path") || `/srv/${name}`;
      writeJson(res, 200, {
        path: requested,
        parentPath: "/srv",
        directories: [
          { name: "bench", path: `${requested}/bench` },
          { name: "ops", path: `${requested}/ops` },
        ],
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/cwd/validate") {
      const body = await readJson(req);
      if (String(body.cwd || "").includes("missing")) {
        writeJson(res, 400, { error: `Directory does not exist: ${body.cwd}` });
        return;
      }
      writeJson(res, 200, { success: true, cwd: body.cwd, projectRoot: body.cwd });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/skills") {
      writeJson(res, 200, {
        skills: [
          { name: "cuda-profiler", scope: "project", description: "Run GPU profiling" },
          { name: "docker-inspect", scope: "project" },
        ],
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/sessions") {
      writeJson(res, 200, {
        sessions: [
          { id: "s1", cwd: `/srv/${name}/bench`, projectRoot: `/srv/${name}/bench`, modified: "2026-12-27T10:00:00Z" },
          { id: "s2", cwd: `/srv/${name}/ops`, projectRoot: `/srv/${name}/ops`, modified: "2026-12-27T09:00:00Z" },
        ],
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agent/new") {
      const body = await readJson(req);
      createdRequests.push(body);
      seq += 1;
      const sessionId = `${name}-sess-${seq}`;
      sessions.set(sessionId, {
        id: sessionId,
        cwd: body.cwd,
        running: false,
        lastText: "",
        streams: new Set(),
      });
      writeJson(res, 200, { success: true, sessionId });
      return;
    }

    const eventsMatch = /^\/api\/agent\/([^/]+)\/events$/.exec(url.pathname);
    if (req.method === "GET" && eventsMatch) {
      const sessionId = decodeURIComponent(eventsMatch[1]);
      let sess = sessions.get(sessionId);
      if (!sess) {
        sess = { id: sessionId, cwd: "/", running: false, lastText: "", streams: new Set() };
        sessions.set(sessionId, sess);
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
      });
      res.flushHeaders();
      sess.streams.add(res);
      res.write(`data: ${JSON.stringify({ type: "connected", isStreaming: sess.running })}\n\n`);
      req.once("close", () => sess.streams.delete(res));
      return;
    }

    const agentMatch = /^\/api\/agent\/([^/]+)$/.exec(url.pathname);
    if (agentMatch) {
      const sessionId = decodeURIComponent(agentMatch[1]);
      let sess = sessions.get(sessionId);
      if (!sess) {
        sess = { id: sessionId, cwd: "/", running: false, lastText: "", streams: new Set() };
        sessions.set(sessionId, sess);
      }

      if (req.method === "GET") {
        writeJson(res, 200, { running: sess.running, state: { isStreaming: sess.running } });
        return;
      }

      if (req.method === "POST") {
        const body = await readJson(req);
        if (body.type === "set_session_name") {
          renamedSessions.push({ sessionId, name: body.name });
          writeJson(res, 200, { success: true, data: null });
          return;
        }
        if (body.type === "get_last_assistant_text") {
          writeJson(res, 200, { success: true, data: sess.lastText });
          return;
        }
        if (body.type === "steer") {
          steeredMessages.push({ sessionId, message: body.message });
          if (sessionId.startsWith("parent-")) parentDeliveries.push({ mode: "steer", sessionId, message: body.message });
          writeJson(res, 200, { success: true, data: null });
          return;
        }
        if (body.type === "abort") {
          abortedSessions.push(sessionId);
          sess.running = false;
          emitSse(sessionId, {
            type: "message_end",
            message: { role: "assistant", stopReason: "aborted", content: [] },
          });
          emitSse(sessionId, { type: "prompt_done" });
          writeJson(res, 200, { success: true, data: null });
          return;
        }
        if (body.type === "prompt") {
          if (sessionId.startsWith("parent-")) {
            parentDeliveries.push({ mode: "prompt", sessionId, message: body.message });
            writeJson(res, 200, { success: true, data: null });
            return;
          }
          promptRequests.push({ sessionId, message: String(body.message ?? "") });
          sess.running = true;
          writeJson(res, 200, { success: true, data: null });

          const msg = String(body.message ?? "");
          if (msg.includes("[HOLD]")) {
            setTimeout(() => emitSse(sessionId, { type: "tool_execution_start", toolName: "bash" }), 15);
            return;
          }
          setTimeout(() => emitSse(sessionId, { type: "tool_execution_start", toolName: "read" }), 15);
          setTimeout(() => {
            const reply = `Result from ${name} (${sess.cwd}) for: ${msg}`;
            sess.lastText = reply;
            sess.running = false;
            emitSse(sessionId, {
              type: "message_end",
              message: {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: reply }],
              },
            });
            emitSse(sessionId, { type: "prompt_done" });
          }, 45);
          return;
        }
      }
    }

    res.writeHead(404);
    res.end("not found");
  });

  return {
    server,
    createdRequests,
    promptRequests,
    parentDeliveries,
    steeredMessages,
    abortedSessions,
    renamedSessions,
  };
}

function createFakeExtensionApi() {
  const tools = new Map();
  const handlers = new Map();
  const api = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
  };
  return { api, tools, handlers };
}

test("Phase 2: N folder-scoped subagents per host, preset prompt, open access, remote folder browsing, and full delegation lifecycle", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-p2-"));
  const uiServer = http.createServer((_req, res) => { res.writeHead(200); res.end("ok"); });
  const callerNode = createMockPiNode("mac-mini");
  const targetNode = createMockPiNode("gpu-4090");
  const thirdNode = createMockPiNode("laptop-b");

  const [uiPort, callerPort, targetPort, thirdPort] = await Promise.all([
    listen(uiServer),
    listen(callerNode.server),
    listen(targetNode.server),
    listen(thirdNode.server),
  ]);

  const registry = new HubRegistry(path.join(tmpDir, "agents.json"));
  const { token: callerToken } = registry.createAgent({ id: "mac-mini", displayName: "Mac Mini" });
  const { token: targetToken } = registry.createAgent({ id: "gpu-4090", displayName: "GPU 4090" });
  const { token: thirdToken } = registry.createAgent({ id: "laptop-b", displayName: "Laptop B" });

  // Expose TWO distinct folder-scoped roles on the SAME host (gpu-4090), plus one disabled role.
  registry.createSubagent({
    name: "cuda-bench",
    displayName: "CUDA Benchmarker",
    agentId: "gpu-4090",
    cwd: "/srv/gpu-4090/bench",
    description: "Runs CUDA benchmarks using project scripts",
    presetPrompt: "You are the CUDA benchmark specialist. Always report VRAM and throughput.",
    toolPreset: "read-only",
    defaultModel: "anthropic/claude-sonnet-4-5",
    maxConcurrent: 2,
    maxTimeoutSec: 300,
    enabled: true,
  });
  registry.createSubagent({
    name: "docker-ops",
    displayName: "Docker Ops",
    agentId: "gpu-4090",
    cwd: "/srv/gpu-4090/ops",
    description: "Inspects and restarts docker-compose stacks",
    presetPrompt: "You manage docker services safely.",
    enabled: true,
  });
  registry.createSubagent({
    name: "secret-disabled",
    displayName: "Disabled Role",
    agentId: "gpu-4090",
    cwd: "/srv/gpu-4090/disabled",
    description: "Should not be callable",
    enabled: false,
  });

  const hub = createHubServer({
    uiTargetUrl: `http://127.0.0.1:${uiPort}`,
    registry,
    password: "",
  });
  const hubPort = await listen(hub.server);
  const hubHttp = `http://127.0.0.1:${hubPort}`;
  const hubWs = `ws://127.0.0.1:${hubPort}`;

  const callerRelay = new RelayClient({ hubUrl: hubWs, agentId: "mac-mini", token: callerToken, targetUrl: `http://127.0.0.1:${callerPort}`, reconnect: false });
  const targetRelay = new RelayClient({ hubUrl: hubWs, agentId: "gpu-4090", token: targetToken, targetUrl: `http://127.0.0.1:${targetPort}`, reconnect: false });
  const thirdRelay = new RelayClient({ hubUrl: hubWs, agentId: "laptop-b", token: thirdToken, targetUrl: `http://127.0.0.1:${thirdPort}`, reconnect: false });

  t.after(async () => {
    await Promise.all([callerRelay.stop(), targetRelay.stop(), thirdRelay.stop()]);
    await hub.close();
    await Promise.all([
      new Promise((r) => uiServer.close(r)),
      new Promise((r) => callerNode.server.close(r)),
      new Promise((r) => targetNode.server.close(r)),
      new Promise((r) => thirdNode.server.close(r)),
    ]);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  callerRelay.start();
  targetRelay.start();
  thirdRelay.start();
  await Promise.all([
    callerRelay.waitUntilConnected(5_000),
    targetRelay.waitUntilConnected(5_000),
    thirdRelay.waitUntilConnected(5_000),
  ]);

  // 1. Remote folder perception via Hub: browse-dirs, projects, and inspect-cwd (with skills).
  const browseRes = await fetch(`${hubHttp}/_hub/api/agents/gpu-4090/browse-dirs?path=/srv/gpu-4090`);
  assert.equal(browseRes.status, 200);
  const browseJson = await browseRes.json();
  assert.deepEqual(browseJson.directories.map((d) => d.name), ["bench", "ops"]);

  const projRes = await fetch(`${hubHttp}/_hub/api/agents/gpu-4090/projects`);
  assert.equal(projRes.status, 200);
  const projJson = await projRes.json();
  assert.equal(projJson.projects.length, 2);
  assert.equal(projJson.projects[0].cwd, "/srv/gpu-4090/bench");

  const inspectOk = await fetch(`${hubHttp}/_hub/api/agents/gpu-4090/inspect-cwd`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: "/srv/gpu-4090/bench" }),
  });
  const inspectJson = await inspectOk.json();
  assert.equal(inspectJson.valid, true);
  assert.equal(inspectJson.skills.length, 2);
  assert.equal(inspectJson.skills[0].name, "cuda-profiler");

  // 2. Open exposure (no whitelist): any connected agent sees both enabled roles, not the disabled one.
  const thirdList = await fetch(`${hubHttp}/_hub/api/delegations/subagents`, {
    headers: { "X-Pi-Agent-Id": "laptop-b", Authorization: `Bearer ${thirdToken}` },
  });
  const thirdListJson = await thirdList.json();
  assert.deepEqual(thirdListJson.subagents.map((s) => s.name).sort(), ["cuda-bench", "docker-ops"]);

  const disabledInvoke = await fetch(`${hubHttp}/_hub/api/delegations`, {
    method: "POST",
    headers: {
      "X-Pi-Agent-Id": "laptop-b",
      Authorization: `Bearer ${thirdToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ subagentName: "secret-disabled", prompt: "hi", description: "disabled" }),
  });
  assert.equal(disabledInvoke.status, 403);

  // 3. Cycle & max-depth guards (keyed on subagent name).
  const cycleRes = await fetch(`${hubHttp}/_hub/api/delegations`, {
    method: "POST",
    headers: {
      "X-Pi-Agent-Id": "mac-mini",
      Authorization: `Bearer ${callerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      subagentName: "cuda-bench",
      prompt: "loop",
      description: "cycle",
      ancestors: ["cuda-bench", "docker-ops"],
    }),
  });
  assert.equal(cycleRes.status, 400);
  assert.match((await cycleRes.json()).error, /cycle/i);

  const depthRes = await fetch(`${hubHttp}/_hub/api/delegations`, {
    method: "POST",
    headers: {
      "X-Pi-Agent-Id": "mac-mini",
      Authorization: `Bearer ${callerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      subagentName: "cuda-bench",
      prompt: "too deep",
      description: "depth",
      depth: 3,
    }),
  });
  assert.equal(depthRes.status, 400);
  assert.match((await depthRes.json()).error, /depth/i);

  // 4. Pi Extension: before_agent_start catalog + list_remote_agents + foreground RemoteAgent with preset prompt & folder.
  const { api, tools, handlers } = createFakeExtensionApi();
  registerHubRemoteAgentsTools(api, {
    hubHttpUrl: hubHttp,
    agentId: "mac-mini",
    token: callerToken,
  });

  const promptAddendum = await handlers.get("before_agent_start")({ systemPrompt: "BASE SYSTEM PROMPT" });
  assert.match(promptAddendum.systemPrompt, /^BASE SYSTEM PROMPT/);
  assert.match(promptAddendum.systemPrompt, /cuda-bench/);
  assert.match(promptAddendum.systemPrompt, /docker-ops/);
  assert.match(promptAddendum.systemPrompt, /\/srv\/gpu-4090\/bench/);

  const listResult = await tools.get("list_remote_agents").execute("tc-0", {});
  assert.match(listResult.content[0].text, /cuda-bench/);
  assert.match(listResult.content[0].text, /docker-ops/);

  const updates = [];
  const fakeCtx = { sessionManager: { getSessionId: () => "parent-s1" } };
  const fgResult = await tools.get("RemoteAgent").execute(
    "tc-1",
    {
      subagent_name: "cuda-bench",
      prompt: "run resnet50",
      description: "ResNet50 bench",
    },
    undefined,
    (u) => updates.push(u.content[0].text),
    fakeCtx,
  );
  assert.equal(fgResult.isError, undefined);
  assert.match(fgResult.content[0].text, /\/srv\/gpu-4090\/bench/);
  assert.match(fgResult.content[0].text, /\/\?agent=gpu-4090&session=gpu-4090-sess-1/);
  assert.ok(updates.some((text) => text.includes("running tool: read")));

  // Target node received configured folder cwd, read-only tools, model override, session title, and preset role prompt.
  assert.equal(targetNode.createdRequests[0].cwd, "/srv/gpu-4090/bench");
  assert.deepEqual(targetNode.createdRequests[0].toolNames, ["read", "grep", "find", "ls"]);
  assert.equal(targetNode.createdRequests[0].provider, "anthropic");
  assert.equal(targetNode.createdRequests[0].modelId, "claude-sonnet-4-5");
  assert.equal(targetNode.renamedSessions[0]?.name, "[cuda-bench ← mac-mini] ResNet50 bench");
  assert.match(targetNode.promptRequests[0].message, /\[Role Instructions — CUDA Benchmarker \(cuda-bench\)\]/);
  assert.match(targetNode.promptRequests[0].message, /Always report VRAM and throughput/);
  assert.match(targetNode.promptRequests[0].message, /run resnet50/);

  // 5. Resume reuses same remote session ID and does NOT duplicate role instructions.
  const delegationId = fgResult.details.run.id;
  const resumeResult = await tools.get("RemoteAgent").execute(
    "tc-2",
    {
      resume: delegationId,
      prompt: "summarize metrics",
      description: "Summarize bench",
    },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(resumeResult.details.run.targetSessionId, "gpu-4090-sess-1");
  assert.equal(targetNode.promptRequests[1].message, "summarize metrics");

  // 6. Calling the SECOND role on the SAME host uses its distinct folder (/srv/gpu-4090/ops) & preset prompt!
  const opsResult = await tools.get("RemoteAgent").execute(
    "tc-2b",
    {
      subagent_name: "docker-ops",
      prompt: "check nginx container",
      description: "Check nginx",
    },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.equal(opsResult.isError, undefined);
  assert.equal(targetNode.createdRequests[1].cwd, "/srv/gpu-4090/ops");
  assert.match(targetNode.promptRequests[2].message, /You manage docker services safely/);

  // 7. Background run delivers completion report back to parent session via Hub tunnel.
  const bgResult = await tools.get("RemoteAgent").execute(
    "tc-3",
    {
      subagent_name: "cuda-bench",
      prompt: "train epoch 1",
      description: "Background train",
      run_in_background: true,
    },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.match(bgResult.content[0].text, /started in background/i);

  const waitDeliveryDeadline = Date.now() + 3_000;
  while (callerNode.parentDeliveries.length === 0 && Date.now() < waitDeliveryDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(callerNode.parentDeliveries.length, 1);
  assert.equal(callerNode.parentDeliveries[0].sessionId, "parent-s1");
  assert.ok(callerNode.parentDeliveries[0].message.startsWith(REMOTE_AGENT_NOTIFICATION_PREFIX));
  assert.match(callerNode.parentDeliveries[0].message, /train epoch 1/);

  // 8. Steer and Stop a long-running remote subagent.
  const holdBg = await tools.get("RemoteAgent").execute(
    "tc-4",
    {
      subagent_name: "docker-ops",
      prompt: "[HOLD] long job",
      description: "Long job",
      run_in_background: true,
    },
    undefined,
    undefined,
    fakeCtx,
  );
  const holdId = holdBg.details.run.id;
  const steerRes = await tools.get("steer_remote_agent").execute("tc-5", {
    delegation_id: holdId,
    message: "focus on memory usage",
  });
  assert.equal(steerRes.isError, undefined);
  assert.ok(targetNode.steeredMessages.some((m) => m.message === "focus on memory usage"));

  const stopRes = await tools.get("stop_remote_agent").execute("tc-6", {
    delegation_id: holdId,
  });
  assert.match(stopRes.content[0].text, /was stopped/i);
  assert.ok(targetNode.abortedSessions.length >= 1);

  // 9. Target disconnect mid-run settles cleanly to "interrupted".
  const dropBg = await tools.get("RemoteAgent").execute(
    "tc-7",
    {
      subagent_name: "docker-ops",
      prompt: "[HOLD] drop mid-run",
      description: "Drop test",
      run_in_background: true,
    },
    undefined,
    undefined,
    fakeCtx,
  );
  const dropId = dropBg.details.run.id;
  await targetRelay.stop();

  const waitInterruptedDeadline = Date.now() + 3_000;
  let finalStatus = "";
  while (Date.now() < waitInterruptedDeadline) {
    const check = await tools.get("get_remote_agent_result").execute("tc-8", { delegation_id: dropId });
    finalStatus = check.details?.run?.status ?? "";
    if (finalStatus === "interrupted") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(finalStatus, "interrupted");
});
