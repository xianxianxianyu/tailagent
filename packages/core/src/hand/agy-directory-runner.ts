import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isRecord, type HandSessionId } from '../types.ts';
import {
  buildAgyPrintArgs,
  isPermissionDeniedError,
  parseAgyWireLine,
  resolveAgyCandidateBins,
  type AgyDeniedAction,
  type AgyTokenUsage,
} from './agy-protocol.ts';
import type { HandEvent, HandLaunchSpec, HandRunner, HandTurnResult } from './runner.ts';

const DEFAULT_KILL_GRACE_MS = 3_000;
const MAX_DETAIL_CHARS = 240;

function truncate(raw: string, max = MAX_DETAIL_CHARS): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function extractToolDetail(parameters: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!parameters) return undefined;
  for (const key of ['CommandLine', 'command', 'cmd', 'Path', 'TargetFile', 'file_path', 'Query', 'query', 'Pattern', 'DirectoryPath', 'Url', 'url']) {
    const val = parameters[key];
    if (typeof val === 'string' && val.trim()) {
      return truncate(val);
    }
  }
  for (const val of Object.values(parameters)) {
    if (typeof val === 'string' && val.trim()) {
      return truncate(val);
    }
  }
  return undefined;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

interface ActiveProcess {
  readonly child: ChildProcess;
  stopped: boolean;
  killPromise: Promise<void> | null;
}

export interface AgyDirectoryRunnerOptions {
  readonly agyBin?: string;
  readonly killGraceMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Directory-scoped `HandRunner` executing `agy` directly with `cwd = realpath(workspacePath)`.
 * Follows Gate 0 verified v1.6.4 CLI behavior: no `--server`, `--print=<prompt>` last,
 * realpath `cwd`, and clean `SIGTERM` -> bounded `SIGKILL` shutdown with zero orphan PIDs.
 */
export class AgyDirectoryRunner implements HandRunner {
  readonly kind = 'agy';
  private readonly explicitBin?: string;
  private readonly killGraceMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private resolvedBin: string | null = null;
  private readonly active = new Map<HandSessionId, ActiveProcess>();

  constructor(options?: AgyDirectoryRunnerOptions) {
    if (options?.agyBin?.trim()) {
      this.explicitBin = options.agyBin.trim();
    }
    this.killGraceMs = options?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    if (options?.env) {
      this.baseEnv = options.env;
    }
  }

  private getCandidateBins(): string[] {
    if (this.resolvedBin) return [this.resolvedBin];
    return resolveAgyCandidateBins(this.explicitBin ? { explicitBin: this.explicitBin } : undefined);
  }

