import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writePrivateFileAtomicSync } from "../lib/atomic-file.ts";
import { isValidAgentId, normalizeAgentId, type AgentHandshakeMeta } from "../relay/protocol.ts";

export interface HubAgentRecord {
  id: string;
  displayName: string;
  description: string;
  tokenHash: string;
  createdAt: string;
  /** Manual position set by drag sorting; missing means the default status/name order. */
  order?: number;
}

export interface HubAgentRuntimeMeta {
  hostname?: string;
  platform?: string;
  piWebVersion?: string;
  piVersion?: string;
}

export interface HubAgentPublicInfo {
  id: string;
  displayName: string;
  description: string;
  createdAt: string;
  status: "online" | "offline";
  connectedAt: string | null;
  lastPongAt: string | null;
  rttMs: number | null;
  meta: HubAgentRuntimeMeta | null;
  /** Number of enabled exposed subagent roles running on this host. */
  exposedSubagentCount: number;
}

export type HubToolPreset = "default" | "read-only" | string[];

/**
 * A named, folder-scoped, role-defined subagent exposed on the Hub.
 * One connected Pi host (`agentId`) may expose N different subagent roles,
 * each anchored to a specific project folder (`cwd`) with its own preset prompt.
 * Once enabled, any agent connected to the Hub can invoke it (no caller whitelist).
 */
export interface HubExposedSubagentRecord {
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
}

export interface HubExposedSubagentPublicInfo extends HubExposedSubagentRecord {
  hostStatus: "online" | "offline";
  hostDisplayName: string;
  hostPlatform?: string;
  rttMs: number | null;
}

export interface HubTunnelHandle {
  close(code?: number, reason?: string): void;
}

interface LiveConnection<TTunnel extends HubTunnelHandle> {
  tunnel: TTunnel;
  connectedAt: string;
  lastPongAt: string;
  rttMs: number | null;
  meta: HubAgentRuntimeMeta;
}

interface RegistryFileFormat {
  version: 2;
  agents: HubAgentRecord[];
  subagents: HubExposedSubagentRecord[];
}

export interface CreateAgentInput {
  id: string;
  displayName?: string;
  description?: string;
  token?: string;
}

export interface UpdateAgentPatch {
  displayName?: string;
  description?: string;
}

export interface CreateSubagentInput {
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
}

export interface UpdateSubagentPatch {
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
}

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_TIMEOUT_SEC = 1800;

export function defaultHubConfigPath(): string {
  const configured = process.env.PI_HUB_CONFIG?.trim();
  if (configured) return configured;
  return path.join(os.homedir(), ".pi-hub", "agents.json");
}

export function generateAgentToken(): string {
  return `pihub_${randomBytes(32).toString("base64url")}`;
}

export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function normalizeToolPreset(raw: unknown): HubToolPreset | undefined {
  if (raw === "read-only" || raw === "default") return raw;
  if (Array.isArray(raw)) {
    const cleaned = raw.map((t) => String(t).trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
}

function clampMaxConcurrent(raw: unknown, fallback = DEFAULT_MAX_CONCURRENT): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (Number.isInteger(n) && n >= 1) return Math.min(n, 32);
  return fallback;
}

function clampMaxTimeoutSec(raw: unknown, fallback = DEFAULT_MAX_TIMEOUT_SEC): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (Number.isInteger(n) && n >= 10) return Math.min(n, 86_400);
  return fallback;
}

export class HubRegistry<TTunnel extends HubTunnelHandle = HubTunnelHandle> {
  private readonly configPath: string;
  private readonly records = new Map<string, HubAgentRecord>();
  private readonly subagents = new Map<string, HubExposedSubagentRecord>();
  private readonly live = new Map<string, LiveConnection<TTunnel>>();
  private readonly listeners = new Set<() => void>();

