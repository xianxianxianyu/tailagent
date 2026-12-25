import { randomBytes } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { installModelSelection, type AgentHandle, type AgentSetup } from '@deepseek-ai/dsh-agent';
import '@deepseek-ai/dsh-agent-default-model';
import { brandString } from '@deepseek-ai/dsh-brand';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tools';
import {
  isRecord,
  parseApprovalId,
  sanitizeAgentExecutionTrace,
  type AgentExecutionTrace,
  type AgentToolApprovalDecision,
  type AgentTraceStatus,
  type AgentTraceStep,
  type AgentWakeRequest,
  type ApprovalId,
  type MemberId,
  type RoomId,
  type TailAgentNode,
} from '@tailagent/core';
import { WAKE_SESSION_PREFIX } from './tools.ts';

export const DEFAULT_AGENT_PRESET = 'standard';
export const DEFAULT_WAKE_IDLE_TIMEOUT_MS = 0;
export const DEFAULT_WAKE_TIMEOUT_MS = 0;
export const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS = 5_000;
const TRACE_EMIT_THROTTLE_MS = 200;
const MAX_ERROR_NOTICE_CHARS = 200;
const MAX_REASONING_BUFFER_CHARS = 1_200;
const MAX_DETAIL_CHARS = 240;

type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

interface ApprovalRequestLike {
  readonly agent?: { readonly id?: unknown };
  readonly toolName: string;
  readonly callId?: unknown;
  readonly reason?: string;
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string };
  readonly signal?: AbortSignal;
}

interface AgentPresetRegistryLike {
  readonly defaultId?: string;
  resolve(id?: string): Promise<{ readonly id: string }>;
  mount(agentCtx: Context, id?: string): Promise<{ readonly id: string }>;
}

function isAgentPresetRegistry(value: unknown): value is AgentPresetRegistryLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { resolve?: unknown }).resolve === 'function' &&
    typeof (value as { mount?: unknown }).mount === 'function'
  );
}

function getOptionalAgentPresets(ctx: Context): AgentPresetRegistryLike | undefined {
  const service = (ctx as unknown as { get(name: string): unknown }).get('agentPresets');
  return isAgentPresetRegistry(service) ? service : undefined;
}

function extractText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function extractReasoningText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if ((block.type === 'reasoning' || block.type === 'thinking') && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.join('\n');
}

function formatTimeoutDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    return `${ms / 60_000}m`;
  }
  if (ms >= 1_000) {
    const secs = Math.round(ms / 1_000);
    return `${secs}s`;
  }
  return `${Math.max(1, Math.round(ms))}ms`;
}

function truncateText(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function truncateError(raw: string): string {
  const clean = truncateText(raw, MAX_ERROR_NOTICE_CHARS);
  return clean || 'unexpected error';
}

function formatReasoningPreview(buffer: string): string {
  const clean = buffer.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= MAX_DETAIL_CHARS) return clean;
  return `…${clean.slice(clean.length - (MAX_DETAIL_CHARS - 1)).trimStart()}`;
}

function formatToolDetail(toolName: string, rawArgs: unknown): string | undefined {
  let parsed: unknown = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return undefined;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return truncateText(trimmed, MAX_DETAIL_CHARS) || undefined;
    }
  }
  if (!isRecord(parsed)) return undefined;
  const lower = toolName.toLowerCase();
  if (lower.includes('bash') || lower.includes('pwsh') || lower.includes('shell')) {
    const cmd = typeof parsed.command === 'string'
      ? parsed.command
      : (typeof parsed.cmd === 'string' ? parsed.cmd : undefined);
    if (cmd) return truncateText(cmd, MAX_DETAIL_CHARS) || undefined;
  }
  for (const key of ['command', 'cmd', 'path', 'file_path', 'filePath', 'target', 'pattern', 'query', 'roomId']) {
    const val = parsed[key];
    if (typeof val === 'string' && val.trim()) {
      return truncateText(val, MAX_DETAIL_CHARS) || undefined;
    }
  }
  if (lower === 'tailagent_room_read') {
    return 'Read room history';
  }
  for (const val of Object.values(parsed)) {
    if (typeof val === 'string' && val.trim()) {
      return truncateText(val, MAX_DETAIL_CHARS) || undefined;
    }
  }
  return undefined;
}

function extractSandboxMode(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const match = /escalate sandbox to ([a-z0-9-]+)/i.exec(reason);
  return match?.[1];
}

function isUserStopReason(reason: unknown): boolean {
  if (reason instanceof Error) return reason.message === 'user-stop';
  return reason === 'user-stop';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    tailagent: {
      kind: 'tailagent';
      roomId: string;
      chainId: string;
      hop: number;
    };
  }
}

export type RoomWakeLifecycleState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly expectedTurn: number | null; readonly sawTurnStart: boolean }
  | {
      readonly kind: 'cancel_draining';
      readonly expectedTurn: number | null;
      readonly reason: 'human-takeover' | 'user-stop' | 'idle-timeout' | 'max-timeout' | 'dispose';
    };

export interface DshAgentWakeBridgeOptions {
  readonly agentPreset?: string;
  readonly mouthProvider?: string;
  readonly mouthModel?: string;
  readonly mouthPreset?: string;
  readonly wakeIdleTimeoutMs?: number;
  readonly wakeTimeoutMs?: number;
  readonly cancelDrainTimeoutMs?: number;
}

type CancelReason = 'human-takeover' | 'user-stop' | 'idle-timeout' | 'max-timeout' | 'dispose';

type WakeTurnOutcome =
  | { readonly kind: 'completed'; readonly replyText: string | null }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'aborted'; readonly reason: 'human-takeover' | 'dispose' }
  | { readonly kind: 'timed_out'; readonly mode: 'idle' | 'max'; readonly timeoutMs: number }
  | { readonly kind: 'error'; readonly message: string };

interface MutableTraceStep {
  id: string;
  kind: AgentTraceStep['kind'];
  title: string;
  detail?: string;
  status: AgentTraceStep['status'];
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  approval?: AgentTraceStep['approval'];
  reasoningBuf?: string;
}

