#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function parseArgs(argv) {
  if (argv[0] === "install-extension") {
    let dir = path.join(os.homedir(), ".pi", "agent", "extensions");
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === "--dir" && argv[i + 1]) dir = argv[++i];
      else if (argv[i] === "-h" || argv[i] === "--help") return { help: true };
      else throw new Error(`Unknown option: ${argv[i]}`);
    }
    return { command: "install-extension", dir, help: false };
  }

  const opts = {
    command: "relay",
    hub: process.env.PI_HUB_URL || "",
    name: process.env.PI_HUB_AGENT_ID || "",
    token: process.env.PI_HUB_AGENT_TOKEN || "",
    target: process.env.PI_RELAY_TARGET || "http://127.0.0.1:30141",
    targetPassword: process.env.PI_RELAY_TARGET_PASSWORD || "",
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
    else if (arg === "--target-password") opts.targetPassword = next();
    else if (arg === "--spawn") {
      throw new Error(
        "`--spawn` has moved to `pi-web host --hub <url> --name <id> --token <token>`.\n"
        + "`pi-relay` now only relays an existing local pi-web instance (--target).",
      );
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function helpText() {
  return `Usage:
  pi-relay --hub <wss://hub-url> --name <agent-id> --token <token> [--target <url>]
  pi-relay install-extension [--dir <path>]

Lightweight WebSocket tunnel client that connects an existing local pi-web
instance to a remote Pi Web Hub. (If this host does not run pi-web yet, install
the full pi-web package and run \`pi-web host --hub ...\` instead.)

Options:
  --hub <url>              Hub URL (e.g. wss://hub.example.com)
  --name <id>              Registered agent ID (lowercase letters, digits, "-" or "_")
  --token <secret>         Agent authentication token issued by the Hub
  --target <url>           Local pi-web URL (default: http://127.0.0.1:30141)
  --target-password <pwd>  Optional password if local pi-web has PI_WEB_PASSWORD enabled
  -h, --help               Show this help message

Subcommands:
  install-extension        Copy pi-hub-remote-agents.ts into ~/.pi/agent/extensions/
                           so a standalone/upstream pi-web can call Hub subagents.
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

function relayConfigPath(env = process.env) {
  return env.PI_HUB_RELAY_CONFIG?.trim() || path.join(os.homedir(), ".pi-hub", "relay.json");
}

function writeRelayConfig(opts) {
  try {
    const file = relayConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify({
      hubUrl: opts.hub,
      agentId: opts.name,
      token: opts.token,
      targetUrl: opts.target,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (err) {
    console.warn(`[pi-relay] could not write ${relayConfigPath()}: ${err instanceof Error ? err.message : err}`);
  }
}

function clearRelayConfig() {
  try {
    const file = relayConfigPath();
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && parsed.pid === process.pid) fs.rmSync(file, { force: true });
  } catch {
    // Missing or already replaced.
  }
}

function installExtension(pkgDir, destDir) {
  const src = path.join(pkgDir, "hub", "extensions", "pi-hub-remote-agents.ts");
  if (!fs.existsSync(src)) {
    console.error(`Extension source not found at ${src}`);
    process.exit(1);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "pi-hub-remote-agents.ts");
  fs.copyFileSync(src, dest);
  console.info(`[pi-relay] installed remote-agents extension to ${dest}`);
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

  const pkgDir = path.join(__dirname, "..");

  if (opts.command === "install-extension") {
    installExtension(pkgDir, opts.dir);
    process.exit(0);
  }

  if (!opts.hub || !opts.name || !opts.token) {
    console.error("Error: --hub, --name, and --token are required.\n");
    process.stderr.write(helpText());
    process.exit(1);
  }

  const versions = readVersions(pkgDir);
  const relayMjs = path.join(pkgDir, "relay", "client.mjs");
  const relayEntry = fs.existsSync(relayMjs) ? relayMjs : path.join(pkgDir, "relay", "client.ts");
  const { RelayClient } = await import(pathToFileURL(relayEntry).href);

  writeRelayConfig(opts);
  console.info(`[pi-relay:${opts.name}] relaying ${opts.target} -> ${opts.hub}`);
  const client = new RelayClient({
    hubUrl: opts.hub,
    agentId: opts.name,
    token: opts.token,
    targetUrl: opts.target,
    targetPassword: opts.targetPassword || undefined,
    meta: versions,
    onStateChange: (state, detail) => {
      const suffix = detail ? ` (${detail})` : "";
      console.info(`[pi-relay:${opts.name}] ${state}${suffix}`);
    },
  });

  const shutdown = async () => {
    await client.stop();
    clearRelayConfig();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  client.start();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[pi-relay] fatal: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = { main };
