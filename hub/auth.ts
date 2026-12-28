import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import {
  getAuthRetryAfterMs,
  recordAuthFailure,
  recordAuthSuccess,
  type AuthThrottleState,
} from "../lib/auth-throttle.ts";
import {
  createWebSessionToken,
  isValidWebPassword,
  isValidWebSessionToken,
  isWebPasswordEnabled,
  PI_WEB_AUTH_USERNAME,
  PI_WEB_SESSION_COOKIE,
  PI_WEB_SESSION_MAX_AGE,
} from "../lib/web-auth.ts";
import { normalizeAgentId } from "../relay/protocol.ts";
import {
  isAccessTokenExpired,
  type HubAccessRole,
  type HubAgentPublicInfo,
  type HubExposedSubagentPublicInfo,
  type HubRegistry,
  type HubTunnelHandle,
} from "./registry.ts";

export type HubAuthPrincipal =
  | { kind: "open"; role: "admin"; agents: string[] }
  | { kind: "password"; role: "admin"; agents: string[] }
  | { kind: "token"; tokenId: string; name: string; role: HubAccessRole; agents: string[] };

export interface HubAuthPublicInfo {
  kind: "open" | "password" | "token";
  role: HubAccessRole;
  agents: string[];
  tokenId?: string;
  name?: string;
}

export type HubPrincipalResolution =
  | { status: "authenticated"; principal: HubAuthPrincipal }
  | { status: "unauthenticated" }
  | { status: "throttled"; retryAfterMs: number };

export type HubLoginResult =
  | { ok: true; principal: HubAuthPrincipal; sessionCookie: string }
  | { ok: false; status: 401 | 429; retryAfterMs: number };

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(value);
      } catch {
        result[key] = value;
      }
    }
  }
  return result;
}

