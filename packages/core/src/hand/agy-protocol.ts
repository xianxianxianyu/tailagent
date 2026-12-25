import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { isRecord } from '../types.ts';

export type AgyExecutionMode = 'plan' | 'accept-edits' | 'auto';

export interface AgyTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
}

export interface AgyDeniedAction {
  readonly action: string;
  readonly displayName: string;
}

export interface AgyToolError {
  readonly type: string;
  readonly message: string;
}

export interface AgyToolInfo {
  readonly name: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly output?: string;
  readonly error?: AgyToolError;
}

export type AgyStepState = 'ACTIVE' | 'DONE' | 'ERROR';
export type AgyStepType = 'user_input' | 'system_message' | 'agent_response' | 'tool' | 'finish' | 'other';

export interface AgyInitEvent {
  readonly kind: 'init';
  readonly conversationId: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly tools?: readonly string[];
  readonly permissionMode?: string;
  readonly expandedCommands?: readonly { readonly name: string; readonly type?: string }[];
  readonly raw: Record<string, unknown>;
}

export interface AgyStepUpdateEvent {
  readonly kind: 'step_update';
  readonly conversationId: string;
  readonly stepIndex: number;
  readonly state: AgyStepState;
  readonly stepType: AgyStepType;
  readonly toolName?: string;
  readonly toolInfo?: AgyToolInfo;
  readonly textDelta?: string;
  readonly durationSeconds?: number;
  readonly usage?: AgyTokenUsage;
  readonly raw: Record<string, unknown>;
}

export interface AgyResultEvent {
  readonly kind: 'result';
  readonly conversationId: string;
  readonly status: 'SUCCESS' | 'ERROR';
  readonly response: string;
  readonly error?: string;
  readonly finishedReason?: string;
  readonly durationSeconds?: number;
  readonly numTurns?: number;
  readonly structuredOutput?: unknown;
  readonly deniedActions?: readonly AgyDeniedAction[];
  readonly usage?: AgyTokenUsage;
  readonly raw: Record<string, unknown>;
}

export interface AgyUnknownEvent {
  readonly kind: 'unknown';
  readonly eventType: string;
  readonly conversationId?: string;
  readonly raw: Record<string, unknown>;
}

export type AgyWireEvent =
  | AgyInitEvent
  | AgyStepUpdateEvent
  | AgyResultEvent
  | AgyUnknownEvent;

const PERMISSION_DENIED_PATTERN = /permission check failed|denied permission/i;

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseUsage(raw: unknown): AgyTokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    inputTokens: asNumber(raw.input_tokens) ?? 0,
    outputTokens: asNumber(raw.output_tokens) ?? 0,
    thinkingTokens: asNumber(raw.thinking_tokens) ?? 0,
    cacheReadTokens: asNumber(raw.cache_read_tokens) ?? 0,
    totalTokens: asNumber(raw.total_tokens) ?? 0,
  };
}

function parseDeniedActions(raw: unknown): AgyDeniedAction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AgyDeniedAction[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const action = asString(item.action);
    if (!action) continue;
    out.push({
      action,
      displayName: asString(item.display_name) ?? action,
    });
  }
  return out;
}

function parseStepState(raw: unknown): AgyStepState {
  if (raw === 'DONE' || raw === 'ERROR' || raw === 'ACTIVE') return raw;
  return 'ACTIVE';
}

function parseStepType(raw: unknown): AgyStepType {
  if (
    raw === 'user_input' ||
    raw === 'system_message' ||
    raw === 'agent_response' ||
    raw === 'tool' ||
    raw === 'finish'
  ) {
    return raw;
  }
  return 'other';
}

