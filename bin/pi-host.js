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
    port: Number(process.env.PI_HOST_PORT || 0),
    dev: false,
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
    else if (arg === "-p" || arg === "--port") opts.port = Number(next());
    else if (arg === "--dev") opts.dev = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function helpText() {
  return `Usage: pi-web host --hub <wss://hub-url> --name <agent-id> --token <token> [options]

Starts a loopback-only local pi-web server and connects it to a Pi Web Hub over
an outbound WebSocket tunnel (all-in-one host mode, with RemoteAgent tools auto-wired).

Options:
  --hub <url>       Hub URL (e.g. wss://hub.example.com)
  --name <id>       Registered agent ID (lowercase letters, digits, "-" or "_")
  --token <secret>  Agent authentication token issued by the Hub
  -p, --port <port> Loopback port for local pi-web (default: random free port)
  --dev             Launch "next dev" instead of "next start"
  -h, --help        Show this help message

Environment:
  PI_HUB_URL          Default for --hub
  PI_HUB_AGENT_ID     Default for --name
  PI_HUB_AGENT_TOKEN  Default for --token
  PI_HOST_PORT        Default for --port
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
    try {
      const nextPkg = require.resolve("next/package.json", { paths: [pkgDir] });
      return path.join(path.dirname(nextPkg), "dist", "bin", "next");
    } catch {
      return path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
    }
  }
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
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
  const port = opts.port > 0 ? opts.port : await findFreePort();
  const targetUrl = `http://127.0.0.1:${port}`;
  const nextBin = resolveNextBin(pkgDir);
  const nextCmd = opts.dev ? "dev" : "start";

  if (!opts.dev) {
    const nextDir = path.join(pkgDir, ".next");
    if (!fs.existsSync(nextDir)) {
      console.error("Error: .next build not found. Run `npm run build` first, or install the prebuilt pi-web package.");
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

  console.info(`[pi-web:host] starting local pi-web (${nextCmd}) on ${targetUrl}...`);
  const spawnedChild = spawn(process.execPath, [nextBin, nextCmd, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: pkgDir,
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
  });
  await waitForLocalServer(targetUrl, spawnedChild);
  console.info(`[pi-web:host] local pi-web is ready at ${targetUrl}`);

  const relayMjs = path.join(pkgDir, "relay", "client.mjs");
  const relayEntry = fs.existsSync(relayMjs) ? relayMjs : path.join(pkgDir, "relay", "client.ts");
  const { RelayClient } = await import(pathToFileURL(relayEntry).href);

  const client = new RelayClient({
    hubUrl: opts.hub,
    agentId: opts.name,
    token: opts.token,
    targetUrl,
    meta: versions,
    onStateChange: (state, detail) => {
      const suffix = detail ? ` (${detail})` : "";
      console.info(`[pi-web:host:${opts.name}] ${state}${suffix}`);
    },
  });

  const shutdown = async () => {
    await client.stop();
    if (spawnedChild.exitCode === null) {
      spawnedChild.kill("SIGTERM");
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  spawnedChild.once("exit", (code) => {
    console.error(`[pi-web:host] local pi-web exited (${code}); stopping host relay.`);
    void client.stop().finally(() => process.exit(code || 1));
  });

  client.start();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[pi-web:host] fatal: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = { main };
