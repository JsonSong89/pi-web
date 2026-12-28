import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { createAuthThrottleState, retryAfterSeconds } from "../lib/auth-throttle.ts";
import { PI_WEB_SESSION_COOKIE } from "../lib/web-auth.ts";
import { isValidAgentId, normalizeAgentId, sanitizeHeaders } from "../relay/protocol.ts";
import {
  authenticateHubLogin,
  canAccessHubAgent,
  filterAgentsForPrincipal,
  filterSubagentsForPrincipal,
  formatClearCookie,
  formatSessionSetCookie,
  isHubAdmin,
  isHubAuthEnabled,
  isSecureHttpRequest,
  resolveHubPrincipal,
  toPublicAuthInfo,
  type HubAuthPrincipal,
} from "./auth.ts";
import {
  DelegationError,
  HubDelegationManager,
  TERMINAL_DELEGATION_STATUSES,
} from "./delegation.ts";
import { HubRegistry, type HubAccessRole, type HubToolPreset } from "./registry.ts";
import { HubTunnelSession } from "./tunnel.ts";

export const HUB_AGENT_COOKIE = "pi_hub_agent";
const HTML_PREVIEW_TOKEN_TTL_MS = 35 * 60_000;
const MAX_HTML_PREVIEW_TOKENS = 500;
const MAX_HUB_API_BODY_BYTES = 256 * 1024;
const SIGNED_OUT_CODE = "web_auth_signed_out";

export interface HubServerOptions {
  uiTargetUrl: string;
  registry?: HubRegistry<HubTunnelSession>;
  password?: string;
  serverVersion?: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

export interface HubServerInstance {
  server: http.Server;
  registry: HubRegistry<HubTunnelSession>;
  delegations: HubDelegationManager;
  close(): Promise<void>;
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

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_HUB_API_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function extractBearerToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

function isHubLocalStaticOrUiPath(pathname: string): boolean {
  if (!pathname.startsWith("/api/") && pathname !== "/api") return true;
  if (pathname === "/api/push" || pathname.startsWith("/api/push/")) return true;
  return false;
}

function isHubPageRoute(pathname: string): boolean {
  return pathname === "/" || pathname === "/login";
}

function isHtmlPreviewPath(pathname: string): string | null {
  const match = /^\/api\/html-preview\/([A-Za-z0-9_-]{8,128})(?:\/|$)/.exec(pathname);
  return match ? match[1] : null;
}

function stripInternalAgentParam(rawUrl: string): { agentFromQuery: string | null; rewrittenUrl: string } {
  const parsed = new URL(rawUrl, "http://hub.local");
  const rawAgent = parsed.searchParams.get("__agent");
  if (!rawAgent) return { agentFromQuery: null, rewrittenUrl: rawUrl };
  parsed.searchParams.delete("__agent");
  const rewrittenUrl = `${parsed.pathname}${parsed.search}`;
  return { agentFromQuery: normalizeAgentId(rawAgent), rewrittenUrl };
}

function agentFromReferer(referer: string | undefined): string | null {
  if (!referer) return null;
  try {
    const parsed = new URL(referer);
    const value = parsed.searchParams.get("agent");
    if (!value) return null;
    const normalized = normalizeAgentId(value);
    return isValidAgentId(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

interface HubSseClient {
  res: http.ServerResponse;
  resolveCurrentPrincipal: () => HubAuthPrincipal | null;
}

function proxyHttpDirect(req: http.IncomingMessage, res: http.ServerResponse, target: URL): void {
  const isHttps = target.protocol === "https:";
  const transport = isHttps ? https : http;
  const forwardHeaders = sanitizeHeaders(req.headers);
  if (!forwardHeaders.host) forwardHeaders.host = target.host;

  const upstreamReq = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: req.url ?? "/",
    headers: forwardHeaders,
  });

  upstreamReq.on("response", (upstreamRes) => {
    const resHeaders = sanitizeHeaders(upstreamRes.headers);
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, resHeaders);
    upstreamRes.pipe(res);
  });

  upstreamReq.on("error", (err) => {
    if (!res.headersSent) {
      writeJson(res, 502, { error: "Hub UI server unreachable", detail: err.message });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });

  req.once("aborted", () => upstreamReq.destroy());
  res.once("close", () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  req.pipe(upstreamReq);
}

async function tunnelJson<T = Record<string, unknown>>(
  tunnel: HubTunnelSession,
  options: { method: string; url: string; body?: unknown; timeoutMs?: number },
): Promise<{ status: number; data: T | null }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await tunnel.request({
    method: options.method,
    url: options.url,
    headers: payload !== undefined ? { "content-type": "application/json" } : undefined,
    body: payload,
    timeoutMs: options.timeoutMs ?? 15_000,
  });
  let data: T | null = null;
  if (response.body.length > 0) {
    try {
      data = JSON.parse(response.body.toString("utf8")) as T;
    } catch {
      data = null;
    }
  }
  return { status: response.status, data };
}

export function createHubServer(options: HubServerOptions): HubServerInstance {
  const uiTarget = new URL(options.uiTargetUrl);
  const registry = options.registry ?? new HubRegistry<HubTunnelSession>();
  const delegations = new HubDelegationManager(registry);
  const password = options.password !== undefined ? options.password : process.env.PI_WEB_PASSWORD;
  const serverVersion = options.serverVersion ?? "0.0.0";
  const throttleState = createAuthThrottleState();

  const htmlPreviewTokens = new Map<string, { agentId: string; expiresAt: number }>();
  const sseClients = new Set<HubSseClient>();

  const requireAuthenticatedPrincipal = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): HubAuthPrincipal | null => {
    const resolved = resolveHubPrincipal(req, { password, registry, throttleState });
    if (resolved.status === "throttled") {
      writeJson(
        res,
        429,
        { error: "Too many failed attempts", retryAfterMs: resolved.retryAfterMs },
        { "Retry-After": String(retryAfterSeconds(resolved.retryAfterMs)) },
      );
      return null;
    }
    if (resolved.status !== "authenticated") {
      writeJson(res, 401, { error: "Authentication required", code: SIGNED_OUT_CODE });
      return null;
    }
    return resolved.principal;
  };

  const requireAdminPrincipal = (
    principal: HubAuthPrincipal,
    res: http.ServerResponse,
  ): boolean => {
    if (isHubAdmin(principal)) return true;
    writeJson(res, 403, { error: "Admin permission required", code: "hub_admin_required" });
    return false;
  };

  const makeLivePrincipalResolver = (initial: HubAuthPrincipal): (() => HubAuthPrincipal | null) => {
    if (initial.kind === "open") {
      return () => (isHubAuthEnabled(password, registry) ? null : initial);
    }
    if (initial.kind === "password") {
      return () => initial;
    }
    const originalRecord = registry.getAccessTokenRecord(initial.tokenId);
    const originalHash = originalRecord?.tokenHash;
    return () => {
      const current = registry.getAccessTokenRecord(initial.tokenId);
      if (!current || !current.enabled) return null;
      if (originalHash && current.tokenHash !== originalHash) return null;
      if (current.expiresAt && Date.parse(current.expiresAt) <= Date.now()) return null;
      return {
        kind: "token",
        tokenId: current.id,
        name: current.name,
        role: current.role,
        agents: [...current.agents],
      };
    };
  };

  const recordHtmlPreviewToken = (token: string, agentId: string) => {
    const now = Date.now();
    for (const [key, entry] of htmlPreviewTokens) {
      if (entry.expiresAt <= now) htmlPreviewTokens.delete(key);
    }
    while (htmlPreviewTokens.size >= MAX_HTML_PREVIEW_TOKENS) {
      const oldest = htmlPreviewTokens.keys().next().value;
      if (!oldest) break;
      htmlPreviewTokens.delete(oldest);
    }
    htmlPreviewTokens.delete(token);
    htmlPreviewTokens.set(token, { agentId, expiresAt: now + HTML_PREVIEW_TOKEN_TTL_MS });
  };

  const lookupHtmlPreviewToken = (token: string): string | null => {
    const entry = htmlPreviewTokens.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      htmlPreviewTokens.delete(token);
      return null;
    }
    return entry.agentId;
  };

