import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-host-webserver';
import {
  isPeerId,
  isRecord,
  isRoomId,
  TailAgentError,
  type PeerId,
  type TailAgentNode,
} from '@tailagent/core';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > 128 * 1024) {
        reject(new TailAgentError('PAYLOAD_TOO_LARGE', 'Request body exceeds 128 KiB', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new TailAgentError('INVALID_JSON', 'Request body must be valid JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

function parsePeerIds(raw: unknown): PeerId[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((id) => {
    if (typeof id !== 'string' || !isPeerId(id)) {
      throw new TailAgentError('INVALID_PEER_ID', `Invalid peerId: ${String(id)}`, 400);
    }
    return id;
  });
}

function renderRedirectHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="1;url=/" />
  <title>TailAgent</title>
  <style>
    :root { color-scheme: dark light; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #151517; color: #f9fafb; }
    .card { max-width: 420px; border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 20px 22px; background: #1b1b1c; }
    h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
    p { margin: 0 0 14px; font-size: 13px; line-height: 1.5; color: #b5bbc4; }
    a { display: inline-block; padding: 7px 14px; border-radius: 8px; background: #4176e6; color: #fff; text-decoration: none; font-size: 13px; font-weight: 500; }
    @media (prefers-color-scheme: light) {
      body { background: #f9fafb; color: #0f1115; }
      .card { background: #fff; border-color: rgba(0,0,0,0.1); }
      p { color: #545961; }
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>TailAgent now lives inside dsh App</h1>
    <p>Open DeepSeek Harness and select <strong>TailAgent</strong> in the left sidebar. Redirecting to the app&hellip;</p>
    <a href="/">Open dsh App</a>
  </div>
</body>
</html>`;
}

/**
 * Legacy `/tailagent/*` HTTP endpoints kept for scripting backwards compatibility.
 * The primary UI is now embedded natively in the `dsh` App via `lib/client.js`
 * and `/api/tailagent.{rpc,events}`.
 */
export function mountTailAgentWebUi(ctx: Context, node: TailAgentNode, rawUiPath: string): () => void {
  const uiPath = rawUiPath.startsWith('/') ? rawUiPath.replace(/\/+$/, '') : `/${rawUiPath.replace(/\/+$/, '')}`;
  const sseClients = new Set<ServerResponse>();
  const keepalive = setInterval(() => {
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      res.write(':keepalive\n\n');
    }
  }, 15_000);
  keepalive.unref();

  const unsubscribeNode = node.subscribe((event) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      res.write(line);
    }
  });

  const redirectHtml = renderRedirectHtml();

  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: uiPath,
    auth: 'required',
    async handler(req, res) {
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.invalid');
        const rel = url.pathname.slice(uiPath.length) || '/';

        if (req.method === 'GET' && (rel === '/' || rel === '')) {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': Buffer.byteLength(redirectHtml),
            'cache-control': 'no-store',
          });
          res.end(redirectHtml);
          return;
        }

        if (req.method === 'GET' && rel === '/api/state') {
          sendJson(res, 200, node.getState());
          return;
        }

        if (req.method === 'POST' && rel === '/api/profile') {
          const body = await readJson(req);
          if (!isRecord(body) || typeof body.displayName !== 'string' || typeof body.agentHandle !== 'string') {
            throw new TailAgentError('INVALID_REQUEST', 'displayName and agentHandle are required', 400);
          }
          sendJson(res, 200, node.updateSelfProfile({
            displayName: body.displayName,
            agentHandle: body.agentHandle,
          }));
          return;
        }

        if (req.method === 'GET' && rel === '/api/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          res.write(':connected\n\n');
          sseClients.add(res);
          const cleanup = () => sseClients.delete(res);
          req.on('close', cleanup);
          res.on('close', cleanup);
          return;
        }

        if (req.method === 'POST' && rel === '/api/pair-code') {
          const body = await readJson(req);
          const ttlSeconds = isRecord(body) && typeof body.ttlSeconds === 'number' ? body.ttlSeconds : undefined;
          const code = node.createPairingCode(ttlSeconds ? ttlSeconds * 1000 : undefined);
          sendJson(res, 200, code);
          return;
        }

        if (req.method === 'POST' && rel === '/api/match/lan') {
          const body = await readJson(req);
          if (!isRecord(body) || typeof body.endpoint !== 'string' || typeof body.code !== 'string') {
            throw new TailAgentError('INVALID_REQUEST', 'endpoint and 6-digit code are required', 400);
          }
          sendJson(res, 200, await node.matchLan({ endpoint: body.endpoint, code: body.code }));
          return;
        }

        if (req.method === 'POST' && rel === '/api/match/tailnet') {
          const body = await readJson(req);
          if (!isRecord(body) || typeof body.endpoint !== 'string') {
            throw new TailAgentError('INVALID_REQUEST', 'endpoint is required', 400);
          }
          const explicitApproval = typeof body.explicitApproval === 'boolean' ? body.explicitApproval : true;
          sendJson(res, 200, await node.matchTailnet({ endpoint: body.endpoint, explicitApproval }));
          return;
        }

        if (req.method === 'POST' && rel === '/api/match/approve') {
          const body = await readJson(req);
          if (!isRecord(body) || !isPeerId(body.peerId)) {
            throw new TailAgentError('INVALID_REQUEST', 'Valid peerId is required', 400);
          }
          sendJson(res, 200, await node.approvePendingMatch(body.peerId));
          return;
        }

        if (req.method === 'POST' && rel === '/api/dismatch') {
          const body = await readJson(req);
          if (!isRecord(body) || !isPeerId(body.peerId)) {
            throw new TailAgentError('INVALID_REQUEST', 'Valid peerId is required', 400);
          }
          const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'ui-dismatch';
          node.dismatchPeer(body.peerId, reason);
          sendJson(res, 200, { ok: true, peerId: body.peerId });
          return;
        }

        if (req.method === 'POST' && rel === '/api/rooms') {
          const body = await readJson(req);
          if (!isRecord(body) || typeof body.name !== 'string') {
            throw new TailAgentError('INVALID_REQUEST', 'Room name is required', 400);
          }
          const validatedPeerIds = parsePeerIds(body.peerIds);
          const maxHops = typeof body.maxHops === 'number' ? body.maxHops : undefined;
          const room = node.createRoom({
            name: body.name,
            peerIds: validatedPeerIds,
            ...(maxHops !== undefined ? { maxHops } : {}),
          });
          sendJson(res, 200, room);
          return;
        }

        const inviteMatch = /^\/api\/rooms\/([^/]+)\/invite$/.exec(rel);
        if (inviteMatch && inviteMatch[1] && req.method === 'POST') {
          const decodedRoomId = decodeURIComponent(inviteMatch[1]);
          if (!isRoomId(decodedRoomId)) {
            throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${decodedRoomId}`, 400);
          }
          const body = await readJson(req);
          const peerIds = isRecord(body) ? parsePeerIds(body.peerIds) : [];
          sendJson(res, 200, node.invitePeersToRoom(decodedRoomId, peerIds));
          return;
        }

        const msgMatch = /^\/api\/rooms\/([^/]+)\/messages$/.exec(rel);
        if (msgMatch && msgMatch[1]) {
          const decodedRoomId = decodeURIComponent(msgMatch[1]);
          if (!isRoomId(decodedRoomId)) {
            throw new TailAgentError('INVALID_ROOM_ID', `Invalid roomId: ${decodedRoomId}`, 400);
          }
          if (req.method === 'GET') {
            const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0');
            const limit = Number(url.searchParams.get('limit') ?? '200');
            sendJson(res, 200, node.getRoomMessages(decodedRoomId, {
              afterSeq: Number.isFinite(afterSeq) && afterSeq >= 0 ? afterSeq : 0,
              limit: Number.isFinite(limit) && limit > 0 ? Math.min(1000, limit) : 200,
            }));
            return;
          }
          if (req.method === 'POST') {
            const body = await readJson(req);
            if (!isRecord(body) || typeof body.content !== 'string') {
              throw new TailAgentError('INVALID_REQUEST', 'content is required', 400);
            }
            sendJson(res, 200, await node.sendHumanMessage(decodedRoomId, body.content));
            return;
          }
        }

        sendJson(res, 404, { error: 'NOT_FOUND', message: `Unknown TailAgent route: ${rel}` });
      } catch (err) {
        if (err instanceof TailAgentError) {
          sendJson(res, err.statusCode, { error: err.code, message: err.message });
          return;
        }
        ctx.logger.warn('TailAgent web UI request error', {
          error: err instanceof Error ? err.message : String(err),
        });
        sendJson(res, 500, { error: 'INTERNAL_ERROR', message: 'TailAgent request failed' });
      }
    },
  });

  return () => {
    clearInterval(keepalive);
    unsubscribeNode();
    disposeRoute();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore teardown error on already-closed socket.
      }
    }
    sseClients.clear();
  };
}
