import { AlertTriangle, Check, CheckCircle2, FileCode2, Film, Scale, ShieldAlert, X } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client.ts";
import type {
  PendingApproval,
  PendingDecisionRecord,
  PlanWithWorkspace,
  RoomEnvelope,
} from "../api/types.ts";
import { shortPlanHash } from "../utils/format.ts";
import { MiddleTruncate } from "./MiddleTruncate.tsx";

export interface MediaBriefData {
  title: string;
  videoUrl: string | null;
  durationSec: number | null;
  slideCount: number | null;
  verified: boolean;
  fallback: boolean;
  fallbackReason: string | null;
  slidePreviewUrls: string[];
}

export function resolveArtifactHttpUrl(rawUri: string, fallbackWorkspaceSlug?: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/api/runs/") || trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  const match = /^tailagent:\/\/run\/([^/]+)\/artifacts\/(.+)$/.exec(trimmed);
  if (match?.[1] && match[2]) {
    const wsSlug = fallbackWorkspaceSlug?.trim() || "_auto";
    const encodedRel = match[2]
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `/api/runs/${encodeURIComponent(wsSlug)}/${encodeURIComponent(match[1])}/artifacts/${encodedRel}`;
  }
  return trimmed;
}

export function extractMediaBrief(
  msg: RoomEnvelope,
  fallbackWorkspaceSlug?: string,
): MediaBriefData | null {
  const payload = msg.structuredPayload;
  const nested =
    payload &&
    typeof payload.mediaBrief === "object" &&
    payload.mediaBrief !== null &&
    !Array.isArray(payload.mediaBrief)
      ? (payload.mediaBrief as Record<string, unknown>)
      : null;
  const src = nested ?? payload ?? null;

  const wsFromPayload =
    src && typeof src.workspaceSlug === "string" && src.workspaceSlug.trim()
      ? src.workspaceSlug.trim()
      : fallbackWorkspaceSlug;

  const rawVideoCandidate =
    (src && typeof src.videoUrl === "string" && src.videoUrl.trim() ? src.videoUrl.trim() : null) ??
    (src && typeof src.primaryVideoUri === "string" && src.primaryVideoUri.trim()
      ? src.primaryVideoUri.trim()
      : null) ??
    (src && typeof src.videoUri === "string" && src.videoUri.trim() ? src.videoUri.trim() : null);

  let fallback = Boolean(src?.fallback === true);
  const fallbackReason =
    src && typeof src.fallbackReason === "string" && src.fallbackReason.trim()
      ? src.fallbackReason.trim()
      : null;

  const rawPreviews = Array.isArray(src?.slidePreviewUrls)
    ? src.slidePreviewUrls
    : Array.isArray(src?.slidePreviewUris)
      ? src.slidePreviewUris
      : [];
  const slidePreviewUrls = rawPreviews
    .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    .map((u) => resolveArtifactHttpUrl(u, wsFromPayload));

  let bodyVideoUri: string | null = null;
  if (!rawVideoCandidate) {
    const tailMatch = /tailagent:\/\/run\/[^\s)"'`<>]+\/artifacts\/[^\s)"'`<>]+\.mp4/i.exec(msg.body);
    if (tailMatch?.[0]) {
      bodyVideoUri = tailMatch[0];
    } else {
      const apiMatch = /\/api\/runs\/[^\s)"'`<>]+\/artifacts\/[^\s)"'`<>]+\.mp4/i.exec(msg.body);
      if (apiMatch?.[0]) {
        bodyVideoUri = apiMatch[0];
      }
    }
  }

  const chosenVideo = rawVideoCandidate ?? bodyVideoUri;
  if (!chosenVideo && !fallback && slidePreviewUrls.length === 0) {
    return null;
  }

  if (!chosenVideo && (fallbackReason || slidePreviewUrls.length > 0)) {
    fallback = true;
  }

  const title =
    (src && typeof src.title === "string" && src.title.trim() ? src.title.trim() : null) ??
    "Morning Ketchup Brief";
  const durationSec =
    src && typeof src.durationSec === "number" && Number.isFinite(src.durationSec)
      ? src.durationSec
      : null;
  const slideCount =
    src && typeof src.slideCount === "number" && Number.isFinite(src.slideCount)
      ? src.slideCount
      : slidePreviewUrls.length > 0
        ? slidePreviewUrls.length
        : null;
  const verified = Boolean(src?.verified === true || src?.verifiedHold === true);

  return {
    title,
    videoUrl: chosenVideo ? resolveArtifactHttpUrl(chosenVideo, wsFromPayload) : null,
    durationSec,
    slideCount,
    verified,
    fallback,
    fallbackReason,
    slidePreviewUrls,
  };
}

