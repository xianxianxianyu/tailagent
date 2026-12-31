import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPathContainedInDir,
  TailAgentKernel,
  type DecisionStatus,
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
  allowedOrigins?: string[];
  ompBin?: string;
  clientFactory?: OmpClientFactory;
  idleTtlOverrideMs?: number;
}

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const MAX_DRAIN_AFTER_LIMIT_BYTES = 16 * 1024 * 1024;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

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
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const ARTIFACT_MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") return "invalid";
  if (totalSize <= 0) return "invalid";

  let start: number;
  let end: number;
  if (rawStart === "") {
    // Suffix byte range: bytes=-N
    const suffixLen = Number(rawEnd);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return "invalid";
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? totalSize - 1 : Number(rawEnd);
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return "invalid";
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error("Malformed percent-encoding in URL path"), { statusCode: 400 });
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers["content-length"];
  const declaredLen =
    typeof contentLengthHeader === "string" ? Number(contentLengthHeader) : Number.NaN;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BODY_BYTES;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      exceeded = true;
      chunks.length = 0;
      if (totalBytes > MAX_DRAIN_AFTER_LIMIT_BYTES) {
        req.destroy();
        break;
      }
      continue;
    }
    if (!exceeded) {
      chunks.push(buf);
    }
  }

  if (exceeded) {
    throw Object.assign(new Error("Request body exceeds 4 MiB limit"), {
      statusCode: 413,
      closeConnection: true,
    });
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
    e.code === "BLIND_SESSION_REUSE_FORBIDDEN" ||
    e.code === "PLAYBOOK_CYCLE_DETECTED" ||
    e.code === "PLAYBOOK_MAX_DEPTH_EXCEEDED" ||
    e.code === "DECISION_ALREADY_RESOLVED"
  ) {
    return 409;
  }
  if (e.code === "INV7_VIOLATION") {
    return 403;
  }
  if (e.code === "INVALID_DECISION_OPTION" || e.code === "INVALID_PLAYBOOK_ID") {
    return 400;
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
  readonly allowedOrigins: ReadonlySet<string>;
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
    this.allowedOrigins = new Set(
      (options.allowedOrigins ?? []).map((o) => o.trim()).filter(Boolean),
    );
    this.kernel = new TailAgentKernel({
      homeDir: this.homeDir,
      ompBin: options.ompBin,
      clientFactory: options.clientFactory,
      idleTtlOverrideMs: options.idleTtlOverrideMs,
    });
  }

  private isAllowedOrigin(origin: string | undefined): origin is string {
    if (!origin) return false;
    return LOOPBACK_ORIGIN_RE.test(origin) || this.allowedOrigins.has(origin);
  }

  private getCorsHeaders(req: IncomingMessage): Record<string, string> {
    const headers: Record<string, string> = { vary: "Origin" };
    const origin = req.headers.origin;
    if (this.isAllowedOrigin(origin)) {
      headers["access-control-allow-origin"] = origin;
      headers["access-control-allow-methods"] = "GET, HEAD, POST, PUT, DELETE, OPTIONS";
      headers["access-control-allow-headers"] = "content-type, range";
      headers["access-control-expose-headers"] = "content-range, accept-ranges, content-length";
    }
    return headers;
  }

  private sendJson(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body, "utf8"),
      ...this.getCorsHeaders(req),
      ...extraHeaders,
    });
    if ((req.method ?? "GET").toUpperCase() === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
  }

  private safeSseWrite(client: ServerResponse, chunk: string): void {
    if (client.writableEnded || client.destroyed) {
      this.sseClients.delete(client);
      return;
    }
    try {
      client.write(chunk);
    } catch {
      this.sseClients.delete(client);
      try {
        client.destroy();
      } catch {
        // Ignore socket teardown errors.
      }
    }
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
      for (const client of Array.from(this.sseClients)) {
        this.safeSseWrite(client, payload);
      }
    });

    this.sseHeartbeatTimer = setInterval(() => {
      const beat = `: heartbeat ${Date.now()}\n\n`;
      for (const client of Array.from(this.sseClients)) {
        this.safeSseWrite(client, beat);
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
          const closeConn =
            err && typeof err === "object" && "closeConnection" in err && err.closeConnection === true;
          this.sendJson(
            req,
            res,
            status,
            {
              error: err instanceof Error ? err.message : String(err),
              ...(code ? { code } : {}),
            },
            closeConn ? { connection: "close" } : undefined,
          );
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
      const origin = req.headers.origin;
      if (origin && !this.isAllowedOrigin(origin)) {
        this.sendJson(req, res, 403, { error: "Origin not allowed" });
        return;
      }
      res.writeHead(204, this.getCorsHeaders(req));
      res.end();
      return;
    }

    const rawPathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (
      rawPathname.startsWith("/api/runs/") &&
      rawPathname.includes("/artifacts/") &&
      /(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/i.test(rawPathname)
    ) {
      this.sendJson(req, res, 403, { error: "Forbidden artifact path" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${this.host}:${this.port}`}`);
    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      await this.handleApi(method, pathname, url.searchParams, req, res);
      return;
    }

    if (method === "GET" || method === "HEAD") {
      await this.serveStaticFrontend(pathname, method, req, res);
      return;
    }

    this.sendJson(req, res, 404, { error: "Not found" });
  }

  private async handleApi(
    method: string,
    pathname: string,
    params: URLSearchParams,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    // --- Health ---
    if ((method === "GET" || method === "HEAD") && pathname === "/api/health") {
      this.sendJson(req, res, 200, {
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
        ...this.getCorsHeaders(req),
      });
      this.sseClients.add(res);
      const cleanup = () => {
        this.sseClients.delete(res);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      this.safeSseWrite(
        res,
        `event: connected\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`,
      );
      return;
    }

    // --- Workspaces ---
    if (method === "GET" && pathname === "/api/workspaces") {
      const workspaces = this.kernel.workspaceManager.listWorkspaces().map((ws) => ({
        ...ws.workdir,
        roomsCount: ws.db.listRooms().length,
        sessionsCount: ws.db.listSessions().length,
      }));
      this.sendJson(req, res, 200, { workspaces });
      return;
    }

    if (method === "POST" && pathname === "/api/workspaces") {
      const body = await readJsonBody(req);
      const repoPath = typeof body.repoPath === "string" ? body.repoPath.trim() : "";
      if (!repoPath) {
        this.sendJson(req, res, 400, { error: "repoPath is required" });
        return;
      }
      const mounted = await this.kernel.mountWorkspace(repoPath, {
        slug: typeof body.slug === "string" ? body.slug : undefined,
        name: typeof body.name === "string" ? body.name : undefined,
      });
      this.sendJson(req, res, 201, { workspace: mounted.workdir });
      return;
    }

    const wsDeleteMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && wsDeleteMatch?.[1]) {
      const slug = safeDecodeParam(wsDeleteMatch[1]);
      const removed = await this.kernel.unmountWorkspace(slug);
      if (!removed) {
        this.sendJson(req, res, 404, { error: `Workspace not found: ${slug}` });
        return;
      }
      this.sendJson(req, res, 200, { unmounted: slug });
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
      this.sendJson(req, res, 200, { rooms });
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
        this.sendJson(req, res, 400, { error: "Room name is required" });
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
      this.sendJson(req, res, 201, { room });
      return;
    }

    const roomMsgsMatch = /^\/api\/rooms\/([^/]+)\/messages$/.exec(pathname);
    if (roomMsgsMatch?.[1]) {
      const roomId = safeDecodeParam(roomMsgsMatch[1]);
      if (method === "GET") {
        const limit = Number(params.get("limit") ?? 100) || 100;
        const afterSeq = params.has("afterSeq") ? Number(params.get("afterSeq")) : undefined;
        const messages = this.kernel.roomBus.getMessages(roomId, { limit, afterSeq });
        this.sendJson(req, res, 200, { roomId, messages });
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const text = typeof body.body === "string" ? body.body : "";
        if (!text.trim()) {
          this.sendJson(req, res, 400, { error: "Message body is required" });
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
        this.sendJson(req, res, 201, {
          message: resPost.envelope,
          wokenSessionIds: resPost.wokenSessionIds,
          blockedByMaxHops: resPost.blockedByMaxHops,
          ...(resPost.slashTrigger
            ? {
                slashTrigger: {
                  status: resPost.slashTrigger.status,
                  triggerId: resPost.slashTrigger.triggerId,
                  playbookId: resPost.slashTrigger.playbookId,
                  roomId: resPost.slashTrigger.roomId,
                  messageId: resPost.slashTrigger.messageId,
                },
              }
            : {}),
        });
        return;
      }
    }

    const roomArchiveMatch = /^\/api\/rooms\/([^/]+)\/archive$/.exec(pathname);
    if (method === "POST" && roomArchiveMatch?.[1]) {
      const roomId = safeDecodeParam(roomArchiveMatch[1]);
      const body = await readJsonBody(req);
      const room = this.kernel.roomBus.archiveRoom(roomId, {
        correlationId: typeof body.correlationId === "string" ? body.correlationId : undefined,
        hopCount: typeof body.hopCount === "number" ? body.hopCount : undefined,
      });
      this.sendJson(req, res, 200, { room });
      return;
    }

    // --- Live Session Panel ---
    if (method === "GET" && pathname === "/api/panel") {
      const sessions = this.kernel.getPanelSnapshot();
      const pendingApprovals = this.kernel.processPool.listPendingApprovals();
      const awaitingPlans = this.kernel.listPlans({ status: "awaiting_confirm" });
      this.sendJson(req, res, 200, {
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
      const sessionId = safeDecodeParam(sessionActionMatch[1]);
      const action = sessionActionMatch[2];

      if (method === "GET" && !action) {
        const found = this.kernel.workspaceManager.findSessionOwner(sessionId);
        if (!found) {
          this.sendJson(req, res, 404, { error: `Session not found: ${sessionId}` });
          return;
        }
        this.sendJson(req, res, 200, {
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
        this.sendJson(req, res, 200, { sessionId, messages });
        return;
      }

      if (method === "POST" && action === "steer") {
        const body = await readJsonBody(req);
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          this.sendJson(req, res, 400, { error: "message is required" });
          return;
        }
        const actor = typeof body.actor === "string" ? body.actor : "human";
        const result = await this.kernel.processPool.steer(sessionId, message, actor);
        this.sendJson(req, res, 200, { sessionId, ...result });
        return;
      }

      if (method === "POST" && action === "btw") {
        const body = await readJsonBody(req);
        const question = typeof body.question === "string" ? body.question.trim() : "";
        if (!question) {
          this.sendJson(req, res, 400, { error: "question is required" });
          return;
        }
        const result = await this.kernel.processPool.btw(sessionId, question);
        this.sendJson(req, res, 200, { sessionId, ...result });
        return;
      }

      if (method === "POST" && action === "abort") {
        const body = await readJsonBody(req);
        const actor = typeof body.actor === "string" ? body.actor : "human";
        const result = await this.kernel.processPool.abort(sessionId, actor);
        this.sendJson(req, res, 200, { sessionId, ...result });
        return;
      }

      if (method === "POST" && action === "hibernate") {
        const body = await readJsonBody(req);
        const hibernated = await this.kernel.processPool.hibernate(sessionId, {
          force: body.force === true,
        });
        this.sendJson(req, res, 200, { sessionId, hibernated });
        return;
      }
    }

    // --- Approvals ---
    if (method === "GET" && pathname === "/api/approvals") {
      const workspaceSlug = params.get("workspace") ?? undefined;
      this.sendJson(req, res, 200, {
        approvals: this.kernel.processPool.listPendingApprovals(workspaceSlug),
      });
      return;
    }

    const apprResolveMatch = /^\/api\/approvals\/([^/]+)\/resolve$/.exec(pathname);
    if (method === "POST" && apprResolveMatch?.[1]) {
      const approvalId = safeDecodeParam(apprResolveMatch[1]);
      const body = await readJsonBody(req);
      const approval = await this.kernel.processPool.resolveApproval(approvalId, {
        value: typeof body.value === "string" ? body.value : undefined,
        cancelled: body.cancelled === true,
        actor: typeof body.actor === "string" ? body.actor : "human",
      });
      this.sendJson(req, res, 200, { resolved: true, approval });
      return;
    }

    // --- Plans ---
    if (method === "GET" && pathname === "/api/plans") {
      const status = params.get("status") as PlanStatus | null;
      const workspaceSlug = params.get("workspace") ?? undefined;
      this.sendJson(req, res, 200, {
        plans: this.kernel.listPlans({
          ...(status ? { status } : {}),
          ...(workspaceSlug ? { workspaceSlug } : {}),
        }),
      });
      return;
    }

    const planConfirmMatch = /^\/api\/plans\/([^/]+)\/confirm$/.exec(pathname);
    if (method === "POST" && planConfirmMatch?.[1]) {
      const planId = safeDecodeParam(planConfirmMatch[1]);
      const body = await readJsonBody(req);
      const decision = body.decision;
      if (decision !== "approve" && decision !== "revise" && decision !== "reject") {
        this.sendJson(req, res, 400, { error: 'decision must be "approve", "revise", or "reject"' });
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
      this.sendJson(req, res, 200, { plan });
      return;
    }

    // --- Runs & Manifests ---
    const runManifestMatch = /^\/api\/runs\/([^/]+)\/manifest$/.exec(pathname);
    if (method === "GET" && runManifestMatch?.[1]) {
      const runId = safeDecodeParam(runManifestMatch[1]);
      const manifest = this.kernel.orchestrator.getRunManifest(runId);
      if (!manifest) {
        this.sendJson(req, res, 404, { error: `Run not found: ${runId}` });
        return;
      }
      this.sendJson(req, res, 200, { manifest });
      return;
    }

    // --- Run Artifact Streaming (GET / HEAD with HTTP Range 206 support) ---
    const runArtifactMatch = /^\/api\/runs\/([^/]+)\/([^/]+)\/artifacts\/(.+)$/.exec(pathname);
    if ((method === "GET" || method === "HEAD") && runArtifactMatch?.[1] && runArtifactMatch[2] && runArtifactMatch[3]) {
      const rawWsSlug = safeDecodeParam(runArtifactMatch[1]);
      const runId = safeDecodeParam(runArtifactMatch[2]);
      const rawRelSegments = runArtifactMatch[3].split("/").map((seg) => safeDecodeParam(seg));

      if (
        !runId ||
        runId === "." ||
        runId === ".." ||
        runId.includes("/") ||
        runId.includes("\\") ||
        runId.includes("\0")
      ) {
        this.sendJson(req, res, 403, { error: "Forbidden runId" });
        return;
      }
      if (
        rawRelSegments.length === 0 ||
        rawRelSegments.some(
          (seg) =>
            seg === "" ||
            seg === "." ||
            seg === ".." ||
            seg.includes("/") ||
            seg.includes("\\") ||
            seg.includes("\0"),
        )
      ) {
        this.sendJson(req, res, 403, { error: "Forbidden artifact path" });
        return;
      }

      const ws =
        rawWsSlug === "_auto"
          ? this.kernel.workspaceManager.findRunOwner(runId) ??
            this.kernel.workspaceManager.getHome()
          : this.kernel.workspaceManager.getWorkspaceBySlug(rawWsSlug);
      if (!ws) {
        this.sendJson(req, res, 404, { error: `Workspace not found: ${rawWsSlug}` });
        return;
      }

      const artifactsBaseDir = path.join(ws.workdir.layout.runsDir, runId, "artifacts");
      const candidatePath = path.resolve(artifactsBaseDir, ...rawRelSegments);
      if (
        candidatePath !== artifactsBaseDir &&
        !candidatePath.startsWith(artifactsBaseDir + path.sep)
      ) {
        this.sendJson(req, res, 403, { error: "Forbidden artifact path" });
        return;
      }

      await this.streamRunArtifact(
        ws.workdir.layout.runsDir,
        artifactsBaseDir,
        candidatePath,
        method,
        req,
        res,
      );
      return;
    }

    // --- Artifacts ---
    const artMatch = /^\/api\/artifacts\/([^/]+)$/.exec(pathname);
    if (method === "GET" && artMatch?.[1]) {
      const artifactId = safeDecodeParam(artMatch[1]);
      const ws = this.kernel.workspaceManager.findArtifactOwner(artifactId);
      if (!ws) {
        this.sendJson(req, res, 404, { error: `Artifact not found: ${artifactId}` });
        return;
      }
      const artifact = ws.db.getArtifact(artifactId)!;
      // B8: Verify artifact realpath stays strictly inside workspace runsDir (blocks symlink escape).
      const safePath = await assertPathContainedInDir(
        ws.workdir.layout.runsDir,
        artifact.filePath,
        `artifact "${artifactId}"`,
      );
      const content = await readFile(safePath, "utf8");
      this.sendJson(req, res, 200, { artifact, content });
      return;
    }

    // --- Archive Search ---
    if (method === "GET" && pathname === "/api/archive/search") {
      const q = params.get("q") ?? "";
      const workspaceSlug = params.get("workspace") ?? undefined;
      const limit = Number(params.get("limit") ?? 20) || 20;
      const results = this.kernel.searchArchive(q, { workspaceSlug, limit });
      this.sendJson(req, res, 200, { query: q, results });
      return;
    }

    // --- Playbooks (Statutory Law + Case Law injection) ---
    if (method === "GET" && pathname === "/api/playbooks") {
      const workspaceSlug = params.get("workspace") ?? undefined;
      const playbooks = workspaceSlug
        ? await this.kernel.listPlaybooks(workspaceSlug)
        : await this.kernel.listAllPlaybooks();
      this.sendJson(req, res, 200, { playbooks });
      return;
    }

    const playbookMatch = /^\/api\/playbooks\/(.+)$/.exec(pathname);
    if (method === "GET" && playbookMatch?.[1]) {
      const id = safeDecodeParam(playbookMatch[1]);
      const workspaceSlug = params.get("workspace") ?? undefined;
      const loaded = await this.kernel.loadPlaybook(id, workspaceSlug);
      this.sendJson(req, res, 200, loaded);
      return;
    }

    // --- Pending Decisions (Non-Stalling Autonomy Policy Gate) ---
    if (method === "GET" && pathname === "/api/decisions") {
      const rawStatus = params.get("status");
      let status: DecisionStatus | "all" = "open";
      if (rawStatus !== null) {
        if (
          rawStatus !== "all" &&
          rawStatus !== "open" &&
          rawStatus !== "resolved" &&
          rawStatus !== "dismissed"
        ) {
          this.sendJson(req, res, 400, {
            error: `Invalid status "${rawStatus}": expected "open", "resolved", "dismissed", or "all"`,
          });
          return;
        }
        status = rawStatus;
      }
      const workspaceSlug = params.get("workspace") ?? undefined;
      const runId = params.get("runId") ?? undefined;
      const decisions = this.kernel.listDecisions({
        status,
        ...(workspaceSlug ? { workspaceSlug } : {}),
        ...(runId ? { runId } : {}),
      });
      this.sendJson(req, res, 200, { decisions });
      return;
    }

    const decisionResolveMatch = /^\/api\/decisions\/([^/]+)\/resolve$/.exec(pathname);
    if (method === "POST" && decisionResolveMatch?.[1]) {
      const decisionId = safeDecodeParam(decisionResolveMatch[1]);
      const body = await readJsonBody(req);
      const option = typeof body.option === "string" ? body.option.trim() : "";
      if (!option) {
        this.sendJson(req, res, 400, { error: "option is required" });
        return;
      }
      let resolveStatus: "resolved" | "dismissed" = "resolved";
      if (body.status !== undefined) {
        if (body.status !== "resolved" && body.status !== "dismissed") {
          this.sendJson(req, res, 400, {
            error: `Invalid resolve status "${String(body.status)}": expected "resolved" or "dismissed"`,
          });
          return;
        }
        resolveStatus = body.status;
      }
      const workspaceSlug =
        typeof body.workspaceSlug === "string" && body.workspaceSlug.trim()
          ? body.workspaceSlug.trim()
          : typeof body.workspace === "string" && body.workspace.trim()
            ? body.workspace.trim()
            : undefined;
      const decision = this.kernel.resolveDecision(decisionId, {
        option,
        note: typeof body.note === "string" ? body.note : undefined,
        actor: typeof body.actor === "string" ? body.actor : "human",
        status: resolveStatus,
        ...(workspaceSlug ? { workspaceSlug } : {}),
      });
      this.sendJson(req, res, 200, { resolved: true, decision });
      return;
    }

    // --- Deterministic Activity Ledger ---
    if (method === "GET" && pathname === "/api/activity") {
      const since = params.get("since") ?? "24h";
      const rawScope = params.get("scope");
      let scope: "fleet" | "workspace" | undefined;
      if (rawScope !== null) {
        if (rawScope !== "fleet" && rawScope !== "workspace") {
          this.sendJson(req, res, 400, {
            error: `Invalid scope "${rawScope}": expected "fleet" or "workspace"`,
          });
          return;
        }
        scope = rawScope;
      }
      const workspaceParam = params.get("workspace");
      const workspacesCsv = params.get("workspaces");
      const workspaceSlugs = workspacesCsv
        ? workspacesCsv
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : workspaceParam
          ? [workspaceParam.trim()].filter(Boolean)
          : undefined;
      const digest = await this.kernel.queryActivity({
        since,
        scope,
        workspaceSlugs,
      });
      this.sendJson(req, res, 200, digest);
      return;
    }

    // --- Automations ---
    if (method === "GET" && pathname === "/api/automations") {
      const workspaceSlug = params.get("workspace") ?? undefined;
      this.sendJson(req, res, 200, {
        automations: this.kernel.triggerEngine.listAutomations(workspaceSlug),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/automations") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const kind = (typeof body.kind === "string" ? body.kind : "manual") as TriggerKind;
      if (!name) {
        this.sendJson(req, res, 400, { error: "Automation name is required" });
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
        playbookId:
          typeof body.playbookId === "string"
            ? body.playbookId
            : typeof body.playbook_id === "string"
              ? body.playbook_id
              : undefined,
        maxHops: typeof body.maxHops === "number" ? body.maxHops : 6,
      });
      this.sendJson(req, res, 201, { automation });
      return;
    }

    const autoFireMatch = /^\/api\/automations\/([^/]+)\/fire$/.exec(pathname);
    if (method === "POST" && autoFireMatch?.[1]) {
      const triggerId = safeDecodeParam(autoFireMatch[1]);
      const body = await readJsonBody(req);
      const workspaceSlug =
        typeof body.workspaceSlug === "string" && body.workspaceSlug.trim()
          ? body.workspaceSlug.trim()
          : params.get("workspace") ?? undefined;
      const result = await this.kernel.triggerEngine.fireTrigger(triggerId, {
        ...(workspaceSlug ? { workspaceSlug } : {}),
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
      this.sendJson(req, res, 200, {
        status: result.status,
        trigger: result.trigger,
        event: result.event,
        roomId: result.roomId,
        messageId: result.messageId,
      });
      return;
    }

    this.sendJson(req, res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  private async streamRunArtifact(
    runsDir: string,
    artifactsBaseDir: string,
    candidatePath: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let safePath: string;
    try {
      const safeArtifactsDir = await assertPathContainedInDir(
        runsDir,
        artifactsBaseDir,
        "run artifacts directory",
      );
      safePath = await assertPathContainedInDir(
        safeArtifactsDir,
        candidatePath,
        "run artifact",
      );
    } catch (err) {
      const status =
        err && typeof err === "object" && "statusCode" in err && typeof err.statusCode === "number"
          ? err.statusCode
          : 404;
      if (status === 403) {
        this.sendJson(req, res, 403, { error: "Forbidden artifact path" });
        return;
      }
      this.sendJson(req, res, 404, { error: "Artifact not found" });
      return;
    }

    let fileStat;
    try {
      fileStat = await stat(safePath);
      if (!fileStat.isFile()) {
        this.sendJson(req, res, 404, { error: "Artifact not found" });
        return;
      }
    } catch {
      this.sendJson(req, res, 404, { error: "Artifact not found" });
      return;
    }

    const totalSize = fileStat.size;
    const ext = path.extname(safePath).toLowerCase();
    const contentType = ARTIFACT_MIME_TYPES[ext] ?? "application/octet-stream";
    const isInlineMedia =
      contentType.startsWith("video/") || contentType.startsWith("image/");
    const rangeHeader = req.headers.range;
    const baseHeaders: Record<string, string> = {
      "content-type": contentType,
      "accept-ranges": "bytes",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; media-src 'self'; img-src 'self'; sandbox",
      ...(isInlineMedia ? {} : { "content-disposition": "attachment" }),
      ...this.getCorsHeaders(req),
    };

    if (typeof rangeHeader === "string" && rangeHeader.trim().length > 0) {
      const parsed = parseByteRange(rangeHeader, totalSize);
      if (parsed === "invalid") {
        res.writeHead(416, {
          ...baseHeaders,
          "content-range": `bytes */${totalSize}`,
          "content-length": "0",
        });
        res.end();
        return;
      }
      const { start, end } = parsed;
      const chunkLen = end - start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        "content-range": `bytes ${start}-${end}/${totalSize}`,
        "content-length": String(chunkLen),
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(safePath, { start, end });
      stream.on("error", () => {
        if (!res.writableEnded) res.destroy();
      });
      res.on("close", () => stream.destroy());
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      "content-length": String(totalSize),
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(safePath);
    stream.on("error", () => {
      if (!res.writableEnded) res.destroy();
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  private async serveStaticFrontend(
    pathname: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let realBase: string;
    try {
      const st = await stat(this.webDistDir);
      if (!st.isDirectory()) {
        this.sendJson(req, res, 404, {
          error: "Frontend bundle not built (packages/web/dist missing); use /api/* endpoints.",
        });
        return;
      }
      realBase = await realpath(this.webDistDir);
    } catch {
      this.sendJson(req, res, 404, {
        error: "Frontend bundle not built (packages/web/dist missing); use /api/* endpoints.",
      });
      return;
    }

    const decodedPath = safeDecodeParam(pathname);
    const rel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const resolved = path.resolve(realBase, rel);
    if (resolved !== realBase && !resolved.startsWith(realBase + path.sep)) {
      this.sendJson(req, res, 403, { error: "Forbidden path" });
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
      filePath = path.join(realBase, "index.html");
    }

    // B8: Resolve realpath of target file to block symlinks escaping webDistDir.
    let safePath: string;
    try {
      safePath = await assertPathContainedInDir(realBase, filePath, "static asset");
    } catch (err) {
      if (err && typeof err === "object" && "statusCode" in err && err.statusCode === 403) {
        this.sendJson(req, res, 403, { error: "Forbidden path" });
        return;
      }
      this.sendJson(req, res, 404, { error: "Static asset not found" });
      return;
    }

    try {
      const data = await readFile(safePath);
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, {
        "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        "content-length": data.length,
        ...this.getCorsHeaders(req),
      });
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(data);
      }
    } catch {
      this.sendJson(req, res, 404, { error: "Static asset not found" });
    }
  }
}
