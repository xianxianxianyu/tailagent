import { randomUUID } from "node:crypto";
import { realpathSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { KernelEventBus } from "../events/event-bus.ts";
import { sha256Hex } from "../omp-pool/host-tools.ts";
import type { PlaybookRegistry } from "../playbooks/playbook-registry.ts";
import type { RoomBus } from "../rooms/room-bus.ts";
import type {
  RoomEnvelope,
  RoomParticipant,
  TriggerEvent,
  TriggerKind,
  TriggerRunRecord,
  TriggerSpec,
} from "../types.ts";
import {
  assertPathContainedInDir,
  resolveConfinedTargetPath,
  type MountedWorkspace,
  type WorkspaceManager,
} from "../workspace/workspace-manager.ts";

const AUTOMATION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function assertValidAutomationId(id: string): string {
  if (!AUTOMATION_ID_RE.test(id)) {
    const err = new Error(
      `Invalid automation id "${id}": must match ${AUTOMATION_ID_RE.source}`,
    );
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { statusCode?: number; code?: string }).code = "INVALID_AUTOMATION_ID";
    throw err;
  }
  return id;
}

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

export interface ParsedSlashCommand {
  command: string;
  args: string;
  since?: string;
}

/**
 * Deterministically parses a leading slash command such as `/overnight`, `/ketchup-video --since=12h`,
 * or `/ketchup 24h`. Returns null for non-slash messages.
 */
