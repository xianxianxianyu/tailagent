import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  buildTailscaleExecEnv,
  deriveHumanAccountKey,
  isBenchmarkOrFakeProxyIp,
  isTaggedTailscaleLogin,
  listLocalLanIpv4s,
  loadOrCreateIdentity,
  parseTailscaleStatusJson,
  parseTailscaleWhoIsJson,
  SystemTailscaleClient,
  TailAgentNode,
} from '../../packages/core/lib/index.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeFakeTailscale(selfLogin, selfNodeId, whoIsByIpOrDefault) {
  return {
    async getStatus() {
      return {
        available: true,
        backendState: 'Running',
        self: {
          nodeId: selfNodeId,
          hostName: selfNodeId,
          dnsName: `${selfNodeId}.tail.ts.net`,
          userId: selfLogin === 'tagged-devices' ? 999 : 1001,
          userLogin: selfLogin,
          tailscaleIps: ['100.89.20.70'],
        },
        peers: [],
      };
    },
    async whoIs(remoteIp) {
      if (typeof whoIsByIpOrDefault === 'function') {
        return whoIsByIpOrDefault(remoteIp);
      }
      return whoIsByIpOrDefault;
    },
  };
}

test('Account key helpers handle Tailnet logins, ACL tags, and LAN peers', () => {
  assert.equal(
    deriveHumanAccountKey({ peerId: 'ta_1234567890abcdef1234', tailscaleLogin: '  DevilLin1916@Gmail.com ' }),
    'ts:devillin1916@gmail.com',
  );
  assert.equal(
    deriveHumanAccountKey({ peerId: 'ta_1234567890abcdef1234', tailscaleLogin: 'tagged-devices' }),
    null,
  );
  assert.equal(
    deriveHumanAccountKey({ peerId: 'ta_1234567890abcdef1234', tailscaleLogin: 'tag:ci-runner' }),
    null,
  );
  assert.equal(
    deriveHumanAccountKey({ peerId: 'ta_1234567890abcdef1234', tailscaleLogin: null }),
    'peer:ta_1234567890abcdef1234',
  );
  assert.equal(isTaggedTailscaleLogin('tagged-devices@github'), true);
  assert.equal(isTaggedTailscaleLogin('alice@example.com'), false);

  const parsedStatus = parseTailscaleStatusJson({
    BackendState: 'Running',
    Self: { ID: 'nSelf', HostName: 'mac-mini', DNSName: 'mac-mini.ts.net.', UserID: 1001, TailscaleIPs: ['100.89.20.70'] },
    User: { '1001': { ID: 1001, LoginName: 'owner@example.com' } },
    Peer: {
      tagged: { ID: 'nTag', HostName: 'ci-bot', DNSName: 'ci.ts.net.', OS: 'linux', UserID: 1001, Tags: ['tag:ci'], TailscaleIPs: ['100.89.20.90'], Online: true },
    },
  });
  assert.equal(parsedStatus.peers.length, 1);
  assert.equal(parsedStatus.peers[0].sameAccount, false);
  assert.equal(parsedStatus.peers[0].sharedPeer, true);

  const parsedWhoIs = parseTailscaleWhoIsJson(
    {
      Node: { StableID: 'nTag', Name: 'ci.ts.net.', User: 1001, Tags: ['tag:ci'], Addresses: ['100.89.20.90/32'], Hostinfo: { Hostname: 'ci-bot' } },
      UserProfile: { ID: 1001, LoginName: '' },
    },
    1001,
  );
  assert.ok(parsedWhoIs);
  assert.equal(parsedWhoIs.userLogin, 'tagged-devices');
  assert.equal(parsedWhoIs.sameAccount, false);
  assert.equal(parsedWhoIs.sharedPeer, true);
});

