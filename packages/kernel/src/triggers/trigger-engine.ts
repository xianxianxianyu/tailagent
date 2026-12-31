import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { KernelEventBus } from "../events/event-bus.ts";
import { sha256Hex } from "../omp-pool/host-tools.ts";
import type { RoomBus } from "../rooms/room-bus.ts";
import type {
  RoomParticipant,
  TriggerEvent,
  TriggerKind,
  TriggerRunRecord,
  TriggerSpec,
} from "../types.ts";
import type { MountedWorkspace, WorkspaceManager } from "../workspace/workspace-manager.ts";

/**
 * Minimal deterministic parser supporting `.json` and simple `.yml`/`.yaml` automation definitions
 * without pulling external dependencies.
 */
export function parseAutomationFile(content: string, filePath: string): Record<string, unknown> {
  if (filePath.endsWith(".json")) {
    return JSON.parse(content) as Record<string, unknown>;
  }
  // Simple indentation-based YAML parser for declarative TriggerSpec files.
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; obj: Record<string, unknown> }> = [
    { indent: -1, obj: root },
  ];

  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/#.*$/, "");
    if (!cleaned.trim()) continue;
    const indent = cleaned.search(/\S/);
    const trimmed = cleaned.trim();
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    const valRaw = trimmed.slice(colon + 1).trim();

    while (stack.length > 1 && stack.at(-1)!.indent >= indent) {
      stack.pop();
    }
    const parent = stack.at(-1)!.obj;
    if (valRaw === "") {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, obj: child });
    } else {
      parent[key] = parseYamlScalar(valRaw);
    }
  }
  return root;
}

