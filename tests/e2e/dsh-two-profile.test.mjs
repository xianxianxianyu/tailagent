import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const requireFromCore = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const WebSocket = requireFromCore('ws');

const testDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(testDir, '../..');
const tgzPath = resolve(rootDir, 'dist/dsh-tailagent-0.1.0.tgz');
const mockPluginPath = resolve(testDir, 'mock-llm-plugin.mjs');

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
        TAILAGENT_MOCK_LLM_LOG: opts.mockLogPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let authUrl = '';
  let tailagentUrl = '';
  const onChunk = (chunk) => {
    const text = chunk.toString('utf8');
    logs.push(text);
    const full = logs.join('');
    const webMatch = /dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/.exec(full);
    if (webMatch?.[1]) authUrl = webMatch[1];
    const taMatch = /tailagent:\s*(http:\/\/127\.0\.0\.1:\d+\/tailagent)/.exec(full);
    if (taMatch?.[1]) tailagentUrl = taMatch[1];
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
      () => child.exitCode !== null || (Boolean(authUrl) && Boolean(tailagentUrl)),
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

  const origin = new URL(tailagentUrl).origin;
  const webPort = Number(new URL(origin).port);
  const api = async (path, init) => {
    const res = await fetch(`${origin}/tailagent${path}`, {
      ...init,
      headers: {
        cookie: cookieHeader,
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // HTML response
    }
    return { status: res.status, text, json };
  };

  return {
    child,
    origin,
    webPort,
    peerPort: opts.peerPort,
    tailagentUrl,
    api,
    logs,
    stop: stopChild,
  };
}

test('Real two-profile dsh E2E: in-process load, LAN match, H2H=0 tokens, cross-node @agent wake, dismatch, clean teardown', async () => {
  assert.ok(existsSync(tgzPath), `Expected packed tarball at ${tgzPath}`);

  const sandbox = mkdtempSync(join(tmpdir(), 'tailagent-e2e-'));
  const homeA = join(sandbox, 'home-a');
  const homeB = join(sandbox, 'home-b');
  const dataA = join(sandbox, 'data-a');
  const dataB = join(sandbox, 'data-b');
  const patchA = join(sandbox, 'patch-a.yml');
  const patchB = join(sandbox, 'patch-b.yml');
  const mockLogA = join(sandbox, 'mock-a.jsonl');
  const mockLogB = join(sandbox, 'mock-b.jsonl');
  const peerPortA = await getFreePort();
  const peerPortB = await getFreePort();

  let nodeA = null;
  let nodeB = null;

  try {
    prepareProfile(homeA, 'tailagent-e2e-a', patchA);
    prepareProfile(homeB, 'tailagent-e2e-b', patchB);

    nodeA = await startDshNode({
      profileName: 'tailagent-e2e-a',
      dshHome: homeA,
      dataDir: dataA,
      displayName: 'Node A',
      agentHandle: 'node-a',
      peerPort: peerPortA,
      patchPath: patchA,
      mockLogPath: mockLogA,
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
    });

    // 1. Zero extra daemon child processes spawned by TailAgent plugin.
    for (const [label, proc] of [['nodeA', nodeA.child], ['nodeB', nodeB.child]]) {
      try {
        const children = execFileSync('pgrep', ['-P', String(proc.pid)], { encoding: 'utf8' }).trim();
        assert.equal(children, '', `${label} spawned unexpected child daemon(s): ${children}`);
      } catch (err) {
        // pgrep exits 1 when no matching child processes exist — which is expected.
        assert.equal(err.status, 1, `pgrep failed unexpectedly for ${label}`);
      }
    }

    // 2. TailAgent UI & state endpoints work behind dsh auth cookie.
    const uiA = await nodeA.api('');
    assert.equal(uiA.status, 200);
    assert.match(uiA.text, /TailAgent/);

    const stateA = await nodeA.api('/api/state');
    const stateB = await nodeB.api('/api/state');
    assert.equal(stateA.status, 200);
    assert.equal(stateB.status, 200);
    const peerIdA = stateA.json.self.peerId;
    const peerIdB = stateB.json.self.peerId;
    assert.notEqual(peerIdA, peerIdB);

    // 3. Real LAN 6-digit pairing code Match between the two dsh nodes.
    const codeRes = await nodeA.api('/api/pair-code', { method: 'POST', body: '{}' });
    assert.equal(codeRes.status, 200);
    assert.match(codeRes.json.code, /^\d{6}$/);

    const matchRes = await nodeB.api('/api/match/lan', {
      method: 'POST',
      body: JSON.stringify({ endpoint: `127.0.0.1:${peerPortA}`, code: codeRes.json.code }),
    });
    assert.equal(matchRes.status, 200);

    await waitFor(async () => {
      const a = await nodeA.api('/api/state');
      const b = await nodeB.api('/api/state');
      return (
        a.json.peers.some((p) => p.peerId === peerIdB && p.connected) &&
        b.json.peers.some((p) => p.peerId === peerIdA && p.connected)
      );
    }, 'authenticated peer WS connection');

    // 4. Create room + H2H messaging (0 LLM wakeups on both nodes).
    const roomRes = await nodeA.api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'E2E Room', peerIds: [peerIdB] }),
    });
    assert.equal(roomRes.status, 200);
    const roomId = roomRes.json.roomId;

    await waitFor(async () => {
      const b = await nodeB.api('/api/state');
      return b.json.rooms.some((r) => r.roomId === roomId);
    }, 'room sync to Node B');

    await nodeA.api(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'hello human from node A' }),
    });
    await nodeB.api(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'hi human back from node B' }),
    });

    await waitFor(async () => {
      const msgsA = await nodeA.api(`/api/rooms/${roomId}/messages`);
      const msgsB = await nodeB.api(`/api/rooms/${roomId}/messages`);
      return msgsA.json.length === 2 && msgsB.json.length === 2;
    }, 'H2H delivery on both nodes');

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(readJsonLines(mockLogA).length, 0, 'H2H must not wake Node A LLM');
    assert.equal(readJsonLines(mockLogB).length, 0, 'H2H must not wake Node B LLM');

    // 5. Cross-node @agent mention wakes ONLY Node B's in-process dsh agent and replicates reply to Node A.
    await nodeA.api(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: '@node-b please summarize this room' }),
    });

    try {
      await waitFor(async () => {
        const msgsA = await nodeA.api(`/api/rooms/${roomId}/messages`);
        return msgsA.json.some((m) => m.senderKind === 'agent' && m.senderHandle === 'node-b' && m.content.includes('summary ready'));
      }, 'Node B agent reply replicated to Node A', 10_000);
    } catch (err) {
      const msgsA = await nodeA.api(`/api/rooms/${roomId}/messages`);
      throw new Error(
        `${err.message}\nmsgsA=${JSON.stringify(msgsA.json)}\nmockLogB=${JSON.stringify(readJsonLines(mockLogB))}\nnodeB logs:\n${nodeB.logs.join('')}\nnodeA logs:\n${nodeA.logs.join('')}`,
      );
    }

    assert.equal(readJsonLines(mockLogA).length, 0, 'Node A agent must NOT wake when only @node-b is mentioned');
    assert.equal(readJsonLines(mockLogB).length, 1, 'Node B agent must wake exactly once');

    // 6. Single-sided Dismatch severs connection & removes Node B from Node A's room.
    const dmRes = await nodeA.api('/api/dismatch', {
      method: 'POST',
      body: JSON.stringify({ peerId: peerIdB, reason: 'e2e-sever' }),
    });
    assert.equal(dmRes.status, 200);

    await waitFor(async () => {
      const a = await nodeA.api('/api/state');
      const b = await nodeB.api('/api/state');
      return a.json.peers.length === 0 && b.json.peers.length === 0;
    }, 'single-sided dismatch propagation');

    const afterStateA = await nodeA.api('/api/state');
    assert.equal(afterStateA.json.tombstones.some((t) => t.peerId === peerIdB), true);
    const roomAfter = afterStateA.json.rooms.find((r) => r.roomId === roomId);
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

    // 7. Clean teardown: both processes exit, all test ports closed.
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
  } finally {
    await Promise.allSettled([nodeA?.stop(), nodeB?.stop()]);
    rmSync(sandbox, { recursive: true, force: true });
  }
});