interface PendingToolApproval {
  readonly approvalId: ApprovalId;
  readonly roomId: RoomId;
  readonly step: MutableTraceStep;
  readonly startedAt: number;
  readonly resolve: (outcome: ApprovalOutcome) => void;
  readonly onAbort: () => void;
  readonly signal: AbortSignal | undefined;
  settled: boolean;
}

interface ActiveTurnControl {
  readonly roomId: RoomId;
  readonly sessionId: string;
  readonly done: Promise<void>;
  readonly stopByUser: () => void;
  readonly disposeCancel: () => void;
  readonly onApprovalRequested: (req: ApprovalRequestLike) => Promise<ApprovalOutcome>;
}

export function formatWakePrompt(
  request: AgentWakeRequest,
  context?: {
    readonly boundWorkspaces?: readonly {
      readonly workspaceId: string;
      readonly projectName: string;
      readonly kind: string;
      readonly branch: string | null;
      readonly isDefault: boolean;
    }[];
  },
): string {
  const selfHandle = request.targetAgent.handle;
  const agents = request.room.members
    .filter((m) => m.kind === 'agent')
    .map((m) => `@${m.handle}${m.memberId === request.targetAgent.memberId ? ' (you)' : ''}`)
    .join(', ');

  const lines = request.deltaMessages.map((msg) => {
    const tag = msg.senderKind === 'system' ? 'system' : `${msg.senderKind} @${msg.senderHandle}`;
    return `[seq=${msg.seq} hop=${msg.hop}/${msg.maxHops}] ${tag}: ${msg.content}`;
  });

  const wsLines: string[] = [];
  if (context?.boundWorkspaces && context.boundWorkspaces.length > 0) {
    wsLines.push('', 'Bound local workspaces in this room:');
    for (const ws of context.boundWorkspaces) {
      wsLines.push(
        `- ${ws.projectName} [${ws.kind}${ws.isDefault ? ', default' : ''}] branch=${ws.branch ?? 'detached'} id=${ws.workspaceId}`,
      );
    }
  }

  return [
    `[TailAgent Room: ${request.room.name} | id=${request.room.roomId} | hop=${request.hop}/${request.maxHops}]`,
    `You are @${selfHandle} (Agent).`,
    `Agents in room: ${agents}`,
    ...wsLines,
    'Unread delta messages since your last turn:',
    ...lines,
    '',
    'Instructions:',
    `- Reply directly with your final assistant message text — TailAgent automatically posts your final reply to the room as @${selfHandle} (Agent).`,
    '- Do NOT call `tailagent_room_send` (it is disabled inside wake sessions because it posts as the human user). Use `tailagent_room_read` only if you need older history.',
    '- Do NOT call `ask_user_question` (it is disabled inside room wake sessions). If you need clarification or confirmation from the human, ask directly in your normal reply text.',
    `- Do NOT @mention your own handle (@${selfHandle}). Only include another agent's @handle if you intentionally want to wake them for the next turn; omit @mentions to conclude cleanly.`,
    '- Mouth Task Drafting rule: when asked to plan, draft, or revise a task, inspect `tailagent_playbook_list` / `tailagent_playbook_get` and `tailagent_workspace_list`, then call `tailagent_task_draft` or `tailagent_task_revise`. Write Goal, Playbook, Target Project/Workspace, Acceptance Criteria, and Constraints cleanly WITHOUT fabricating unverified source file paths or symbol internals; ask the human to review and click Confirm & Dispatch in the Task Panel.',
  ].join('\n');
}

function toTraceSnapshot(params: {
  readonly status: AgentTraceStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly agentMemberId: MemberId;
  readonly agentHandle: string;
  readonly agentDisplayName: string;
  readonly steps: readonly MutableTraceStep[];
  readonly forPersistence?: boolean;
}): AgentExecutionTrace {
  const steps: AgentTraceStep[] = params.steps.map((s) => ({
    id: s.id,
    kind: s.kind,
    title: s.title,
    ...(s.detail !== undefined ? { detail: s.detail } : {}),
    status: s.status,
    startedAt: s.startedAt,
    ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
    ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
    ...(s.approval !== undefined ? { approval: s.approval } : {}),
  }));
  return sanitizeAgentExecutionTrace(
    {
      status: params.status,
      startedAt: params.startedAt,
      ...(params.finishedAt !== undefined ? { finishedAt: params.finishedAt } : {}),
      agentMemberId: params.agentMemberId,
      agentHandle: params.agentHandle,
      agentDisplayName: params.agentDisplayName,
      steps,
    },
    params.forPersistence ? { forPersistence: true } : undefined,
  );
}

export class DshAgentWakeBridge {
  private readonly ctx: Context;
  private readonly node: TailAgentNode;
  private readonly agentPreset: string;
  private readonly mouthProvider?: string;
  private readonly mouthModel?: string;
  private readonly mouthPreset?: string;
  private readonly wakeIdleTimeoutMs: number;
  private readonly wakeTimeoutMs: number;
  private readonly cancelDrainTimeoutMs: number;
  private readonly handles = new Map<RoomId, AgentHandle>();
  private readonly creating = new Map<RoomId, Promise<AgentHandle>>();
  private readonly roomStates = new Map<RoomId, RoomWakeLifecycleState>();
  private readonly activeTurnsByRoom = new Map<RoomId, ActiveTurnControl>();
  private readonly activeTurnsBySession = new Map<string, ActiveTurnControl>();
  private readonly pendingApprovals = new Map<ApprovalId, PendingToolApproval>();
  private readonly claimedApprovalEvents = new WeakSet<object>();
  private readonly approvalDisposers: (() => void)[] = [];
  private readonly activeTurns = new Set<Promise<void>>();
  private disposed = false;

