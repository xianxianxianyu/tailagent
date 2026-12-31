import { BookOpen, FolderPlus, Play, Scale, Search, Trash2, X, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client.ts";
import type {
  ArchiveEntryWithWorkspace,
  LoadedPlaybook,
  PlaybookDefinition,
  Room,
  SettingsTab,
  TriggerKind,
  TriggerSpec,
  WorkspaceListItem,
} from "../api/types.ts";
import { formatRelativeTime } from "../utils/format.ts";
import { MarkdownView } from "./MarkdownView.tsx";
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

  // Playbooks tab
  const [playbooks, setPlaybooks] = useState<PlaybookDefinition[]>([]);
  const [playbooksLoading, setPlaybooksLoading] = useState(false);
  const [selectedPlaybookKey, setSelectedPlaybookKey] = useState<string | null>(null);
  const [loadedPlaybook, setLoadedPlaybook] = useState<LoadedPlaybook | null>(null);
  const [playbookDetailLoading, setPlaybookDetailLoading] = useState(false);

  // Archive search
  const [archiveQuery, setArchiveQuery] = useState("");
  const [archiveResults, setArchiveResults] = useState<ArchiveEntryWithWorkspace[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Load Playbooks list on modal mount so tab count is accurate without triggering duplicate detail fetches.
  useEffect(() => {
    let cancelled = false;
    setPlaybooksLoading(true);
    api
      .getPlaybooks()
      .then((res) => {
        if (cancelled) return;
        setPlaybooks(res.playbooks);
        setSelectedPlaybookKey((prev) => {
          if (
            prev &&
            res.playbooks.some(
              (p) =>
                (p.scope === "home" ? `home/${p.id}` : `workspace:${p.workspaceSlug}/${p.id}`) ===
                prev,
            )
          ) {
            return prev;
          }
          const first = res.playbooks[0];
          if (!first) return null;
          return first.scope === "home"
            ? `home/${first.id}`
            : `workspace:${first.workspaceSlug}/${first.id}`;
        });
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setPlaybooksLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Load selected Playbook detail using explicitly scoped ref (home/<id> or workspace:<slug>/<id>).
  useEffect(() => {
    if (tab !== "playbooks" || !selectedPlaybookKey) {
      setLoadedPlaybook(null);
      return;
    }
    const wsMatch = /^workspace:([^/]+)\//.exec(selectedPlaybookKey);
    const workspaceSlug = wsMatch?.[1] ?? "home";
    let cancelled = false;
    setPlaybookDetailLoading(true);
    api
      .getPlaybook(selectedPlaybookKey, workspaceSlug)
      .then((res) => {
        if (!cancelled) {
          setLoadedPlaybook(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoadedPlaybook(null);
        }
      })
      .finally(() => {
        if (!cancelled) setPlaybookDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, selectedPlaybookKey]);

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
                aria-selected={tab === "playbooks"}
                className={`modal-tab ${tab === "playbooks" ? "is-active" : ""}`}
                data-testid="settings-tab-playbooks"
                onClick={() => {
                  setTab("playbooks");
                  setError(null);
                  setNotice(null);
                }}
              >
                Playbooks
                <span className="tab-count tabular">{playbooks.length}</span>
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

          {tab === "playbooks" ? (
            <div className="settings-pane playbooks-pane" data-testid="playbooks-pane">
              {playbooksLoading && playbooks.length === 0 ? (
                <div className="single-skeleton">
                  <div className="skeleton-bar" />
                </div>
              ) : playbooks.length === 0 ? (
                <div className="empty-state">No playbooks found.</div>
              ) : (
                <div className="playbooks-split">
                  <div className="playbooks-list" role="listbox" aria-label="Playbooks">
                    {playbooks.map((pb) => {
                      const key =
                        pb.scope === "home"
                          ? `home/${pb.id}`
                          : `workspace:${pb.workspaceSlug}/${pb.id}`;
                      const isSelected = selectedPlaybookKey === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`playbook-row ${isSelected ? "is-active" : ""}`}
                          data-testid={`playbook-item-${pb.workspaceSlug}-${pb.id}`}
                          data-playbook-id={pb.id}
                          onClick={() => setSelectedPlaybookKey(key)}
                        >
                          <div className="playbook-row-title">{pb.title}</div>
                          <div className="playbook-row-subhead">
                            <span
                              className={`room-kind-tag mono ${pb.scope === "home" ? "scope-tier1" : ""}`}
                            >
                              {pb.scope === "home" ? "Tier 1 · home" : `Tier 2 · ${pb.workspaceSlug}`}
                            </span>
                            {pb.triggers.length > 0 ? (
                              <span className="playbook-row-meta mono">
                                {pb.triggers.slice(0, 2).join(", ")}
                              </span>
                            ) : null}
                          </div>
                          <div className="playbook-row-pills">
                            {pb.autonomyPolicy.autoApprove.slice(0, 3).map((a) => (
                              <span key={a} className="policy-chip mono">
                                {a}
                              </span>
                            ))}
                            {pb.autonomyPolicy.mustPause.length > 0 ? (
                              <span className="pill-amber mono">
                                {pb.autonomyPolicy.mustPause.length} pause
                              </span>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  <div className="playbook-detail" data-testid="playbook-detail">
                    {playbookDetailLoading && !loadedPlaybook ? (
                      <div className="single-skeleton">
                        <div className="skeleton-bar" />
                      </div>
                    ) : !loadedPlaybook ? (
                      <div className="empty-state">Select a playbook to inspect.</div>
                    ) : (
                      <>
                        <div className="playbook-detail-head">
                          <div className="playbook-detail-title-row">
                            <BookOpen size={15} strokeWidth={1.75} className="playbook-icon" />
                            <h3 className="playbook-detail-title">
                              {loadedPlaybook.playbook.title}
                            </h3>
                            <span className="room-kind-tag mono">
                              {loadedPlaybook.playbook.scope === "home"
                                ? "Tier 1 · home"
                                : `Tier 2 · ${loadedPlaybook.playbook.workspaceSlug}`}
                            </span>
                          </div>
                          {loadedPlaybook.playbook.description ? (
                            <p className="playbook-detail-desc">
                              {loadedPlaybook.playbook.description}
                            </p>
                          ) : null}
                        </div>

                        <div className="playbook-meta-grid">
                          <div className="playbook-meta-block">
                            <div className="decision-section-label">Triggers</div>
                            <div className="policy-pill-row">
                              {loadedPlaybook.playbook.triggers.length > 0 ? (
                                loadedPlaybook.playbook.triggers.map((t) => (
                                  <span key={t} className="policy-chip mono">
                                    {t}
                                  </span>
                                ))
                              ) : (
                                <span className="playbook-empty-inline">Manual only</span>
                              )}
                            </div>
                          </div>
                          <div className="playbook-meta-block">
                            <div className="decision-section-label">Composed Uses</div>
                            <div className="policy-pill-row">
                              {loadedPlaybook.resolvedUses.length > 0 ? (
                                loadedPlaybook.resolvedUses.map((u) => (
                                  <span key={u} className="policy-chip mono">
                                    {u}
                                  </span>
                                ))
                              ) : (
                                <span className="playbook-empty-inline">Standalone</span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="playbook-section">
                          <div className="playbook-section-head">
                            <span className="decision-section-label">Autonomy Policy</span>
                            <span className="mono playbook-rounds-tag">
                              max_fix_rounds: {loadedPlaybook.effectiveAutonomyPolicy.maxFixRounds}
                            </span>
                          </div>
                          <div className="policy-groups">
                            <div className="policy-group">
                              <span className="policy-group-label">auto_approve</span>
                              <div className="policy-pill-row">
                                {loadedPlaybook.effectiveAutonomyPolicy.autoApprove.length > 0 ? (
                                  loadedPlaybook.effectiveAutonomyPolicy.autoApprove.map((a) => (
                                    <span key={a} className="policy-chip mono">
                                      {a}
                                    </span>
                                  ))
                                ) : (
                                  <span className="playbook-empty-inline">none</span>
                                )}
                              </div>
                            </div>
                            <div className="policy-group">
                              <span className="policy-group-label">must_pause</span>
                              <div className="policy-pill-row">
                                {loadedPlaybook.effectiveAutonomyPolicy.mustPause.length > 0 ? (
                                  loadedPlaybook.effectiveAutonomyPolicy.mustPause.map((m) => (
                                    <span key={m} className="pill-amber mono">
                                      {m}
                                    </span>
                                  ))
                                ) : (
                                  <span className="playbook-empty-inline">none</span>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="playbook-section" data-testid="playbook-caselaw">
                          <div className="playbook-section-head">
                            <span className="decision-section-label">
                              Bound Case Law ({loadedPlaybook.matchedCaseLaw.length})
                            </span>
                          </div>
                          {loadedPlaybook.matchedCaseLaw.length === 0 ? (
                            <div className="playbook-empty-inline">
                              No case law precedents bound yet.
                            </div>
                          ) : (
                            <div className="caselaw-list">
                              {loadedPlaybook.matchedCaseLaw.map((cl) => (
                                <div key={cl.id} className="caselaw-item">
                                  <div className="caselaw-item-head">
                                    <span className="caselaw-title">
                                      <Scale size={12} strokeWidth={1.75} />
                                      <span>{cl.patternTitle}</span>
                                    </span>
                                    <span className="room-kind-tag mono tabular">
                                      {cl.hits} {cl.hits === 1 ? "hit" : "hits"}
                                    </span>
                                  </div>
                                  <div className="caselaw-symptom">Symptom: {cl.symptom}</div>
                                  <div className="caselaw-rule">{cl.ruleMd}</div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="playbook-section">
                          <div className="decision-section-label">SOP Body</div>
                          <div className="playbook-sop-box">
                            <MarkdownView content={loadedPlaybook.playbook.bodyMd} />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}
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
