/**
 * Browser-side Hub mode detector, multi-tab request router, and agent/subagent registry client.
 *
 * When Pi Web runs standalone (without the Hub Gateway), `GET /_hub/api/agents`
 * answers 404 and this module stays completely dormant with zero overhead.
 */

import { clearSessionViewCache } from "./session-view-cache";

export type HubToolPreset = "default" | "read-only" | string[];
export type HubAccessRole = "admin" | "member";

export interface HubAuthPublicInfo {
  kind: "open" | "password" | "token";
  role: HubAccessRole;
  agents: string[];
  tokenId?: string;
  name?: string;
}

export interface HubAccessTokenInfo {
  id: string;
  name: string;
  description: string;
  tokenPrefix: string;
  role: HubAccessRole;
  agents: string[];
  enabled: boolean;
  expired: boolean;
  expiresAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface HubAgentInfo {
  id: string;
  displayName: string;
  description: string;
  createdAt: string;
  status: "online" | "offline";
  connectedAt: string | null;
  lastPongAt: string | null;
  rttMs: number | null;
  meta: {
    hostname?: string;
    platform?: string;
    piWebVersion?: string;
    piVersion?: string;
  } | null;
  exposedSubagentCount: number;
}

export interface HubExposedSubagentInfo {
  name: string;
  displayName: string;
  agentId: string;
  cwd: string;
  description: string;
  presetPrompt: string;
  toolPreset?: HubToolPreset;
  defaultModel?: string;
  thinkingLevel?: string;
  maxConcurrent: number;
  maxTimeoutSec: number;
  enabled: boolean;
  createdAt: string;
  hostStatus: "online" | "offline";
  hostDisplayName: string;
  hostPlatform?: string;
  rttMs: number | null;
}

export interface RemoteDirBrowseResult {
  path: string;
  parentPath: string | null;
  drives?: string[];
  directories: Array<{ name: string; path: string }>;
}

export interface RemoteProjectEntry {
  cwd: string;
  projectRoot?: string;
  sessionCount: number;
  lastModified: string;
}

export interface RemoteCwdInspectResult {
  valid: boolean;
  cwd?: string;
  projectRoot?: string;
  skills?: Array<{ name: string; scope?: string; description?: string }>;
  error?: string;
}

export type HubModeStatus = "probing" | "standalone" | "hub";

export interface HubStateSnapshot {
  status: HubModeStatus;
  agents: readonly HubAgentInfo[];
  subagents: readonly HubExposedSubagentInfo[];
  activeAgent: string | null;
  serverVersion: string | null;
  auth: HubAuthPublicInfo | null;
}

const HUB_AGENT_COOKIE = "pi_hub_agent";
const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HUB_LOCAL_API_PREFIXES = ["/_hub/", "/api/web-auth", "/api/push"];

let state: HubStateSnapshot = {
  status: "probing",
  agents: [],
  subagents: [],
  activeAgent: null,
  serverVersion: null,
  auth: null,
};

let initialized = false;
let rawFetch: typeof window.fetch | null = null;
let rawEventSource: typeof window.EventSource | null = null;
let hubEventSource: EventSource | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try { listener(); } catch { /* ignore */ }
  }
}

function setState(patch: Partial<HubStateSnapshot>): void {
  state = { ...state, ...patch };
  (globalThis as { __piHubActiveAgent?: string | null }).__piHubActiveAgent =
    state.status === "hub" ? state.activeAgent : null;
  emit();
}

export function getHubSnapshot(): HubStateSnapshot {
  return state;
}

export function subscribeHubState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveHubAgent(): string | null {
  return state.status === "hub" ? state.activeAgent : null;
}

export function isHubAdminUser(snapshot: HubStateSnapshot = state): boolean {
  return snapshot.auth ? snapshot.auth.role === "admin" : true;
}

export function isValidHubAgentId(value: string): boolean {
  return AGENT_ID_PATTERN.test(value);
}

function readAgentFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("agent")?.trim().toLowerCase() ?? "";
  return isValidHubAgentId(raw) ? raw : null;
}

function readAgentFromCookie(): string | null {
  if (typeof document === "undefined") return null;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 0 || trimmed.slice(0, eq) !== HUB_AGENT_COOKIE) continue;
    let raw = trimmed.slice(eq + 1);
    try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
    raw = raw.trim().toLowerCase();
    return isValidHubAgentId(raw) ? raw : null;
  }
  return null;
}