  constructor(
    ctx: Context,
    node: TailAgentNode,
    optionsOrTimeout?: number | DshAgentWakeBridgeOptions,
  ) {
    this.ctx = ctx;
    this.node = node;
    if (typeof optionsOrTimeout === 'number') {
      this.agentPreset = DEFAULT_AGENT_PRESET;
      this.wakeIdleTimeoutMs = optionsOrTimeout;
      this.wakeTimeoutMs = optionsOrTimeout;
      this.cancelDrainTimeoutMs = DEFAULT_CANCEL_DRAIN_TIMEOUT_MS;
    } else {
      const opts = optionsOrTimeout ?? {};
      this.agentPreset = opts.agentPreset?.trim() || DEFAULT_AGENT_PRESET;
      if (opts.mouthProvider?.trim()) this.mouthProvider = opts.mouthProvider.trim();
      if (opts.mouthModel?.trim()) this.mouthModel = opts.mouthModel.trim();
      if (opts.mouthPreset?.trim()) this.mouthPreset = opts.mouthPreset.trim();
      this.wakeIdleTimeoutMs = opts.wakeIdleTimeoutMs ?? DEFAULT_WAKE_IDLE_TIMEOUT_MS;
      this.wakeTimeoutMs = opts.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
      this.cancelDrainTimeoutMs = opts.cancelDrainTimeoutMs ?? DEFAULT_CANCEL_DRAIN_TIMEOUT_MS;
    }
    this.registerApprovalListener(this.ctx);
  }

