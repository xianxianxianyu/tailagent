import type { HandSessionId, TaskId } from '../types.ts';
import type { AgyDeniedAction, AgyExecutionMode, AgyTokenUsage } from './agy-protocol.ts';

export type HandEvent =
  | {
      readonly kind: 'init';
      readonly externalConvId: string;
      readonly pid: number | null;
      readonly model?: string;
      readonly cwd?: string;
    }
  | {
      readonly kind: 'thinking';
      readonly durationMs?: number;
      readonly usage?: AgyTokenUsage;
    }
  | {
      readonly kind: 'tool_call';
      readonly stepIndex: number;
      readonly toolName: string;
      readonly detail?: string;
    }
  | {
      readonly kind: 'tool_result';
      readonly stepIndex: number;
      readonly toolName: string;
      readonly ok: boolean;
      readonly durationMs?: number;
      readonly output?: string;
      readonly errorMessage?: string;
      readonly permissionDenied?: boolean;
    }
  | {
      readonly kind: 'text_delta';
      readonly stepIndex: number;
      readonly text: string;
    }
  | {
      readonly kind: 'notice';
      readonly title: string;
      readonly detail?: string;
      readonly isError?: boolean;
    }
  | {
      readonly kind: 'result';
      readonly status: 'SUCCESS' | 'ERROR';
      readonly response: string;
      readonly error?: string;
      readonly structuredOutput?: unknown;
      readonly deniedActions?: readonly AgyDeniedAction[];
      readonly usage?: AgyTokenUsage;
      readonly durationMs?: number;
      readonly numTurns?: number;
    };

export interface HandLaunchSpec {
  readonly handSessionId: HandSessionId;
  readonly taskId: TaskId;
  readonly workspacePath: string;
  readonly externalConvId?: string;
  readonly model: string;
  readonly mode: AgyExecutionMode;
  readonly sandbox: boolean;
  readonly dangerouslySkipPermissions?: boolean;
  readonly jsonSchema?: string;
  readonly timeoutSeconds?: number;
  readonly prompt: string;
  readonly signal: AbortSignal;
}

export interface HandTurnResult {
  readonly status: 'completed' | 'stopped' | 'error';
  readonly externalConvId?: string;
  readonly replyText: string;
  readonly errorMessage?: string;
  readonly exitCode: number | null;
  readonly structuredOutput?: unknown;
  readonly deniedActions?: readonly AgyDeniedAction[];
  readonly usage?: AgyTokenUsage;
  readonly durationMs: number;
  readonly numTurns?: number;
}

export interface HandRunner {
  readonly kind: string;
  runTurn(
    spec: HandLaunchSpec,
    onEvent: (event: HandEvent) => void,
  ): Promise<HandTurnResult>;
  stop(handSessionId: HandSessionId): Promise<void>;
  dispose?(): Promise<void>;
}

/**
 * Pluggable registry for Hand CLI / in-process adapters (`agy`, `dsh`, future `agy-acp`,
 * `codex`, `claude`). BrainScheduler resolves the active runner by node setting `handCli`,
 * falling back cleanly to the default runner when a preferred adapter is not registered.
 */
export class HandRunnerRegistry {
  private readonly runners = new Map<string, HandRunner>();
  private defaultKind: string | null = null;

  register(runner: HandRunner, options?: { readonly isDefault?: boolean }): () => void {
    const key = runner.kind.trim().toLowerCase();
    this.runners.set(key, runner);
    if (options?.isDefault === true || this.defaultKind === null) {
      this.defaultKind = key;
    }
    return () => {
      if (this.runners.get(key) === runner) {
        this.runners.delete(key);
        if (this.defaultKind === key) {
          this.defaultKind = this.runners.keys().next().value ?? null;
        }
      }
    };
  }

  unregister(kind: string): void {
    const key = kind.trim().toLowerCase();
    this.runners.delete(key);
    if (this.defaultKind === key) {
      this.defaultKind = this.runners.keys().next().value ?? null;
    }
  }

  get(kind: string): HandRunner | undefined {
    return this.runners.get(kind.trim().toLowerCase());
  }

  listKinds(): string[] {
    return [...this.runners.keys()];
  }

  resolve(preferredKind?: string): HandRunner {
    if (preferredKind?.trim()) {
      const match = this.runners.get(preferredKind.trim().toLowerCase());
      if (match) return match;
    }
    if (this.defaultKind) {
      const fallback = this.runners.get(this.defaultKind);
      if (fallback) return fallback;
    }
    const first = this.runners.values().next().value;
    if (!first) {
      throw new Error('No HandRunner registered in HandRunnerRegistry');
    }
    return first;
  }

  async disposeAll(): Promise<void> {
    const list = [...this.runners.values()];
    await Promise.allSettled(
      list.map((runner) => (typeof runner.dispose === 'function' ? runner.dispose() : Promise.resolve())),
    );
  }
}
