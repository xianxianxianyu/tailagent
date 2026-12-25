import type { Context } from '@deepseek-ai/cordis';
import { installModelSelection, type AgentHandle, type AgentSetup } from '@deepseek-ai/dsh-agent';
import '@deepseek-ai/dsh-agent-default-model';
import { brandString } from '@deepseek-ai/dsh-brand';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tools';
import type { AgentWakeRequest, RoomId, TailAgentNode } from '@tailagent/core';
import { WAKE_SESSION_PREFIX } from './tools.ts';

export const DEFAULT_AGENT_PRESET = 'standard';
export const DEFAULT_WAKE_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_WAKE_TIMEOUT_MS = 300_000;
export const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS = 5_000;
const STATUS_PHASE_THROTTLE_MS = 1_500;
const MAX_ERROR_NOTICE_CHARS = 200;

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

function truncateError(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return 'unexpected error';
  return clean.length > MAX_ERROR_NOTICE_CHARS ? `${clean.slice(0, MAX_ERROR_NOTICE_CHARS - 1)}…` : clean;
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
      readonly reason: 'human-takeover' | 'idle-timeout' | 'max-timeout' | 'dispose';
    };

export interface DshAgentWakeBridgeOptions {
  readonly agentPreset?: string;
  readonly wakeIdleTimeoutMs?: number;
  readonly wakeTimeoutMs?: number;
  readonly cancelDrainTimeoutMs?: number;
}

type WakeTurnOutcome =
  | { readonly kind: 'completed'; readonly replyText: string | null }
  | { readonly kind: 'aborted'; readonly reason: 'human-takeover' | 'dispose' }
  | { readonly kind: 'timed_out'; readonly mode: 'idle' | 'max'; readonly timeoutMs: number }
  | { readonly kind: 'error'; readonly message: string };

export function formatWakePrompt(request: AgentWakeRequest): string {
  const selfHandle = request.targetAgent.handle;
  const agents = request.room.members
    .filter((m) => m.kind === 'agent')
    .map((m) => `@${m.handle}${m.memberId === request.targetAgent.memberId ? ' (you)' : ''}`)
    .join(', ');

  const lines = request.deltaMessages.map((msg) => {
    const tag = msg.senderKind === 'system' ? 'system' : `${msg.senderKind} @${msg.senderHandle}`;
    return `[seq=${msg.seq} hop=${msg.hop}/${msg.maxHops}] ${tag}: ${msg.content}`;
  });

  return [
    `[TailAgent Room: ${request.room.name} | id=${request.room.roomId} | hop=${request.hop}/${request.maxHops}]`,
    `You are @${selfHandle} (Agent).`,
    `Agents in room: ${agents}`,
    'Unread delta messages since your last turn:',
    ...lines,
    '',
    'Instructions:',
    `- Reply directly with your final assistant message text — TailAgent automatically posts your final reply to the room as @${selfHandle} (Agent).`,
    '- Do NOT call `tailagent_room_send` (it is disabled inside wake sessions because it posts as the human user). Use `tailagent_room_read` only if you need older history.',
    `- Do NOT @mention your own handle (@${selfHandle}). Only include another agent's @handle if you intentionally want to wake them for the next turn; omit @mentions to conclude cleanly.`,
  ].join('\n');
}