function setAgentCookie(agentId: string | null): void {
  if (typeof document === "undefined") return;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  if (!agentId) {
    document.cookie = `${HUB_AGENT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    return;
  }
  document.cookie = `${HUB_AGENT_COOKIE}=${encodeURIComponent(agentId)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

function shouldRouteUrl(rawUrl: string): URL | null {
  if (typeof window === "undefined") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, window.location.origin);
  } catch {
    return null;
  }
  if (parsed.origin !== window.location.origin) return null;
  if (!parsed.pathname.startsWith("/api/") && parsed.pathname !== "/api") return null;
  for (const prefix of HUB_LOCAL_API_PREFIXES) {
    if (parsed.pathname === prefix || parsed.pathname.startsWith(prefix)) return null;
  }
  return parsed;
}

function installNetworkShims(): void {
  if (typeof window === "undefined" || rawFetch !== null) return;
  rawFetch = window.fetch.bind(window);
  rawEventSource = window.EventSource;

  const originalFetch = rawFetch;
  window.fetch = function hubRoutedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const active = getActiveHubAgent();
    if (!active) return originalFetch(input, init);

    const urlString = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

    if (!shouldRouteUrl(urlString)) {
      return originalFetch(input, init);
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has("X-Pi-Agent")) {
      headers.set("X-Pi-Agent", active);
    }
    return originalFetch(input, { ...init, headers });
  };

  const OriginalEventSource = rawEventSource;
  if (OriginalEventSource) {
    const HubEventSource = function (this: EventSource, url: string | URL, eventSourceInitDict?: EventSourceInit) {
      const active = getActiveHubAgent();
      let targetUrl = typeof url === "string" ? url : url.href;
      if (active) {
        const parsed = shouldRouteUrl(targetUrl);
        if (parsed && !parsed.searchParams.has("__agent")) {
          parsed.searchParams.set("__agent", active);
          targetUrl = `${parsed.pathname}${parsed.search}`;
        }
      }
      return new OriginalEventSource(targetUrl, eventSourceInitDict);
    } as unknown as typeof EventSource;
    HubEventSource.prototype = OriginalEventSource.prototype;
    Object.defineProperties(HubEventSource, {
      CONNECTING: { value: OriginalEventSource.CONNECTING },
      OPEN: { value: OriginalEventSource.OPEN },
      CLOSED: { value: OriginalEventSource.CLOSED },
    });
    window.EventSource = HubEventSource;
  }
}

function nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return (rawFetch ?? window.fetch.bind(window))(input, init);
}

function openHubEventStream(): void {
  if (typeof window === "undefined" || hubEventSource) return;
  const EventSourceCtor = rawEventSource ?? window.EventSource;
  if (!EventSourceCtor) return;
  const es = new EventSourceCtor("/_hub/api/events");
  hubEventSource = es;
  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data) as {
        type?: string;
        agents?: HubAgentInfo[];
        subagents?: HubExposedSubagentInfo[];
        auth?: HubAuthPublicInfo;
      };
      if (data.type === "auth_revoked") {
        es.close();
        if (hubEventSource === es) hubEventSource = null;
        window.location.replace(`/login?next=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`);
        return;
      }
      if (data.type === "agents" && Array.isArray(data.agents)) {
        const nextAgents = data.agents;
        const nextSubagents = Array.isArray(data.subagents) ? data.subagents : state.subagents;
        const nextAuth = data.auth ?? state.auth;
        let nextActive = state.activeAgent;
        const activeStillAllowed = Boolean(
          nextActive && (nextAuth?.agents.includes("*") || nextAgents.some((a) => a.id === nextActive)),
        );
        if (nextActive && !activeStillAllowed) {
          const fallback = nextAgents.find((a) => a.status === "online")?.id ?? null;
          nextActive = fallback;
          setAgentCookie(nextActive);
          syncUrlToAgent(nextActive, true);
          clearSessionViewCache();
        } else if (!nextActive && !readAgentFromUrl()) {
          const saved = readAgentFromCookie();
          const next = saved && nextAgents.some((a) => a.id === saved)
            ? saved
            : nextAgents.find((a) => a.status === "online")?.id;
          if (next) {
            nextActive = next;
            syncUrlToAgent(nextActive, false);
            setAgentCookie(nextActive);
          }
        }
        setState({ agents: nextAgents, subagents: nextSubagents, activeAgent: nextActive, auth: nextAuth });
      }
    } catch {
      // Ignore malformed SSE payload.
    }
  };
  es.onerror = () => {
    // EventSource reconnects automatically.
  };
}

