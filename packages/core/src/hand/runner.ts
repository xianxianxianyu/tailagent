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