  constructor(configPath = defaultHubConfigPath()) {
    this.configPath = configPath;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.configPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, "utf8")) as {
        agents?: unknown[];
        subagents?: unknown[];
      };
      if (Array.isArray(parsed.agents)) {
        for (const item of parsed.agents) {
          if (!item || typeof item !== "object") continue;
          const raw = item as Record<string, unknown>;
          if (typeof raw.id !== "string" || typeof raw.tokenHash !== "string") continue;
          const id = normalizeAgentId(raw.id);
          if (!isValidAgentId(id)) continue;
          this.records.set(id, {
            id,
            displayName: typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.trim() : id,
            description: typeof raw.description === "string" ? raw.description.trim() : "",
            tokenHash: raw.tokenHash,
            createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
            ...(typeof raw.order === "number" && Number.isFinite(raw.order) ? { order: raw.order } : {}),
          });
        }
      }
      if (Array.isArray(parsed.subagents)) {
        for (const item of parsed.subagents) {
          if (!item || typeof item !== "object") continue;
          const raw = item as Record<string, unknown>;
          if (typeof raw.name !== "string" || typeof raw.agentId !== "string" || typeof raw.cwd !== "string") {
            continue;
          }
          const name = normalizeAgentId(raw.name);
          const agentId = normalizeAgentId(raw.agentId);
          const cwd = raw.cwd.trim();
          if (!isValidAgentId(name) || !this.records.has(agentId) || !cwd) continue;
          const toolPreset = normalizeToolPreset(raw.toolPreset);
          this.subagents.set(name, {
            name,
            displayName: typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.trim() : name,
            agentId,
            cwd,
            description: typeof raw.description === "string" ? raw.description.trim() : "",
            presetPrompt: typeof raw.presetPrompt === "string" ? raw.presetPrompt : "",
            ...(toolPreset ? { toolPreset } : {}),
            ...(typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? { defaultModel: raw.defaultModel.trim() } : {}),
            ...(typeof raw.thinkingLevel === "string" && raw.thinkingLevel.trim() ? { thinkingLevel: raw.thinkingLevel.trim() } : {}),
            maxConcurrent: clampMaxConcurrent(raw.maxConcurrent),
            maxTimeoutSec: clampMaxTimeoutSec(raw.maxTimeoutSec),
            enabled: raw.enabled !== false,
            createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
          });
        }
      }
    } catch (error) {
      console.error(`[pi-hub] failed to load ${this.configPath}:`, error instanceof Error ? error.message : error);
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.configPath), { recursive: true });
    const data: RegistryFileFormat = {
      version: 2,
      agents: Array.from(this.records.values()),
      subagents: Array.from(this.subagents.values()),
    };
    writePrivateFileAtomicSync(this.configPath, `${JSON.stringify(data, null, 2)}\n`);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------
  // Host agents
  // -------------------------------------------------------------------------

  hasAgent(agentId: string): boolean {
    return this.records.has(normalizeAgentId(agentId));
  }

  getAgentRecord(agentId: string): HubAgentRecord | undefined {
    return this.records.get(normalizeAgentId(agentId));
  }

  createAgent(input: CreateAgentInput): { agent: HubAgentPublicInfo; token: string } {
    const id = normalizeAgentId(input.id);
    if (!isValidAgentId(id)) {
      throw new Error("Agent ID must start with a letter or digit and use 1-48 lowercase letters, digits, '-' or '_'.");
    }
    if (this.records.has(id)) {
      throw new Error(`Agent "${id}" already exists.`);
    }
    const token = input.token?.trim() || generateAgentToken();
    const orders = Array.from(this.records.values())
      .map((existing) => existing.order)
      .filter((order): order is number => typeof order === "number");
    const order = orders.length === this.records.size && orders.length > 0
      ? Math.max(...orders) + 1
      : undefined;
    const record: HubAgentRecord = {
      id,
      displayName: input.displayName?.trim() || id,
      description: input.description?.trim() || "",
      tokenHash: hashAgentToken(token),
      createdAt: new Date().toISOString(),
      ...(order !== undefined ? { order } : {}),
    };
    this.records.set(id, record);
    this.save();
    this.notify();
    return { agent: this.toPublicAgent(record), token };
  }

  updateAgent(agentId: string, patch: UpdateAgentPatch): HubAgentPublicInfo | null {
    const id = normalizeAgentId(agentId);
    const existing = this.records.get(id);
    if (!existing) return null;

    const updated: HubAgentRecord = {
      ...existing,
      displayName: patch.displayName !== undefined ? (patch.displayName.trim() || id) : existing.displayName,
      description: patch.description !== undefined ? patch.description.trim() : existing.description,
    };

    this.records.set(id, updated);
    this.save();
    this.notify();
    return this.toPublicAgent(updated);
  }

  rotateToken(agentId: string, newToken?: string): { agent: HubAgentPublicInfo; token: string } | null {
    const id = normalizeAgentId(agentId);
    const existing = this.records.get(id);
    if (!existing) return null;
    const token = newToken?.trim() || generateAgentToken();
    const updated: HubAgentRecord = {
      ...existing,
      tokenHash: hashAgentToken(token),
    };
    this.records.set(id, updated);
    this.save();

    const active = this.live.get(id);
    if (active) {
      this.live.delete(id);
      active.tunnel.close(4001, "token rotated");
    }
    this.notify();
    return { agent: this.toPublicAgent(updated), token };
  }

  deleteAgent(agentId: string): boolean {
    const id = normalizeAgentId(agentId);
    if (!this.records.delete(id)) return false;
    // Remove exposed subagents bound to the deleted host.
    for (const [name, sub] of this.subagents) {
      if (sub.agentId === id) this.subagents.delete(name);
    }
    this.save();
    const active = this.live.get(id);
    if (active) {
      this.live.delete(id);
      active.tunnel.close(4003, "agent removed");
    }
    this.notify();
    return true;
  }

  verifyToken(agentId: string, token: string): boolean {
    const record = this.records.get(normalizeAgentId(agentId));
    if (!record || !token) return false;
    return constantTimeHexEqual(hashAgentToken(token), record.tokenHash);
  }

  attachTunnel(agentId: string, tunnel: TTunnel, meta: Omit<AgentHandshakeMeta, "agentId">): void {
    const id = normalizeAgentId(agentId);
    const previous = this.live.get(id);
    const now = new Date().toISOString();
    this.live.set(id, {
      tunnel,
      connectedAt: now,
      lastPongAt: now,
      rttMs: null,
      meta: {
        ...(meta.hostname ? { hostname: meta.hostname } : {}),
        ...(meta.platform ? { platform: meta.platform } : {}),
        ...(meta.piWebVersion ? { piWebVersion: meta.piWebVersion } : {}),
        ...(meta.piVersion ? { piVersion: meta.piVersion } : {}),
      },
    });
    if (previous && previous.tunnel !== tunnel) {
      previous.tunnel.close(4009, "replaced by new connection");
    }
    this.notify();
  }

  detachTunnel(agentId: string, tunnel: TTunnel): void {
    const id = normalizeAgentId(agentId);
    const current = this.live.get(id);
    if (!current || current.tunnel !== tunnel) return;
    this.live.delete(id);
    this.notify();
  }

  updateRtt(agentId: string, rttMs: number): void {
    const current = this.live.get(normalizeAgentId(agentId));
    if (!current) return;
    current.lastPongAt = new Date().toISOString();
    current.rttMs = Math.max(0, Math.round(rttMs));
  }

  getTunnel(agentId: string): TTunnel | null {
    return this.live.get(normalizeAgentId(agentId))?.tunnel ?? null;
  }

  getPublicAgent(agentId: string): HubAgentPublicInfo | null {
    const record = this.records.get(normalizeAgentId(agentId));
    return record ? this.toPublicAgent(record) : null;
  }

  reorderAgents(orderedIds: string[]): HubAgentPublicInfo[] {
    const normalized = orderedIds.map((id) => normalizeAgentId(id));
    if (normalized.length !== this.records.size || new Set(normalized).size !== normalized.length
      || normalized.some((id) => !this.records.has(id))) {
      throw new Error("Agent order must list every existing agent exactly once.");
    }
    normalized.forEach((id, index) => {
      const record = this.records.get(id)!;
      this.records.set(id, { ...record, order: index });
    });
    this.save();
    this.notify();
    return this.listPublicAgents();
  }

  listPublicAgents(): HubAgentPublicInfo[] {
    const records = Array.from(this.records.values());
    const allOrdered = records.length > 0 && records.every((record) => typeof record.order === "number");
    return records
      .map((record) => this.toPublicAgent(record))
      .sort((a, b) => {
        if (allOrdered) {
          const orderA = this.records.get(a.id)?.order ?? 0;
          const orderB = this.records.get(b.id)?.order ?? 0;
          if (orderA !== orderB) return orderA - orderB;
        } else if (a.status !== b.status) {
          return a.status === "online" ? -1 : 1;
        }
        return a.displayName.localeCompare(b.displayName);
      });
  }

  closeAllTunnels(reason = "hub shutting down"): void {
    for (const active of Array.from(this.live.values())) {
      active.tunnel.close(1001, reason);
    }
    this.live.clear();
  }

  // -------------------------------------------------------------------------
  // Named exposed subagents (N per host, folder-scoped + preset role prompt)
  // -------------------------------------------------------------------------

  getSubagentRecord(name: string): HubExposedSubagentRecord | undefined {
    return this.subagents.get(normalizeAgentId(name));
  }

  getPublicSubagent(name: string): HubExposedSubagentPublicInfo | null {
    const record = this.subagents.get(normalizeAgentId(name));
    return record ? this.toPublicSubagent(record) : null;
  }

  listPublicSubagents(): HubExposedSubagentPublicInfo[] {
    return Array.from(this.subagents.values())
      .map((record) => this.toPublicSubagent(record))
      .sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        if (a.hostStatus !== b.hostStatus) return a.hostStatus === "online" ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      });
  }

  createSubagent(input: CreateSubagentInput): HubExposedSubagentPublicInfo {
    const name = normalizeAgentId(input.name);
    if (!isValidAgentId(name)) {
      throw new Error("Subagent name must start with a letter or digit and use 1-48 lowercase letters, digits, '-' or '_'.");
    }
    if (this.subagents.has(name)) {
      throw new Error(`Exposed subagent "${name}" already exists.`);
    }
    const agentId = normalizeAgentId(input.agentId);
    if (!this.records.has(agentId)) {
      throw new Error(`Host agent "${input.agentId}" does not exist.`);
    }
    const cwd = input.cwd?.trim();
    if (!cwd) {
      throw new Error("Project folder (cwd) is required for an exposed subagent.");
    }

    const toolPreset = normalizeToolPreset(input.toolPreset);
    const record: HubExposedSubagentRecord = {
      name,
      displayName: input.displayName?.trim() || name,
      agentId,
      cwd,
      description: input.description?.trim() || "",
      presetPrompt: input.presetPrompt ?? "",
      ...(toolPreset ? { toolPreset } : {}),
      ...(input.defaultModel?.trim() ? { defaultModel: input.defaultModel.trim() } : {}),
      ...(input.thinkingLevel?.trim() ? { thinkingLevel: input.thinkingLevel.trim() } : {}),
      maxConcurrent: clampMaxConcurrent(input.maxConcurrent),
      maxTimeoutSec: clampMaxTimeoutSec(input.maxTimeoutSec),
      enabled: input.enabled !== false,
      createdAt: new Date().toISOString(),
    };
    this.subagents.set(name, record);
    this.save();
    this.notify();
    return this.toPublicSubagent(record);
  }

  updateSubagent(name: string, patch: UpdateSubagentPatch): HubExposedSubagentPublicInfo | null {
    const normalizedName = normalizeAgentId(name);
    const existing = this.subagents.get(normalizedName);
    if (!existing) return null;

    let nextAgentId = existing.agentId;
    if (patch.agentId !== undefined) {
      const candidate = normalizeAgentId(patch.agentId);
      if (!this.records.has(candidate)) {
        throw new Error(`Host agent "${patch.agentId}" does not exist.`);
      }
      nextAgentId = candidate;
    }

    let nextCwd = existing.cwd;
    if (patch.cwd !== undefined) {
      const trimmed = patch.cwd.trim();
      if (!trimmed) throw new Error("Project folder (cwd) cannot be empty.");
      nextCwd = trimmed;
    }

    const updated: HubExposedSubagentRecord = {
      ...existing,
      displayName: patch.displayName !== undefined ? (patch.displayName.trim() || normalizedName) : existing.displayName,
      agentId: nextAgentId,
      cwd: nextCwd,
      description: patch.description !== undefined ? patch.description.trim() : existing.description,
      presetPrompt: patch.presetPrompt !== undefined ? patch.presetPrompt : existing.presetPrompt,
      maxConcurrent: patch.maxConcurrent !== undefined ? clampMaxConcurrent(patch.maxConcurrent, existing.maxConcurrent) : existing.maxConcurrent,
      maxTimeoutSec: patch.maxTimeoutSec !== undefined ? clampMaxTimeoutSec(patch.maxTimeoutSec, existing.maxTimeoutSec) : existing.maxTimeoutSec,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
    };

    if (patch.toolPreset === null) {
      delete updated.toolPreset;
    } else if (patch.toolPreset !== undefined) {
      const normalized = normalizeToolPreset(patch.toolPreset);
      if (normalized) updated.toolPreset = normalized;
      else delete updated.toolPreset;
    }

    if (patch.defaultModel === null || patch.defaultModel === "") {
      delete updated.defaultModel;
    } else if (typeof patch.defaultModel === "string") {
      updated.defaultModel = patch.defaultModel.trim();
    }

    if (patch.thinkingLevel === null || patch.thinkingLevel === "") {
      delete updated.thinkingLevel;
    } else if (typeof patch.thinkingLevel === "string") {
      updated.thinkingLevel = patch.thinkingLevel.trim();
    }

    this.subagents.set(normalizedName, updated);
    this.save();
    this.notify();
    return this.toPublicSubagent(updated);
  }

  deleteSubagent(name: string): boolean {
    const normalizedName = normalizeAgentId(name);
    if (!this.subagents.delete(normalizedName)) return false;
    this.save();
    this.notify();
    return true;
  }

  private toPublicAgent(record: HubAgentRecord): HubAgentPublicInfo {
    const conn = this.live.get(record.id);
    let exposedSubagentCount = 0;
    for (const sub of this.subagents.values()) {
      if (sub.agentId === record.id && sub.enabled) exposedSubagentCount += 1;
    }
    return {
      id: record.id,
      displayName: record.displayName,
      description: record.description,
      createdAt: record.createdAt,
      status: conn ? "online" : "offline",
      connectedAt: conn?.connectedAt ?? null,
      lastPongAt: conn?.lastPongAt ?? null,
      rttMs: conn?.rttMs ?? null,
      meta: conn?.meta ?? null,
      exposedSubagentCount,
    };
  }

  private toPublicSubagent(record: HubExposedSubagentRecord): HubExposedSubagentPublicInfo {
    const host = this.records.get(record.agentId);
    const conn = this.live.get(record.agentId);
    return {
      ...record,
      hostStatus: conn ? "online" : "offline",
      hostDisplayName: host?.displayName ?? record.agentId,
      ...(conn?.meta.platform ? { hostPlatform: conn.meta.platform } : {}),
      rttMs: conn?.rttMs ?? null,
    };
  }
}
