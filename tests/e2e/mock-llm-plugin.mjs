import { appendFileSync } from 'node:fs';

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
      const promptText = (options.messages || [])
        .filter((m) => m && m.role === 'user' && Array.isArray(m.content))
        .flatMap((m) => m.content.map((b) => (b && b.type === 'text' ? b.text : '')))
        .join('\n');
      const toolNames = Array.isArray(options.tools)
        ? options.tools.map((t) => (t && typeof t.name === 'string' ? t.name : '')).filter(Boolean)
        : [];
      if (logPath) {
        appendFileSync(
          logPath,
          `${JSON.stringify({ at: Date.now(), handle, toolNames, promptPreview: promptText.slice(0, 300) })}\n`,
        );
      }
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      const text = promptText.includes('self-mention-test')
        ? `Mock reply from @${handle} (self mention check): done.`
        : `Mock reply from ${handle}: acknowledged (${promptText.includes('summarize') ? 'summary ready' : 'ok'}).`;
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 12 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  return adapter;
}

export const name = 'tailagent-e2e-mock-llm';
export const inject = ['llm'];

export function apply(ctx) {
  ctx.llm.registerAdapter(['tailagent-e2e-mock'], makeMockAdapter());
}
