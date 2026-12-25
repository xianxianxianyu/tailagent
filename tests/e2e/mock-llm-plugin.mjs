import { appendFileSync } from 'node:fs';

function extractLastTurnContext(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let turnStart = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i];
    if (msg && msg.role === 'assistant') {
      const hasToolCall = Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'tool-call');
      if (!hasToolCall) {
        turnStart = i + 1;
        break;
      }
    }
  }
  const currentTurn = list.slice(turnStart);
  const promptText = currentTurn
    .filter((m) => m && m.role === 'user' && Array.isArray(m.content))
    .flatMap((m) => m.content.map((b) => (b && b.type === 'text' ? b.text : '')))
    .join('\n');
  const toolResults = currentTurn.filter((m) => m && m.role === 'tool');
  return { promptText, toolResults };
}

function readToolResultText(msg) {
  if (!msg || !Array.isArray(msg.content)) return '';
  return msg.content
    .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('\n');
}

function makeMockAdapter() {
  const adapter = {
    providerInfo(provider) {
      return {
        id: provider,
        name: 'TailAgent E2E Mock',
      };
    },
    providerRetryPolicy() {
      return undefined;
    },
    imageRequestPricing() {
      return undefined;
    },
    imageRequestTarget(_provider, _model, image) {
      return { image };
    },
    async listModels() {
      return [{
        provider: 'tailagent-e2e-mock',
        id: 'mock-echo',
        name: 'Mock Echo',
        inputModalities: ['text'],
      }];
    },
    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: 'Mock Echo',
        inputModalities: ['text'],
        context: { contextWindow: 32000 },
        defaultMaxTokens: 512,
      };
    },
    async prepareCall(provider, model) {
      const resolved = await adapter.resolveModel(provider, model);
      return {
        model: resolved,
        stream: (options) => adapter.stream(options),
      };
    },
    async *stream(options) {
      const logPath = process.env.TAILAGENT_MOCK_LLM_LOG;
      const handle = process.env.TAILAGENT_AGENT_HANDLE || 'agent';
      const delayMs = Number(process.env.TAILAGENT_MOCK_LLM_DELAY_MS || '0');
      const { promptText, toolResults } = extractLastTurnContext(options.messages);
      const toolNames = Array.isArray(options.tools)
        ? options.tools.map((t) => (t && typeof t.name === 'string' ? t.name : '')).filter(Boolean)
        : [];
      const roomMatch = /id=(rm_[A-Za-z0-9_-]+)/.exec(promptText);
      const roomId = roomMatch ? roomMatch[1] : '';

      if (logPath && toolResults.length === 0) {
        appendFileSync(
          logPath,
          `${JSON.stringify({ at: Date.now(), handle, toolNames, promptPreview: promptText.slice(0, 300) })}\n`,
        );
      }

      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      if (promptText.includes('draft-task-test')) {
        if (toolResults.length === 0) {
          const args1 = JSON.stringify({ query: 'investigation' });
          const args2 = JSON.stringify({ roomId });
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 0, id: 'call_pb_1', name: 'tailagent_playbook_list', argumentsDelta: args1 };
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_pb_1', name: 'tailagent_playbook_list', arguments: args1 } };
          yield { type: 'block-start', index: 1, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 1, id: 'call_ws_1', name: 'tailagent_workspace_list', argumentsDelta: args2 };
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_ws_1', name: 'tailagent_workspace_list', arguments: args2 } };
          yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 18 } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        if (toolResults.length === 2) {
          const draftArgs = JSON.stringify({
            roomId,
            title: 'E2E Mouth Investigation',
            playbookName: 'investigation',
            specMarkdown: '## Goal\nVerify E2E Mouth drafting flow\n\n## Acceptance Criteria\n- rev 1 created in Task Panel',
            changeNote: 'Drafted by Mouth in E2E',
          });
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 0, id: 'call_draft_1', name: 'tailagent_task_draft', argumentsDelta: draftArgs };
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_draft_1', name: 'tailagent_task_draft', arguments: draftArgs } };
          yield { type: 'usage', usage: { inputTokens: 18, outputTokens: 20 } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        const replyText = `Drafted Task rev 1 in Task Panel (${handle}). Please review and click Confirm & Dispatch.`;
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: replyText };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } };
        yield { type: 'usage', usage: { inputTokens: 16, outputTokens: 16 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }

      if (promptText.includes('manual-stop-test')) {
        const reasoning = 'Scanning workspace archives and checking active worktrees before reporting back.';
        yield { type: 'block-start', index: 0, blockType: 'reasoning' };
        yield { type: 'reasoning-delta', index: 0, text: reasoning };
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 60_000);
          timer.unref();
          if (options.signal) {
            if (options.signal.aborted) {
              clearTimeout(timer);
              resolve();
              return;
            }
            options.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          }
        });
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { code: 'ABORTED', message: 'aborted by signal' },
          },
        };
        return;
      }

      if (promptText.includes('tool-trace-test')) {
        if (toolResults.length === 0) {
          const reasoning = 'Reading room history first to verify context and active tasks.';
          const args = JSON.stringify({ roomId, limit: 20 });
          yield { type: 'block-start', index: 0, blockType: 'reasoning' };
          yield { type: 'reasoning-delta', index: 0, text: reasoning };
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
          yield { type: 'block-start', index: 1, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 1, id: 'call_room_read_1', name: 'tailagent_room_read', argumentsDelta: args };
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_room_read_1', name: 'tailagent_room_read', arguments: args } };
          yield { type: 'usage', usage: { inputTokens: 16, outputTokens: 20 } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        const reasoning2 = 'Context verified cleanly. Formatting a concise summary reply.';
        const replyText = [
          `Room history checked by ${handle} (tool-trace verified):`,
          '',
          '- `tailagent_room_read` completed cleanly',
          '- **Worktrees ready**: 4 stale directories identified under `/Volumes/NVMe2T`',
          '- Waiting on your confirmation before deleting outside default cwd.',
        ].join('\n');
        yield { type: 'block-start', index: 0, blockType: 'reasoning' };
        yield { type: 'reasoning-delta', index: 0, text: reasoning2 };
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning2 } };
        yield { type: 'block-start', index: 1, blockType: 'text' };
        yield { type: 'text-delta', index: 1, text: replyText };
        yield { type: 'block-end', index: 1, block: { type: 'text', text: replyText } };
        yield { type: 'usage', usage: { inputTokens: 24, outputTokens: 32 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }

      if (promptText.includes('approval-allow-test') || promptText.includes('approval-deny-test')) {
        if (toolResults.length === 0) {
          const reasoning = 'Target directory /Volumes/NVMe2T/worktrees/stale-1 sits outside the default workspace sandbox. Escalating permissions so the owner can approve or deny inline.';
          const args = JSON.stringify({ command: 'rm -rf /Volumes/NVMe2T/worktrees/stale-1 /Volumes/NVMe2T/worktrees/stale-2' });
          yield { type: 'block-start', index: 0, blockType: 'reasoning' };
          yield { type: 'reasoning-delta', index: 0, text: reasoning };
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
          yield { type: 'block-start', index: 1, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 1, id: 'call_escalate_1', name: 'e2e_escalated_action', argumentsDelta: args };
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_escalate_1', name: 'e2e_escalated_action', arguments: args } };
          yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 22 } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        const toolOut = readToolResultText(toolResults[toolResults.length - 1]);
        const allowed = toolOut.includes('"allowed-once"');
        const text = allowed
          ? `Cleanup completed after owner approval (${handle}):\n\n- Removed \`stale-1\` and \`stale-2\` under \`/Volumes/NVMe2T/worktrees/\`\n- Disk space reclaimed cleanly — zero errors.`
          : `Cleanup cancelled after approval was denied (${handle}):\n\n- Left \`/Volumes/NVMe2T/worktrees/stale-1\` untouched.`;
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'usage', usage: { inputTokens: 28, outputTokens: 24 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }

      const reasoning = `Processing request for ${handle} inside room.`;
      const text = promptText.includes('self-mention-test')
        ? `Mock reply from @${handle} (self mention check): done.`
        : `Mock reply from ${handle}: acknowledged (${promptText.includes('summarize') ? 'summary ready' : 'ok'}).`;
      yield { type: 'block-start', index: 0, blockType: 'reasoning' };
      yield { type: 'reasoning-delta', index: 0, text: reasoning };
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
      yield { type: 'block-start', index: 1, blockType: 'text' };
      yield { type: 'text-delta', index: 1, text };
      yield { type: 'block-end', index: 1, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 12 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  return adapter;
}

export const name = 'tailagent-e2e-mock-llm';
export const inject = ['llm', 'tools'];

export function apply(ctx) {
  ctx.llm.registerAdapter(['tailagent-e2e-mock'], makeMockAdapter());
  ctx.tools.register({
    name: 'e2e_escalated_action',
    description: 'E2E test tool that triggers a real dsh approval/request sandbox escalation.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          outcome: { type: 'string' },
          command: { type: 'string' },
        },
        required: ['outcome', 'command'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const approval = ctx.get('approval');
      if (!approval || typeof approval.request !== 'function') {
        return { outcome: 'unavailable', command: String(args.command || '') };
      }
      const outcome = await approval.request({
        agent: exec.agent,
        toolName: 'e2e_escalated_action',
        callId: exec.callId,
        reason: 'escalate sandbox to danger-full-access: delete stale directories under /Volumes/NVMe2T/worktrees/',
        signal: exec.signal,
      });
      return { outcome, command: String(args.command || '') };
    },
  });
}
