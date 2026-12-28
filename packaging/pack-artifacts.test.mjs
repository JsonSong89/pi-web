import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packPiWebFull, packPureRelay, stagePiWebFull, stagePureRelay } from "./pack-artifacts.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const HAS_PROD_BUILD = existsSync(join(REPO_ROOT, ".next", "BUILD_ID"));

const workDir = mkdtempSync(join(tmpdir(), "pi-artifacts-test-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

test("pure pi-relay artifact has zero dependencies, bundles ws inline, and installs extension", async () => {
  const stageDir = join(workDir, "relay-stage");
  await stagePureRelay({ repoRoot: REPO_ROOT, stageDir });

  const pkg = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@jsonsong89/pi-relay");
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.bin, { "pi-relay": "bin/pi-relay.js" });
  assert.equal(existsSync(join(stageDir, ".next")), false);
  assert.equal(existsSync(join(stageDir, "node_modules")), false);
  assert.equal(existsSync(join(stageDir, "relay", "client.mjs")), true);

  // Import bundled client.mjs without any node_modules directory present!
  const mod = await import(pathToFileURL(join(stageDir, "relay", "client.mjs")).href);
  assert.equal(typeof mod.RelayClient, "function");

  // CLI --help works with zero node_modules
  const helpRes = spawnSync(process.execPath, [join(stageDir, "bin", "pi-relay.js"), "--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--target <url>/);

  // Deprecated --spawn gives helpful migration hint pointing to `pi-web host`
  const spawnRes = spawnSync(process.execPath, [join(stageDir, "bin", "pi-relay.js"), "--spawn"], { encoding: "utf8" });
  assert.equal(spawnRes.status, 1);
  assert.match(spawnRes.stderr, /pi-web host/);

  // install-extension copies pi-hub-remote-agents.ts cleanly
  const extTargetDir = join(workDir, "ext-out");
  const extRes = spawnSync(
    process.execPath,
    [join(stageDir, "bin", "pi-relay.js"), "install-extension", "--dir", extTargetDir],
    { encoding: "utf8" },
  );
  assert.equal(extRes.status, 0);
  assert.equal(existsSync(join(extTargetDir, "pi-hub-remote-agents.ts")), true);

  // Pack tarball and verify tiny size (< 150 KB!)
  const packed = await packPureRelay({ repoRoot: REPO_ROOT, outFile: join(workDir, "pi-relay.tgz") });
  assert.ok(packed.tarballBytes > 10_000 && packed.tarballBytes < 150_000, `Unexpected pi-relay.tgz size: ${packed.tarballBytes}`);

  // Standalone pi-relay must stay alive during reconnect backoff (regression test for reconnectTimer.unref)
  const unusedPort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
  let output = "";
  const child = spawn(
    process.execPath,
    [join(stageDir, "bin", "pi-relay.js"), "--hub", `ws://127.0.0.1:${unusedPort}`, "--name", "stay-alive-test", "--token", "pihub_test"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.on("data", (d) => { output += d.toString(); });
  child.stderr.on("data", (d) => { output += d.toString(); });
  try {
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(child.exitCode, null, `Standalone pi-relay exited prematurely during reconnect! output:\n${output}`);
    assert.match(output, /reconnecting/);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
  }
});

test("pi-web-full artifact stages native Next.js build with next.config.mjs and host/hub bundles", { skip: !HAS_PROD_BUILD }, async () => {
  const stageDir = join(workDir, "full-stage");
  await stagePiWebFull({ repoRoot: REPO_ROOT, stageDir });

  const pkg = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@jsonsong89/pi-web");
  assert.equal(pkg.bin["pi-web"], "bin/pi-web.js");
  assert.equal(pkg.bin["pi-hub"], "bin/pi-hub.js");
  assert.equal(pkg.bin["pi-relay"], "bin/pi-relay.js");
  assert.equal(existsSync(join(stageDir, "next.config.mjs")), true);
  assert.equal(existsSync(join(stageDir, "next.config.ts")), false);
  assert.equal(existsSync(join(stageDir, "relay", "client.mjs")), true);
  assert.equal(existsSync(join(stageDir, "hub", "bundle.mjs")), true);
  assert.equal(existsSync(join(stageDir, ".next", "BUILD_ID")), true);
  assert.equal(existsSync(join(stageDir, ".next", "cache")), false);

  // Verify `pi-web host --help` and `pi-web hub --help` dispatch cleanly
  const hostHelp = spawnSync(process.execPath, [join(stageDir, "bin", "pi-web.js"), "host", "--help"], { encoding: "utf8" });
  assert.equal(hostHelp.status, 0);
  assert.match(hostHelp.stdout, /Usage: pi-web host/);

  const hubHelp = spawnSync(process.execPath, [join(stageDir, "bin", "pi-web.js"), "hub", "--help"], { encoding: "utf8" });
  assert.equal(hubHelp.status, 0);
  assert.match(hubHelp.stdout, /Usage: pi-hub/);

  const packed = await packPiWebFull({ repoRoot: REPO_ROOT, outFile: join(workDir, "pi-web-full.tgz") });
  assert.equal(existsSync(packed.outFile), true);
  assert.ok(packed.tarballBytes > 1_000_000, `Expected full tarball > 1MB, got ${packed.tarballBytes}`);
});
