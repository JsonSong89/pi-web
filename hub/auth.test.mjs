import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAuthThrottleState } from "../lib/auth-throttle.ts";
import { PI_WEB_SESSION_COOKIE } from "../lib/web-auth.ts";
import {
  authenticateHubLogin,
  canAccessHubAgent,
  filterAgentsForPrincipal,
  isHubAdmin,
  isHubAuthEnabled,
  resolveHubPrincipal,
} from "./auth.ts";
import { HubRegistry } from "./registry.ts";

function fakeReq(headers = {}) {
  return { headers };
}

test("multi-token login, Cookie v1/v2, Bearer, Basic, role/scope enforcement, and instant revocation", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-hub-auth-"));
  const file = path.join(dir, "agents.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const reg = new HubRegistry(file);
  reg.createAgent({ id: "agent-a", displayName: "Agent A" });
  reg.createAgent({ id: "agent-b", displayName: "Agent B" });
  const throttle = createAuthThrottleState();
  const masterPassword = "master-secret-password";

  // Initially open when neither password nor tokens exist.
  assert.equal(isHubAuthEnabled(undefined, reg), false);
  const openRes = resolveHubPrincipal(fakeReq(), { password: undefined, registry: reg, throttleState: throttle });
  assert.equal(openRes.status, "authenticated");
  assert.equal(openRes.principal.kind, "open");
  assert.equal(isHubAdmin(openRes.principal), true);

  // Create scoped member token (agent-a only), wildcard member token (*), and admin token.
  const scoped = reg.createAccessToken({
    name: "Only Agent A",
    role: "member",
    agents: ["agent-a"],
  });
  const wildcardMember = reg.createAccessToken({
    name: "All Agents Member",
    role: "member",
    agents: ["*"],
  });
  const adminTok = reg.createAccessToken({
    name: "Co-Admin",
    role: "admin",
    agents: ["agent-a"], // admin always normalizes to ["*"]
  });
  const emptyMember = reg.createAccessToken({
    name: "No Agents Yet",
    role: "member",
    agents: [],
  });

  assert.deepEqual(adminTok.accessToken.agents, ["*"]);
  assert.deepEqual(emptyMember.accessToken.agents, []);
  assert.equal(isHubAuthEnabled(undefined, reg), true);

  // Master password login -> v1 cookie, admin, all agents.
  const pwLogin = authenticateHubLogin(masterPassword, {
    password: masterPassword,
    registry: reg,
    throttleState: throttle,
  });
  assert.equal(pwLogin.ok, true);
  assert.match(pwLogin.sessionCookie, /^v1\./);
  assert.equal(isHubAdmin(pwLogin.principal), true);
  assert.equal(canAccessHubAgent(pwLogin.principal, "agent-b"), true);

  // Scoped member login -> v2 cookie, non-admin, agent-a only.
  const scopedLogin = authenticateHubLogin(scoped.token, {
    password: masterPassword,
    registry: reg,
    throttleState: throttle,
  });
  assert.equal(scopedLogin.ok, true);
  assert.match(scopedLogin.sessionCookie, /^v2\./);
  assert.equal(isHubAdmin(scopedLogin.principal), false);
  assert.equal(canAccessHubAgent(scopedLogin.principal, "agent-a"), true);
  assert.equal(canAccessHubAgent(scopedLogin.principal, "agent-b"), false);

  // Resolve from v2 Cookie.
  const fromCookie = resolveHubPrincipal(
    fakeReq({ cookie: `${PI_WEB_SESSION_COOKIE}=${encodeURIComponent(scopedLogin.sessionCookie)}` }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(fromCookie.status, "authenticated");
  assert.equal(fromCookie.principal.kind, "token");
  assert.equal(canAccessHubAgent(fromCookie.principal, "agent-a"), true);
  assert.equal(canAccessHubAgent(fromCookie.principal, "agent-b"), false);
  assert.deepEqual(
    filterAgentsForPrincipal(reg.listPublicAgents(), fromCookie.principal).map((a) => a.id),
    ["agent-a"],
  );

  // Empty scope member must never be treated as wildcard.
  const emptyRes = resolveHubPrincipal(
    fakeReq({ authorization: `Bearer ${emptyMember.token}` }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(emptyRes.status, "authenticated");
  assert.equal(canAccessHubAgent(emptyRes.principal, "agent-a"), false);
  assert.deepEqual(filterAgentsForPrincipal(reg.listPublicAgents(), emptyRes.principal), []);

  // Wildcard member can access all agents but is NOT admin.
  const wildRes = resolveHubPrincipal(
    fakeReq({ authorization: `Bearer ${wildcardMember.token}` }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(wildRes.status, "authenticated");
  assert.equal(isHubAdmin(wildRes.principal), false);
  assert.equal(canAccessHubAgent(wildRes.principal, "agent-a"), true);
  assert.equal(canAccessHubAgent(wildRes.principal, "agent-b"), true);

  // Basic Auth accepts access token as password with username `pi`.
  const basicHeader = `Basic ${Buffer.from(`pi:${adminTok.token}`).toString("base64")}`;
  const basicRes = resolveHubPrincipal(
    fakeReq({ authorization: basicHeader }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(basicRes.status, "authenticated");
  assert.equal(isHubAdmin(basicRes.principal), true);

  // Editing scope takes effect immediately on existing v2 cookie!
  reg.updateAccessToken(scoped.accessToken.id, { agents: ["agent-b"] });
  const afterScopeEdit = resolveHubPrincipal(
    fakeReq({ cookie: `${PI_WEB_SESSION_COOKIE}=${encodeURIComponent(scopedLogin.sessionCookie)}` }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(afterScopeEdit.status, "authenticated");
  assert.equal(canAccessHubAgent(afterScopeEdit.principal, "agent-a"), false);
  assert.equal(canAccessHubAgent(afterScopeEdit.principal, "agent-b"), true);

  // Disabling token immediately invalidates existing v2 cookie and Bearer.
  reg.updateAccessToken(scoped.accessToken.id, { enabled: false });
  const afterDisable = resolveHubPrincipal(
    fakeReq({ cookie: `${PI_WEB_SESSION_COOKIE}=${encodeURIComponent(scopedLogin.sessionCookie)}` }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(afterDisable.status, "unauthenticated");

  // Re-enabling then rotating invalidates old v2 cookie because HMAC binds to tokenHash.
  reg.updateAccessToken(scoped.accessToken.id, { enabled: true });
  reg.rotateAccessToken(scoped.accessToken.id);
  const afterRotate = resolveHubPrincipal(
    fakeReq({ cookie: `${PI_WEB_SESSION_COOKIE}=${encodeURIComponent(scopedLogin.sessionCookie)}` }),
    { password: masterPassword, registry: reg, throttleState: throttle },
  );
  assert.equal(afterRotate.status, "unauthenticated");

  // Expired token is rejected.
  const expiredTok = reg.createAccessToken({
    name: "Expired",
    role: "member",
    agents: ["*"],
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.equal(expiredTok.accessToken.expired, true);
  const expiredRes = resolveHubPrincipal(
    fakeReq({ authorization: `Bearer ${expiredTok.token}` }),
    { password: masterPassword, registry: reg, throttleState: createAuthThrottleState() },
  );
  assert.equal(expiredRes.status, "unauthenticated");

  // Brute-force throttling blocks consecutive bad attempts.
  const freshThrottle = createAuthThrottleState();
  const now = Date.now();
  const fail1 = authenticateHubLogin("wrong-secret", {
    password: masterPassword,
    registry: reg,
    throttleState: freshThrottle,
    now,
  });
  assert.equal(fail1.ok, false);
  assert.equal(fail1.status, 401);
  const fail2 = authenticateHubLogin(masterPassword, {
    password: masterPassword,
    registry: reg,
    throttleState: freshThrottle,
    now: now + 10,
  });
  assert.equal(fail2.ok, false);
  assert.equal(fail2.status, 429);
});
