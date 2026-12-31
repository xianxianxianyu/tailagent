import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RpcReadyFrame {
  type: "ready";
  protocolVersion: number;
  supportedProtocolVersions?: number[];
  maxFrameBytes?: number;
  maxReassembledFrameBytes?: number;
  supportsBashExcludeFromContext?: boolean;
  [key: string]: unknown;
}

export interface RpcResponseFrame {
  type: "response";
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

export interface RpcPromptResultFrame {
  type: "prompt_result";
  id?: string;
  agentInvoked: boolean;
  status: "completed" | "aborted" | "error";
  error?: {
    message: string;
    provider?: string;
    model?: string;
    httpStatus?: number;
    retryable?: boolean;
    code?: string;
  };
  sessionSettled: boolean;
}

export interface RpcSessionSettledFrame {
  type: "session_settled";
}

export interface RpcExtensionUiRequestFrame {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  optionDetails?: Array<{ description?: string }>;
  approval?: boolean;
  toolCallId?: string;
  parentToolCallId?: string;
  planFilePath?: string;
  html?: string;
  timeout?: number;
  [key: string]: unknown;
}

export interface RpcHostToolCallFrame {
  type: "host_tool_call";
  id: string;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface RpcHostUriRequestFrame {
  type: "host_uri_request";
  id: string;
  operation: "read" | "write";
  url: string;
  content?: string;
}

export interface RpcBtwDeltaFrame {
  type: "btw_delta";
  recordId: string;
  delta: string;
}

export interface RpcBtwRecordFrame {
  type: "btw_record";
  record: {
    id: string;
    question: string;
    answer: string;
    status: "running" | "complete" | "cancelled" | "error" | "interrupted";
    leafId: string | null;
    createdAt: number;
    updatedAt: number;
    error?: string;
    followUps?: Array<{
      question: string;
      answer: string;
      status: string;
      createdAt: number;
      updatedAt: number;
      error?: string;
    }>;
  };
  inject?: string;
}

export interface RpcChunkFrame {
  type: "rpc_chunk";
  chunkId: string;
  index: number;
  count: number;
  byteLength: number;
  data: string;
}

export interface RpcHostToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  hidden?: boolean;
  loadMode?: "essential" | "discoverable";
  readsSkillUris?: boolean;
}

export interface RpcHostUriSchemeDefinition {
  scheme: string;
  description: string;
  writable?: boolean;
  immutable?: boolean;
}

export type RpcOutboundFrame =
  | RpcReadyFrame
  | RpcResponseFrame
  | RpcPromptResultFrame
  | RpcSessionSettledFrame
  | RpcExtensionUiRequestFrame
  | RpcHostToolCallFrame
  | RpcHostUriRequestFrame
  | RpcBtwDeltaFrame
  | RpcBtwRecordFrame
  | { type: string; [key: string]: unknown };

export interface OmpRpcSpawnOptions {
  ompBin?: string;
  cwd: string;
  mode?: "rpc" | "rpc-ui";
  noUi?: boolean;
  noExtensions?: boolean;
  noSkills?: boolean;
  noRules?: boolean;
  noContextFiles?: boolean;
  onlyMcp?: string;
  noTools?: boolean;
  tools?: string[];
  sessionDir?: string;
  sessionId?: string;
  noSession?: boolean;
  model?: string;
  thinking?: string;
  approvalMode?: "always-ask" | "always-ask-cached" | "write" | "yolo";
  autoApprove?: boolean;
  configPaths?: string[];
  extraArgs?: string[];
  env?: Record<string, string | undefined>;
  startupTimeoutMs?: number;
  /** Maximum outbound frames retained in `client.frames`. Default `0` (disabled). */
  maxRecordedFrames?: number;
  /** Maximum UTF-8 bytes retained from stderr. Default `65536` (64 KiB). */
  maxStderrBytes?: number;
}

interface PendingCommand {
  command: string;
  resolve: (frame: RpcResponseFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ChunkAccumulator {
  chunkId: string;
  count: number;
  byteLength: number;
  parts: Buffer[];
  receivedBytes: number;
}

export type FrameHandler<T = RpcOutboundFrame> = (frame: T) => void | Promise<void>;

const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function tailUtf8(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

export class OmpRpcClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly pid: number | undefined;
  readonly stderrChunks: string[] = [];
  readonly frames: RpcOutboundFrame[] = [];

  private readonly maxRecordedFrames: number;
  private readonly maxStderrBytes: number;
  private stderrBytes = 0;

  private readyFrame: RpcReadyFrame | null = null;
  private readySettled = false;
  private readonly readyResolve: (frame: RpcReadyFrame) => void;
  private readonly readyReject: (err: Error) => void;
  private readonly readyPromise: Promise<RpcReadyFrame>;

  private exited = false;
  private exitSettled = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly exitListeners = new Set<
    (info: { code: number | null; signal: NodeJS.Signals | null }) => void
  >();
  private readonly exitResolve: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
  }) => void;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  private stdoutBuffer = "";
  private nextReqId = 1;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly fatalErrorWaiters = new Set<(err: Error) => void>();
  private readonly frameListeners = new Set<FrameHandler>();
  private readonly hostToolHandlers = new Map<
    string,
    (frame: RpcHostToolCallFrame) => Promise<void> | void
  >();
  private hostUriHandler: ((frame: RpcHostUriRequestFrame) => Promise<void> | void) | null = null;
  private extensionUiHandler:
    | ((frame: RpcExtensionUiRequestFrame) => Promise<void> | void)
    | null = null;