test('Same-account 2/3-device dedup, different-account/LAN humans, tagged-devices agent-only, cross-device human send, and partial dismatch', async () => {
  const dirs = {
    a: tempDir('ta-dedup-a-'),
    b: tempDir('ta-dedup-b-'),
    c: tempDir('ta-dedup-c-'),
    friend: tempDir('ta-dedup-friend-'),
    friend2: tempDir('ta-dedup-friend2-'),
    lan: tempDir('ta-dedup-lan-'),
    tag: tempDir('ta-dedup-tag-'),
  };

  const makeWhoIs = (nodeId, userId, userLogin, sameAccount, sharedPeer) => ({
    nodeId,
    dnsName: `${nodeId}.tail.ts.net`,
    hostName: nodeId,
    userId,
    userLogin,
    addresses: ['100.89.20.71'],
    sameAccount,
    sharedPeer,
  });

  // Dynamic WhoIs map on nodeA keyed by initiator nodeId via custom tailscale client wrapper isn't passed on wire;
  // instead each remote peer connects with a distinct nodeA role or we match via separate ports/explicit intent.
  // Use a sequential fake whoIs queue on nodeA so each inbound tailnet match gets its verified identity.
  let nextWhoIsOnA = null;
  const nodeA = new TailAgentNode({
    dataDir: dirs.a,
    displayName: 'MacBook Pro',
    agentHandle: 'macbook',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('owner@example.com', 'nA', () => nextWhoIsOnA),
  });
  const nodeB = new TailAgentNode({
    dataDir: dirs.b,
    displayName: 'mac-mini',
    agentHandle: 'mac-mini',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('owner@example.com', 'nB', makeWhoIs('nA', 1001, 'owner@example.com', true, false)),
  });
  const nodeC = new TailAgentNode({
    dataDir: dirs.c,
    displayName: 'Linux Box',
    agentHandle: 'linux-box',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('owner@example.com', 'nC', makeWhoIs('nA', 1001, 'owner@example.com', true, false)),
  });
  const friend1 = new TailAgentNode({
    dataDir: dirs.friend,
    displayName: 'Alice Laptop',
    agentHandle: 'alice-laptop',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('alice@example.com', 'nF1', makeWhoIs('nA', 1001, 'owner@example.com', false, true)),
  });
  const friend2 = new TailAgentNode({
    dataDir: dirs.friend2,
    displayName: 'Alice Desktop',
    agentHandle: 'alice-desktop',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('alice@example.com', 'nF2', makeWhoIs('nA', 1001, 'owner@example.com', false, true)),
  });
  const lanNode = new TailAgentNode({
    dataDir: dirs.lan,
    displayName: 'LAN Mate',
    agentHandle: 'lan-mate',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const tagNode = new TailAgentNode({
    dataDir: dirs.tag,
    displayName: 'CI Runner',
    agentHandle: 'ci-runner',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('tagged-devices', 'nTag', makeWhoIs('nA', 1001, 'owner@example.com', false, true)),
  });

  const tagWakes = [];
  tagNode.setAgentWakeHandler(async (req) => {
    tagWakes.push(req);
    await tagNode.postAgentReply({
      roomId: req.room.roomId,
      content: 'CI build green.',
      chainId: req.chainId,
      hop: req.hop + 1,
    });
  });

  const allNodes = [nodeA, nodeB, nodeC, friend1, friend2, lanNode, tagNode];

  try {
    await Promise.all(allNodes.map((n) => n.start()));

    // Match same-account B & C -> auto-match.
    nextWhoIsOnA = makeWhoIs('nB', 1001, 'owner@example.com', true, false);
    assert.equal((await nodeB.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` })).status, 'matched');
    nextWhoIsOnA = makeWhoIs('nC', 1001, 'owner@example.com', true, false);
    assert.equal((await nodeC.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` })).status, 'matched');

    // Match shared peers (friend1, friend2, tagNode) via explicit approval.
    nextWhoIsOnA = makeWhoIs('nF1', 2002, 'alice@example.com', false, true);
    assert.equal((await friend1.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` })).status, 'pending_approval');
    await nodeA.approvePendingMatch(friend1.peerId);

    nextWhoIsOnA = makeWhoIs('nF2', 2002, 'alice@example.com', false, true);
    assert.equal((await friend2.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` })).status, 'pending_approval');
    await nodeA.approvePendingMatch(friend2.peerId);

    nextWhoIsOnA = makeWhoIs('nTag', 3003, 'tagged-devices', false, true);
    assert.equal((await tagNode.matchTailnet({ endpoint: `127.0.0.1:${nodeA.peerPort}` })).status, 'pending_approval');
    await nodeA.approvePendingMatch(tagNode.peerId);

    // Pair LAN peer via 6-digit code.
    const lanCode = nodeA.createPairingCode();
    await lanNode.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: lanCode.code });

    await waitFor(() =>
      nodeA.listMatchedPeers().filter((p) => p.connected).length === 6 &&
      allNodes.slice(1).every((n) => n.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected)),
    );

    // 1. Create room with 2 same-account devices (A + B) -> EXACTLY 1 Human + 2 Agents.
    const room = nodeA.createRoom({ name: 'Multi Device', peerIds: [nodeB.peerId] });
    const humansAfter2 = room.members.filter((m) => m.kind === 'human');
    const agentsAfter2 = room.members.filter((m) => m.kind === 'agent');
    assert.equal(humansAfter2.length, 1);
    assert.equal(agentsAfter2.length, 2);
    assert.equal(humansAfter2[0].accountKey, 'ts:owner@example.com');
    assert.equal(humansAfter2[0].handle, 'owner');
    assert.equal(humansAfter2[0].displayName, 'owner');
    assert.deepEqual([...humansAfter2[0].devicePeerIds].sort(), [nodeA.peerId, nodeB.peerId].sort());
    const ownerHumanMemberId = humansAfter2[0].memberId;

    // 2. Invite 3rd same-account device (C) -> STILL 1 Human + 3 Agents.
    const afterC = nodeA.invitePeersToRoom(room.roomId, [nodeC.peerId]);
    assert.equal(afterC.members.filter((m) => m.kind === 'human').length, 1);
    assert.equal(afterC.members.filter((m) => m.kind === 'agent').length, 3);
    assert.equal(afterC.members.find((m) => m.kind === 'human').devicePeerIds.length, 3);

    // 3. Invite different-account Alice (2 devices) + LAN mate -> 3 Humans + 6 Agents.
    const afterOthers = nodeA.invitePeersToRoom(room.roomId, [friend1.peerId, friend2.peerId, lanNode.peerId]);
    assert.equal(afterOthers.members.filter((m) => m.kind === 'human').length, 3);
    assert.equal(afterOthers.members.filter((m) => m.kind === 'agent').length, 6);
    const aliceHuman = afterOthers.members.find((m) => m.kind === 'human' && m.accountKey === 'ts:alice@example.com');
    assert.ok(aliceHuman);
    assert.equal(aliceHuman.devicePeerIds.length, 2);
    const lanHuman = afterOthers.members.find((m) => m.kind === 'human' && m.accountKey === `peer:${lanNode.peerId}`);
    assert.ok(lanHuman);

    // 4. Invite tagged-devices peer -> 0 new Humans, +1 Agent.
    const afterTag = nodeA.invitePeersToRoom(room.roomId, [tagNode.peerId]);
    assert.equal(afterTag.members.filter((m) => m.kind === 'human').length, 3);
    assert.equal(afterTag.members.filter((m) => m.kind === 'agent').length, 7);

    await waitFor(() =>
      nodeB.listRooms().some((r) => r.roomId === room.roomId && r.members.length === 10) &&
      nodeC.listRooms().some((r) => r.roomId === room.roomId && r.members.length === 10) &&
      tagNode.listRooms().some((r) => r.roomId === room.roomId && r.members.length === 10),
    );

    // 5. Tagged device CANNOT send human message, but CAN be woken as agent and reply.
    await assert.rejects(
      () => tagNode.sendHumanMessage(room.roomId, 'impersonating human'),
      (err) => err.code === 'ROOM_SEND_REJECTED',
    );
    await nodeB.sendHumanMessage(room.roomId, '@ci-runner status check');
    await waitFor(() =>
      tagWakes.length === 1 &&
      nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'agent' && m.senderHandle === 'ci-runner' && m.content === 'CI build green.'),
    );

    // 6. Non-owner same-account device (nodeB) human message resolves to the SHARED Human member with senderDevice metadata.
    const msgFromB = nodeA.getRoomMessages(room.roomId).find((m) => m.content === '@ci-runner status check');
    assert.ok(msgFromB);
    assert.equal(msgFromB.senderMemberId, ownerHumanMemberId);
    assert.equal(msgFromB.senderDevicePeerId, nodeB.peerId);
    assert.equal(msgFromB.senderDeviceName, 'mac-mini');

    // 7. Dismatch 1 of 2 devices of Alice (primary device friend1) -> keeps Alice Human with friend2 promoted.
    nodeA.dismatchPeer(friend1.peerId, 'lost-laptop');
    const afterAlice1 = nodeA.listRooms().find((r) => r.roomId === room.roomId);
    const aliceAfter1 = afterAlice1.members.find((m) => m.kind === 'human' && m.accountKey === 'ts:alice@example.com');
    assert.ok(aliceAfter1, 'Alice Human must stay while friend2 remains');
    assert.equal(aliceAfter1.peerId, friend2.peerId);
    assert.deepEqual(aliceAfter1.devicePeerIds, [friend2.peerId]);
    assert.equal(afterAlice1.members.some((m) => m.kind === 'agent' && m.peerId === friend1.peerId), false);

    // 8. Dismatch 2nd device of Alice (friend2) -> removes Alice Human completely.
    nodeA.dismatchPeer(friend2.peerId, 'retired-desktop');
    const afterAlice2 = nodeA.listRooms().find((r) => r.roomId === room.roomId);
    assert.equal(afterAlice2.members.some((m) => m.kind === 'human' && m.accountKey === 'ts:alice@example.com'), false);
    assert.equal(afterAlice2.members.some((m) => m.kind === 'agent' && m.peerId === friend2.peerId), false);

    // 9. Dismatch 1 of 3 same-account owner devices (nodeC) -> keeps owner Human with [nodeA, nodeB].
    nodeA.dismatchPeer(nodeC.peerId, 'reimage');
    const afterCLeave = nodeA.listRooms().find((r) => r.roomId === room.roomId);
    const ownerAfterC = afterCLeave.members.find((m) => m.kind === 'human' && m.accountKey === 'ts:owner@example.com');
    assert.ok(ownerAfterC);
    assert.deepEqual([...ownerAfterC.devicePeerIds].sort(), [nodeA.peerId, nodeB.peerId].sort());
  } finally {
    await Promise.all(allNodes.map((n) => n.stop()));
    for (const dir of Object.values(dirs)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Legacy v0.2.1 room with duplicate same-account humans normalizes cleanly without losing messages', async () => {
  const dirSelf = tempDir('ta-leg-self-');
  const dirPeer = tempDir('ta-leg-peer-');

  const selfId = loadOrCreateIdentity({ dataDir: dirSelf, displayName: 'mac-mini', agentHandle: 'mac-mini' });
  const peerId = loadOrCreateIdentity({ dataDir: dirPeer, displayName: 'MacBook Pro', agentHandle: 'macbook' });

  // Seed a legacy v0.2.1 SQLite schema (without account_key, device_peer_ids_json, sender_device_*, local_profile).
  const dbPath = join(dirSelf, 'tailagent.sqlite');
  const db = new DatabaseSync(dbPath);
  const nowMs = Date.now();
  db.exec(`
    CREATE TABLE peers (
      peer_id TEXT PRIMARY KEY,
      public_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      agent_handle TEXT NOT NULL,
      trust_source TEXT NOT NULL,
      endpoints_json TEXT NOT NULL,
      tailscale_node_id TEXT,
      tailscale_login TEXT,
      same_account INTEGER NOT NULL DEFAULT 0,
      matched_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_peer_id TEXT NOT NULL,
      max_hops INTEGER NOT NULL,
      next_seq INTEGER NOT NULL DEFAULT 1,
      circuit_broken_chain_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE room_members (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      handle TEXT NOT NULL,
      display_name TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, member_id)
    );
    CREATE TABLE messages (
      room_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      sender_member_id TEXT NOT NULL,
      sender_peer_id TEXT NOT NULL,
      sender_kind TEXT NOT NULL,
      sender_handle TEXT NOT NULL,
      content TEXT NOT NULL,
      mentions_json TEXT NOT NULL,
      hop INTEGER NOT NULL,
      max_hops INTEGER NOT NULL,
      chain_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, seq)
    );
  `);
  db.prepare(`
    INSERT INTO peers VALUES (?, ?, ?, ?, 'tailnet-same-account', '["127.0.0.1:7420"]', 'nMacBook', 'devillin1916@gmail.com', 1, ?, ?)
  `).run(peerId.peerId, peerId.publicKey, 'MacBook Pro', 'macbook', nowMs, nowMs);
  db.prepare(`
    INSERT INTO rooms VALUES ('rm_legacyRoom01', 'room', ?, 6, 3, NULL, ?, ?)
  `).run(peerId.peerId, nowMs, nowMs);
  db.prepare(`
    INSERT INTO room_members VALUES
      ('rm_legacyRoom01', ?, ?, 'agent', 'macbook', 'MacBook Pro (Agent)', ?),
      ('rm_legacyRoom01', ?, ?, 'human', 'macbook-hu', 'MacBook Pro (Human)', ?),
      ('rm_legacyRoom01', ?, ?, 'agent', 'mac-mini', 'mac-mini (Agent)', ?),
      ('rm_legacyRoom01', ?, ?, 'human', 'mac-mini-human', 'mac-mini (Human)', ?)
  `).run(
    `mb_${peerId.peerId}:agent`, peerId.peerId, nowMs,
    `mb_${peerId.peerId}:human`, peerId.peerId, nowMs,
    `mb_${selfId.peerId}:agent`, selfId.peerId, nowMs + 1000,
    `mb_${selfId.peerId}:human`, selfId.peerId, nowMs + 1000,
  );
  db.prepare(`
    INSERT INTO messages VALUES
      ('rm_legacyRoom01', 1, 'msg_legacy_00001', ?, ?, 'human', 'macbook-hu', 'hello from laptop', '[]', 0, 6, 'ch_legacy01', ?),
      ('rm_legacyRoom01', 2, 'msg_legacy_00002', ?, ?, 'human', 'mac-mini-human', 'hello from mini', '[]', 0, 6, 'ch_legacy02', ?)
  `).run(
    `mb_${peerId.peerId}:human`, peerId.peerId, nowMs,
    `mb_${selfId.peerId}:human`, selfId.peerId, nowMs + 1000,
  );
  db.close();

  const node = new TailAgentNode({
    dataDir: dirSelf,
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale('devillin1916@gmail.com', 'nMini', null),
  });

  try {
    await node.start();
    const rooms = node.listRooms();
    assert.equal(rooms.length, 1);
    const room = rooms[0];
    const humans = room.members.filter((m) => m.kind === 'human');
    const agents = room.members.filter((m) => m.kind === 'agent');
    assert.equal(humans.length, 1);
    assert.equal(agents.length, 2);
    assert.equal(humans[0].accountKey, 'ts:devillin1916@gmail.com');
    assert.equal(humans[0].handle, 'devillin1916');
    assert.equal(humans[0].displayName, 'devillin1916');
    assert.deepEqual(humans[0].devicePeerIds, [peerId.peerId, selfId.peerId]);

    // Historical messages remain completely intact.
    const msgs = node.getRoomMessages(room.roomId);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].content, 'hello from laptop');
    assert.equal(msgs[1].content, 'hello from mini');
  } finally {
    await node.stop();
    rmSync(dirSelf, { recursive: true, force: true });
    rmSync(dirPeer, { recursive: true, force: true });
  }
});

