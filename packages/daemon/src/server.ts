import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TailAgentKernel,
  type OmpClientFactory,
  type PlanStatus,
  type RoomKind,
  type RoomMessageType,
  type RoomParticipant,
  type TriggerKind,
} from "@tailagent/kernel";

export interface TailagentDaemonOptions {
  host?: string;
  port?: number;
  homeDir?: string;
  webDistDir?: string;
  ompBin?: string;
  clientFactory?: OmpClientFactory;
  idleTtlOverrideMs?: number;
}

const DEFAULT_WEB_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../web/dist",
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 4 * 1024 * 1024) {
      throw Object.assign(new Error("Request body exceeds 4 MiB limit"), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw Object.assign(new Error("JSON body must be an object"), { statusCode: 400 });
  } catch (err) {
    if (err && typeof err === "object" && "statusCode" in err) throw err;
    throw Object.assign(new Error("Invalid JSON request body"), { statusCode: 400 });
  }
}

function mapErrorStatus(err: unknown): number {
  if (!err || typeof err !== "object") return 500;
  const e = err as { statusCode?: number; code?: string; message?: string };
  if (typeof e.statusCode === "number") return e.statusCode;
  if (
    e.code === "PLAN_HASH_MISMATCH" ||
    e.code === "PLAN_NOT_APPROVED" ||
    e.code === "WORKTREE_WRITE_LOCK_CONFLICT" ||
    e.code === "BLIND_SESSION_REUSE_FORBIDDEN"
  ) {
    return 409;
  }
  if (typeof e.message === "string" && /not found/i.test(e.message)) {
    return 404;
  }
  if (typeof e.message === "string" && /required|invalid|must be|cannot unmount|reserved/i.test(e.message)) {
    return 400;
  }
  return 500;
}

export class TailagentDaemon {
  readonly host: string;
  readonly configuredPort: number;
  readonly homeDir: string;
  readonly webDistDir: string;
  readonly kernel: TailAgentKernel;

  private server: Server | null = null;
  private boundPort = 0;
  private readonly sseClients = new Set<ServerResponse>();
  private unsubscribeEvents: (() => void) | null = null;
  private sseHeartbeatTimer: NodeJS.Timeout | null = null;
  private startedAt = 0;

  constructor(options: TailagentDaemonOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.configuredPort = options.port ?? 7421;
    this.homeDir = path.resolve(
      options.homeDir ?? path.join(os.homedir(), ".tailagent-home"),
    );
    this.webDistDir = path.resolve(options.webDistDir ?? DEFAULT_WEB_DIST_DIR);
    this.kernel = new TailAgentKernel({
      homeDir: this.homeDir,
      ompBin: options.ompBin,
      clientFactory: options.clientFactory,
      idleTtlOverrideMs: options.idleTtlOverrideMs,
    });
  }