  private activeChunk: ChunkAccumulator | null = null;
  private maxReassembledBytes = 64 * 1024 * 1024;
  private fatalError: Error | null = null;
  private closed = false;
  private killFallbackTimer: NodeJS.Timeout | null = null;

  constructor(options: OmpRpcSpawnOptions) {
    const ompBin = options.ompBin ?? "omp";
    const argv = buildOmpArgv(options);
    this.maxRecordedFrames = Math.max(0, options.maxRecordedFrames ?? 0);
    this.maxStderrBytes = Math.max(0, options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES);

    const readyDeferred = Promise.withResolvers<RpcReadyFrame>();
    this.readyPromise = readyDeferred.promise;
    this.readyResolve = readyDeferred.resolve;
    this.readyReject = readyDeferred.reject;

    const exitDeferred = Promise.withResolvers<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>();
    this.exitPromise = exitDeferred.promise;
    this.exitResolve = exitDeferred.resolve;

    this.proc = spawn(ompBin, argv, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pid = this.proc.pid;

    const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    const startupTimer = setTimeout(() => {
      if (!this.readySettled) {
        const err = new Error(
          `Timed out waiting for omp ready frame after ${startupTimeoutMs}ms. stderr: ${this.getStderr()}`,
        );
        this.terminateChild("SIGTERM", 1_000);
        this.failClient(err);
      }
    }, startupTimeoutMs);

    // Attach process & stream error handlers immediately so ENOENT / EPIPE never become uncaught.
    this.proc.on("error", (err) => {
      clearTimeout(startupTimer);
      this.closed = true;
      this.exited = true;
      this.clearKillFallbackTimer();
      this.failClient(err);
      this.settleExit({ code: null, signal: null });
    });

    this.proc.stdin.on("error", (err) => {
      if (!this.closed && !this.exited) {
        this.failClient(err);
      }
    });

    this.proc.stdout.on("error", (err) => {
      if (!this.closed && !this.exited) {
        this.failClient(err);
      }
    });

    this.proc.stderr.on("error", () => {
      // Ignore stderr stream errors during teardown.
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.onStdoutData(chunk, startupTimer);
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk: string) => {
      this.appendStderr(chunk);
    });

    this.proc.on("close", (code, signal) => {
      clearTimeout(startupTimer);
      this.closed = true;
      this.exited = true;
      this.clearKillFallbackTimer();
      const exitErr = !this.readySettled
        ? new Error(
            `omp exited before ready frame (code=${String(code)}, signal=${String(signal)}). stderr: ${this.getStderr()}`,
          )
        : new Error(`omp exited (code=${String(code)}, signal=${String(signal)})`);
      this.failClient(exitErr);
      this.settleExit({ code, signal });
    });
  }

  static async spawn(options: OmpRpcSpawnOptions): Promise<{
    client: OmpRpcClient;
    ready: RpcReadyFrame;
    readyLatencyMs: number;
  }> {
    const t0 = performance.now();
    const client = new OmpRpcClient(options);
    try {
      const ready = await client.waitReady();
      const readyLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
      return { client, ready, readyLatencyMs };
    } catch (err) {
      await client.terminateAndReap(1_500);
      throw err;
    }
  }

  waitReady(): Promise<RpcReadyFrame> {
    return this.readyPromise;
  }

  getReadyFrame(): RpcReadyFrame | null {
    return this.readyFrame;
  }

  getStderr(): string {
    return this.stderrChunks.join("");
  }

  onFrame(handler: FrameHandler): () => void {
    this.frameListeners.add(handler);
    return () => {
      this.frameListeners.delete(handler);
    };
  }

  onHostToolCall(
    toolName: string,
    handler: (frame: RpcHostToolCallFrame) => Promise<void> | void,
  ): void {
    this.hostToolHandlers.set(toolName, handler);
  }

  onHostUriRequest(handler: (frame: RpcHostUriRequestFrame) => Promise<void> | void): void {
    this.hostUriHandler = handler;
  }

  onExtensionUiRequest(handler: (frame: RpcExtensionUiRequestFrame) => Promise<void> | void): void {
    this.extensionUiHandler = handler;
  }

  onExit(
    handler: (info: { code: number | null; signal: NodeJS.Signals | null }) => void,
  ): () => void {
    if (this.exitSettled && this.exitInfo) {
      const info = this.exitInfo;
      queueMicrotask(() => {
        try {
          handler(info);
        } catch {
          // Isolate listener errors.
        }
      });
      return () => {};
    }
    this.exitListeners.add(handler);
    return () => {
      this.exitListeners.delete(handler);
    };
  }

  waitExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  sendRaw(payload: Record<string, unknown>): void {
    if (this.closed || !this.proc.stdin.writable) {
      throw new Error("Cannot write to closed omp RPC stdin");
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  sendCommand<T = unknown>(
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<RpcResponseFrame & { data?: T }> {
    const id = `req_${this.nextReqId++}`;
    return this.sendCommandWithId<T>(id, type, params, timeoutMs);
  }

  private sendCommandWithId<T = unknown>(
    id: string,
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<RpcResponseFrame & { data?: T }> {
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    const { promise, resolve, reject } = Promise.withResolvers<RpcResponseFrame & { data?: T }>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`RPC command ${type} (id=${id}) timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    this.pending.set(id, {
      command: type,
      resolve: resolve as (frame: RpcResponseFrame) => void,
      reject,
      timer,
    });

    try {
      this.sendRaw({ id, type, ...params });
    } catch (err) {
      clearTimeout(timer);
      this.pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    return promise;
  }

  async sendCommandOrThrow<T = unknown>(
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<T> {
    const res = await this.sendCommand<T>(type, params, timeoutMs);
    if (!res.success) {
      throw new Error(
        `RPC command ${type} failed: ${res.error ?? "unknown error"}${res.code ? ` (code=${res.code})` : ""}`,
      );
    }
    return res.data as T;
  }

  negotiateProtocol(protocolVersion = 2) {
    return this.sendCommandOrThrow<{ protocolVersion: number }>("negotiate_protocol", {
      protocolVersion,
    });
  }

  setEventFilter(events: string[] | null, messageUpdates?: "full" | "delta") {
    const payload: Record<string, unknown> = { events };
    if (messageUpdates !== undefined) {
      payload.messageUpdates = messageUpdates;
    }
    return this.sendCommandOrThrow<{ events: string[] | null; messageUpdates?: string }>(
      "set_event_filter",
      payload,
    );
  }

  getState() {
    return this.sendCommandOrThrow<Record<string, unknown>>("get_state");
  }

  getAvailableModels() {
    return this.sendCommandOrThrow<{ models: Array<Record<string, unknown>> }>(
      "get_available_models",
    );
  }

  getModelPicker(query?: string, limit?: number) {
    const payload: Record<string, unknown> = {};
    if (query !== undefined) payload.query = query;
    if (limit !== undefined) payload.limit = limit;
    return this.sendCommandOrThrow<{
      rows: Array<Record<string, unknown>>;
      recent: number;
      total: number;
    }>("get_model_picker", payload);
  }

  setModel(provider: string, modelId: string, thinkingLevel?: string) {
    const payload: Record<string, unknown> = { provider, modelId };
    if (thinkingLevel !== undefined) payload.thinkingLevel = thinkingLevel;
    return this.sendCommandOrThrow<Record<string, unknown>>("set_model", payload);
  }

  setHostTools(tools: RpcHostToolDefinition[]) {
    return this.sendCommandOrThrow<{ toolNames: string[] }>("set_host_tools", { tools });
  }

  setHostUriSchemes(schemes: RpcHostUriSchemeDefinition[]) {
    return this.sendCommandOrThrow<{ schemes: string[] }>("set_host_uri_schemes", { schemes });
  }

  openSession(params: {
    sessionDir?: string;
    sessionId?: string;
    provider?: string;
    modelId?: string;
  }) {
    return this.sendCommandOrThrow<{
      cancelled: boolean;
      resumed: boolean;
      sessionId?: string;
      sessionFile?: string;
    }>("open_session", params);
  }

  getMessagesPage(cursor?: string, limit?: number) {
    const payload: Record<string, unknown> = {};
    if (cursor !== undefined) payload.cursor = cursor;
    if (limit !== undefined) payload.limit = limit;
    return this.sendCommandOrThrow<{
      messages: Array<Record<string, unknown>>;
      totalMessages: number;
      nextCursor?: string;
    }>("get_messages_page", payload);
  }

  getLastAssistantText() {
    return this.sendCommandOrThrow<{ text: string | null }>("get_last_assistant_text");
  }

  getSessionStats() {
    return this.sendCommandOrThrow<Record<string, unknown>>("get_session_stats");
  }

  steer(message: string) {
    return this.sendCommand("steer", { message });
  }

  followUp(message: string) {
    return this.sendCommand("follow_up", { message });
  }

  abort() {
    return this.sendCommandOrThrow<void>("abort");
  }

  sendExtensionUiResponse(payload: Record<string, unknown>): void {
    this.sendRaw({ type: "extension_ui_response", ...payload });
  }

  sendHostToolResult(
    id: string,
    text: string,
    options?: { isError?: boolean; details?: Record<string, unknown> },
  ): void {
    const frame: Record<string, unknown> = {
      type: "host_tool_result",
      id,
      result: {
        content: [{ type: "text", text }],
        ...(options?.details ? { details: options.details } : {}),
      },
    };
    if (options?.isError) {
      frame.isError = true;
    }
    this.sendRaw(frame);
  }

  sendHostUriResult(
    id: string,
    payload: {
      content?: string;
      contentType?: "text/plain" | "text/markdown" | "application/json";
      notes?: string[];
      immutable?: boolean;
      isError?: boolean;
      error?: string;
    },
  ): void {
    this.sendRaw({
      type: "host_uri_result",
      id,
      ...payload,
    });
  }

  async promptAndWait(
    message: string,
    options?: {
      streamingBehavior?: "steer" | "followUp";
      timeoutMs?: number;
      waitForSettled?: boolean;
    },
  ): Promise<{
    response: RpcResponseFrame;
    promptResult: RpcPromptResultFrame | null;
    settled: boolean;
    events: RpcOutboundFrame[];
    assistantText: string | null;
  }> {
    if (this.fatalError) {
      throw this.fatalError;
    }
    if (this.closed || this.exited) {
      throw new Error("Cannot send prompt to closed omp RPC client");
    }

    const timeoutMs = options?.timeoutMs ?? 120_000;
    const waitForSettled = options?.waitForSettled ?? true;
    const id = `req_${this.nextReqId++}`;
    const events: RpcOutboundFrame[] = [];

    let promptResult: RpcPromptResultFrame | null = null;
    let settled = false;
    const { promise: donePromise, resolve: doneResolve, reject: doneReject } =
      Promise.withResolvers<void>();
    // Prevent UnhandledPromiseRejection if rejection fires before `await donePromise`.
    donePromise.catch(() => {});

    const onFatal = (err: Error) => {
      doneReject(err);
    };
    this.fatalErrorWaiters.add(onFatal);

    let sawAgentStart = false;
    const checkDone = () => {
      if (!promptResult) return;
      if (!waitForSettled) {
        doneResolve();
        return;
      }
      const needsSettledFrame =
        sawAgentStart || promptResult.agentInvoked || !promptResult.sessionSettled;
      if (!needsSettledFrame) {
        settled = promptResult.sessionSettled;
        doneResolve();
      } else if (settled) {
        doneResolve();
      }
    };

    const unsubscribe = this.onFrame((frame) => {
      events.push(frame);
      if (frame.type === "agent_start") {
        sawAgentStart = true;
      } else if (frame.type === "prompt_result" && frame.id === id) {
        promptResult = frame as RpcPromptResultFrame;
        checkDone();
      } else if (frame.type === "session_settled" && promptResult) {
        settled = true;
        checkDone();
      }
    });

    const timer = setTimeout(() => {
      doneReject(new Error(`promptAndWait (id=${id}) timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const params: Record<string, unknown> = { message };
      if (options?.streamingBehavior) {
        params.streamingBehavior = options.streamingBehavior;
      }
      const response = await this.sendCommandWithId(id, "prompt", params, timeoutMs);

      if (!response.success) {
        throw new Error(`prompt command failed: ${response.error ?? "unknown error"}`);
      }

      const data = response.data as { agentInvoked?: boolean } | undefined;
      if (data?.agentInvoked === false) {
        settled = true;
        return {
          response,
          promptResult: null,
          settled,
          events,
          assistantText: null,
        };
      }

      await donePromise;
      const last = await this.getLastAssistantText();
      return {
        response,
        promptResult,
        settled,
        events,
        assistantText: last.text,
      };
    } finally {
      clearTimeout(timer);
      unsubscribe();
      this.fatalErrorWaiters.delete(onFatal);
    }
  }

  async btwAndWait(
    question: string,
    options?: { recordId?: string; inject?: boolean; timeoutMs?: number },
  ): Promise<{
    deltas: string[];
    finalRecord: RpcBtwRecordFrame["record"];
    inject?: string;
  }> {
    if (this.fatalError) {
      throw this.fatalError;
    }
    if (this.closed || this.exited) {
      throw new Error("Cannot send btw to closed omp RPC client");
    }

    const timeoutMs = options?.timeoutMs ?? 60_000;
    const deltas: string[] = [];
    let targetRecordId: string | null = null;
    let finalFrame: RpcBtwRecordFrame | null = null;

    const { promise: donePromise, resolve: doneResolve, reject: doneReject } =
      Promise.withResolvers<void>();
    // Prevent UnhandledPromiseRejection if rejection fires before `await donePromise`.
    donePromise.catch(() => {});

    const onFatal = (err: Error) => {
      doneReject(err);
    };
    this.fatalErrorWaiters.add(onFatal);

    const timer = setTimeout(() => {
      doneReject(new Error(`btwAndWait timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const unsubscribe = this.onFrame((frame) => {
      if (frame.type === "btw_delta") {
        const deltaFrame = frame as RpcBtwDeltaFrame;
        if (!targetRecordId || deltaFrame.recordId === targetRecordId) {
          deltas.push(deltaFrame.delta);
        }
      } else if (frame.type === "btw_record") {
        const recFrame = frame as RpcBtwRecordFrame;
        if (!targetRecordId || recFrame.record.id === targetRecordId) {
          if (recFrame.record.status !== "running") {
            finalFrame = recFrame;
            doneResolve();
          }
        }
      }
    });

    try {
      const payload: Record<string, unknown> = { question };
      if (options?.recordId !== undefined) payload.recordId = options.recordId;
      if (options?.inject !== undefined) payload.inject = options.inject;
      const res = await this.sendCommandOrThrow<{ record: RpcBtwRecordFrame["record"] }>(
        "btw",
        payload,
        timeoutMs,
      );
      targetRecordId = res.record.id;
      if (res.record.status !== "running") {
        return { deltas, finalRecord: res.record };
      }
      await donePromise;
      if (!finalFrame) {
        throw new Error("btw completed without terminal btw_record frame");
      }
      const completed = finalFrame as RpcBtwRecordFrame;
      return {
        deltas,
        finalRecord: completed.record,
        ...(completed.inject !== undefined ? { inject: completed.inject } : {}),
      };
    } finally {
      clearTimeout(timer);
      unsubscribe();
      this.fatalErrorWaiters.delete(onFatal);
    }
  }

  async getProcessRssMb(): Promise<number> {
    if (this.pid === undefined) {
      throw new Error("Cannot measure RSS: omp child process has no PID");
    }
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(this.pid)]);
    const rssKb = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(rssKb)) {
      throw new Error(`Could not parse ps rss output: ${JSON.stringify(stdout)}`);
    }
    return Math.round((rssKb / 1024) * 100) / 100;
  }

  async close(timeoutMs = 15_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.closed) {
      this.closed = true;
      try {
        if (this.proc.stdin.writable) {
          this.proc.stdin.end();
        }
      } catch {
        // Ignore stream close errors on already-exited child.
      }
    }

    if (this.exited) {
      return this.exitPromise;
    }

    let timedOut = false;
    const timeoutDeferred = Promise.withResolvers<"timeout">();
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // Ignore ESRCH if child already exited.
      }
      timeoutDeferred.resolve("timeout");
    }, timeoutMs);
    timer.unref?.();

    const outcome = await Promise.race([
      this.exitPromise.then(() => "exited" as const),
      timeoutDeferred.promise,
    ]);
    clearTimeout(timer);

    if (outcome === "timeout" && timedOut) {
      // Wait for SIGKILL reap so no zombie PID lingers after close() settles.
      const reapDeferred = Promise.withResolvers<void>();
      const reapTimer = setTimeout(() => reapDeferred.resolve(), 2_000);
      reapTimer.unref?.();
      await Promise.race([this.exitPromise, reapDeferred.promise]);
      clearTimeout(reapTimer);
      throw new Error(`Timed out waiting for omp graceful close after ${timeoutMs}ms`);
    }

    return this.exitPromise;
  }

  private onStdoutData(chunk: string, startupTimer: NodeJS.Timeout): void {
    this.stdoutBuffer += chunk;
    let newlineIdx = this.stdoutBuffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        this.handleLine(line, startupTimer);
      }
      newlineIdx = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string, startupTimer: NodeJS.Timeout): void {
    let parsed: RpcOutboundFrame;
    try {
      parsed = JSON.parse(line) as RpcOutboundFrame;
    } catch {
      return;
    }

    if (parsed.type === "rpc_chunk") {
      try {
        const reassembled = this.handleChunk(parsed as unknown as RpcChunkFrame);
        if (!reassembled) return;
        parsed = reassembled;
      } catch (err) {
        this.activeChunk = null;
        clearTimeout(startupTimer);
        const protocolErr =
          err instanceof Error ? err : new Error(`Invalid rpc_chunk frame: ${String(err)}`);
        this.terminateChild("SIGTERM", 1_000);
        this.failClient(protocolErr);
        return;
      }
    } else if (this.activeChunk !== null) {
      this.activeChunk = null;
    }

    this.recordFrame(parsed);

    if (parsed.type === "ready" && !this.readySettled) {
      clearTimeout(startupTimer);
      this.readyFrame = parsed as RpcReadyFrame;
      this.readySettled = true;
      if (typeof this.readyFrame.maxReassembledFrameBytes === "number") {
        this.maxReassembledBytes = this.readyFrame.maxReassembledFrameBytes;
      }
      this.readyResolve(this.readyFrame);
    }

    if (parsed.type === "response" && typeof parsed.id === "string") {
      const pending = this.pending.get(parsed.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(parsed.id);
        pending.resolve(parsed as RpcResponseFrame);
      }
    }

    if (parsed.type === "host_tool_call") {
      const frame = parsed as RpcHostToolCallFrame;
      const handler = this.hostToolHandlers.get(frame.toolName);
      if (handler) {
        void Promise.resolve()
          .then(() => handler(frame))
          .catch((err) => {
            this.safeSendHostToolResult(
              frame.id,
              `Host tool error: ${err instanceof Error ? err.message : String(err)}`,
              { isError: true },
            );
          });
      } else {
        this.safeSendHostToolResult(
          frame.id,
          `No host tool handler registered for "${frame.toolName}"`,
          { isError: true },
        );
      }
    }

    if (parsed.type === "host_uri_request") {
      const frame = parsed as RpcHostUriRequestFrame;
      if (this.hostUriHandler) {
        const handler = this.hostUriHandler;
        void Promise.resolve()
          .then(() => handler(frame))
          .catch((err) => {
            this.safeSendHostUriResult(frame.id, {
              isError: true,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      } else {
        this.safeSendHostUriResult(frame.id, {
          isError: true,
          error: `No host URI handler registered for ${frame.url}`,
        });
      }
    }

    if (parsed.type === "extension_ui_request" && this.extensionUiHandler) {
      const frame = parsed as RpcExtensionUiRequestFrame;
      const handler = this.extensionUiHandler;
      void Promise.resolve()
        .then(() => handler(frame))
        .catch(() => {
          // Handler errors surface through caller assertions or timeout.
        });
    }

    for (const listener of this.frameListeners) {
      void Promise.resolve()
        .then(() => listener(parsed))
        .catch(() => {
          // Isolate sync and async listener errors from transport loop.
        });
    }
  }

  private handleChunk(frame: RpcChunkFrame): RpcOutboundFrame | null {
    if (
      typeof frame.chunkId !== "string" ||
      frame.chunkId.length === 0 ||
      !Number.isInteger(frame.index) ||
      frame.index < 0 ||
      !Number.isInteger(frame.count) ||
      frame.count <= 0 ||
      !Number.isInteger(frame.byteLength) ||
      frame.byteLength < 0 ||
      typeof frame.data !== "string"
    ) {
      this.activeChunk = null;
      throw new Error("Malformed rpc_chunk metadata");
    }

    if (frame.byteLength > this.maxReassembledBytes) {
      this.activeChunk = null;
      throw new Error(`Reassembled rpc_chunk exceeded limit (${this.maxReassembledBytes} bytes)`);
    }

    const decoded = Buffer.from(frame.data, "base64");
    if (frame.index === 0) {
      this.activeChunk = {
        chunkId: frame.chunkId,
        count: frame.count,
        byteLength: frame.byteLength,
        parts: [decoded],
        receivedBytes: decoded.length,
      };
    } else {
      if (
        !this.activeChunk ||
        this.activeChunk.chunkId !== frame.chunkId ||
        this.activeChunk.parts.length !== frame.index ||
        this.activeChunk.count !== frame.count ||
        this.activeChunk.byteLength !== frame.byteLength
      ) {
        this.activeChunk = null;
        throw new Error(`Invalid rpc_chunk sequence for chunkId=${frame.chunkId}`);
      }
      this.activeChunk.parts.push(decoded);
      this.activeChunk.receivedBytes += decoded.length;
    }

    if (this.activeChunk.receivedBytes > this.maxReassembledBytes) {
      this.activeChunk = null;
      throw new Error(`Reassembled rpc_chunk exceeded limit (${this.maxReassembledBytes} bytes)`);
    }

    if (this.activeChunk.parts.length < this.activeChunk.count) {
      return null;
    }

    const full = Buffer.concat(this.activeChunk.parts);
    const expectedLen = this.activeChunk.byteLength;
    this.activeChunk = null;
    if (full.length !== expectedLen) {
      throw new Error(
        `Reassembled rpc_chunk byteLength mismatch: expected ${expectedLen}, got ${full.length}`,
      );
    }
    const text = UTF8_FATAL_DECODER.decode(full);
    return JSON.parse(text) as RpcOutboundFrame;
  }

  private recordFrame(frame: RpcOutboundFrame): void {
    if (this.maxRecordedFrames <= 0) return;
    this.frames.push(frame);
    if (this.frames.length > this.maxRecordedFrames) {
      this.frames.splice(0, this.frames.length - this.maxRecordedFrames);
    }
  }

  private appendStderr(chunk: string): void {
    if (this.maxStderrBytes <= 0 || chunk.length === 0) return;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (chunkBytes >= this.maxStderrBytes) {
      const trimmed = tailUtf8(chunk, this.maxStderrBytes);
      this.stderrChunks.length = 0;
      this.stderrChunks.push(trimmed);
      this.stderrBytes = Buffer.byteLength(trimmed, "utf8");
      return;
    }
    this.stderrChunks.push(chunk);
    this.stderrBytes += chunkBytes;
    while (this.stderrBytes > this.maxStderrBytes && this.stderrChunks.length > 0) {
      const overflow = this.stderrBytes - this.maxStderrBytes;
      const head = this.stderrChunks[0]!;
      const headBytes = Buffer.byteLength(head, "utf8");
      if (headBytes <= overflow) {
        this.stderrChunks.shift();
        this.stderrBytes -= headBytes;
      } else {
        const sliced = tailUtf8(head, headBytes - overflow);
        this.stderrChunks[0] = sliced;
        this.stderrBytes = this.stderrBytes - headBytes + Buffer.byteLength(sliced, "utf8");
        break;
      }
    }
  }

  private safeSendHostToolResult(
    id: string,
    text: string,
    options?: { isError?: boolean; details?: Record<string, unknown> },
  ): void {
    if (this.closed || this.exited) return;
    try {
      this.sendHostToolResult(id, text, options);
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private safeSendHostUriResult(
    id: string,
    payload: {
      content?: string;
      contentType?: "text/plain" | "text/markdown" | "application/json";
      notes?: string[];
      immutable?: boolean;
      isError?: boolean;
      error?: string;
    },
  ): void {
    if (this.closed || this.exited) return;
    try {
      this.sendHostUriResult(id, payload);
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private terminateChild(signal: NodeJS.Signals = "SIGTERM", killFallbackMs = 1_000): void {
    this.closed = true;
    try {
      if (this.proc.stdin.writable) {
        this.proc.stdin.end();
      }
    } catch {
      // Ignore stdin close errors.
    }
    if (this.exited || this.proc.pid === undefined) return;
    try {
      this.proc.kill(signal);
    } catch {
      return;
    }
    if (this.killFallbackTimer === null) {
      this.killFallbackTimer = setTimeout(() => {
        this.killFallbackTimer = null;
        if (!this.exited) {
          try {
            this.proc.kill("SIGKILL");
          } catch {
            // Ignore ESRCH.
          }
        }
      }, killFallbackMs);
      this.killFallbackTimer.unref?.();
    }
  }

  private async terminateAndReap(timeoutMs = 1_500): Promise<void> {
    this.terminateChild("SIGTERM", Math.min(500, timeoutMs));
    if (this.exited) return;
    const timerDeferred = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      if (!this.exited) {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // Ignore ESRCH.
        }
      }
      timerDeferred.resolve();
    }, timeoutMs);
    timer.unref?.();
    await Promise.race([this.exitPromise, timerDeferred.promise]);
    clearTimeout(timer);
    if (!this.exited) {
      const finalReap = Promise.withResolvers<void>();
      const finalTimer = setTimeout(() => finalReap.resolve(), 500);
      finalTimer.unref?.();
      await Promise.race([this.exitPromise, finalReap.promise]);
      clearTimeout(finalTimer);
    }
  }

  private clearKillFallbackTimer(): void {
    if (this.killFallbackTimer !== null) {
      clearTimeout(this.killFallbackTimer);
      this.killFallbackTimer = null;
    }
  }

  private settleExit(info: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (this.exitSettled) return;
    this.exitSettled = true;
    this.exitInfo = info;
    this.exitResolve(info);
    for (const listener of this.exitListeners) {
      try {
        listener(info);
      } catch {
        // Isolate exit listener errors.
      }
    }
    this.exitListeners.clear();
  }

  private failClient(err: Error): void {
    this.fatalError ??= err;
    if (!this.readySettled) {
      this.readySettled = true;
      this.readyReject(err);
    }
    this.rejectAllPending(err);
    for (const waiter of this.fatalErrorWaiters) {
      try {
        waiter(err);
      } catch {
        // Isolate waiter errors.
      }
    }
    this.fatalErrorWaiters.clear();
  }

  private rejectAllPending(err: Error): void {
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(err);
      this.pending.delete(id);
    }
  }
}

export function buildOmpArgv(options: OmpRpcSpawnOptions): string[] {
  const argv: string[] = ["--mode", options.mode ?? "rpc-ui"];
  if (options.noUi) argv.push("--no-ui");
  if (options.noExtensions) argv.push("--no-extensions");
  if (options.noSkills) argv.push("--no-skills");
  if (options.noRules) argv.push("--no-rules");
  if (options.noContextFiles) argv.push("--no-context-files");
  if (options.onlyMcp !== undefined) argv.push("--only-mcp", options.onlyMcp);
  if (options.noTools) argv.push("--no-tools");
  if (options.tools && options.tools.length > 0) {
    argv.push("--tools", options.tools.join(","));
  }
  if (options.sessionDir) argv.push("--session-dir", options.sessionDir);
  if (options.sessionId) argv.push("--session-id", options.sessionId);
  if (options.noSession) argv.push("--no-session");
  if (options.model) argv.push("--model", options.model);
  if (options.thinking) argv.push("--thinking", options.thinking);
  if (options.approvalMode) argv.push("--approval-mode", options.approvalMode);
  if (options.autoApprove) argv.push("--auto-approve");
  if (options.configPaths) {
    for (const cfg of options.configPaths) {
      argv.push("--config", cfg);
    }
  }
  if (options.extraArgs) {
    argv.push(...options.extraArgs);
  }
  return argv;
}
