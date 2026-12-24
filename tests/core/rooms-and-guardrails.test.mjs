import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractMentionHandles, TailAgentNode } from '../../packages/core/lib/index.js';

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

test('extractMentionHandles matches @handles and ignores emails', () => {
  assert.deepEqual(
    extractMentionHandles('hi @mac-mini and (@moyu), email test@example.com should be ignored, @mac-mini repeat'),
    ['mac-mini', 'moyu'],
  );
});

test('Room single-primary sync, H2H=0 wakeups, incremental delta wake, clean termination, max_hops circuit breaker, and human takeover', async () => {
  const dirA = tempDir('ta-room-a-');
  const dirB = tempDir('ta-room-b-');

  const nodeA = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Alpha',
    agentHandle: 'alpha',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    defaultMaxHops: 3,
  });
  const nodeB = new TailAgentNode({
    dataDir: dirB,
    displayName: 'Beta',
    agentHandle: 'beta',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    defaultMaxHops: 3,
  });

  const wakesA = [];
  const wakesB = [];
  let mode = 'delta-test';
  let slowWakeAborted = false;

  nodeA.setAgentWakeHandler(async (req) => {
    wakesA.push(req);
    if (mode === 'ping-pong') {
      await nodeA.postAgentReply({
        roomId: req.room.roomId,
        content: `@beta pong hop ${req.hop + 1}`,
        chainId: req.chainId,
        hop: req.hop + 1,
      });
    }
  });

  nodeB.setAgentWakeHandler(async (req) => {
    wakesB.push(req);
    if (mode === 'delta-test') {
      // Reply WITHOUT any @mention -> clean termination!
      await nodeB.postAgentReply({
        roomId: req.room.roomId,
        content: 'Received delta cleanly, done.',
        chainId: req.chainId,
        hop: req.hop + 1,
      });
    } else if (mode === 'ping-pong') {
      await nodeB.postAgentReply({
        roomId: req.room.roomId,
        content: `@alpha ping hop ${req.hop + 1}`,
        chainId: req.chainId,
        hop: req.hop + 1,
      });
    } else if (mode === 'human-interrupt') {
      await new Promise((resolve) => {
        req.signal.addEventListener('abort', () => {
          slowWakeAborted = true;
          resolve();
        }, { once: true });
        setTimeout(resolve, 5000).unref();
      });
    }
  });

  try {
    await Promise.all([nodeA.start(), nodeB.start()]);
    const code = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: code.code });
    await waitFor(() =>
      nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected) &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );

    const room = nodeA.createRoom({ name: 'Design', peerIds: [nodeB.peerId], maxHops: 3 });
    await waitFor(() => nodeB.listRooms().some((r) => r.roomId === room.roomId));

    // 1. H2H = 0 agent wakeups across both nodes.
    await nodeA.sendHumanMessage(room.roomId, 'Hey human, ready?');
    await nodeB.sendHumanMessage(room.roomId, 'Yes! Looking at logs.');
    await waitFor(() => nodeA.getRoomMessages(room.roomId).length === 2 && nodeB.getRoomMessages(room.roomId).length === 2);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wakesA.length, 0);
    assert.equal(wakesB.length, 0);

    // 2. First @beta mention delivers delta seq 1..3; reply without @mention terminates cleanly.
    await nodeA.sendHumanMessage(room.roomId, '@beta summarize what we discussed');
    await waitFor(() => nodeA.getRoomMessages(room.roomId).length === 4 && nodeB.getRoomMessages(room.roomId).length === 4);
    assert.equal(wakesA.length, 0);
    assert.equal(wakesB.length, 1);
    assert.deepEqual(wakesB[0].deltaMessages.map((m) => m.seq), [1, 2, 3]);

    // 3. Second @beta mention delivers ONLY incremental delta since last_read_seq (seq 4..6).
    await nodeB.sendHumanMessage(room.roomId, 'human side note');
    await nodeA.sendHumanMessage(room.roomId, '@beta check that note too');
    await waitFor(() => wakesB.length === 2 && nodeA.getRoomMessages(room.roomId).length === 7);
    assert.deepEqual(wakesB[1].deltaMessages.map((m) => m.seq), [4, 5, 6]);
    assert.equal(wakesA.length, 0);

    // 4. Circuit breaker halts A2A ping-pong at maxHops=3 and posts visible system notice.
    mode = 'ping-pong';
    await nodeA.sendHumanMessage(room.roomId, '@beta start ping pong');
    await waitFor(() => nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('Circuit breaker tripped')));
    const afterBreaker = nodeA.getRoomMessages(room.roomId);
    const breakerMsg = afterBreaker.find((m) => m.senderKind === 'system');
    assert.ok(breakerMsg);
    assert.equal(breakerMsg.hop, 3);
    assert.equal(nodeA.listRooms()[0].circuitBrokenChainId, breakerMsg.chainId);

    // 5. Human message aborts in-flight agent turn and resets circuit breaker state.
    mode = 'human-interrupt';
    await nodeA.sendHumanMessage(room.roomId, '@beta run slow task');
    await waitFor(() => wakesB.some((w) => w.triggerMessage.content.includes('slow task')));
    assert.equal(nodeA.listRooms()[0].circuitBrokenChainId, null);
    await nodeB.sendHumanMessage(room.roomId, 'human takeover stop');
    await waitFor(() => slowWakeAborted);
    assert.equal(slowWakeAborted, true);
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('invitePeersToRoom adds matched peer with join notice, syncs history, enforces owner and tombstone guards', async () => {
  const dirA = tempDir('ta-inv-a-');
  const dirB = tempDir('ta-inv-b-');
  const dirC = tempDir('ta-inv-c-');

  const mk = (dataDir, displayName, agentHandle) => new TailAgentNode({
    dataDir,
    displayName,
    agentHandle,
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });

  const nodeA = mk(dirA, 'Alpha', 'alpha');
  const nodeB = mk(dirB, 'Beta', 'beta');
  const nodeC = mk(dirC, 'Gamma', 'gamma');

  try {
    await Promise.all([nodeA.start(), nodeB.start(), nodeC.start()]);
    const codeAB = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: codeAB.code });
    const codeAC = nodeA.createPairingCode();
    await nodeC.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: codeAC.code });

    await waitFor(() =>
      nodeA.listMatchedPeers().filter((p) => p.connected).length === 2 &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected) &&
      nodeC.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );

    const room = nodeA.createRoom({ name: 'Invite Room', peerIds: [nodeB.peerId] });
    await nodeA.sendHumanMessage(room.roomId, 'earlier message');
    await waitFor(() =>
      nodeB.listRooms().some((r) => r.roomId === room.roomId) &&
      nodeB.getRoomMessages(room.roomId).length === 1,
    );

    // Non-owner cannot invite.
    assert.throws(
      () => nodeB.invitePeersToRoom(room.roomId, [nodeC.peerId]),
      (err) => err.code === 'NOT_ROOM_OWNER' && err.statusCode === 403,
    );

    // Unknown peer rejected.
    assert.throws(
      () => nodeA.invitePeersToRoom(room.roomId, ['ta_unknown_0000000000000000']),
      (err) => err.code === 'PEER_NOT_MATCHED' && err.statusCode === 404,
    );

    // Valid invite adds human+agent members, appends join notice, and replicates history to Gamma.
    const updated = nodeA.invitePeersToRoom(room.roomId, [nodeC.peerId]);
    assert.equal(updated.members.filter((m) => m.peerId === nodeC.peerId).length, 2);

    await waitFor(() =>
      nodeC.listRooms().some((r) => r.roomId === room.roomId) &&
      nodeC.getRoomMessages(room.roomId).length === 2 &&
      nodeB.getRoomMessages(room.roomId).length === 2,
    );

    const msgsC = nodeC.getRoomMessages(room.roomId);
    assert.equal(msgsC[0].content, 'earlier message');
    assert.equal(msgsC[1].senderKind, 'system');
    assert.match(msgsC[1].content, /@gamma/);

    // Re-inviting an existing member is a no-op returning the current room.
    const noopRoom = nodeA.invitePeersToRoom(room.roomId, [nodeC.peerId]);
    assert.equal(noopRoom.members.length, updated.members.length);
    assert.equal(nodeA.getRoomMessages(room.roomId).length, 2);

    // Dismatching Gamma prevents re-inviting until re-matched.
    nodeA.dismatchPeer(nodeC.peerId, 'test-block');
    assert.throws(
      () => nodeA.invitePeersToRoom(room.roomId, [nodeC.peerId]),
      (err) => err.code === 'PEER_NOT_MATCHED' || err.code === 'PEER_DISMATCHED',
    );
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop(), nodeC.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
  }
});
