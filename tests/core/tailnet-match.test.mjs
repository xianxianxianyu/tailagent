import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildTailnetMatchPayload,
  loadOrCreateIdentity,
  PairingManager,
  resolveTailscaleCandidateBins,
  selectPreferredTailnetEndpoints,
  TailAgentNode,
  TailAgentStorage,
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

function makeFakeTailscale(whoIsResult) {
  return {
    async getStatus() {
      return {
        available: true,
        backendState: 'Running',
        self: {
          nodeId: 'nSelf',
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
      return whoIsResult;
    },
  };
}

test('Tailnet WhoIs: defaults auto-match to true for same-account, rejects failed WhoIs, requires approval for shared peers and when disabled', async () => {
  const dirA = tempDir('ta-ts-a-');
  const dirB = tempDir('ta-ts-b-');
  const dirC = tempDir('ta-ts-c-');
  const dirD = tempDir('ta-ts-d-');
  const dirE = tempDir('ta-ts-e-');

  const nodeAuto = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Auto Host',
    agentHandle: 'auto-host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale({
      nodeId: 'nSameAccount',
      dnsName: 'moyu.tail.ts.net',
      hostName: 'moyu',
      userId: 1001,
      userLogin: 'owner@example.com',
      addresses: ['100.89.20.71'],
      sameAccount: true,
      sharedPeer: false,
    }),
  });

  const nodeShared = new TailAgentNode({
    dataDir: dirB,
    displayName: 'Shared Host',
    agentHandle: 'shared-host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale({
      nodeId: 'nSharedPeer',
      dnsName: 'friend.tail.ts.net',
      hostName: 'friend',
      userId: 2002,
      userLogin: 'friend@example.com',
      addresses: ['100.89.20.99'],
      sameAccount: false,
      sharedPeer: true,
    }),
  });

  const nodeNoWhois = new TailAgentNode({
    dataDir: dirC,
    displayName: 'NoWhois Host',
    agentHandle: 'nowhois',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale(null),
  });

  const nodeDisabled = new TailAgentNode({
    dataDir: dirE,
    displayName: 'Manual Host',
    agentHandle: 'manual-host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailnetAutoMatchSameAccount: false,
    tailscaleClient: makeFakeTailscale({
      nodeId: 'nSameAccountManual',
      dnsName: 'moyu.tail.ts.net',
      hostName: 'moyu',
      userId: 1001,
      userLogin: 'owner@example.com',
      addresses: ['100.89.20.71'],
      sameAccount: true,
      sharedPeer: false,
    }),
  });

  const nodeClient = new TailAgentNode({
    dataDir: dirD,
    displayName: 'Moyu Client',
    agentHandle: 'moyu',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });

  try {
    await Promise.all([
      nodeAuto.start(),
      nodeShared.start(),
      nodeNoWhois.start(),
      nodeDisabled.start(),
      nodeClient.start(),
    ]);

    assert.equal(nodeAuto.getState().tailnet.autoMatchSameAccount, true);
    assert.equal(nodeShared.getState().tailnet.autoMatchSameAccount, true);
    assert.equal(nodeDisabled.getState().tailnet.autoMatchSameAccount, false);

    // 1. Failed WhoIs must be rejected with 403.
    await assert.rejects(
      () => nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeNoWhois.peerPort}` }),
      (err) => err.code === 'TAILNET_WHOIS_FAILED',
    );

    // 2. Shared peer must stay pending_approval even with default auto-match=true.
    const sharedOutcome = await nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeShared.peerPort}` });
    assert.equal(sharedOutcome.status, 'pending_approval');
    assert.equal(nodeShared.listPendingMatches().length, 1);
    assert.equal(nodeShared.listPendingMatches()[0].sharedPeer, true);
    assert.equal(nodeShared.listMatchedPeers().length, 0);

    // 3. Explicit auto-match=false still requires manual approval for same-account peers.
    const manualOutcome = await nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeDisabled.peerPort}` });
    assert.equal(manualOutcome.status, 'pending_approval');
    assert.equal(nodeDisabled.listPendingMatches().length, 1);
    assert.equal(nodeDisabled.listMatchedPeers().length, 0);

    // 4. Same-account peer directly matches in 1 step with default auto-match=true.
    const autoOutcome = await nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeAuto.peerPort}` });
    assert.equal(autoOutcome.status, 'matched');
    assert.equal(autoOutcome.peer.trustSource, 'tailnet-same-account');
    assert.equal(nodeAuto.listMatchedPeers().some((p) => p.peerId === nodeClient.peerId), true);
  } finally {
    await Promise.all([
      nodeAuto.stop(),
      nodeShared.stop(),
      nodeNoWhois.stop(),
      nodeDisabled.stop(),
      nodeClient.stop(),
    ]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
    rmSync(dirD, { recursive: true, force: true });
    rmSync(dirE, { recursive: true, force: true });
  }
});

