import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import {
  defineTool,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";

export const HUB_REMOTE_AGENTS_EXTENSION_NAME = "pi-hub-remote-agents";
const DEFAULT_WAIT_TIMEOUT_SEC = 1800;
const MAX_WAIT_TIMEOUT_SEC = Math.floor(2_147_483_647 / 1000);
const CATALOG_CACHE_TTL_MS = 10_000;

export interface HubExtensionConfig {
  hubHttpUrl: string;
  agentId: string;
  token: string;
}

interface CallableSubagent {
  name: string;
  displayName: string;
  agentId: string;
  hostDisplayName: string;
  hostStatus: "online" | "offline";
  hostPlatform?: string;
  rttMs: number | null;
  cwd: string;
  description: string;
  hasPresetPrompt: boolean;
  toolPreset?: "read-only" | "default" | string[];
  defaultModel?: string;
  thinkingLevel?: string;
  maxTimeoutSec: number;
}

interface DelegationRun {
  id: string;
  callerAgentId: string;
  callerSessionId?: string;
  subagentName: string;
  subagentDisplayName: string;
  targetAgentId: string;
  targetSessionId?: string;
  description: string;
  cwd: string;
  runInBackground: boolean;
  status: "starting" | "running" | "completed" | "failed" | "aborted" | "interrupted";
  lastProgress?: string;
  result?: string;
  error?: string;
  createdAt: string;
  completedAt?: string;
}

const TERMINAL_STATUSES = new Set<DelegationRun["status"]>([
  "completed",
  "failed",
  "aborted",
  "interrupted",
]);

export function toHubHttpBaseUrl(rawUrl: string): string {
  let normalized = rawUrl.trim().replace(/\/+$/, "");
  if (/^ws:\/\//i.test(normalized)) normalized = `http://${normalized.slice(5)}`;
  else if (/^wss:\/\//i.test(normalized)) normalized = `https://${normalized.slice(6)}`;
  else if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
  const parsed = new URL(normalized);
  parsed.pathname = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

interface RelayConfigFile {
  hubUrl?: string;
  agentId?: string;
  token?: string;
}

function readRelayConfigFile(env: NodeJS.ProcessEnv): RelayConfigFile | null {
  const filePath = env.PI_HUB_RELAY_CONFIG?.trim() || path.join(os.homedir(), ".pi-hub", "relay.json");
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    return {
      ...(typeof raw.hubUrl === "string" ? { hubUrl: raw.hubUrl } : {}),
      ...(typeof raw.agentId === "string" ? { agentId: raw.agentId } : {}),
      ...(typeof raw.token === "string" ? { token: raw.token } : {}),
    };
  } catch {
    return null;
  }
}

export function resolveHubExtensionConfig(env: NodeJS.ProcessEnv = process.env): HubExtensionConfig | null {
  const file = readRelayConfigFile(env);
  const rawUrl = env.PI_HUB_URL?.trim() || file?.hubUrl?.trim() || "";
  const agentId = (env.PI_HUB_AGENT_ID?.trim() || file?.agentId?.trim() || "").toLowerCase();
  const token = env.PI_HUB_AGENT_TOKEN?.trim() || file?.token?.trim() || "";
  if (!rawUrl || !agentId || !token) return null;
  try {
    return {
      hubHttpUrl: toHubHttpBaseUrl(rawUrl),
      agentId,
      token,
    };
  } catch {
    return null;
  }
}

export function isHubRemoteAgentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveHubExtensionConfig(env) !== null;
}

function formatRunText(run: DelegationRun): string {
  const label = `${run.subagentName}@${run.targetAgentId}`;
  const link = run.targetSessionId
    ? ` (inspect: /?agent=${encodeURIComponent(run.targetAgentId)}&session=${encodeURIComponent(run.targetSessionId)})`
    : "";
  if (run.status === "starting" || run.status === "running") {
    const progress = run.lastProgress ? ` — ${run.lastProgress}` : "";
    return `Remote subagent "${label}" (delegation ${run.id}) is ${run.status}${progress}.${link}`;
  }
  if (run.status === "completed") {
    const output = run.result?.trim();
    return output
      ? `Remote subagent "${label}" (delegation ${run.id}) completed.${link}\n\n${output}`
      : `Remote subagent "${label}" (delegation ${run.id}) completed without text output.${link}`;
  }
  if (run.status === "aborted") {
    return `Remote subagent "${label}" (delegation ${run.id}) was stopped.${link}`;
  }
  if (run.status === "interrupted") {
    return `Remote subagent "${label}" (delegation ${run.id}) was interrupted: ${run.error ?? "connection lost"}.${link}`;
  }
  const header = `Remote subagent "${label}" (delegation ${run.id}) failed: ${run.error ?? "Unknown error"}.${link}`;
  const partial = run.result?.trim();
  return partial ? `${header}\n\nOutput before failure:\n\n${partial}` : header;
}

function formatSubagentsList(subagents: readonly CallableSubagent[]): string {
  if (subagents.length === 0) {
    return "No remote Pi subagents are currently exposed on Pi Web Hub.";
  }
  return subagents.map((sub) => {
    const meta = [
      `host: ${sub.agentId} (${sub.hostStatus})`,
      `cwd: ${sub.cwd}`,
      sub.toolPreset === "read-only" ? "read-only" : undefined,
      sub.defaultModel ? `model: ${sub.defaultModel}` : undefined,
    ].filter(Boolean).join("; ");
    const desc = sub.description ? ` — ${sub.description}` : "";
    return `- ${sub.name} (${sub.displayName}; ${meta})${desc}`;
  }).join("\n");
}

function parseWaitTimeoutMs(seconds?: number): number {
  if (seconds === undefined) return DEFAULT_WAIT_TIMEOUT_SEC * 1000;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_TIMEOUT_SEC) {
    throw new Error(`wait_timeout must be an integer between 1 and ${MAX_WAIT_TIMEOUT_SEC} seconds.`);
  }
  return seconds * 1000;
}

async function hubFetchJson<T>(
  config: HubExtensionConfig,
  pathname: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const res = await fetch(`${config.hubHttpUrl}${pathname}`, {
    method: options.method ?? "GET",
    headers: {
      "X-Pi-Agent-Id": config.agentId,
      Authorization: `Bearer ${config.token}`,
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: options.signal,
  });
  const payload = await res.json().catch(() => ({})) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(payload.error ?? `Hub API ${pathname} failed (HTTP ${res.status})`);
  }
  return payload;
}

async function waitForDelegationViaSse(
  config: HubExtensionConfig,
  delegationId: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onUpdate?: (run: DelegationRun) => void,
): Promise<{ timedOut: boolean; run: DelegationRun | null }> {
  const controller = new AbortController();
  let timedOut = false;
  let lastRun: DelegationRun | null = null;

  const onCallerAbort = () => controller.abort();
  if (signal?.aborted) throw new Error("Remote subagent wait aborted");
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const res = await fetch(
      `${config.hubHttpUrl}/_hub/api/delegations/${encodeURIComponent(delegationId)}/events`,
      {
        headers: {
          Accept: "text/event-stream",
          "X-Pi-Agent-Id": config.agentId,
          Authorization: `Bearer ${config.token}`,
        },
        signal: controller.signal,
      },
    );
    if (!res.ok || !res.body) {
      throw new Error(`Failed to subscribe to delegation events (HTTP ${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];

    const processEvent = (): DelegationRun | null => {
      if (dataLines.length === 0) return null;
      const raw = dataLines.join("\n");
      dataLines = [];
      try {
        const parsed = JSON.parse(raw) as { type?: string; run?: DelegationRun };
        if (parsed.type === "run" && parsed.run) {
          lastRun = parsed.run;
          onUpdate?.(parsed.run);
          if (TERMINAL_STATUSES.has(parsed.run.status)) return parsed.run;
        }
      } catch {
        // Ignore malformed SSE frames.
      }
      return null;
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (line === "") {
          const settled = processEvent();
          if (settled) {
            await reader.cancel().catch(() => {});
            return { timedOut: false, run: settled };
          }
        } else if (line.startsWith("data:")) {
          dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }

    const settled = processEvent();
    if (settled) return { timedOut: false, run: settled };
    return { timedOut: false, run: lastRun };
  } catch (error) {
    if (timedOut) return { timedOut: true, run: lastRun };
    if (signal?.aborted) throw new Error("Remote subagent wait aborted");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

export function registerHubRemoteAgentsTools(pi: ExtensionAPI, explicitConfig?: HubExtensionConfig): void {
  const config = explicitConfig ?? resolveHubExtensionConfig();
  if (!config) return;

  let cachedSubagents: CallableSubagent[] = [];
  let cachedAt = 0;

  const fetchSubagents = async (force = false): Promise<CallableSubagent[]> => {
    if (!force && Date.now() - cachedAt < CATALOG_CACHE_TTL_MS) {
      return cachedSubagents;
    }
    try {
      const res = await hubFetchJson<{ subagents: CallableSubagent[] }>(config, "/_hub/api/delegations/subagents");
      cachedSubagents = Array.isArray(res.subagents) ? res.subagents : [];
      cachedAt = Date.now();
    } catch {
      // Keep last known catalog on brief Hub hiccup.
    }
    return cachedSubagents;
  };

  // Inject the up-to-date catalog of exposed folder-scoped subagents into each turn
  // so newly configured roles are immediately discoverable without /reload.
  // `before_agent_start`'s systemPrompt replaces the whole prompt, so append to the current one.
  pi.on("before_agent_start", async (event) => {
    const subagents = await fetchSubagents(true);
    if (subagents.length === 0) return;
    const section =
      `## Remote Pi Subagents Available via Hub\n`
      + `You can delegate tasks to named, project-scoped Pi subagents exposed on Pi Web Hub using the \`RemoteAgent\` tool (and inspect or control them with \`list_remote_agents\`, \`get_remote_agent_result\`, \`steer_remote_agent\`, \`stop_remote_agent\`). Each subagent runs in its configured project folder with its own project skills, extensions, and role instructions.\n`
      + `Currently exposed remote subagents:\n${formatSubagentsList(subagents)}`;
    const current = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
    return { systemPrompt: current ? `${current}\n\n${section}` : section };
  });

  pi.registerTool(defineTool({
    name: "list_remote_agents",
    label: "List remote subagents",
    description: "List all named, folder-scoped Pi subagents exposed on Pi Web Hub, including their host machine, project directory, online status, and role description.",
    parameters: Type.Object({}),
    async execute() {
      try {
        const subagents = await fetchSubagents(true);
        return {
          content: [{ type: "text", text: formatSubagentsList(subagents) }],
          details: { kind: "pi-hub-remote-agents-list", subagents },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: undefined,
          isError: true,
        };
      }
    },
  }));

  pi.registerTool(defineTool({
    name: "RemoteAgent",
    label: "Remote subagent",
    description: "Delegate a task to a named remote Pi subagent exposed on Pi Web Hub. Each subagent runs inside its configured project folder on its host machine with its own role prompt, skills, and extensions. Call list_remote_agents if you are unsure which subagent names are available.",
    promptSnippet: "Delegate a task to a named, project-scoped remote Pi subagent on the Hub",
    executionMode: "parallel",
    parameters: Type.Object({
      subagent_name: Type.Optional(Type.String({ description: "Exposed subagent name configured on the Hub (required for a new delegation; omit when resuming)." })),
      prompt: Type.String({ description: "Complete task instructions for the remote subagent." }),
      description: Type.String({ description: "Short activity label shown in the UI and target session title." }),
      resume: Type.Optional(Type.String({ description: "Existing delegation ID to continue in the same remote session." })),
      run_in_background: Type.Optional(Type.Boolean({ description: "Return immediately and automatically deliver the completion report when finished." })),
      wait_timeout: Type.Optional(Type.Integer({
        minimum: 1,
        maximum: MAX_WAIT_TIMEOUT_SEC,
        description: "Foreground wait budget in seconds (default 1800). On expiry the remote subagent keeps running and reports back automatically.",
      })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      try {
        const timeoutMs = parseWaitTimeoutMs(params.wait_timeout);
        const resumeId = params.resume?.trim() || undefined;
        const subagentName = params.subagent_name?.trim().toLowerCase() || "";
        if (!resumeId && !subagentName) {
          throw new Error("subagent_name is required when starting a new remote subagent delegation.");
        }

        const callerSessionId = ctx?.sessionManager?.getSessionId?.() ?? undefined;
        const started = await hubFetchJson<{ run: DelegationRun }>(config, "/_hub/api/delegations", {
          method: "POST",
          body: {
            callerSessionId,
            subagentName,
            prompt: params.prompt,
            description: params.description,
            ...(resumeId ? { resumeDelegationId: resumeId } : {}),
            runInBackground: Boolean(params.run_in_background),
          },
          signal,
        });

        const initialRun = started.run;
        onUpdate?.({
          content: [{ type: "text", text: formatRunText(initialRun) }],
          details: { kind: "pi-hub-remote-agent", run: initialRun },
        });

        if (initialRun.runInBackground) {
          const link = initialRun.targetSessionId
            ? ` Inspect live at /?agent=${encodeURIComponent(initialRun.targetAgentId)}&session=${encodeURIComponent(initialRun.targetSessionId)}.`
            : "";
          return {
            content: [{
              type: "text",
              text: `Remote subagent "${initialRun.subagentName}@${initialRun.targetAgentId}" started in background (delegation ID: ${initialRun.id}). Its report will arrive automatically when it finishes.${link}`,
            }],
            details: { kind: "pi-hub-remote-agent", run: initialRun },
          };
        }

        let latest = initialRun;
        try {
          const awaited = await waitForDelegationViaSse(
            config,
            initialRun.id,
            timeoutMs,
            signal,
            (run) => {
              latest = run;
              onUpdate?.({
                content: [{ type: "text", text: formatRunText(run) }],
                details: { kind: "pi-hub-remote-agent", run },
              });
            },
          );

          if (awaited.timedOut) {
            await hubFetchJson(config, `/_hub/api/delegations/${encodeURIComponent(initialRun.id)}/notify-on-complete`, {
              method: "POST",
            }).catch(() => {});
            return {
              content: [{
                type: "text",
                text: `Wait budget exhausted (${timeoutMs / 1000}s). ${formatRunText(awaited.run ?? latest)} The remote subagent continues running and will report back automatically.`,
              }],
              details: { kind: "pi-hub-remote-agent", run: awaited.run ?? latest },
            };
          }

          const finalRun = awaited.run ?? latest;
          if (TERMINAL_STATUSES.has(finalRun.status)) {
            await hubFetchJson(config, `/_hub/api/delegations/${encodeURIComponent(initialRun.id)}?consume=1`).catch(() => {});
          }
          return {
            content: [{ type: "text", text: formatRunText(finalRun) }],
            details: { kind: "pi-hub-remote-agent", run: finalRun },
            ...(finalRun.status === "failed" ? { isError: true } : {}),
          };
        } catch (waitError) {
          if (signal?.aborted) {
            await hubFetchJson(config, `/_hub/api/delegations/${encodeURIComponent(initialRun.id)}/stop`, {
              method: "POST",
            }).catch(() => {});
          }
          throw waitError;
        }
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: undefined,
          isError: true,
        };
      }
    },
  }));

  pi.registerTool(defineTool({
    name: "get_remote_agent_result",
    label: "Get remote subagent result",
    description: "Retrieve the latest status or final report of a remote Pi subagent delegation.",
    parameters: Type.Object({
      delegation_id: Type.String({ description: "Delegation ID returned by RemoteAgent." }),
      wait: Type.Optional(Type.Boolean({ description: "Wait until completion within wait_timeout." })),
      wait_timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_WAIT_TIMEOUT_SEC })),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const id = params.delegation_id.trim();
        let run: DelegationRun;
        if (params.wait) {
          const timeoutMs = parseWaitTimeoutMs(params.wait_timeout);
          const awaited = await waitForDelegationViaSse(config, id, timeoutMs, signal);
          if (awaited.timedOut) {
            const current = awaited.run ?? (await hubFetchJson<{ run: DelegationRun }>(config, `/_hub/api/delegations/${encodeURIComponent(id)}`)).run;
            return {
              content: [{ type: "text", text: `Wait budget exhausted (${timeoutMs / 1000}s). ${formatRunText(current)}` }],
              details: { kind: "pi-hub-remote-agent", run: current },
            };
          }
          run = awaited.run ?? (await hubFetchJson<{ run: DelegationRun }>(config, `/_hub/api/delegations/${encodeURIComponent(id)}`)).run;
        } else {
          run = (await hubFetchJson<{ run: DelegationRun }>(config, `/_hub/api/delegations/${encodeURIComponent(id)}`)).run;
        }
        if (TERMINAL_STATUSES.has(run.status)) {
          await hubFetchJson(config, `/_hub/api/delegations/${encodeURIComponent(id)}?consume=1`).catch(() => {});
        }
        return {
          content: [{ type: "text", text: formatRunText(run) }],
          details: { kind: "pi-hub-remote-agent", run },
          ...(run.status === "failed" ? { isError: true } : {}),
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: undefined,
          isError: true,
        };
      }
    },
  }));

  pi.registerTool(defineTool({
    name: "steer_remote_agent",
    label: "Steer remote subagent",
    description: "Send a steering instruction to a currently running remote Pi subagent delegation.",
    parameters: Type.Object({
      delegation_id: Type.String({ description: "Delegation ID returned by RemoteAgent." }),
      message: Type.String({ description: "Instruction to inject into the remote subagent." }),
    }),
    async execute(_toolCallId, params) {
      try {
        const id = params.delegation_id.trim();
        await hubFetchJson(config, `/_hub/api/delegations/${encodeURIComponent(id)}/steer`, {
          method: "POST",
          body: { message: params.message },
        });
        return {
          content: [{ type: "text", text: `Steering message sent to remote delegation ${id}.` }],
          details: undefined,
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: undefined,
          isError: true,
        };
      }
    },
  }));

  pi.registerTool(defineTool({
    name: "stop_remote_agent",
    label: "Stop remote subagent",
    description: "Stop a running remote Pi subagent delegation. Its session on the remote host is preserved and can be resumed later.",
    parameters: Type.Object({
      delegation_id: Type.String({ description: "Delegation ID returned by RemoteAgent." }),
    }),
    async execute(_toolCallId, params) {
      try {
        const id = params.delegation_id.trim();
        const stopped = await hubFetchJson<{ run: DelegationRun }>(
          config,
          `/_hub/api/delegations/${encodeURIComponent(id)}/stop`,
          { method: "POST" },
        );
        return {
          content: [{ type: "text", text: formatRunText(stopped.run) }],
          details: { kind: "pi-hub-remote-agent", run: stopped.run },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: undefined,
          isError: true,
        };
      }
    },
  }));
}

export function createHubRemoteAgentsExtension(explicitConfig?: HubExtensionConfig): InlineExtension {
  return {
    name: HUB_REMOTE_AGENTS_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      registerHubRemoteAgentsTools(pi, explicitConfig);
    },
  };
}

/** Standard Pi extension entrypoint (usable via `pi -e hub/extensions/pi-hub-remote-agents.ts`). */
export default function piHubRemoteAgentsExtension(pi: ExtensionAPI): void {
  registerHubRemoteAgentsTools(pi);
}
