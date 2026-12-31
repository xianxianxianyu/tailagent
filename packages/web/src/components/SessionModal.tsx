import {
  CheckCircle2,
  Circle,
  Clock,
  FileText,
  PauseCircle,
  Send,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type {
  ArtifactRecord,
  PanelSessionEntry,
  PendingApproval,
  RunManifest,
  SessionDetailResponse,
  SessionJsonlMessage,
} from "../api/types.ts";
import {
  defaultModelForRole,
  formatCompactNumber,
  formatCost,
  shortWorkdir,
} from "../utils/format.ts";
import { ApprovalCard } from "./InlineCards.tsx";
import { MarkdownView } from "./MarkdownView.tsx";
import { MiddleTruncate } from "./MiddleTruncate.tsx";

interface SessionModalProps {
  sessionId: string;
  allSessions: PanelSessionEntry[];
  pendingApprovals: PendingApproval[];
  liveDelta: string;
  runVersion: number;
  onSelectSession: (sessionId: string) => void;
  onClose: () => void;
  onActionCompleted: () => void;
}

type DrillTab = "stream" | "artifacts";

function extractMessageRole(m: SessionJsonlMessage): string {
  const role = m.message?.role ?? m.role ?? "assistant";
  return String(role);
}

function extractMessageText(m: SessionJsonlMessage): string {
  const content = m.message?.content ?? m.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if (typeof rec.text === "string") {
          parts.push(rec.text);
        } else if (rec.type === "toolCall" || rec.type === "tool_use") {
          const name = typeof rec.name === "string" ? rec.name : "tool";
          parts.push(`\`tool:${name}\``);
        } else if (typeof rec.thinking === "string") {
          parts.push(`> ${rec.thinking}`);
        }
      }
    }
    return parts.join("\n\n").trim();
  }
  if (content && typeof content === "object") {
    return "```json\n" + JSON.stringify(content, null, 2) + "\n```";
  }
  return "";
}

function extractMessageModel(messages: SessionJsonlMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]?.message;
    if (msg?.provider && msg?.model) return `${msg.provider}/${msg.model}`;
    if (msg?.model) return msg.model;
  }
  return null;
}

function formatArtifactPreview(artifact: ArtifactRecord, raw: string): { isMarkdown: boolean; text: string } {
  const lowerPath = artifact.filePath.toLowerCase();
  if (lowerPath.endsWith(".md")) {
    return { isMarkdown: true, text: raw };
  }
  if (lowerPath.endsWith(".json")) {
    try {
      return {
        isMarkdown: false,
        text: JSON.stringify(JSON.parse(raw), null, 2),
      };
    } catch {
      return { isMarkdown: false, text: raw };
    }
  }
  return { isMarkdown: false, text: raw };
}