test('198.18.0.0/15 proxy TUN IPs are excluded from local LAN endpoints', () => {
  assert.equal(isBenchmarkOrFakeProxyIp('198.18.0.1'), true);
  assert.equal(isBenchmarkOrFakeProxyIp('198.19.255.254'), true);
  assert.equal(isBenchmarkOrFakeProxyIp('198.17.0.1'), false);
  assert.equal(isBenchmarkOrFakeProxyIp('198.20.0.1'), false);
  assert.equal(isBenchmarkOrFakeProxyIp('192.168.1.103'), false);

  const filtered = listLocalLanIpv4s({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    utunFake1: [{ address: '198.18.0.1', netmask: '255.254.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.18.0.1/15' }],
    utunFake2: [{ address: '198.19.12.34', netmask: '255.254.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.19.12.34/15' }],
    utunTs: [{ address: '100.89.20.70', netmask: '255.255.255.255', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.89.20.70/32' }],
    linkLocal: [{ address: '169.254.1.2', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '169.254.1.2/16' }],
    en0: [{ address: '192.168.1.103', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.103/24' }],
  });
  assert.deepEqual(filtered, ['192.168.1.103']);
});

test('buildTailscaleExecEnv and SystemTailscaleClient always inject TERM when missing', async () => {
  assert.equal(buildTailscaleExecEnv({ PATH: '/usr/bin' }).TERM, 'xterm-256color');
  assert.equal(buildTailscaleExecEnv({ PATH: '/usr/bin', TERM: '   ' }).TERM, 'xterm-256color');
  assert.equal(buildTailscaleExecEnv({ PATH: '/usr/bin', TERM: 'screen-256color' }).TERM, 'screen-256color');

  const dir = tempDir('ta-ts-env-');
  const scriptPath = join(dir, 'fake-tailscale.sh');
  writeFileSync(
    scriptPath,
    [
      '#!/bin/sh',
      'if [ "$TERM" = "xterm-256color" ]; then',
      '  echo \'{"BackendState":"Running","Self":{"ID":"n1","HostName":"ok","DNSName":"ok.ts.net.","UserID":1,"TailscaleIPs":["100.89.20.70"]},"User":{"1":{"ID":1,"LoginName":"owner@example.com"}},"Peer":{}}\'',
      '  exit 0',
      'fi',
      'echo "missing TERM: $TERM" >&2',
      'exit 3',
      '',
    ].join('\n'),
  );
  chmodSync(scriptPath, 0o755);

  const savedTerm = process.env.TERM;
  delete process.env.TERM;
  try {
    const client = new SystemTailscaleClient(scriptPath);
    const status = await client.getStatus();
    assert.equal(status.available, true);
    assert.equal(status.self?.userLogin, 'owner@example.com');
  } finally {
    if (savedTerm === undefined) {
      delete process.env.TERM;
    } else {
      process.env.TERM = savedTerm;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Self profile rename persists across restarts over env/config defaults and exposes hello diagnostics', async () => {
  const dir = tempDir('ta-profile-');
  const makeNode = () =>
    new TailAgentNode({
      dataDir: dir,
      displayName: 'Env Default Name',
      agentHandle: 'env-default',
      pluginVersion: '0.3.0',
      peerHost: '127.0.0.1',
      peerPort: 0,
      advertisedHosts: ['127.0.0.1'],
      enableMdns: false,
      enableTailnet: false,
    });

  let node = makeNode();
  const events = [];
  node.subscribe((e) => events.push(e));

  try {
    await node.start();
    const room = node.createRoom({ name: 'Rename Room', peerIds: [] });
    assert.equal(room.members.find((m) => m.kind === 'agent').handle, 'env-default');

    // Invalid handle rejected.
    assert.throws(
      () => node.updateSelfProfile({ displayName: 'Bad', agentHandle: 'INVALID HANDLE!' }),
      (err) => err.code === 'INVALID_AGENT_HANDLE',
    );

    const updated = node.updateSelfProfile({ displayName: 'Studio Mini', agentHandle: 'studio-mini' });
    assert.equal(updated.displayName, 'Studio Mini');
    assert.equal(updated.agentHandle, 'studio-mini');
    assert.equal(updated.pluginVersion, '0.3.0');
    assert.equal(updated.autoMatchSameAccount, true);
    assert.ok(events.some((e) => e.type === 'self.updated' && e.self.agentHandle === 'studio-mini'));

    const helloRes = await fetch(`http://127.0.0.1:${node.peerPort}/tailagent-peer/hello`);
    const helloText = await helloRes.text();
    const hello = JSON.parse(helloText);
    // Non-Tailnet LAN /hello MUST stay stealth and never leak displayName/agentHandle/email/tailscale/endpoints.
    assert.equal(hello.protocolVersion, 1);
    assert.equal(hello.pluginVersion, '0.3.0');
    assert.equal(hello.lanInviteOpen, false);
    assert.equal(hello.displayName, undefined);
    assert.equal(hello.agentHandle, undefined);
    assert.equal(hello.endpoints, undefined);
    assert.equal(hello.tailscale, undefined);
    assert.equal(helloText.includes('@'), false);

    // Self info exposed locally to owner UI retains updated profile.
    const selfInfo = node.getSelfInfo();
    assert.equal(selfInfo.displayName, 'Studio Mini');
    assert.equal(selfInfo.agentHandle, 'studio-mini');
    assert.equal(selfInfo.pluginVersion, '0.3.0');
    assert.equal(selfInfo.autoMatchSameAccount, true);

    // Hosted room agent handle updates immediately.
    const updatedRoom = node.listRooms()[0];
    assert.equal(updatedRoom.members.find((m) => m.kind === 'agent').handle, 'studio-mini');
    assert.equal(updatedRoom.members.find((m) => m.kind === 'agent').displayName, 'Studio Mini');

    // Restart with env/config defaults still set -> saved SQLite override wins.
    await node.stop();
    node = makeNode();
    await node.start();
    const reloadedSelf = node.getSelfInfo();
    assert.equal(reloadedSelf.displayName, 'Studio Mini');
    assert.equal(reloadedSelf.agentHandle, 'studio-mini');
    assert.equal(reloadedSelf.pluginVersion, '0.3.0');
    const reloadedHello = await (await fetch(`http://127.0.0.1:${node.peerPort}/tailagent-peer/hello`)).json();
    assert.equal(reloadedHello.pluginVersion, '0.3.0');
    assert.equal(reloadedHello.lanInviteOpen, false);
    assert.equal(reloadedHello.displayName, undefined);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
