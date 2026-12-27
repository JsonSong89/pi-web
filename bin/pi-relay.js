#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function parseArgs(argv) {
  const opts = {
    hub: process.env.PI_HUB_URL || "",
    name: process.env.PI_HUB_AGENT_ID || "",
    token: process.env.PI_HUB_AGENT_TOKEN || "",
    target: process.env.PI_RELAY_TARGET || "",
    spawnLocal: false,
    dev: false,
    port: 0,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--hub") opts.hub = next();
    else if (arg === "--name" || arg === "--agent") opts.name = next();
    else if (arg === "--token") opts.token = next();
    else if (arg === "--target") opts.target = next();
    else if (arg === "--spawn") opts.spawnLocal = true;
    else if (arg === "--dev") opts.dev = true;
    else if (arg === "--port") opts.port = Number(next());
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function helpText() {
  return `Usage: pi-relay --hub <wss://hub-url> --name <agent-id> --token <token> [options]

Connects a local pi-web instance to a remote Pi Web Hub over an outbound WebSocket tunnel.

Options:
  --hub <url>       Hub URL (e.g. wss://hub.example.com or ws://127.0.0.1:30140)
  --name <id>       Registered agent ID (lowercase letters, digits, "-" or "_")
  --token <secret>  Agent authentication token issued by the Hub
  --target <url>    Existing local pi-web URL (default: http://127.0.0.1:30141)
  --spawn           Automatically spawn a loopback-only local pi-web process
  --port <port>     Loopback port to use with --spawn (default: random free port)
  --dev             With --spawn, launch "next dev" instead of "next start"
  -h, --help        Show this help message
`;
}

function readVersions(pkgDir) {
  let piWebVersion;
  let piVersion;
  try {
    piWebVersion = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
  } catch { /* ignore */ }
  try {
    piVersion = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8"),
    ).version;
  } catch { /* ignore */ }
  return { piWebVersion, piVersion };
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function probeLocalServer(targetUrl) {
  return new Promise((resolve) => {
    const req = http.get(new URL("/api/web-auth", targetUrl), { timeout: 1_500 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForLocalServer(targetUrl, child, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Local pi-web exited prematurely with code ${child.exitCode}`);
    }
    if (await probeLocalServer(targetUrl)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for local pi-web at ${targetUrl}`);
}

function resolveNextBin(pkgDir) {
  try {
    return require.resolve("next/dist/bin/next", { paths: [pkgDir] });
  } catch {
    return path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (opts.help) {
    process.stdout.write(helpText());
    process.exit(0);
  }
  if (!opts.hub || !opts.name || !opts.token) {
    console.error("Error: --hub, --name, and --token are required.\n");
    process.stderr.write(helpText());
    process.exit(1);
  }

  const pkgDir = path.join(__dirname, "..");
  const versions = readVersions(pkgDir);
  let targetUrl = opts.target || "http://127.0.0.1:30141";
  let spawnedChild = null;

  if (opts.spawnLocal) {
    const port = opts.port > 0 ? opts.port : await findFreePort();
    targetUrl = `http://127.0.0.1:${port}`;
    const nextBin = resolveNextBin(pkgDir);
    const nextCmd = opts.dev ? "dev" : "start";
    if (!opts.dev) {
      const nextDir = path.join(pkgDir, ".next");
      if (!fs.existsSync(nextDir)) {
        console.error("Error: .next build not found. Run `npm run build` first, or pass --dev.");
        process.exit(1);
      }
      const { preparePreviewSecrets } = require("./rotate-preview-secrets");
      if (!preparePreviewSecrets(nextDir)) process.exit(1);
    }

    const childEnv = {
      ...process.env,
      PI_WEB_HOSTNAME: "127.0.0.1",
      PI_HUB_URL: opts.hub,
      PI_HUB_AGENT_ID: opts.name,
      PI_HUB_AGENT_TOKEN: opts.token,
    };
    // Loopback child is reachable only via the authenticated Hub tunnel.
    delete childEnv.PI_WEB_PASSWORD;

    console.info(`[pi-relay] starting local pi-web (${nextCmd}) on ${targetUrl}...`);
    spawnedChild = spawn(process.execPath, [nextBin, nextCmd, "-H", "127.0.0.1", "-p", String(port)], {
      cwd: pkgDir,
      env: childEnv,
      stdio: "inherit",
      windowsHide: true,
    });
    await waitForLocalServer(targetUrl, spawnedChild);
    console.info(`[pi-relay] local pi-web is ready at ${targetUrl}`);
  }

  const { RelayClient } = await import(pathToFileURL(path.join(pkgDir, "relay", "client.ts")).href);
  const client = new RelayClient({
    hubUrl: opts.hub,
    agentId: opts.name,
    token: opts.token,
    targetUrl,
    meta: versions,
    onStateChange: (state, detail) => {
      const suffix = detail ? ` (${detail})` : "";
      console.info(`[pi-relay:${opts.name}] ${state}${suffix}`);
    },
  });

  const shutdown = async () => {
    await client.stop();
    if (spawnedChild && spawnedChild.exitCode === null) {
      spawnedChild.kill("SIGTERM");
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  if (spawnedChild) {
    spawnedChild.once("exit", (code) => {
      console.error(`[pi-relay] local pi-web exited (${code}); stopping relay.`);
      void client.stop().finally(() => process.exit(code || 1));
    });
  }

  client.start();
}

main().catch((err) => {
  console.error(`[pi-relay] fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