function extractBearerSecret(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

function extractBasicSecret(authorization: string | undefined): { username: string; secret: string } | null {
  if (!authorization) return null;
  const match = /^Basic\s+(\S+)$/i.exec(authorization.trim());
  if (!match) return null;
  let credentials: string;
  try {
    const decoded = Buffer.from(match[1], "base64");
    if (decoded.toString("base64") !== match[1]) return null;
    credentials = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch {
    return null;
  }
  const sep = credentials.indexOf(":");
  if (sep === -1) return null;
  return {
    username: credentials.slice(0, sep),
    secret: credentials.slice(sep + 1),
  };
}

function tokenSessionSignature(payload: string, tokenHash: string, sessionSecret: string): string {
  return createHmac("sha256", `${sessionSecret}:${tokenHash}`)
    .update(`pi-hub-token-session:${payload}`, "utf8")
    .digest("hex");
}

/**
 * Signs a token-bound session cookie (`v2.<tokenId>.<exp>.<nonce>.<hmac>`).
 * Binding the HMAC to the token's current `tokenHash` guarantees that rotating
 * the token immediately invalidates all previously issued session cookies.
 */
export function createHubTokenSessionToken(
  tokenId: string,
  tokenHash: string,
  sessionSecret: string,
  now = Date.now(),
  nonce = randomBytes(16).toString("hex"),
): string {
  const payload = `v2.${tokenId}.${Math.floor(now / 1000) + PI_WEB_SESSION_MAX_AGE}.${nonce}`;
  return `${payload}.${tokenSessionSignature(payload, tokenHash, sessionSecret)}`;
}

export function verifyHubTokenSessionToken<TTunnel extends HubTunnelHandle>(
  cookieValue: string | undefined,
  registry: HubRegistry<TTunnel>,
  now = Date.now(),
): HubAuthPrincipal | null {
  if (!cookieValue) return null;
  const match = /^(v2\.([a-z0-9][a-z0-9_-]{0,47})\.(\d+)\.[a-f0-9]{32})\.([a-f0-9]{64})$/.exec(cookieValue);
  if (!match) return null;

  const [, payload, tokenId, expStr, sig] = match;
  const expiresAt = Number(expStr);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(now / 1000)) return null;

  const record = registry.getAccessTokenRecord(tokenId);
  if (!record || !record.enabled || isAccessTokenExpired(record, now)) return null;

  const expectedSig = tokenSessionSignature(payload, record.tokenHash, registry.getSessionSecret());
  if (!constantTimeStringEqual(sig, expectedSig)) return null;

  return {
    kind: "token",
    tokenId: record.id,
    name: record.name,
    role: record.role,
    agents: [...record.agents],
  };
}

export function isHubAuthEnabled<TTunnel extends HubTunnelHandle>(
  password: string | undefined,
  registry: HubRegistry<TTunnel>,
  now = Date.now(),
): boolean {
  return isWebPasswordEnabled(password) || registry.hasEnabledAccessTokens(now);
}

export function toPublicAuthInfo(principal: HubAuthPrincipal): HubAuthPublicInfo {
  if (principal.kind === "token") {
    return {
      kind: "token",
      role: principal.role,
      agents: [...principal.agents],
      tokenId: principal.tokenId,
      name: principal.name,
    };
  }
  return {
    kind: principal.kind,
    role: principal.role,
    agents: [...principal.agents],
  };
}

export function isHubAdmin(principal: HubAuthPrincipal): boolean {
  return principal.role === "admin";
}

export function canAccessHubAgent(principal: HubAuthPrincipal, agentId: string): boolean {
  if (principal.agents.includes("*")) return true;
  const normalized = normalizeAgentId(agentId);
  return principal.agents.includes(normalized);
}

export function filterAgentsForPrincipal(
  agents: HubAgentPublicInfo[],
  principal: HubAuthPrincipal,
): HubAgentPublicInfo[] {
  if (principal.agents.includes("*")) return agents;
  const allowed = new Set(principal.agents);
  return agents.filter((agent) => allowed.has(agent.id));
}

export function filterSubagentsForPrincipal(
  subagents: HubExposedSubagentPublicInfo[],
  principal: HubAuthPrincipal,
): HubExposedSubagentPublicInfo[] {
  if (isHubAdmin(principal)) return subagents;
  return [];
}

function matchSecret<TTunnel extends HubTunnelHandle>(
  secret: string,
  password: string | undefined,
  registry: HubRegistry<TTunnel>,
  now: number,
): HubAuthPrincipal | null {
  if (isWebPasswordEnabled(password) && isValidWebPassword(secret, password)) {
    return { kind: "password", role: "admin", agents: ["*"] };
  }
  const tokenRecord = registry.verifyAccessToken(secret, now);
  if (tokenRecord) {
    return {
      kind: "token",
      tokenId: tokenRecord.id,
      name: tokenRecord.name,
      role: tokenRecord.role,
      agents: [...tokenRecord.agents],
    };
  }
  return null;
}

export function authenticateHubLogin<TTunnel extends HubTunnelHandle>(
  secret: string,
  options: {
    password: string | undefined;
    registry: HubRegistry<TTunnel>;
    throttleState?: AuthThrottleState;
    now?: number;
  },
): HubLoginResult {
  const now = options.now ?? Date.now();
  const retryAfterMs = getAuthRetryAfterMs(now, options.throttleState);
  if (retryAfterMs > 0) {
    return { ok: false, status: 429, retryAfterMs };
  }

  const principal = matchSecret(secret, options.password, options.registry, now);
  if (!principal) {
    const delayMs = recordAuthFailure(now, options.throttleState);
    return { ok: false, status: 401, retryAfterMs: delayMs };
  }

  recordAuthSuccess(options.throttleState);
  if (principal.kind === "password" && isWebPasswordEnabled(options.password)) {
    return {
      ok: true,
      principal,
      sessionCookie: createWebSessionToken(options.password, now),
    };
  }
  if (principal.kind === "token") {
    const record = options.registry.getAccessTokenRecord(principal.tokenId)!;
    return {
      ok: true,
      principal,
      sessionCookie: createHubTokenSessionToken(
        record.id,
        record.tokenHash,
        options.registry.getSessionSecret(),
        now,
      ),
    };
  }
  return { ok: false, status: 401, retryAfterMs: 0 };
}

/**
 * Resolves the caller's principal from session cookie, Bearer token, or Basic auth.
 * When `allowCredentialHeaders` is false (e.g. HTML page navigations), only cookies are inspected.
 */
export function resolveHubPrincipal<TTunnel extends HubTunnelHandle>(
  req: http.IncomingMessage,
  options: {
    password: string | undefined;
    registry: HubRegistry<TTunnel>;
    throttleState?: AuthThrottleState;
    allowCredentialHeaders?: boolean;
    now?: number;
  },
): HubPrincipalResolution {
  const now = options.now ?? Date.now();
  if (!isHubAuthEnabled(options.password, options.registry, now)) {
    return { status: "authenticated", principal: { kind: "open", role: "admin", agents: ["*"] } };
  }

  const cookies = parseCookies(req.headers.cookie);
  const sessionCookie = cookies[PI_WEB_SESSION_COOKIE];
  if (sessionCookie) {
    if (isValidWebSessionToken(sessionCookie, options.password, now)) {
      return { status: "authenticated", principal: { kind: "password", role: "admin", agents: ["*"] } };
    }
    const tokenPrincipal = verifyHubTokenSessionToken(sessionCookie, options.registry, now);
    if (tokenPrincipal) {
      return { status: "authenticated", principal: tokenPrincipal };
    }
  }

  if (options.allowCredentialHeaders === false) {
    return { status: "unauthenticated" };
  }

  const authorization = req.headers.authorization;
  if (!authorization) return { status: "unauthenticated" };

  const bearer = extractBearerSecret(authorization);
  if (bearer !== null) {
    const retryAfterMs = getAuthRetryAfterMs(now, options.throttleState);
    if (retryAfterMs > 0) return { status: "throttled", retryAfterMs };
    const principal = matchSecret(bearer, options.password, options.registry, now);
    if (principal) return { status: "authenticated", principal };
    recordAuthFailure(now, options.throttleState);
    return { status: "unauthenticated" };
  }

  const basic = extractBasicSecret(authorization);
  if (basic !== null) {
    const retryAfterMs = getAuthRetryAfterMs(now, options.throttleState);
    if (retryAfterMs > 0) return { status: "throttled", retryAfterMs };
    const userOk = constantTimeStringEqual(basic.username, PI_WEB_AUTH_USERNAME);
    const principal = userOk ? matchSecret(basic.secret, options.password, options.registry, now) : null;
    if (principal) return { status: "authenticated", principal };
    recordAuthFailure(now, options.throttleState);
    return { status: "unauthenticated" };
  }

  return { status: "unauthenticated" };
}

export function isSecureHttpRequest(req: http.IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"];
  const raw = Array.isArray(proto) ? proto[0] : proto;
  if (raw && raw.split(",", 1)[0]?.trim().toLowerCase() === "https") return true;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

export function formatSessionSetCookie(value: string, secure: boolean, maxAge = PI_WEB_SESSION_MAX_AGE): string {
  const parts = [
    `${PI_WEB_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function formatClearCookie(name: string, secure: boolean, httpOnly = false): string {
  const parts = [
    `${name}=`,
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