export function SessionModal({
  sessionId,
  allSessions,
  pendingApprovals,
  liveDelta,
  runVersion,
  onSelectSession,
  onClose,
  onActionCompleted,
}: SessionModalProps) {
  const [tab, setTab] = useState<DrillTab>("stream");
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [messages, setMessages] = useState<SessionJsonlMessage[]>([]);
  const [manifest, setManifest] = useState<RunManifest | null>(null);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [artifactContent, setArtifactContent] = useState<{
    artifact: ArtifactRecord;
    content: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [artifactLoading, setArtifactLoading] = useState(false);

  // Direct control states
  const [steerInput, setSteerInput] = useState("");
  const [steerBusy, setSteerBusy] = useState(false);
  const [steerNotice, setSteerNotice] = useState<string | null>(null);

  const [btwInput, setBtwInput] = useState("");
  const [btwBusy, setBtwBusy] = useState(false);
  const [btwResult, setBtwResult] = useState<{ question: string; answer: string } | null>(null);

  const [ctrlError, setCtrlError] = useState<string | null>(null);
  const [ctrlBusy, setCtrlBusy] = useState(false);
  const streamScrollRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const detailReqIdRef = useRef(0);
  const msgReqIdRef = useRef(0);
  const initialRunVersionRef = useRef(runVersion);
  const prevPhysicalStateRef = useRef<string | null>(null);
  const prevLiveDeltaRef = useRef(liveDelta);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const panelEntry = useMemo(
    () => allSessions.find((s) => s.sessionId === sessionId) ?? null,
    [allSessions, sessionId],
  );

  const sessionApprovals = useMemo(
    () => pendingApprovals.filter((a) => a.sessionId === sessionId),
    [pendingApprovals, sessionId],
  );

  const loadSessionData = useCallback(
    async (silent = false) => {
      const reqId = ++detailReqIdRef.current;
      if (!silent) {
        setLoading(true);
      }
      try {
        const [det, msgRes] = await Promise.all([
          api.getSessionDetail(sessionId),
          api.getSessionMessages(sessionId, 100),
        ]);
        if (!mountedRef.current || reqId !== detailReqIdRef.current) return;
        setDetail(det);
        setMessages(msgRes.messages);

        if (det.session.runId) {
          const manRes = await api.getRunManifest(det.session.runId).catch(() => null);
          if (!mountedRef.current || reqId !== detailReqIdRef.current) return;
          setManifest(manRes?.manifest ?? null);
        } else {
          setManifest(null);
        }
      } catch (err) {
        if (!mountedRef.current || reqId !== detailReqIdRef.current) return;
        if (!silent) {
          setCtrlError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!silent && mountedRef.current && reqId === detailReqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [sessionId],
  );

  const refreshMessagesSilently = useCallback(async () => {
    const reqId = ++msgReqIdRef.current;
    const expectedDetailReq = detailReqIdRef.current;
    try {
      const msgRes = await api.getSessionMessages(sessionId, 100);
      if (
        !mountedRef.current ||
        reqId !== msgReqIdRef.current ||
        expectedDetailReq !== detailReqIdRef.current
      ) {
        return;
      }
      setMessages(msgRes.messages);
    } catch {
      // Silent refresh failure ignored; next event or action will retry.
    }
  }, [sessionId]);

  // Reset modal-local state ONLY when switching to a different sessionId
  useEffect(() => {
    setManifest(null);
    setSelectedArtifactId(null);
    setArtifactContent(null);
    setBtwResult(null);
    setSteerNotice(null);
    setCtrlError(null);
    prevPhysicalStateRef.current = null;
    prevLiveDeltaRef.current = "";
    void loadSessionData(false);
  }, [loadSessionData]);

  // On runVersion updates, silently refresh detail/manifest without wiping local UI state
  useEffect(() => {
    if (runVersion === initialRunVersionRef.current) return;
    initialRunVersionRef.current = runVersion;
    void loadSessionData(true);
  }, [runVersion, loadSessionData]);

  const effectiveArtifactId =
    selectedArtifactId ?? manifest?.artifacts[0]?.id ?? null;

  // Fetch selected (or first) artifact with cancellation guard against stale responses
  useEffect(() => {
    if (tab !== "artifacts" || !effectiveArtifactId) return;

    let cancelled = false;
    setArtifactLoading(true);
    api
      .getArtifact(effectiveArtifactId)
      .then((res) => {
        if (cancelled) return;
        setArtifactContent(res);
        setArtifactLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setCtrlError(err instanceof Error ? err.message : String(err));
        setArtifactLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, effectiveArtifactId]);

  useEffect(() => {
    if (btwResult || liveDelta || steerNotice) {
      requestAnimationFrame(() => {
        const el = streamScrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
  }, [btwResult, liveDelta, steerNotice]);

  // Close on Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const session = detail?.session ?? null;
  const workspaceSlug = detail?.workspaceSlug ?? panelEntry?.workspaceSlug ?? "workspace";
  const todos = panelEntry?.todos ?? session?.todos ?? [];
  const semanticState = panelEntry?.semanticState ?? session?.semanticState ?? "active";
  const physicalState = panelEntry?.physicalState ?? session?.physicalState ?? "idle";
  const tokenIn = panelEntry?.tokenIn ?? session?.tokenIn ?? 0;
  const tokenOut = panelEntry?.tokenOut ?? session?.tokenOut ?? 0;
  const costUsd = panelEntry?.costUsd ?? session?.costUsd ?? 0;
  const modelName =
    extractMessageModel(messages) ??
    (session ? defaultModelForRole(session.role) : "google-ai-ultra/gemini-4-neon");

  // When a running turn finishes or liveDelta clears, silently reload persisted messages
  useEffect(() => {
    const prevPhys = prevPhysicalStateRef.current;
    const prevDelta = prevLiveDeltaRef.current;
    const leftRunning = prevPhys === "running" && physicalState !== "running";
    const deltaCleared = prevDelta.length > 0 && liveDelta.length === 0;
    prevPhysicalStateRef.current = physicalState;
    prevLiveDeltaRef.current = liveDelta;
    if (leftRunning || deltaCleared) {
      void refreshMessagesSilently();
    }
  }, [physicalState, liveDelta, refreshMessagesSilently]);

  const siblingSessions = useMemo(() => {
    const runId = session?.runId ?? panelEntry?.runId;
    if (!runId) return [];
    return allSessions.filter((s) => s.runId === runId);
  }, [allSessions, session?.runId, panelEntry?.runId]);

  const handleSteer = async () => {
    const msg = steerInput.trim();
    if (!msg || steerBusy) return;
    setSteerBusy(true);
    setCtrlError(null);
    setSteerNotice(null);
    try {
      const res = await api.steerSession(sessionId, msg);
      setSteerInput("");
      setSteerNotice(
        res.delivered
          ? "Steer delivered to live session."
          : "Steer logged to audit & queued for next wake.",
      );
      void loadSessionData(true);
      onActionCompleted();
    } catch (err) {
      setCtrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setSteerBusy(false);
    }
  };

  const handleBtw = async () => {
    const q = btwInput.trim();
    if (!q || btwBusy) return;
    setBtwBusy(true);
    setCtrlError(null);
    try {
      const res = await api.btwSession(sessionId, q);
      setBtwResult({ question: q, answer: res.answer });
      setBtwInput("");
    } catch (err) {
      setCtrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setBtwBusy(false);
    }
  };

  const handleAbort = async () => {
    setCtrlBusy(true);
    setCtrlError(null);
    try {
      await api.abortSession(sessionId);
      setSteerNotice("Abort signal recorded.");
      void loadSessionData(true);
      onActionCompleted();
    } catch (err) {
      setCtrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setCtrlBusy(false);
    }
  };

  const handleHibernate = async () => {
    setCtrlBusy(true);
    setCtrlError(null);
    try {
      await api.hibernateSession(sessionId, true);
      setSteerNotice("Session hibernated.");
      void loadSessionData(true);
      onActionCompleted();
    } catch (err) {
      setCtrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setCtrlBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Session drill-down"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel modal-session" data-testid="session-modal">
        {/* Top bar: Pyramid breadcrumb + Close */}
        <header className="modal-header">
          <div className="breadcrumb-row">
            <span className="breadcrumb-seg">{workspaceSlug}</span>
            {session?.runId ? (
              <>
                <span className="breadcrumb-sep">→</span>
                <span className="breadcrumb-seg mono">{session.runId}</span>
              </>
            ) : null}
            <span className="breadcrumb-sep">→</span>
            <span className="breadcrumb-current">
              {session ? `${session.role} (${session.id})` : sessionId}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn-subtle"
            aria-label="Close modal"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </header>

        {/* Title + Metadata strip */}
        <div className="session-modal-meta">
          <div className="session-modal-title-line">
            {session ? (
              <span className={`role-tag role-${session.role} mono`}>{session.role}</span>
            ) : null}
            <h2 className="session-modal-title">
              {session?.title ?? panelEntry?.title ?? sessionId}
            </h2>
          </div>

          <div className="meta-grid mono tabular">
            <div className="meta-cell">
              <span className="meta-label">workdir</span>
              <span className="meta-val">
                <MiddleTruncate
                  text={
                    session
                      ? shortWorkdir(session.workdirPath, workspaceSlug)
                      : workspaceSlug
                  }
                  maxChars={28}
                />
              </span>
            </div>
            <div className="meta-cell">
              <span className="meta-label">model</span>
              <span className="meta-val">
                <MiddleTruncate text={modelName} maxChars={28} />
              </span>
            </div>
            <div className="meta-cell">
              <span className="meta-label">physical</span>
              <span className="meta-val">{physicalState}</span>
            </div>
            <div className="meta-cell">
              <span className="meta-label">semantic</span>
              <span className="meta-val">{semanticState}</span>
            </div>
            <div className="meta-cell">
              <span className="meta-label">tokens</span>
              <span className="meta-val">
                {formatCompactNumber(tokenIn)} in / {formatCompactNumber(tokenOut)} out ·{" "}
                {formatCost(costUsd)}
              </span>
            </div>
          </div>

          {/* Sibling run sessions switcher */}
          {siblingSessions.length > 1 ? (
            <div className="sibling-bar">
              <span className="sibling-label">Run sessions</span>
              <div className="sibling-list">
                {siblingSessions.map((sib) => (
                  <button
                    key={sib.sessionId}
                    type="button"
                    className={`sibling-chip mono ${sib.sessionId === sessionId ? "is-active" : ""}`}
                    onClick={() => onSelectSession(sib.sessionId)}
                  >
                    <span>{sib.role}</span>
                    <span className="sibling-id">{sib.sessionId.slice(-6)}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* Modal tabs */}
          <div className="modal-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "stream"}
              className={`modal-tab ${tab === "stream" ? "is-active" : ""}`}
              onClick={() => setTab("stream")}
            >
              Live Stream &amp; Messages
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "artifacts"}
              className={`modal-tab ${tab === "artifacts" ? "is-active" : ""}`}
              onClick={() => setTab("artifacts")}
            >
              Artifacts &amp; Manifest
              {manifest && manifest.artifacts.length > 0 ? (
                <span className="tab-count tabular">{manifest.artifacts.length}</span>
              ) : null}
            </button>
          </div>
        </div>

        {/* Body */}
        {tab === "stream" ? (
          <div className="session-modal-body">
            {/* Pending approvals banner */}
            {sessionApprovals.length > 0 ? (
              <div className="modal-approval-banner">
                {sessionApprovals.map((appr) => (
                  <ApprovalCard
                    key={appr.id}
                    approval={appr}
                    compact
                    onResolved={() => {
                      void loadSessionData();
                      onActionCompleted();
                    }}
                  />
                ))}
              </div>
            ) : null}

            {/* Todo checklist */}
            {todos.length > 0 ? (
              <div className="todo-strip">
                <div className="todo-strip-head">
                  <span>Todos</span>
                  <span className="mono tabular">
                    {todos.filter((t) => t.status === "completed").length}/{todos.length}
                  </span>
                </div>
                <ul className="todo-list">
                  {todos.map((t, idx) => (
                    <li key={t.id ?? idx} className={`todo-item status-${t.status}`}>
                      {t.status === "completed" ? (
                        <CheckCircle2 size={13} strokeWidth={2} className="todo-icon-done" />
                      ) : t.status === "in_progress" ? (
                        <Clock size={13} strokeWidth={2} className="todo-icon-active" />
                      ) : (
                        <Circle size={13} strokeWidth={1.75} className="todo-icon-pending" />
                      )}
                      <span>{t.content}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Messages + live delta */}
            <div ref={streamScrollRef} className="session-stream-scroll">
              {loading ? (
                <div className="single-skeleton">
                  <div className="skeleton-bar" />
                </div>
              ) : messages.length === 0 && !liveDelta ? (
                <div className="empty-state">
                  No transcript messages persisted yet.
                </div>
              ) : (
                <div className="session-messages">
                  {messages.map((m, idx) => {
                    const role = extractMessageRole(m);
                    const text = extractMessageText(m);
                    if (!text) return null;
                    return (
                      <div key={m.id ?? idx} className={`session-msg role-${role}`}>
                        <div className="session-msg-role mono">{role}</div>
                        <MarkdownView content={text} />
                      </div>
                    );
                  })}

                  {liveDelta ? (
                    <div className="session-msg session-msg-live">
                      <div className="session-msg-role mono">
                        <span className="state-dot state-dot-green" /> streaming delta
                      </div>
                      <MarkdownView content={liveDelta} />
                    </div>
                  ) : null}
                </div>
              )}

              {/* Ephemeral /btw response card (does not mutate chat history) */}
              {btwResult ? (
                <div className="btw-card" data-testid="btw-result">
                  <div className="btw-card-head">
                    <span className="mono">
                      <Sparkles size={12} strokeWidth={1.75} /> /btw ephemeral answer
                    </span>
                    <button
                      type="button"
                      className="icon-btn-subtle"
                      aria-label="Dismiss /btw"
                      onClick={() => setBtwResult(null)}
                    >
                      <X size={13} strokeWidth={1.75} />
                    </button>
                  </div>
                  <div className="btw-question">{btwResult.question}</div>
                  <div className="btw-answer">
                    <MarkdownView content={btwResult.answer} />
                  </div>
                </div>
              ) : null}
            </div>

            {/* Direct Control Bar */}
            <footer className="direct-control-bar">
              {ctrlError ? <div className="inline-error">{ctrlError}</div> : null}
              {steerNotice ? <div className="inline-notice">{steerNotice}</div> : null}

              <div className="control-inputs-grid">
                <div className="control-input-group">
                  <input
                    type="text"
                    className="field-input"
                    placeholder="Hot steer running session…"
                    value={steerInput}
                    disabled={steerBusy}
                    onChange={(e) => setSteerInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && steerInput.trim()) {
                        void handleSteer();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    disabled={!steerInput.trim() || steerBusy}
                    onClick={() => void handleSteer()}
                  >
                    <Send size={12} strokeWidth={2} />
                    <span>Steer</span>
                  </button>
                </div>

                <div className="control-input-group">
                  <input
                    type="text"
                    className="field-input"
                    placeholder="/btw side-question (zero history mutation)…"
                    value={btwInput}
                    disabled={btwBusy}
                    onChange={(e) => setBtwInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && btwInput.trim()) {
                        void handleBtw();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    disabled={!btwInput.trim() || btwBusy}
                    onClick={() => void handleBtw()}
                  >
                    <span>/btw</span>
                  </button>
                </div>
              </div>

              <div className="control-lifecycle-row">
                <span className="control-hint mono">
                  interventions: {detail?.interventions.length ?? 0}
                </span>
                <div className="control-lifecycle-actions">
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    disabled={ctrlBusy}
                    onClick={() => void handleHibernate()}
                  >
                    <PauseCircle size={13} strokeWidth={1.75} />
                    <span>Hibernate</span>
                  </button>
                  <button
                    type="button"
                    className="btn-danger-ghost btn-sm"
                    disabled={ctrlBusy}
                    onClick={() => void handleAbort()}
                  >
                    <Square size={12} strokeWidth={1.75} />
                    <span>Abort</span>
                  </button>
                </div>
              </div>
            </footer>
          </div>
        ) : (
          <div className="artifacts-pane">
            {!manifest ? (
              <div className="empty-state">
                This session is not attached to a Run manifest.
              </div>
            ) : (
              <>
                <div className="artifacts-sidebar">
                  <div className="artifacts-run-summary">
                    <div className="artifacts-run-title">{manifest.run.title}</div>
                    <div className="artifacts-run-meta mono">
                      <span>{manifest.run.status}</span>
                      {manifest.worktree ? (
                        <span>· {manifest.worktree.branch}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="artifacts-list">
                    {manifest.artifacts.length === 0 ? (
                      <div className="panel-empty">No artifacts recorded yet.</div>
                    ) : (
                      manifest.artifacts.map((art) => {
                        const fileName = art.filePath.split("/").at(-1) ?? art.kind;
                        const active = effectiveArtifactId === art.id;
                        return (
                          <button
                            key={art.id}
                            type="button"
                            className={`artifact-row ${active ? "is-active" : ""}`}
                            onClick={() => setSelectedArtifactId(art.id)}
                          >
                            <FileText size={13} strokeWidth={1.75} />
                            <div className="artifact-row-info">
                              <span className="artifact-name mono">
                                <MiddleTruncate text={fileName} maxChars={24} />
                              </span>
                              <span className="artifact-kind">{art.kind}</span>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                <div className="artifacts-viewer">
                  {artifactLoading ? (
                    <div className="single-skeleton">
                      <div className="skeleton-bar" />
                    </div>
                  ) : artifactContent ? (
                    <>
                      <div className="artifact-viewer-head mono">
                        <span>{artifactContent.artifact.uri}</span>
                        <span>sha256:{artifactContent.artifact.digestSha256.slice(0, 12)}</span>
                      </div>
                      <div className="artifact-viewer-summary">
                        {artifactContent.artifact.summary}
                      </div>
                      <div className="artifact-viewer-body">
                        {(() => {
                          const preview = formatArtifactPreview(
                            artifactContent.artifact,
                            artifactContent.content,
                          );
                          return preview.isMarkdown ? (
                            <MarkdownView content={preview.text} />
                          ) : (
                            <pre className="artifact-pre mono">{preview.text}</pre>
                          );
                        })()}
                      </div>
                    </>
                  ) : (
                    <div className="empty-state">Select an artifact to inspect.</div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
