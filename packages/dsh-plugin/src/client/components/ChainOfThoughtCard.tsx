import { memo, useEffect, useState } from 'react';
import type {
  AgentExecutionTrace,
  AgentToolApprovalDecision,
  AgentTraceStep,
} from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';

interface ChainOfThoughtCardProps {
  readonly mode: 'live' | 'completed';
  readonly trace: AgentExecutionTrace;
  readonly phase?: string | undefined;
  readonly canStop?: boolean;
  readonly canApprove?: boolean;
  readonly testIdPrefix?: string;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onStop?: () => Promise<void>;
  readonly onDecideApproval?: ((approvalId: string, decision: AgentToolApprovalDecision) => Promise<void>) | undefined;
}

function formatElapsedMs(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1_000) return `${(clamped / 1_000).toFixed(1)}s`;
  if (clamped < 60_000) return `${(clamped / 1_000).toFixed(1)}s`;
  const totalSecs = Math.floor(clamped / 1_000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function localizeStepTitle(
  step: AgentTraceStep,
  t: ChainOfThoughtCardProps['t'],
): string {
  switch (step.title) {
    case 'Thinking':
      return t('cot.stepThinking');
    case 'Permission required':
      return t('cot.stepApproval');
    case 'Permission allowed':
      return t('cot.stepApprovalAllowed');
    case 'Permission denied':
      return t('cot.stepApprovalDenied');
    case 'Permission cancelled':
      return t('cot.stepApprovalCancelled');
    case 'Stopped by user':
      return t('cot.stoppedByUser');
    default:
      return step.title;
  }
}

function SparkIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3z" />
    </svg>
  );
}

function TerminalIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function XIcon() {
  return (
    <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

function StopSquareIcon() {
  return (
    <svg width={9} height={9} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" />
    </svg>
  );
}

function ChevronIcon({ open }: { readonly open: boolean }) {
  return (
    <svg
      className={`ta-cot-chevron${open ? ' ta-open' : ''}`}
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

function renderStepNodeIcon(step: AgentTraceStep) {
  if (step.kind === 'approval') {
    if (step.status === 'done') return <CheckIcon />;
    if (step.status === 'error') return <XIcon />;
    return <ShieldIcon />;
  }
  if (step.status === 'error') return <XIcon />;
  if (step.kind === 'tool') return <TerminalIcon />;
  if (step.kind === 'notice') return <InfoIcon />;
  return <SparkIcon />;
}

export const ChainOfThoughtCard = memo(function ChainOfThoughtCard({
  mode,
  trace,
  phase,
  canStop = false,
  canApprove = false,
  testIdPrefix,
  t,
  onStop,
  onDecideApproval,
}: ChainOfThoughtCardProps) {
  const isLive = mode === 'live';
  const [expanded, setExpanded] = useState(isLive);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [stopping, setStopping] = useState(false);
  const [busyApprovals, setBusyApprovals] = useState<Readonly<Record<string, AgentToolApprovalDecision>>>({});

  const activeTicking = isLive && (trace.status === 'running' || trace.status === 'awaiting_approval');

  useEffect(() => {
    if (!activeTicking) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [activeTicking, trace.startedAt]);

  // If a live card transitions to awaiting_approval while collapsed, reopen it automatically.
  useEffect(() => {
    if (isLive && trace.status === 'awaiting_approval') {
      setExpanded(true);
    }
  }, [isLive, trace.status]);

  const totalElapsedMs = trace.finishedAt !== undefined
    ? Math.max(0, trace.finishedAt - trace.startedAt)
    : Math.max(0, nowMs - trace.startedAt);
  const stepCount = trace.steps.length;
  const stepCountLabel = stepCount === 1
    ? t('cot.stepCountOne')
    : t('cot.stepsCount', { count: stepCount });

  const headerLabel = (() => {
    if (!isLive) {
      if (trace.status === 'stopped') return t('cot.stoppedByUser');
      if (trace.status === 'error') return t('cot.failedSummary');
      return t('cot.completedSummary');
    }
    if (trace.status === 'awaiting_approval') return t('cot.awaitingApproval');
    if (trace.status === 'stopped') return t('cot.stoppedByUser');
    if (trace.status === 'error') return t('cot.failedSummary');
    return t('cot.thinkingAndExecuting');
  })();

  const handleStopClick = async () => {
    if (!onStop || stopping) return;
    setStopping(true);
    try {
      await onStop();
    } catch {
      // Toast handled by parent.
    } finally {
      setStopping(false);
    }
  };

  const handleApprovalClick = async (approvalId: string, decision: AgentToolApprovalDecision) => {
    if (!onDecideApproval || busyApprovals[approvalId]) return;
    setBusyApprovals((prev) => ({ ...prev, [approvalId]: decision }));
    try {
      await onDecideApproval(approvalId, decision);
    } catch {
      setBusyApprovals((prev) => {
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
    }
  };

  if (!isLive) {
    return (
      <div
        className={`ta-cot-completed${expanded ? ' ta-expanded' : ''}`}
        data-testid={testIdPrefix}
      >
        <button
          type="button"
          className="ta-cot-completed-toggle"
          aria-expanded={expanded}
          data-testid={testIdPrefix ? `${testIdPrefix}-toggle` : undefined}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <ChevronIcon open={expanded} />
          <span className="ta-cot-completed-icon" aria-hidden="true">
            <SparkIcon />
          </span>
          <span className="ta-cot-completed-title">{headerLabel}</span>
          <span className="ta-cot-sep" aria-hidden="true">·</span>
          <span className="ta-cot-meta">{stepCountLabel}</span>
          <span className="ta-cot-sep" aria-hidden="true">·</span>
          <span className="ta-cot-duration">{formatElapsedMs(totalElapsedMs)}</span>
        </button>

        {expanded && (
          <div className="ta-cot-body ta-cot-body-completed" data-testid={testIdPrefix ? `${testIdPrefix}-steps` : undefined}>
            <StepTimeline
              steps={trace.steps}
              isLive={false}
              nowMs={nowMs}
              canApprove={false}
              busyApprovals={busyApprovals}
              t={t}
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      className={`ta-cot-card ta-status-${trace.status}`}
      data-testid={testIdPrefix ?? 'ta-cot-live-card'}
      role="status"
      aria-live="polite"
    >
      <div className="ta-cot-header">
        <button
          type="button"
          className="ta-cot-header-main"
          aria-expanded={expanded}
          aria-label={expanded ? t('cot.collapse') : t('cot.expand')}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className={`ta-cot-pulse ta-status-${trace.status}`} aria-hidden="true" />
          <span
            className={`ta-cot-title${trace.status === 'running' ? ' ta-shimmer' : ''}`}
          >
            @{trace.agentHandle} {headerLabel}
          </span>
          {phase && (
            <span className="ta-cot-header-chip ta-cot-phase-chip" data-testid="ta-cot-phase">
              {phase}
            </span>
          )}
          <span className="ta-cot-header-chip">{stepCountLabel}</span>
          <span className="ta-cot-header-timer" data-testid="ta-cot-elapsed">
            {formatElapsedMs(totalElapsedMs)}
          </span>
          <ChevronIcon open={expanded} />
        </button>

        {canStop && activeTicking && onStop && (
          <button
            type="button"
            className="ta-cot-stop-btn"
            data-testid="ta-cot-stop-btn"
            disabled={stopping}
            onClick={() => void handleStopClick()}
          >
            <StopSquareIcon />
            <span>{stopping ? t('cot.stopping') : t('cot.stop')}</span>
          </button>
        )}
      </div>

      {expanded && (
        <div className="ta-cot-body">
          <StepTimeline
            steps={trace.steps}
            isLive
            nowMs={nowMs}
            canApprove={canApprove}
            busyApprovals={busyApprovals}
            t={t}
            onDecideApproval={handleApprovalClick}
          />
        </div>
      )}
    </section>
  );
});

interface StepTimelineProps {
  readonly steps: readonly AgentTraceStep[];
  readonly isLive: boolean;
  readonly nowMs: number;
  readonly canApprove: boolean;
  readonly busyApprovals: Readonly<Record<string, AgentToolApprovalDecision>>;
  readonly t: ChainOfThoughtCardProps['t'];
  readonly onDecideApproval?: ((approvalId: string, decision: AgentToolApprovalDecision) => Promise<void>) | undefined;
}

function StepTimeline({
  steps,
  isLive,
  nowMs,
  canApprove,
  busyApprovals,
  t,
  onDecideApproval,
}: StepTimelineProps) {
  return (
    <ol className="ta-cot-steps">
      {steps.map((step, idx) => {
        const isLast = idx === steps.length - 1;
        const durationMs = step.durationMs !== undefined
          ? step.durationMs
          : (step.status === 'running' || step.status === 'waiting'
              ? Math.max(0, nowMs - step.startedAt)
              : undefined);
        const approval = step.approval;
        const isWaitingApproval = step.kind === 'approval' && step.status === 'waiting' && approval !== undefined;
        const showActionButtons =
          isLive &&
          isWaitingApproval &&
          canApprove &&
          approval.canApprove !== false &&
          onDecideApproval !== undefined;
        const busyChoice = approval ? busyApprovals[approval.approvalId] : undefined;

        return (
          <li
            key={step.id}
            className={`ta-cot-step ta-kind-${step.kind} ta-step-${step.status}${isLast ? ' ta-last' : ''}`}
          >
            <div className="ta-cot-rail" aria-hidden="true">
              <span className={`ta-cot-node ta-kind-${step.kind} ta-step-${step.status}`}>
                {renderStepNodeIcon(step)}
              </span>
              {!isLast && <span className="ta-cot-connector" />}
            </div>

            <div className="ta-cot-step-main">
              <div className="ta-cot-step-head">
                <span className={`ta-cot-step-title${step.kind === 'tool' ? ' ta-mono' : ''}`}>
                  {localizeStepTitle(step, t)}
                </span>
                {step.kind === 'approval' && step.status === 'done' && (
                  <span className="ta-cot-outcome-tag ta-allow">{t('cot.allowed')}</span>
                )}
                {step.kind === 'approval' && step.status === 'error' && (
                  <span className="ta-cot-outcome-tag ta-deny">{t('cot.denied')}</span>
                )}
                {durationMs !== undefined && durationMs > 0 && (
                  <span className="ta-cot-duration-pill">{formatElapsedMs(durationMs)}</span>
                )}
              </div>

              {step.kind === 'tool' && step.detail && (
                <code className="ta-cot-cmd-chip">{step.detail}</code>
              )}

              {step.kind === 'thinking' && step.detail && (
                <div className="ta-cot-thinking-preview">{step.detail}</div>
              )}

              {step.kind === 'approval' && approval && (
                <div
                  className={`ta-cot-approval-box${isWaitingApproval ? ' ta-waiting' : ' ta-settled'}`}
                  data-testid={`ta-cot-approval-${approval.approvalId}`}
                >
                  <div className="ta-cot-approval-meta">
                    <span className="ta-cot-approval-tool">{approval.toolName}</span>
                    {approval.sandbox && (
                      <span className="ta-cot-sandbox-pill">
                        {t('cot.sandboxEscalation')}: {approval.sandbox}
                      </span>
                    )}
                  </div>
                  {approval.command && (
                    <code className="ta-cot-cmd-chip ta-approval-cmd">{approval.command}</code>
                  )}
                  {approval.reason && (
                    <div className="ta-cot-approval-reason">{approval.reason}</div>
                  )}

                  {isWaitingApproval && (
                    showActionButtons ? (
                      <div className="ta-cot-approval-actions">
                        <button
                          type="button"
                          className="ta-cot-approve-btn"
                          data-testid={`ta-tool-approval-allow-${approval.approvalId}`}
                          disabled={busyChoice !== undefined}
                          onClick={() => void onDecideApproval(approval.approvalId, 'allow')}
                        >
                          <CheckIcon />
                          <span>{t('cot.allow')}</span>
                        </button>
                        <button
                          type="button"
                          className="ta-cot-deny-btn"
                          data-testid={`ta-tool-approval-deny-${approval.approvalId}`}
                          disabled={busyChoice !== undefined}
                          onClick={() => void onDecideApproval(approval.approvalId, 'deny')}
                        >
                          <XIcon />
                          <span>{t('cot.deny')}</span>
                        </button>
                      </div>
                    ) : (
                      <div
                        className="ta-cot-approval-waiting-note"
                        data-testid={`ta-tool-approval-waiting-${approval.approvalId}`}
                      >
                        <LockIcon />
                        <span>{t('cot.waitingHostApproval')}</span>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
