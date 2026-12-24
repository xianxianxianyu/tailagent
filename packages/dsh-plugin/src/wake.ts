import type { Context } from '@deepseek-ai/cordis';
import type { AgentHandle } from '@deepseek-ai/dsh-agent';
import '@deepseek-ai/dsh-agent-default-model';
import { brandString } from '@deepseek-ai/dsh-brand';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { AgentWakeRequest, RoomId, TailAgentNode } from '@tailagent/core';

function extractText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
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

function formatWakePrompt(request: AgentWakeRequest): string {
  const agents = request.room.members
    .filter((m) => m.kind === 'agent')
    .map((m) => `@${m.handle}${m.peerId === request.targetAgent.peerId ? ' (you)' : ''}`)
    .join(', ');

  const lines = request.deltaMessages.map((msg) => {
    const tag = msg.senderKind === 'system' ? 'system' : `${msg.senderKind} @${msg.senderHandle}`;
    return `[seq=${msg.seq} hop=${msg.hop}/${msg.maxHops}] ${tag}: ${msg.content}`;
  });

  return [
    `[TailAgent Room: ${request.room.name} | id=${request.room.roomId} | hop=${request.hop}/${request.maxHops}]`,
    `Agents in room: ${agents}`,
    'Unread delta messages since your last turn:',
    ...lines,
    '',
    'Instructions: Reply concisely to the room. Only include another agent\'s @handle if you explicitly want to wake them for the next turn; omit @mentions to conclude cleanly.',
  ].join('\n');
}

export class DshAgentWakeBridge {
  private readonly ctx: Context;
  private readonly node: TailAgentNode;
  private readonly wakeTimeoutMs: number;
  private readonly handles = new Map<RoomId, AgentHandle>();
  private readonly creating = new Map<RoomId, Promise<AgentHandle>>();
  private disposed = false;

  constructor(ctx: Context, node: TailAgentNode, wakeTimeoutMs = 120_000) {
    this.ctx = ctx;
    this.node = node;
    this.wakeTimeoutMs = wakeTimeoutMs;
  }

  async handleWake(request: AgentWakeRequest): Promise<void> {
    if (this.disposed || request.signal.aborted) return;

    const handle = await this.getOrCreateHandle(request.room.roomId);
    if (this.disposed || request.signal.aborted) return;

    const agent = handle.agent;
    const sessionId = agent.id;
    const promptText = formatWakePrompt(request);

    const replyChunks: string[] = [];
    const replyText = await new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        request.signal.removeEventListener('abort', onAbort);
        unsubscribe();
        resolve(value);
      };

      const onAbort = () => {
        try {
          agent.cancel({ kind: 'hook', reason: 'tailagent-human-takeover' });
        } catch {
          // Ignore cancellation race on disposed agent.
        }
        finish(null);
      };

      const timeout = setTimeout(() => {
        try {
          agent.cancel({ kind: 'hook', reason: 'tailagent-wake-timeout' });
        } catch {
          // Ignore timeout race.
        }
        finish(replyChunks.length > 0 ? replyChunks.join('\n').trim() : null);
      }, this.wakeTimeoutMs);
      timeout.unref();

      const unsubscribe = this.ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return;
        if (event.type === 'assistant/message') {
          const text = extractText(event.data.message.content).trim();
          if (text) replyChunks.push(text);
          return;
        }
        if (event.type === 'turn/end') {
          finish(replyChunks.join('\n').trim() || null);
        }
      });

      request.signal.addEventListener('abort', onAbort, { once: true });

      try {
        agent.followup(
          createUserMessage({
            content: [{ type: 'text', text: promptText }],
            source: {
              kind: 'tailagent',
              roomId: request.room.roomId,
              chainId: request.chainId,
              hop: request.hop,
            },
          }),
        );
      } catch (err) {
        this.ctx.logger.warn('TailAgent failed to enqueue agent followup', {
          roomId: request.room.roomId,
          error: err instanceof Error ? err.message : String(err),
        });
        finish(null);
      }
    });

    if (this.disposed || request.signal.aborted || !replyText) return;

    await this.node.postAgentReply({
      roomId: request.room.roomId,
      content: replyText,
      chainId: request.chainId,
      hop: request.triggerMessage.hop + 1,
    });
  }

  private async getOrCreateHandle(roomId: RoomId): Promise<AgentHandle> {
    const existing = this.handles.get(roomId);
    if (existing) return existing;

    const inflight = this.creating.get(roomId);
    if (inflight) return inflight;

    const sessionId = brandString<SessionId>(`tailagent-${roomId}`);
    const defaultModel = this.ctx.get('agentDefaultModel')?.currentSelection();
    const promise = this.ctx.agents
      .create({
        sessionId,
        meta: { cwd: process.cwd() },
        ...(defaultModel
          ? {
              agentOptions: {
                provider: defaultModel.provider,
                model: defaultModel.model,
                ...(defaultModel.reasoningEffort ? { reasoningEffort: defaultModel.reasoningEffort } : {}),
              },
            }
          : {}),
      })
      .then((handle) => {
        this.handles.set(roomId, handle);
        this.creating.delete(roomId);
        return handle;
      })
      .catch((err) => {
        this.creating.delete(roomId);
        throw err;
      });

    this.creating.set(roomId, promise);
    return promise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const handles = [...this.handles.values()];
    this.handles.clear();
    this.creating.clear();
    await Promise.allSettled(handles.map((handle) => handle.dispose()));
  }
}
