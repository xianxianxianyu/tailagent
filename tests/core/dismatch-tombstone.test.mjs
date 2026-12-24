import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TailAgentNode } from '../../packages/core/lib/index.js';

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

function sameAccountTailscale(nodeId) {
  return {
    async getStatus() {
      return {
        available: true,
        backendState: 'Running',
        self: {
          nodeId: 'nA',
          hostName: 'mac-mini',
          dnsName: 'mac-mini.tail.ts.net',
          userId: 1001,
          userLogin: 'owner@example.com',
          tailscaleIps: ['100.89.20.70'],
        },
        peers: [],
      };
    },
    async whoIs() {
      return {
        nodeId,
        dnsName: 'moyu.tail.ts.net',
        hostName: 'moyu',
        userId: 1001,
        userLogin: 'owner@example.com',
        addresses: ['100.89.20.71'],
        sameAccount: true,
        sharedPeer: false,
      };
    },
  };
}

test('Single-sided dismatch severs WS, strips peer from hosted room, persists tombstone across restart, and blocks auto-match until explicit rematch', async () => {
  const dirA = tempDir('ta-dm-a-');
  const dirB = tempDir('ta-dm-b-');

  const createA = () =>
    new TailAgentNode({
      dataDir: dirA,
      displayName: 'Node A',
      agentHandle: 'node-a',
      peerHost: '127.0.0.1',
      peerPort: 0,
      advertisedHosts: ['127.0.0.1'],
      enableMdns: false,
      enableTailnet: true,
      tailscaleClient: sameAccountTailscale('nB'),
    });

  let nodeA = createA();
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

  try {
    await Promise.all([nodeA.start(), nodeB.start()]);
    assert.equal(nodeA.getState().tailnet.autoMatchSameAccount, true);

    // Match via Tailnet auto-match first.
    const matched = await nodeB.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` });
    assert.equal(matched.status, 'matched');
    await waitFor(() =>
      nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected) &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );

    // Host a room on A containing B.
    const room = nodeA.createRoom({ name: 'Ops Room', peerIds: [nodeB.peerId] });
    assert.equal(room.members.some((m) => m.peerId === nodeB.peerId), true);

    // Node A unilaterally dismatches Node B.
    nodeA.dismatchPeer(nodeB.peerId, 'manual-sever');

    await waitFor(() => nodeB.listMatchedPeers().length === 0);
    assert.equal(nodeA.listMatchedPeers().length, 0);
    assert.equal(nodeA.getState().tombstones.some((t) => t.peerId === nodeB.peerId), true);

    // Peer B must have been removed from A's hosted room with a system notice.
    const roomAfter = nodeA.listRooms().find((r) => r.roomId === room.roomId);
    assert.equal(roomAfter.members.some((m) => m.peerId === nodeB.peerId), false);
    const msgs = nodeA.getRoomMessages(room.roomId);
    assert.equal(msgs.some((m) => m.senderKind === 'system' && m.content.includes('removed')), true);

    // Restart Node A to prove tombstone persists on disk.
    await nodeA.stop();
    nodeA = createA();
    await nodeA.start();
    assert.equal(nodeA.getState().tombstones.some((t) => t.peerId === nodeB.peerId), true);

    // Node B attempts Tailnet match again -> MUST NOT auto-match because tombstone exists!
    const blocked = await nodeB.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` });
    assert.equal(blocked.status, 'pending_approval');
    assert.equal(blocked.tombstoned, true);
    assert.equal(nodeA.listMatchedPeers().length, 0);

    // Fresh explicit LAN 6-digit pairing code clears tombstone and re-establishes trust.
    const freshCode = nodeA.createPairingCode();
    const rematched = await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: freshCode.code });
    assert.equal(rematched.peerId, nodeA.peerId);
    assert.equal(nodeA.getState().tombstones.some((t) => t.peerId === nodeB.peerId), false);
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
