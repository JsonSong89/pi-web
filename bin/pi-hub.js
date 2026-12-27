#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseArgs(argv) {
  const opts = {
    host: process.env.PI_HUB_HOST || "127.0.0.1",
    port: Number(process.env.PI_HUB_PORT || 30140),
    uiPort: Number(process.env.PI_HUB_UI_PORT || 0),
    uiUrl: process.env.PI_HUB_UI_URL || "",
    config: process.env.PI_HUB_CONFIG || "",
    registerSelf: process.env.PI_HUB_SELF_AGENT || "",
    dev: false,
    allowUnauthenticated: false,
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
    else if (arg === "-H" || arg === "--host") opts.host = next();
    else if (arg === "-p" || arg === "--port") opts.port = Number(next());
    else if (arg === "--ui-port") opts.uiPort = Number(next());
    else if (arg === "--ui-url") opts.uiUrl = next();
    else if (arg === "--config") opts.config = next();
    else if (arg === "--register-self") opts.registerSelf = next();
    else if (arg === "--dev") opts.dev = true;
    else if (arg === "--allow-unauthenticated") opts.allowUnauthenticated = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function helpText() {
  return `Usage: pi-hub [options]

Starts the unified Pi Web Hub + Relay Gateway service.

Options:
  -H, --host <host>           Bind address (default: 127.0.0.1; use 0.0.0.0 behind TLS reverse proxy)
  -p, --port <port>           Public/proxy Hub port (default: 30140)
  --ui-url <url>              Attach to an existing local pi-web UI server instead of spawning one
  --ui-port <port>            Internal loopback port for spawned Next.js UI (default: random free port)
  --config <path>             Path to Hub agent registry file (default: ~/.pi-hub/agents.json)
  --register-self <agent-id>  Also register & connect this VPS's own pi-web via loopback relay
  --dev                       Spawn "next dev" instead of "next start" for the UI server
  --allow-unauthenticated     Allow binding non-loopback host without PI_WEB_PASSWORD (not recommended)
  -h, --help                  Show this help message
`;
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

function probeServer(targetUrl) {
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

async function waitForServer(targetUrl, child, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Internal Next.js UI server exited prematurely with code ${child.exitCode}`);
    }
    if (await probeServer(targetUrl)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for internal UI server at ${targetUrl}`);
}

function resolveNextBin(pkgDir) {
  try {
    return require.resolve("next/dist/bin/next", { paths: [pkgDir] });
  } catch {
    return path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
  }
}

function readVersions(pkgDir) {
  let piWebVersion = "0.0.0";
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

  const password = process.env.PI_WEB_PASSWORD || "";
  if (!LOOPBACK_HOSTS.has(opts.host) && !password && !opts.allowUnauthenticated) {
    console.error(
      `Refusing to bind Hub on ${opts.host} without PI_WEB_PASSWORD.\n`
      + "Set PI_WEB_PASSWORD=<strong-password> (recommended behind HTTPS/WSS) or pass --allow-unauthenticated for a private VPN.",
    );
    process.exit(1);
  }

  const pkgDir = path.join(__dirname, "..");
  const versions = readVersions(pkgDir);

  const { HubRegistry } = await import(pathToFileURL(path.join(pkgDir, "hub", "registry.ts")).href);
  const { createHubServer } = await import(pathToFileURL(path.join(pkgDir, "hub", "server.ts")).href);
  const registry = new HubRegistry(opts.config || undefined);

  let selfAgent = null;
  if (opts.registerSelf) {
    const selfId = opts.registerSelf.trim().toLowerCase();
    const issued = registry.hasAgent(selfId)
      ? registry.rotateToken(selfId)
      : registry.createAgent({ id: selfId, displayName: selfId, description: "Hub host local Pi node" });
    if (issued) {
      selfAgent = { id: selfId, token: issued.token };
    }
  }

  let uiUrl = opts.uiUrl;
  let uiChild = null;
  if (!uiUrl) {
    const uiPort = opts.uiPort > 0 ? opts.uiPort : await findFreePort();
    uiUrl = `http://127.0.0.1:${uiPort}`;
    const nextBin = resolveNextBin(pkgDir);
    const nextCmd = opts.dev ? "dev" : "start";
    if (!opts.dev) {
      const nextDir = path.join(pkgDir, ".next");
      if (!fs.existsSync(nextDir)) {
        console.error("Error: .next build not found. Run `npm run build` first, or pass --dev / --ui-url.");
        process.exit(1);
      }
      const { preparePreviewSecrets } = require("./rotate-preview-secrets");
      if (!preparePreviewSecrets(nextDir)) process.exit(1);
    }

    console.info(`[pi-hub] starting internal Next.js UI (${nextCmd}) on ${uiUrl}...`);
    uiChild = spawn(process.execPath, [nextBin, nextCmd, "-H", "127.0.0.1", "-p", String(uiPort)], {
      cwd: pkgDir,
      env: {
        ...process.env,
        PI_WEB_HOSTNAME: opts.host,
        ...(selfAgent
          ? {
              PI_HUB_URL: `http://127.0.0.1:${opts.port}`,
              PI_HUB_AGENT_ID: selfAgent.id,
              PI_HUB_AGENT_TOKEN: selfAgent.token,
            }
          : {}),
      },
      stdio: "inherit",
      windowsHide: true,
    });
    await waitForServer(uiUrl, uiChild);
    console.info(`[pi-hub] internal UI ready at ${uiUrl}`);
  }

  const hub = createHubServer({
    uiTargetUrl: uiUrl,
    registry,
    password,
    serverVersion: versions.piWebVersion,
  });

  await new Promise((resolve, reject) => {
    hub.server.once("error", reject);
    hub.server.listen(opts.port, opts.host, () => {
      hub.server.removeListener("error", reject);
      resolve();
    });
  });

  console.info(`[pi-hub] Hub Gateway listening on http://${opts.host}:${opts.port}`);
  console.info(`[pi-hub] Tunnel endpoint: ws://${opts.host}:${opts.port}/_hub/tunnel`);

  let selfRelay = null;
  if (selfAgent) {
    const { RelayClient } = await import(pathToFileURL(path.join(pkgDir, "relay", "client.ts")).href);
    selfRelay = new RelayClient({
      hubUrl: `ws://127.0.0.1:${opts.port}`,
      agentId: selfAgent.id,
      token: selfAgent.token,
      targetUrl: uiUrl,
      targetPassword: password || undefined,
      meta: versions,
      onStateChange: (state, detail) => {
        console.info(`[pi-hub:self-relay:${selfAgent.id}] ${state}${detail ? ` (${detail})` : ""}`);
      },
    });
    selfRelay.start();
  }

  const shutdown = async () => {
    console.info("[pi-hub] shutting down...");
    if (selfRelay) await selfRelay.stop();
    await hub.close();
    if (uiChild && uiChild.exitCode === null) {
      uiChild.kill("SIGTERM");
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  if (uiChild) {
    uiChild.once("exit", (code) => {
      console.error(`[pi-hub] internal UI exited (${code}); shutting down Hub.`);
      void shutdown();
    });
  }
}

main().catch((err) => {
  console.error(`[pi-hub] fatal: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