test('Pending approval persists outbound Tailnet intent across restart and targets verified remoteIp + remote peerPort', async () => {
  const dirA = tempDir('ta-ts-persist-a-');
  const dirB = tempDir('ta-ts-persist-b-');

  const createA = (port) =>
    new TailAgentNode({
      dataDir: dirA,
      displayName: 'Initiator A',
      agentHandle: 'init-a',
      peerHost: '127.0.0.1',
      peerPort: port,
      advertisedHosts: ['192.0.2.10', '127.0.0.1'],
      enableMdns: false,
      enableTailnet: true,
      tailscaleClient: makeFakeTailscale({
        nodeId: 'nPeerB',
        dnsName: 'peer-b.tail.ts.net',
        hostName: 'peer-b',
        userId: 2002,
        userLogin: 'b@example.com',
        addresses: ['100.89.20.88'],
        sameAccount: false,
        sharedPeer: true,
      }),
    });

  const nodeB = new TailAgentNode({
    dataDir: dirB,
    displayName: 'Shared B',
    agentHandle: 'shared-b',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale({
      nodeId: 'nPeerA',
      dnsName: 'peer-a.tail.ts.net',
      hostName: 'peer-a',
      userId: 1001,
      userLogin: 'a@example.com',
      addresses: ['100.89.20.70'],
      sameAccount: false,
      sharedPeer: true,
    }),
  });

  let nodeA = createA(0);
  try {
    await Promise.all([nodeA.start(), nodeB.start()]);
    const portA = nodeA.peerPort;
    assert.notEqual(portA, nodeB.peerPort);

    // Node A initiates match to shared Node B -> pending_approval on B.
    const initial = await nodeA.matchTailnet({ endpoint: `127.0.0.1:${nodeB.peerPort}` });
    assert.equal(initial.status, 'pending_approval');

    // Pending endpoint MUST prefer verified remoteIp (127.0.0.1) + remote peerPort (portA),
    // NOT advertisedHosts[0] (192.0.2.10) and NOT nodeB's local port.
    const pending = nodeB.listPendingMatches();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].endpoint, `127.0.0.1:${portA}`);

    // Restart Node A on the same dataDir & port before Node B approves.
    await nodeA.stop();
    nodeA = createA(portA);
    await nodeA.start();

    // Node B clicks Approve -> must succeed cleanly using persisted intent on A (no HTTP 202 ping-pong).
    const approved = await nodeB.approvePendingMatch(nodeA.peerId);
    assert.equal(approved.peerId, nodeA.peerId);
    assert.equal(approved.trustSource, 'tailnet-explicit');

    await waitFor(() =>
      nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected) &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );
    assert.equal(nodeB.listPendingMatches().length, 0);
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('selectPreferredTailnetEndpoints and PairingManager prefer verified Tailscale remoteIp + remote peerPort (including v0.2.0 fallback)', () => {
  const dirHost = tempDir('ta-ts-ep-host-');
  const dirPeer = tempDir('ta-ts-ep-peer-');
  const storage = new TailAgentStorage(':memory:');
  const nowMs = 1_700_000_000_000;

  try {
    const hostId = loadOrCreateIdentity({ dataDir: dirHost, displayName: 'Host', agentHandle: 'host', now: () => nowMs });
    const peerId = loadOrCreateIdentity({ dataDir: dirPeer, displayName: 'Peer', agentHandle: 'peer', now: () => nowMs });
    const whoIs = {
      nodeId: 'nRemote',
      dnsName: 'remote.tail.ts.net',
      hostName: 'remote',
      userId: 2002,
      userLogin: 'shared@example.com',
      addresses: ['100.89.20.70'],
      sameAccount: false,
      sharedPeer: true,
    };

    const preferredWithPort = selectPreferredTailnetEndpoints({
      remoteIp: '::ffff:100.89.20.70',
      peerPort: 9420,
      endpoints: ['192.168.1.50:9420', '100.89.20.70:9420'],
      whoIs,
    });
    assert.equal(preferredWithPort.preferredEndpoint, '100.89.20.70:9420');

    const preferredLegacy = selectPreferredTailnetEndpoints({
      remoteIp: '::ffff:100.89.20.70',
      endpoints: ['192.168.1.50:9420'],
      whoIs,
    });
    assert.equal(preferredLegacy.preferredEndpoint, '100.89.20.70:9420');

    const pairing = new PairingManager({
      identity: hostId,
      storage,
      now: () => nowMs,
    });
    const nonce = 'nonce_remote_endpoint_test_1234';
    const payload = buildTailnetMatchPayload({
      peerId: peerId.peerId,
      publicKey: peerId.publicKey,
      timestamp: nowMs,
      nonce,
      explicitApproval: true,
    });
    const outcome = pairing.handleInboundTailnetMatch({
      peerId: peerId.peerId,
      publicKey: peerId.publicKey,
      displayName: peerId.displayName,
      agentHandle: peerId.agentHandle,
      peerPort: 8420,
      endpoints: ['192.168.1.50:8420'],
      remoteIp: '::ffff:100.89.20.70',
      timestamp: nowMs,
      nonce,
      explicitApproval: true,
      signature: peerId.sign(payload),
      whoIs,
    });
    assert.equal(outcome.status, 'pending_approval');
    assert.equal(outcome.request.endpoint, '100.89.20.70:8420');
  } finally {
    storage.close();
    rmSync(dirHost, { recursive: true, force: true });
    rmSync(dirPeer, { recursive: true, force: true });
  }
});