function parseYamlScalar(raw: string): unknown {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

export interface FireTriggerResult {
  status: "fired" | "blocked_max_hops" | "deduped";
  trigger: TriggerSpec;
  event: TriggerEvent;
  roomId: string | null;
  messageId: string | null;
  wakeupPromise: Promise<unknown>;
}

/**
 * Plane 3 Declarative Trigger Engine (INV-8: ZERO AI logic).
 * Scans `<home>/.tailagent/config/automations/*.json|*.yml` and mounted
 * `<workdir>/.tailagent/config/automations/*.json|*.yml`, fires deterministic
 * `TriggerEvent` envelopes into target/fresh Automation Rooms, and lets RoomBus wake agents.
 */
export class TriggerEngine {
  private readonly workspaceManager: WorkspaceManager;
  private readonly roomBus: RoomBus;
  private readonly eventBus: KernelEventBus;

  private readonly intervalTimers = new Map<string, NodeJS.Timeout>();
  private readonly fsWatchers = new Map<string, FSWatcher>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private unsubscribeEvents: (() => void) | null = null;

  constructor(deps: {
    workspaceManager: WorkspaceManager;
    roomBus: RoomBus;
    eventBus: KernelEventBus;
  }) {
    this.workspaceManager = deps.workspaceManager;
    this.roomBus = deps.roomBus;
    this.eventBus = deps.eventBus;
  }

  async start(): Promise<void> {
    this.stopWatchers();
    await this.scanAllWorkspaces();
    this.unsubscribeEvents = this.eventBus.subscribe((evt) => {
      if (evt.type === "room_archived") {
        void this.handleRoomArchived(evt).catch(() => {});
      }
    });
  }

  stop(): void {
    this.stopWatchers();
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
  }

  private stopWatchers(): void {
    for (const timer of this.intervalTimers.values()) clearInterval(timer);
    this.intervalTimers.clear();
    for (const watcher of this.fsWatchers.values()) watcher.close();
    this.fsWatchers.clear();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
  }

  async scanAllWorkspaces(): Promise<TriggerSpec[]> {
    const discovered: TriggerSpec[] = [];
    for (const ws of this.workspaceManager.listWorkspaces()) {
      const specs = await this.scanWorkspaceAutomations(ws);
      discovered.push(...specs);
    }
    return discovered;
  }

  async scanWorkspaceAutomations(ws: MountedWorkspace): Promise<TriggerSpec[]> {
    const dir = ws.workdir.layout.automationsDir;
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }

    const specs: TriggerSpec[] = [];
    for (const file of files) {
      if (!file.endsWith(".json") && !file.endsWith(".yml") && !file.endsWith(".yaml")) {
        continue;
      }
      const fullPath = path.join(dir, file);
      try {
        const raw = await readFile(fullPath, "utf8");
        const parsed = parseAutomationFile(raw, fullPath);
        const spec = this.normalizeSpec(parsed, ws, path.basename(file, path.extname(file)));
        ws.db.upsertAutomation(spec);
        this.activateRuntimeListener(ws, spec);
        specs.push(spec);
      } catch {
        // Ignore malformed automation files rather than failing daemon startup.
      }
    }
    return specs;
  }

  /**
   * Creates/updates an automation declaratively in `<workdir>/.tailagent/config/automations/<id>.json`
   * AND registers it in workspace DB + live listeners so disk remains sole source of truth.
   */
  async registerAutomation(input: {
    id?: string;
    workspaceSlug?: string;
    name: string;
    kind: TriggerKind;
    enabled?: boolean;
    config?: Record<string, unknown>;
    targetRoomMode?: "existing" | "fresh";
    targetRoomId?: string;
    boundRole?: "chat" | "director";
    maxHops?: number;
  }): Promise<TriggerSpec> {
    const ws =
      input.workspaceSlug && input.workspaceSlug !== "home"
        ? this.workspaceManager.getWorkspaceBySlug(input.workspaceSlug)
        : this.workspaceManager.getHome();
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceSlug}`);

    const spec: TriggerSpec = {
      id: input.id ?? `trig_${randomUUID().slice(0, 10)}`,
      workdirId: ws.workdir.id,
      name: input.name,
      kind: input.kind,
      enabled: input.enabled ?? true,
      config: input.config ?? {},
      targetRoomMode: input.targetRoomMode ?? "fresh",
      ...(input.targetRoomId ? { targetRoomId: input.targetRoomId } : {}),
      boundRole: input.boundRole ?? "director",
      maxHops: input.maxHops ?? 6,
    };

    await mkdir(ws.workdir.layout.automationsDir, { recursive: true });
    const filePath = path.join(ws.workdir.layout.automationsDir, `${spec.id}.json`);
    await writeFile(filePath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    ws.db.upsertAutomation(spec);
    this.activateRuntimeListener(ws, spec);
    return spec;
  }

  listAutomations(workspaceSlug?: string): TriggerSpec[] {
    const workspaces = workspaceSlug
      ? [this.workspaceManager.getWorkspaceBySlug(workspaceSlug)].filter(
          (w): w is MountedWorkspace => w !== null,
        )
      : this.workspaceManager.listWorkspaces();
    const out: TriggerSpec[] = [];
    for (const ws of workspaces) {
      out.push(...ws.db.listAutomations());
    }
    return out;
  }

  findAutomation(triggerId: string): { workspace: MountedWorkspace; spec: TriggerSpec } | null {
    for (const ws of this.workspaceManager.listWorkspaces()) {
      const spec = ws.db.getAutomation(triggerId);
      if (spec) return { workspace: ws, spec };
    }
    return null;
  }

  async fireTrigger(
    triggerId: string,
    options?: {
      payload?: Record<string, unknown>;
      correlationId?: string;
      hopCount?: number;
      dedupeKey?: string;
      awaitWakeups?: boolean;
    },
  ): Promise<FireTriggerResult> {
    const found = this.findAutomation(triggerId);
    if (!found) {
      throw new Error(`Automation trigger not found: ${triggerId}`);
    }
    const { workspace, spec } = found;
    const payload = options?.payload ?? {};
    const correlationId = options?.correlationId ?? `corr_${randomUUID().slice(0, 12)}`;
    const hopCount = options?.hopCount ?? 0;
    const firedAt = Date.now();
    const dedupeKey =
      options?.dedupeKey ??
      `${spec.id}:${correlationId}:${hopCount}:${sha256Hex(JSON.stringify(payload)).slice(0, 12)}`;

    const event: TriggerEvent = {
      triggerId: spec.id,
      triggerName: spec.name,
      triggerKind: spec.kind,
      workdirId: workspace.workdir.id,
      correlationId,
      hopCount,
      firedAt,
      dedupeKey,
      payload,
    };

    // Enforce max_hops loop breaker cleanly before creating rooms or waking agents.
    if (hopCount >= spec.maxHops) {
      const blockedRun: TriggerRunRecord = {
        id: `trun_${randomUUID().slice(0, 10)}`,
        triggerId: spec.id,
        triggerKind: spec.kind,
        dedupeKey,
        correlationId,
        hopCount,
        roomId: null,
        roomMessageId: null,
        payload,
        status: "blocked_max_hops",
        firedAt,
      };
      workspace.db.recordTriggerRun(blockedRun);
      return {
        status: "blocked_max_hops",
        trigger: spec,
        event,
        roomId: null,
        messageId: null,
        wakeupPromise: Promise.resolve([]),
      };
    }

    const boundSessionId =
      spec.boundRole === "chat"
        ? workspace.workdir.chatSessionId
        : workspace.workdir.directorSessionId ?? workspace.workdir.chatSessionId;

    let roomId: string;
    if (spec.targetRoomMode === "existing" && spec.targetRoomId) {
      roomId = spec.targetRoomId;
    } else {
      const participants: RoomParticipant[] = [
        {
          kind: "session",
          id: boundSessionId,
          workdirSlug: workspace.workdir.slug,
          role: spec.boundRole,
        },
      ];
      const room = this.roomBus.createRoom({
        name: `Automation: ${spec.name}`,
        kind: "automation",
        ownerWorkspaceSlug: workspace.workdir.slug,
        participants,
        maxHops: spec.maxHops,
      });
      roomId = room.id;
    }

    const runId = `trun_${randomUUID().slice(0, 10)}`;
    const inserted = workspace.db.recordTriggerRun({
      id: runId,
      triggerId: spec.id,
      triggerKind: spec.kind,
      dedupeKey,
      correlationId,
      hopCount,
      roomId,
      roomMessageId: null,
      payload,
      status: "fired",
      firedAt,
    });

    if (!inserted) {
      return {
        status: "deduped",
        trigger: spec,
        event,
        roomId,
        messageId: null,
        wakeupPromise: Promise.resolve([]),
      };
    }

    const posted = await this.roomBus.postMessage({
      roomId,
      senderKind: "trigger",
      senderId: spec.id,
      messageType: "trigger_event",
      mentions: [boundSessionId],
      body: `[TriggerEvent] ${spec.name} (${spec.kind}) fired for workspace "${workspace.workdir.slug}".`,
      structuredPayload: {
        triggerEvent: event,
      },
      hopCount,
      awaitWakeups: options?.awaitWakeups ?? false,
    });

    // Update room_message_id on trigger_runs record.
    workspace.db.db
      .prepare("UPDATE trigger_runs SET room_message_id = ? WHERE id = ?")
      .run(posted.envelope.id, runId);

    this.eventBus.emit({
      type: "trigger_fired",
      trigger: spec,
      event,
      roomId,
      messageId: posted.envelope.id,
      timestamp: Date.now(),
    });

    return {
      status: "fired",
      trigger: spec,
      event,
      roomId,
      messageId: posted.envelope.id,
      wakeupPromise: posted.wakeupPromise,
    };
  }

  private activateRuntimeListener(ws: MountedWorkspace, spec: TriggerSpec): void {
    // Clear previous listener for this trigger ID if re-registered.
    const prevTimer = this.intervalTimers.get(spec.id);
    if (prevTimer) {
      clearInterval(prevTimer);
      this.intervalTimers.delete(spec.id);
    }
    const prevWatcher = this.fsWatchers.get(spec.id);
    if (prevWatcher) {
      prevWatcher.close();
      this.fsWatchers.delete(spec.id);
    }

    if (!spec.enabled) return;

    if (spec.kind === "interval" || spec.kind === "cron") {
      const intervalMs = Number(spec.config.intervalMs ?? 0);
      if (intervalMs > 0) {
        const timer = setInterval(() => {
          const bucket = Math.floor(Date.now() / intervalMs);
          void this.fireTrigger(spec.id, {
            payload: { tick: bucket },
            dedupeKey: `${spec.id}:interval:${bucket}`,
          }).catch(() => {});
        }, intervalMs);
        timer.unref?.();
        this.intervalTimers.set(spec.id, timer);
      }
      return;
    }

    if (spec.kind === "fs.changed" || spec.kind === "fswatch") {
      const watchPath =
        typeof spec.config.path === "string"
          ? path.resolve(ws.workdir.layout.rootPath, spec.config.path)
          : ws.workdir.layout.rootPath;
      const debounceMs = Math.max(50, Number(spec.config.debounceMs ?? 300));
      try {
        const watcher = watch(watchPath, { recursive: false }, (eventType, filename) => {
          if (filename && String(filename).includes(".tailagent")) return;
          clearTimeout(this.debounceTimers.get(spec.id));
          const timer = setTimeout(() => {
            this.debounceTimers.delete(spec.id);
            void this.fireTrigger(spec.id, {
              payload: { eventType, filename: filename ?? null, path: watchPath },
              dedupeKey: `${spec.id}:fs:${Date.now()}`,
            }).catch(() => {});
          }, debounceMs);
          timer.unref?.();
          this.debounceTimers.set(spec.id, timer);
        });
        watcher.on("error", () => {});
        this.fsWatchers.set(spec.id, watcher);
      } catch {
        // Ignore watch errors on nonexistent paths.
      }
    }
  }

  private async handleRoomArchived(evt: {
    roomId: string;
    roomKind: string;
    ownerWorkdirId: string;
    correlationId?: string;
    hopCount?: number;
  }): Promise<void> {
    const correlationId = evt.correlationId ?? `corr_room_${evt.roomId}`;
    const nextHop = (evt.hopCount ?? 0) + 1;

    for (const ws of this.workspaceManager.listWorkspaces()) {
      for (const spec of ws.db.listAutomations()) {
        if (!spec.enabled || spec.kind !== "room.archived") continue;
        // Filter by configured roomKind or workspace if specified.
        if (
          typeof spec.config.roomKind === "string" &&
          spec.config.roomKind !== evt.roomKind
        ) {
          continue;
        }
        if (
          typeof spec.config.sourceRoomId === "string" &&
          spec.config.sourceRoomId !== evt.roomId
        ) {
          continue;
        }
        if (
          ws.workdir.kind === "project" &&
          ws.workdir.id !== evt.ownerWorkdirId
        ) {
          continue;
        }
        await this.fireTrigger(spec.id, {
          payload: {
            archivedRoomId: evt.roomId,
            archivedRoomKind: evt.roomKind,
            ownerWorkdirId: evt.ownerWorkdirId,
          },
          correlationId,
          hopCount: nextHop,
          dedupeKey: `${spec.id}:room_archived:${evt.roomId}:${correlationId}:${nextHop}`,
        });
      }
    }
  }

  private normalizeSpec(
    raw: Record<string, unknown>,
    ws: MountedWorkspace,
    fallbackId: string,
  ): TriggerSpec {
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    const kind = (typeof raw.kind === "string" ? raw.kind : "manual") as TriggerKind;
    const enabled = raw.enabled !== false;
    const config =
      raw.config && typeof raw.config === "object" && !Array.isArray(raw.config)
        ? (raw.config as Record<string, unknown>)
        : {};
    const targetRoomMode = raw.targetRoomMode === "existing" ? "existing" : "fresh";
    const targetRoomId = typeof raw.targetRoomId === "string" ? raw.targetRoomId : undefined;
    const boundRole = raw.boundRole === "chat" ? "chat" : "director";
    const maxHops = Number(raw.maxHops ?? 6) || 6;

    return {
      id,
      workdirId: ws.workdir.id,
      name,
      kind,
      enabled,
      config,
      targetRoomMode,
      ...(targetRoomId ? { targetRoomId } : {}),
      boundRole,
      maxHops,
    };
  }
}
