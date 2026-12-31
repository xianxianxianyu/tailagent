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

export class OmpRpcClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly pid: number;
  readonly stderrChunks: string[] = [];
  readonly frames: RpcOutboundFrame[] = [];

  private readyFrame: RpcReadyFrame | null = null;
  private readonly readyResolve: (frame: RpcReadyFrame) => void;
  private readonly readyReject: (err: Error) => void;
  private readonly readyPromise: Promise<RpcReadyFrame>;

  private readonly exitResolve: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
  }) => void;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  private stdoutBuffer = "";
  private nextReqId = 1;
  private readonly pending = new Map<string, PendingCommand>();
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
  private closed = false;

  constructor(options: OmpRpcSpawnOptions) {
    const ompBin = options.ompBin ?? "omp";
    const argv = buildOmpArgv(options);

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

    if (this.proc.pid === undefined) {
      throw new Error(`Failed to spawn ${ompBin}`);
    }
    this.pid = this.proc.pid;

    const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    const startupTimer = setTimeout(() => {
      if (!this.readyFrame) {
        this.readyReject(
          new Error(
            `Timed out waiting for omp ready frame after ${startupTimeoutMs}ms. stderr: ${this.getStderr()}`,
          ),
        );
      }
    }, startupTimeoutMs);

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.onStdoutData(chunk, startupTimer);
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
    });

    this.proc.on("error", (err) => {
      clearTimeout(startupTimer);
      if (!this.readyFrame) {
        this.readyReject(err);
      }
      this.rejectAllPending(err);
    });

    this.proc.on("close", (code, signal) => {
      clearTimeout(startupTimer);
      if (!this.readyFrame) {
        this.readyReject(
          new Error(
            `omp exited before ready frame (code=${String(code)}, signal=${String(signal)}). stderr: ${this.getStderr()}`,
          ),
        );
      }
      this.rejectAllPending(
        new Error(`omp exited (code=${String(code)}, signal=${String(signal)})`),
      );
      this.exitResolve({ code, signal });
    });
  }

  static async spawn(options: OmpRpcSpawnOptions): Promise<{
    client: OmpRpcClient;
    ready: RpcReadyFrame;
    readyLatencyMs: number;
  }> {
    const t0 = performance.now();
    const client = new OmpRpcClient(options);
    const ready = await client.waitReady();
    const readyLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
    return { client, ready, readyLatencyMs };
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
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const waitForSettled = options?.waitForSettled ?? true;
    const id = `req_${this.nextReqId++}`;
    const events: RpcOutboundFrame[] = [];

    let promptResult: RpcPromptResultFrame | null = null;
    let settled = false;
    const { promise: donePromise, resolve: doneResolve, reject: doneReject } =
      Promise.withResolvers<void>();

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
      const ackDeferred = Promise.withResolvers<RpcResponseFrame>();
      const ackTimer = setTimeout(() => {
        this.pending.delete(id);
        ackDeferred.reject(new Error(`prompt ack (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        command: "prompt",
        resolve: ackDeferred.resolve,
        reject: ackDeferred.reject,
        timer: ackTimer,
      });
      const payload: Record<string, unknown> = { id, type: "prompt", message };
      if (options?.streamingBehavior) {
        payload.streamingBehavior = options.streamingBehavior;
      }
      this.sendRaw(payload);
      const response = await ackDeferred.promise;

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
    const timeoutMs = options?.timeoutMs ?? 60_000;
    const deltas: string[] = [];
    let targetRecordId: string | null = null;
    let finalFrame: RpcBtwRecordFrame | null = null;

    const { promise: donePromise, resolve: doneResolve, reject: doneReject } =
      Promise.withResolvers<void>();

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
    }
  }

  async getProcessRssMb(): Promise<number> {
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
      if (this.proc.stdin.writable) {
        this.proc.stdin.end();
      }
    }

    const timeoutDeferred = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      this.proc.kill("SIGKILL");
      timeoutDeferred.reject(
        new Error(`Timed out waiting for omp graceful close after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    void this.exitPromise.finally(() => clearTimeout(timer));

    return Promise.race([this.exitPromise, timeoutDeferred.promise]);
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
      const reassembled = this.handleChunk(parsed as unknown as RpcChunkFrame);
      if (!reassembled) return;
      parsed = reassembled;
    } else if (this.activeChunk !== null) {
      this.activeChunk = null;
    }

    this.frames.push(parsed);

    if (parsed.type === "ready" && !this.readyFrame) {
      clearTimeout(startupTimer);
      this.readyFrame = parsed as RpcReadyFrame;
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
        void Promise.resolve(handler(frame)).catch((err) => {
          this.sendHostToolResult(
            frame.id,
            `Host tool error: ${err instanceof Error ? err.message : String(err)}`,
            { isError: true },
          );
        });
      }
    }

    if (parsed.type === "host_uri_request" && this.hostUriHandler) {
      const frame = parsed as RpcHostUriRequestFrame;
      void Promise.resolve(this.hostUriHandler(frame)).catch((err) => {
        this.sendHostUriResult(frame.id, {
          isError: true,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    if (parsed.type === "extension_ui_request" && this.extensionUiHandler) {
      const frame = parsed as RpcExtensionUiRequestFrame;
      void Promise.resolve(this.extensionUiHandler(frame)).catch(() => {
        // Handler errors surface through caller assertions or timeout.
      });
    }

    for (const listener of this.frameListeners) {
      try {
        void listener(parsed);
      } catch {
        // Isolate listener exceptions from transport loop.
      }
    }
  }

  private handleChunk(frame: RpcChunkFrame): RpcOutboundFrame | null {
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
    return JSON.parse(full.toString("utf8")) as RpcOutboundFrame;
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