function syncUrlToAgent(agentId: string | null, dropSessionAndCwd: boolean): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (agentId) url.searchParams.set("agent", agentId);
  else url.searchParams.delete("agent");
  if (dropSessionAndCwd) {
    url.searchParams.delete("session");
    url.searchParams.delete("cwd");
    url.hash = "";
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history.replaceState(null, "", next);
  }
}

export async function initHubClient(): Promise<HubStateSnapshot> {
  if (initialized || typeof window === "undefined") return state;
  initialized = true;

  try {
    const res = await nativeFetch("/_hub/api/agents", { cache: "no-store" });
    if (res.status === 404) {
      setState({ status: "standalone", agents: [], subagents: [], activeAgent: null });
      return state;
    }
    if (res.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`);
      return state;
    }
    if (!res.ok) {
      setState({ status: "standalone", agents: [], subagents: [], activeAgent: null });
      return state;
    }
    const payload = await res.json() as {
      hub?: boolean;
      serverVersion?: string;
      auth?: HubAuthPublicInfo;
      agents?: HubAgentInfo[];
      subagents?: HubExposedSubagentInfo[];
    };
    if (!payload.hub) {
      setState({ status: "standalone", agents: [], subagents: [], activeAgent: null, auth: null });
      return state;
    }

    const agents = Array.isArray(payload.agents) ? payload.agents : [];
    const subagents = Array.isArray(payload.subagents) ? payload.subagents : [];
    const auth = payload.auth ?? null;
    const fromUrl = readAgentFromUrl();
    const saved = fromUrl ?? readAgentFromCookie();
    const firstOnline = agents.find((a) => a.status === "online")?.id ?? null;
    const activeAgent = saved && agents.some((a) => a.id === saved) ? saved : firstOnline;

    installNetworkShims();
    setAgentCookie(activeAgent);
    if (activeAgent && !fromUrl) {
      syncUrlToAgent(activeAgent, false);
    }

    setState({
      status: "hub",
      agents,
      subagents,
      activeAgent,
      serverVersion: payload.serverVersion ?? null,
      auth,
    });
    openHubEventStream();
    return state;
  } catch {
    setState({ status: "standalone", agents: [], subagents: [], activeAgent: null });
    return state;
  }
}

export function selectHubAgent(agentId: string): void {
  if (state.status !== "hub") return;
  const normalized = agentId.trim().toLowerCase();
  if (!isValidHubAgentId(normalized)) return;
  if (state.activeAgent === normalized) return;

  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem("pi-web:tab-open-session");
      window.sessionStorage.removeItem("pi-web-terminal-tabs");
    } catch { /* ignore */ }
  }
  clearSessionViewCache();
  setAgentCookie(normalized);
  syncUrlToAgent(normalized, true);
  setState({ activeAgent: normalized });
}

// ---------------------------------------------------------------------------
// Host agents API
// ---------------------------------------------------------------------------

export async function createHubAgent(input: {
  id: string;
  displayName?: string;
  description?: string;
}): Promise<{ agent: HubAgentInfo; token: string }> {
  const res = await nativeFetch("/_hub/api/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({})) as { agent?: HubAgentInfo; token?: string; error?: string };
  if (!res.ok || !body.agent || !body.token) {
    throw new Error(body.error ?? `Failed to create agent (HTTP ${res.status})`);
  }
  return { agent: body.agent, token: body.token };
}

export async function updateHubAgent(
  id: string,
  patch: { displayName?: string; description?: string },
): Promise<HubAgentInfo> {
  const res = await nativeFetch(`/_hub/api/agents/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const body = await res.json().catch(() => ({})) as { agent?: HubAgentInfo; error?: string };
  if (!res.ok || !body.agent) {
    throw new Error(body.error ?? `Failed to update agent (HTTP ${res.status})`);
  }
  return body.agent;
}

export async function rotateHubAgentToken(id: string): Promise<{ agent: HubAgentInfo; token: string }> {
  const res = await nativeFetch(`/_hub/api/agents/${encodeURIComponent(id)}/rotate-token`, {
    method: "POST",
  });
  const body = await res.json().catch(() => ({})) as { agent?: HubAgentInfo; token?: string; error?: string };
  if (!res.ok || !body.agent || !body.token) {
    throw new Error(body.error ?? `Failed to rotate token (HTTP ${res.status})`);
  }
  return { agent: body.agent, token: body.token };
}

export async function reorderHubAgents(ids: string[]): Promise<void> {
  if (state.status !== "hub") return;
  const previous = state.agents;
  const byId = new Map(previous.map((agent) => [agent.id, agent]));
  const reordered = ids.map((id) => byId.get(id)).filter((agent): agent is HubAgentInfo => Boolean(agent));
  if (reordered.length !== previous.length) return;
  setState({ agents: reordered });
  try {
    const res = await nativeFetch("/_hub/api/agents/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    const body = await res.json().catch(() => ({})) as { agents?: HubAgentInfo[]; error?: string };
    if (!res.ok || !Array.isArray(body.agents)) {
      throw new Error(body.error ?? `Failed to reorder agents (HTTP ${res.status})`);
    }
    setState({ agents: body.agents });
  } catch (error) {
    setState({ agents: previous });
    throw error;
  }
}

export async function deleteHubAgent(id: string): Promise<void> {
  const res = await nativeFetch(`/_hub/api/agents/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `Failed to delete agent (HTTP ${res.status})`);
  }
  if (state.activeAgent === id) {
    const fallback = state.agents.find((a) => a.id !== id && a.status === "online")?.id ?? null;
    setAgentCookie(fallback);
    syncUrlToAgent(fallback, true);
    setState({ activeAgent: fallback });
  }
}

// ---------------------------------------------------------------------------
// Named exposed subagents & remote folder perception API
// ---------------------------------------------------------------------------

export async function createHubSubagent(input: {
  name: string;
  displayName?: string;
  agentId: string;
  cwd: string;
  description?: string;
  presetPrompt?: string;
  toolPreset?: HubToolPreset;
  defaultModel?: string;
  thinkingLevel?: string;
  maxConcurrent?: number;
  maxTimeoutSec?: number;
  enabled?: boolean;
}): Promise<HubExposedSubagentInfo> {
  const res = await nativeFetch("/_hub/api/subagents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({})) as { subagent?: HubExposedSubagentInfo; error?: string };
  if (!res.ok || !body.subagent) {
    throw new Error(body.error ?? `Failed to create exposed subagent (HTTP ${res.status})`);
  }
  return body.subagent;
}

export async function updateHubSubagent(
  name: string,
  patch: {
    displayName?: string;
    agentId?: string;
    cwd?: string;
    description?: string;
    presetPrompt?: string;
    toolPreset?: HubToolPreset | null;
    defaultModel?: string | null;
    thinkingLevel?: string | null;
    maxConcurrent?: number;
    maxTimeoutSec?: number;
    enabled?: boolean;
  },
): Promise<HubExposedSubagentInfo> {
  const res = await nativeFetch(`/_hub/api/subagents/${encodeURIComponent(name)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const body = await res.json().catch(() => ({})) as { subagent?: HubExposedSubagentInfo; error?: string };
  if (!res.ok || !body.subagent) {
    throw new Error(body.error ?? `Failed to update exposed subagent (HTTP ${res.status})`);
  }
  return body.subagent;
}

export async function deleteHubSubagent(name: string): Promise<void> {
  const res = await nativeFetch(`/_hub/api/subagents/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `Failed to delete exposed subagent (HTTP ${res.status})`);
  }
}

export async function browseRemoteAgentDirs(agentId: string, dirPath?: string): Promise<RemoteDirBrowseResult> {
  const query = dirPath !== undefined ? `?path=${encodeURIComponent(dirPath)}` : "";
  const res = await nativeFetch(`/_hub/api/agents/${encodeURIComponent(agentId)}/browse-dirs${query}`, {
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({})) as RemoteDirBrowseResult & { error?: string };
  if (!res.ok) {
    throw new Error(body.error ?? `Failed to browse directories on "${agentId}" (HTTP ${res.status})`);
  }
  return body;
}

export async function listRemoteAgentProjects(agentId: string): Promise<RemoteProjectEntry[]> {
  const res = await nativeFetch(`/_hub/api/agents/${encodeURIComponent(agentId)}/projects`, {
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({})) as { projects?: RemoteProjectEntry[]; error?: string };
  if (!res.ok) {
    throw new Error(body.error ?? `Failed to load projects on "${agentId}" (HTTP ${res.status})`);
  }
  return Array.isArray(body.projects) ? body.projects : [];
}

export async function inspectRemoteAgentCwd(agentId: string, cwd: string): Promise<RemoteCwdInspectResult> {
  const res = await nativeFetch(`/_hub/api/agents/${encodeURIComponent(agentId)}/inspect-cwd`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  const body = await res.json().catch(() => ({})) as RemoteCwdInspectResult;
  if (!res.ok) {
    return { valid: false, error: body.error ?? `HTTP ${res.status}` };
  }
  return body;
}

// ---------------------------------------------------------------------------
// Hub access tokens API (admin only)
// ---------------------------------------------------------------------------

export async function listHubAccessTokens(): Promise<HubAccessTokenInfo[]> {
  const res = await nativeFetch("/_hub/api/tokens", { cache: "no-store" });
  const body = await res.json().catch(() => ({})) as { tokens?: HubAccessTokenInfo[]; error?: string };
  if (!res.ok) {
    throw new Error(body.error ?? `Failed to load access tokens (HTTP ${res.status})`);
  }
  return Array.isArray(body.tokens) ? body.tokens : [];
}

export async function createHubAccessToken(input: {
  name: string;
  description?: string;
  role: HubAccessRole;
  agents: string[];
  enabled?: boolean;
  expiresAt?: string | null;
}): Promise<{ accessToken: HubAccessTokenInfo; token: string }> {
  const res = await nativeFetch("/_hub/api/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({})) as {
    accessToken?: HubAccessTokenInfo;
    token?: string;
    error?: string;
  };
  if (!res.ok || !body.accessToken || !body.token) {
    throw new Error(body.error ?? `Failed to create access token (HTTP ${res.status})`);
  }
  return { accessToken: body.accessToken, token: body.token };
}

export async function updateHubAccessToken(
  id: string,
  patch: {
    name?: string;
    description?: string;
    role?: HubAccessRole;
    agents?: string[];
    enabled?: boolean;
    expiresAt?: string | null;
  },
): Promise<HubAccessTokenInfo> {
  const res = await nativeFetch(`/_hub/api/tokens/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const body = await res.json().catch(() => ({})) as { accessToken?: HubAccessTokenInfo; error?: string };
  if (!res.ok || !body.accessToken) {
    throw new Error(body.error ?? `Failed to update access token (HTTP ${res.status})`);
  }
  return body.accessToken;
}

export async function rotateHubAccessToken(id: string): Promise<{ accessToken: HubAccessTokenInfo; token: string }> {
  const res = await nativeFetch(`/_hub/api/tokens/${encodeURIComponent(id)}/rotate`, {
    method: "POST",
  });
  const body = await res.json().catch(() => ({})) as {
    accessToken?: HubAccessTokenInfo;
    token?: string;
    error?: string;
  };
  if (!res.ok || !body.accessToken || !body.token) {
    throw new Error(body.error ?? `Failed to rotate access token (HTTP ${res.status})`);
  }
  return { accessToken: body.accessToken, token: body.token };
}

export async function deleteHubAccessToken(id: string): Promise<void> {
  const res = await nativeFetch(`/_hub/api/tokens/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `Failed to delete access token (HTTP ${res.status})`);
  }
}

export function buildHostConnectCommand(agentId: string, token: string, origin?: string): string {
  const baseOrigin = origin ?? (typeof window !== "undefined" ? window.location.origin : "https://your-hub.example.com");
  const wsUrl = baseOrigin.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  return `pi-web host --hub ${wsUrl} --name ${agentId} --token ${token}`;
}

export function buildRelayConnectCommand(agentId: string, token: string, origin?: string): string {
  const baseOrigin = origin ?? (typeof window !== "undefined" ? window.location.origin : "https://your-hub.example.com");
  const wsUrl = baseOrigin.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  return `pi-relay --hub ${wsUrl} --name ${agentId} --token ${token} --target http://127.0.0.1:30141`;
}

export function buildAccessTokenCurlExample(token: string, agentId?: string, origin?: string): string {
  const baseOrigin = origin ?? (typeof window !== "undefined" ? window.location.origin : "https://your-hub.example.com");
  const agentHeader = agentId && agentId !== "*" ? ` -H "X-Pi-Agent: ${agentId}"` : "";
  const path = agentId && agentId !== "*" ? "/api/home" : "/_hub/api/agents";
  return `curl -H "Authorization: Bearer ${token}"${agentHeader} ${baseOrigin}${path}`;
}

/** Test seam: reset module state cleanly. */
export function resetHubClientForTests(): void {
  if (hubEventSource) {
    hubEventSource.close();
    hubEventSource = null;
  }
  initialized = false;
  state = { status: "probing", agents: [], subagents: [], activeAgent: null, serverVersion: null, auth: null };
  (globalThis as { __piHubActiveAgent?: string | null }).__piHubActiveAgent = null;
}
