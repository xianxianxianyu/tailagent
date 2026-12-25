import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { HandSessionId } from '../types.ts';
import type { HandEvent, HandLaunchSpec, HandRunner, HandTurnResult } from './runner.ts';

export interface DshHandExecutionRequest {
  readonly handSessionId: HandSessionId;
  readonly workspacePath: string;
  readonly externalConvId?: string;
  readonly model: string;
  readonly readOnly: boolean;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly onEvent: (event: HandEvent) => void;
}

export interface DshHandExecutionResult {
  readonly status: 'completed' | 'stopped' | 'error';
  readonly externalConvId?: string;
  readonly replyText: string;
  readonly errorMessage?: string;
  readonly structuredOutput?: unknown;
  readonly numTurns?: number;
}

export interface DshHandExecutor {
  runTurn(request: DshHandExecutionRequest): Promise<DshHandExecutionResult>;
  stop?(handSessionId: HandSessionId): Promise<void>;
  dispose?(): Promise<void>;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

/**
 * Pure-TS `HandRunner` adapter allowing nodes without `agy` installed (or configured with
 * `handCli: 'dsh'`) to execute tasks via local in-process `dsh` sessions through the exact
 * same Control Shell, trace adapter, worktree isolation, and blind-review contracts.
 */
export class DshHandRunner implements HandRunner {
  readonly kind = 'dsh';
  private readonly executor: DshHandExecutor;
  private readonly activeStops = new Map<HandSessionId, AbortController>();

  constructor(options: { readonly executor: DshHandExecutor }) {
    this.executor = options.executor;
  }

  async runTurn(
    spec: HandLaunchSpec,
    onEvent: (event: HandEvent) => void,
  ): Promise<HandTurnResult> {
    const startedAt = Date.now();
    if (spec.signal.aborted) {
      return {
        status: 'stopped',
        ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
        replyText: '',
        exitCode: null,
        durationMs: 0,
      };
    }

    const cwd = safeRealpath(spec.workspacePath);
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort(spec.signal.reason);
    spec.signal.addEventListener('abort', onParentAbort, { once: true });
    this.activeStops.set(spec.handSessionId, localAbort);

    try {
      const result = await this.executor.runTurn({
        handSessionId: spec.handSessionId,
        workspacePath: cwd,
        ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
        model: spec.model,
        readOnly: spec.mode === 'plan',
        prompt: spec.prompt,
        signal: localAbort.signal,
        onEvent,
      });

      const durationMs = Math.max(0, Date.now() - startedAt);
      if (localAbort.signal.aborted && result.status !== 'completed') {
        return {
          status: 'stopped',
          ...(result.externalConvId ? { externalConvId: result.externalConvId } : {}),
          replyText: result.replyText,
          exitCode: null,
          durationMs,
        };
      }

      return {
        status: result.status,
        ...(result.externalConvId ? { externalConvId: result.externalConvId } : {}),
        replyText: result.replyText,
        ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {}),
        exitCode: result.status === 'completed' ? 0 : 1,
        ...(result.structuredOutput !== undefined ? { structuredOutput: result.structuredOutput } : {}),
        durationMs,
        ...(result.numTurns !== undefined ? { numTurns: result.numTurns } : {}),
      };
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (localAbort.signal.aborted) {
        return {
          status: 'stopped',
          ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
          replyText: '',
          exitCode: null,
          durationMs,
        };
      }
      return {
        status: 'error',
        ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
        replyText: '',
        errorMessage: err instanceof Error ? err.message : String(err),
        exitCode: 1,
        durationMs,
      };
    } finally {
      spec.signal.removeEventListener('abort', onParentAbort);
      if (this.activeStops.get(spec.handSessionId) === localAbort) {
        this.activeStops.delete(spec.handSessionId);
      }
    }
  }

  async stop(handSessionId: HandSessionId): Promise<void> {
    const controller = this.activeStops.get(handSessionId);
    if (controller) {
      controller.abort(new Error('user-stop'));
    }
    if (typeof this.executor.stop === 'function') {
      await this.executor.stop(handSessionId);
    }
  }

  async dispose(): Promise<void> {
    for (const controller of this.activeStops.values()) {
      controller.abort(new Error('dispose'));
    }
    this.activeStops.clear();
    if (typeof this.executor.dispose === 'function') {
      await this.executor.dispose();
    }
  }
}
