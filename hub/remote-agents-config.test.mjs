import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { resolveHubExtensionConfig } = await jiti.import("./extensions/pi-hub-remote-agents.ts");

test("resolveHubExtensionConfig falls back to the relay config file and prefers env", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-relay-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "relay.json");
  writeFileSync(file, JSON.stringify({
    hubUrl: "wss://hub.example.com",
    agentId: "RZ-PVE",
    token: "file-token",
  }));

  const fromFile = resolveHubExtensionConfig({ PI_HUB_RELAY_CONFIG: file });
  assert.equal(fromFile?.hubHttpUrl, "https://hub.example.com");
  assert.equal(fromFile?.agentId, "rz-pve");
  assert.equal(fromFile?.token, "file-token");

  const fromEnv = resolveHubExtensionConfig({
    PI_HUB_RELAY_CONFIG: file,
    PI_HUB_URL: "https://env.example.com",
    PI_HUB_AGENT_ID: "env-node",
    PI_HUB_AGENT_TOKEN: "env-token",
  });
  assert.equal(fromEnv?.hubHttpUrl, "https://env.example.com");
  assert.equal(fromEnv?.agentId, "env-node");
  assert.equal(fromEnv?.token, "env-token");

  assert.equal(resolveHubExtensionConfig({ PI_HUB_RELAY_CONFIG: path.join(dir, "missing.json") }), null);
});
