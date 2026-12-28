"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  browseRemoteAgentDirs,
  buildHostConnectCommand,
  buildRelayConnectCommand,
  createHubAgent,
  createHubSubagent,
  deleteHubAgent,
  deleteHubSubagent,
  getHubSnapshot,
  inspectRemoteAgentCwd,
  listRemoteAgentProjects,
  reorderHubAgents,
  rotateHubAgentToken,
  selectHubAgent,
  subscribeHubState,
  updateHubAgent,
  updateHubSubagent,
  type HubAgentInfo,
  type HubExposedSubagentInfo,
  type RemoteCwdInspectResult,
  type RemoteDirBrowseResult,
  type RemoteProjectEntry,
} from "@/lib/hub-client";
import { copyText } from "@/lib/clipboard";

export type HubManageTab = "nodes" | "subagents";

function formatPlatform(platform?: string): string {
  if (!platform) return "";
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform;
}

/** New order for a drag from sourceId onto targetId (before or after it); null when nothing moves. */
function reorderIds(ids: readonly string[], sourceId: string, targetId: string, after: boolean): string[] | null {
  if (sourceId === targetId || !ids.includes(sourceId) || !ids.includes(targetId)) return null;
  const next = ids.filter((id) => id !== sourceId);
  const targetIndex = next.indexOf(targetId);
  if (targetIndex < 0) return null;
  next.splice(targetIndex + (after ? 1 : 0), 0, sourceId);
  return next.every((id, index) => id === ids[index]) ? null : next;
}

