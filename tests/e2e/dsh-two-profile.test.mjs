import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const requireFromCore = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const WebSocket = requireFromCore('ws');

const testDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(testDir, '../..');
const pluginPkg = JSON.parse(readFileSync(resolve(rootDir, 'packages/dsh-plugin/package.json'), 'utf8'));
const tgzPath = resolve(rootDir, `dist/dsh-tailagent-${pluginPkg.version}.tgz`);
const mockPluginPath = resolve(testDir, 'mock-llm-plugin.mjs');
const mockAgyPath = resolve(testDir, 'mock-agy-cli.mjs');

async function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function isPortOpen(port) {
  return new Promise((resolveOpen) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.destroy();
      resolveOpen(open);
    };
    socket.setTimeout(300, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function prepareProfile(dshHome, profileName, patchPath) {
  const profileDir = join(dshHome, 'profiles', profileName);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(
    join(profileDir, 'package.json'),
    JSON.stringify(
      {
        name: `dsh-profile-${profileName}`,
        private: true,
        dependencies: {},
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
          },
        },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    join(profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
  );
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n');

  execFileSync('dsh', ['plugin', '--profile', profileName, 'add', tgzPath], {
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: 'pipe',
  });

  writeFileSync(
    patchPath,
    [
      '- insert:',
      '    - id: tailagent-e2e-mock-llm',
      `      name: ${JSON.stringify(mockPluginPath)}`,
      '- id: agent-default-model',
      '  config:',
      '    provider: tailagent-e2e-mock',
      '    model: mock-echo',
      '',
    ].join('\n'),
  );
}

async function startDshNode(opts) {
  const logs = [];
  const child = spawn(
    'dsh',
    ['--profile', opts.profileName, '--patch', opts.patchPath, '--no-open', '--port', '0'],
    {
      env: {
        ...process.env,
        DSH_HOME: opts.dshHome,
        TAILAGENT_DATA_DIR: opts.dataDir,
        TAILAGENT_DISPLAY_NAME: opts.displayName,
        TAILAGENT_AGENT_HANDLE: opts.agentHandle,
        TAILAGENT_HOST: '127.0.0.1',
        TAILAGENT_PORT: String(opts.peerPort),
        TAILAGENT_MDNS: '0',
        TAILAGENT_TAILNET: '0',
        TAILAGENT_AGY_BIN: mockAgyPath,
        TAILAGENT_MOCK_AGY_LOG: opts.mockAgyLogPath ?? '',
        TAILAGENT_MOCK_LLM_LOG: opts.mockLogPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let authUrl = '';
  const onChunk = (chunk) => {
    const text = chunk.toString('utf8');
    logs.push(text);
    const full = logs.join('');
    const webMatch = /dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/.exec(full);
    if (webMatch?.[1]) authUrl = webMatch[1];
  };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);

  const stopChild = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolveExit) => child.once('exit', () => resolveExit()));
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 6000);
    timer.unref();
    await exited;
    clearTimeout(timer);
  };

  try {
    await waitFor(
      () => child.exitCode !== null || Boolean(authUrl),
      `${opts.agentHandle} dsh startup`,
      30_000,
    );
  } catch (err) {
    await stopChild();
    throw new Error(`${err.message}\nLogs from ${opts.agentHandle}:\n${logs.join('')}`);
  }
  if (child.exitCode !== null) {
    throw new Error(`dsh ${opts.agentHandle} exited early (${child.exitCode}):\n${logs.join('')}`);
  }

  // Exchange ?token= on "/" for real dsh HttpOnly session cookie.
  const exchange = await fetch(authUrl, { redirect: 'manual' });
  const rawSetCookie = exchange.headers.getSetCookie?.() ?? [];
  const cookieHeader = rawSetCookie.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  if (!cookieHeader) {
    await stopChild();
    throw new Error(`Expected dsh auth cookie from ${authUrl}\nLogs:\n${logs.join('')}`);
  }

  const origin = new URL(authUrl).origin;
  const webPort = Number(new URL(origin).port);

  const rpc = async (action, payload = {}) => {
    const res = await fetch(`${origin}/api/tailagent.rpc`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action, payload }),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    return { status: res.status, text, json };
  };

  const fetchRaw = async (path, init) =>
    fetch(`${origin}${path}`, {
      ...init,
      headers: {
        cookie: cookieHeader,
        ...(init?.headers ?? {}),
      },
    });

  return {
    child,
    origin,
    webPort,
    peerPort: opts.peerPort,
    cookieHeader,
    rpc,
    fetchRaw,
    logs,
    stop: stopChild,
  };
}

function extractBootGraph(html) {
  const marker = 'globalThis["__DSH_BOOT__"]';
  const altMarker = 'window.__DSH_BOOT__';
  const idx = html.indexOf(marker) !== -1 ? html.indexOf(marker) : html.indexOf(altMarker);
  assert.notEqual(idx, -1, 'Expected __DSH_BOOT__ in dsh index HTML');
  const eqIdx = html.indexOf('=', idx);
  const jsonStart = html.indexOf('{', eqIdx);
  const scriptEnd = html.indexOf('</script>', jsonStart);
  assert.notEqual(jsonStart, -1, 'Expected JSON object start for __DSH_BOOT__');
  assert.notEqual(scriptEnd, -1, 'Expected closing </script> after __DSH_BOOT__');
  const rawJson = html.slice(jsonStart, scriptEnd).trim().replace(/;$/, '');
  return JSON.parse(rawJson);
}