export class DshAgentWakeBridge {
  private readonly ctx: Context;
  private readonly node: TailAgentNode;
  private readonly agentPreset: string;
  private readonly wakeIdleTimeoutMs: number;
  private readonly wakeTimeoutMs: number;
  private readonly cancelDrainTimeoutMs: number;
  private readonly handles = new Map<RoomId, AgentHandle>();
  private readonly creating = new Map<RoomId, Promise<AgentHandle>>();
  private readonly roomStates = new Map<RoomId, RoomWakeLifecycleState>();
  private readonly activeCancels = new Map<RoomId, () => void>();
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
      this.wakeIdleTimeoutMs = Math.min(DEFAULT_WAKE_IDLE_TIMEOUT_MS, optionsOrTimeout);
      this.wakeTimeoutMs = optionsOrTimeout;
      this.cancelDrainTimeoutMs = DEFAULT_CANCEL_DRAIN_TIMEOUT_MS;
    } else {
      const opts = optionsOrTimeout ?? {};
      this.agentPreset = opts.agentPreset?.trim() || DEFAULT_AGENT_PRESET;
      this.wakeIdleTimeoutMs = opts.wakeIdleTimeoutMs ?? DEFAULT_WAKE_IDLE_TIMEOUT_MS;
      this.wakeTimeoutMs = opts.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
      this.cancelDrainTimeoutMs = opts.cancelDrainTimeoutMs ?? DEFAULT_CANCEL_DRAIN_TIMEOUT_MS;
    }
  }

  getRoomState(roomId: RoomId): RoomWakeLifecycleState {
    return this.roomStates.get(roomId) ?? { kind: 'idle' };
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
    this.node.publishAgentStatus({ roomId, status: 'working', startedAt });

    try {
      const handle = await this.getOrCreateHandle(roomId);
      if (this.disposed || request.signal.aborted) return;

      const agent = handle.agent;
      const sessionId = agent.id;
      const promptText = formatWakePrompt(request);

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
        let cancelReason: 'human-takeover' | 'idle-timeout' | 'max-timeout' | 'dispose' | null = null;
        let idleTimer: NodeJS.Timeout | undefined;
        let maxTimer: NodeJS.Timeout | undefined;
        let drainTimer: NodeJS.Timeout | undefined;
        let lastPhaseSent = '';
        let lastPhaseAt = 0;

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

        const outcomeForCancel = (reason: 'human-takeover' | 'idle-timeout' | 'max-timeout' | 'dispose'): WakeTurnOutcome => {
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
          if (this.activeCancels.get(roomId) === disposeCancel) {
            this.activeCancels.delete(roomId);
          }
          request.signal.removeEventListener('abort', onAbort);
          unsubscribeSession();
          unsubscribeStream();
          resolve(value);
        };

        const beginCancelAndDrain = (
          reason: 'human-takeover' | 'idle-timeout' | 'max-timeout' | 'dispose',
          hookReason: string,
        ) => {
          if (settled || cancelReason !== null) return;
          cancelReason = reason;
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
          if (maxTimer) {
            clearTimeout(maxTimer);
            maxTimer = undefined;
          }
          this.roomStates.set(roomId, { kind: 'cancel_draining', expectedTurn, reason });
          try {
            agent.cancel({ kind: 'hook', reason: hookReason });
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

        const resetIdleWatchdog = () => {
          if (settled || cancelReason !== null) return;
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            beginCancelAndDrain('idle-timeout', 'tailagent-wake-idle-timeout');
          }, this.wakeIdleTimeoutMs);
          idleTimer.unref();
        };

        const onAbort = () => {
          beginCancelAndDrain('human-takeover', 'tailagent-human-takeover');
        };

        const disposeCancel = () => {
          beginCancelAndDrain('dispose', 'tailagent-dispose');
        };

        this.activeCancels.set(roomId, disposeCancel);

        maxTimer = setTimeout(() => {
          beginCancelAndDrain('max-timeout', 'tailagent-wake-timeout');
        }, this.wakeTimeoutMs);
        maxTimer.unref();
        resetIdleWatchdog();

        const unsubscribeSession = this.ctx.on('session/event', (session, event) => {
          if (session.id !== sessionId) return;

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

          if (event.type === 'step/start' || event.type === 'tool/result') {
            resetIdleWatchdog();
            return;
          }

          if (event.type === 'tool/call') {
            resetIdleWatchdog();
            if (cancelReason === null) {
              const toolName = typeof event.data.name === 'string' ? event.data.name.trim() : '';
              const nowMs = Date.now();
              if (toolName && (toolName !== lastPhaseSent || nowMs - lastPhaseAt >= STATUS_PHASE_THROTTLE_MS)) {
                lastPhaseSent = toolName;
                lastPhaseAt = nowMs;
                this.node.publishAgentStatus({
                  roomId,
                  status: 'working',
                  startedAt,
                  phase: toolName,
                });
              }
            }
            return;
          }

          if (event.type === 'assistant/message') {
            resetIdleWatchdog();
            if (cancelReason === null) {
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

        const unsubscribeStream = this.ctx.on('agent/assistant-stream', ({ agent: streamAgent }) => {
          if (streamAgent.id !== sessionId) return;
          if (!sawTurnStart || cancelReason !== null) return;
          resetIdleWatchdog();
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

      if (outcome.kind === 'completed') {
        if (this.disposed || request.signal.aborted || !outcome.replyText) return;
        await this.node.postAgentReply({
          roomId,
          content: outcome.replyText,
          chainId: request.chainId,
          hop: request.triggerMessage.hop + 1,
        });
        return;
      }

      if (outcome.kind === 'aborted') {
        return;
      }

      if (outcome.kind === 'timed_out') {
        const elapsedMs = Date.now() - startedAt;
        const duration = formatTimeoutDuration(outcome.timeoutMs);
        this.ctx.logger.warn('TailAgent wake turn timed out', {
          roomId,
          agent: request.targetAgent.handle,
          mode: outcome.mode,
          timeoutMs: outcome.timeoutMs,
          elapsedMs,
        });
        if (!this.disposed && !request.signal.aborted) {
          const notice = outcome.mode === 'idle'
            ? `@${request.targetAgent.handle} timed out after ${duration} idle while processing — try narrowing the request.`
            : `@${request.targetAgent.handle} timed out after ${duration} (max turn limit) while processing — try narrowing the request.`;
          await this.safePostRoomNotice(roomId, notice, request.chainId, request.triggerMessage.hop + 1);
        }
        return;
      }

      const shortError = truncateError(outcome.message);
      this.ctx.logger.warn('TailAgent wake turn failed', {
        roomId,
        agent: request.targetAgent.handle,
        error: shortError,
      });
      if (!this.disposed && !request.signal.aborted) {
        await this.safePostRoomNotice(
          roomId,
          `@${request.targetAgent.handle} failed while processing: ${shortError}`,
          request.chainId,
          request.triggerMessage.hop + 1,
        );
      }
    } catch (err) {
      const shortError = truncateError(err instanceof Error ? err.message : String(err));
      this.ctx.logger.warn('TailAgent wake handler threw unexpected error', {
        roomId,
        agent: request.targetAgent.handle,
        error: shortError,
      });
      if (!this.disposed && !request.signal.aborted) {
        await this.safePostRoomNotice(
          roomId,
          `@${request.targetAgent.handle} failed while processing: ${shortError}`,
          request.chainId,
          request.triggerMessage.hop + 1,
        );
      }
    } finally {
      this.roomStates.set(roomId, { kind: 'idle' });
      this.node.publishAgentStatus({ roomId, status: 'idle', startedAt });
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
    try {
      return (await presets.resolve(this.agentPreset)).id;
    } catch (err) {
      this.ctx.logger.warn('TailAgent requested agentPreset unavailable, falling back to default', {
        requestedPreset: this.agentPreset,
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

  private async getOrCreateHandle(roomId: RoomId): Promise<AgentHandle> {
    const existing = this.handles.get(roomId);
    if (existing) return existing;

    const inflight = this.creating.get(roomId);
    if (inflight) return inflight;

    const sessionId = brandString<SessionId>(`${WAKE_SESSION_PREFIX}${roomId}`);
    const defaultModel = this.ctx.get('agentDefaultModel')?.currentSelection();
    const agentOptions = defaultModel
      ? {
          provider: defaultModel.provider,
          model: defaultModel.model,
          ...(defaultModel.reasoningEffort ? { reasoningEffort: defaultModel.reasoningEffort } : {}),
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
        agentCtx.get('tools')?.restrict({ deny: ['tailagent_room_send'] });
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
    for (const cancel of [...this.activeCancels.values()]) {
      cancel();
    }
    this.activeCancels.clear();
    if (this.activeTurns.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeTurns]),
        delay(this.cancelDrainTimeoutMs),
      ]);
    }
    const handles = [...this.handles.values()];
    this.handles.clear();
    this.creating.clear();
    this.roomStates.clear();
    await Promise.allSettled(handles.map((handle) => handle.dispose()));
  }
}
