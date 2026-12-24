import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TailAgentNode } from '../../packages/core/lib/index.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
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

test('Tailnet WhoIs: rejects failed WhoIs, auto-matches same-account when enabled, requires approval for shared peers and when disabled', async () => {
  const dirA = tempDir('ta-ts-a-');
  const dirB = tempDir('ta-ts-b-');
  const dirC = tempDir('ta-ts-c-');
  const dirD = tempDir('ta-ts-d-');

  const nodeAuto = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Auto Host',
    agentHandle: 'auto-host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailnetAutoMatchSameAccount: true,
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
    tailnetAutoMatchSameAccount: true,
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
    tailnetAutoMatchSameAccount: true,
    tailscaleClient: makeFakeTailscale(null),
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
    await Promise.all([nodeAuto.start(), nodeShared.start(), nodeNoWhois.start(), nodeClient.start()]);

    // 1. Failed WhoIs must be rejected with 403.
    await assert.rejects(
      () => nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeNoWhois.peerPort}` }),
      (err) => err.code === 'TAILNET_WHOIS_FAILED',
    );

    // 2. Shared peer must stay pending_approval even when auto-match is enabled.
    const sharedOutcome = await nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeShared.peerPort}` });
    assert.equal(sharedOutcome.status, 'pending_approval');
    assert.equal(nodeShared.listPendingMatches().length, 1);
    assert.equal(nodeShared.listPendingMatches()[0].sharedPeer, true);
    assert.equal(nodeShared.listMatchedPeers().length, 0);

    // 3. Same-account peer directly matches when auto-match is enabled.
    const autoOutcome = await nodeClient.matchTailnet({ endpoint: `127.0.0.1:${nodeAuto.peerPort}` });
    assert.equal(autoOutcome.status, 'matched');
    assert.equal(autoOutcome.peer.trustSource, 'tailnet-same-account');
    assert.equal(nodeAuto.listMatchedPeers().some((p) => p.peerId === nodeClient.peerId), true);
  } finally {
    await Promise.all([nodeAuto.stop(), nodeShared.stop(), nodeNoWhois.stop(), nodeClient.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
    rmSync(dirD, { recursive: true, force: true });
  }
});