  private registerApprovalListener(scopeCtx: Context): void {
    const maybeOn = (scopeCtx as unknown as {
      on?: (
        event: string,
        listener: (req: ApprovalRequestLike, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>,
        options?: { prepend?: boolean },
      ) => (() => void) | undefined;
    }).on;
    if (typeof maybeOn !== 'function') return;

    const dispose = maybeOn.call(
      scopeCtx,
      'approval/request',
      (req, next) => {
        if (!req || typeof req !== 'object') return next();
        if (this.claimedApprovalEvents.has(req)) return next();
        const rawAgentId = req.agent?.id;
        if (typeof rawAgentId !== 'string') return next();
        const turn = this.activeTurnsBySession.get(rawAgentId);
        if (!turn) return next();
        this.claimedApprovalEvents.add(req);
        return turn.onApprovalRequested(req);
      },
      { prepend: true },
    );
    if (typeof dispose === 'function') {
      this.approvalDisposers.push(dispose);
    }
  }

  getRoomState(roomId: RoomId): RoomWakeLifecycleState {
    return this.roomStates.get(roomId) ?? { kind: 'idle' };
  }

  async stopRoomTurn(roomId: RoomId): Promise<{ readonly stopped: boolean }> {
    const active = this.activeTurnsByRoom.get(roomId);
    if (!active) return { stopped: false };
    active.stopByUser();
    await Promise.race([
      active.done.catch(() => {}),
      delay(this.cancelDrainTimeoutMs + 1_000),
    ]);
    return { stopped: true };
  }

  async decideToolApproval(input: {
    readonly roomId: RoomId;
    readonly approvalId: ApprovalId;
    readonly decision: AgentToolApprovalDecision;
  }): Promise<{ readonly resolved: boolean; readonly decision: AgentToolApprovalDecision }> {
    const pending = this.pendingApprovals.get(input.approvalId);
    if (!pending || pending.roomId !== input.roomId || pending.settled) {
      return { resolved: false, decision: input.decision };
    }
    this.settlePendingApproval(pending, input.decision === 'allow' ? 'allowed-once' : 'rejected');
    return { resolved: true, decision: input.decision };
  }

  private settlePendingApproval(pending: PendingToolApproval, outcome: ApprovalOutcome): void {
    if (pending.settled) return;
    pending.settled = true;
    this.pendingApprovals.delete(pending.approvalId);
    if (pending.signal) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    pending.resolve(outcome);
  }

  private cancelPendingApprovalsForRoom(roomId: RoomId): void {
    for (const pending of [...this.pendingApprovals.values()]) {
      if (pending.roomId === roomId) {
        this.settlePendingApproval(pending, 'cancelled');
      }
    }
  }

  async handleWake(request: AgentWakeRequest): Promise<void> {
    if (this.disposed || request.signal.aborted) return;

    const run = this.runWake(request);
    this.activeTurns.add(run);
    try {
      await run;
    } finally {
      this.activeTurns.delete(run);
    }
  }

  private async runWake(request: AgentWakeRequest): Promise<void> {
    const roomId = request.room.roomId;
    const startedAt = Date.now();
    const agentMemberId = request.targetAgent.memberId;
    const agentHandle = request.targetAgent.handle;
    const agentDisplayName = request.targetAgent.displayName;
    let publishedFinalIdle = false;

    const steps: MutableTraceStep[] = [];
    let traceStatus: AgentTraceStatus = 'running';
    let lastTraceEmitAt = 0;
    let pendingTraceTimer: NodeJS.Timeout | undefined;
    let lastPhaseSent = '';
    let activeThinkingStep: MutableTraceStep | null = null;
    let stepSeq = 0;
    const activeToolCalls = new Map<string, { readonly step: MutableTraceStep; readonly command?: string }>();
    const waitingApprovalIds = new Set<ApprovalId>();

    const clearTraceTimer = () => {
      if (pendingTraceTimer) {
        clearTimeout(pendingTraceTimer);
        pendingTraceTimer = undefined;
      }
    };

    const currentTrace = (finishedAt?: number, forPersistence?: boolean): AgentExecutionTrace =>
      toTraceSnapshot({
        status: traceStatus,
        startedAt,
        ...(finishedAt !== undefined ? { finishedAt } : {}),
        agentMemberId,
        agentHandle,
        agentDisplayName,
        steps,
        ...(forPersistence ? { forPersistence: true } : {}),
      });

    const emitTrace = (immediate: boolean, phaseHint?: string) => {
      if (publishedFinalIdle) return;
      const push = () => {
        clearTraceTimer();
        lastTraceEmitAt = Date.now();
        const phase = phaseHint ?? lastPhaseSent;
        if (phase) lastPhaseSent = phase;
        this.node.publishAgentStatus({
          roomId,
          status: 'working',
          startedAt,
          ...(phase ? { phase } : {}),
          trace: currentTrace(),
        });
      };

      if (immediate) {
        push();
        return;
      }
      const elapsed = Date.now() - lastTraceEmitAt;
      if (elapsed >= TRACE_EMIT_THROTTLE_MS) {
        push();
        return;
      }
      if (!pendingTraceTimer) {
        pendingTraceTimer = setTimeout(push, TRACE_EMIT_THROTTLE_MS - elapsed);
        pendingTraceTimer.unref();
      }
    };

    const finishStep = (step: MutableTraceStep, status: 'done' | 'error', nowMs = Date.now()) => {
      if (step.finishedAt !== undefined) return;
      step.status = status;
      step.finishedAt = nowMs;
      step.durationMs = Math.max(0, nowMs - step.startedAt);
      if (activeThinkingStep === step) {
        activeThinkingStep = null;
      }
    };

    const closeRunningSteps = (status: 'done' | 'error', nowMs = Date.now()) => {
      for (const step of steps) {
        if (step.status === 'running' || step.status === 'waiting') {
          step.status = status;
          step.finishedAt = nowMs;
          step.durationMs = Math.max(0, nowMs - step.startedAt);
          if (step.approval) {
            const { canApprove: _stripped, ...rest } = step.approval;
            step.approval = rest;
          }
        }
      }
      activeThinkingStep = null;
    };

    const openThinkingStep = (nowMs = Date.now()): MutableTraceStep => {
      if (activeThinkingStep && activeThinkingStep.status === 'running') {
        return activeThinkingStep;
      }
      stepSeq += 1;
      const step: MutableTraceStep = {
        id: `think_${stepSeq}`,
        kind: 'thinking',
        title: 'Thinking',
        status: 'running',
        startedAt: nowMs,
        reasoningBuf: '',
      };
      steps.push(step);
      activeThinkingStep = step;
      return step;
    };

    // Initial live card immediately appears when the agent begins working.
    openThinkingStep(startedAt);
    emitTrace(true, 'thinking');

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    let registeredSessionId: string | null = null;
    try {
      const handle = await this.getOrCreateHandle(roomId);
      if (this.disposed || request.signal.aborted) {
        if (isUserStopReason(request.signal.reason)) {
          const nowMs = Date.now();
          closeRunningSteps('done', nowMs);
          traceStatus = 'stopped';
          steps.push({
            id: 'notice_stopped',
            kind: 'notice',
            title: 'Stopped by user',
            status: 'done',
            startedAt: nowMs,
            finishedAt: nowMs,
            durationMs: 0,
          });
          publishedFinalIdle = true;
          this.node.publishAgentStatus({ roomId, status: 'idle', startedAt, trace: currentTrace(nowMs) });
          await this.safePostRoomNotice(roomId, `@${agentHandle} stopped by user.`, request.chainId, request.triggerMessage.hop + 1);
        }
        return;
      }

      const agent = handle.agent;
      const sessionId = String(agent.id);
      registeredSessionId = sessionId;
      await this.applyMouthModelToHandle(handle);
      let boundWorkspaces:
        | {
            readonly workspaceId: string;
            readonly projectName: string;
            readonly kind: string;
            readonly branch: string | null;
            readonly isDefault: boolean;
          }[]
        | undefined;
      try {
        const wsList = this.node.listRoomWorkspaces(roomId);
        if (wsList.length > 0) {
          boundWorkspaces = wsList.map((b) => ({
            workspaceId: b.workspaceId,
            projectName: b.projectName,
            kind: b.workspace.kind,
            branch: b.workspace.branch,
            isDefault: b.isDefault,
          }));
        }
      } catch {
        boundWorkspaces = undefined;
      }
      const promptText = formatWakePrompt(
        request,
        boundWorkspaces ? { boundWorkspaces } : undefined,
      );

      // Ensure any prior cancelled turn has finished draining before binding our listener.
      if (agent.status === 'running' && typeof agent.whenIdle === 'function') {
        await Promise.race([
          agent.whenIdle().catch(() => {}),
          delay(this.cancelDrainTimeoutMs),
        ]);
        if (this.disposed || request.signal.aborted) return;
      }

      const baselineTurn = this.ctx.agents.turnBoundaryOf?.(agent.session)?.lastTurn ?? null;
      this.roomStates.set(roomId, { kind: 'running', expectedTurn: null, sawTurnStart: false });

      const outcome = await new Promise<WakeTurnOutcome>((resolve) => {
        let settled = false;
        let sawTurnStart = false;
        let expectedTurn: number | null = null;
        let lastFinalStepText: string | null = null;
        let lastAssistantText: string | null = null;
        let cancelReason: CancelReason | null = null;
        let idleTimer: NodeJS.Timeout | undefined;
        let maxTimer: NodeJS.Timeout | undefined;
        let drainTimer: NodeJS.Timeout | undefined;

        const clearTimers = () => {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
          if (maxTimer) {
            clearTimeout(maxTimer);
            maxTimer = undefined;
          }
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
        };

        const pauseIdleTimer = () => {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        };

        const resetIdleWatchdog = () => {
          if (settled || cancelReason !== null) return;
          if (this.wakeIdleTimeoutMs <= 0) return;
          if (waitingApprovalIds.size > 0) return;
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            beginCancelAndDrain('idle-timeout', 'tailagent-wake-idle-timeout');
          }, this.wakeIdleTimeoutMs);
          idleTimer.unref();
        };

        const outcomeForCancel = (reason: CancelReason): WakeTurnOutcome => {
          if (reason === 'user-stop') {
            return { kind: 'stopped' };
          }
          if (reason === 'idle-timeout') {
            return { kind: 'timed_out', mode: 'idle', timeoutMs: this.wakeIdleTimeoutMs };
          }
          if (reason === 'max-timeout') {
            return { kind: 'timed_out', mode: 'max', timeoutMs: this.wakeTimeoutMs };
          }
          return { kind: 'aborted', reason };
        };

        const finish = (value: WakeTurnOutcome) => {
          if (settled) return;
          settled = true;
          clearTimers();
          clearTraceTimer();
          this.cancelPendingApprovalsForRoom(roomId);
          if (this.activeTurnsByRoom.get(roomId) === turnControl) {
            this.activeTurnsByRoom.delete(roomId);
          }
          if (this.activeTurnsBySession.get(sessionId) === turnControl) {
            this.activeTurnsBySession.delete(sessionId);
          }
          request.signal.removeEventListener('abort', onAbort);
          unsubscribeSession();
          unsubscribeStream();
          resolve(value);
        };

        const beginCancelAndDrain = (reason: CancelReason, hookReason: string) => {
          if (settled || cancelReason !== null) return;
          cancelReason = reason;
          pauseIdleTimer();
          if (maxTimer) {
            clearTimeout(maxTimer);
            maxTimer = undefined;
          }
          this.cancelPendingApprovalsForRoom(roomId);
          this.roomStates.set(roomId, { kind: 'cancel_draining', expectedTurn, reason });
          try {
            if (reason === 'user-stop') {
              agent.cancel({ kind: 'user' });
            } else {
              agent.cancel({ kind: 'hook', reason: hookReason });
            }
          } catch {
            // Ignore cancellation race on disposed agent.
          }
          drainTimer = setTimeout(() => {
            this.ctx.logger.warn('TailAgent wake cancel-drain timed out', {
              roomId,
              sessionId,
              expectedTurn,
              reason,
              drainTimeoutMs: this.cancelDrainTimeoutMs,
            });
            finish(outcomeForCancel(reason));
          }, this.cancelDrainTimeoutMs);
          drainTimer.unref();

          // If the inbox item was cancelled before turn/start fired, no turn/end will follow.
          if (!sawTurnStart && typeof agent.whenIdle === 'function') {
            void agent.whenIdle().then(
              () => {
                if (!settled && !sawTurnStart) {
                  finish(outcomeForCancel(reason));
                }
              },
              () => {
                if (!settled && !sawTurnStart) {
                  finish(outcomeForCancel(reason));
                }
              },
            );
          }
        };

        const onApprovalRequested = (req: ApprovalRequestLike): Promise<ApprovalOutcome> => {
          if (settled || cancelReason !== null || this.disposed) {
            return Promise.resolve('cancelled');
          }
          const approvalId = parseApprovalId(`apr_${randomBytes(10).toString('base64url')}`);
          const callIdStr = typeof req.callId === 'string' ? req.callId : undefined;
          const trackedCall = callIdStr ? activeToolCalls.get(callIdStr) : undefined;
          const command = trackedCall?.command;
          const reason = typeof req.reason === 'string' && req.reason.trim()
            ? truncateText(req.reason, 320)
            : undefined;
          const sandbox = extractSandboxMode(req.reason);
          const nowMs = Date.now();

          if (activeThinkingStep) {
            finishStep(activeThinkingStep, 'done', nowMs);
          }
          const approvalStep: MutableTraceStep = {
            id: `apr_step_${approvalId}`,
            kind: 'approval',
            title: 'Permission required',
            detail: command ?? reason ?? req.toolName,
            status: 'waiting',
            startedAt: nowMs,
            approval: {
              approvalId,
              toolName: req.toolName,
              ...(command !== undefined ? { command } : {}),
              ...(reason !== undefined ? { reason } : {}),
              ...(sandbox !== undefined ? { sandbox } : {}),
              canApprove: true,
            },
          };
          steps.push(approvalStep);
          waitingApprovalIds.add(approvalId);
          traceStatus = 'awaiting_approval';
          pauseIdleTimer();
          emitTrace(true, `approval:${req.toolName}`);

          return new Promise<ApprovalOutcome>((resolveApproval) => {
            const onAbort = () => {
              this.settlePendingApproval(pending, 'cancelled');
            };
            const pending: PendingToolApproval = {
              approvalId,
              roomId,
              step: approvalStep,
              startedAt: nowMs,
              signal: req.signal,
              onAbort,
              settled: false,
              resolve: (decisionOutcome) => {
                waitingApprovalIds.delete(approvalId);
                const settledAt = Date.now();
                approvalStep.finishedAt = settledAt;
                approvalStep.durationMs = Math.max(0, settledAt - nowMs);
                if (approvalStep.approval) {
                  const { canApprove: _stripped, ...rest } = approvalStep.approval;
                  approvalStep.approval = rest;
                }
                if (decisionOutcome === 'allowed-once') {
                  approvalStep.status = 'done';
                  approvalStep.title = 'Permission allowed';
                } else if (decisionOutcome === 'rejected') {
                  approvalStep.status = 'error';
                  approvalStep.title = 'Permission denied';
                } else {
                  approvalStep.status = 'error';
                  approvalStep.title = 'Permission cancelled';
                }
                if (!settled && cancelReason === null) {
                  traceStatus = waitingApprovalIds.size > 0 ? 'awaiting_approval' : 'running';
                  resetIdleWatchdog();
                  emitTrace(true, req.toolName);
                }
                resolveApproval(decisionOutcome);
              },
            };
            this.pendingApprovals.set(approvalId, pending);
            if (req.signal) {
              if (req.signal.aborted) {
                this.settlePendingApproval(pending, 'cancelled');
              } else {
                req.signal.addEventListener('abort', onAbort, { once: true });
              }
            }
          });
        };

        const onAbort = () => {
          if (isUserStopReason(request.signal.reason)) {
            beginCancelAndDrain('user-stop', 'tailagent-user-stop');
          } else {
            beginCancelAndDrain('human-takeover', 'tailagent-human-takeover');
          }
        };

        const turnControl: ActiveTurnControl = {
          roomId,
          sessionId,
          done: donePromise,
          stopByUser: () => beginCancelAndDrain('user-stop', 'tailagent-user-stop'),
          disposeCancel: () => beginCancelAndDrain('dispose', 'tailagent-dispose'),
          onApprovalRequested,
        };

        this.activeTurnsByRoom.set(roomId, turnControl);
        this.activeTurnsBySession.set(sessionId, turnControl);

        if (this.wakeTimeoutMs > 0) {
          maxTimer = setTimeout(() => {
            beginCancelAndDrain('max-timeout', 'tailagent-wake-timeout');
          }, this.wakeTimeoutMs);
          maxTimer.unref();
        }
        resetIdleWatchdog();

        const unsubscribeSession = this.ctx.on('session/event', (session, event) => {
          if (String(session.id) !== sessionId) return;

          if (event.type === 'turn/start') {
            const turn = typeof event.data.turn === 'number' ? event.data.turn : null;
            if (!sawTurnStart) {
              if (baselineTurn !== null && turn !== null && turn <= baselineTurn) {
                return;
              }
              sawTurnStart = true;
              expectedTurn = turn;
              if (cancelReason === null) {
                this.roomStates.set(roomId, { kind: 'running', expectedTurn, sawTurnStart: true });
                resetIdleWatchdog();
                emitTrace(true, 'thinking');
              }
            }
            return;
          }

          // Strict turn binding: ignore any event before our own turn/start or from a prior turn.
          if (!sawTurnStart) return;
          const eventTurn =
            typeof (event.data as { readonly turn?: unknown } | undefined)?.turn === 'number'
              ? (event.data as { readonly turn: number }).turn
              : null;
          if (expectedTurn !== null && eventTurn !== null && eventTurn !== expectedTurn) {
            return;
          }

          if (event.type === 'step/start') {
            resetIdleWatchdog();
            if (cancelReason === null) {
              const stepNum = typeof event.data.step === 'number' ? event.data.step : 1;
              if (stepNum > 1 && !activeThinkingStep) {
                openThinkingStep(Date.now());
                emitTrace(false, 'thinking');
              }
            }
            return;
          }

          if (event.type === 'tool/call') {
            resetIdleWatchdog();
            if (cancelReason === null) {
              const nowMs = Date.now();
              if (activeThinkingStep) {
                finishStep(activeThinkingStep, 'done', nowMs);
              }
              const toolName = typeof event.data.name === 'string' ? event.data.name.trim() : '';
              const callId = typeof event.data.callId === 'string' ? event.data.callId : undefined;
              const detail = toolName ? formatToolDetail(toolName, event.data.arguments) : undefined;
              stepSeq += 1;
              const step: MutableTraceStep = {
                id: callId ?? `tool_${stepSeq}`,
                kind: 'tool',
                title: toolName || 'tool',
                ...(detail !== undefined ? { detail } : {}),
                status: 'running',
                startedAt: nowMs,
              };
              steps.push(step);
              if (callId) {
                activeToolCalls.set(callId, { step, ...(detail !== undefined ? { command: detail } : {}) });
              }
              emitTrace(activeToolCalls.size === 1, toolName || 'tool');
            }
            return;
          }

          if (event.type === 'tool/result') {
            resetIdleWatchdog();
            if (cancelReason === null) {
              const nowMs = Date.now();
              const msgObj = isRecord(event.data.message) ? event.data.message : undefined;
              const toolCallId = typeof msgObj?.toolCallId === 'string' ? msgObj.toolCallId : undefined;
              const isErr = Boolean(msgObj?.isError) || Boolean(event.data.error);
              const tracked = toolCallId ? activeToolCalls.get(toolCallId) : undefined;
              const targetStep = tracked?.step ?? [...steps].reverse().find((s) => s.kind === 'tool' && s.status === 'running');
              if (targetStep) {
                finishStep(targetStep, isErr ? 'error' : 'done', nowMs);
                emitTrace(false);
              }
            }
            return;
          }

          if (event.type === 'assistant/message') {
            resetIdleWatchdog();
            if (cancelReason === null) {
              const nowMs = Date.now();
              const reasoning = extractReasoningText(event.data.message.content);
              if (reasoning) {
                const thinkStep = activeThinkingStep ?? openThinkingStep(nowMs);
                if (!thinkStep.detail) {
                  thinkStep.detail = formatReasoningPreview(reasoning);
                }
              }
              if (activeThinkingStep) {
                finishStep(activeThinkingStep, 'done', nowMs);
                emitTrace(false);
              }
              const text = extractText(event.data.message.content).trim();
              const hasToolCalls = event.data.message.content.some((b) => b.type === 'tool-call');
              if (text) {
                lastAssistantText = text;
                if (!hasToolCalls) {
                  lastFinalStepText = text;
                }
              }
            }
            return;
          }

          if (event.type === 'turn/end') {
            if (cancelReason !== null) {
              finish(outcomeForCancel(cancelReason));
              return;
            }
            const reason = event.data.reason;
            if (reason.kind === 'error') {
              finish({ kind: 'error', message: reason.error?.message || 'Unknown model error' });
              return;
            }
            if (reason.kind === 'aborted') {
              finish({ kind: 'aborted', reason: 'human-takeover' });
              return;
            }
            finish({ kind: 'completed', replyText: lastFinalStepText ?? lastAssistantText });
          }
        });

        const unsubscribeStream = this.ctx.on('agent/assistant-stream', ({ agent: streamAgent, frame }) => {
          if (String(streamAgent.id) !== sessionId) return;
          if (!sawTurnStart || cancelReason !== null) return;
          resetIdleWatchdog();
          if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta' && typeof frame.chunk.text === 'string') {
            const thinkStep = activeThinkingStep ?? openThinkingStep(Date.now());
            const combined = `${thinkStep.reasoningBuf ?? ''}${frame.chunk.text}`;
            thinkStep.reasoningBuf = combined.length > MAX_REASONING_BUFFER_CHARS
              ? combined.slice(combined.length - MAX_REASONING_BUFFER_CHARS)
              : combined;
            thinkStep.detail = formatReasoningPreview(thinkStep.reasoningBuf);
            emitTrace(false, 'thinking');
          }
        });

        request.signal.addEventListener('abort', onAbort, { once: true });

        try {
          agent.followup(
            createUserMessage({
              content: [{ type: 'text', text: promptText }],
              source: {
                kind: 'tailagent',
                roomId,
                chainId: request.chainId,
                hop: request.hop,
              },
            }),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.ctx.logger.warn('TailAgent failed to enqueue agent followup', {
            roomId,
            error: message,
          });
          finish({ kind: 'error', message });
        }
      });

      const finishedAt = Date.now();

      if (outcome.kind === 'completed') {
        if (this.disposed || request.signal.aborted || !outcome.replyText) return;
        closeRunningSteps('done', finishedAt);
        traceStatus = 'completed';
        const finalTrace = currentTrace(finishedAt, true);
        publishedFinalIdle = true;
        await this.node.postAgentReply({
          roomId,
          content: outcome.replyText,
          chainId: request.chainId,
          hop: request.triggerMessage.hop + 1,
          trace: finalTrace,
        });
        this.node.publishAgentStatus({ roomId, status: 'idle', startedAt });
        return;
      }

      if (outcome.kind === 'stopped') {
        closeRunningSteps('done', finishedAt);
        traceStatus = 'stopped';
        steps.push({
          id: 'notice_stopped',
          kind: 'notice',
          title: 'Stopped by user',
          status: 'done',
          startedAt: finishedAt,
          finishedAt,
          durationMs: 0,
        });
        publishedFinalIdle = true;
        this.node.publishAgentStatus({ roomId, status: 'idle', startedAt, trace: currentTrace(finishedAt) });
        if (!this.disposed) {
          await this.safePostRoomNotice(
            roomId,
            `@${agentHandle} stopped by user.`,
            request.chainId,
            request.triggerMessage.hop + 1,
          );
        }
        return;
      }

      if (outcome.kind === 'aborted') {
        return;
      }

      if (outcome.kind === 'timed_out') {
        closeRunningSteps('error', finishedAt);
        traceStatus = 'error';
        publishedFinalIdle = true;
        this.node.publishAgentStatus({ roomId, status: 'idle', startedAt, trace: currentTrace(finishedAt) });
        const elapsedMs = finishedAt - startedAt;
        const duration = formatTimeoutDuration(outcome.timeoutMs);
        this.ctx.logger.warn('TailAgent wake turn timed out', {
          roomId,
          agent: agentHandle,
          mode: outcome.mode,
          timeoutMs: outcome.timeoutMs,
          elapsedMs,
        });
        if (!this.disposed && !request.signal.aborted) {
          const notice = outcome.mode === 'idle'
            ? `@${agentHandle} timed out after ${duration} idle while processing — try narrowing the request.`
            : `@${agentHandle} timed out after ${duration} (max turn limit) while processing — try narrowing the request.`;
          await this.safePostRoomNotice(roomId, notice, request.chainId, request.triggerMessage.hop + 1);
        }
        return;
      }

      closeRunningSteps('error', finishedAt);
      traceStatus = 'error';
      publishedFinalIdle = true;
      this.node.publishAgentStatus({ roomId, status: 'idle', startedAt, trace: currentTrace(finishedAt) });
      const shortError = truncateError(outcome.message);
      this.ctx.logger.warn('TailAgent wake turn failed', {
        roomId,
        agent: agentHandle,
        error: shortError,
      });
      if (!this.disposed && !request.signal.aborted) {
        await this.safePostRoomNotice(
          roomId,
          `@${agentHandle} failed while processing: ${shortError}`,
          request.chainId,
          request.triggerMessage.hop + 1,
        );
      }
    } catch (err) {
      const finishedAt = Date.now();
      closeRunningSteps('error', finishedAt);
      traceStatus = 'error';
      publishedFinalIdle = true;
      this.node.publishAgentStatus({ roomId, status: 'idle', startedAt, trace: currentTrace(finishedAt) });
      const shortError = truncateError(err instanceof Error ? err.message : String(err));
      this.ctx.logger.warn('TailAgent wake handler threw unexpected error', {
        roomId,
        agent: agentHandle,
        error: shortError,
      });
      if (!this.disposed && !request.signal.aborted) {
        await this.safePostRoomNotice(
          roomId,
          `@${agentHandle} failed while processing: ${shortError}`,
          request.chainId,
          request.triggerMessage.hop + 1,
        );
      }
    } finally {
      clearTraceTimer();
      this.cancelPendingApprovalsForRoom(roomId);
      if (registeredSessionId) {
        const current = this.activeTurnsBySession.get(registeredSessionId);
        if (current && current.done === donePromise) {
          this.activeTurnsBySession.delete(registeredSessionId);
        }
      }
      const roomCtrl = this.activeTurnsByRoom.get(roomId);
      if (roomCtrl && roomCtrl.done === donePromise) {
        this.activeTurnsByRoom.delete(roomId);
      }
      this.roomStates.set(roomId, { kind: 'idle' });
      if (!publishedFinalIdle) {
        this.node.publishAgentStatus({ roomId, status: 'idle', startedAt });
      }
      resolveDone();
    }
  }

  private async safePostRoomNotice(
    roomId: RoomId,
    content: string,
    chainId: AgentWakeRequest['chainId'],
    hop: number,
  ): Promise<void> {
    try {
      await this.node.postRoomNotice({ roomId, content, chainId, hop });
    } catch (err) {
      this.ctx.logger.warn('TailAgent failed to post room notice', {
        roomId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async resolveCodingPresetId(presets: AgentPresetRegistryLike | undefined): Promise<string | undefined> {
    if (!presets) return undefined;
    const targetPreset = this.mouthPreset || this.agentPreset;
    try {
      return (await presets.resolve(targetPreset)).id;
    } catch (err) {
      this.ctx.logger.warn('TailAgent requested agentPreset unavailable, falling back to default', {
        requestedPreset: targetPreset,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        return (await presets.resolve(undefined)).id;
      } catch (fallbackErr) {
        this.ctx.logger.warn('TailAgent default agentPreset resolution failed', {
          error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        });
        return undefined;
      }
    }
  }

  private async resolveMouthModelSelection(): Promise<
    { readonly provider: string; readonly model: string; readonly reasoningEffort?: ReturnType<typeof brandString<import('@deepseek-ai/dsh-llm/types').ReasoningEffortId>> } | undefined
  > {
    const defaultModel = this.ctx.get('agentDefaultModel')?.currentSelection();
    const nodeSettings = typeof this.node.getNodeSettings === 'function'
      ? this.node.getNodeSettings()
      : undefined;
    const configuredModel = nodeSettings?.mouthModel?.trim() || this.mouthModel || '';
    const configuredProvider = nodeSettings?.mouthProvider?.trim() || this.mouthProvider || '';

    const llm = this.ctx.get('llm') as
      | {
          listProviders?: () => readonly { readonly id: string }[];
          listModels?: (provider: string) => Promise<readonly { readonly id: string }[]>;
        }
      | undefined;

    if (configuredModel) {
      const provider = configuredProvider || defaultModel?.provider || '';
      if (!provider) return defaultModel;
      if (llm && typeof llm.listProviders === 'function') {
        try {
          const registered = llm.listProviders().some((p) => p.id === provider);
          if (!registered) {
            this.ctx.logger.warn('TailAgent mouthProvider is not registered, falling back to default model', {
              mouthProvider: provider,
              mouthModel: configuredModel,
            });
            return defaultModel;
          }
        } catch {
          return defaultModel;
        }
      }
      return { provider, model: configuredModel };
    }

    // Automatic fast-model preference: only switch if default model looks like a slow reasoning model.
    if (
      defaultModel &&
      /(?:reasoner|r1|thinking)/i.test(defaultModel.model) &&
      llm &&
      typeof llm.listModels === 'function'
    ) {
      try {
        const models = await llm.listModels(defaultModel.provider);
        const fastCandidate =
          models.find((m) => m.id === 'deepseek-flash') ??
          models.find((m) => m.id === 'deepseek-chat');
        if (fastCandidate) {
          return { provider: defaultModel.provider, model: fastCandidate.id };
        }
      } catch {
        // Fall through to default model cleanly.
      }
    }

    return defaultModel;
  }

  private async applyMouthModelToHandle(handle: AgentHandle): Promise<void> {
    const selection = await this.resolveMouthModelSelection();
    if (!selection) return;
    const modelApi = handle.agent?.model as
      | {
          current?: () => { readonly provider?: string; readonly model?: string } | undefined;
          select?: (next: { readonly provider: string; readonly model: string }) => void;
        }
      | undefined;
    if (!modelApi || typeof modelApi.select !== 'function') return;
    const current = typeof modelApi.current === 'function' ? modelApi.current() : undefined;
    if (current && current.provider === selection.provider && current.model === selection.model) {
      return;
    }
    try {
      modelApi.select({ provider: selection.provider, model: selection.model });
    } catch (err) {
      this.ctx.logger.warn('TailAgent failed to apply session-level mouth model selection', {
        provider: selection.provider,
        model: selection.model,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async getOrCreateHandle(roomId: RoomId): Promise<AgentHandle> {
    const existing = this.handles.get(roomId);
    if (existing) return existing;

    const inflight = this.creating.get(roomId);
    if (inflight) return inflight;

    const sessionId = brandString<SessionId>(`${WAKE_SESSION_PREFIX}${roomId}`);
    const resolvedModel = await this.resolveMouthModelSelection();
    const agentOptions = resolvedModel
      ? {
          provider: resolvedModel.provider,
          model: resolvedModel.model,
          ...(resolvedModel.reasoningEffort ? { reasoningEffort: resolvedModel.reasoningEffort } : {}),
        }
      : undefined;

    const promise = (async () => {
      const presets = getOptionalAgentPresets(this.ctx);
      const resolvedPresetId = await this.resolveCodingPresetId(presets);

      const setup: AgentSetup = async (agentCtx) => {
        try {
          if (typeof installModelSelection === 'function') {
            installModelSelection(agentCtx);
          }
        } catch {
          // Optional helper when running under lightweight unit-test mocks.
        }
        if (presets && resolvedPresetId) {
          await presets.mount(agentCtx, resolvedPresetId);
        }
        agentCtx.get('tools')?.restrict({ deny: ['tailagent_room_send', 'ask_user_question'] });
        this.registerApprovalListener(agentCtx);
      };

      let handle: AgentHandle | undefined;
      if (typeof this.ctx.agents.resume === 'function') {
        try {
          handle = await this.ctx.agents.resume({
            resumeSessionId: sessionId,
            ...(agentOptions ? { agentOptions } : {}),
            setup,
          });
          this.ctx.logger.debug('TailAgent resumed persisted room session', {
            roomId,
            sessionId,
            agentPreset: resolvedPresetId ?? null,
          });
        } catch (err) {
          this.ctx.logger.debug('TailAgent could not resume room session, creating fresh session', {
            roomId,
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (!handle) {
        handle = await this.ctx.agents.create({
          sessionId,
          meta: {
            cwd: process.cwd(),
            ...(resolvedPresetId ? { agentPreset: resolvedPresetId } : {}),
          },
          ...(agentOptions ? { agentOptions } : {}),
          setup,
        });
      }

      this.handles.set(roomId, handle);
      this.creating.delete(roomId);
      return handle;
    })().catch((err) => {
      this.creating.delete(roomId);
      throw err;
    });

    this.creating.set(roomId, promise);
    return promise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const approval of [...this.pendingApprovals.values()]) {
      this.settlePendingApproval(approval, 'cancelled');
    }
    for (const ctrl of [...this.activeTurnsByRoom.values()]) {
      ctrl.disposeCancel();
    }
    this.activeTurnsByRoom.clear();
    this.activeTurnsBySession.clear();
    if (this.activeTurns.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeTurns]),
        delay(this.cancelDrainTimeoutMs),
      ]);
    }
    for (const dispose of this.approvalDisposers.splice(0)) {
      dispose();
    }
    const handles = [...this.handles.values()];
    this.handles.clear();
    this.creating.clear();
    this.roomStates.clear();
    await Promise.allSettled(handles.map((handle) => handle.dispose()));
  }
}