export function MediaBriefCard({ brief }: { brief: MediaBriefData }) {
  const durationLabel =
    brief.durationSec !== null ? `${brief.durationSec.toFixed(1)}s` : null;
  const slideLabel =
    brief.slideCount !== null
      ? `${brief.slideCount} ${brief.slideCount === 1 ? "slide" : "slides"}`
      : null;

  return (
    <section className="media-brief-card" data-testid="media-brief-card">
      <div className="media-brief-header">
        <div className="media-brief-title-row">
          <Film size={14} strokeWidth={1.75} className="media-brief-icon" />
          <span className="media-brief-title">{brief.title}</span>
        </div>
        <div className="media-brief-meta">
          {durationLabel ? <span className="mono tabular">{durationLabel}</span> : null}
          {durationLabel && slideLabel ? <span className="meta-dot">·</span> : null}
          {slideLabel ? <span className="mono tabular">{slideLabel}</span> : null}
          {brief.fallback ? (
            <span className="pill-amber">Fallback</span>
          ) : brief.verified ? (
            <span className="pill-green">
              <CheckCircle2 size={11} strokeWidth={2} />
              <span>Verified</span>
            </span>
          ) : null}
        </div>
      </div>

      {brief.fallback || !brief.videoUrl ? (
        <div className="media-fallback-body" data-testid="media-brief-fallback">
          <div className="media-fallback-notice">
            <AlertTriangle size={14} strokeWidth={1.75} className="decision-icon-amber" />
            <span>
              {brief.fallbackReason ?? "Video encoding unavailable — displaying slide previews."}
            </span>
          </div>
          {brief.slidePreviewUrls.length > 0 ? (
            <div className="media-thumb-grid">
              {brief.slidePreviewUrls.map((url, idx) => (
                <a
                  key={url}
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="media-thumb-link"
                >
                  <img
                    src={url}
                    alt={`Slide ${idx + 1}`}
                    className="media-thumb-img"
                    loading="lazy"
                  />
                  <span className="media-thumb-caption mono">
                    Slide {String(idx + 1).padStart(2, "0")}
                  </span>
                </a>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="media-video-frame">
          <video
            className="media-video-el"
            controls
            playsInline
            preload="metadata"
            src={brief.videoUrl}
            data-testid="media-brief-video"
          />
        </div>
      )}
    </section>
  );
}

interface PlanConfirmCardProps {
  plan: PlanWithWorkspace;
  onResolved?: () => void;
}

export function PlanConfirmCard({ plan, onResolved }: PlanConfirmCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const [revising, setRevising] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleDecision = async (decision: "approve" | "revise" | "reject") => {
    setSubmitting(true);
    setError(null);
    try {
      await api.confirmPlan(plan.id, {
        decision,
        planHash: plan.planHash,
        ...(decision === "revise" && note.trim() ? { note: note.trim() } : {}),
      });
      setRevising(false);
      setNote("");
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="decision-card" data-testid={`plan-card-${plan.id}`}>
      <div className="decision-card-header">
        <div className="decision-card-title-row">
          <FileCode2 size={15} strokeWidth={1.75} className="decision-icon-amber" />
          <span className="decision-card-kicker">Plan confirmation</span>
          <span className="pill-amber">Awaiting confirm</span>
        </div>
        <div className="decision-card-meta mono">
          <span>{plan.workspaceSlug}</span>
          <span className="meta-dot">·</span>
          <MiddleTruncate text={plan.planHash} maxChars={11} />
        </div>
      </div>

      <div className="decision-card-goal">{plan.plan.goal}</div>

      {plan.plan.steps.length > 0 ? (
        <div className="decision-section">
          <div className="decision-section-label">Steps</div>
          <ol className="decision-list">
            {plan.plan.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}

      {plan.plan.acceptanceCriteria.length > 0 ? (
        <div className="decision-section">
          <div className="decision-section-label">Acceptance criteria</div>
          <ul className="decision-criteria">
            {plan.plan.acceptanceCriteria.map((criterion, i) => (
              <li key={i}>{criterion}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {plan.plan.affectedFiles.length > 0 ? (
        <div className="decision-files mono">
          {plan.plan.affectedFiles.map((f) => (
            <span key={f} className="decision-file-chip">
              <MiddleTruncate text={f} maxChars={32} />
            </span>
          ))}
        </div>
      ) : null}

      {revising ? (
        <div className="decision-revise-box">
          <input
            type="text"
            className="field-input"
            placeholder="Revision note for planner…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && note.trim()) {
                void handleDecision("revise");
              }
            }}
            autoFocus
          />
          <div className="decision-revise-actions">
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={submitting}
              onClick={() => setRevising(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={submitting || !note.trim()}
              onClick={() => void handleDecision("revise")}
            >
              Send revision
            </button>
          </div>
        </div>
      ) : null}

      {error ? <div className="inline-error">{error}</div> : null}

      <div className="decision-card-footer">
        <span className="decision-hash-note mono">
          hash {shortPlanHash(plan.planHash)}
        </span>
        <div className="decision-actions">
          <button
            type="button"
            className="btn-danger-ghost btn-sm"
            disabled={submitting}
            onClick={() => void handleDecision("reject")}
          >
            <X size={13} strokeWidth={1.75} />
            <span>Reject</span>
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={submitting}
            onClick={() => setRevising((v) => !v)}
          >
            Revise
          </button>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={submitting}
            onClick={() => void handleDecision("approve")}
          >
            <Check size={13} strokeWidth={2} />
            <span>Approve</span>
          </button>
        </div>
      </div>
    </section>
  );
}

interface ApprovalCardProps {
  approval: PendingApproval;
  compact?: boolean;
  onResolved?: () => void;
  onOpenSession?: (sessionId: string) => void;
}

export function ApprovalCard({
  approval,
  compact = false,
  onResolved,
  onOpenSession,
}: ApprovalCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const approveOnceValue =
    approval.options.find((o) => /^approve$/i.test(o.trim())) ??
    approval.options[0] ??
    "Approve";
  const approveSessionValue =
    approval.options.find((o) => /session/i.test(o)) ??
    "Approve for this session";
  const denyValue =
    approval.options.find((o) => /^deny$/i.test(o.trim())) ?? "Deny";

  const resolve = async (input: { value?: string; cancelled?: boolean }) => {
    setSubmitting(true);
    setError(null);
    try {
      await api.resolveApproval(approval.id, input);
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className={`decision-card ${compact ? "decision-card-compact" : ""}`}
      data-testid={`approval-card-${approval.id}`}
    >
      <div className="decision-card-header">
        <div className="decision-card-title-row">
          <ShieldAlert size={15} strokeWidth={1.75} className="decision-icon-amber" />
          <span className="decision-card-kicker">Tool approval</span>
          <span className="pill-amber">Needs you</span>
        </div>
        <div className="decision-card-meta mono">
          <span>{approval.workspaceSlug}</span>
          <span className="meta-dot">·</span>
          {onOpenSession ? (
            <button
              type="button"
              className="link-inline mono"
              onClick={() => onOpenSession(approval.sessionId)}
            >
              <MiddleTruncate text={approval.sessionId} maxChars={16} />
            </button>
          ) : (
            <MiddleTruncate text={approval.sessionId} maxChars={16} />
          )}
        </div>
      </div>

      <div className="decision-card-goal">{approval.title}</div>
      {approval.message ? (
        <pre className="approval-command mono">{approval.message}</pre>
      ) : null}

      {error ? <div className="inline-error">{error}</div> : null}

      <div className="decision-card-footer">
        <span className="decision-hash-note mono">
          {approval.toolCallId ? `call ${approval.toolCallId}` : approval.method}
        </span>
        <div className="decision-actions">
          <button
            type="button"
            className="btn-danger-ghost btn-sm"
            disabled={submitting}
            onClick={() => void resolve({ value: denyValue, cancelled: true })}
          >
            Deny
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={submitting}
            onClick={() => void resolve({ value: approveSessionValue })}
          >
            Approve for Session
          </button>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={submitting}
            onClick={() => void resolve({ value: approveOnceValue })}
          >
            Approve Once
          </button>
        </div>
      </div>
    </section>
  );
}

interface DecisionCardProps {
  decision: PendingDecisionRecord;
  onResolved?: (updated: PendingDecisionRecord) => void;
}

export function DecisionCard({ decision, onResolved }: DecisionCardProps) {
  const [note, setNote] = useState("");
  const [submittingOption, setSubmittingOption] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isOpen = decision.status === "open";
  const options = decision.options.length > 0 ? decision.options : ["Approve", "Defer", "Reject"];

  const handleChoose = async (option: string) => {
    if (!isOpen || submittingOption !== null) return;
    setSubmittingOption(option);
    setError(null);
    try {
      const res = await api.resolveDecision(decision.id, {
        option,
        ...(note.trim() ? { note: note.trim() } : {}),
        workspaceSlug: decision.workspaceSlug,
      });
      setNote("");
      onResolved?.(res.decision);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingOption(null);
    }
  };

  const buttonClassForOption = (option: string): string => {
    if (decision.pick && option === decision.pick) return "btn-primary btn-sm";
    if (/^(reject|abandon|dismiss|cancel)/i.test(option.trim())) {
      return "btn-danger-ghost btn-sm";
    }
    return "btn-secondary btn-sm";
  };

  return (
    <section
      className={`decision-card ${!isOpen ? "decision-card-resolved" : ""}`}
      data-testid={`decision-card-${decision.id}`}
    >
      <div className="decision-card-header">
        <div className="decision-card-title-row">
          <Scale
            size={15}
            strokeWidth={1.75}
            className={isOpen ? "decision-icon-amber" : "decision-icon-muted"}
          />
          <span className="room-kind-tag mono">{decision.kind}</span>
          <span className="decision-card-ws mono">{decision.workspaceSlug}</span>
        </div>
        {isOpen ? (
          <span className="pill-amber" data-testid={`decision-status-${decision.id}`}>
            Needs decision
          </span>
        ) : decision.status === "resolved" ? (
          <span className="pill-green" data-testid={`decision-status-${decision.id}`}>
            <Check size={11} strokeWidth={2.2} />
            <span>Resolved</span>
          </span>
        ) : (
          <span className="pill-muted" data-testid={`decision-status-${decision.id}`}>
            Dismissed
          </span>
        )}
      </div>

      <div className="decision-card-goal">{decision.title}</div>
      {decision.summary ? <p className="decision-summary">{decision.summary}</p> : null}

      {decision.pick ? (
        <div className="decision-pick-box">
          <span className="decision-pick-label">Recommended</span>
          <span className="decision-pick-value">{decision.pick}</span>
        </div>
      ) : null}

      {decision.evidence.length > 0 ? (
        <div className="decision-section">
          <div className="decision-section-label">Evidence</div>
          <ul className="decision-evidence-list mono">
            {decision.evidence.map((item, idx) => (
              <li key={idx}>
                <MiddleTruncate text={item} maxChars={68} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {decision.risk ? (
        <div className="decision-risk-line">
          <AlertTriangle size={13} strokeWidth={1.75} />
          <span>{decision.risk}</span>
        </div>
      ) : null}

      {error ? <div className="inline-error">{error}</div> : null}

      {isOpen ? (
        <div className="decision-card-footer decision-card-footer-stack">
          <input
            type="text"
            className="field-input decision-note-input"
            placeholder="Optional resolution note…"
            value={note}
            disabled={submittingOption !== null}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="decision-actions">
            {options.map((opt) => (
              <button
                key={opt}
                type="button"
                className={buttonClassForOption(opt)}
                data-testid={`decision-opt-${decision.id}-${opt}`}
                disabled={submittingOption !== null}
                onClick={() => void handleChoose(opt)}
              >
                {decision.pick && opt === decision.pick ? (
                  <Check size={13} strokeWidth={2} />
                ) : null}
                <span>{submittingOption === opt ? "Saving…" : opt}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="decision-card-footer">
          <span className="decision-resolved-meta">
            Chosen: <strong>{decision.chosenOption ?? "—"}</strong>
            {decision.resolutionNote ? ` · ${decision.resolutionNote}` : ""}
          </span>
          {decision.runId ? (
            <span className="decision-hash-note mono">{decision.runId}</span>
          ) : null}
        </div>
      )}
    </section>
  );
}
