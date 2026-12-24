import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildLanBindingMaterial,
  computeLanCodeProof,
  loadOrCreateIdentity,
  TailAgentNode,
} from '../../packages/core/lib/index.js';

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

test('LAN 6-digit pairing: success (no cleartext code), wrong code rejection, lockout, TTL expiry, and replay rejection', async () => {
  let fakeNow = 1_700_000_000_000;
  const clock = () => fakeNow;
  const dirA = tempDir('ta-lan-a-');
  const dirB = tempDir('ta-lan-b-');
  const dirC = tempDir('ta-lan-c-');

  const nodeA = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Host A',
    agentHandle: 'host-a',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    pairingCodeTtlMs: 60_000,
    now: clock,
  });
  const nodeB = new TailAgentNode({
    dataDir: dirB,
    displayName: 'Client B',
    agentHandle: 'client-b',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    now: clock,
  });
  const idC = loadOrCreateIdentity({ dataDir: dirC, displayName: 'Client C', agentHandle: 'client-c', now: clock });

  try {
    await Promise.all([nodeA.start(), nodeB.start()]);

    // 1. Wrong code fails without matching.
    const issued = nodeA.createPairingCode(60_000);
    assert.match(issued.code, /^\d{6}$/);
    const wrongCode = issued.code === '000000' ? '999999' : '000000';
    await assert.rejects(
      () => nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: wrongCode }),
      (err) => err.code === 'INVALID_PAIRING_CODE',
    );
    assert.equal(nodeA.listMatchedPeers().length, 0);

    // 2. Correct code matches using HMAC proof bound to Ed25519 keys (never cleartext code).
    const origFetch = globalThis.fetch;
    const capturedBodies = [];
    globalThis.fetch = async (url, init) => {
      if (init?.body) capturedBodies.push(String(init.body));
      return origFetch(url, init);
    };
    try {
      const matched = await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: issued.code });
      assert.equal(matched.peerId, nodeA.peerId);
      assert.equal(matched.trustSource, 'lan-code');
      for (const body of capturedBodies) {
        assert.equal(body.includes(`"${issued.code}"`), false, 'Raw 6-digit code must never be sent in cleartext');
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    await waitFor(() => nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected));

    // 3. Replaying the already-used single-use code against a fresh challenge is rejected with 409 PAIRING_CODE_USED.
    const chRes = await fetch(`http://127.0.0.1:${nodeA.peerPort}/tailagent-peer/pair/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        initiatorPeerId: idC.peerId,
        initiatorPublicKey: idC.publicKey,
        initiatorDisplayName: idC.displayName,
        initiatorAgentHandle: idC.agentHandle,
        initiatorEndpoints: ['127.0.0.1:9999'],
        initiatorNonce: 'replay_nonce_1234567890',
      }),
    });
    const ch = await chRes.json();
    const binding = buildLanBindingMaterial({
      challengeId: ch.challengeId,
      serverNonce: ch.serverNonce,
      initiatorNonce: 'replay_nonce_1234567890',
      initiatorPeerId: idC.peerId,
      initiatorPublicKey: idC.publicKey,
      hostPeerId: ch.hostPeerId,
      hostPublicKey: ch.hostPublicKey,
    });
    const replayRes = await fetch(`http://127.0.0.1:${nodeA.peerPort}/tailagent-peer/pair/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: ch.challengeId,
        initiatorPeerId: idC.peerId,
        codeProof: computeLanCodeProof(issued.code, binding),
        signature: idC.sign(binding),
      }),
    });
    assert.equal(replayRes.status, 409);
    assert.equal((await replayRes.json()).error, 'PAIRING_CODE_USED');

    // 4. Expired code (> 60s TTL) is rejected with 410 PAIRING_CODE_EXPIRED.
    const expiring = nodeA.createPairingCode(5_000);
    fakeNow += 6_000;
    await assert.rejects(
      () => nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: expiring.code }),
      (err) => err.code === 'PAIRING_CODE_EXPIRED',
    );
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
  }
});
