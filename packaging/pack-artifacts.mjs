// Builds and packs two distinct release artifacts for Pi Web multi-agent deployments:
//
//   1. `pi-relay.tgz` (`@jsonsong89/pi-relay`, ~40 KB, ZERO npm dependencies):
//      Pure WebSocket tunnel client for hosts that already run `pi-web` (--target).
//      Bundles `ws` inline and ships `pi-hub-remote-agents.ts` for `pi-relay install-extension`.
//
//   2. `pi-web-full.tgz` (`@jsonsong89/pi-web`, prebuilt native Next.js):
//      Complete `pi-web` supporting standalone UI, `pi-web host --hub ...`,
//      `pi-web hub ...` / `pi-hub`, and `pi-relay`. Uses `next.config.mjs` (no @next/swc
//      download at runtime) and pre-bundled `.mjs` relay/hub modules (works inside node_modules/).
//
// Usage:
//   node packaging/pack-artifacts.mjs [--only relay|full] [--out-dir dist] [--version 0.26.1]
import { execFileSync, execSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { writeNextConfigMjs } from "./slim-next.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const NEXT_ROOT_SKIP = new Set([
  "cache",
  "dev",
  "trace",
  "trace-build",
  "types",
  "diagnostics",
]);

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function dirSizeBytes(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else total += statSync(full).size;
    }
  }
  return total;
}

function runNpmPack(stageDir, outFile) {
  const packOut = (
    process.platform === "win32"
      ? execSync("npm pack --silent", { cwd: stageDir, encoding: "utf8" })
      : execFileSync("npm", ["pack", "--silent"], { cwd: stageDir, encoding: "utf8" })
  ).trim();
  const tgzName = packOut.split(/\r?\n/).filter(Boolean).at(-1);
  if (!tgzName) throw new Error("npm pack did not output a tarball filename");

  const resolvedOut = resolve(outFile);
  mkdirSync(dirname(resolvedOut), { recursive: true });
  copyFileSync(join(stageDir, tgzName), resolvedOut);
  return {
    outFile: resolvedOut,
    tarballBytes: statSync(resolvedOut).size,
    stagedBytes: dirSizeBytes(stageDir),
  };
}

/**
 * Stage pure zero-dependency `@jsonsong89/pi-relay`.
 */
export async function stagePureRelay({
  repoRoot = REPO_ROOT,
  stageDir,
  version,
}) {
  const rootPkg = readJson(join(repoRoot, "package.json"));
  const resolvedVersion = version || rootPkg.version;
  mkdirSync(stageDir, { recursive: true });

  writeJson(join(stageDir, "package.json"), {
    name: "@jsonsong89/pi-relay",
    version: resolvedVersion,
    description: "Lightweight zero-dependency WebSocket relay connecting an existing local pi-web to Pi Web Hub",
    license: rootPkg.license || "MIT",
    engines: rootPkg.engines || { node: ">=22.19.0" },
    bin: {
      "pi-relay": "bin/pi-relay.js",
    },
    dependencies: {},
  });

  const binDir = join(stageDir, "bin");
  mkdirSync(binDir, { recursive: true });
  copyFileSync(join(repoRoot, "bin", "pi-relay.js"), join(binDir, "pi-relay.js"));

  // Bundle relay client + protocol + ws inline -> 0 runtime dependencies!
  const relayDir = join(stageDir, "relay");
  mkdirSync(relayDir, { recursive: true });
  await build({
    entryPoints: [join(repoRoot, "relay", "client.ts")],
    outfile: join(relayDir, "client.mjs"),
    bundle: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
    },
    logLevel: "warning",
  });

  // Ship remote-agents extension for `pi-relay install-extension`
  const extDir = join(stageDir, "hub", "extensions");
  mkdirSync(extDir, { recursive: true });
  copyFileSync(
    join(repoRoot, "hub", "extensions", "pi-hub-remote-agents.ts"),
    join(extDir, "pi-hub-remote-agents.ts"),
  );

  const licensePath = join(repoRoot, "LICENSE");
  if (existsSync(licensePath)) copyFileSync(licensePath, join(stageDir, "LICENSE"));

  return { stageDir, version: resolvedVersion };
}

