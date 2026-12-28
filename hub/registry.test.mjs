import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HubRegistry } from "./registry.ts";

test("HubRegistry persists hashed tokens, N folder-scoped subagents per host, and cascades host deletion", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-reg-"));
  const file = path.join(dir, "agents.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const reg = new HubRegistry(file);
  const { agent, token } = reg.createAgent({
    id: "Mac-Mini",
    displayName: "Mac Mini",
    description: "macOS build node",
  });
  assert.equal(agent.id, "mac-mini");
  assert.equal(agent.status, "offline");
  assert.equal(reg.verifyToken("mac-mini", token), true);
  assert.equal(reg.verifyToken("mac-mini", "wrong"), false);

  // Raw token must never be written to disk.
  const rawDisk = readFileSync(file, "utf8");
  assert.equal(rawDisk.includes(token), false);

  // Expose two distinct folder-scoped subagent roles on the SAME host.
  const ios = reg.createSubagent({
    name: "ios-builder",
    displayName: "iOS Builder",
    agentId: "mac-mini",
    cwd: "/Users/dev/ios-app",
    description: "Builds and tests the iOS project with Xcode",
    presetPrompt: "You are the iOS release engineer. Always run xcodebuild tests before reporting.",
    toolPreset: "default",
    maxConcurrent: 1,
  });
  const reviewer = reg.createSubagent({
    name: "docs-reviewer",
    displayName: "Docs Reviewer",
    agentId: "mac-mini",
    cwd: "/Users/dev/docs",
    description: "Read-only documentation reviewer",
    presetPrompt: "Review docs strictly for clarity and broken links.",
    toolPreset: "read-only",
  });
  assert.equal(ios.agentId, "mac-mini");
  assert.equal(reviewer.cwd, "/Users/dev/docs");
  assert.equal(reg.getPublicAgent("mac-mini")?.exposedSubagentCount, 2);

  // Reload from disk preserves hosts, tokens, and all exposed subagents.
  const reloaded = new HubRegistry(file);
  assert.equal(reloaded.verifyToken("mac-mini", token), true);
  assert.equal(reloaded.listPublicSubagents().length, 2);
  assert.equal(
    reloaded.getPublicSubagent("ios-builder")?.presetPrompt,
    "You are the iOS release engineer. Always run xcodebuild tests before reporting.",
  );

  // Attach tunnel updates both host status and subagent hostStatus.
  let closedCode = null;
  const fakeTunnel = { close(code) { closedCode = code; } };
  reloaded.attachTunnel("mac-mini", fakeTunnel, { hostname: "mini.local", platform: "darwin" });
  assert.equal(reloaded.getPublicAgent("mac-mini")?.status, "online");
  assert.equal(reloaded.getPublicSubagent("ios-builder")?.hostStatus, "online");
  assert.equal(reloaded.getPublicSubagent("ios-builder")?.hostPlatform, "darwin");

  // Rotate token closes active tunnel.
  const rotated = reloaded.rotateToken("mac-mini");
  assert.ok(rotated);
  assert.equal(closedCode, 4001);
  assert.equal(reloaded.verifyToken("mac-mini", token), false);
  assert.equal(reloaded.verifyToken("mac-mini", rotated.token), true);
  assert.equal(reloaded.getPublicSubagent("ios-builder")?.hostStatus, "offline");

  // Update subagent role & toggle enabled.
  const updatedSub = reloaded.updateSubagent("docs-reviewer", {
    enabled: false,
    presetPrompt: "Updated reviewer prompt",
  });
  assert.equal(updatedSub?.enabled, false);
  assert.equal(updatedSub?.presetPrompt, "Updated reviewer prompt");
  assert.equal(reloaded.getPublicAgent("mac-mini")?.exposedSubagentCount, 1);

  // Deleting host cascades to its exposed subagents.
  assert.equal(reloaded.deleteAgent("mac-mini"), true);
  assert.equal(reloaded.getPublicAgent("mac-mini"), null);
  assert.equal(reloaded.listPublicSubagents().length, 0);
});