test('1-click same-account auto-match during Create Room and Invite syncs 3-node room', async () => {
  const dirA = tempDir('ta-ts-room-a-');
  const dirB = tempDir('ta-ts-room-b-');
  const dirC = tempDir('ta-ts-room-c-');

  const mk = (dataDir, displayName, agentHandle, whoIsNodeId) =>
    new TailAgentNode({
      dataDir,
      displayName,
      agentHandle,
      peerHost: '127.0.0.1',
      peerPort: 0,
      advertisedHosts: ['127.0.0.1'],
      enableMdns: false,
      enableTailnet: true,
      tailscaleClient: makeFakeTailscale({
        nodeId: whoIsNodeId,
        dnsName: `${agentHandle}.tail.ts.net`,
        hostName: agentHandle,
        userId: 1001,
        userLogin: 'owner@example.com',
        addresses: ['100.89.20.71'],
        sameAccount: true,
        sharedPeer: false,
      }),
    });

  const nodeA = mk(dirA, 'Mac Mini', 'mac-mini', 'nA');
  const nodeB = mk(dirB, 'MacBook', 'macbook', 'nB');
  const nodeC = mk(dirC, 'Moyu', 'moyu', 'nC');

  try {
    await Promise.all([nodeA.start(), nodeB.start(), nodeC.start()]);

    // Auto-match B then create room immediately (mirrors CreateRoomModal submit).
    const matchB = await nodeA.matchTailnet({ endpoint: `127.0.0.1:${nodeB.peerPort}`, explicitApproval: true });
    assert.equal(matchB.status, 'matched');
    const room = nodeA.createRoom({ name: 'Multi-Machine', peerIds: [matchB.peer.peerId] });

    // Auto-match C then invite immediately (mirrors InvitePeersModal submit).
    const matchC = await nodeA.matchTailnet({ endpoint: `127.0.0.1:${nodeC.peerPort}`, explicitApproval: true });
    assert.equal(matchC.status, 'matched');
    nodeA.invitePeersToRoom(room.roomId, [matchC.peer.peerId]);

    await waitFor(() =>
      nodeB.listRooms().some((r) => r.roomId === room.roomId) &&
      nodeC.listRooms().some((r) => r.roomId === room.roomId),
    );
    await nodeA.sendHumanMessage(room.roomId, 'hello both machines');
    await waitFor(() =>
      nodeB.getRoomMessages(room.roomId).some((m) => m.content === 'hello both machines') &&
      nodeC.getRoomMessages(room.roomId).some((m) => m.content === 'hello both machines'),
    );
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop(), nodeC.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
  }
});

test('resolveTailscaleCandidateBins includes macOS Homebrew, usr-local, and app bundle paths', () => {
  const darwinAll = resolveTailscaleCandidateBins({
    platform: 'darwin',
    pathExists: () => true,
  });
  assert.deepEqual(darwinAll, [
    'tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  ]);

  const darwinHomebrewOnly = resolveTailscaleCandidateBins({
    platform: 'darwin',
    pathExists: (p) => p === '/opt/homebrew/bin/tailscale',
  });
  assert.deepEqual(darwinHomebrewOnly, ['tailscale', '/opt/homebrew/bin/tailscale']);

  const linux = resolveTailscaleCandidateBins({
    platform: 'linux',
    pathExists: () => true,
  });
  assert.deepEqual(linux, ['tailscale']);

  const explicit = resolveTailscaleCandidateBins({
    explicitBin: '/custom/tailscale',
    platform: 'darwin',
    pathExists: () => true,
  });
  assert.deepEqual(explicit, ['/custom/tailscale']);
});
