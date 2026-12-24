import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  derivePeerId,
  loadOrCreateIdentity,
  TailAgentNode,
} from '../../packages/core/lib/index.js';

const requireFromCore = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const WebSocket = requireFromCore('ws');

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test('Ed25519 identity generates, persists with 0600 perms, reloads identically, and rejects tampered peerId', () => {
  const dir = tempDir('ta-id-');
  try {
    const first = loadOrCreateIdentity({ dataDir: dir, displayName: 'Mac Mini', agentHandle: 'mac-mini' });
    const stat = statSync(join(dir, 'identity.json'));
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(first.peerId, derivePeerId(first.publicKey));

    const sig = first.sign('hello-tailagent');
    assert.equal(first.verify(first.publicKey, 'hello-tailagent', sig), true);
    assert.equal(first.verify(first.publicKey, 'tampered', sig), false);

    const second = loadOrCreateIdentity({ dataDir: dir });
    assert.equal(second.peerId, first.peerId);
    assert.equal(second.publicKey, first.publicKey);
    assert.equal(second.agentHandle, 'mac-mini');

    // Tampered peerId must fail boundary check.
    const identityPath = join(dir, 'identity.json');
    const raw = JSON.parse(readFileSync(identityPath, 'utf8'));
    raw.peerId = 'ta_invalid00000000000000';
    chmodSync(identityPath, 0o600);
    writeFileSync(identityPath, JSON.stringify(raw));
    assert.throws(() => loadOrCreateIdentity({ dataDir: dir }), /peerId does not match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WebSocket transport enforces mutual Ed25519 auth and rejects unknown/forged peers', async () => {
  const dirA = tempDir('ta-ws-a-');
  const dirB = tempDir('ta-ws-b-');
  const dirEvil = tempDir('ta-ws-evil-');
  const nodeA = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Node A',
    agentHandle: 'node-a',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const nodeB = new TailAgentNode({
    dataDir: dirB,
    displayName: 'Node B',
    agentHandle: 'node-b',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const evilId = loadOrCreateIdentity({ dataDir: dirEvil, displayName: 'Evil', agentHandle: 'evil' });

  try {
    await Promise.all([nodeA.start(), nodeB.start()]);

    // Unmatched peer must be rejected with 4403.
    const unknownCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${nodeA.peerPort}/tailagent-peer/ws`);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth.challenge') {
          ws.send(JSON.stringify({
            type: 'auth.response',
            challengeId: msg.challengeId,
            clientPeerId: evilId.peerId,
            clientNonce: 'nonce_1234567890123456',
            signature: evilId.sign('bogus'),
            endpoints: [],
          }));
        }
      });
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(unknownCode, 4403);

    // Pair A and B over LAN, then verify mutual Ed25519 WS connects.
    const code = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: code.code });
    await waitFor(() =>
      nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected) &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );

    // Matched peerId presenting a forged signature must still be rejected with 4403.
    const forgedCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${nodeA.peerPort}/tailagent-peer/ws`);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth.challenge') {
          ws.send(JSON.stringify({
            type: 'auth.response',
            challengeId: msg.challengeId,
            clientPeerId: nodeB.peerId,
            clientNonce: 'nonce_1234567890123456',
            signature: evilId.sign('forged-payload'),
            endpoints: [],
          }));
        }
      });
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(forgedCode, 4403);
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirEvil, { recursive: true, force: true });
  }
});
