import { Check, FileCode2, ShieldAlert, X } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client.ts";
import type { PendingApproval, PlanWithWorkspace } from "../api/types.ts";
import { shortPlanHash } from "../utils/format.ts";
import { MiddleTruncate } from "./MiddleTruncate.tsx";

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