  const broadcastState = () => {
    if (sseClients.size === 0) return;
    const allAgents = registry.listPublicAgents();
    const allSubagents = registry.listPublicSubagents();
    for (const client of Array.from(sseClients)) {
      if (client.res.destroyed || client.res.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      const currentPrincipal = client.resolveCurrentPrincipal();
      if (!currentPrincipal) {
        try {
          client.res.write(`data: ${JSON.stringify({ type: "auth_revoked" })}\n\n`);
          client.res.end();
        } catch { /* ignore */ }
        sseClients.delete(client);
        continue;
      }
      const payload = `data: ${JSON.stringify({
        type: "agents",
        agents: filterAgentsForPrincipal(allAgents, currentPrincipal),
        subagents: filterSubagentsForPrincipal(allSubagents, currentPrincipal),
        auth: toPublicAuthInfo(currentPrincipal),
      })}\n\n`;
      try {
        client.res.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  const unsubscribeRegistry = registry.subscribe(broadcastState);

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  const rejectUpgrade = (socket: Duplex, status: number, message: string) => {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
    socket.destroy();
  };

  const authenticateAgentRequest = (req: http.IncomingMessage): string | null => {
    const rawId = req.headers["x-pi-agent-id"];
    const agentId = normalizeAgentId(Array.isArray(rawId) ? rawId[0] ?? "" : rawId ?? "");
    const token = extractBearerToken(req.headers.authorization);
    if (!isValidAgentId(agentId) || !token) return null;
    return registry.verifyToken(agentId, token) ? agentId : null;
  };

  const handleDelegationApi = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    rawUrl: string,
  ) => {
    const method = req.method ?? "GET";
    const callerAgentId = authenticateAgentRequest(req);

    if (!callerAgentId && method === "GET" && pathname === "/_hub/api/delegations") {
      const resolved = resolveHubPrincipal(req, { password, registry, throttleState });
      if (resolved.status === "authenticated" && isHubAdmin(resolved.principal)) {
        writeJson(res, 200, { runs: delegations.listRuns() });
        return;
      }
      if (resolved.status === "authenticated") {
        writeJson(res, 403, { error: "Admin permission required", code: "hub_admin_required" });
        return;
      }
    }

    if (!callerAgentId) {
      writeJson(res, 401, { error: "Agent authentication required (X-Pi-Agent-Id + Bearer token)" });
      return;
    }

    try {
      if (method === "GET" && (pathname === "/_hub/api/delegations/subagents" || pathname === "/_hub/api/delegations/agents")) {
        const subagents = delegations.listCallableSubagents();
        writeJson(res, 200, { subagents });
        return;
      }

      if (method === "GET" && pathname === "/_hub/api/delegations") {
        writeJson(res, 200, { runs: delegations.listRuns(callerAgentId) });
        return;
      }

      if (method === "POST" && pathname === "/_hub/api/delegations") {
        const body = await readJsonBody(req);
        const rawSubagentName = typeof body.subagentName === "string"
          ? body.subagentName
          : typeof body.targetAgentId === "string"
            ? body.targetAgentId
            : "";
        const run = await delegations.startOrResume({
          callerAgentId,
          callerSessionId: typeof body.callerSessionId === "string" ? body.callerSessionId : undefined,
          subagentName: rawSubagentName,
          prompt: typeof body.prompt === "string" ? body.prompt : "",
          description: typeof body.description === "string" ? body.description : "",
          resumeDelegationId: typeof body.resumeDelegationId === "string" ? body.resumeDelegationId : undefined,
          runInBackground: Boolean(body.runInBackground),
          depth: typeof body.depth === "number" ? body.depth : undefined,
          ancestors: Array.isArray(body.ancestors) ? body.ancestors.map(String) : undefined,
        });
        writeJson(res, 201, { run });
        return;
      }

      const eventsMatch = /^\/_hub\/api\/delegations\/([^/]+)\/events$/.exec(pathname);
      if (method === "GET" && eventsMatch) {
        const delegationId = decodeURIComponent(eventsMatch[1]);
        const current = delegations.getRun(delegationId, callerAgentId);
        if (!current) {
          writeJson(res, 404, { error: `Delegation "${delegationId}" not found` });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
        res.write(`data: ${JSON.stringify({ type: "run", run: current })}\n\n`);
        if (TERMINAL_DELEGATION_STATUSES.has(current.status)) {
          res.end();
          return;
        }
        let unsubscribe: (() => void) | null = null;
        const heartbeat = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          try { res.write(":\n\n"); } catch { cleanup(); }
        }, 20_000);
        heartbeat.unref?.();
        const cleanup = () => {
          clearInterval(heartbeat);
          unsubscribe?.();
          unsubscribe = null;
        };
        unsubscribe = delegations.subscribeRun(delegationId, callerAgentId, (run) => {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          try {
            res.write(`data: ${JSON.stringify({ type: "run", run })}\n\n`);
            if (TERMINAL_DELEGATION_STATUSES.has(run.status)) {
              cleanup();
              res.end();
            }
          } catch {
            cleanup();
          }
        });
        req.once("close", cleanup);
        res.once("close", cleanup);
        return;
      }

      const steerMatch = /^\/_hub\/api\/delegations\/([^/]+)\/steer$/.exec(pathname);
      if (method === "POST" && steerMatch) {
        const delegationId = decodeURIComponent(steerMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.message !== "string" || !body.message.trim()) {
          writeJson(res, 400, { error: "message is required" });
          return;
        }
        const run = await delegations.steer(delegationId, callerAgentId, body.message);
        writeJson(res, 200, { run });
        return;
      }

      const stopMatch = /^\/_hub\/api\/delegations\/([^/]+)\/stop$/.exec(pathname);
      if (method === "POST" && stopMatch) {
        const delegationId = decodeURIComponent(stopMatch[1]);
        const run = await delegations.stop(delegationId, callerAgentId);
        writeJson(res, 200, { run });
        return;
      }

      const notifyMatch = /^\/_hub\/api\/delegations\/([^/]+)\/notify-on-complete$/.exec(pathname);
      if (method === "POST" && notifyMatch) {
        const delegationId = decodeURIComponent(notifyMatch[1]);
        const ok = delegations.enableBackgroundNotify(delegationId, callerAgentId);
        if (!ok) {
          writeJson(res, 404, { error: `Delegation "${delegationId}" not found` });
          return;
        }
        writeJson(res, 200, { ok: true });
        return;
      }

      const singleMatch = /^\/_hub\/api\/delegations\/([^/]+)$/.exec(pathname);
      if (method === "GET" && singleMatch) {
        const delegationId = decodeURIComponent(singleMatch[1]);
        const parsed = new URL(rawUrl, "http://hub.local");
        const run = parsed.searchParams.get("consume") === "1"
          ? delegations.markConsumed(delegationId, callerAgentId)
          : delegations.getRun(delegationId, callerAgentId);
        if (!run) {
          writeJson(res, 404, { error: `Delegation "${delegationId}" not found` });
          return;
        }
        writeJson(res, 200, { run });
        return;
      }

      writeJson(res, 404, { error: "Unknown delegation route" });
    } catch (error) {
      if (error instanceof DelegationError) {
        writeJson(res, error.status, { error: error.message });
        return;
      }
      writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const handleWebAuthApi = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const secure = isSecureHttpRequest(req);

    if (method === "GET") {
      const enabled = isHubAuthEnabled(password, registry);
      const resolved = resolveHubPrincipal(req, { password, registry, throttleState });
      if (resolved.status === "throttled") {
        writeJson(
          res,
          429,
          { error: "Too many failed attempts", retryAfterMs: resolved.retryAfterMs },
          { "Retry-After": String(retryAfterSeconds(resolved.retryAfterMs)) },
        );
        return;
      }
      const authenticated = resolved.status === "authenticated";
      writeJson(res, 200, {
        enabled,
        authenticated,
        ...(authenticated ? { auth: toPublicAuthInfo(resolved.principal) } : {}),
      });
      return;
    }

    if (method === "POST") {
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.includes("application/json")) {
        writeJson(res, 415, { error: "Content-Type must be application/json" });
        return;
      }
      if (!isHubAuthEnabled(password, registry)) {
        writeJson(res, 404, { error: "Password authentication is disabled" });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        writeJson(res, 400, { error: "Invalid JSON body" });
        return;
      }

      const secret = typeof body.password === "string"
        ? body.password
        : typeof body.token === "string"
          ? body.token
          : "";

      const login = authenticateHubLogin(secret, { password, registry, throttleState });
      if (!login.ok) {
        const message = login.status === 429 ? "Too many failed attempts" : "Invalid password";
        writeJson(
          res,
          login.status,
          { error: message, retryAfterMs: login.retryAfterMs },
          { "Retry-After": String(retryAfterSeconds(login.retryAfterMs)) },
        );
        return;
      }

      writeJson(
        res,
        200,
        { ok: true, auth: toPublicAuthInfo(login.principal) },
        {
          "Set-Cookie": [
            formatSessionSetCookie(login.sessionCookie, secure),
            formatClearCookie(HUB_AGENT_COOKIE, secure),
          ],
        },
      );
      return;
    }

    if (method === "DELETE") {
      writeJson(
        res,
        200,
        { ok: true },
        {
          "Set-Cookie": [
            formatClearCookie(PI_WEB_SESSION_COOKIE, secure, true),
            formatClearCookie(HUB_AGENT_COOKIE, secure),
          ],
        },
      );
      return;
    }

    writeJson(res, 405, { error: "Method not allowed" }, { Allow: "GET, POST, DELETE" });
  };

  const handleHubApi = async (req: http.IncomingMessage, res: http.ServerResponse, pathname: string, rawUrl: string) => {
    if (pathname === "/_hub/api/delegations" || pathname.startsWith("/_hub/api/delegations/")) {
      await handleDelegationApi(req, res, pathname, rawUrl);
      return;
    }

    const principal = requireAuthenticatedPrincipal(req, res);
    if (!principal) return;

    const method = req.method ?? "GET";

    if (method === "GET" && pathname === "/_hub/api/events") {
      const sseClient: HubSseClient = {
        res,
        resolveCurrentPrincipal: makeLivePrincipalResolver(principal),
      };
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      sseClients.add(sseClient);
      res.write(`data: ${JSON.stringify({
        type: "agents",
        agents: filterAgentsForPrincipal(registry.listPublicAgents(), principal),
        subagents: filterSubagentsForPrincipal(registry.listPublicSubagents(), principal),
        auth: toPublicAuthInfo(principal),
      })}\n\n`);
      const heartbeat = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(heartbeat);
          sseClients.delete(sseClient);
          return;
        }
        const live = sseClient.resolveCurrentPrincipal();
        if (!live) {
          clearInterval(heartbeat);
          sseClients.delete(sseClient);
          try {
            res.write(`data: ${JSON.stringify({ type: "auth_revoked" })}\n\n`);
            res.end();
          } catch { /* ignore */ }
          return;
        }
        try { res.write(":\n\n"); } catch { /* ignore */ }
      }, 25_000);
      heartbeat.unref?.();
      const cleanup = () => {
        clearInterval(heartbeat);
        sseClients.delete(sseClient);
      };
      req.once("close", cleanup);
      res.once("close", cleanup);
      return;
    }

