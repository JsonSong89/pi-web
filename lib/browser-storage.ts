/**
 * Machine/workspace-bound storage keys isolated per active Hub agent so
 * switching between hosts with different OS paths never leaks stale cwds,
 * drafts, or workspace history. Global UI preferences (theme, fonts, locale)
 * stay shared across all agents.
 */
const AGENT_SCOPED_KEY_PREFIXES = [
  "pi-web:last-open-by-workspace",
  "pi-web:tool-preset-by-project",
  "pi-web:sidebar-group-expansion",
  "pi-web:non-git-cwds",
  "pi-web:last-custom-cwd",
  "pi-web:draft:",
  "pi-web:drafts",
];

function isAgentScopedKey(key: string): boolean {
  return AGENT_SCOPED_KEY_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix));
}

function activeHubAgent(): string | null {
  const value = (globalThis as { __piHubActiveAgent?: unknown }).__piHubActiveAgent;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function createAgentScopedStorage(base: Storage, agentId: string): Storage {
  const prefix = `pi-hub:agent:${agentId}:`;
  const mapKey = (key: string) => (isAgentScopedKey(key) ? `${prefix}${key}` : key);
  return {
    get length() {
      return base.length;
    },
    clear() {
      base.clear();
    },
    key(index: number) {
      return base.key(index);
    },
    getItem(key: string) {
      return base.getItem(mapKey(key));
    },
    setItem(key: string, value: string) {
      base.setItem(mapKey(key), value);
    },
    removeItem(key: string) {
      base.removeItem(mapKey(key));
    },
  };
}

/** The page's `localStorage`, scoped per Hub agent when in Hub mode, or null when unavailable. */
export function getBrowserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage ?? null;
    if (!raw) return null;
    const agentId = activeHubAgent();
    return agentId ? createAgentScopedStorage(raw, agentId) : raw;
  } catch {
    return null;
  }
}
