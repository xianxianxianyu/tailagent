import {
  sanitizeAgentExecutionTrace,
  type AgentExecutionTrace,
  type AgentTraceStatus,
  type AgentTraceStep,
  type MemberId,
  type RoomId,
} from '../types.ts';
import type { HandEvent } from './runner.ts';

export const HAND_TRACE_THROTTLE_MS = 200;

interface MutableStep {
  id: string;
  kind: AgentTraceStep['kind'];
  title: string;
  detail?: string;
  status: AgentTraceStep['status'];
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface TaskTracePublisher {
  publishWorking(input: {
    readonly roomId: RoomId;
    readonly startedAt: number;
    readonly phase: string;
    readonly trace: AgentExecutionTrace;
  }): void;
  publishIdle(input: {
    readonly roomId: RoomId;
    readonly startedAt: number;
    readonly trace?: AgentExecutionTrace;
  }): void;
}

/**
 * Throttled (200ms) adapter mapping Brain preflight + normalized `HandEvent`s into
 * TailAgent's existing `AgentExecutionTrace` format consumed by `ChainOfThoughtCard`.
 */
export class TaskTraceRecorder {
  private readonly roomId: RoomId;
  private readonly agentMemberId: MemberId;
  private readonly agentHandle: string;
  private readonly agentDisplayName: string;
  private readonly publisher: TaskTracePublisher;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly throttleMs: number;

  private readonly steps: MutableStep[] = [];
  private readonly toolSteps = new Map<number, MutableStep>();
  private traceStatus: AgentTraceStatus = 'running';
  private phase: string;
  private lastEmitAt = 0;
  private pendingTimer: NodeJS.Timeout | undefined;
  private finished = false;
  private seq = 0;

  constructor(options: {
    readonly roomId: RoomId;
    readonly agentMemberId: MemberId;
    readonly agentHandle: string;
    readonly agentDisplayName: string;
    readonly initialPhase: string;
    readonly publisher: TaskTracePublisher;
    readonly now?: () => number;
    readonly throttleMs?: number;
  }) {
    this.roomId = options.roomId;
    this.agentMemberId = options.agentMemberId;
    this.agentHandle = options.agentHandle;
    this.agentDisplayName = options.agentDisplayName;
    this.phase = options.initialPhase;
    this.publisher = options.publisher;
    this.now = options.now ?? Date.now;
    this.throttleMs = options.throttleMs ?? HAND_TRACE_THROTTLE_MS;
    this.startedAt = this.now();
  }

  get startedAtMs(): number {
    return this.startedAt;
  }

  private clearTimer(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = undefined;
    }
  }

  private buildTrace(finishedAt?: number, forPersistence?: boolean): AgentExecutionTrace {
    return sanitizeAgentExecutionTrace(
      {
        status: this.traceStatus,
        startedAt: this.startedAt,
        ...(finishedAt !== undefined ? { finishedAt } : {}),
        agentMemberId: this.agentMemberId,
        agentHandle: this.agentHandle,
        agentDisplayName: this.agentDisplayName,
        steps: this.steps.map((s) => ({
          id: s.id,
          kind: s.kind,
          title: s.title,
          ...(s.detail !== undefined ? { detail: s.detail } : {}),
          status: s.status,
          startedAt: s.startedAt,
          ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
          ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
        })),
      },
      forPersistence ? { forPersistence: true } : undefined,
    );
  }

  private emit(immediate: boolean): void {
    if (this.finished) return;
    const push = () => {
      this.clearTimer();
      if (this.finished) return;
      this.lastEmitAt = this.now();
      this.publisher.publishWorking({
        roomId: this.roomId,
        startedAt: this.startedAt,
        phase: this.phase,
        trace: this.buildTrace(),
      });
    };

    if (immediate) {
      push();
      return;
    }
    const elapsed = this.now() - this.lastEmitAt;
    if (elapsed >= this.throttleMs) {
      push();
      return;
    }
    if (!this.pendingTimer) {
      this.pendingTimer = setTimeout(push, Math.max(10, this.throttleMs - elapsed));
      this.pendingTimer.unref();
    }
  }

  private closeOpenSteps(status: 'done' | 'error', nowMs: number): void {
    for (const step of this.steps) {
      if (step.status === 'running' || step.status === 'waiting') {
        step.status = status;
        step.finishedAt = nowMs;
        step.durationMs = Math.max(0, nowMs - step.startedAt);
      }
    }
    this.toolSteps.clear();
  }

  setPhase(phase: string, immediate = true): void {
    this.phase = phase;
    this.emit(immediate);
  }

