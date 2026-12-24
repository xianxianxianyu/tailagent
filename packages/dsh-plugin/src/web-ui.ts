import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-host-webserver';
import {
  isPeerId,
  isRecord,
  isRoomId,
  TailAgentError,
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

function renderPanelHtml(uiPath: string): string {
  const safeBase = JSON.stringify(uiPath);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>TailAgent</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0f1115;
      --panel: #161a22;
      --border: #262c38;
      --text: #e6e9ef;
      --muted: #8b94a7;
      --accent: #4c8dff;
      --accent-soft: rgba(76, 141, 255, 0.14);
      --ok: #3fb950;
      --warn: #d29922;
      --danger: #f85149;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-size: 13px; line-height: 1.45; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 18px; border-bottom: 1px solid var(--border); background: var(--panel);
    }
    header h1 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 0.01em; }
    .meta { color: var(--muted); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .grid {
      display: grid; grid-template-columns: 330px 1fr; height: calc(100vh - 51px);
    }
    aside {
      border-right: 1px solid var(--border); padding: 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px;
    }
    main { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
    section {
      background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 11px;
    }
    section h2 { margin: 0 0 8px 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .item {
      padding: 8px; border: 1px solid var(--border); border-radius: 6px; margin-top: 6px;
      background: rgba(255,255,255,0.02);
    }
    .item-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .badge {
      display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px;
      border: 1px solid var(--border); color: var(--muted);
    }
    .badge.ok { color: var(--ok); border-color: rgba(63,185,80,0.4); }
    .badge.warn { color: var(--warn); border-color: rgba(210,153,34,0.4); }
    .badge.danger { color: var(--danger); border-color: rgba(248,81,73,0.4); }
    button {
      background: var(--accent-soft); color: var(--text); border: 1px solid rgba(76,141,255,0.45);
      border-radius: 6px; padding: 5px 9px; font-size: 12px; cursor: pointer;
    }
    button:hover { background: rgba(76,141,255,0.24); }
    button.danger { background: rgba(248,81,73,0.12); border-color: rgba(248,81,73,0.45); }
    button.secondary { background: transparent; border-color: var(--border); color: var(--muted); }
    input {
      background: var(--bg); color: var(--text); border: 1px solid var(--border);
      border-radius: 6px; padding: 6px 8px; font-size: 12px; min-width: 0;
    }
    .code-box {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 22px; font-weight: 700;
      letter-spacing: 0.2em; padding: 6px 10px; border: 1px dashed var(--accent); border-radius: 6px;
      text-align: center; margin-top: 6px;
    }
    .room-header { padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    .messages { flex: 1; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .msg {
      padding: 8px 11px; border-radius: 8px; border: 1px solid var(--border); background: var(--panel); max-width: 82%;
    }
    .msg.human { border-left: 3px solid var(--accent); }
    .msg.agent { border-left: 3px solid var(--ok); }
    .msg.system { border-left: 3px solid var(--warn); background: rgba(210,153,34,0.08); max-width: 100%; }
    .msg-head { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; color: var(--muted); margin-bottom: 4px; }
    .msg-body { white-space: pre-wrap; word-break: break-word; }
    .composer { border-top: 1px solid var(--border); padding: 10px 16px; display: flex; gap: 8px; background: var(--panel); }
    .composer input { flex: 1; }
    .chips { padding: 6px 16px 0; display: flex; gap: 6px; flex-wrap: wrap; }
    .toast { position: fixed; right: 16px; bottom: 16px; background: var(--panel); border: 1px solid var(--border); padding: 8px 12px; border-radius: 6px; display: none; }
    .room-item { cursor: pointer; }
    .room-item.active { border-color: var(--accent); background: var(--accent-soft); }
    @media (max-width: 780px) { .grid { grid-template-columns: 1fr; height: auto; } aside { border-right: none; border-bottom: 1px solid var(--border); } .messages { min-height: 360px; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>TailAgent</h1>
      <div class="meta" id="self-meta">loading...</div>
    </div>
    <div class="row">
      <span class="badge" id="tailnet-badge">tailnet</span>
      <span class="badge" id="sse-badge">connecting</span>
    </div>
  </header>
  <div class="grid">
    <aside>
      <section>
        <h2>LAN Pairing (6-digit)</h2>
        <div class="row">
          <button id="gen-code">Generate Code</button>
          <span class="meta" id="code-ttl"></span>
        </div>
        <div id="active-code"></div>
        <div class="row" style="margin-top:8px">
          <input id="lan-endpoint" placeholder="192.168.1.10:7420" style="flex:1" />
          <input id="lan-code" placeholder="123456" maxlength="6" style="width:78px" />
          <button id="btn-lan-match">Match</button>
        </div>
      </section>

      <section>
        <h2>Matched Peers</h2>
        <div id="matched-list"><div class="meta">None yet</div></div>
      </section>

      <section>
        <h2>Pending Approvals</h2>
        <div id="pending-list"><div class="meta">None</div></div>
      </section>

      <section>
        <h2>Discovered Peers</h2>
        <div class="row" style="margin-bottom:6px">
          <input id="ts-endpoint" placeholder="100.x.y.z:7420" style="flex:1" />
          <button id="btn-ts-match">Tailnet Match</button>
        </div>
        <div id="discovered-list"><div class="meta">Scanning...</div></div>
      </section>

      <section>
        <h2>Rooms</h2>
        <div class="row">
          <input id="room-name" placeholder="Room name" style="flex:1" />
          <button id="btn-create-room">Create</button>
        </div>
        <div class="meta" style="margin-top:4px">Invites all currently matched peers.</div>
        <div id="room-list"></div>
      </section>
    </aside>

    <main>
      <div class="room-header">
        <div>
          <strong id="active-room-title">Select or create a room</strong>
          <div class="meta" id="active-room-meta">H2H messages wake 0 agents (0 tokens). Mention @handle to wake an agent.</div>
        </div>
      </div>
      <div class="chips" id="mention-chips"></div>
      <div class="messages" id="messages"></div>
      <form class="composer" id="composer">
        <input id="msg-input" placeholder="Message room (plain text = H2H 0 token; @handle wakes agent)..." />
        <button type="submit">Send</button>
      </form>
    </main>
  </div>
  <div class="toast" id="toast"></div>
  <script>
    const BASE = ${safeBase};
    let state = null;
    let selectedRoomId = null;
    let messages = [];

    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function toast(msg, isError) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.borderColor = isError ? 'rgba(248,81,73,0.7)' : 'rgba(63,185,80,0.6)';
      el.style.display = 'block';
      clearTimeout(toast._t);
      toast._t = setTimeout(() => { el.style.display = 'none'; }, 3200);
    }

    async function api(path, opts) {
      const res = await fetch(BASE + path, {
        headers: { 'content-type': 'application/json' },
        ...opts,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
      return data;
    }

    async function loadState() {
      state = await api('/api/state');
      if (!selectedRoomId && state.rooms.length > 0) {
        selectedRoomId = state.rooms[0].roomId;
      }
      render();
      if (selectedRoomId) await loadMessages(selectedRoomId);
    }

    async function loadMessages(roomId) {
      messages = await api('/api/rooms/' + encodeURIComponent(roomId) + '/messages');
      renderMessages();
    }

    function render() {
      if (!state) return;
      document.getElementById('self-meta').textContent =
        state.self.displayName + ' · @' + state.self.agentHandle + ' · ' + state.self.peerId + ' · :' + state.self.peerPort;
      const tb = document.getElementById('tailnet-badge');
      tb.textContent = state.tailnet.available ? 'tailnet: running' : 'tailnet: ' + state.tailnet.backendState;
      tb.className = 'badge ' + (state.tailnet.available ? 'ok' : 'warn');

      const codeWrap = document.getElementById('active-code');
      const ttlWrap = document.getElementById('code-ttl');
      const active = state.activeCodes[state.activeCodes.length - 1];
      if (active) {
        const secs = Math.max(0, Math.round((active.expiresAt - Date.now()) / 1000));
        codeWrap.innerHTML = '<div class="code-box">' + esc(active.code) + '</div>';
        ttlWrap.textContent = secs + 's left';
      } else {
        codeWrap.innerHTML = '';
        ttlWrap.textContent = '';
      }

      const matchedEl = document.getElementById('matched-list');
      matchedEl.innerHTML = state.peers.length === 0
        ? '<div class="meta">None yet</div>'
        : state.peers.map((p) =>
            '<div class="item"><div class="item-head"><strong>' + esc(p.displayName) +
            '</strong><span class="badge ' + (p.connected ? 'ok' : 'warn') + '">' +
            (p.connected ? 'connected' : 'offline') + '</span></div>' +
            '<div class="meta">@' + esc(p.agentHandle) + ' · ' + esc(p.trustSource) + '</div>' +
            '<div class="row" style="margin-top:6px"><button class="danger" data-dismatch="' + esc(p.peerId) + '">Dismatch</button></div></div>'
          ).join('');

      const pendingEl = document.getElementById('pending-list');
      pendingEl.innerHTML = state.pendingMatches.length === 0
        ? '<div class="meta">None</div>'
        : state.pendingMatches.map((p) =>
            '<div class="item"><div class="item-head"><strong>' + esc(p.displayName) + '</strong>' +
            (p.tombstoned ? '<span class="badge danger">dismatched</span>' : '<span class="badge warn">pending</span>') +
            '</div><div class="meta">@' + esc(p.agentHandle) + ' · ' + esc(p.tailscaleLogin || p.endpoint) + '</div>' +
            '<div class="row" style="margin-top:6px"><button data-approve="' + esc(p.peerId) + '">Approve Match</button>' +
            '<button class="danger" data-dismatch="' + esc(p.peerId) + '">Block</button></div></div>'
          ).join('');

      const discEl = document.getElementById('discovered-list');
      discEl.innerHTML = state.discovered.length === 0
        ? '<div class="meta">No peers discovered yet</div>'
        : state.discovered.map((d) => {
            const ep = d.host + ':' + d.port;
            const kind = d.source === 'tailnet' ? (d.sameAccount ? 'tailnet · same acct' : 'tailnet · shared') : d.source;
            return '<div class="item"><div class="item-head"><strong>' + esc(d.displayName) +
              '</strong><span class="badge">' + esc(kind) + '</span></div>' +
              '<div class="meta">' + esc(ep) + (d.agentHandle ? ' · @' + esc(d.agentHandle) : '') + '</div>' +
              (d.source === 'tailnet' && d.tailagentReachable
                ? '<div class="row" style="margin-top:6px"><button data-ts-ep="' + esc(ep) + '">Match</button></div>'
                : '') +
              '</div>';
          }).join('');

      const roomEl = document.getElementById('room-list');
      roomEl.innerHTML = state.rooms.map((r) =>
        '<div class="item room-item' + (r.roomId === selectedRoomId ? ' active' : '') + '" data-room="' + esc(r.roomId) + '">' +
        '<div class="item-head"><strong>' + esc(r.name) + '</strong><span class="badge">max ' + r.maxHops + '</span></div>' +
        '<div class="meta">' + r.members.length + ' members · seq ' + (r.nextSeq - 1) + '</div></div>'
      ).join('');

      const activeRoom = state.rooms.find((r) => r.roomId === selectedRoomId);
      document.getElementById('active-room-title').textContent = activeRoom ? activeRoom.name : 'Select or create a room';
      document.getElementById('active-room-meta').textContent = activeRoom
        ? 'Room ' + activeRoom.roomId + ' · max hops ' + activeRoom.maxHops + (activeRoom.circuitBrokenChainId ? ' · CIRCUIT BREAKER PAUSED' : '')
        : 'H2H messages wake 0 agents (0 tokens). Mention @handle to wake an agent.';

      const chips = document.getElementById('mention-chips');
      chips.innerHTML = activeRoom
        ? activeRoom.members.filter((m) => m.kind === 'agent').map((m) =>
            '<button type="button" class="secondary" data-mention="@' + esc(m.handle) + ' ">@' + esc(m.handle) + '</button>'
          ).join('')
        : '';

      document.querySelectorAll('[data-dismatch]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            await api('/api/dismatch', { method: 'POST', body: JSON.stringify({ peerId: btn.dataset.dismatch }) });
            toast('Peer dismatched and tombstoned');
            await loadState();
          } catch (err) { toast(err.message, true); }
        };
      });
      document.querySelectorAll('[data-approve]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            await api('/api/match/approve', { method: 'POST', body: JSON.stringify({ peerId: btn.dataset.approve }) });
            toast('Match approved');
            await loadState();
          } catch (err) { toast(err.message, true); }
        };
      });
      document.querySelectorAll('[data-ts-ep]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            const res = await api('/api/match/tailnet', { method: 'POST', body: JSON.stringify({ endpoint: btn.dataset.tsEp }) });
            toast('Tailnet match: ' + res.status);
            await loadState();
          } catch (err) { toast(err.message, true); }
        };
      });
      document.querySelectorAll('[data-room]').forEach((el) => {
        el.onclick = async () => {
          selectedRoomId = el.dataset.room;
          render();
          await loadMessages(selectedRoomId);
        };
      });
      document.querySelectorAll('[data-mention]').forEach((btn) => {
        btn.onclick = () => {
          const inp = document.getElementById('msg-input');
          inp.value = btn.dataset.mention + inp.value;
          inp.focus();
        };
      });
    }

    function renderMessages() {
      const wrap = document.getElementById('messages');
      wrap.innerHTML = messages.map((m) =>
        '<div class="msg ' + esc(m.senderKind) + '">' +
        '<div class="msg-head"><span><strong>@' + esc(m.senderHandle) + '</strong> (' + esc(m.senderKind) + ')</span>' +
        '<span>seq ' + m.seq + ' · hop ' + m.hop + '/' + m.maxHops +
        (m.mentions.length === 0 && m.senderKind === 'human' ? ' · 0-token H2H' : '') + '</span></div>' +
        '<div class="msg-body">' + esc(m.content) + '</div></div>'
      ).join('');
      wrap.scrollTop = wrap.scrollHeight;
    }

    document.getElementById('gen-code').onclick = async () => {
      try { await api('/api/pair-code', { method: 'POST', body: '{}' }); await loadState(); }
      catch (err) { toast(err.message, true); }
    };
    document.getElementById('btn-lan-match').onclick = async () => {
      const endpoint = document.getElementById('lan-endpoint').value.trim();
      const code = document.getElementById('lan-code').value.trim();
      try {
        await api('/api/match/lan', { method: 'POST', body: JSON.stringify({ endpoint, code }) });
        document.getElementById('lan-code').value = '';
        toast('LAN peer matched');
        await loadState();
      } catch (err) { toast(err.message, true); }
    };
    document.getElementById('btn-ts-match').onclick = async () => {
      const endpoint = document.getElementById('ts-endpoint').value.trim();
      try {
        const res = await api('/api/match/tailnet', { method: 'POST', body: JSON.stringify({ endpoint }) });
        toast('Tailnet match: ' + res.status);
        await loadState();
      } catch (err) { toast(err.message, true); }
    };
    document.getElementById('btn-create-room').onclick = async () => {
      const name = document.getElementById('room-name').value.trim();
      if (!name) return toast('Enter a room name', true);
      try {
        const peerIds = (state?.peers || []).map((p) => p.peerId);
        const room = await api('/api/rooms', { method: 'POST', body: JSON.stringify({ name, peerIds }) });
        document.getElementById('room-name').value = '';
        selectedRoomId = room.roomId;
        await loadState();
      } catch (err) { toast(err.message, true); }
    };
    document.getElementById('composer').onsubmit = async (e) => {
      e.preventDefault();
      if (!selectedRoomId) return toast('Create or select a room first', true);
      const inp = document.getElementById('msg-input');
      const content = inp.value.trim();
      if (!content) return;
      try {
        inp.value = '';
        await api('/api/rooms/' + encodeURIComponent(selectedRoomId) + '/messages', {
          method: 'POST',
          body: JSON.stringify({ content }),
        });
      } catch (err) { toast(err.message, true); }
    };

    function connectEvents() {
      const es = new EventSource(BASE + '/api/events');
      const badge = document.getElementById('sse-badge');
      es.onopen = () => { badge.textContent = 'live'; badge.className = 'badge ok'; };
      es.onerror = () => { badge.textContent = 'reconnecting'; badge.className = 'badge warn'; };
      es.onmessage = async (ev) => {
        try {
          const event = JSON.parse(ev.data);
          if (event.type === 'room.message' && event.message.roomId === selectedRoomId) {
            if (!messages.some((m) => m.messageId === event.message.messageId)) {
              messages.push(event.message);
              renderMessages();
            }
          }
          await loadState();
        } catch {}
      };
    }

    setInterval(() => { if (state && state.activeCodes.length > 0) render(); }, 1000);
    loadState().then(connectEvents).catch((err) => toast(err.message, true));
  </script>
</body>
</html>`;
}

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

  const disposeEntryUrl = ctx.on('webserver/entry-url', (baseUrl, entries) => {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    entries.push({
      label: 'tailagent',
      url: `${cleanBase}${uiPath}`,
      open: false,
    });
  });

  const html = renderPanelHtml(uiPath);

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
            'content-length': Buffer.byteLength(html),
            'cache-control': 'no-store',
          });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && rel === '/api/state') {
          sendJson(res, 200, node.getState());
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
          const rawPeers = Array.isArray(body.peerIds) ? body.peerIds : [];
          const peerIds = rawPeers.filter((id): id is string => typeof id === 'string');
          const validatedPeerIds = peerIds.map((id) => {
            if (!isPeerId(id)) throw new TailAgentError('INVALID_PEER_ID', `Invalid peerId: ${id}`, 400);
            return id;
          });
          const maxHops = typeof body.maxHops === 'number' ? body.maxHops : undefined;
          const room = node.createRoom({
            name: body.name,
            peerIds: validatedPeerIds,
            ...(maxHops !== undefined ? { maxHops } : {}),
          });
          sendJson(res, 200, room);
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
    disposeEntryUrl();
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
