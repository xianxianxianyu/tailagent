import { randomBytes } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { installModelSelection, type AgentHandle, type AgentSetup } from '@deepseek-ai/dsh-agent';
import { brandString } from '@deepseek-ai/dsh-brand';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { DshHandExecutor } from '@tailagent/core';

const HAND_SESSION_PREFIX = 'tailagent-hand-';

function extractText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/**
 * Cordis adapter connecting `DshHandRunner` to local in-process `ctx.agents`,
 * enabling nodes without `agy` installed (or configured with `handCli: 'dsh'`)
 * to execute tasks with the exact same `HandRunner` contract.
 */
export function createCordisDshHandExecutor(agentCtx: Context): DshHandExecutor {
  const activeHandles = new Map<string, AgentHandle>();

  return {
    async runTurn(request) {
      const convId = request.externalConvId?.trim() || `${HAND_SESSION_PREFIX}${randomBytes(8).toString('base64url')}`;
      const sessionId = brandString<SessionId>(convId);
      request.onEvent({
        kind: 'init',
        externalConvId: convId,
        pid: process.pid,
        model: request.model,
        cwd: request.workspacePath,
      });

      const setup: AgentSetup = async (subCtx) => {
        try {
          if (typeof installModelSelection === 'function') {
            installModelSelection(subCtx);
          }
        } catch {
          // Optional helper under lightweight test mocks.
        }
        const tools = subCtx.get('tools');
        if (request.readOnly && tools && typeof tools.restrict === 'function') {
          tools.restrict({
            deny: ['write_file', 'edit_file', 'delete_file', 'run_command', 'bash', 'pwsh', 'tailagent_room_send', 'ask_user_question'],
          });
        } else if (tools && typeof tools.restrict === 'function') {
          tools.restrict({ deny: ['tailagent_room_send', 'ask_user_question'] });
        }
      };

      let handle: AgentHandle | undefined;
      if (request.externalConvId && typeof agentCtx.agents.resume === 'function') {
        try {
          handle = await agentCtx.agents.resume({
            resumeSessionId: sessionId,
            setup,
          });
        } catch {
          handle = undefined;
        }
      }
      if (!handle) {
        handle = await agentCtx.agents.create({
          sessionId,
          meta: { cwd: request.workspacePath },
          setup,
        });
      }

      activeHandles.set(request.handSessionId, handle);
      let replyText = '';
      let aborted = false;
      let toolStepIdx = 0;
      const activeToolNames = new Map<string, string>();
      const summarizeToolArgs = (rawArgs: unknown): string | undefined => {
        if (typeof rawArgs === 'string') {
          const clean = rawArgs.replace(/\s+/g, ' ').trim();
          return clean ? (clean.length > 110 ? `${clean.slice(0, 109)}…` : clean) : undefined;
        }
        if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
          const rec = rawArgs as Record<string, unknown>;
          for (const key of ['command', 'CommandLine', 'path', 'Path', 'file_path', 'query']) {
            if (typeof rec[key] === 'string' && rec[key].trim()) {
              const clean = rec[key].replace(/\s+/g, ' ').trim();
              return clean.length > 110 ? `${clean.slice(0, 109)}…` : clean;
            }
          }
        }
        return undefined;
      };
      const onAbort = () => {
        aborted = true;
        try {
          handle?.agent.cancel({ kind: 'user' });
        } catch {
          // Ignore cancel race.
        }
      };
      request.signal.addEventListener('abort', onAbort, { once: true });

      try {
        request.onEvent({ kind: 'thinking' });
        const baselineTurn = agentCtx.agents.turnBoundaryOf?.(handle.agent.session)?.lastTurn ?? null;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let sawTurnStart = false;
          let expectedTurn: number | null = null;
          let unsub = () => {};
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            unsub();
            if (err) reject(err);
            else resolve();
          };

          unsub = agentCtx.on('session/event', (session, event) => {
            if (String(session.id) !== convId) return;
            if (event.type === 'turn/start') {
              const turn = typeof event.data.turn === 'number' ? event.data.turn : null;
              if (!sawTurnStart && (baselineTurn === null || (turn !== null && turn > baselineTurn))) {
                sawTurnStart = true;
                expectedTurn = turn;
              }
              return;
            }
            if (!sawTurnStart) return;
            const eventTurn =
              typeof (event.data as { readonly turn?: unknown } | undefined)?.turn === 'number'
                ? (event.data as { readonly turn: number }).turn
                : null;
            if (expectedTurn !== null && eventTurn !== null && eventTurn !== expectedTurn) return;

            if (event.type === 'step/start') {
              request.onEvent({ kind: 'thinking' });
              return;
            }
            if (event.type === 'tool/call') {
              toolStepIdx += 1;
              const toolName = typeof event.data.name === 'string' ? event.data.name.trim() || 'tool' : 'tool';
              const callId = typeof event.data.callId === 'string' ? event.data.callId : undefined;
              if (callId) activeToolNames.set(callId, toolName);
              const detail = summarizeToolArgs(event.data.arguments);
              request.onEvent({
                kind: 'tool_call',
                stepIndex: toolStepIdx,
                toolName,
                ...(detail !== undefined ? { detail } : {}),
              });
              return;
            }
            if (event.type === 'tool/result') {
              const rawToolCallId = event.data.message && typeof event.data.message === 'object' && 'toolCallId' in event.data.message
                ? event.data.message.toolCallId
                : undefined;
              const toolCallId = typeof rawToolCallId === 'string' ? rawToolCallId : undefined;
              const toolName = (toolCallId ? activeToolNames.get(toolCallId) : undefined) ?? 'tool';
              if (toolCallId) activeToolNames.delete(toolCallId);
              const rawIsError = event.data.message && typeof event.data.message === 'object' && 'isError' in event.data.message
                ? event.data.message.isError
                : false;
              const isErr = Boolean(rawIsError) || Boolean(event.data.error);
              const errMsg = event.data.error
                ? (event.data.error instanceof Error ? event.data.error.message : String(event.data.error))
                : undefined;
              request.onEvent({
                kind: 'tool_result',
                stepIndex: Math.max(1, toolStepIdx),
                toolName,
                ok: !isErr,
                ...(errMsg ? { errorMessage: errMsg } : {}),
              });
              return;
            }
            if (event.type === 'assistant/message') {
              const txt = extractText(event.data.message.content).trim();
              if (txt) {
                replyText = txt;
                request.onEvent({ kind: 'text_delta', stepIndex: 1, text: txt });
              }
              return;
            }
            if (event.type === 'turn/end') {
              if (event.data.reason.kind === 'error') {
                finish(new Error(event.data.reason.error?.message || 'DSH Hand model error'));
                return;
              }
              finish();
            }
          });

          if (aborted) {
            finish();
            return;
          }

          const message = createUserMessage({
            content: [{ type: 'text', text: request.prompt }],
            source: { kind: 'user' },
          });
          try {
            handle!.agent.followup(message);
          } catch (err) {
            finish(err);
          }
        });

        if (aborted) {
          return { status: 'stopped', externalConvId: convId, replyText };
        }
        request.onEvent({
          kind: 'result',
          status: 'SUCCESS',
          response: replyText,
          numTurns: 1,
        });
        return {
          status: 'completed',
          externalConvId: convId,
          replyText,
          numTurns: 1,
        };
      } catch (err) {
        if (aborted) {
          return { status: 'stopped', externalConvId: convId, replyText };
        }
        return {
          status: 'error',
          externalConvId: convId,
          replyText,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      } finally {
        request.signal.removeEventListener('abort', onAbort);
        if (activeHandles.get(request.handSessionId) === handle) {
          activeHandles.delete(request.handSessionId);
        }
      }
    },

    async stop(handSessionId) {
      const handle = activeHandles.get(handSessionId);
      if (handle) {
        try {
          handle.agent.cancel({ kind: 'user' });
        } catch {
          // Ignore cancel error.
        }
      }
    },

    async dispose() {
      const handles = [...activeHandles.values()];
      activeHandles.clear();
      await Promise.allSettled(handles.map((h) => h.dispose()));
    },
  };
}