    // -----------------------------------------------------------------------
    // Host agents CRUD & remote folder perception
    // -----------------------------------------------------------------------

    if (method === "GET" && pathname === "/_hub/api/agents") {
      writeJson(res, 200, {
        hub: true,
        serverVersion,
        auth: toPublicAuthInfo(principal),
        agents: filterAgentsForPrincipal(registry.listPublicAgents(), principal),
        subagents: filterSubagentsForPrincipal(registry.listPublicSubagents(), principal),
      });
      return;
    }

    if (method === "POST" && pathname === "/_hub/api/agents") {
      if (!requireAdminPrincipal(principal, res)) return;
      try {
        const body = await readJsonBody(req);
        if (typeof body.id !== "string" || !body.id.trim()) {
          writeJson(res, 400, { error: "Agent id is required" });
          return;
        }
        const created = registry.createAgent({
          id: body.id,
          displayName: typeof body.displayName === "string" ? body.displayName : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
        });
        writeJson(res, 201, created);
      } catch (error) {
        writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    const browseMatch = /^\/_hub\/api\/agents\/([^/]+)\/browse-dirs$/.exec(pathname);
    if (method === "GET" && browseMatch) {
      if (!requireAdminPrincipal(principal, res)) return;
      const agentId = decodeURIComponent(browseMatch[1]);
      if (!canAccessHubAgent(principal, agentId)) {
        writeJson(res, 403, { error: `Access denied for agent "${agentId}"`, code: "hub_agent_forbidden", agentId });
        return;
      }
      const tunnel = registry.getTunnel(agentId);
      if (!tunnel || !tunnel.isOpen()) {
        writeJson(res, 503, { error: `Agent "${agentId}" is currently offline.`, code: "hub_agent_offline" });
        return;
      }
      try {
        const parsed = new URL(rawUrl, "http://hub.local");
        const requestedPath = parsed.searchParams.get("path");
        const query = requestedPath !== null ? `?path=${encodeURIComponent(requestedPath)}` : "";
        const upstream = await tunnelJson(tunnel, { method: "GET", url: `/api/cwd/browse${query}` });
        writeJson(res, upstream.status, upstream.data ?? { error: "Empty browse response" });
      } catch (error) {
        writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    const projectsMatch = /^\/_hub\/api\/agents\/([^/]+)\/projects$/.exec(pathname);
    if (method === "GET" && projectsMatch) {
      if (!requireAdminPrincipal(principal, res)) return;
      const agentId = decodeURIComponent(projectsMatch[1]);
      if (!canAccessHubAgent(principal, agentId)) {
        writeJson(res, 403, { error: `Access denied for agent "${agentId}"`, code: "hub_agent_forbidden", agentId });
        return;
      }
      const tunnel = registry.getTunnel(agentId);
      if (!tunnel || !tunnel.isOpen()) {
        writeJson(res, 503, { error: `Agent "${agentId}" is currently offline.`, code: "hub_agent_offline" });
        return;
      }
      try {
        const upstream = await tunnelJson<{
          sessions?: Array<{ cwd?: string; projectRoot?: string; modified?: string }>;
        }>(tunnel, { method: "GET", url: "/api/sessions" });
        const byCwd = new Map<string, { cwd: string; projectRoot?: string; sessionCount: number; lastModified: string }>();
        for (const sess of upstream.data?.sessions ?? []) {
          const cwd = typeof sess.cwd === "string" ? sess.cwd.trim() : "";
          if (!cwd) continue;
          const modified = typeof sess.modified === "string" ? sess.modified : "";
          const prev = byCwd.get(cwd);
          if (!prev) {
            byCwd.set(cwd, {
              cwd,
              ...(typeof sess.projectRoot === "string" && sess.projectRoot ? { projectRoot: sess.projectRoot } : {}),
              sessionCount: 1,
              lastModified: modified,
            });
          } else {
            prev.sessionCount += 1;
            if (modified > prev.lastModified) prev.lastModified = modified;
          }
        }
        const projects = Array.from(byCwd.values())
          .sort((a, b) => b.lastModified.localeCompare(a.lastModified))
          .slice(0, 40);
        writeJson(res, 200, { projects });
      } catch (error) {
        writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    const inspectCwdMatch = /^\/_hub\/api\/agents\/([^/]+)\/inspect-cwd$/.exec(pathname);
    if (method === "POST" && inspectCwdMatch) {
      if (!requireAdminPrincipal(principal, res)) return;
      const agentId = decodeURIComponent(inspectCwdMatch[1]);
      if (!canAccessHubAgent(principal, agentId)) {
        writeJson(res, 403, { error: `Access denied for agent "${agentId}"`, code: "hub_agent_forbidden", agentId });
        return;
      }
      const tunnel = registry.getTunnel(agentId);
      if (!tunnel || !tunnel.isOpen()) {
        writeJson(res, 503, { error: `Agent "${agentId}" is currently offline.`, code: "hub_agent_offline" });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
        if (!cwd) {
          writeJson(res, 400, { error: "cwd is required" });
          return;
        }
        const validated = await tunnelJson<{
          success?: boolean;
          cwd?: string;
          projectRoot?: string;
          error?: string;
        }>(tunnel, { method: "POST", url: "/api/cwd/validate", body: { cwd } });
        if (validated.status >= 400 || !validated.data?.success || !validated.data?.cwd) {
          writeJson(res, 200, {
            valid: false,
            error: validated.data?.error ?? `Directory not found (HTTP ${validated.status})`,
          });
          return;
        }
        const resolvedCwd = validated.data.cwd;
        // Best-effort project skills discovery in that folder.
        let skills: Array<{ name: string; scope?: string; description?: string }> = [];
        try {
          const skillsRes = await tunnelJson<{
            skills?: Array<{ name?: string; scope?: string; description?: string; enabled?: boolean }>;
          }>(tunnel, { method: "GET", url: `/api/skills?cwd=${encodeURIComponent(resolvedCwd)}` });
          if (skillsRes.status < 400 && Array.isArray(skillsRes.data?.skills)) {
            skills = skillsRes.data.skills
              .filter((s) => typeof s.name === "string" && s.name)
              .map((s) => ({
                name: s.name!,
                ...(typeof s.scope === "string" ? { scope: s.scope } : {}),
                ...(typeof s.description === "string" ? { description: s.description } : {}),
              }));
          }
        } catch {
          // Skills lookup is best-effort only.
        }
        writeJson(res, 200, {
          valid: true,
          cwd: resolvedCwd,
          ...(validated.data.projectRoot ? { projectRoot: validated.data.projectRoot } : {}),
          skills,
        });
      } catch (error) {
        writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    if (method === "POST" && pathname === "/_hub/api/agents/reorder") {
      if (!requireAdminPrincipal(principal, res)) return;
      try {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
          writeJson(res, 400, { error: "ids must be an array of agent ids" });
          return;
        }
        const agents = registry.reorderAgents(body.ids as string[]);
        writeJson(res, 200, { agents });
      } catch (error) {
        writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    const rotateMatch = /^\/_hub\/api\/agents\/([^/]+)\/rotate-token$/.exec(pathname);
    if (method === "POST" && rotateMatch) {
      if (!requireAdminPrincipal(principal, res)) return;
      const agentId = decodeURIComponent(rotateMatch[1]);
      const rotated = registry.rotateToken(agentId);
      if (!rotated) {
        writeJson(res, 404, { error: `Agent "${agentId}" not found` });
        return;
      }
      writeJson(res, 200, rotated);
      return;
    }

    const agentMatch = /^\/_hub\/api\/agents\/([^/]+)$/.exec(pathname);
    if (agentMatch) {
      const agentId = decodeURIComponent(agentMatch[1]);
      if (method === "GET") {
        if (!canAccessHubAgent(principal, agentId)) {
          writeJson(res, 403, { error: `Access denied for agent "${agentId}"`, code: "hub_agent_forbidden", agentId });
          return;
        }
        const found = registry.getPublicAgent(agentId);
        if (!found) {
          writeJson(res, 404, { error: `Agent "${agentId}" not found` });
          return;
        }
        writeJson(res, 200, { agent: found });
        return;
      }
      if (!requireAdminPrincipal(principal, res)) return;
      if (method === "PATCH") {
        try {
          const body = await readJsonBody(req);
          const updated = registry.updateAgent(agentId, {
            ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
            ...(typeof body.description === "string" ? { description: body.description } : {}),
          });
          if (!updated) {
            writeJson(res, 404, { error: `Agent "${agentId}" not found` });
            return;
          }
          writeJson(res, 200, { agent: updated });
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (method === "DELETE") {
        const deleted = registry.deleteAgent(agentId);
        if (!deleted) {
          writeJson(res, 404, { error: `Agent "${agentId}" not found` });
          return;
        }
        writeJson(res, 200, { ok: true });
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Named exposed subagents CRUD (admin only)
    // -----------------------------------------------------------------------

    if (pathname === "/_hub/api/subagents" || pathname.startsWith("/_hub/api/subagents/")) {
      if (!requireAdminPrincipal(principal, res)) return;
    }

    if (method === "GET" && pathname === "/_hub/api/subagents") {
      writeJson(res, 200, { subagents: registry.listPublicSubagents() });
      return;
    }

    if (method === "POST" && pathname === "/_hub/api/subagents") {
      try {
        const body = await readJsonBody(req);
        const created = registry.createSubagent({
          name: typeof body.name === "string" ? body.name : "",
          displayName: typeof body.displayName === "string" ? body.displayName : undefined,
          agentId: typeof body.agentId === "string" ? body.agentId : "",
          cwd: typeof body.cwd === "string" ? body.cwd : "",
          description: typeof body.description === "string" ? body.description : undefined,
          presetPrompt: typeof body.presetPrompt === "string" ? body.presetPrompt : undefined,
          toolPreset: body.toolPreset as HubToolPreset | undefined,
          defaultModel: typeof body.defaultModel === "string" ? body.defaultModel : undefined,
          thinkingLevel: typeof body.thinkingLevel === "string" ? body.thinkingLevel : undefined,
          maxConcurrent: typeof body.maxConcurrent === "number" ? body.maxConcurrent : undefined,
          maxTimeoutSec: typeof body.maxTimeoutSec === "number" ? body.maxTimeoutSec : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
        });
        writeJson(res, 201, { subagent: created });
      } catch (error) {
        writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    const subagentMatch = /^\/_hub\/api\/subagents\/([^/]+)$/.exec(pathname);
    if (subagentMatch) {
      const name = decodeURIComponent(subagentMatch[1]);
      if (method === "GET") {
        const found = registry.getPublicSubagent(name);
        if (!found) {
          writeJson(res, 404, { error: `Exposed subagent "${name}" not found` });
          return;
        }
        writeJson(res, 200, { subagent: found });
        return;
      }
      if (method === "PATCH") {
        try {
          const body = await readJsonBody(req);
          const updated = registry.updateSubagent(name, {
            ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
            ...(typeof body.agentId === "string" ? { agentId: body.agentId } : {}),
            ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.presetPrompt === "string" ? { presetPrompt: body.presetPrompt } : {}),
            ...(body.toolPreset === null || body.toolPreset !== undefined ? { toolPreset: body.toolPreset as HubToolPreset | null } : {}),
            ...(body.defaultModel === null || typeof body.defaultModel === "string" ? { defaultModel: body.defaultModel } : {}),
            ...(body.thinkingLevel === null || typeof body.thinkingLevel === "string" ? { thinkingLevel: body.thinkingLevel } : {}),
            ...(typeof body.maxConcurrent === "number" ? { maxConcurrent: body.maxConcurrent } : {}),
            ...(typeof body.maxTimeoutSec === "number" ? { maxTimeoutSec: body.maxTimeoutSec } : {}),
            ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          });
          if (!updated) {
            writeJson(res, 404, { error: `Exposed subagent "${name}" not found` });
            return;
          }
          writeJson(res, 200, { subagent: updated });
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (method === "DELETE") {
        const deleted = registry.deleteSubagent(name);
        if (!deleted) {
          writeJson(res, 404, { error: `Exposed subagent "${name}" not found` });
          return;
        }
        writeJson(res, 200, { ok: true });
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Hub access tokens CRUD (admin only)
    // -----------------------------------------------------------------------

    if (pathname === "/_hub/api/tokens" || pathname.startsWith("/_hub/api/tokens/")) {
      if (!requireAdminPrincipal(principal, res)) return;

      if (method === "GET" && pathname === "/_hub/api/tokens") {
        writeJson(res, 200, { tokens: registry.listPublicAccessTokens() });
        return;
      }

      if (method === "POST" && pathname === "/_hub/api/tokens") {
        try {
          const body = await readJsonBody(req);
          const role = body.role === "admin" ? "admin" : "member";
          const rawAgents = Array.isArray(body.agents) ? body.agents.map(String) : [];
          const created = registry.createAccessToken({
            id: typeof body.id === "string" ? body.id : undefined,
            name: typeof body.name === "string" ? body.name : "",
            description: typeof body.description === "string" ? body.description : undefined,
            role: role as HubAccessRole,
            agents: rawAgents,
            enabled: typeof body.enabled === "boolean" ? body.enabled : true,
            expiresAt: body.expiresAt === null || typeof body.expiresAt === "string" ? body.expiresAt : undefined,
          });
          writeJson(res, 201, created);
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }

      const rotateTokMatch = /^\/_hub\/api\/tokens\/([^/]+)\/rotate$/.exec(pathname);
      if (method === "POST" && rotateTokMatch) {
        const tokenId = decodeURIComponent(rotateTokMatch[1]);
        const rotated = registry.rotateAccessToken(tokenId);
        if (!rotated) {
          writeJson(res, 404, { error: `Access token "${tokenId}" not found` });
          return;
        }
        writeJson(res, 200, rotated);
        return;
      }

      const tokMatch = /^\/_hub\/api\/tokens\/([^/]+)$/.exec(pathname);
      if (tokMatch) {
        const tokenId = decodeURIComponent(tokMatch[1]);
        if (method === "GET") {
          const found = registry.getPublicAccessToken(tokenId);
          if (!found) {
            writeJson(res, 404, { error: `Access token "${tokenId}" not found` });
            return;
          }
          writeJson(res, 200, { accessToken: found });
          return;
        }
        if (method === "PATCH") {
          try {
            const body = await readJsonBody(req);
            const updated = registry.updateAccessToken(tokenId, {
              ...(typeof body.name === "string" ? { name: body.name } : {}),
              ...(typeof body.description === "string" ? { description: body.description } : {}),
              ...(body.role === "admin" || body.role === "member" ? { role: body.role } : {}),
              ...(Array.isArray(body.agents) ? { agents: body.agents.map(String) } : {}),
              ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
              ...(body.expiresAt === null || typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
            });
            if (!updated) {
              writeJson(res, 404, { error: `Access token "${tokenId}" not found` });
              return;
            }
            writeJson(res, 200, { accessToken: updated });
          } catch (error) {
            writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
          return;
        }
        if (method === "DELETE") {
          const deleted = registry.deleteAccessToken(tokenId);
          if (!deleted) {
            writeJson(res, 404, { error: `Access token "${tokenId}" not found` });
            return;
          }
          writeJson(res, 200, { ok: true });
          return;
        }
      }
    }

    writeJson(res, 404, { error: "Unknown Hub API route" });
  };

  const resolveTargetAgent = (req: http.IncomingMessage, pathname: string, agentFromQuery: string | null): string | null => {
    const previewToken = isHtmlPreviewPath(pathname);
    if (previewToken) {
      const owner = lookupHtmlPreviewToken(previewToken);
      if (owner) return owner;
    }

    const headerRaw = req.headers["x-pi-agent"];
    const headerVal = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
    if (headerVal) {
      const normalized = normalizeAgentId(headerVal);
      if (isValidAgentId(normalized)) return normalized;
    }

    if (agentFromQuery && isValidAgentId(agentFromQuery)) {
      return agentFromQuery;
    }

    const fromRef = agentFromReferer(req.headers.referer);
    if (fromRef) return fromRef;

    const cookies = parseCookies(req.headers.cookie);
    if (cookies[HUB_AGENT_COOKIE]) {
      const normalized = normalizeAgentId(cookies[HUB_AGENT_COOKIE]);
      if (isValidAgentId(normalized)) return normalized;
    }

    return null;
  };

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    let pathname: string;
    try {
      pathname = new URL(rawUrl, "http://hub.local").pathname;
    } catch {
      writeJson(res, 400, { error: "Malformed URL" });
      return;
    }

    if (pathname === "/api/web-auth") {
      void handleWebAuthApi(req, res);
      return;
    }

    if (pathname.startsWith("/_hub/api/")) {
      void handleHubApi(req, res, pathname, rawUrl);
      return;
    }

    if (isHubPageRoute(pathname)) {
      const authEnabled = isHubAuthEnabled(password, registry);
      if (authEnabled) {
        const resolved = resolveHubPrincipal(req, {
          password,
          registry,
          throttleState,
          allowCredentialHeaders: false,
        });
        const authenticated = resolved.status === "authenticated";
        if (pathname === "/login" && authenticated) {
          res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
          res.end();
          return;
        }
        if (pathname === "/" && !authenticated) {
          const parsedUrl = new URL(rawUrl, "http://hub.local");
          const nextTarget = parsedUrl.search ? `/?${parsedUrl.searchParams.toString()}` : "";
          const location = nextTarget ? `/login?next=${encodeURIComponent(nextTarget)}` : "/login";
          res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
          res.end();
          return;
        }
      } else if (pathname === "/login") {
        res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
        res.end();
        return;
      }
      proxyHttpDirect(req, res, uiTarget);
      return;
    }

    if (isHubLocalStaticOrUiPath(pathname)) {
      if (pathname === "/api/push" || pathname.startsWith("/api/push/")) {
        const principal = requireAuthenticatedPrincipal(req, res);
        if (!principal) return;
      }
      proxyHttpDirect(req, res, uiTarget);
      return;
    }

    const previewToken = isHtmlPreviewPath(pathname);
    let principal: HubAuthPrincipal | null = null;
    if (!previewToken) {
      principal = requireAuthenticatedPrincipal(req, res);
      if (!principal) return;
    }

    const { agentFromQuery, rewrittenUrl } = stripInternalAgentParam(rawUrl);
    const agentId = resolveTargetAgent(req, pathname, agentFromQuery);
    if (!agentId) {
      writeJson(res, 503, {
        error: "No agent selected. Connect and select a Pi agent in the Hub switcher.",
        code: "hub_no_agent_selected",
      });
      return;
    }

    if (principal && !canAccessHubAgent(principal, agentId)) {
      writeJson(res, 403, {
        error: `Access denied for agent "${agentId}".`,
        code: "hub_agent_forbidden",
        agentId,
      });
      return;
    }

    const tunnel = registry.getTunnel(agentId);
    if (!tunnel || !tunnel.isOpen()) {
      writeJson(res, 503, {
        error: `Agent "${agentId}" is currently offline.`,
        code: "hub_agent_offline",
        agentId,
      });
      return;
    }

    tunnel.forwardHttp(req, res, {
      rewrittenUrl,
      captureHtmlPreviewTokens: (token) => recordHtmlPreviewToken(token, agentId),
    });
  });

  server.on("upgrade", (req, socket, head) => {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "/", "http://hub.local");
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (parsed.pathname !== "/_hub/tunnel") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const rawAgent = parsed.searchParams.get("agent") ?? "";
    const agentId = normalizeAgentId(rawAgent);
    const token = extractBearerToken(req.headers.authorization);
    if (!isValidAgentId(agentId) || !token || !registry.verifyToken(agentId, token)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const tunnel = new HubTunnelSession({
        agentId,
        ws,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        heartbeatTimeoutMs: options.heartbeatTimeoutMs,
        onRtt: (rttMs) => registry.updateRtt(agentId, rttMs),
        onClose: () => registry.detachTunnel(agentId, tunnel),
      });
      registry.attachTunnel(agentId, tunnel, {
        hostname: parsed.searchParams.get("hostname") ?? undefined,
        platform: parsed.searchParams.get("platform") ?? undefined,
        piWebVersion: parsed.searchParams.get("piWebVersion") ?? undefined,
        piVersion: parsed.searchParams.get("piVersion") ?? undefined,
      });
    });
  });

  return {
    server,
    registry,
    delegations,
    close: async () => {
      delegations.shutdown();
      unsubscribeRegistry();
      for (const client of Array.from(sseClients)) {
        try { client.res.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
      registry.closeAllTunnels("hub shutting down");
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