export async function packPureRelay({
  repoRoot = REPO_ROOT,
  outFile = join(REPO_ROOT, "dist", "pi-relay.tgz"),
  version,
} = {}) {
  const workDir = mkdtempSync(join(tmpdir(), "pi-relay-pack-"));
  const stageDir = join(workDir, "pkg");
  try {
    const staged = await stagePureRelay({ repoRoot, stageDir, version });
    const packed = runNpmPack(stageDir, outFile);
    return { ...packed, version: staged.version };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function copyProdNext(srcNextDir, destNextDir) {
  if (!existsSync(join(srcNextDir, "BUILD_ID"))) {
    throw new Error(`Production .next build not found in ${srcNextDir}. Run "npm run build" first.`);
  }
  mkdirSync(destNextDir, { recursive: true });
  for (const entry of readdirSync(srcNextDir, { withFileTypes: true })) {
    if (NEXT_ROOT_SKIP.has(entry.name)) continue;
    if (entry.name.endsWith(".nft.json")) continue;
    cpSync(join(srcNextDir, entry.name), join(destNextDir, entry.name), {
      recursive: true,
      filter: (src) => !src.endsWith(".js.map") && !src.endsWith(".nft.json"),
    });
  }
}

/**
 * Stage full prebuilt `@jsonsong89/pi-web` supporting `pi-web`, `pi-web host`, `pi-web hub` / `pi-hub`, and `pi-relay`.
 */
export async function stagePiWebFull({
  repoRoot = REPO_ROOT,
  stageDir,
  version,
}) {
  const rootPkg = readJson(join(repoRoot, "package.json"));
  const resolvedVersion = version || rootPkg.version;
  mkdirSync(stageDir, { recursive: true });

  writeJson(join(stageDir, "package.json"), {
    name: "@jsonsong89/pi-web",
    version: resolvedVersion,
    description: "Pi Web complete package supporting standalone UI, Hub gateway (pi-web hub), and Host mode (pi-web host)",
    license: rootPkg.license || "MIT",
    engines: rootPkg.engines || { node: ">=22.19.0" },
    bin: {
      "pi-web": "bin/pi-web.js",
      "pi-hub": "bin/pi-hub.js",
      "pi-relay": "bin/pi-relay.js",
    },
    scripts: {
      postinstall: "node bin/prepare-terminal.js",
    },
    dependencies: rootPkg.dependencies || {},
  });

  // 1. All bin/ entrypoints and helper scripts
  cpSync(join(repoRoot, "bin"), join(stageDir, "bin"), { recursive: true });

  // 2. Compiled .mjs modules for relay & hub (works cleanly inside node_modules/ under npm i -g)
  const relayDir = join(stageDir, "relay");
  mkdirSync(relayDir, { recursive: true });
  await build({
    entryPoints: [join(repoRoot, "relay", "client.ts")],
    outfile: join(relayDir, "client.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["ws"],
    logLevel: "warning",
  });

  const hubDir = join(stageDir, "hub");
  mkdirSync(hubDir, { recursive: true });
  const toPosix = (p) => p.replace(/\\/g, "/");
  await build({
    stdin: {
      contents: [
        `export { HubRegistry } from ${JSON.stringify(toPosix(join(repoRoot, "hub", "registry.ts")))};`,
        `export { createHubServer } from ${JSON.stringify(toPosix(join(repoRoot, "hub", "server.ts")))};`,
      ].join("\n"),
      resolveDir: repoRoot,
      sourcefile: "hub-entry.ts",
      loader: "ts",
    },
    outfile: join(hubDir, "bundle.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    tsconfig: join(repoRoot, "tsconfig.json"),
    external: ["ws"],
    logLevel: "warning",
  });

  const extDir = join(hubDir, "extensions");
  mkdirSync(extDir, { recursive: true });
  copyFileSync(
    join(repoRoot, "hub", "extensions", "pi-hub-remote-agents.ts"),
    join(extDir, "pi-hub-remote-agents.ts"),
  );

  // 3. Convert next.config.ts -> next.config.mjs (prevents @next/swc download on `next start`)
  copyFileSync(join(repoRoot, "next.config.ts"), join(stageDir, "next.config.ts"));
  await writeNextConfigMjs(stageDir);

  // 4. Production .next/ build & public/ assets
  copyProdNext(join(repoRoot, ".next"), join(stageDir, ".next"));
  if (existsSync(join(repoRoot, "public"))) {
    cpSync(join(repoRoot, "public"), join(stageDir, "public"), { recursive: true });
  }

  const licensePath = join(repoRoot, "LICENSE");
  if (existsSync(licensePath)) copyFileSync(licensePath, join(stageDir, "LICENSE"));

  return { stageDir, version: resolvedVersion };
}

export async function packPiWebFull({
  repoRoot = REPO_ROOT,
  outFile = join(REPO_ROOT, "dist", "pi-web-full.tgz"),
  version,
} = {}) {
  const workDir = mkdtempSync(join(tmpdir(), "pi-web-full-pack-"));
  const stageDir = join(workDir, "pkg");
  try {
    const staged = await stagePiWebFull({ repoRoot, stageDir, version });
    const packed = runNpmPack(stageDir, outFile);
    return { ...packed, version: staged.version };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = { only: "both", outDir: join(REPO_ROOT, "dist"), version: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--only" && argv[i + 1]) opts.only = argv[++i];
    else if (arg === "--out-dir" && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === "--version" && argv[i + 1]) opts.version = argv[++i];
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write("Usage: node packaging/pack-artifacts.mjs [--only relay|full|both] [--out-dir dist] [--version x.y.z]\n");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (import.meta.main) {
  const opts = parseCliArgs(process.argv.slice(2));
  const fmt = (b) => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${(b / 1024).toFixed(1)} KB`;

  if (opts.only === "both" || opts.only === "relay") {
    const res = await packPureRelay({
      outFile: join(opts.outDir, "pi-relay.tgz"),
      version: opts.version,
    });
    console.info(`[pack-artifacts] pi-relay (v${res.version}, 0 deps): staged ${fmt(res.stagedBytes)} -> ${res.outFile} (${fmt(res.tarballBytes)})`);
  }
  if (opts.only === "both" || opts.only === "full") {
    const res = await packPiWebFull({
      outFile: join(opts.outDir, "pi-web-full.tgz"),
      version: opts.version,
    });
    console.info(`[pack-artifacts] pi-web-full (v${res.version}): staged ${fmt(res.stagedBytes)} -> ${res.outFile} (${fmt(res.tarballBytes)})`);
  }
}
