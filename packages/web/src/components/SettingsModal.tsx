import { FolderPlus, Play, Search, Trash2, X, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client.ts";
import type {
  ArchiveEntryWithWorkspace,
  Room,
  SettingsTab,
  TriggerKind,
  TriggerSpec,
  WorkspaceListItem,
} from "../api/types.ts";
import { formatRelativeTime } from "../utils/format.ts";
import { MiddleTruncate } from "./MiddleTruncate.tsx";

interface SettingsModalProps {
  initialTab: SettingsTab;
  workspaces: WorkspaceListItem[];
  rooms: Room[];
  automations: TriggerSpec[];
  onClose: () => void;
  onSync: () => Promise<void>;
  onAutomationCreated: (spec: TriggerSpec) => void;
  onJumpToRoom: (roomId: string) => void;
}

const TRIGGER_KINDS: TriggerKind[] = [
  "manual",
  "cron",
  "interval",
  "fswatch",
  "git",
  "webhook",
  "room.archived",
];

export function SettingsModal({
  initialTab,
  workspaces,
  rooms,
  automations,
  onClose,
  onSync,
  onAutomationCreated,
  onJumpToRoom,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Workspaces form
  const [repoPath, setRepoPath] = useState("");
  const [wsSlug, setWsSlug] = useState("");
  const [wsBusy, setWsBusy] = useState(false);

  // Automations form
  const [autoName, setAutoName] = useState("");
  const [autoKind, setAutoKind] = useState<TriggerKind>("manual");
  const [autoWorkspaceSlug, setAutoWorkspaceSlug] = useState("home");
  const [autoBoundRole, setAutoBoundRole] = useState<"director" | "chat">("director");
  const [autoTargetMode, setAutoTargetMode] = useState<"fresh" | "existing">("fresh");
  const [autoTargetRoomId, setAutoTargetRoomId] = useState("");
  const [autoBusy, setAutoBusy] = useState(false);
  const activeRooms = rooms.filter((r) => r.archivedAt === null);
  const effectiveTargetRoomId = activeRooms.some((r) => r.id === autoTargetRoomId)
    ? autoTargetRoomId
    : (activeRooms[0]?.id ?? "");
  const [firingId, setFiringId] = useState<string | null>(null);

  // Archive search
  const [archiveQuery, setArchiveQuery] = useState("");
  const [archiveResults, setArchiveResults] = useState<ArchiveEntryWithWorkspace[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (tab !== "archive") return;
    let cancelled = false;
    setArchiveLoading(true);
    const timer = window.setTimeout(() => {
      api
        .searchArchive(archiveQuery.trim(), 30)
        .then((res) => {
          if (!cancelled) {
            setArchiveResults(res.results);
            setError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setArchiveLoading(false);
        });
    }, archiveQuery ? 160 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tab, archiveQuery]);

  const handleMountWorkspace = async () => {
    if (!repoPath.trim() || wsBusy) return;
    setWsBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.mountWorkspace({
        repoPath: repoPath.trim(),
        ...(wsSlug.trim() ? { slug: wsSlug.trim() } : {}),
      });
      setRepoPath("");
      setWsSlug("");
      setNotice(`Mounted workspace "${res.workspace.slug}".`);
      await onSync();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWsBusy(false);
    }
  };

  const handleUnmountWorkspace = async (slug: string) => {
    setWsBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.unmountWorkspace(slug);
      setNotice(`Unmounted "${slug}".`);
      await onSync();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWsBusy(false);
    }
  };

  const handleCreateAutomation = async () => {
    if (!autoName.trim() || autoBusy) return;
    if (autoTargetMode === "existing" && !effectiveTargetRoomId) return;
    setAutoBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createAutomation({
        name: autoName.trim(),
        kind: autoKind,
        workspaceSlug: autoWorkspaceSlug,
        boundRole: autoBoundRole,
        targetRoomMode: autoTargetMode,
        ...(autoTargetMode === "existing" && effectiveTargetRoomId
          ? { targetRoomId: effectiveTargetRoomId }
          : {}),
      });
      onAutomationCreated(res.automation);
      setAutoName("");
      setNotice(`Automation "${res.automation.name}" created.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoBusy(false);
    }
  };

  const handleFireTrigger = async (spec: TriggerSpec) => {
    setFiringId(spec.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.fireAutomation(spec.id, {
        source: "ui_manual_fire",
        firedAt: new Date().toISOString(),
      });
      await onSync();
      if (res.roomId) {
        setNotice(`Trigger "${spec.name}" fired into room ${res.roomId}.`);
        onJumpToRoom(res.roomId);
      } else {
        setNotice(`Trigger "${spec.name}" status: ${res.status}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFiringId(null);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel modal-settings" data-testid="settings-modal">
        <header className="modal-header">
          <div className="settings-head-left">
            <h2 className="modal-title">Settings</h2>
            <div className="modal-tabs modal-tabs-inline" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "workspaces"}
                className={`modal-tab ${tab === "workspaces" ? "is-active" : ""}`}
                onClick={() => {
                  setTab("workspaces");
                  setError(null);
                  setNotice(null);
                }}
              >
                Workspaces
                <span className="tab-count tabular">{workspaces.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "automations"}
                className={`modal-tab ${tab === "automations" ? "is-active" : ""}`}
                onClick={() => {
                  setTab("automations");
                  setError(null);
                  setNotice(null);
                }}
              >
                Automations
                <span className="tab-count tabular">{automations.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "archive"}
                className={`modal-tab ${tab === "archive" ? "is-active" : ""}`}
                onClick={() => {
                  setTab("archive");
                  setError(null);
                  setNotice(null);
                }}
              >
                Archive Search
              </button>
            </div>
          </div>

          <button
            type="button"
            className="icon-btn-subtle"
            aria-label="Close settings"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </header>

        <div className="settings-body">
          {error ? <div className="inline-error">{error}</div> : null}
          {notice ? <div className="inline-notice">{notice}</div> : null}

          {tab === "workspaces" ? (
            <div className="settings-pane">
              <div className="settings-form-card">
                <div className="settings-form-row">
                  <input
                    type="text"
                    className="field-input field-grow"
                    placeholder="/abs/path/to/local/git/repo"
                    value={repoPath}
                    disabled={wsBusy}
                    onChange={(e) => setRepoPath(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && repoPath.trim()) {
                        void handleMountWorkspace();
                      }
                    }}
                  />
                  <input
                    type="text"
                    className="field-input field-slug"
                    placeholder="slug (optional)"
                    value={wsSlug}
                    disabled={wsBusy}
                    onChange={(e) => setWsSlug(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    disabled={!repoPath.trim() || wsBusy}
                    onClick={() => void handleMountWorkspace()}
                  >
                    <FolderPlus size={13} strokeWidth={1.75} />
                    <span>Mount</span>
                  </button>
                </div>
              </div>

              <div className="settings-list">
                {workspaces.map((ws) => (
                  <div key={ws.id} className="settings-row">
                    <div className="settings-row-main">
                      <div className="settings-row-title-line">
                        <span className="settings-row-title">{ws.name}</span>
                        <span className="room-kind-tag mono">{ws.slug}</span>
                        <span className="room-kind-tag">{ws.kind}</span>
                      </div>
                      <div className="settings-row-sub mono">
                        <MiddleTruncate
                          text={ws.repoPath ?? ws.layout.rootPath}
                          maxChars={54}
                        />
                        <span>
                          {" "}
                          · {ws.roomsCount} rooms · {ws.sessionsCount} sessions
                        </span>
                      </div>
                    </div>
                    {ws.kind !== "home" ? (
                      <button
                        type="button"
                        className="btn-danger-ghost btn-sm"
                        disabled={wsBusy}
                        onClick={() => void handleUnmountWorkspace(ws.slug)}
                      >
                        <Trash2 size={13} strokeWidth={1.75} />
                        <span>Unmount</span>
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {tab === "automations" ? (
            <div className="settings-pane">
              <div className="settings-form-card">
                <div className="settings-form-row">
                  <input
                    type="text"
                    className="field-input field-grow"
                    placeholder="Automation name (e.g. Nightly CI Triage)"
                    value={autoName}
                    disabled={autoBusy}
                    onChange={(e) => setAutoName(e.target.value)}
                  />
                  <select
                    className="field-select"
                    aria-label="Trigger kind"
                    value={autoKind}
                    onChange={(e) => setAutoKind(e.target.value as TriggerKind)}
                  >
                    {TRIGGER_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="settings-form-row">
                  <select
                    className="field-select"
                    aria-label="Workspace"
                    value={autoWorkspaceSlug}
                    onChange={(e) => setAutoWorkspaceSlug(e.target.value)}
                  >
                    {workspaces.map((ws) => (
                      <option key={ws.id} value={ws.slug}>
                        {ws.slug}
                      </option>
                    ))}
                  </select>
                  <select
                    className="field-select"
                    aria-label="Bound role"
                    value={autoBoundRole}
                    onChange={(e) =>
                      setAutoBoundRole(e.target.value as "director" | "chat")
                    }
                  >
                    <option value="director">director</option>
                    <option value="chat">chat</option>
                  </select>
                  <select
                    className="field-select"
                    aria-label="Target room mode"
                    value={autoTargetMode}
                    onChange={(e) =>
                      setAutoTargetMode(e.target.value as "fresh" | "existing")
                    }
                  >
                    <option value="fresh">fresh room</option>
                    <option value="existing">existing room</option>
                  </select>
                  {autoTargetMode === "existing" ? (
                    <select
                      className="field-select field-grow"
                      aria-label="Target room"
                      value={effectiveTargetRoomId}
                      onChange={(e) => setAutoTargetRoomId(e.target.value)}
                    >
                      {activeRooms.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    disabled={
                      !autoName.trim() ||
                      autoBusy ||
                      (autoTargetMode === "existing" && !effectiveTargetRoomId)
                    }
                    onClick={() => void handleCreateAutomation()}
                  >
                    <Zap size={13} strokeWidth={1.75} />
                    <span>Add Automation</span>
                  </button>
                </div>
              </div>

              <div className="settings-list">
                {automations.length === 0 ? (
                  <div className="empty-state">No automations registered.</div>
                ) : (
                  automations.map((auto) => {
                    const ownerWs = workspaces.find((w) => w.id === auto.workdirId);
                    return (
                      <div key={auto.id} className="settings-row">
                        <div className="settings-row-main">
                          <div className="settings-row-title-line">
                            <span
                              className={`state-dot ${auto.enabled ? "state-dot-green" : "state-dot-muted"}`}
                            />
                            <span className="settings-row-title">{auto.name}</span>
                            <span className="room-kind-tag mono">{auto.kind}</span>
                          </div>
                          <div className="settings-row-sub mono">
                            <span>{ownerWs?.slug ?? auto.workdirId}</span>
                            <span> · role:{auto.boundRole}</span>
                            <span> · {auto.targetRoomMode} room</span>
                            <span> · max_hops:{auto.maxHops}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn-secondary btn-sm"
                          data-testid={`fire-trigger-${auto.id}`}
                          disabled={firingId === auto.id}
                          onClick={() => void handleFireTrigger(auto)}
                        >
                          <Play size={12} strokeWidth={2} />
                          <span>{firingId === auto.id ? "Firing…" : "Fire Trigger"}</span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}

          {tab === "archive" ? (
            <div className="settings-pane">
              <div className="search-input-wrap">
                <Search size={14} strokeWidth={1.75} className="search-icon" />
                <input
                  type="text"
                  className="field-input search-field"
                  placeholder="Search archived runs, decisions, and outcomes (FTS5)…"
                  value={archiveQuery}
                  onChange={(e) => setArchiveQuery(e.target.value)}
                  autoFocus
                />
              </div>

              <div className="settings-list">
                {archiveLoading ? (
                  <div className="single-skeleton">
                    <div className="skeleton-bar" />
                  </div>
                ) : archiveResults.length === 0 ? (
                  <div className="empty-state">
                    {archiveQuery.trim()
                      ? `No archived runs matching "${archiveQuery.trim()}".`
                      : "No archived runs yet."}
                  </div>
                ) : (
                  archiveResults.map((entry) => (
                    <div key={entry.id} className="archive-card">
                      <div className="archive-card-head">
                        <span className="settings-row-title">{entry.title}</span>
                        <div className="archive-card-meta mono">
                          <span className="room-kind-tag">{entry.workspaceSlug}</span>
                          <span className="room-kind-tag">{entry.outcome}</span>
                          <span>{formatRelativeTime(entry.archivedAt)}</span>
                        </div>
                      </div>
                      <p className="archive-summary">{entry.summary}</p>
                      {entry.decisions.length > 0 ? (
                        <ul className="archive-decisions">
                          {entry.decisions.map((d, i) => (
                            <li key={i}>{d}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