  get port(): number {
    return this.boundPort || this.configuredPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    await this.kernel.boot();

    this.unsubscribeEvents = this.kernel.eventBus.subscribe((evt) => {
      const payload = `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
      for (const client of this.sseClients) {
        if (!client.writableEnded) {
          client.write(payload);
        }
      }
    });

    this.sseHeartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        if (!client.writableEnded) {
          client.write(`: heartbeat ${Date.now()}\n\n`);
        }
      }
    }, 15_000);
    this.sseHeartbeatTimer.unref?.();

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const status = mapErrorStatus(err);
          const code =
            err && typeof err === "object" && "code" in err && typeof err.code === "string"
              ? err.code
              : undefined;
          sendJson(res, status, {
            error: err instanceof Error ? err.message : String(err),
            ...(code ? { code } : {}),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once("error", reject);
    server.listen(this.configuredPort, this.host, () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo | null;
      this.boundPort = addr?.port ?? this.configuredPort;
      this.startedAt = Date.now();
      resolve();
    });
    await promise;
    this.server = server;

    return { host: this.host, port: this.port, baseUrl: this.baseUrl };
  }

  async stop(): Promise<void> {
    clearInterval(this.sseHeartbeatTimer ?? undefined);
    this.sseHeartbeatTimer = null;

    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed client sockets.
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      const { promise, resolve } = Promise.withResolvers<void>();
      srv.close(() => resolve());
      srv.closeAllConnections?.();
      await promise;
    }

    await this.kernel.shutdown();
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${this.host}:${this.port}`}`);
    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      await this.handleApi(method, pathname, url.searchParams, req, res);
      return;
    }

    if (method === "GET" || method === "HEAD") {
      await this.serveStaticFrontend(pathname, res);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  private async handleApi(
    method: string,
    pathname: string,
    params: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    // --- Health ---
    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        homeDir: this.homeDir,
        uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
        workspaces: this.kernel.workspaceManager.listWorkspaces().length,
        pendingApprovals: this.kernel.processPool.listPendingApprovals().length,
      });
      return;
    }

    // --- SSE Event Stream ---
    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => {
        this.sseClients.delete(res);
      });
      return;
    }

    // --- Workspaces ---
    if (method === "GET" && pathname === "/api/workspaces") {
      const workspaces = this.kernel.workspaceManager.listWorkspaces().map((ws) => ({
        ...ws.workdir,
        roomsCount: ws.db.listRooms().length,
        sessionsCount: ws.db.listSessions().length,
      }));
      sendJson(res, 200, { workspaces });
      return;
    }

    if (method === "POST" && pathname === "/api/workspaces") {
      const body = await readJsonBody(req);
      const repoPath = typeof body.repoPath === "string" ? body.repoPath.trim() : "";
      if (!repoPath) {
        sendJson(res, 400, { error: "repoPath is required" });
        return;
      }
      const mounted = await this.kernel.mountWorkspace(repoPath, {
        slug: typeof body.slug === "string" ? body.slug : undefined,
        name: typeof body.name === "string" ? body.name : undefined,
      });
      sendJson(res, 201, { workspace: mounted.workdir });
      return;
    }

    const wsDeleteMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && wsDeleteMatch?.[1]) {
      const slug = decodeURIComponent(wsDeleteMatch[1]);
      const removed = await this.kernel.unmountWorkspace(slug);
      if (!removed) {
        sendJson(res, 404, { error: `Workspace not found: ${slug}` });
        return;
      }
      sendJson(res, 200, { unmounted: slug });
      return;
    }

    // --- Rooms ---
    if (method === "GET" && pathname === "/api/rooms") {
      const kind = params.get("kind") as RoomKind | null;
      const workspaceSlug = params.get("workspace") ?? undefined;
      const rooms = this.kernel.roomBus.listRooms({
        ...(kind ? { kind } : {}),
        ...(workspaceSlug ? { workspaceSlug } : {}),
      });
      sendJson(res, 200, { rooms });
      return;
    }

    if (method === "POST" && pathname === "/api/rooms") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const kind = (typeof body.kind === "string" ? body.kind : "human") as RoomKind;
      const participants = Array.isArray(body.participants)
        ? (body.participants as RoomParticipant[])
        : [];
      if (!name) {
        sendJson(res, 400, { error: "Room name is required" });
        return;
      }
      const room = this.kernel.roomBus.createRoom({
        id: typeof body.id === "string" ? body.id : undefined,
        name,
        kind,
        ownerWorkspaceSlug:
          typeof body.ownerWorkspaceSlug === "string" ? body.ownerWorkspaceSlug : undefined,
        participants,
        maxHops: typeof body.maxHops === "number" ? body.maxHops : undefined,
      });
      sendJson(res, 201, { room });
      return;
    }

    const roomMsgsMatch = /^\/api\/rooms\/([^/]+)\/messages$/.exec(pathname);
    if (roomMsgsMatch?.[1]) {
      const roomId = decodeURIComponent(roomMsgsMatch[1]);
      if (method === "GET") {
        const limit = Number(params.get("limit") ?? 100) || 100;
        const afterSeq = params.has("afterSeq") ? Number(params.get("afterSeq")) : undefined;
        const messages = this.kernel.roomBus.getMessages(roomId, { limit, afterSeq });
        sendJson(res, 200, { roomId, messages });
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const text = typeof body.body === "string" ? body.body : "";
        if (!text.trim()) {
          sendJson(res, 400, { error: "Message body is required" });
          return;
        }
        const resPost = await this.kernel.roomBus.postMessage({
          roomId,
          senderKind:
            typeof body.senderKind === "string"
              ? (body.senderKind as "human" | "session" | "trigger" | "system")
              : "human",
          senderId: typeof body.senderId === "string" ? body.senderId : "human",
          messageType:
            typeof body.messageType === "string"
              ? (body.messageType as RoomMessageType)
              : "chat",
          mentions: Array.isArray(body.mentions)
            ? body.mentions.filter((m): m is string => typeof m === "string")
            : undefined,
          body: text,
          structuredPayload:
            body.structuredPayload && typeof body.structuredPayload === "object"
              ? (body.structuredPayload as Record<string, unknown>)
              : undefined,
          hopCount: typeof body.hopCount === "number" ? body.hopCount : 0,
          awaitWakeups: body.awaitWakeups === true,
        });
        sendJson(res, 201, {
          message: resPost.envelope,
          wokenSessionIds: resPost.wokenSessionIds,
          blockedByMaxHops: resPost.blockedByMaxHops,
        });
        return;
      }
    }

    const roomArchiveMatch = /^\/api\/rooms\/([^/]+)\/archive$/.exec(pathname);
    if (method === "POST" && roomArchiveMatch?.[1]) {
      const roomId = decodeURIComponent(roomArchiveMatch[1]);
      const body = await readJsonBody(req);
      const room = this.kernel.roomBus.archiveRoom(roomId, {
        correlationId: typeof body.correlationId === "string" ? body.correlationId : undefined,
        hopCount: typeof body.hopCount === "number" ? body.hopCount : undefined,
      });
      sendJson(res, 200, { room });
      return;
    }

    // --- Live Session Panel ---
    if (method === "GET" && pathname === "/api/panel") {
      const sessions = this.kernel.getPanelSnapshot();
      const pendingApprovals = this.kernel.processPool.listPendingApprovals();
      const awaitingPlans = this.kernel.listPlans({ status: "awaiting_confirm" });
      sendJson(res, 200, {
        sessions,
        pendingApprovals,
        awaitingPlans,
        totals: {
          sessions: sessions.length,
          running: sessions.filter((s) => s.physicalState === "running").length,
          costUsd: sessions.reduce((acc, s) => acc + s.costUsd, 0),
          tokenIn: sessions.reduce((acc, s) => acc + s.tokenIn, 0),
          tokenOut: sessions.reduce((acc, s) => acc + s.tokenOut, 0),
        },
      });
      return;
    }

    // --- Sessions ---
    const sessionActionMatch =
      /^\/api\/sessions\/([^/]+)(?:\/(messages|steer|btw|abort|hibernate))?$/.exec(pathname);
    if (sessionActionMatch?.[1]) {
      const sessionId = decodeURIComponent(sessionActionMatch[1]);
      const action = sessionActionMatch[2];

      if (method === "GET" && !action) {
        const found = this.kernel.workspaceManager.findSessionOwner(sessionId);
        if (!found) {
          sendJson(res, 404, { error: `Session not found: ${sessionId}` });
          return;
        }
        sendJson(res, 200, {
          workspaceSlug: found.workspace.workdir.slug,
          session: found.session,
          interventions: found.workspace.db.listHumanInterventions({ sessionId }),
          pendingApprovals: this.kernel.processPool
            .listPendingApprovals(found.workspace.workdir.slug)
            .filter((a) => a.sessionId === sessionId),
        });
        return;
      }

      if (method === "GET" && action === "messages") {
        const limit = Number(params.get("limit") ?? 100) || 100;
        const messages = await this.kernel.getSessionMessages(sessionId, limit);
        sendJson(res, 200, { sessionId, messages });
        return;
      }

      if (method === "POST" && action === "steer") {
        const body = await readJsonBody(req);
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          sendJson(res, 400, { error: "message is required" });
          return;
        }
        const actor = typeof body.actor === "string" ? body.actor : "human";
        const result = await this.kernel.processPool.steer(sessionId, message, actor);
        sendJson(res, 200, { sessionId, ...result });
        return;
      }

      if (method === "POST" && action === "btw") {
        const body = await readJsonBody(req);
        const question = typeof body.question === "string" ? body.question.trim() : "";
        if (!question) {
          sendJson(res, 400, { error: "question is required" });
          return;
        }
        const result = await this.kernel.processPool.btw(sessionId, question);
        sendJson(res, 200, { sessionId, ...result });
        return;
      }

      if (method === "POST" && action === "abort") {
        const body = await readJsonBody(req);
        const actor = typeof body.actor === "string" ? body.actor : "human";
        const result = await this.kernel.processPool.abort(sessionId, actor);
        sendJson(res, 200, { sessionId, ...result });
        return;
      }

      if (method === "POST" && action === "hibernate") {
        const body = await readJsonBody(req);
        const hibernated = await this.kernel.processPool.hibernate(sessionId, {
          force: body.force === true,
        });
        sendJson(res, 200, { sessionId, hibernated });
        return;
      }
    }

    // --- Approvals ---
    if (method === "GET" && pathname === "/api/approvals") {
      const workspaceSlug = params.get("workspace") ?? undefined;
      sendJson(res, 200, {
        approvals: this.kernel.processPool.listPendingApprovals(workspaceSlug),
      });
      return;
    }

    const apprResolveMatch = /^\/api\/approvals\/([^/]+)\/resolve$/.exec(pathname);
    if (method === "POST" && apprResolveMatch?.[1]) {
      const approvalId = decodeURIComponent(apprResolveMatch[1]);
      const body = await readJsonBody(req);
      const approval = await this.kernel.processPool.resolveApproval(approvalId, {
        value: typeof body.value === "string" ? body.value : undefined,
        cancelled: body.cancelled === true,
        actor: typeof body.actor === "string" ? body.actor : "human",
      });
      sendJson(res, 200, { resolved: true, approval });
      return;
    }

    // --- Plans ---
    if (method === "GET" && pathname === "/api/plans") {
      const status = params.get("status") as PlanStatus | null;
      const workspaceSlug = params.get("workspace") ?? undefined;
      sendJson(res, 200, {
        plans: this.kernel.listPlans({
          ...(status ? { status } : {}),
          ...(workspaceSlug ? { workspaceSlug } : {}),
        }),
      });
      return;
    }

    const planConfirmMatch = /^\/api\/plans\/([^/]+)\/confirm$/.exec(pathname);
    if (method === "POST" && planConfirmMatch?.[1]) {
      const planId = decodeURIComponent(planConfirmMatch[1]);
      const body = await readJsonBody(req);
      const decision = body.decision;
      if (decision !== "approve" && decision !== "revise" && decision !== "reject") {
        sendJson(res, 400, { error: 'decision must be "approve", "revise", or "reject"' });
        return;
      }
      const plan = await this.kernel.orchestrator.confirmPlan(planId, {
        decision,
        expectedPlanHash:
          typeof body.planHash === "string"
            ? body.planHash
            : typeof body.expectedPlanHash === "string"
              ? body.expectedPlanHash
              : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        actor: typeof body.actor === "string" ? body.actor : "human",
        wakeDirector: body.wakeDirector !== false,
      });
      sendJson(res, 200, { plan });
      return;
    }

    // --- Runs & Manifests ---
    const runManifestMatch = /^\/api\/runs\/([^/]+)\/manifest$/.exec(pathname);
    if (method === "GET" && runManifestMatch?.[1]) {
      const runId = decodeURIComponent(runManifestMatch[1]);
      const manifest = this.kernel.orchestrator.getRunManifest(runId);
      if (!manifest) {
        sendJson(res, 404, { error: `Run not found: ${runId}` });
        return;
      }
      sendJson(res, 200, { manifest });
      return;
    }

    // --- Artifacts ---
    const artMatch = /^\/api\/artifacts\/([^/]+)$/.exec(pathname);
    if (method === "GET" && artMatch?.[1]) {
      const artifactId = decodeURIComponent(artMatch[1]);
      const ws = this.kernel.workspaceManager.findArtifactOwner(artifactId);
      if (!ws) {
        sendJson(res, 404, { error: `Artifact not found: ${artifactId}` });
        return;
      }
      const artifact = ws.db.getArtifact(artifactId)!;
      const content = await readFile(artifact.filePath, "utf8");
      sendJson(res, 200, { artifact, content });
      return;
    }

    // --- Archive Search ---
    if (method === "GET" && pathname === "/api/archive/search") {
      const q = params.get("q") ?? "";
      const workspaceSlug = params.get("workspace") ?? undefined;
      const limit = Number(params.get("limit") ?? 20) || 20;
      const results = this.kernel.searchArchive(q, { workspaceSlug, limit });
      sendJson(res, 200, { query: q, results });
      return;
    }

    // --- Automations ---
    if (method === "GET" && pathname === "/api/automations") {
      const workspaceSlug = params.get("workspace") ?? undefined;
      sendJson(res, 200, {
        automations: this.kernel.triggerEngine.listAutomations(workspaceSlug),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/automations") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const kind = (typeof body.kind === "string" ? body.kind : "manual") as TriggerKind;
      if (!name) {
        sendJson(res, 400, { error: "Automation name is required" });
        return;
      }
      const automation = await this.kernel.triggerEngine.registerAutomation({
        id: typeof body.id === "string" ? body.id : undefined,
        workspaceSlug:
          typeof body.workspaceSlug === "string" ? body.workspaceSlug : undefined,
        name,
        kind,
        enabled: body.enabled !== false,
        config:
          body.config && typeof body.config === "object"
            ? (body.config as Record<string, unknown>)
            : {},
        targetRoomMode: body.targetRoomMode === "existing" ? "existing" : "fresh",
        targetRoomId: typeof body.targetRoomId === "string" ? body.targetRoomId : undefined,
        boundRole: body.boundRole === "chat" ? "chat" : "director",
        maxHops: typeof body.maxHops === "number" ? body.maxHops : 6,
      });
      sendJson(res, 201, { automation });
      return;
    }

    const autoFireMatch = /^\/api\/automations\/([^/]+)\/fire$/.exec(pathname);
    if (method === "POST" && autoFireMatch?.[1]) {
      const triggerId = decodeURIComponent(autoFireMatch[1]);
      const body = await readJsonBody(req);
      const result = await this.kernel.triggerEngine.fireTrigger(triggerId, {
        payload:
          body.payload && typeof body.payload === "object"
            ? (body.payload as Record<string, unknown>)
            : {},
        correlationId:
          typeof body.correlationId === "string" ? body.correlationId : undefined,
        hopCount: typeof body.hopCount === "number" ? body.hopCount : 0,
        dedupeKey: typeof body.dedupeKey === "string" ? body.dedupeKey : undefined,
        awaitWakeups: body.awaitWakeups === true,
      });
      sendJson(res, 200, {
        status: result.status,
        trigger: result.trigger,
        event: result.event,
        roomId: result.roomId,
        messageId: result.messageId,
      });
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  private async serveStaticFrontend(pathname: string, res: ServerResponse): Promise<void> {
    let distExists = false;
    try {
      const st = await stat(this.webDistDir);
      distExists = st.isDirectory();
    } catch {
      distExists = false;
    }

    if (!distExists) {
      sendJson(res, 404, {
        error: "Frontend bundle not built (packages/web/dist missing); use /api/* endpoints.",
      });
      return;
    }

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(this.webDistDir, rel);
    if (!resolved.startsWith(this.webDistDir)) {
      sendJson(res, 403, { error: "Forbidden path" });
      return;
    }

    let filePath = resolved;
    try {
      const st = await stat(filePath);
      if (st.isDirectory()) {
        filePath = path.join(filePath, "index.html");
      }
    } catch {
      // SPA fallback to index.html for client-side routes.
      filePath = path.join(this.webDistDir, "index.html");
    }

    try {
      const data = await readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        "content-length": data.length,
      });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: "Static asset not found" });
    }
  }
}