function RemoteFolderBrowser({
  agentId,
  initialPath,
  onSelect,
  onClose,
}: {
  agentId: string;
  initialPath: string;
  onSelect: (chosenPath: string) => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [listing, setListing] = useState<RemoteDirBrowseResult | null>(null);

  const loadPath = async (targetPath?: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await browseRemoteAgentDirs(agentId, targetPath);
      setListing(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPath(initialPath.trim() || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  return (
    <div className="hub-dir-browser">
      <div className="hub-dir-browser-head">
        <code className="hub-dir-path">{listing?.path || "(选择盘符 / 根目录)"}</code>
        <div className="hub-card-actions">
          {listing?.parentPath !== null && listing?.parentPath !== undefined && (
            <button
              type="button"
              className="hub-btn hub-btn-sm"
              disabled={loading}
              onClick={() => void loadPath(listing.parentPath ?? "")}
            >
              ↑ 上级
            </button>
          )}
          {listing?.path && (
            <button
              type="button"
              className="hub-btn hub-btn-primary hub-btn-sm"
              onClick={() => {
                onSelect(listing.path);
                onClose();
              }}
            >
              选择此目录
            </button>
          )}
          <button type="button" className="hub-btn hub-btn-sm" onClick={onClose}>
            收起
          </button>
        </div>
      </div>

      {error && <div className="hub-alert is-error">{error}</div>}
      {loading && <div className="hub-dir-empty">正在读取远端目录…</div>}

      {!loading && listing && (
        <div className="hub-dir-list">
          {listing.drives && listing.drives.length > 0 && listing.drives.map((drive) => (
            <button
              key={drive}
              type="button"
              className="hub-dir-entry"
              onClick={() => void loadPath(drive)}
            >
              <span>💾 {drive}</span>
            </button>
          ))}
          {listing.directories.map((dir) => (
            <button
              key={dir.path}
              type="button"
              className="hub-dir-entry"
              onClick={() => void loadPath(dir.path)}
            >
              <span>📁 {dir.name}</span>
            </button>
          ))}
          {(!listing.drives || listing.drives.length === 0) && listing.directories.length === 0 && (
            <div className="hub-dir-empty">此目录下无子文件夹</div>
          )}
        </div>
      )}
    </div>
  );
}

export function HubManageModal({
  open,
  initialTab = "nodes",
  onClose,
}: {
  open: boolean;
  initialTab?: HubManageTab;
  onClose: () => void;
}) {
  const hub = useSyncExternalStore(subscribeHubState, getHubSnapshot, getHubSnapshot);
  const [tab, setTab] = useState<HubManageTab>(initialTab);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // --- Nodes tab state ---
  const [newId, setNewId] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [issued, setIssued] = useState<{ agentId: string; token: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editNodeName, setEditNodeName] = useState("");
  const [editNodeDesc, setEditNodeDesc] = useState("");
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [nodeDrop, setNodeDrop] = useState<{ id: string; after: boolean } | null>(null);

  // --- Exposed subagents tab state ---
  const [editingSubName, setEditingSubName] = useState<string | null>(null);
  const [subFormOpen, setSubFormOpen] = useState(false);
  const [subName, setSubName] = useState("");
  const [subDisplayName, setSubDisplayName] = useState("");
  const [subAgentId, setSubAgentId] = useState("");
  const [subCwd, setSubCwd] = useState("");
  const [subDesc, setSubDesc] = useState("");
  const [subPresetPrompt, setSubPresetPrompt] = useState("");
  const [subToolPreset, setSubToolPreset] = useState<"default" | "read-only">("default");
  const [subDefaultModel, setSubDefaultModel] = useState("");
  const [subMaxConcurrent, setSubMaxConcurrent] = useState("2");
  const [subMaxTimeoutSec, setSubMaxTimeoutSec] = useState("1800");
  const [dirBrowserOpen, setDirBrowserOpen] = useState(false);
  const [remoteProjects, setRemoteProjects] = useState<RemoteProjectEntry[]>([]);
  const [cwdInspect, setCwdInspect] = useState<RemoteCwdInspectResult | null>(null);
  const [inspectingCwd, setInspectingCwd] = useState(false);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Load known project folders whenever the selected host in the subagent form changes (if online).
  const selectedHost = hub.agents.find((a) => a.id === subAgentId) ?? null;
  const selectedHostId = selectedHost?.id ?? null;
  const selectedHostOnline = selectedHost?.status === "online";
  useEffect(() => {
    if (!open || tab !== "subagents" || !subFormOpen || !selectedHostId || !selectedHostOnline) {
      setRemoteProjects([]);
      return;
    }
    let cancelled = false;
    void listRemoteAgentProjects(selectedHostId)
      .then((list) => {
        if (!cancelled) setRemoteProjects(list);
      })
      .catch(() => {
        if (!cancelled) setRemoteProjects([]);
      });
    return () => { cancelled = true; };
  }, [open, tab, subFormOpen, selectedHostId, selectedHostOnline]);

  if (!open) return null;

  const handleCopy = async (key: string, text: string) => {
    try {
      await copyText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
    } catch {
      // Clipboard refused.
    }
  };

  // --- Nodes handlers ---
  const handleCreateNode = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const result = await createHubAgent({
        id: newId,
        displayName: newDisplayName || undefined,
        description: newDescription || undefined,
      });
      setIssued({ agentId: result.agent.id, token: result.token });
      setNewId("");
      setNewDisplayName("");
      setNewDescription("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRotateNode = async (agent: HubAgentInfo) => {
    if (!window.confirm(`为节点 "${agent.displayName}" 重新生成 Token？旧连接将立即断开。`)) return;
    setError(null);
    setBusy(true);
    try {
      const result = await rotateHubAgentToken(agent.id);
      setIssued({ agentId: result.agent.id, token: result.token });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteNode = async (agent: HubAgentInfo) => {
    const subNote = agent.exposedSubagentCount > 0
      ? `（同时会移除绑定在该主机上的暴露子 Agent）`
      : "";
    if (!window.confirm(`确认删除节点 "${agent.displayName}" (${agent.id})？${subNote}`)) return;
    setError(null);
    setBusy(true);
    try {
      await deleteHubAgent(agent.id);
      if (issued?.agentId === agent.id) setIssued(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const startEditNode = (agent: HubAgentInfo) => {
    setEditingNodeId(agent.id);
    setEditNodeName(agent.displayName);
    setEditNodeDesc(agent.description);
  };

  const saveEditNode = async (id: string) => {
    setError(null);
    setBusy(true);
    try {
      await updateHubAgent(id, { displayName: editNodeName, description: editNodeDesc });
      setEditingNodeId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const moveNode = (sourceId: string, targetId: string, after: boolean) => {
    const ids = reorderIds(hub.agents.map((agent) => agent.id), sourceId, targetId, after);
    if (!ids) return;
    void reorderHubAgents(ids).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  // --- Exposed subagents handlers ---
  const openNewSubagentForm = () => {
    setError(null);
    setEditingSubName(null);
    setSubName("");
    setSubDisplayName("");
    const defaultHost = hub.agents.find((a) => a.id === hub.activeAgent)?.id
      ?? hub.agents.find((a) => a.status === "online")?.id
      ?? hub.agents[0]?.id
      ?? "";
    setSubAgentId(defaultHost);
    setSubCwd("");
    setSubDesc("");
    setSubPresetPrompt("");
    setSubToolPreset("default");
    setSubDefaultModel("");
    setSubMaxConcurrent("2");
    setSubMaxTimeoutSec("1800");
    setDirBrowserOpen(false);
    setCwdInspect(null);
    setSubFormOpen(true);
  };

  const openEditSubagentForm = (sub: HubExposedSubagentInfo) => {
    setError(null);
    setEditingSubName(sub.name);
    setSubName(sub.name);
    setSubDisplayName(sub.displayName);
    setSubAgentId(sub.agentId);
    setSubCwd(sub.cwd);
    setSubDesc(sub.description);
    setSubPresetPrompt(sub.presetPrompt);
    setSubToolPreset(sub.toolPreset === "read-only" ? "read-only" : "default");
    setSubDefaultModel(sub.defaultModel ?? "");
    setSubMaxConcurrent(String(sub.maxConcurrent || 2));
    setSubMaxTimeoutSec(String(sub.maxTimeoutSec || 1800));
    setDirBrowserOpen(false);
    setCwdInspect(null);
    setSubFormOpen(true);
  };

  const runInspectCwd = async (hostId: string, candidateCwd: string) => {
    const trimmed = candidateCwd.trim();
    if (!hostId || !trimmed) return;
    setInspectingCwd(true);
    setCwdInspect(null);
    try {
      const result = await inspectRemoteAgentCwd(hostId, trimmed);
      setCwdInspect(result);
      if (result.valid && result.cwd) {
        setSubCwd(result.cwd);
      }
    } catch (err) {
      setCwdInspect({ valid: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setInspectingCwd(false);
    }
  };

  const handleSaveSubagent = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const maxConcurrent = Math.max(1, Math.min(32, Number.parseInt(subMaxConcurrent, 10) || 2));
      const maxTimeoutSec = Math.max(10, Math.min(86_400, Number.parseInt(subMaxTimeoutSec, 10) || 1800));
      if (editingSubName) {
        await updateHubSubagent(editingSubName, {
          displayName: subDisplayName || editingSubName,
          agentId: subAgentId,
          cwd: subCwd.trim(),
          description: subDesc,
          presetPrompt: subPresetPrompt,
          toolPreset: subToolPreset,
          defaultModel: subDefaultModel.trim() || null,
          maxConcurrent,
          maxTimeoutSec,
        });
      } else {
        await createHubSubagent({
          name: subName,
          displayName: subDisplayName || undefined,
          agentId: subAgentId,
          cwd: subCwd.trim(),
          description: subDesc,
          presetPrompt: subPresetPrompt,
          toolPreset: subToolPreset,
          defaultModel: subDefaultModel.trim() || undefined,
          maxConcurrent,
          maxTimeoutSec,
          enabled: true,
        });
      }
      setSubFormOpen(false);
      setEditingSubName(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSubagent = async (sub: HubExposedSubagentInfo) => {
    setError(null);
    setBusy(true);
    try {
      await updateHubSubagent(sub.name, { enabled: !sub.enabled });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSubagent = async (sub: HubExposedSubagentInfo) => {
    if (!window.confirm(`确认删除暴露的子 Agent "${sub.displayName}" (${sub.name})？`)) return;
    setError(null);
    setBusy(true);
    try {
      await deleteHubSubagent(sub.name);
      if (editingSubName === sub.name) {
        setSubFormOpen(false);
        setEditingSubName(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const hostCommand = issued ? buildHostConnectCommand(issued.agentId, issued.token) : "";
  const relayCommand = issued ? buildRelayConnectCommand(issued.agentId, issued.token) : "";
  const enabledSubCount = hub.subagents.filter((s) => s.enabled).length;

  return (
    <div className="hub-modal-backdrop" onClick={onClose}>
      <div
        className="hub-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Pi Web Hub 管理"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="hub-modal-header">
          <div className="hub-modal-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "nodes"}
              className={`hub-modal-tab${tab === "nodes" ? " is-active" : ""}`}
              onClick={() => { setError(null); setTab("nodes"); }}
            >
              接入节点 ({hub.agents.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "subagents"}
              className={`hub-modal-tab${tab === "subagents" ? " is-active" : ""}`}
              onClick={() => { setError(null); setTab("subagents"); }}
            >
              暴露子 Agent ({enabledSubCount}/{hub.subagents.length})
            </button>
          </div>
          <button type="button" className="hub-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="hub-modal-body">
          {error && <div className="hub-alert is-error">{error}</div>}

          {tab === "nodes" && (
            <>
              {issued && (
                <div className="hub-token-box">
                  <div className="hub-token-box-head">
                    <strong>节点 <code>{issued.agentId}</code> 接入命令（Token 仅展示一次）</strong>
                    <button
                      type="button"
                      className="hub-btn hub-btn-sm"
                      onClick={() => void handleCopy("host", hostCommand)}
                    >
                      {copiedKey === "host" ? "已复制" : "复制 Host 命令"}
                    </button>
                  </div>
                  <pre className="hub-code-block">{hostCommand}</pre>
                  <div className="hub-token-box-head" style={{ marginTop: 8 }}>
                    <span className="hub-muted">已有本地 pi-web 时使用轻量中继：</span>
                    <button
                      type="button"
                      className="hub-btn hub-btn-sm"
                      onClick={() => void handleCopy("relay", relayCommand)}
                    >
                      {copiedKey === "relay" ? "已复制" : "复制 Relay 命令"}
                    </button>
                  </div>
                  <pre className="hub-code-block">{relayCommand}</pre>
                  <div className="hub-token-box-foot">
                    <span>Token：<code>{issued.token}</code></span>
                    <button
                      type="button"
                      className="hub-link-btn"
                      onClick={() => void handleCopy("tok", issued.token)}
                    >
                      {copiedKey === "tok" ? "已复制 Token" : "仅复制 Token"}
                    </button>
                  </div>
                </div>
              )}

              <form className="hub-create-form" onSubmit={(e) => void handleCreateNode(e)}>
                <div className="hub-form-row">
                  <input
                    type="text"
                    className="hub-input"
                    placeholder="节点 ID（如 mac-mini、gpu-4090）"
                    value={newId}
                    onChange={(e) => setNewId(e.target.value)}
                    required
                    disabled={busy}
                  />
                  <input
                    type="text"
                    className="hub-input"
                    placeholder="显示名称（可选）"
                    value={newDisplayName}
                    onChange={(e) => setNewDisplayName(e.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="hub-form-row">
                  <input
                    type="text"
                    className="hub-input"
                    placeholder="节点说明（可选，例如：RTX 4090 / macOS 开发机）"
                    value={newDescription}
                    onChange={(e) => setNewDescription(e.target.value)}
                    disabled={busy}
                  />
                  <button type="submit" className="hub-btn hub-btn-primary" disabled={busy || !newId.trim()}>
                    新增节点
                  </button>
                </div>
              </form>

              <div className="hub-agent-table">
                {hub.agents.length === 0 ? (
                  <div className="hub-empty-note">尚未注册任何节点。请先在上方新增节点并复制接入命令。</div>
                ) : (
                  hub.agents.map((agent) => (
                    <div
                      key={agent.id}
                      className={`hub-agent-card${draggingNodeId === agent.id ? " is-dragging" : ""}${nodeDrop?.id === agent.id ? (nodeDrop.after ? " is-drop-after" : " is-drop-before") : ""}`}
                      onDragOver={(event) => {
                        if (!draggingNodeId || draggingNodeId === agent.id || editingNodeId === agent.id) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        const rect = event.currentTarget.getBoundingClientRect();
                        const after = event.clientY >= rect.top + rect.height / 2;
                        setNodeDrop((prev) => prev?.id === agent.id && prev.after === after ? prev : { id: agent.id, after });
                      }}
                      onDragLeave={(event) => {
                        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                        setNodeDrop((prev) => prev?.id === agent.id ? null : prev);
                      }}
                      onDrop={(event) => {
                        if (!draggingNodeId || draggingNodeId === agent.id) return;
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        const after = event.clientY >= rect.top + rect.height / 2;
                        moveNode(draggingNodeId, agent.id, after);
                        setDraggingNodeId(null);
                        setNodeDrop(null);
                      }}
                    >
                      {editingNodeId === agent.id ? (
                        <div className="hub-edit-inline">
                          <div className="hub-form-row">
                            <input
                              type="text"
                              className="hub-input"
                              value={editNodeName}
                              onChange={(e) => setEditNodeName(e.target.value)}
                              placeholder="显示名称"
                            />
                            <input
                              type="text"
                              className="hub-input"
                              value={editNodeDesc}
                              onChange={(e) => setEditNodeDesc(e.target.value)}
                              placeholder="节点说明"
                            />
                          </div>
                          <div className="hub-card-actions">
                            <button type="button" className="hub-btn hub-btn-primary hub-btn-sm" onClick={() => void saveEditNode(agent.id)} disabled={busy}>
                              保存
                            </button>
                            <button type="button" className="hub-btn hub-btn-sm" onClick={() => setEditingNodeId(null)}>
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="hub-agent-card-main">
                            <div className="hub-agent-card-title">
                              <span
                                className="hub-agent-drag-handle"
                                draggable
                                title="拖动排序"
                                aria-hidden="true"
                                onDragStart={(event) => {
                                  setDraggingNodeId(agent.id);
                                  event.dataTransfer.effectAllowed = "move";
                                  event.dataTransfer.setData("text/plain", agent.id);
                                }}
                                onDragEnd={() => {
                                  setDraggingNodeId(null);
                                  setNodeDrop(null);
                                }}
                              >
                                ⋮⋮
                              </span>
                              <span className={`hub-dot ${agent.status === "online" ? "is-online" : "is-offline"}`} />
                              <strong>{agent.displayName}</strong>
                              <code className="hub-agent-id">{agent.id}</code>
                              {agent.exposedSubagentCount > 0 && (
                                <span className="hub-badge">{agent.exposedSubagentCount} 个暴露子 Agent</span>
                              )}
                              {agent.rttMs !== null && agent.status === "online" && (
                                <span className="hub-rtt">{agent.rttMs}ms</span>
                              )}
                            </div>
                            {agent.description && <div className="hub-agent-desc">{agent.description}</div>}
                            {agent.meta && (
                              <div className="hub-agent-meta">
                                {[formatPlatform(agent.meta.platform), agent.meta.hostname, agent.meta.piWebVersion ? `v${agent.meta.piWebVersion}` : ""].filter(Boolean).join(" · ")}
                              </div>
                            )}
                          </div>
                          <div className="hub-card-actions">
                            {agent.status === "online" && (
                              <button
                                type="button"
                                className="hub-btn hub-btn-sm"
                                onClick={() => {
                                  selectHubAgent(agent.id);
                                  onClose();
                                }}
                              >
                                切换
                              </button>
                            )}
                            <button type="button" className="hub-btn hub-btn-sm" onClick={() => startEditNode(agent)}>
                              编辑
                            </button>
                            <button type="button" className="hub-btn hub-btn-sm" onClick={() => void handleRotateNode(agent)} disabled={busy}>
                              重置 Token
                            </button>
                            <button type="button" className="hub-btn hub-btn-sm hub-btn-danger" onClick={() => void handleDeleteNode(agent)} disabled={busy}>
                              删除
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {tab === "subagents" && (
            <>
              <div className="hub-subagent-toolbar">
                <span className="hub-subagent-hint">
                  按项目文件夹暴露子 Agent（单台主机可暴露多个不同角色，启用后对所有已接入节点开放）
                </span>
                {!subFormOpen && (
                  <button
                    type="button"
                    className="hub-btn hub-btn-primary hub-btn-sm"
                    disabled={hub.agents.length === 0}
                    onClick={openNewSubagentForm}
                  >
                    + 暴露子 Agent
                  </button>
                )}
              </div>

              {subFormOpen && (
                <form className="hub-subagent-form" onSubmit={(e) => void handleSaveSubagent(e)}>
                  <div className="hub-form-row">
                    <label className="hub-field">
                      <span>子 Agent 名称（唯一标识，供 RemoteAgent 调用）</span>
                      <input
                        type="text"
                        className="hub-input"
                        placeholder="如 pi-web-expert、nginx-ops"
                        value={subName}
                        onChange={(e) => setSubName(e.target.value)}
                        required
                        disabled={busy || Boolean(editingSubName)}
                      />
                    </label>
                    <label className="hub-field">
                      <span>显示名称（可选）</span>
                      <input
                        type="text"
                        className="hub-input"
                        placeholder="如 Pi Web 架构专家"
                        value={subDisplayName}
                        onChange={(e) => setSubDisplayName(e.target.value)}
                        disabled={busy}
                      />
                    </label>
                  </div>

                  <div className="hub-form-row">
                    <label className="hub-field">
                      <span>所属主机节点</span>
                      <select
                        className="hub-input"
                        value={subAgentId}
                        onChange={(e) => {
                          setSubAgentId(e.target.value);
                          setDirBrowserOpen(false);
                          setCwdInspect(null);
                        }}
                        required
                        disabled={busy}
                      >
                        {hub.agents.map((agent) => (
                          <option key={agent.id} value={agent.id}>
                            {agent.displayName} ({agent.id}) {agent.status === "online" ? "· 在线" : "· 离线"}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="hub-field">
                      <span>工具权限</span>
                      <select
                        className="hub-input"
                        value={subToolPreset}
                        onChange={(e) => setSubToolPreset(e.target.value === "read-only" ? "read-only" : "default")}
                        disabled={busy}
                      >
                        <option value="default">默认（加载该项目完整工具与扩展）</option>
                        <option value="read-only">只读（read, grep, find, ls）</option>
                      </select>
                    </label>
                  </div>

                  <div className="hub-field">
                    <span>项目文件夹路径（将自动加载该目录下的项目级插件、技能、MCP 与 AGENTS.md）</span>
                    <div className="hub-form-row">
                      <input
                        type="text"
                        className="hub-input"
                        placeholder={selectedHost?.meta?.platform === "win32" ? "如 D:\\code\\my-project" : "如 /work/code/my-project"}
                        value={subCwd}
                        onChange={(e) => {
                          setSubCwd(e.target.value);
                          setCwdInspect(null);
                        }}
                        required
                        disabled={busy}
                      />
                      <button
                        type="button"
                        className="hub-btn hub-btn-sm"
                        disabled={!selectedHost || selectedHost.status !== "online" || busy}
                        onClick={() => setDirBrowserOpen((v) => !v)}
                        title={selectedHost?.status === "online" ? "实时浏览该主机上的文件夹" : "主机离线，无法浏览目录"}
                      >
                        {dirBrowserOpen ? "收起浏览" : "浏览远端目录"}
                      </button>
                      <button
                        type="button"
                        className="hub-btn hub-btn-sm"
                        disabled={!selectedHost || selectedHost.status !== "online" || !subCwd.trim() || inspectingCwd}
                        onClick={() => void runInspectCwd(subAgentId, subCwd)}
                      >
                        {inspectingCwd ? "校验中…" : "校验目录"}
                      </button>
                    </div>
                  </div>

                  {remoteProjects.length > 0 && (
                    <div className="hub-project-chips">
                      <span className="hub-project-chips-label">该主机已有项目：</span>
                      {remoteProjects.slice(0, 8).map((proj) => (
                        <button
                          key={proj.cwd}
                          type="button"
                          className={`hub-chip${subCwd === proj.cwd ? " is-active" : ""}`}
                          onClick={() => {
                            setSubCwd(proj.cwd);
                            void runInspectCwd(subAgentId, proj.cwd);
                          }}
                          title={`${proj.cwd} (${proj.sessionCount} 个会话)`}
                        >
                          {proj.cwd}
                        </button>
                      ))}
                    </div>
                  )}

                  {dirBrowserOpen && selectedHost?.status === "online" && (
                    <RemoteFolderBrowser
                      agentId={selectedHost.id}
                      initialPath={subCwd}
                      onSelect={(chosen) => {
                        setSubCwd(chosen);
                        void runInspectCwd(selectedHost.id, chosen);
                      }}
                      onClose={() => setDirBrowserOpen(false)}
                    />
                  )}

                  {cwdInspect && (
                    <div className={`hub-cwd-inspect ${cwdInspect.valid ? "is-ok" : "is-error"}`}>
                      {cwdInspect.valid ? (
                        <>
                          <span>✓ 目录存在：<code>{cwdInspect.cwd}</code></span>
                          {cwdInspect.skills && cwdInspect.skills.length > 0 && (
                            <span className="hub-cwd-skills">
                              检测到 {cwdInspect.skills.length} 个技能：{cwdInspect.skills.slice(0, 6).map((s) => s.name).join(", ")}
                              {cwdInspect.skills.length > 6 ? " …" : ""}
                            </span>
                          )}
                        </>
                      ) : (
                        <span>✕ {cwdInspect.error ?? "目录不可用"}</span>
                      )}
                    </div>
                  )}

                  <label className="hub-field">
                    <span>用途说明（供其他 Agent 的 LLM 判断何时委派给它）</span>
                    <input
                      type="text"
                      className="hub-input"
                      placeholder="如：负责查阅和诊断 ali-s 上的 Nginx 与 Docker 服务配置"
                      value={subDesc}
                      onChange={(e) => setSubDesc(e.target.value)}
                      disabled={busy}
                    />
                  </label>

                  <label className="hub-field">
                    <span>角色定义 / 预设 Prompt（每次被调用时自动注入）</span>
                    <textarea
                      className="hub-textarea"
                      rows={4}
                      placeholder="例如：你是该项目的专属维护专家。收到任务后先检查项目内的脚本与技能，输出简洁的结论和命令证据，不做未经授权的破坏性修改。"
                      value={subPresetPrompt}
                      onChange={(e) => setSubPresetPrompt(e.target.value)}
                      disabled={busy}
                    />
                  </label>

                  <div className="hub-form-row">
                    <label className="hub-field">
                      <span>默认模型（可选 provider/modelId）</span>
                      <input
                        type="text"
                        className="hub-input"
                        placeholder="留空使用主机默认模型"
                        value={subDefaultModel}
                        onChange={(e) => setSubDefaultModel(e.target.value)}
                        disabled={busy}
                      />
                    </label>
                    <label className="hub-field hub-field-narrow">
                      <span>并发上限</span>
                      <input
                        type="number"
                        min={1}
                        max={32}
                        className="hub-input"
                        value={subMaxConcurrent}
                        onChange={(e) => setSubMaxConcurrent(e.target.value)}
                        disabled={busy}
                      />
                    </label>
                    <label className="hub-field hub-field-narrow">
                      <span>超时（秒）</span>
                      <input
                        type="number"
                        min={10}
                        max={86400}
                        className="hub-input"
                        value={subMaxTimeoutSec}
                        onChange={(e) => setSubMaxTimeoutSec(e.target.value)}
                        disabled={busy}
                      />
                    </label>
                  </div>

                  <div className="hub-card-actions">
                    <button
                      type="submit"
                      className="hub-btn hub-btn-primary hub-btn-sm"
                      disabled={busy || (!editingSubName && !subName.trim()) || !subAgentId || !subCwd.trim()}
                    >
                      {editingSubName ? "保存修改" : "确认暴露"}
                    </button>
                    <button
                      type="button"
                      className="hub-btn hub-btn-sm"
                      onClick={() => {
                        setSubFormOpen(false);
                        setEditingSubName(null);
                      }}
                    >
                      取消
                    </button>
                  </div>
                </form>
              )}

              <div className="hub-agent-table">
                {hub.subagents.length === 0 ? (
                  <div className="hub-empty-note">
                    尚未配置暴露的子 Agent。点击右上角「+ 暴露子 Agent」，为任意主机上的项目文件夹创建专属角色。
                  </div>
                ) : (
                  hub.subagents.map((sub) => (
                    <div key={sub.name} className={`hub-agent-card${sub.enabled ? "" : " is-disabled"}`}>
                      <div className="hub-agent-card-main">
                        <div className="hub-agent-card-title">
                          <span className={`hub-dot ${sub.enabled && sub.hostStatus === "online" ? "is-online" : "is-offline"}`} />
                          <strong>{sub.displayName}</strong>
                          <code className="hub-agent-id">{sub.name}</code>
                          <span className="hub-host-pill">@{sub.agentId}</span>
                          {sub.toolPreset === "read-only" && <span className="hub-badge">只读</span>}
                          {sub.presetPrompt.trim() && <span className="hub-badge">含预设 Prompt</span>}
                          {!sub.enabled && <span className="hub-agent-id">已停用</span>}
                        </div>
                        <div className="hub-agent-meta">📁 {sub.cwd}</div>
                        {sub.description && <div className="hub-agent-desc">{sub.description}</div>}
                      </div>
                      <div className="hub-card-actions">
                        <button
                          type="button"
                          className="hub-btn hub-btn-sm"
                          disabled={busy}
                          onClick={() => void handleToggleSubagent(sub)}
                        >
                          {sub.enabled ? "停用" : "启用"}
                        </button>
                        <button
                          type="button"
                          className="hub-btn hub-btn-sm"
                          disabled={busy}
                          onClick={() => openEditSubagentForm(sub)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="hub-btn hub-btn-sm hub-btn-danger"
                          disabled={busy}
                          onClick={() => void handleDeleteSubagent(sub)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function HubAgentSwitcher() {
  const hub = useSyncExternalStore(subscribeHubState, getHubSnapshot, getHubSnapshot);
  const [menuOpen, setMenuOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [manageTab, setManageTab] = useState<HubManageTab>("nodes");
  const containerRef = useRef<HTMLDivElement>(null);
  const [draggedAgentId, setDraggedAgentId] = useState<string | null>(null);
  const [agentDrop, setAgentDrop] = useState<{ id: string; after: boolean } | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  // Completely invisible in standalone single-machine Pi Web mode.
  if (hub.status !== "hub") return null;

  const active = hub.agents.find((a) => a.id === hub.activeAgent) ?? null;
  const onlineCount = hub.agents.filter((a) => a.status === "online").length;
  const enabledSubagentsCount = hub.subagents.filter((s) => s.enabled).length;
  const versionMismatch = Boolean(
    active?.status === "online"
    && hub.serverVersion
    && active.meta?.piWebVersion
    && active.meta.piWebVersion !== hub.serverVersion,
  );
  const moveAgent = (sourceId: string, targetId: string, after: boolean) => {
    const ids = reorderIds(hub.agents.map((agent) => agent.id), sourceId, targetId, after);
    if (ids) void reorderHubAgents(ids).catch(() => {});
  };

  return (
    <div ref={containerRef} className="hub-switcher">
      <button
        type="button"
        className={`hub-switcher-trigger${menuOpen ? " is-open" : ""}`}
        onClick={() => setMenuOpen((prev) => !prev)}
        aria-expanded={menuOpen}
        aria-haspopup="listbox"
        title={active
          ? `${active.displayName} (${active.id})${active.status === "online" ? "" : " · 离线"}${versionMismatch ? ` · 版本差异 (节点 ${active.meta?.piWebVersion} vs Hub ${hub.serverVersion})` : ""}`
          : "选择接入的 Pi Agent"}
      >
        <span
          className={`hub-dot ${
            active?.status === "online"
              ? (versionMismatch ? "is-warn" : "is-online")
              : "is-offline"
          }`}
        />
        <span className="hub-switcher-label">
          {active ? active.displayName : (hub.activeAgent ?? "选择 Agent")}
        </span>
        <span className="hub-switcher-count">{onlineCount}/{hub.agents.length}</span>
        <span className="hub-switcher-caret" aria-hidden="true">▾</span>
      </button>
      <button
        type="button"
        className="hub-switcher-subagents"
        title={`暴露子 Agent（启用 ${enabledSubagentsCount} / 共 ${hub.subagents.length}）`}
        aria-label={`暴露子 Agent（启用 ${enabledSubagentsCount} / 共 ${hub.subagents.length}）`}
        onClick={() => {
          setMenuOpen(false);
          setManageTab("subagents");
          setManageOpen(true);
        }}
      >
        <span aria-hidden="true">✦</span>
        <span>{enabledSubagentsCount}/{hub.subagents.length}</span>
      </button>

      {menuOpen && (
        <div className="hub-switcher-menu" role="listbox" aria-label="已接入的 Pi Agent">
          {hub.agents.length === 0 ? (
            <div className="hub-switcher-empty">暂无已注册节点</div>
          ) : (
            hub.agents.map((agent) => {
              const isSelected = agent.id === hub.activeAgent;
              return (
                <div
                  key={agent.id}
                  className={`hub-switcher-item${isSelected ? " is-selected" : ""}${draggedAgentId === agent.id ? " is-dragging" : ""}${agentDrop?.id === agent.id ? (agentDrop.after ? " is-drop-after" : " is-drop-before") : ""}`}
                  draggable
                  onDragStart={(event) => {
                    setDraggedAgentId(agent.id);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", agent.id);
                  }}
                  onDragOver={(event) => {
                    if (!draggedAgentId || draggedAgentId === agent.id) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    const rect = event.currentTarget.getBoundingClientRect();
                    const after = event.clientY >= rect.top + rect.height / 2;
                    setAgentDrop((prev) => prev?.id === agent.id && prev.after === after ? prev : { id: agent.id, after });
                  }}
                  onDragLeave={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setAgentDrop((prev) => prev?.id === agent.id ? null : prev);
                  }}
                  onDrop={(event) => {
                    if (!draggedAgentId || draggedAgentId === agent.id) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    moveAgent(draggedAgentId, agent.id, event.clientY >= rect.top + rect.height / 2);
                    setDraggedAgentId(null);
                    setAgentDrop(null);
                  }}
                  onDragEnd={() => {
                    setDraggedAgentId(null);
                    setAgentDrop(null);
                  }}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="hub-switcher-item-main"
                    onClick={() => {
                      selectHubAgent(agent.id);
                      setMenuOpen(false);
                    }}
                  >
                    <span className={`hub-dot ${agent.status === "online" ? "is-online" : "is-offline"}`} />
                    <span className="hub-switcher-item-text">
                      <span className="hub-switcher-item-name">{agent.displayName}</span>
                      <span className="hub-switcher-item-sub">
                        {agent.id}
                        {agent.status === "online" && agent.rttMs !== null ? ` · ${agent.rttMs}ms` : ""}
                        {agent.status !== "online" ? " · 离线" : ""}
                      </span>
                    </span>
                  </button>
                  <a
                    href={`/?agent=${encodeURIComponent(agent.id)}`}
                    target="_blank"
                    rel="noreferrer"
                    draggable={false}
                    className="hub-switcher-newtab"
                    title="在新标签页打开"
                    onClick={() => setMenuOpen(false)}
                  >
                    ↗
                  </a>
                </div>
              );
            })
          )}
          <div className="hub-switcher-footer">
            <button
              type="button"
              className="hub-switcher-manage-btn"
              onClick={() => {
                setMenuOpen(false);
                setManageTab("nodes");
                setManageOpen(true);
              }}
            >
              + 管理 / 接入节点…
            </button>
          </div>
        </div>
      )}

      <HubManageModal open={manageOpen} initialTab={manageTab} onClose={() => setManageOpen(false)} />
    </div>
  );
}