export function parseSlashCommand(body: string): ParsedSlashCommand | null {
  const trimmed = body.trim();
  const match = /^(\/[a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match?.[1]) return null;

  const command = match[1].toLowerCase();
  const args = (match[2] ?? "").trim();

  let since: string | undefined;
  const flagMatch = /(?:^|\s)(?:--since[=\s]+|since[=:])([^\s]+)/i.exec(args);
  if (flagMatch?.[1]) {
    since = flagMatch[1].trim();
  } else if (
    (command === "/ketchup" || command === "/ketchup-video") &&
    /^\d+\s*[smhd]$/i.test(args)
  ) {
    since = args.replace(/\s+/g, "");
  }

  return {
    command,
    args,
    ...(since ? { since } : {}),
  };
}

export interface FireTriggerResult {
  status: "fired" | "blocked_max_hops" | "deduped";
  trigger: TriggerSpec;
  event: TriggerEvent;
  roomId: string | null;
  messageId: string | null;
  wokenSessionIds?: string[];
  wakeupPromise: Promise<RoomEnvelope[]>;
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
  private readonly playbookRegistry: PlaybookRegistry | null;

  private readonly intervalTimers = new Map<string, NodeJS.Timeout>();
  private readonly fsWatchers = new Map<string, FSWatcher>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly triggerWorkspaceSlugs = new Map<string, string>();
  private unsubscribeEvents: (() => void) | null = null;

  constructor(deps: {
    workspaceManager: WorkspaceManager;
    roomBus: RoomBus;
    eventBus: KernelEventBus;
    playbookRegistry?: PlaybookRegistry;
  }) {
    this.workspaceManager = deps.workspaceManager;
    this.roomBus = deps.roomBus;
    this.eventBus = deps.eventBus;
    this.playbookRegistry = deps.playbookRegistry ?? null;
  }

  async start(): Promise<void> {
    this.stopWatchers();
    await this.scanAllWorkspaces();
    this.roomBus.setSlashCommandHandler(async (input) => {
      const res = await this.fireSlashTrigger(input);
      if (!res) return null;
      return {
        status: res.status,
        triggerId: res.trigger.id,
        playbookId: res.event.playbookId,
        roomId: res.roomId,
        messageId: res.messageId,
        wokenSessionIds: res.wokenSessionIds ?? [],
        wakeupPromise: res.wakeupPromise,
      };
    });
    this.unsubscribeEvents = this.eventBus.subscribe((evt) => {
      if (evt.type === "room_archived") {
        void this.handleRoomArchived(evt).catch(() => {});
      }
    });
  }

  stop(): void {
    this.stopWatchers();
    this.roomBus.setSlashCommandHandler(null);
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
  }

  private listenerKey(workspaceSlug: string, triggerId: string): string {
    return `${workspaceSlug}:${triggerId}`;
  }

  private assertTargetRoomAllowed(
    ws: MountedWorkspace,
    targetRoomMode: "existing" | "fresh",
    targetRoomId?: string,
  ): void {
    if (targetRoomMode !== "existing" || !targetRoomId) return;
    if (ws.workdir.kind === "home") return;
    const found = this.roomBus.getRoom(targetRoomId);
    if (!found || found.workspace.workdir.slug !== ws.workdir.slug) {
      const err = new Error(
        `INV-7 violation: workspace "${ws.workdir.slug}" automation cannot target room "${targetRoomId}" outside its own workspace`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
      (err as Error & { statusCode?: number; code?: string }).code = "INV7_VIOLATION";
      throw err;
    }
  }

  /**
   * Stops and removes all active interval timers, fs watchers, and debounce timers
   * registered by automations belonging to `workspaceSlug` (e.g. on unmountWorkspace).
   */
  cleanupWorkspace(workspaceSlug: string): void {
    for (const [key, slug] of this.triggerWorkspaceSlugs.entries()) {
      if (slug !== workspaceSlug) continue;
      this.clearTriggerListener(key);
    }
  }

  private clearTriggerListener(key: string): void {
    const timer = this.intervalTimers.get(key);
    if (timer) {
      clearInterval(timer);
      this.intervalTimers.delete(key);
    }
    const watcher = this.fsWatchers.get(key);
    if (watcher) {
      watcher.close();
      this.fsWatchers.delete(key);
    }
    const debounce = this.debounceTimers.get(key);
    if (debounce) {
      clearTimeout(debounce);
      this.debounceTimers.delete(key);
    }
    this.triggerWorkspaceSlugs.delete(key);
  }

  private stopWatchers(): void {
    for (const timer of this.intervalTimers.values()) clearInterval(timer);
    this.intervalTimers.clear();
    for (const watcher of this.fsWatchers.values()) watcher.close();
    this.fsWatchers.clear();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    this.triggerWorkspaceSlugs.clear();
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
        const safePath = await assertPathContainedInDir(dir, fullPath, `automation "${file}"`);
        const raw = await readFile(safePath, "utf8");
        const parsed = parseAutomationFile(raw, safePath);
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
    playbookId?: string;
    playbook_id?: string;
    maxHops?: number;
  }): Promise<TriggerSpec> {
    const ws =
      input.workspaceSlug && input.workspaceSlug !== "home"
        ? this.workspaceManager.getWorkspaceBySlug(input.workspaceSlug)
        : this.workspaceManager.getHome();
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceSlug}`);

    // B7: Strict allowlist on automation ID and containment within automationsDir.
    const specId = assertValidAutomationId(input.id ?? `trig_${randomUUID().slice(0, 10)}`);
    const playbookId =
      typeof input.playbookId === "string" && input.playbookId.trim()
        ? input.playbookId.trim()
        : typeof input.playbook_id === "string" && input.playbook_id.trim()
          ? input.playbook_id.trim()
          : undefined;

    const spec: TriggerSpec = {
      id: specId,
      workdirId: ws.workdir.id,
      name: input.name,
      kind: input.kind,
      enabled: input.enabled ?? true,
      config: input.config ?? {},
      targetRoomMode: input.targetRoomMode ?? "fresh",
      ...(input.targetRoomId ? { targetRoomId: input.targetRoomId } : {}),
      boundRole: input.boundRole ?? "director",
      ...(playbookId ? { playbookId } : {}),
      maxHops: input.maxHops ?? 6,
    };

    // B8: Enforce Two-Tier INV-7 on existing targetRoomId at registration time.
    this.assertTargetRoomAllowed(ws, spec.targetRoomMode, spec.targetRoomId);

    // B7: Validate fs.changed watchPath is strictly confined within realpath(workspace root) upfront.
    if (spec.kind === "fs.changed" || spec.kind === "fswatch") {
      const rawWatchPath = typeof spec.config.path === "string" ? spec.config.path : ".";
      await resolveConfinedTargetPath(ws.workdir.layout.rootPath, rawWatchPath, "fs.changed watch path");
    }

    await mkdir(ws.workdir.layout.automationsDir, { recursive: true });
    const realAutomationsDir = await realpath(ws.workdir.layout.automationsDir);
    const filePath = path.resolve(realAutomationsDir, `${spec.id}.json`);
    if (!filePath.startsWith(realAutomationsDir + path.sep)) {
      const err = new Error("Automation path escapes automations directory");
      (err as Error & { statusCode?: number }).statusCode = 400;
      throw err;
    }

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

  findAutomation(
    triggerId: string,
    workspaceSlug?: string,
  ): { workspace: MountedWorkspace; spec: TriggerSpec } | null {
    if (workspaceSlug) {
      const ws = this.workspaceManager.getWorkspaceBySlug(workspaceSlug);
      if (!ws) return null;
      const spec = ws.db.getAutomation(triggerId);
      return spec ? { workspace: ws, spec } : null;
    }
    for (const ws of this.workspaceManager.listWorkspaces()) {
      const spec = ws.db.getAutomation(triggerId);
      if (spec) return { workspace: ws, spec };
    }
    return null;
  }

  async fireTrigger(
    triggerId: string,
    options?: {
      workspaceSlug?: string;
      payload?: Record<string, unknown>;
      correlationId?: string;
      hopCount?: number;
      dedupeKey?: string;
      awaitWakeups?: boolean;
    },
  ): Promise<FireTriggerResult> {
    const found = this.findAutomation(triggerId, options?.workspaceSlug);
    if (!found) {
      throw new Error(
        options?.workspaceSlug
          ? `Automation trigger not found: ${triggerId} in workspace "${options.workspaceSlug}"`
          : `Automation trigger not found: ${triggerId}`,
      );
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
      workspaceSlug: workspace.workdir.slug,
      ...(spec.playbookId ? { playbookId: spec.playbookId } : {}),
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

    // Two-tier Brain Sovereignty (SPEC v1.2 §4.1):
    // - Tier 1 (<home>/.tailagent/config/automations/): owns Automation Room in Home, wakes Home.director directly.
    // - Tier 2 (<repo>/.tailagent/config/automations/): owns Automation Room locally, wakes <repo>.director directly (never bounces via Home).
    const boundSessionId =
      spec.boundRole === "chat"
        ? workspace.workdir.chatSessionId
        : workspace.workdir.directorSessionId ?? workspace.workdir.chatSessionId;

    let roomId: string;
    if (spec.targetRoomMode === "existing" && spec.targetRoomId) {
      this.assertTargetRoomAllowed(workspace, spec.targetRoomMode, spec.targetRoomId);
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
      // Tier 1 Home automations may optionally pre-invite target workspace directors into the Automation Room.
      if (workspace.workdir.kind === "home" && Array.isArray(spec.config.targetWorkspaces)) {
        for (const rawSlug of spec.config.targetWorkspaces) {
          if (typeof rawSlug !== "string") continue;
          const targetWs = this.workspaceManager.getWorkspaceBySlug(rawSlug.trim());
          if (targetWs?.workdir.directorSessionId) {
            participants.push({
              kind: "session",
              id: targetWs.workdir.directorSessionId,
              workdirSlug: targetWs.workdir.slug,
              role: "director",
            });
          }
        }
      }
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

    const playbookHint = spec.playbookId ? ` playbookId="${spec.playbookId}"` : "";
    const posted = await this.roomBus.postMessage({
      roomId,
      senderKind: "trigger",
      senderId: spec.id,
      messageType: "trigger_event",
      mentions: [boundSessionId],
      body: `[TriggerEvent] ${spec.name} (${spec.kind}) fired for workspace "${workspace.workdir.slug}"${playbookHint}.`,
      structuredPayload: {
        triggerEvent: event,
        ...(spec.playbookId ? { playbookId: spec.playbookId } : {}),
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
      wokenSessionIds: posted.wokenSessionIds,
      wakeupPromise: posted.wakeupPromise,
    };
  }

  /**
   * Plane 3 deterministic Slash Command Trigger router (zero AI logic, idempotent).
   * Matches leading `/command` messages in Home Direct Room against Home Playbooks' `triggers[]`
   * and fires a `TriggerEvent` (`triggerKind: "slash"`) into a fresh Home Automation Room waking `Home.director`.
   */
  async fireSlashTrigger(input: {
    roomId: string;
    messageId?: string;
    body: string;
    senderId?: string;
    hopCount?: number;
    dedupeKey?: string;
    awaitWakeups?: boolean;
  }): Promise<FireTriggerResult | null> {
    if (!this.playbookRegistry) return null;
    const parsed = parseSlashCommand(input.body);
    if (!parsed) return null;

    const home = this.workspaceManager.getHome();
    const homePlaybooks = await this.playbookRegistry.listPlaybooks("home");
    const matched = homePlaybooks.find(
      (pb) =>
        pb.scope === "home" &&
        pb.triggers.some((t) => t.trim().toLowerCase() === parsed.command),
    );
    if (!matched) return null;

    const maxHops = 6;
    const hopCount = input.hopCount ?? 0;
    const firedAt = Date.now();
    const correlationId = input.messageId
      ? `corr_slash_${input.messageId}`
      : `corr_slash_${randomUUID().slice(0, 10)}`;
    const dedupeKey =
      input.dedupeKey ??
      (input.messageId
        ? `slash:${input.roomId}:${input.messageId}:${matched.id}`
        : `slash:${input.roomId}:${parsed.command}:${sha256Hex(parsed.args).slice(0, 12)}`);

    const payload: Record<string, unknown> = {
      command: parsed.command,
      args: parsed.args,
      originatingRoomId: input.roomId,
      ...(parsed.since ? { since: parsed.since } : {}),
    };

    const spec: TriggerSpec = {
      id: `slash_${matched.id}`,
      workdirId: home.workdir.id,
      name: `${matched.title} (${parsed.command})`,
      kind: "slash",
      enabled: true,
      config: { command: parsed.command, playbookId: matched.id },
      targetRoomMode: "fresh",
      boundRole: "director",
      playbookId: matched.id,
      maxHops,
    };

    const event: TriggerEvent = {
      triggerId: spec.id,
      triggerName: spec.name,
      triggerKind: "slash",
      workdirId: home.workdir.id,
      workspaceSlug: home.workdir.slug,
      playbookId: matched.id,
      correlationId,
      hopCount,
      firedAt,
      dedupeKey,
      payload,
    };

    // Idempotency check BEFORE creating a fresh Automation Room so duplicate deliveries create zero orphan rooms.
    const existingRow = home.db.db
      .prepare("SELECT room_id, room_message_id FROM trigger_runs WHERE dedupe_key = ?")
      .get(dedupeKey) as { room_id?: string | null; room_message_id?: string | null } | undefined;
    if (existingRow) {
      return {
        status: "deduped",
        trigger: spec,
        event,
        roomId: existingRow.room_id ?? null,
        messageId: existingRow.room_message_id ?? null,
        wokenSessionIds: [],
        wakeupPromise: Promise.resolve([]),
      };
    }

    if (hopCount >= maxHops) {
      home.db.recordTriggerRun({
        id: `trun_${randomUUID().slice(0, 10)}`,
        triggerId: spec.id,
        triggerKind: "slash",
        dedupeKey,
        correlationId,
        hopCount,
        roomId: null,
        roomMessageId: null,
        payload,
        status: "blocked_max_hops",
        firedAt,
      });
      return {
        status: "blocked_max_hops",
        trigger: spec,
        event,
        roomId: null,
        messageId: null,
        wokenSessionIds: [],
        wakeupPromise: Promise.resolve([]),
      };
    }

    const directorSessionId = home.workdir.directorSessionId ?? home.workdir.chatSessionId;
    const room = this.roomBus.createRoom({
      name: `Automation: ${matched.title} (${parsed.command})`,
      kind: "automation",
      ownerWorkspaceSlug: "home",
      participants: [
        {
          kind: "session",
          id: directorSessionId,
          workdirSlug: home.workdir.slug,
          role: "director",
        },
      ],
      maxHops,
    });

    const trunId = `trun_${randomUUID().slice(0, 10)}`;
    const inserted = home.db.recordTriggerRun({
      id: trunId,
      triggerId: spec.id,
      triggerKind: "slash",
      dedupeKey,
      correlationId,
      hopCount,
      roomId: room.id,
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
        roomId: room.id,
        messageId: null,
        wokenSessionIds: [],
        wakeupPromise: Promise.resolve([]),
      };
    }

    const argsSuffix = parsed.args ? ` args="${parsed.args}"` : "";
    const posted = await this.roomBus.postMessage({
      roomId: room.id,
      senderKind: "trigger",
      senderId: spec.id,
      messageType: "trigger_event",
      mentions: [directorSessionId],
      body: `[SlashTrigger] ${parsed.command} matched playbook "${matched.id}" from ${input.roomId}${argsSuffix}. Load playbook "${matched.id}" and execute its SOP.`,
      structuredPayload: {
        triggerEvent: event,
        playbookId: matched.id,
        command: parsed.command,
        args: parsed.args,
        originatingRoomId: input.roomId,
        ...(parsed.since ? { since: parsed.since } : {}),
      },
      hopCount,
      awaitWakeups: input.awaitWakeups ?? false,
    });

    home.db.db
      .prepare("UPDATE trigger_runs SET room_message_id = ? WHERE id = ?")
      .run(posted.envelope.id, trunId);

    this.eventBus.emit({
      type: "trigger_fired",
      trigger: spec,
      event,
      roomId: room.id,
      messageId: posted.envelope.id,
      timestamp: Date.now(),
    });

    return {
      status: "fired",
      trigger: spec,
      event,
      roomId: room.id,
      messageId: posted.envelope.id,
      wokenSessionIds: posted.wokenSessionIds,
      wakeupPromise: posted.wakeupPromise,
    };
  }

  private activateRuntimeListener(ws: MountedWorkspace, spec: TriggerSpec): void {
    const key = this.listenerKey(ws.workdir.slug, spec.id);
    // Clear previous interval, fs watcher, AND pending debounce timer on re-registration.
    this.clearTriggerListener(key);

    if (!spec.enabled) return;

    if (spec.kind === "interval" || spec.kind === "cron") {
      const intervalMs = Number(spec.config.intervalMs ?? 0);
      if (intervalMs > 0) {
        const timer = setInterval(() => {
          const bucket = Math.floor(Date.now() / intervalMs);
          void this.fireTrigger(spec.id, {
            workspaceSlug: ws.workdir.slug,
            payload: { tick: bucket },
            dedupeKey: `${key}:interval:${bucket}`,
          }).catch(() => {});
        }, intervalMs);
        timer.unref?.();
        this.intervalTimers.set(key, timer);
        this.triggerWorkspaceSlugs.set(key, ws.workdir.slug);
      }
      return;
    }

    if (spec.kind === "fs.changed" || spec.kind === "fswatch") {
      const debounceMs = Math.max(50, Number(spec.config.debounceMs ?? 300));
      try {
        // B7: Confine watchPath strictly within realpath(ws.workdir.layout.rootPath).
        const realRoot = realpathSync(ws.workdir.layout.rootPath);
        const candidateWatch =
          typeof spec.config.path === "string"
            ? path.resolve(realRoot, spec.config.path)
            : realRoot;
        if (candidateWatch !== realRoot && !candidateWatch.startsWith(realRoot + path.sep)) {
          return;
        }
        const watchPath = realpathSync(candidateWatch);
        if (watchPath !== realRoot && !watchPath.startsWith(realRoot + path.sep)) {
          return;
        }

        const watcher = watch(watchPath, { recursive: false }, (eventType, filename) => {
          if (filename && String(filename).includes(".tailagent")) return;
          clearTimeout(this.debounceTimers.get(key));
          const timer = setTimeout(() => {
            this.debounceTimers.delete(key);
            void this.fireTrigger(spec.id, {
              workspaceSlug: ws.workdir.slug,
              payload: { eventType, filename: filename ?? null, path: watchPath },
              dedupeKey: `${key}:fs:${Date.now()}`,
            }).catch(() => {});
          }, debounceMs);
          timer.unref?.();
          this.debounceTimers.set(key, timer);
        });
        watcher.on("error", () => {});
        this.fsWatchers.set(key, watcher);
        this.triggerWorkspaceSlugs.set(key, ws.workdir.slug);
      } catch {
        // Ignore watch errors on nonexistent or disallowed paths.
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
          workspaceSlug: ws.workdir.slug,
          payload: {
            archivedRoomId: evt.roomId,
            archivedRoomKind: evt.roomKind,
            ownerWorkdirId: evt.ownerWorkdirId,
          },
          correlationId,
          hopCount: nextHop,
          dedupeKey: `${ws.workdir.slug}:${spec.id}:room_archived:${evt.roomId}:${correlationId}:${nextHop}`,
        });
      }
    }
  }

  private normalizeSpec(
    raw: Record<string, unknown>,
    ws: MountedWorkspace,
    fallbackId: string,
  ): TriggerSpec {
    const rawId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
    const id = assertValidAutomationId(rawId);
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
    const rawPlaybookId = raw.playbook_id ?? raw.playbookId;
    const playbookId =
      typeof rawPlaybookId === "string" && rawPlaybookId.trim()
        ? rawPlaybookId.trim()
        : undefined;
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
      ...(playbookId ? { playbookId } : {}),
      maxHops,
    };
  }
}