  private terminateProcess(entry: ActiveProcess): Promise<void> {
    if (entry.killPromise) return entry.killPromise;
    entry.stopped = true;
    entry.killPromise = new Promise<void>((resolveDone) => {
      const child = entry.child;
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveDone();
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const onClose = () => {
        if (timer) clearTimeout(timer);
        resolveDone();
      };
      child.once('close', onClose);
      try {
        child.kill('SIGTERM');
      } catch {
        child.removeListener('close', onClose);
        resolveDone();
        return;
      }
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }
      }, this.killGraceMs);
      timer.unref();
    });
    return entry.killPromise;
  }

  async stop(handSessionId: HandSessionId): Promise<void> {
    const entry = this.active.get(handSessionId);
    if (!entry) return;
    await this.terminateProcess(entry);
  }

  async dispose(): Promise<void> {
    const entries = [...this.active.values()];
    await Promise.allSettled(entries.map((e) => this.terminateProcess(e)));
    this.active.clear();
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

    const args = buildAgyPrintArgs({
      model: spec.model,
      mode: spec.mode,
      sandbox: spec.sandbox,
      ...(spec.dangerouslySkipPermissions !== undefined
        ? { dangerouslySkipPermissions: spec.dangerouslySkipPermissions }
        : {}),
      ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
      ...(spec.jsonSchema ? { jsonSchema: spec.jsonSchema } : {}),
      ...(spec.timeoutSeconds !== undefined ? { timeoutSeconds: spec.timeoutSeconds } : {}),
      prompt: spec.prompt,
    });

    const cwd = safeRealpath(spec.workspacePath);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.baseEnv,
      TERM: (this.baseEnv?.TERM ?? process.env.TERM)?.trim() || 'xterm-256color',
    };

    const candidates = this.getCandidateBins();
    let lastSpawnErr: unknown;

    for (const bin of candidates) {
      const attempt = await this.runWithBinary({ bin, args, cwd, env, spec, startedAt, onEvent });
      if (attempt.retryNextCandidate) {
        lastSpawnErr = attempt.spawnError;
        continue;
      }
      if (!attempt.spawnError) {
        this.resolvedBin = bin;
      }
      return attempt.result;
    }

    this.resolvedBin = null;
    const msg = lastSpawnErr instanceof Error ? lastSpawnErr.message : String(lastSpawnErr ?? 'agy CLI not found');
    return {
      status: 'error',
      ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
      replyText: '',
      errorMessage: `Failed to launch agy CLI: ${msg}`,
      exitCode: null,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  private runWithBinary(input: {
    readonly bin: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly spec: HandLaunchSpec;
    readonly startedAt: number;
    readonly onEvent: (event: HandEvent) => void;
  }): Promise<
    | { readonly retryNextCandidate: true; readonly spawnError: unknown }
    | { readonly retryNextCandidate: false; readonly spawnError?: unknown; readonly result: HandTurnResult }
  > {
    return new Promise((resolveAttempt) => {
      const { bin, args, cwd, env, spec, startedAt, onEvent } = input;
      let child: ChildProcess;
      try {
        child = spawn(bin, [...args], {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        if (isEnoent(err)) {
          resolveAttempt({ retryNextCandidate: true, spawnError: err });
          return;
        }
        resolveAttempt({
          retryNextCandidate: false,
          spawnError: err,
          result: {
            status: 'error',
            ...(spec.externalConvId ? { externalConvId: spec.externalConvId } : {}),
            replyText: '',
            errorMessage: err instanceof Error ? err.message : String(err),
            exitCode: null,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        });
        return;
      }

      const entry: ActiveProcess = { child, stopped: false, killPromise: null };
      this.active.set(spec.handSessionId, entry);

      let settled = false;
      let spawnFailed = false;
      let externalConvId = spec.externalConvId;
      let responseBuf = '';
      let finalResponse: string | undefined;
      let finalStatus: 'SUCCESS' | 'ERROR' | undefined;
      let finalError: string | undefined;
      let structuredOutput: unknown;
      let deniedActions: readonly AgyDeniedAction[] | undefined;
      let usage: AgyTokenUsage | undefined;
      let numTurns: number | undefined;
      const stderrChunks: string[] = [];

      const onAbort = () => {
        void this.terminateProcess(entry);
      };
      spec.signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        spec.signal.removeEventListener('abort', onAbort);
        if (this.active.get(spec.handSessionId) === entry) {
          this.active.delete(spec.handSessionId);
        }
      };

      const rl = child.stdout ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : null;
      rl?.on('line', (line) => {
        const event = parseAgyWireLine(line);
        if (!event) return;

        switch (event.kind) {
          case 'init': {
            if (event.conversationId) {
              externalConvId = event.conversationId;
            }
            onEvent({
              kind: 'init',
              externalConvId: event.conversationId,
              pid: typeof child.pid === 'number' ? child.pid : null,
              ...(event.model !== undefined ? { model: event.model } : {}),
              ...(event.cwd !== undefined ? { cwd: event.cwd } : {}),
            });
            break;
          }

          case 'step_update': {
            if (event.conversationId && !externalConvId) {
              externalConvId = event.conversationId;
            }
            if (event.stepType === 'tool') {
              const toolName = event.toolName ?? event.toolInfo?.name ?? 'tool';
              const detail = extractToolDetail(event.toolInfo?.parameters);
              if (event.state === 'ACTIVE') {
                onEvent({
                  kind: 'tool_call',
                  stepIndex: event.stepIndex,
                  toolName,
                  ...(detail !== undefined ? { detail } : {}),
                });
              } else {
                const errMsg = event.toolInfo?.error?.message;
                const permissionDenied = isPermissionDeniedError(errMsg);
                onEvent({
                  kind: 'tool_result',
                  stepIndex: event.stepIndex,
                  toolName,
                  ok: event.state === 'DONE',
                  ...(event.durationSeconds !== undefined ? { durationMs: Math.round(event.durationSeconds * 1000) } : {}),
                  ...(event.toolInfo?.output !== undefined ? { output: truncate(event.toolInfo.output, 320) } : {}),
                  ...(errMsg !== undefined ? { errorMessage: truncate(errMsg, 320) } : {}),
                  ...(permissionDenied ? { permissionDenied: true } : {}),
                });
                if (permissionDenied) {
                  const noticeDetail = detail ?? (errMsg ? truncate(errMsg, 200) : undefined);
                  onEvent({
                    kind: 'notice',
                    title: `Permission denied: ${toolName}`,
                    ...(noticeDetail !== undefined ? { detail: noticeDetail } : {}),
                    isError: true,
                  });
                }
              }
            } else if (event.stepType === 'agent_response') {
              if (event.textDelta) {
                responseBuf += event.textDelta;
                onEvent({
                  kind: 'text_delta',
                  stepIndex: event.stepIndex,
                  text: event.textDelta,
                });
              } else if (event.state === 'DONE') {
                onEvent({
                  kind: 'thinking',
                  ...(event.durationSeconds !== undefined ? { durationMs: Math.round(event.durationSeconds * 1000) } : {}),
                  ...(event.usage !== undefined ? { usage: event.usage } : {}),
                });
              }
            }
            break;
          }

          case 'result': {
            if (event.conversationId) {
              externalConvId = event.conversationId;
            }
            finalStatus = event.status;
            finalResponse = event.response;
            finalError = event.error;
            if (event.structuredOutput !== undefined) {
              structuredOutput = event.structuredOutput;
            }
            if (event.deniedActions !== undefined) {
              deniedActions = event.deniedActions;
            }
            if (event.usage !== undefined) {
              usage = event.usage;
            }
            if (event.numTurns !== undefined) {
              numTurns = event.numTurns;
            }
            onEvent({
              kind: 'result',
              status: event.status,
              response: event.response,
              ...(event.error !== undefined ? { error: event.error } : {}),
              ...(event.structuredOutput !== undefined ? { structuredOutput: event.structuredOutput } : {}),
              ...(event.deniedActions !== undefined ? { deniedActions: event.deniedActions } : {}),
              ...(event.usage !== undefined ? { usage: event.usage } : {}),
              ...(event.durationSeconds !== undefined ? { durationMs: Math.round(event.durationSeconds * 1000) } : {}),
              ...(event.numTurns !== undefined ? { numTurns: event.numTurns } : {}),
            });
            break;
          }

          case 'unknown':
            break;
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrChunks.length < 24) {
          stderrChunks.push(chunk.toString('utf8'));
        }
      });

      child.once('error', (err) => {
        if (settled) return;
        spawnFailed = true;
        settled = true;
        rl?.close();
        cleanup();
        if (isEnoent(err)) {
          resolveAttempt({ retryNextCandidate: true, spawnError: err });
          return;
        }
        resolveAttempt({
          retryNextCandidate: false,
          spawnError: err,
          result: {
            status: 'error',
            ...(externalConvId ? { externalConvId } : {}),
            replyText: '',
            errorMessage: err instanceof Error ? err.message : String(err),
            exitCode: null,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        });
      });

      child.once('close', (code) => {
        if (settled || spawnFailed) return;
        settled = true;
        rl?.close();
        cleanup();

        const durationMs = Math.max(0, Date.now() - startedAt);
        const stderrText = stderrChunks.join('').trim();
        const replyText = (finalResponse ?? responseBuf).trim();

        if (entry.stopped || spec.signal.aborted) {
          resolveAttempt({
            retryNextCandidate: false,
            result: {
              status: 'stopped',
              ...(externalConvId ? { externalConvId } : {}),
              replyText,
              exitCode: code,
              ...(usage !== undefined ? { usage } : {}),
              durationMs,
              ...(numTurns !== undefined ? { numTurns } : {}),
            },
          });
          return;
        }

        if (finalStatus === 'ERROR' || (code !== 0 && code !== null)) {
          const errMsg = finalError || truncate(stderrText, 320) || `agy exited with code ${String(code)}`;
          resolveAttempt({
            retryNextCandidate: false,
            result: {
              status: 'error',
              ...(externalConvId ? { externalConvId } : {}),
              replyText,
              errorMessage: errMsg,
              exitCode: code,
              ...(deniedActions !== undefined ? { deniedActions } : {}),
              ...(usage !== undefined ? { usage } : {}),
              durationMs,
              ...(numTurns !== undefined ? { numTurns } : {}),
            },
          });
          return;
        }

        let effectiveStructured = structuredOutput;
        if (effectiveStructured === undefined && spec.jsonSchema && replyText.startsWith('{')) {
          try {
            const parsed: unknown = JSON.parse(replyText);
            if (isRecord(parsed)) effectiveStructured = parsed;
          } catch {
            // Leave undefined; caller handles fallback.
          }
        }

        resolveAttempt({
          retryNextCandidate: false,
          result: {
            status: 'completed',
            ...(externalConvId ? { externalConvId } : {}),
            replyText,
            exitCode: code,
            ...(effectiveStructured !== undefined ? { structuredOutput: effectiveStructured } : {}),
            ...(deniedActions !== undefined ? { deniedActions } : {}),
            ...(usage !== undefined ? { usage } : {}),
            durationMs,
            ...(numTurns !== undefined ? { numTurns } : {}),
          },
        });
      });
    });
  }
}