  addNotice(title: string, detail?: string, isError = false, immediate = true): void {
    const nowMs = this.now();
    this.seq += 1;
    this.steps.push({
      id: `notice_${this.seq}`,
      kind: 'notice',
      title,
      ...(detail !== undefined ? { detail } : {}),
      status: isError ? 'error' : 'done',
      startedAt: nowMs,
      finishedAt: nowMs,
      durationMs: 0,
    });
    this.emit(immediate);
  }

  openThinking(title: string, detail?: string): string {
    const nowMs = this.now();
    this.seq += 1;
    const id = `think_${this.seq}`;
    this.steps.push({
      id,
      kind: 'thinking',
      title,
      ...(detail !== undefined ? { detail } : {}),
      status: 'running',
      startedAt: nowMs,
    });
    this.emit(true);
    return id;
  }

  finishStep(id: string, status: 'done' | 'error', detail?: string): void {
    const nowMs = this.now();
    const step = this.steps.find((s) => s.id === id);
    if (!step) return;
    step.status = status;
    step.finishedAt = nowMs;
    step.durationMs = Math.max(0, nowMs - step.startedAt);
    if (detail !== undefined) step.detail = detail;
    this.emit(false);
  }

  recordHandEvent(event: HandEvent): void {
    const nowMs = this.now();
    switch (event.kind) {
      case 'init': {
        this.seq += 1;
        const shortConv = event.externalConvId ? event.externalConvId.slice(0, 8) : 'new';
        this.steps.push({
          id: `init_${this.seq}`,
          kind: 'notice',
          title: `Session ready (${shortConv})`,
          ...(event.model ? { detail: `${event.model}${event.cwd ? ` · ${event.cwd}` : ''}` } : {}),
          status: 'done',
          startedAt: nowMs,
          finishedAt: nowMs,
          durationMs: 0,
        });
        this.emit(true);
        break;
      }

      case 'thinking': {
        const durationMs = event.durationMs ?? 0;
        if (durationMs > 0 || event.usage?.thinkingTokens) {
          this.seq += 1;
          const detailParts: string[] = [];
          if (event.usage?.thinkingTokens) detailParts.push(`thinking: ${event.usage.thinkingTokens} tok`);
          if (event.usage?.cacheReadTokens) detailParts.push(`cache: ${event.usage.cacheReadTokens} tok`);
          this.steps.push({
            id: `think_${this.seq}`,
            kind: 'thinking',
            title: 'Thinking',
            ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
            status: 'done',
            startedAt: Math.max(this.startedAt, nowMs - durationMs),
            finishedAt: nowMs,
            durationMs,
          });
          this.emit(false);
        }
        break;
      }

      case 'tool_call': {
        this.seq += 1;
        const step: MutableStep = {
          id: `tool_${event.stepIndex}_${this.seq}`,
          kind: 'tool',
          title: event.toolName,
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          status: 'running',
          startedAt: nowMs,
        };
        this.steps.push(step);
        this.toolSteps.set(event.stepIndex, step);
        this.emit(this.toolSteps.size === 1);
        break;
      }

      case 'tool_result': {
        const existing = this.toolSteps.get(event.stepIndex);
        this.toolSteps.delete(event.stepIndex);
        if (existing) {
          existing.status = event.ok ? 'done' : 'error';
          existing.finishedAt = nowMs;
          existing.durationMs = event.durationMs ?? Math.max(0, nowMs - existing.startedAt);
          if (!event.ok && event.errorMessage) {
            existing.detail = existing.detail ? `${existing.detail} — ${event.errorMessage}` : event.errorMessage;
          }
          this.emit(false);
        }
        break;
      }

      case 'notice': {
        this.addNotice(event.title, event.detail, event.isError === true, true);
        break;
      }

      case 'text_delta':
      case 'result':
        break;
    }
  }

  complete(status: 'completed' | 'stopped' | 'error'): AgentExecutionTrace {
    const nowMs = this.now();
    this.clearTimer();
    this.finished = true;
    this.closeOpenSteps(status === 'error' ? 'error' : 'done', nowMs);
    this.traceStatus = status;
    if (status === 'stopped') {
      this.seq += 1;
      this.steps.push({
        id: `stopped_${this.seq}`,
        kind: 'notice',
        title: 'Stopped by user',
        status: 'done',
        startedAt: nowMs,
        finishedAt: nowMs,
        durationMs: 0,
      });
    }
    const persisted = this.buildTrace(nowMs, true);
    const liveFinal = this.buildTrace(nowMs, false);
    this.publisher.publishIdle({
      roomId: this.roomId,
      startedAt: this.startedAt,
      ...(status === 'completed' ? {} : { trace: liveFinal }),
    });
    return persisted;
  }
}
