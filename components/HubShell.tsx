"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import {
  getHubSnapshot,
  initHubClient,
  isHubAdminUser,
  selectHubAgent,
  subscribeHubState,
} from "@/lib/hub-client";
import { AppShell } from "./AppShell";
import { HubManageModal } from "./HubAgentSwitcher";

/**
 * Wraps the root `<AppShell />` with zero overhead in standalone mode.
 *
 * In Hub mode:
 * - Shows a clean onboarding/offline landing view when no agent is selected or
 *   when the chosen agent is offline on initial open.
 * - Remounts `<AppShell key={activeAgent} />` cleanly when switching agents so
 *   all SSE/terminal streams and React state reset with zero cross-agent leaks.
 * - Shows a slim reconnect banner if the currently mounted agent drops offline.
 */
export function HubShell() {
  const hub = useSyncExternalStore(subscribeHubState, getHubSnapshot, getHubSnapshot);
  const [manageOpen, setManageOpen] = useState(false);
  const [mountedAgent, setMountedAgent] = useState<string | null>(null);

  useEffect(() => {
    void initHubClient();
  }, []);

  const activeInfo = hub.status === "hub" && hub.activeAgent
    ? hub.agents.find((a) => a.id === hub.activeAgent) ?? null
    : null;
  const isAdmin = isHubAdminUser(hub);

  useEffect(() => {
    if (hub.status === "hub" && activeInfo?.status === "online") {
      setMountedAgent(activeInfo.id);
    } else if (hub.status === "hub" && !activeInfo) {
      setMountedAgent(null);
    }
  }, [hub.status, activeInfo]);

  if (hub.status === "probing") {
    return null;
  }

  if (hub.status === "standalone") {
    return <AppShell key="standalone" />;
  }

  // If the selected agent is already mounted in this tab and briefly disconnects,
  // keep the workspace visible with a non-intrusive offline banner so drafts stay intact.
  const canRenderWorkspace = Boolean(
    hub.activeAgent
    && activeInfo
    && (activeInfo.status === "online" || mountedAgent === hub.activeAgent),
  );

  if (canRenderWorkspace && hub.activeAgent) {
    const droppedOffline = activeInfo?.status !== "online";
    return (
      <>
        {droppedOffline && (
          <div className="hub-offline-banner" role="status">
            <span>
              节点 <strong>{activeInfo?.displayName ?? hub.activeAgent}</strong> 当前已离线，等待重新连接…
            </span>
            {isAdmin && (
              <button type="button" className="hub-btn hub-btn-sm" onClick={() => setManageOpen(true)}>
                节点管理
              </button>
            )}
          </div>
        )}
        <AppShell key={`hub:${hub.activeAgent}`} />
        {isAdmin && <HubManageModal open={manageOpen} onClose={() => setManageOpen(false)} />}
      </>
    );
  }

  return (
    <main className="hub-landing">
      <div className="hub-landing-card">
        <div className="hub-landing-head">
          <h1>Pi Web Hub</h1>
          {isAdmin && (
            <button type="button" className="hub-btn hub-btn-primary" onClick={() => setManageOpen(true)}>
              + 接入新节点
            </button>
          )}
        </div>

        {hub.activeAgent && !activeInfo && (
          <div className="hub-alert is-error">
            {isAdmin
              ? <>节点 <code>{hub.activeAgent}</code> 未在 Hub 中注册。</>
              : <>当前访问凭据无权访问节点 <code>{hub.activeAgent}</code>，或该节点未注册。</>}
          </div>
        )}
        {activeInfo && activeInfo.status === "offline" && (
          <div className="hub-alert">
            节点 <strong>{activeInfo.displayName}</strong>（<code>{activeInfo.id}</code>）当前离线，上线后将自动可用。
          </div>
        )}

        {hub.agents.length === 0 ? (
          <p className="hub-landing-empty">
            {isAdmin
              ? <>当前尚未接入任何 Pi 节点。点击右上角「接入新节点」创建节点并复制 <code>pi-web host</code> 或 <code>pi-relay</code> 启动命令即可接入。</>
              : <>当前访问 Token 尚未授权任何可用节点，请联系管理员在 Hub 中调整授权范围。</>}
          </p>
        ) : (
          <div className="hub-landing-list">
            {hub.agents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className="hub-landing-item"
                disabled={agent.status !== "online"}
                onClick={() => selectHubAgent(agent.id)}
              >
                <span className={`hub-dot ${agent.status === "online" ? "is-online" : "is-offline"}`} />
                <span className="hub-landing-item-info">
                  <strong>{agent.displayName}</strong>
                  <span>
                    {agent.id}
                    {agent.description ? ` · ${agent.description}` : ""}
                  </span>
                </span>
                <span className="hub-landing-item-status">
                  {agent.status === "online"
                    ? (agent.rttMs !== null ? `${agent.rttMs}ms · 进入` : "在线 · 进入")
                    : "离线"}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {isAdmin && <HubManageModal open={manageOpen} onClose={() => setManageOpen(false)} />}
    </main>
  );
}