function parseToolInfo(raw: unknown): AgyToolInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const name = asString(raw.name) ?? 'tool';
  const parameters = isRecord(raw.parameters) ? raw.parameters : undefined;
  const output = asString(raw.output);
  let error: AgyToolError | undefined;
  if (isRecord(raw.error)) {
    const message = asString(raw.error.message);
    if (message !== undefined) {
      error = {
        type: asString(raw.error.type) ?? 'TOOL_ERROR',
        message,
      };
    }
  }
  return {
    name,
    ...(parameters !== undefined ? { parameters } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function isPermissionDeniedError(message: string | undefined): boolean {
  if (!message) return false;
  return PERMISSION_DENIED_PATTERN.test(message);
}

/**
 * Parses one NDJSON line emitted by `agy --output-format stream-json` (v1.6.4 empirical contract).
 * Returns `null` for blank or non-JSON lines so callers can safely skip progress noise.
 */
export function parseAgyWireLine(line: string): AgyWireEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const eventType = asString(parsed.event);
  if (!eventType) return null;

  if (eventType === 'init') {
    const initObj = isRecord(parsed.init) ? parsed.init : {};
    const conversationId = asString(parsed.conversation_id) ?? asString(initObj.conversation_id) ?? '';
    const model = asString(initObj.model);
    const cwd = asString(initObj.cwd);
    const permissionMode = asString(initObj.permission_mode);
    const tools = Array.isArray(initObj.tools)
      ? initObj.tools.filter((item): item is string => typeof item === 'string')
      : undefined;
    let expandedCommands: { readonly name: string; readonly type?: string }[] | undefined;
    if (Array.isArray(initObj.expanded_commands)) {
      expandedCommands = [];
      for (const item of initObj.expanded_commands) {
        if (!isRecord(item)) continue;
        const name = asString(item.name);
        if (!name) continue;
        const cmdType = asString(item.type);
        expandedCommands.push({
          name,
          ...(cmdType !== undefined ? { type: cmdType } : {}),
        });
      }
    }
    return {
      kind: 'init',
      conversationId,
      ...(model !== undefined ? { model } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(expandedCommands !== undefined ? { expandedCommands } : {}),
      raw: parsed,
    };
  }

  if (eventType === 'step_update') {
    const step = isRecord(parsed.step_update) ? parsed.step_update : {};
    const conversationId = asString(step.conversation_id) ?? asString(parsed.conversation_id) ?? '';
    const stepIndex = asNumber(step.step_index) ?? 0;
    const state = parseStepState(step.state);
    const stepType = parseStepType(step.step_type);
    const toolName = asString(step.tool_name);
    const toolInfo = parseToolInfo(step.tool_info);
    const textDelta = asString(step.text_delta);
    const durationSeconds = asNumber(step.duration_seconds);
    const usage = parseUsage(step.usage);
    return {
      kind: 'step_update',
      conversationId,
      stepIndex,
      state,
      stepType,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolInfo !== undefined ? { toolInfo } : {}),
      ...(textDelta !== undefined ? { textDelta } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(usage !== undefined ? { usage } : {}),
      raw: parsed,
    };
  }

  if (eventType === 'result') {
    const res = isRecord(parsed.result) ? parsed.result : {};
    const conversationId = asString(res.conversation_id) ?? asString(parsed.conversation_id) ?? '';
    const status = res.status === 'ERROR' ? 'ERROR' : 'SUCCESS';
    const response = asString(res.response) ?? '';
    const error = asString(res.error);
    const finishedReason = asString(res.finished_reason);
    const durationSeconds = asNumber(res.duration_seconds);
    const numTurns = asNumber(res.num_turns);
    const deniedActions = parseDeniedActions(res.denied_actions);
    const usage = parseUsage(res.usage);
    return {
      kind: 'result',
      conversationId,
      status,
      response,
      ...(error !== undefined ? { error } : {}),
      ...(finishedReason !== undefined ? { finishedReason } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(numTurns !== undefined ? { numTurns } : {}),
      ...(res.structured_output !== undefined ? { structuredOutput: res.structured_output } : {}),
      ...(deniedActions !== undefined ? { deniedActions } : {}),
      ...(usage !== undefined ? { usage } : {}),
      raw: parsed,
    };
  }

  const conversationId = asString(parsed.conversation_id);
  return {
    kind: 'unknown',
    eventType,
    ...(conversationId !== undefined ? { conversationId } : {}),
    raw: parsed,
  };
}

export function resolveAgyCandidateBins(options?: {
  readonly explicitBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly pathExists?: (path: string) => boolean;
}): string[] {
  const env = options?.env ?? process.env;
  const explicit = options?.explicitBin?.trim();
  if (explicit) return [explicit];
  const fromEnv = env.AGY_BIN?.trim();
  if (fromEnv) return [fromEnv];

  const pathExists = options?.pathExists ?? existsSync;
  const platform = options?.platform ?? process.platform;
  const bins: string[] = ['agy'];

  const localBin = join(homedir(), '.local', 'bin', 'agy');
  if (pathExists(localBin)) bins.push(localBin);

  const usrLocal = posix.join('/', 'usr', 'local', 'bin', 'agy');
  if (pathExists(usrLocal)) bins.push(usrLocal);

  if (platform === 'darwin') {
    const brewBin = posix.join('/', 'opt', 'homebrew', 'bin', 'agy');
    if (pathExists(brewBin)) bins.push(brewBin);
  }
  return [...new Set(bins)];
}

export interface AgyPrintArgsSpec {
  readonly model: string;
  readonly mode: AgyExecutionMode;
  readonly sandbox: boolean;
  readonly dangerouslySkipPermissions?: boolean;
  readonly externalConvId?: string;
  readonly jsonSchema?: string;
  readonly timeoutSeconds?: number;
  readonly prompt: string;
}

/**
 * Builds verified `agy` CLI print-mode arguments:
 * - Never emits `--server` (fails in non-interactive print mode with RC=1).
 * - Never emits `--disable-slash-commands` with `--mode plan` (disables plan mode).
 * - Never emits `--dangerously-skip-permissions` when `mode === 'plan'`.
 * - Always places `--print=<prompt>` last using `=` so prompts beginning with `-` stay literal.
 */
export function buildAgyPrintArgs(spec: AgyPrintArgsSpec): string[] {
  const args: string[] = [
    '--output-format',
    'stream-json',
    '--model',
    spec.model,
    '--mode',
    spec.mode,
  ];
  if (spec.sandbox) {
    args.push('--sandbox');
  }
  if (spec.dangerouslySkipPermissions === true && spec.mode !== 'plan') {
    args.push('--dangerously-skip-permissions');
  }
  if (spec.externalConvId?.trim()) {
    args.push('--resume', spec.externalConvId.trim());
  }
  if (spec.jsonSchema?.trim()) {
    args.push('--json-schema', spec.jsonSchema.trim());
  }
  const timeoutSecs = spec.timeoutSeconds !== undefined && Number.isFinite(spec.timeoutSeconds)
    ? Math.max(0, Math.floor(spec.timeoutSeconds))
    : 0;
  args.push('--print-timeout', `${timeoutSecs}s`);
  args.push(`--print=${spec.prompt}`);
  return args;
}