test("HubRegistry persists manual agent order and appends new agents", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-order-"));
  const file = path.join(dir, "agents.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const reg = new HubRegistry(file);
  reg.createAgent({ id: "beta", displayName: "Beta" });
  reg.createAgent({ id: "alpha", displayName: "Alpha" });
  reg.createAgent({ id: "gamma", displayName: "Gamma" });
  assert.deepEqual(reg.listPublicAgents().map((a) => a.id), ["alpha", "beta", "gamma"]);

  assert.deepEqual(reg.reorderAgents(["gamma", "beta", "alpha"]).map((a) => a.id), ["gamma", "beta", "alpha"]);

  // Order survives a reload and does not reshuffle when a host goes online.
  const reloaded = new HubRegistry(file);
  assert.deepEqual(reloaded.listPublicAgents().map((a) => a.id), ["gamma", "beta", "alpha"]);
  reloaded.attachTunnel("beta", { close() {} }, {});
  assert.deepEqual(reloaded.listPublicAgents().map((a) => a.id), ["gamma", "beta", "alpha"]);

  // A newly created host joins the end once an explicit order exists.
  reloaded.createAgent({ id: "delta", displayName: "Delta" });
  assert.deepEqual(reloaded.listPublicAgents().map((a) => a.id), ["gamma", "beta", "alpha", "delta"]);

  assert.throws(() => reloaded.reorderAgents(["gamma", "beta"]), /every existing agent/);
  assert.throws(() => reloaded.reorderAgents(["gamma", "gamma", "beta", "alpha", "delta"]), /every existing agent/);
  assert.throws(() => reloaded.reorderAgents(["gamma", "beta", "alpha", "missing"]), /every existing agent/);
});

test("HubRegistry persists hashed access tokens, reloads v2 files, and prunes deleted agents", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-tokens-"));
  const file = path.join(dir, "agents.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const reg = new HubRegistry(file);
  reg.createAgent({ id: "ali-m", displayName: "ali-m" });
  reg.createAgent({ id: "win-local", displayName: "Windows Local" });

  const scoped = reg.createAccessToken({
    name: "Frontend Dev",
    description: "Only ali-m",
    role: "member",
    agents: ["ali-m", "win-local"],
  });
  const wildcard = reg.createAccessToken({
    name: "Ops Viewer",
    role: "member",
    agents: ["*"],
  });
  const admin = reg.createAccessToken({
    name: "Admin Backup",
    role: "admin",
    agents: ["ali-m"],
  });

  assert.match(scoped.token, /^pihub_tok_/);
  assert.deepEqual(scoped.accessToken.agents, ["ali-m", "win-local"]);
  assert.deepEqual(wildcard.accessToken.agents, ["*"]);
  assert.deepEqual(admin.accessToken.agents, ["*"]);

  // Plaintext token must never be written to disk.
  const rawDisk = readFileSync(file, "utf8");
  assert.equal(rawDisk.includes(scoped.token), false);
  assert.equal(rawDisk.includes(wildcard.token), false);

  const secretBeforeReload = reg.getSessionSecret();
  const reloaded = new HubRegistry(file);
  assert.equal(reloaded.getSessionSecret(), secretBeforeReload);
  assert.equal(reloaded.verifyAccessToken(scoped.token)?.id, scoped.accessToken.id);
  assert.equal(reloaded.verifyAccessToken("pihub_tok_invalid"), null);

  // Deleting an agent prunes it from scoped tokens without affecting wildcard tokens.
  reloaded.deleteAgent("win-local");
  assert.deepEqual(reloaded.getPublicAccessToken(scoped.accessToken.id)?.agents, ["ali-m"]);
  assert.deepEqual(reloaded.getPublicAccessToken(wildcard.accessToken.id)?.agents, ["*"]);

  // Deleting the last authorized agent leaves [] (NOT "*").
  reloaded.deleteAgent("ali-m");
  assert.deepEqual(reloaded.getPublicAccessToken(scoped.accessToken.id)?.agents, []);

  // Rotate & delete access token.
  const rotated = reloaded.rotateAccessToken(scoped.accessToken.id);
  assert.ok(rotated);
  assert.equal(reloaded.verifyAccessToken(scoped.token), null);
  assert.equal(reloaded.verifyAccessToken(rotated.token)?.id, scoped.accessToken.id);
  assert.equal(reloaded.deleteAccessToken(scoped.accessToken.id), true);
  assert.equal(reloaded.verifyAccessToken(rotated.token), null);
});
