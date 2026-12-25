import type { HandSessionId } from '../types.ts';
import type { HandEvent, HandLaunchSpec, HandRunner, HandTurnResult } from './runner.ts';

export interface AgyAcpTransportAdapter {
  runSessionTurn(
    spec: HandLaunchSpec,
    onEvent: (event: HandEvent) => void,
  ): Promise<HandTurnResult>;
  stopSession(handSessionId: HandSessionId): Promise<void>;
  dispose?(): Promise<void>;
}

/**
 * Clean adapter seam for future interactive ACP stdio Hand runners
 * (`agy acp --stdio --process-per-session --sandbox --add-dir <dir>`),
 * as well as `codex` / `claude` runners sharing the exact same `HandRunnerRegistry`.
 *
 * Without an injected transport adapter, calls return a structured unavailable result
 * so nodes default safely to `AgyDirectoryRunner` (`agy --print --output-format stream-json`).
 */
export class AgyAcpRunner implements HandRunner {
  readonly kind = 'agy-acp';
  private readonly adapter?: AgyAcpTransportAdapter;

  constructor(options?: { readonly adapter?: AgyAcpTransportAdapter }) {
    if (options?.adapter) {
      this.adapter = options.adapter;
    }
  }

  async runTurn(
    spec: HandLaunchSpec,
    onEvent: (event: HandEvent) => void,
  ): Promise<HandTurnResult> {
    if (!this.adapter) {
      return {
        status: 'error',
        ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
        replyText: '',
        errorMessage: 'AgyAcpRunner transport adapter is not configured; use handCli="agy" or "dsh".',
        exitCode: null,
        durationMs: 0,
      };
    }
    return this.adapter.runSessionTurn(spec, onEvent);
  }

  async stop(handSessionId: HandSessionId): Promise<void> {
    if (this.adapter) {
      await this.adapter.stopSession(handSessionId);
    }
  }

  async dispose(): Promise<void> {
    if (this.adapter?.dispose) {
      await this.adapter.dispose();
    }
  }
}