test('Real two-profile dsh E2E: native client bundle boot, SSE stream, LAN match, H2H=0 tokens, cross-node @agent wake, invite, dismatch, desktop profile check, clean teardown', async () => {
  assert.ok(existsSync(tgzPath), `Expected packed tarball at ${tgzPath}`);

  const sandbox = mkdtempSync(join(tmpdir(), 'tailagent-e2e-'));
  const homeA = join(sandbox, 'home-a');
  const homeB = join(sandbox, 'home-b');
  const homeDesktopCheck = join(sandbox, 'home-desktop-check');
  const dataA = join(sandbox, 'data-a');
  const dataB = join(sandbox, 'data-b');
  const patchA = join(sandbox, 'patch-a.yml');
  const patchB = join(sandbox, 'patch-b.yml');
  const mockLogA = join(sandbox, 'mock-a.jsonl');
  const mockLogB = join(sandbox, 'mock-b.jsonl');
  const mockAgyLogA = join(sandbox, 'mock-agy-a.jsonl');
  const mockAgyLogB = join(sandbox, 'mock-agy-b.jsonl');
  const peerPortA = await getFreePort();
  const peerPortB = await getFreePort();

  let nodeA = null;
  let nodeB = null;
  let sseAbort = null;

  try {
    prepareProfile(homeA, 'tailagent-e2e-a', patchA);
    prepareProfile(homeB, 'tailagent-e2e-b', patchB);

    // Verify dsh CLI refuses direct desktop-profile mutation (managed exclusively by Electron app Plugins UI).
    let desktopCliError = '';
    try {
      execFileSync('dsh', ['plugin', '--profile', 'desktop', 'add', tgzPath], {
        env: { ...process.env, DSH_HOME: homeDesktopCheck },
        stdio: 'pipe',
      });
    } catch (err) {
      desktopCliError = (err.stderr?.toString('utf8') ?? '') + (err.stdout?.toString('utf8') ?? '');
    }
    assert.match(desktopCliError, /managed exclusively by the Electron application/);

    nodeA = await startDshNode({
      profileName: 'tailagent-e2e-a',
      dshHome: homeA,
      dataDir: dataA,
      displayName: 'Node A',
      agentHandle: 'node-a',
      peerPort: peerPortA,
      patchPath: patchA,
      mockLogPath: mockLogA,
      mockAgyLogPath: mockAgyLogA,
    });
    nodeB = await startDshNode({
      profileName: 'tailagent-e2e-b',
      dshHome: homeB,
      dataDir: dataB,
      displayName: 'Node B',
      agentHandle: 'node-b',
      peerPort: peerPortB,
      patchPath: patchB,
      mockLogPath: mockLogB,
      mockAgyLogPath: mockAgyLogB,
    });

    // 1. Zero extra daemon child processes spawned by TailAgent plugin.
    for (const [label, proc] of [['nodeA', nodeA.child], ['nodeB', nodeB.child]]) {
      try {
        const children = execFileSync('pgrep', ['-P', String(proc.pid)], { encoding: 'utf8' }).trim();
        assert.equal(children, '', `${label} spawned unexpected child daemon(s): ${children}`);
      } catch (err) {
        assert.equal(err.status, 1, `pgrep failed unexpectedly for ${label}`);
      }
    }

    // 2. Native in-app plugin UI registered in window.__DSH_BOOT__ and served via /plugins/...
    const indexRes = await nodeA.fetchRaw('/');
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    const bootGraph = extractBootGraph(indexHtml);
    const taEntry = bootGraph.entries.find((e) => e.id === 'dsh-tailagent');
    assert.ok(taEntry, 'Expected dsh-tailagent in window.__DSH_BOOT__.entries');
    assert.ok(
      bootGraph.batches.some((b) => Array.isArray(b.entries) && b.entries.includes('dsh-tailagent')),
      'Expected dsh-tailagent in a boot batch',
    );
    const bundleRes = await nodeA.fetchRaw(`/${taEntry.url}`);
    assert.equal(bundleRes.status, 200);
    const bundleJs = await bundleRes.text();
    assert.match(bundleJs, /dsh-tailagent/);
    assert.match(bundleJs, /client\.css/);

    // 3. No separate tailagent: stdout URL printed; legacy /tailagent redirects cleanly.
    assert.equal(
      nodeA.logs.join('').includes('tailagent: http'),
      false,
      'Must not print legacy standalone tailagent: entry URL',
    );
    const legacyRes = await nodeA.fetchRaw('/tailagent');
    assert.equal(legacyRes.status, 200);
    assert.match(await legacyRes.text(), /dsh App/);

    // 4. Real stealth /tailagent-peer/hello diagnostics and carrier-agnostic /api/tailagent.rpc state check.
    const helloResA = await fetch(`http://127.0.0.1:${peerPortA}/tailagent-peer/hello`);
    assert.equal(helloResA.status, 200);
    const helloTextA = await helloResA.text();
    for (const forbidden of ['@', 'tailscale', 'userLogin', 'dnsName', 'hostName', '100.89.', 'endpoints']) {
      assert.equal(helloTextA.includes(forbidden), false, `LAN /hello must not leak ${forbidden}`);
    }
    const helloA = JSON.parse(helloTextA);
    assert.equal(helloA.protocolVersion, 1);
    assert.equal(helloA.pluginVersion, pluginPkg.version);
    assert.equal(helloA.lanInviteOpen, false);

    const stateA = await nodeA.rpc('state');
    const stateB = await nodeB.rpc('state');
    assert.equal(stateA.status, 200);
    assert.equal(stateA.json.ok, true);
    assert.equal(stateA.json.data.self.pluginVersion, pluginPkg.version);
    assert.equal(stateA.json.data.self.autoMatchSameAccount, true);
    assert.equal(stateA.json.data.lanStealth, true);
    assert.equal(stateA.json.data.tailnet.autoMatchSameAccount, true);
    assert.equal(stateB.status, 200);
    assert.equal(stateB.json.ok, true);
    assert.equal(stateB.json.data.lanStealth, true);
    assert.equal(stateB.json.data.tailnet.autoMatchSameAccount, true);
    const peerIdA = stateA.json.data.self.peerId;
    const peerIdB = stateB.json.data.self.peerId;
    assert.notEqual(peerIdA, peerIdB);

    // 4b. Test updateProfile RPC round-trip & restore original profile.
    const renameRes = await nodeA.rpc('updateProfile', { displayName: 'Node A Renamed', agentHandle: 'node-a-renamed' });
    assert.equal(renameRes.status, 200);
    assert.equal(renameRes.json.ok, true);
    assert.equal(renameRes.json.data.displayName, 'Node A Renamed');
    assert.equal(renameRes.json.data.agentHandle, 'node-a-renamed');
    const restoreRes = await nodeA.rpc('updateProfile', { displayName: 'Node A', agentHandle: 'node-a' });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.data.agentHandle, 'node-a');

    // 5. Real /api/tailagent.events SSE stream connects & delivers live frames unbuffered.
    sseAbort = new AbortController();
    const sseEvents = [];
    let sseConnected = false;
    const sseRes = await nodeA.fetchRaw('/api/tailagent.events', {
      headers: { accept: 'text/event-stream' },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /^text\/event-stream/i);
    assert.equal(sseRes.headers.get('content-encoding'), null, 'SSE must not be gzip-buffered');

    const sseReader = sseRes.body.getReader();
    const sseDecoder = new TextDecoder();
    let sseBuf = '';
    const sseLoop = (async () => {
      try {
        while (!sseAbort.signal.aborted) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseBuf += sseDecoder.decode(value, { stream: true });
          if (sseBuf.includes(':connected')) sseConnected = true;
          let boundary = sseBuf.indexOf('\n\n');
          while (boundary !== -1) {
            const block = sseBuf.slice(0, boundary);
            sseBuf = sseBuf.slice(boundary + 2);
            boundary = sseBuf.indexOf('\n\n');
            for (const line of block.split('\n')) {
              if (line.startsWith('data:')) {
                sseEvents.push(JSON.parse(line.slice(5).trim()));
              }
            }
          }
        }
      } catch {
        // expected on abort
      }
    })();

    await waitFor(() => sseConnected, 'SSE :connected comment arrived immediately', 5000);

    // 6. Real LAN 6-digit pairing code Match between the two dsh nodes.
    const codeRes = await nodeA.rpc('createPairCode');
    assert.equal(codeRes.status, 200);
    assert.match(codeRes.json.data.code, /^\d{6}$/);

    const matchRes = await nodeB.rpc('matchLan', {
      endpoint: `127.0.0.1:${peerPortA}`,
      code: codeRes.json.data.code,
    });
    assert.equal(matchRes.status, 200);
    assert.equal(matchRes.json.ok, true);

    await waitFor(async () => {
      const a = await nodeA.rpc('state');
      const b = await nodeB.rpc('state');
      return (
        a.json.data.peers.some((p) => p.peerId === peerIdB && p.connected) &&
        b.json.data.peers.some((p) => p.peerId === peerIdA && p.connected)
      );
    }, 'authenticated peer WS connection');

    // 7. Create room + H2H messaging (0 LLM wakeups) + verify live SSE frame delivery.
    const roomRes = await nodeA.rpc('createRoom', { name: 'E2E Room', peerIds: [peerIdB] });
    assert.equal(roomRes.status, 200);
    const roomId = roomRes.json.data.roomId;

    await waitFor(async () => {
      const b = await nodeB.rpc('state');
      return b.json.data.rooms.some((r) => r.roomId === roomId);
    }, 'room sync to Node B');

    await nodeA.rpc('sendMessage', { roomId, content: 'hello human from node A' });
    await nodeB.rpc('sendMessage', { roomId, content: 'hi human back from node B' });

    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      const msgsB = await nodeB.rpc('roomMessages', { roomId });
      return msgsA.json.data.length === 2 && msgsB.json.data.length === 2;
    }, 'H2H delivery on both nodes');

    await waitFor(
      () => sseEvents.filter((e) => e.type === 'room.message').length >= 2,
      'live SSE room.message events',
      5000,
    );

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(readJsonLines(mockLogA).length, 0, 'H2H must not wake Node A LLM');
    assert.equal(readJsonLines(mockLogB).length, 0, 'H2H must not wake Node B LLM');

    // Test inviteRoomPeers RPC idempotency (already in room returns current room).
    const inviteRes = await nodeA.rpc('inviteRoomPeers', { roomId, peerIds: [peerIdB] });
    assert.equal(inviteRes.status, 200);
    assert.equal(inviteRes.json.ok, true);

    // 8. Cross-node @agent mention wakes ONLY Node B's in-process dsh agent, verifies coding preset tools,
    // single reply authority (agent identity, NOT human; tailagent_room_send hidden), and ephemeral agent.status SSE.
    await nodeA.rpc('sendMessage', { roomId, content: '@node-b please summarize this room' });

    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      return msgsA.json.data.some(
        (m) => m.senderKind === 'agent' && m.senderHandle === 'node-b' && m.content.includes('summary ready'),
      );
    }, 'Node B agent reply replicated to Node A', 10_000);

    const msgsAfterWake = (await nodeA.rpc('roomMessages', { roomId })).json.data;
    const nodeBReply = msgsAfterWake.find((m) => m.senderKind === 'agent' && m.senderHandle === 'node-b');
    assert.ok(nodeBReply, 'Expected Node B reply as senderKind=agent');
    assert.equal(nodeBReply.hop, 1, 'Expected agent reply hop === 1');
    assert.equal(nodeBReply.senderKind, 'agent');

    assert.equal(readJsonLines(mockLogA).length, 0, 'Node A agent must NOT wake when only @node-b is mentioned');
    const mockBLogs1 = readJsonLines(mockLogB);
    assert.equal(mockBLogs1.length, 1, 'Node B agent must wake exactly once');
    const toolsB = mockBLogs1[0].toolNames ?? [];
    assert.equal(toolsB.includes('tailagent_room_send'), false, `Wake session must hide tailagent_room_send; got: ${toolsB.join(', ')}`);
    assert.equal(toolsB.includes('ask_user_question'), false, `Wake session must hide ask_user_question; got: ${toolsB.join(', ')}`);
    assert.equal(toolsB.includes('tailagent_room_read'), true, `Wake session must keep tailagent_room_read; got: ${toolsB.join(', ')}`);
    assert.ok(nodeBReply.trace, 'Completed agent reply must persist compact CoT trace');
    assert.ok(Array.isArray(nodeBReply.trace.steps) && nodeBReply.trace.steps.length >= 1);
    assert.equal(nodeBReply.trace.status, 'completed');
    assert.equal(
      toolsB.includes('bash') || toolsB.includes('pwsh'),
      true,
      `Wake session must mount coding preset with shell tool; got: ${toolsB.join(', ')}`,
    );
    assert.equal(
      toolsB.some((n) => n === 'read' || n === 'read_file' || n === 'write_file' || n === 'glob' || n === 'grep'),
      true,
      `Wake session must mount coding preset with fs tools; got: ${toolsB.join(', ')}`,
    );

    await waitFor(
      () =>
        sseEvents.some((e) => e.type === 'agent.status' && e.status.agentHandle === 'node-b' && e.status.status === 'working') &&
        sseEvents.some((e) => e.type === 'agent.status' && e.status.agentHandle === 'node-b' && e.status.status === 'idle'),
      'Node A SSE received ephemeral agent.status working & idle for node-b',
      5000,
    );

    // 8a. Verify Node B's persisted session projection cache records agentPreset: 'standard' (NOT null).
    const projCachePath = join(homeB, 'storages', 'session_projcache', 'sessions', `tailagent-${roomId}.json`);
    if (existsSync(projCachePath)) {
      const projRaw = readFileSync(projCachePath, 'utf8');
      assert.match(projRaw, /"agentPreset":\{"ver":\d+,"seq":-?\d+,"val":"standard"\}/, 'Session projcache must record agentPreset=standard');
    }

    // 8b. Multi-step tool trace persistence check.
    await nodeA.rpc('sendMessage', { roomId, content: '@node-b tool-trace-test' });
    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      return msgsA.json.data.some(
        (m) => m.senderKind === 'agent' && m.senderHandle === 'node-b' && m.content.includes('tool-trace verified'),
      );
    }, 'Node B tool-trace-test reply replicated to Node A', 10_000);
    const toolTraceReply = (await nodeA.rpc('roomMessages', { roomId })).json.data.find(
      (m) => m.senderKind === 'agent' && m.content.includes('tool-trace verified'),
    );
    assert.ok(toolTraceReply.trace);
    assert.ok(toolTraceReply.trace.steps.some((s) => s.kind === 'tool' && s.title === 'tailagent_room_read'), 'Persisted trace must include tailagent_room_read tool step');

    // 8c. Real dsh ApprovalService bridge: non-same-account LAN peer MUST get 403; host owner Allow/Deny resolves cleanly.
    const findWaitingApprovalOn = async (nodeClient) => {
      const state = (await nodeClient.rpc('state')).json.data;
      const status = state.agentStatuses.find((s) => s.roomId === roomId && s.agentHandle === 'node-b');
      const step = status?.trace?.steps?.find((st) => st.kind === 'approval' && st.status === 'waiting' && st.approval);
      return step ? { agentMemberId: status.agentMemberId, approval: step.approval } : null;
    };

    await nodeA.rpc('sendMessage', { roomId, content: '@node-b approval-allow-test' });
    let pendingAllow = null;
    await waitFor(async () => {
      pendingAllow = await findWaitingApprovalOn(nodeB);
      return Boolean(pendingAllow);
    }, 'Node B entered awaiting_approval via real dsh ApprovalService', 10_000);
    assert.equal(pendingAllow.approval.toolName, 'e2e_escalated_action');
    assert.equal(pendingAllow.approval.sandbox, 'danger-full-access');
    assert.equal(pendingAllow.approval.canApprove, true);

    // Non-same-account LAN peer (Node A) MUST be rejected with 403!
    const forbiddenApprove = await nodeA.rpc('decideAgentToolApproval', {
      roomId,
      agentMemberId: pendingAllow.agentMemberId,
      approvalId: pendingAllow.approval.approvalId,
      decision: 'allow',
    });
    assert.equal(forbiddenApprove.status, 403, `Non-same-account peer must receive 403, got ${forbiddenApprove.status}: ${forbiddenApprove.text}`);

    // Host node owner (Node B) clicks Allow -> resolves real dsh approval and completes turn!
    const hostAllow = await nodeB.rpc('decideAgentToolApproval', {
      roomId,
      agentMemberId: pendingAllow.agentMemberId,
      approvalId: pendingAllow.approval.approvalId,
      decision: 'allow',
    });
    assert.equal(hostAllow.status, 200);
    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      return msgsA.json.data.some((m) => m.senderKind === 'agent' && m.content.includes('Cleanup completed after owner approval'));
    }, 'Node B completed turn after real dsh approval allow', 10_000);

    // Deny flow on real dsh ApprovalService!
    await nodeA.rpc('sendMessage', { roomId, content: '@node-b approval-deny-test' });
    let pendingDeny = null;
    await waitFor(async () => {
      pendingDeny = await findWaitingApprovalOn(nodeB);
      return Boolean(pendingDeny);
    }, 'Node B entered second awaiting_approval', 10_000);
    const hostDeny = await nodeB.rpc('decideAgentToolApproval', {
      roomId,
      agentMemberId: pendingDeny.agentMemberId,
      approvalId: pendingDeny.approval.approvalId,
      decision: 'deny',
    });
    assert.equal(hostDeny.status, 200);
    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      return msgsA.json.data.some((m) => m.senderKind === 'agent' && m.content.includes('Cleanup cancelled after approval was denied'));
    }, 'Node B completed turn after real dsh approval deny', 10_000);

    // 8d. Explicit manual stop over Peer WS cancels cleanly via Cancel-then-Drain and emits non-error notice!
    await nodeA.rpc('sendMessage', { roomId, content: '@node-b manual-stop-test' });
    await waitFor(async () => {
      const s = (await nodeA.rpc('state')).json.data;
      return s.agentStatuses.some((st) => st.roomId === roomId && st.agentHandle === 'node-b' && st.status === 'working');
    }, 'Node B manual-stop-test is actively working', 10_000);
    const stopRes = await nodeA.rpc('stopAgentTurn', { roomId });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.data.stopped, true);
    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      return msgsA.json.data.some((m) => m.senderKind === 'system' && m.content.includes('@node-b stopped by user.'));
    }, 'Stopped by user notice replicated to Node A', 10_000);

    const mockCountBeforeSelfMention = readJsonLines(mockLogB).length;
    // 8e. Self-@mention in agent reply must NOT re-wake Node B and must record mentions: [].
    await nodeA.rpc('sendMessage', { roomId, content: '@node-b self-mention-test' });
    await waitFor(async () => {
      const msgsA = await nodeA.rpc('roomMessages', { roomId });
      return msgsA.json.data.some(
        (m) => m.senderKind === 'agent' && m.senderHandle === 'node-b' && m.content.includes('self mention check'),
      );
    }, 'Node B self-mention-test reply replicated to Node A', 10_000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readJsonLines(mockLogB).length, mockCountBeforeSelfMention + 1, 'Self-@node-b in agent reply must NOT trigger another turn');
    const selfMentionReply = (await nodeA.rpc('roomMessages', { roomId })).json.data.find(
      (m) => m.senderKind === 'agent' && m.senderHandle === 'node-b' && m.content.includes('self mention check'),
    );
    assert.deepEqual(selfMentionReply.mentions, [], 'Self-@mention must be suppressed from mentions');

    // 9. Single-sided Dismatch severs connection & removes Node B from Node A's room.
    const dmRes = await nodeA.rpc('dismatch', { peerId: peerIdB, reason: 'e2e-sever' });
    assert.equal(dmRes.status, 200);

    await waitFor(async () => {
      const a = await nodeA.rpc('state');
      const b = await nodeB.rpc('state');
      return a.json.data.peers.length === 0 && b.json.data.peers.length === 0;
    }, 'single-sided dismatch propagation');

    const afterStateA = await nodeA.rpc('state');
    assert.equal(afterStateA.json.data.tombstones.some((t) => t.peerId === peerIdB), true);
    const roomAfter = afterStateA.json.data.rooms.find((r) => r.roomId === roomId);
    assert.equal(roomAfter.members.some((m) => m.peerId === peerIdB), false);

    // Live WebSocket reconnect attempt from dismatched peerIdB must be rejected with 4403.
    const reconnectCloseCode = await new Promise((resolveCode, rejectCode) => {
      const ws = new WebSocket(`ws://127.0.0.1:${peerPortA}/tailagent-peer/ws`);
      const timer = setTimeout(() => {
        ws.terminate();
        rejectCode(new Error('Timed out waiting for post-dismatch WS close'));
      }, 5000);
      timer.unref();
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth.challenge') {
          ws.send(JSON.stringify({
            type: 'auth.response',
            challengeId: msg.challengeId,
            clientPeerId: peerIdB,
            clientNonce: 'post_dismatch_nonce_1234',
            signature: Buffer.alloc(64).toString('base64'),
            endpoints: [],
          }));
        }
      });
      ws.on('close', (code) => {
        clearTimeout(timer);
        resolveCode(code);
      });
      ws.on('error', () => {});
    });
    assert.equal(reconnectCloseCode, 4403, 'Post-dismatch WS reconnect must be rejected with 4403');

    // 9b. v0.4.0 E2E: bind temp Git repo to room, Mouth drafts rev 1 via tools, manual revise -> rev 2,
    // stale expectedRev -> 409 REVISION_CONFLICT, confirm -> queued, settings + fleet snapshot.
    const e2eRepo = join(sandbox, 'e2e-repo');
    mkdirSync(e2eRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', e2eRepo], { stdio: 'pipe' });
    execFileSync('git', ['-C', e2eRepo, 'config', 'user.email', 'e2e@example.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', e2eRepo, 'config', 'user.name', 'E2E User'], { stdio: 'pipe' });
    writeFileSync(join(e2eRepo, 'README.md'), '# E2E Repo\n');
    execFileSync('git', ['-C', e2eRepo, 'add', 'README.md'], { stdio: 'pipe' });
    execFileSync('git', ['-C', e2eRepo, 'commit', '-m', 'init'], { stdio: 'pipe' });

    const bindRoomRes = await nodeA.rpc('createRoom', { name: 'M1 Task Room', peerIds: [], workspacePaths: [e2eRepo] });
    assert.equal(bindRoomRes.status, 200);
    const m1RoomId = bindRoomRes.json.data.roomId;

    const pbGetRes = await nodeA.rpc('playbook.get', { name: 'feature' });
    assert.equal(pbGetRes.status, 200);
    assert.equal(pbGetRes.json.ok, true);
    assert.ok(
      typeof pbGetRes.json.data.mermaid === 'string' && pbGetRes.json.data.mermaid.includes('flowchart'),
      'Expected playbook.get to return mermaid flowchart string',
    );
    const wsListRes = await nodeA.rpc('workspaceList', { roomId: m1RoomId });
    assert.equal(wsListRes.status, 200);
    assert.equal(wsListRes.json.data.roomWorkspaces.length, 1);
    assert.equal(wsListRes.json.data.roomWorkspaces[0].workspace.kind, 'main');
    const e2eMainWsId = wsListRes.json.data.roomWorkspaces[0].workspaceId;

    await nodeA.rpc('sendMessage', { roomId: m1RoomId, content: '@node-a draft-task-test' });
    await waitFor(async () => {
      const list = await nodeA.rpc('taskList', { roomId: m1RoomId });
      return list.status === 200 && list.json.data.length === 1;
    }, 'Mouth agent drafted rev 1 task via real dsh tools', 12_000);
    const draftedTask = (await nodeA.rpc('taskList', { roomId: m1RoomId })).json.data[0];
    assert.equal(draftedTask.currentRev, 1);
    assert.equal(draftedTask.title, 'E2E Mouth Investigation');
    await waitFor(
      () => sseEvents.some((e) => e.type === 'task.updated' && e.task.taskId === draftedTask.taskId),
      'live SSE task.updated event',
      5000,
    );

    const rev2Res = await nodeA.rpc('taskRevise', {
      taskId: draftedTask.taskId,
      expectedRev: 1,
      specMarkdown: '## Goal\nUpdated E2E spec v2',
      changeNote: 'Human edited rev 2',
    });
    assert.equal(rev2Res.status, 200);
    assert.equal(rev2Res.json.data.task.currentRev, 2);

    const conflictRes = await nodeA.rpc('taskRevise', {
      taskId: draftedTask.taskId,
      expectedRev: 1,
      specMarkdown: '## Goal\nStale edit',
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.ok, false);
    assert.equal(conflictRes.json.error.code, 'REVISION_CONFLICT');
    assert.equal(conflictRes.json.error.details.currentRev, 2);

    const confirmRes = await nodeA.rpc('taskConfirm', {
      taskId: draftedTask.taskId,
      expectedRev: 2,
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.json.data.status, 'queued');
    assert.equal(confirmRes.json.data.confirmedRev, 2);

    // M2 E2E: wait for Brain preflight -> Hand execution -> completed + Agent summary with trace + handSessions in fleet.
    await waitFor(async () => {
      const detail = await nodeA.rpc('taskDetail', { taskId: draftedTask.taskId });
      return detail.json?.data?.task?.status === 'completed';
    }, 'M2 Brain->Hand task completion', 12_000);

    const completedDetail = (await nodeA.rpc('taskDetail', { taskId: draftedTask.taskId })).json.data;
    assert.ok(completedDetail.task.activeHandSessionId, 'Expected activeHandSessionId after execution');
    assert.ok(completedDetail.task.summary, 'Expected persisted task summary');
    assert.ok(completedDetail.revisions.at(-1).briefMarkdown, 'Expected Brain Execution Brief saved on rev 2');

    const m1MsgsAfter = (await nodeA.rpc('roomMessages', { roomId: m1RoomId })).json.data;
    const summaryMsg = m1MsgsAfter.find((m) => m.senderKind === 'agent' && m.content.includes('Task Completed'));
    assert.ok(summaryMsg, 'Expected Agent identity summary message in room');
    assert.ok(summaryMsg.trace && summaryMsg.trace.steps.length > 0, 'Expected persisted CoT trace on summary message');

    // M2 E2E: follow-up rev 3 reuses warm reader hand_session (--resume <convId>).
    const rev3Res = await nodeA.rpc('taskRevise', {
      taskId: draftedTask.taskId,
      expectedRev: 2,
      specMarkdown: '## Goal\nFollow-up rev 3 investigation',
      changeNote: 'Follow-up check',
    });
    assert.equal(rev3Res.status, 200);
    const confirm3Res = await nodeA.rpc('taskConfirm', { taskId: draftedTask.taskId, expectedRev: 3 });
    assert.equal(confirm3Res.status, 200);
    await waitFor(async () => {
      const detail = await nodeA.rpc('taskDetail', { taskId: draftedTask.taskId });
      return detail.json?.data?.task?.status === 'completed' && detail.json?.data?.task?.confirmedRev === 3;
    }, 'M2 rev 3 follow-up resume completion', 12_000);
    const agyLogEntries = readJsonLines(mockAgyLogA);
    assert.ok(
      agyLogEntries.some((entry) => Boolean(entry.resumedConvId)),
      'Expected rev 3 follow-up to invoke mock agy with --resume',
    );

    const settingsRes = await nodeA.rpc('nodeSettingsUpdate', {
      defaultWorkspaceRoot: e2eRepo,
      permissionPreset: 'workspace-write',
      mouthModel: 'deepseek-chat',
    });
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.json.data.mouthModel, 'deepseek-chat');

    const fleetRes = await nodeA.rpc('fleetSnapshot');
    assert.equal(fleetRes.status, 200);
    assert.ok(fleetRes.json.data.nodes[0].taskCounts.done >= 1);
    assert.ok((fleetRes.json.data.nodes[0].handSessions?.length ?? 0) >= 1, 'Expected handSessions in fleetSnapshot');
    assert.equal(fleetRes.json.data.nodes[0].projects.length, 1);

    // M2 E2E: slow task -> live CoT status -> manual Stop -> clean stopped + lock release.
    const slowCreate = await nodeA.rpc('taskCreate', {
      roomId: m1RoomId,
      title: 'Slow Stop Verification',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nSLEEP_FOR_STOP until user stops',
      workspaceId: e2eMainWsId,
    });
    assert.equal(slowCreate.status, 200);
    const slowTaskId = slowCreate.json.data.task.taskId;
    await nodeA.rpc('taskConfirm', { taskId: slowTaskId, expectedRev: 1 });
    await waitFor(async () => {
      const s = await nodeA.rpc('state');
      return s.json?.data?.agentStatuses?.some((st) => st.roomId === m1RoomId && st.status === 'working');
    }, 'live CoT working status during slow Hand task', 10_000);
    const stopTurnRes = await nodeA.rpc('stopAgentTurn', { roomId: m1RoomId });
    assert.equal(stopTurnRes.status, 200);
    await waitFor(async () => {
      const detail = await nodeA.rpc('taskDetail', { taskId: slowTaskId });
      return detail.json?.data?.task?.status === 'stopped';
    }, 'slow task converged to stopped after stopAgentTurn', 10_000);
    const slowAfter = (await nodeA.rpc('taskDetail', { taskId: slowTaskId })).json.data.task;
    assert.equal(slowAfter.writeLockHeld, false);

    // 9c. v0.3.0 E2E: LAN room invite (ta:// link) + knock-to-join + zero pre-join history + approve_on_mention + kick/revoke.
    const guestRoomRes = await nodeA.rpc('createRoom', { name: 'LAN Guest Room', peerIds: [] });
    assert.equal(guestRoomRes.status, 200);
    const guestRoomId = guestRoomRes.json.data.roomId;
    await nodeA.rpc('sendMessage', { roomId: guestRoomId, content: 'secret pre-join message' });

    const inviteResLan = await nodeA.rpc('createRoomInvite', {
      roomId: guestRoomId,
      ttlSeconds: 300,
      maxGuests: 1,
      hostAlias: 'Host Alias',
      historyBackfill: 0,
      guestAgentPolicy: 'approve_on_mention',
      requireKnock: true,
    });
    assert.equal(inviteResLan.status, 200);
    assert.equal(inviteResLan.json.ok, true);
    const lanInvite = inviteResLan.json.data;
    assert.match(lanInvite.shareLink, /^ta:\/\/127\.0\.0\.1:\d+\/\d{6}$/);

    // /hello indicates invite open but STILL leaks zero PII or raw code.
    const openHelloText = await (await fetch(`http://127.0.0.1:${peerPortA}/tailagent-peer/hello`)).text();
    assert.equal(JSON.parse(openHelloText).lanInviteOpen, true);
    for (const forbidden of ['@', 'tailscale', 'userLogin', lanInvite.code]) {
      assert.equal(openHelloText.includes(forbidden), false, `Open LAN /hello leaked ${forbidden}`);
    }

    const joinRes = await nodeB.rpc('joinLanRoom', {
      target: lanInvite.shareLink,
      guestAlias: 'E2E Guest',
    });
    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.json.data.status, 'pending_knock');
    const knockId = joinRes.json.data.knockId;

    await waitFor(async () => {
      const s = await nodeA.rpc('state');
      return s.json.data.pendingKnocks.some((k) => k.knockId === knockId);
    }, 'host received knock request', 5000);

    const approveKnockRes = await nodeA.rpc('approveRoomKnock', { knockId });
    assert.equal(approveKnockRes.status, 200);

    await waitFor(async () => {
      const s = await nodeB.rpc('state');
      return s.json.data.rooms.some((r) => r.roomId === guestRoomId);
    }, 'guest admitted and synced room', 8000);

    const guestInitialMsgs = await nodeB.rpc('roomMessages', { roomId: guestRoomId });
    assert.equal(
      guestInitialMsgs.json.data.some((m) => m.content.includes('secret pre-join message')),
      false,
      'historyBackfill=0 must not leak pre-join messages',
    );

    // Guest MUST be rejected with 403 GUEST_FORBIDDEN on workspace bind and task mutations.
    const guestBindRes = await nodeB.rpc('roomBindWorkspace', { roomId: guestRoomId, path: e2eRepo });
    assert.equal(guestBindRes.status, 403);
    assert.equal(guestBindRes.json.error.code, 'GUEST_FORBIDDEN');
    const guestTaskRes = await nodeB.rpc('taskCreate', {
      roomId: guestRoomId,
      title: 'Guest attempt',
      playbookName: 'feature',
      specMarkdown: '## Goal\nBlocked',
    });
    assert.equal(guestTaskRes.status, 403);
    assert.equal(guestTaskRes.json.error.code, 'GUEST_FORBIDDEN');

    // v0.7.0 E2E: Plan-first progress RPCs (task.planUpdateStep, task.planAddStep) + guest 403 + SSE broadcast.
    const planRoomTaskRes = await nodeA.rpc('taskCreate', {
      roomId: m1RoomId,
      title: 'Plan Progress E2E Task',
      playbookName: 'feature',
      specMarkdown: [
        '## Goal',
        'Verify v0.7.0 Plan progress RPC & SSE updates.',
        '',
        '## Plan',
        '- [ ] First checkpoint',
        '- [ ] Second checkpoint',
      ].join('\n'),
      workspaceId: e2eMainWsId,
    });
    assert.equal(planRoomTaskRes.status, 200);
    const planTask = planRoomTaskRes.json.data.task;
    assert.equal(planTask.planSteps.length, 2);

    const updStepRes = await nodeA.rpc('task.planUpdateStep', {
      taskId: planTask.taskId,
      stepId: planTask.planSteps[0].id,
      status: 'done',
      evidence: 'Verified via E2E RPC',
    });
    assert.equal(updStepRes.status, 200);
    assert.equal(updStepRes.json.data.planSteps[0].status, 'done');
    assert.equal(updStepRes.json.data.planSteps[0].evidence, 'Verified via E2E RPC');

    const addStepRes = await nodeA.rpc('task.planAddStep', {
      taskId: planTask.taskId,
      title: 'Extra discovered check',
      status: 'in_progress',
      addedDynamically: true,
    });
    assert.equal(addStepRes.status, 200);
    assert.equal(addStepRes.json.data.planSteps.length, 3);
    assert.equal(addStepRes.json.data.planSteps[2].addedDynamically, true);

    await waitFor(
      () => sseEvents.some((ev) => ev.type === 'task.updated' && ev.task?.taskId === planTask.taskId && ev.task?.planSteps?.length === 3),
      'SSE broadcast for task.planAddStep',
      5000,
    );

    const hostGuestPlanTask = (await nodeA.rpc('taskCreate', {
      roomId: guestRoomId,
      title: 'Host Plan Task in Guest Room',
      playbookName: 'investigation',
      specMarkdown: '## Plan\n- [ ] Check guest rejection',
    })).json.data.task;
    // Host tasks are private and must NOT be replicated to LAN guest nodes.
    const guestStateCheck = (await nodeB.rpc('state')).json.data;
    assert.equal(
      (guestStateCheck.tasksByRoom?.[guestRoomId] ?? []).some((t) => t.taskId === hostGuestPlanTask.taskId),
      false,
      'Host tasks must not replicate to LAN guest',
    );
    const guestUnknownTaskRes = await nodeB.rpc('task.planUpdateStep', {
      taskId: hostGuestPlanTask.taskId,
      stepId: hostGuestPlanTask.planSteps[0].id,
      status: 'done',
    });
    assert.equal(guestUnknownTaskRes.status, 404);

    // Even if a task row exists locally for the guest room, HTTP RPC must return 403 GUEST_FORBIDDEN.
    {
      const dbB = new DatabaseSync(join(dataB, 'tailagent.sqlite'));
      dbB.prepare(`
        INSERT INTO tasks (task_id, room_id, owner_peer_id, playbook_name, mode, title, status, current_rev, plan_steps_json, created_at, updated_at)
        VALUES (?, ?, ?, 'investigation', 'read_only', 'Guest Local Probe', 'drafting', 1, ?, ?, ?)
      `).run(
        hostGuestPlanTask.taskId,
        guestRoomId,
        peerIdA,
        JSON.stringify(hostGuestPlanTask.planSteps),
        Date.now(),
        Date.now(),
      );
      dbB.close();
    }
    const guestPlanUpdRes = await nodeB.rpc('task.planUpdateStep', {
      taskId: hostGuestPlanTask.taskId,
      stepId: hostGuestPlanTask.planSteps[0].id,
      status: 'done',
    });
    assert.equal(guestPlanUpdRes.status, 403);
    assert.equal(guestPlanUpdRes.json.error.code, 'GUEST_FORBIDDEN');
    const guestPlanAddRes = await nodeB.rpc('task.planAddStep', {
      taskId: hostGuestPlanTask.taskId,
      title: 'Guest forged step',
    });
    assert.equal(guestPlanAddRes.status, 403);
    assert.equal(guestPlanAddRes.json.error.code, 'GUEST_FORBIDDEN');

    const mockCountABefore = readJsonLines(mockLogA).length;
    await nodeB.rpc('sendMessage', { roomId: guestRoomId, content: '@node-a guest hello summary' });
    await waitFor(async () => {
      const s = await nodeA.rpc('state');
      return s.json.data.pendingAgentApprovals.some((a) => a.roomId === guestRoomId);
    }, 'guest @node-a created pending agent approval', 5000);
    assert.equal(readJsonLines(mockLogA).length, mockCountABefore, 'approve_on_mention must NOT auto-wake LLM');

    const approvalId = (await nodeA.rpc('state')).json.data.pendingAgentApprovals[0].approvalId;
    const runAprRes = await nodeA.rpc('approveAgentWake', { approvalId });
    assert.equal(runAprRes.status, 200);

    await waitFor(async () => {
      const msgsB = await nodeB.rpc('roomMessages', { roomId: guestRoomId });
      return msgsB.json.data.some((m) => m.senderKind === 'agent' && m.senderHandle === 'node-a');
    }, 'approved guest @node-a wake replied to room', 10_000);
    assert.equal(readJsonLines(mockLogA).length, mockCountABefore + 1, 'Host LLM must wake exactly once after approval');

    // Kick guest -> revokes credential immediately & closes room cleanly.
    const kickRes = await nodeA.rpc('kickRoomGuest', { roomId: guestRoomId, peerId: peerIdB, reason: 'e2e-kick' });
    assert.equal(kickRes.status, 200);
    await waitFor(async () => {
      const s = await nodeB.rpc('state');
      return s.json.data.rooms.find((r) => r.roomId === guestRoomId)?.closedAt !== null;
    }, 'guest received kick revocation', 5000);

    // 9d. v0.6.0 M3 E2E: re-pair A <-> B, verify lan-code 403 on dispatch & zero telemetry,
    // promote to same-account, verify live fleet.telemetry, cross-node blind review, stacked merge, and GC audit/cleanup!
    const m3PairCode = (await nodeA.rpc('createPairCode')).json.data.code;
    const m3Match = await nodeB.rpc('matchLan', { endpoint: `127.0.0.1:${peerPortA}`, code: m3PairCode });
    assert.equal(m3Match.status, 200);
    await waitFor(async () => {
      const sA = await nodeA.rpc('state');
      return sA.json.data.peers.some((p) => p.peerId === peerIdB && p.connected);
    }, 'M3 A <-> B reconnected over WS', 8000);

    // While lan-code (not same-account), remote dispatch MUST fail with 403!
    const lanDispatchRes = await nodeA.rpc('taskDispatchRemote', {
      taskId: draftedTask.taskId,
      targetPeerId: peerIdB,
    });
    assert.equal(lanDispatchRes.status, 403);
    assert.equal(lanDispatchRes.json.error.code, 'FORBIDDEN');

    // Verify LAN peer received zero host telemetry from A.
    const lanFleetB = (await nodeB.rpc('fleetSnapshot')).json.data;
    assert.equal(
      lanFleetB.nodes.find((n) => n.peerId === peerIdA)?.remoteProjects,
      undefined,
      'lan-code peer must not receive host fleet.telemetry',
    );

    // Promote A <-> B to same-account Tailnet peers in SQLite.
    for (const [dbFile, targetPeer, nodeId] of [
      [join(dataA, 'tailagent.sqlite'), peerIdB, 'n_e2e_b'],
      [join(dataB, 'tailagent.sqlite'), peerIdA, 'n_e2e_a'],
    ]) {
      const db = new DatabaseSync(dbFile);
      db.prepare(`
        UPDATE peers
        SET trust_source = 'tailnet-same-account',
            same_account = 1,
            tailscale_login = 'owner@example.com',
            tailscale_node_id = ?
        WHERE peer_id = ?
      `).run(nodeId, targetPeer);
      db.close();
    }

    // Register a separate local repo on B with the same logical project slug (`e2e-repo`).
    const e2eRepoBInner = join(sandbox, 'e2e-repo-b-wrap', 'e2e-repo');
    mkdirSync(e2eRepoBInner, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', e2eRepoBInner], { stdio: 'pipe' });
    execFileSync('git', ['-C', e2eRepoBInner, 'config', 'user.email', 'e2e@example.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', e2eRepoBInner, 'config', 'user.name', 'E2E User'], { stdio: 'pipe' });
    writeFileSync(join(e2eRepoBInner, 'README.md'), '# E2E Repo B\n');
    execFileSync('git', ['-C', e2eRepoBInner, 'add', 'README.md'], { stdio: 'pipe' });
    execFileSync('git', ['-C', e2eRepoBInner, 'commit', '-m', 'init B'], { stdio: 'pipe' });
    const regBRes = await nodeB.rpc('workspaceDiscover', { path: e2eRepoBInner, name: 'e2e-repo' });
    assert.equal(regBRes.status, 200);

    // Wait for live fleet.telemetry from B to appear in A's Fleet snapshot.
    await waitFor(async () => {
      const f = (await nodeA.rpc('fleetSnapshot')).json.data;
      const remoteB = f.nodes.find((n) => n.peerId === peerIdB);
      return Boolean(remoteB?.remoteProjects?.some((p) => p.slug === 'e2e-repo'));
    }, 'M3 live fleet.telemetry hydrated on nodeA from nodeB', 8000);

    // Create a shared room + feature worktree on nodeA, execute remote fresh-blind review on nodeB, then stacked merge + GC!
    const m3RoomRes = await nodeA.rpc('createRoom', {
      name: 'M3 Collaboration Room',
      peerIds: [peerIdB],
      workspacePaths: [e2eRepo],
    });
    assert.equal(m3RoomRes.status, 200);
    const m3RoomId = m3RoomRes.json.data.roomId;
    await waitFor(async () => {
      const sB = await nodeB.rpc('state');
      return sB.json.data.rooms.some((r) => r.roomId === m3RoomId);
    }, 'M3 room synced to nodeB', 6000);

    const wtCleanPath = realpathSync(sandbox) + '/e2e-wt-merge';
    const wtDirtyPath = realpathSync(sandbox) + '/e2e-wt-dirty';
    execFileSync('git', ['-C', e2eRepo, 'worktree', 'add', '-b', 'feat/e2e-merge', wtCleanPath, 'main'], { stdio: 'pipe' });
    writeFileSync(join(wtCleanPath, 'm3-feature.txt'), 'shipped in m3\n');
    execFileSync('git', ['-C', wtCleanPath, 'add', 'm3-feature.txt'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtCleanPath, 'commit', '-m', 'feat: m3 feature'], { stdio: 'pipe' });

    execFileSync('git', ['-C', e2eRepo, 'worktree', 'add', '-b', 'feat/e2e-dirty', wtDirtyPath, 'main'], { stdio: 'pipe' });
    writeFileSync(join(wtDirtyPath, 'wip.txt'), 'dirty wip\n');

    const regCleanWt = await nodeA.rpc('workspaceDiscover', { path: wtCleanPath, name: 'e2e-repo' });
    assert.equal(regCleanWt.status, 200);
    const cleanWtId = regCleanWt.json.data.matchedWorkspace.workspaceId;
    const projectIdA = regCleanWt.json.data.project.projectId;

    const m3WriteTask = (await nodeA.rpc('taskCreate', {
      roomId: m3RoomId,
      title: 'M3 Stacked Feature',
      playbookName: 'feature',
      specMarkdown: '## Goal\nVerify cross-node blind review and stacked merge',
      workspaceId: cleanWtId,
    })).json.data.task;

    // Trigger remote blind review on nodeB -> fresh-blind session -> approved -> ready_to_merge!
    const brRes = await nodeA.rpc('taskBlindReview', {
      parentTaskId: m3WriteTask.taskId,
      targetPeerId: peerIdB,
    });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.json.data.remote, true);

    await waitFor(async () => {
      const detail = (await nodeA.rpc('taskDetail', { taskId: m3WriteTask.taskId })).json.data.task;
      return detail.reviewVerdict === 'approved' && detail.blindReviewVerified === true && detail.status === 'ready_to_merge';
    }, 'M3 remote blind review verdict arrived on nodeA', 12_000);

    // Execute stacked merge -> transitions task to merged and puts wtCleanPath into safe_to_remove GC bucket!
    const mergeStackRes = await nodeA.rpc('mergeStackExecute', {
      projectId: projectIdA,
      taskIds: [m3WriteTask.taskId],
    });
    assert.equal(mergeStackRes.status, 200);
    assert.equal(mergeStackRes.json.data.merged.length, 1);
    assert.equal(mergeStackRes.json.data.merged[0].task.status, 'merged');

    // Run GC safety audit: feat/e2e-merge MUST be safe_to_remove, feat/e2e-dirty MUST be needs_review!
    const gcRunRes = await nodeA.rpc('gcAuditRun', { projectId: projectIdA });
    assert.equal(gcRunRes.status, 200);
    const gcAudit = gcRunRes.json.data[0];
    const gcItems = JSON.parse(gcAudit.itemsJson);
    assert.equal(gcItems.find((i) => i.branch === 'feat/e2e-merge')?.bucket, 'safe_to_remove');
    assert.equal(gcItems.find((i) => i.branch === 'feat/e2e-dirty')?.bucket, 'needs_review');

    // Confirmed cleanup removes clean merged worktree ONLY, leaving dirty worktree and branch ref intact!
    const gcConfirmRes = await nodeA.rpc('gcAuditConfirm', {
      auditId: gcAudit.auditId,
      workspacePaths: [wtCleanPath],
    });
    assert.equal(gcConfirmRes.status, 200);
    assert.equal(gcConfirmRes.json.data.removedPaths.length, 1);
    assert.equal(existsSync(wtCleanPath), false);
    assert.equal(existsSync(wtDirtyPath), true);
    const preservedRef = execFileSync('git', ['-C', e2eRepo, 'rev-parse', 'refs/heads/feat/e2e-merge'], { encoding: 'utf8' }).trim();
    assert.ok(preservedRef.length >= 7);

    sseAbort.abort();
    await sseLoop;
    sseAbort = null;

    // 10. Clean teardown: both processes exit, all test ports closed.
    const webPortA = nodeA.webPort;
    const webPortB = nodeB.webPort;
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    nodeA = null;
    nodeB = null;

    await waitFor(
      async () =>
        !(await isPortOpen(peerPortA)) &&
        !(await isPortOpen(peerPortB)) &&
        !(await isPortOpen(webPortA)) &&
        !(await isPortOpen(webPortB)),
      'all E2E ports closed after teardown',
      5000,
    );
  } catch (err) {
    if (nodeA) console.error('=== nodeA logs ===\n' + nodeA.logs.join(''));
    if (nodeB) console.error('=== nodeB logs ===\n' + nodeB.logs.join(''));
    console.error('=== mockLogB ===\n' + (existsSync(mockLogB) ? readFileSync(mockLogB, 'utf8') : '(missing)'));
    try {
      if (nodeA) {
        const sA = await nodeA.rpc('state');
        console.error('=== nodeA state ===\n' + JSON.stringify({ agentStatuses: sA.json?.data?.agentStatuses, rooms: sA.json?.data?.rooms?.map((r) => ({ id: r.roomId, nextSeq: r.nextSeq })) }, null, 2));
        for (const r of sA.json?.data?.rooms ?? []) {
          const m = await nodeA.rpc('roomMessages', { roomId: r.roomId });
          console.error(`=== room ${r.roomId} msgs ===\n` + JSON.stringify(m.json?.data, null, 2));
        }
      }
    } catch {}
    throw err;
  } finally {
    sseAbort?.abort();
    await Promise.allSettled([nodeA?.stop(), nodeB?.stop()]);
    rmSync(sandbox, { recursive: true, force: true });
  }
});
