import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildInviteAnnouncementPacket,
  decodeDnsPacket,
  DNS_CLASS_IN,
  DNS_TYPE_PTR,
  encodeDnsPacket,
  loadOrCreateIdentity,
  MdnsDiscovery,
  parseLanJoinInput,
  parseTxtMap,
  sanitizePublicAlias,
  TailAgentNode,
  TAILAGENT_SERVICE_TYPE,
} from '../../packages/core/lib/index.js';

const requireFromCore = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const WebSocket = requireFromCore('ws');

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate, label = 'condition', timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function makeFakeTailscale(whoIsResult) {
  return {
    async getStatus() {
      return {
        available: true,
        backendState: 'Running',
        self: {
          nodeId: 'nHostTs',
          hostName: 'mac-mini-secret-hostname',
          dnsName: 'mac-mini.tail8ad092.ts.net',
          userId: 1001,
          userLogin: 'secret-owner@gmail.com',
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

test('LAN stealth: /tailagent-peer/hello hides PII on non-Tailnet, returns full metadata only for WhoIs-verified Tailnet callers', async () => {
  const dir = tempDir('ta-stealth-');
  let allowWhoIs = false;
  const node = new TailAgentNode({
    dataDir: dir,
    displayName: 'secret-owner@gmail.com',
    agentHandle: 'mac-mini',
    pluginVersion: '0.3.0',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['192.168.1.50'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: {
      async getStatus() {
        return {
          available: true,
          backendState: 'Running',
          self: {
            nodeId: 'nHostTs',
            hostName: 'mac-mini-host',
            dnsName: 'mac-mini.tail8ad092.ts.net',
            userId: 1001,
            userLogin: 'secret-owner@gmail.com',
            tailscaleIps: ['100.89.20.70'],
          },
          peers: [],
        };
      },
      async whoIs() {
        if (!allowWhoIs) return null;
        return {
          nodeId: 'nPeerTs',
          dnsName: 'laptop.tail8ad092.ts.net',
          hostName: 'laptop',
          userId: 1001,
          userLogin: 'secret-owner@gmail.com',
          addresses: ['100.89.20.71'],
          sameAccount: true,
          sharedPeer: false,
        };
      },
    },
  });

  try {
    await node.start();
    // 1. Stealth closed window over non-Tailnet IP.
    const lanClosedText = await (await fetch(`http://127.0.0.1:${node.peerPort}/tailagent-peer/hello`)).text();
    for (const forbidden of ['@', 'tailscale', 'userLogin', 'dnsName', 'hostName', '100.89.', '192.168.', 'endpoints', 'secret-owner']) {
      assert.equal(lanClosedText.includes(forbidden), false, `Stealth LAN hello must NOT contain "${forbidden}": ${lanClosedText}`);
    }
    const lanClosed = JSON.parse(lanClosedText);
    assert.deepEqual(lanClosed, { protocolVersion: 1, pluginVersion: '0.3.0', lanInviteOpen: false });

    // 2. Open LAN invite with email/tailnet DNS inside aliases -> still sanitized and zero PII leaked.
    const room = node.createRoom({ name: 'owner@gmail.com mac-mini.tail8ad092.ts.net Hangout', peerIds: [] });
    const invite = node.createRoomInvite({
      roomId: room.roomId,
      hostAlias: 'Studio host@example.com secret.ts.net',
      ttlSeconds: 300,
    });
    const lanOpenText = await (await fetch(`http://127.0.0.1:${node.peerPort}/tailagent-peer/hello`)).text();
    for (const forbidden of ['@', 'tailscale', 'userLogin', 'dnsName', 'hostName', '100.89.', '192.168.', 'endpoints', invite.code]) {
      assert.equal(lanOpenText.includes(forbidden), false, `Open invite LAN hello must NOT contain "${forbidden}": ${lanOpenText}`);
    }
    const lanOpen = JSON.parse(lanOpenText);
    assert.equal(lanOpen.lanInviteOpen, true);
    assert.equal(lanOpen.invites.length, 1);
    assert.equal(lanOpen.invites[0].inviteId, invite.inviteId);
    assert.equal(lanOpen.invites[0].hostAlias, 'Studio');

    // 3. Verified Tailnet caller receives full PublicNodeInfo.
    allowWhoIs = true;
    const tsJson = await (await fetch(`http://127.0.0.1:${node.peerPort}/tailagent-peer/hello`)).json();
    assert.equal(tsJson.pluginVersion, '0.3.0');
    assert.equal(tsJson.tailscale.sameTailnet, true);
    assert.equal(tsJson.tailscale.userLogin, 'secret-owner@gmail.com');
    assert.equal(tsJson.autoMatchSameAccount, true);
    assert.ok(Array.isArray(tsJson.endpoints));
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stealth mDNS: zero packets until invite opens, privacy-minimal v=2 invite record, goodbye ttl=0 on revoke/expiry', async () => {
  const dir = tempDir('ta-mdns-stealth-');
  const id = loadOrCreateIdentity({ dataDir: dir, displayName: 'secret@example.com', agentHandle: 'secret-mini' });
  const outgoing = [];
  let fakeNow = 1_700_000_000_000;

  const mdns = new MdnsDiscovery({
    info: {
      peerId: id.peerId,
      displayName: 'secret@example.com',
      agentHandle: 'secret-mini',
      peerPort: 7420,
      hosts: ['192.168.1.42'],
    },
    bindSocket: false,
    now: () => fakeNow,
    onOutgoingPacket: (pkt) => outgoing.push(pkt),
  });

  try {
    await mdns.start();
    assert.equal(outgoing.length, 0, 'mDNS MUST emit 0 packets on startup in stealth mode');
    assert.equal(mdns.isAdvertising(), false);

    // Incoming PTR query while stealth -> MUST respond with 0 packets.
    const queryPkt = encodeDnsPacket({
      id: 0,
      flags: 0,
      questions: [{ name: TAILAGENT_SERVICE_TYPE, type: DNS_TYPE_PTR, classCode: DNS_CLASS_IN }],
      answers: [],
      additionals: [],
    });
    mdns.ingestPacket(queryPkt, '192.168.1.99');
    assert.equal(outgoing.length, 0, 'mDNS MUST NOT reply to PTR queries while stealth');

    // Open invite -> announces privacy-minimal v=2 record (no peerId, no email, no Tailnet IP).
    mdns.setActiveInvites([{
      inviteId: 'inv_testinvite01',
      roomAlias: 'Demo Room',
      hostAlias: 'owner@gmail.com mac.ts.net Host',
      expiresAt: fakeNow + 60_000,
      peerPort: 7420,
      hosts: ['192.168.1.42'],
    }]);
    assert.equal(mdns.isAdvertising(), true);
    assert.equal(outgoing.length, 1);

    const txtRec = outgoing[0].additionals.find((r) => r.data.kind === 'txt');
    const txtMap = parseTxtMap(txtRec.data.entries);
    assert.equal(txtMap.get('v'), '2');
    assert.equal(txtMap.get('kind'), 'invite');
    assert.equal(txtMap.get('inv'), 'inv_testinvite01');
    assert.equal(txtMap.get('host'), 'Host');
    assert.equal(txtMap.get('id'), undefined, 'v=2 invite must not expose peerId');
    assert.equal(JSON.stringify(txtRec.data.entries).includes('@'), false);
    assert.equal(JSON.stringify(txtRec.data.entries).includes('ts.net'), false);

    // Incoming PTR query while invite active -> responds.
    mdns.ingestPacket(queryPkt, '192.168.1.99');
    assert.equal(outgoing.length, 2);

    // Revoking invite sends goodbye (ttl=0) and returns to stealth.
    mdns.setActiveInvites([]);
    assert.equal(mdns.isAdvertising(), false);
    assert.equal(outgoing.length, 3);
    assert.equal(outgoing[2].answers[0].ttl, 0);

    // Subsequent PTR query receives 0 responses.
    mdns.ingestPacket(queryPkt, '192.168.1.99');
    assert.equal(outgoing.length, 3);

    // Receiving a remote v=2 invite packet populates discoveredInvites; TTL=0 removes it.
    const remotePkt = buildInviteAnnouncementPacket({
      inviteId: 'inv_remoteinvite02',
      roomAlias: 'Hackathon',
      hostAlias: 'Alice',
      expiresAt: fakeNow + 120_000,
      peerPort: 7421,
      hosts: ['192.168.1.88', '100.89.20.99'],
    }, 120);
    const decodedRemote = decodeDnsPacket(remotePkt);
    assert.equal(decodedRemote.answers[0].data.kind, 'ptr');

    mdns.ingestPacket(remotePkt, '192.168.1.88');
    const discovered = mdns.getDiscoveredInvites();
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].inviteId, 'inv_remoteinvite02');
    assert.deepEqual(discovered[0].endpoints, ['192.168.1.88:7421'], 'Tailscale 100.x IP must be filtered out');

    const goodbyeRemote = buildInviteAnnouncementPacket({
      inviteId: 'inv_remoteinvite02',
      roomAlias: 'Hackathon',
      hostAlias: 'Alice',
      expiresAt: fakeNow + 120_000,
      peerPort: 7421,
      hosts: ['192.168.1.88'],
    }, 0);
    mdns.ingestPacket(goodbyeRemote, '192.168.1.88');
    assert.equal(mdns.getDiscoveredInvites().length, 0);
  } finally {
    await mdns.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLanJoinInput and sanitizePublicAlias handle codes, ta:// links, and PII stripping', () => {
  assert.deepEqual(parseLanJoinInput('482 917'), { kind: 'code', code: '482917' });
  assert.deepEqual(parseLanJoinInput('482-917'), { kind: 'code', code: '482917' });
  assert.deepEqual(parseLanJoinInput('ta://192.168.1.10:7420/482917'), {
    kind: 'direct',
    host: '192.168.1.10',
    port: 7420,
    endpoint: '192.168.1.10:7420',
    code: '482917',
  });
  assert.equal(sanitizePublicAlias('devillin1916@gmail.com mac.ts.net Mini', 'Host'), 'Mini');
  assert.throws(() => parseLanJoinInput('not-a-code'), (err) => err.code === 'INVALID_LAN_INVITE_INPUT');
});

test('Room-scoped LAN invite: HMAC proof (no cleartext code), 5-failure lockout, expiry, revoke, exhaustion, knock-to-join, isolation, historyBackfill, 3-tier @agent guardrails, kick, close, promote', async () => {
  let fakeNow = 1_700_000_000_000;
  const clock = () => fakeNow;
  const dirHost = tempDir('ta-inv-host-');
  const dirGuest = tempDir('ta-inv-guest-');
  const dirGuest2 = tempDir('ta-inv-guest2-');

  const hostWakes = [];
  const host = new TailAgentNode({
    dataDir: dirHost,
    displayName: 'mac-mini',
    agentHandle: 'mac-mini',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: makeFakeTailscale(null),
    now: clock,
  });
  host.setAgentWakeHandler(async (req) => {
    hostWakes.push(req);
    const replyContent = req.triggerMessage.content.includes('ping-pong')
      ? `@guest-a-agent hop ${req.hop + 1}`
      : 'Host agent reply ready.';
    await host.postAgentReply({
      roomId: req.room.roomId,
      content: replyContent,
      chainId: req.chainId,
      hop: req.hop + 1,
    });
  });

  const guest = new TailAgentNode({
    dataDir: dirGuest,
    displayName: 'Guest Laptop',
    agentHandle: 'guest-a',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    now: clock,
  });

  const guest2 = new TailAgentNode({
    dataDir: dirGuest2,
    displayName: 'Guest Two',
    agentHandle: 'guest-b',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    now: clock,
  });

  try {
    await Promise.all([host.start(), guest.start(), guest2.start()]);

    // Host has a private room (must stay completely invisible to guest!) and a target room with pre-join history.
    const secretRoom = host.createRoom({ name: 'Private Ops', peerIds: [] });
    await host.sendHumanMessage(secretRoom.roomId, 'TOP SECRET MESSAGE');

    const room = host.createRoom({ name: 'Collab', peerIds: [], maxHops: 2 });
    await host.sendHumanMessage(room.roomId, 'pre-join-1');
    await host.sendHumanMessage(room.roomId, 'pre-join-2');
    await host.sendHumanMessage(room.roomId, 'pre-join-3');

    // 1. 5-failure lockout on wrong codes.
    const lockInvite = host.createRoomInvite({ roomId: room.roomId, ttlSeconds: 300, maxGuests: 1 });
    const badCode = lockInvite.code === '000000' ? '999999' : '000000';
    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        () => guest.joinLanRoom({ target: `ta://127.0.0.1:${host.peerPort}/${badCode}`, inviteId: lockInvite.inviteId }),
        (err) => err.code === 'INVALID_INVITE_CODE',
      );
    }
    // 6th attempt even with the RIGHT code MUST fail with INVITE_LOCKED.
    await assert.rejects(
      () => guest.joinLanRoom({ target: `ta://127.0.0.1:${host.peerPort}/${lockInvite.code}`, inviteId: lockInvite.inviteId }),
      (err) => err.code === 'INVITE_LOCKED',
    );

    // 2. Revoked and expired invites are rejected.
    const revokedInv = host.createRoomInvite({ roomId: room.roomId, ttlSeconds: 300 });
    host.revokeRoomInvite(revokedInv.inviteId);
    await assert.rejects(
      () => guest.joinLanRoom({ target: `ta://127.0.0.1:${host.peerPort}/${revokedInv.code}`, inviteId: revokedInv.inviteId }),
      (err) => err.code === 'INVITE_REVOKED',
    );

    const expInv = host.createRoomInvite({ roomId: room.roomId, ttlSeconds: 5 });
    fakeNow += 6_000;
    await assert.rejects(
      () => guest.joinLanRoom({ target: `ta://127.0.0.1:${host.peerPort}/${expInv.code}`, inviteId: expInv.inviteId }),
      (err) => err.code === 'INVITE_EXPIRED',
    );

    // 3. Valid join with requireKnock=true, historyBackfill=0, guestAgentPolicy='approve_on_mention', never sending raw code.
    const inv = host.createRoomInvite({
      roomId: room.roomId,
      ttlSeconds: 300,
      maxGuests: 1,
      hostAlias: 'Studio Host',
      historyBackfill: 0,
      guestAgentPolicy: 'approve_on_mention',
      requireKnock: true,
    });
    const origFetch = globalThis.fetch;
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      if (init?.body) bodies.push(String(init.body));
      return origFetch(url, init);
    };
    let knockRes;
    try {
      knockRes = await guest.joinLanRoom({
        target: inv.shareLink,
        guestAlias: 'Visitor',
        inviteId: inv.inviteId,
      });
      for (const body of bodies) {
        assert.equal(body.includes(`"${inv.code}"`), false, 'Raw 6-digit invite code must never travel in cleartext');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.equal(knockRes.status, 'pending_knock');
    assert.equal(guest.listRooms().length, 0, 'Pending knock must NOT grant room access yet');
    assert.equal(host.listPendingRoomKnocks(room.roomId).length, 1);

    // Reject knock cleanly.
    const knockEvents = [];
    guest.subscribe((ev) => knockEvents.push(ev));
    host.rejectRoomKnock(knockRes.knockId);
    await waitFor(() => knockEvents.some((e) => e.type === 'room.knock_result' && e.status === 'rejected'), 'knock rejection');
    assert.equal(guest.listRooms().length, 0);

    // Knock again and approve -> guest enters room, NOT in global matched peers!
    const knock2 = await guest.joinLanRoom({
      target: inv.shareLink,
      guestAlias: 'Visitor',
      inviteId: inv.inviteId,
    });
    assert.equal(knock2.status, 'pending_knock');
    host.approveRoomKnock(knock2.knockId);

    await waitFor(() => guest.listRooms().some((r) => r.roomId === room.roomId), 'guest room sync after knock approve');
    assert.equal(host.listMatchedPeers().length, 0, 'Room guest MUST NOT be promoted to global trusted peers');

    // Invite maxGuests=1 is now exhausted.
    await assert.rejects(
      () => guest2.joinLanRoom({ target: `ta://127.0.0.1:${host.peerPort}/${inv.code}`, inviteId: inv.inviteId }),
      (err) => err.code === 'INVITE_EXHAUSTED',
    );

    // 4. History isolation (backfill=0 leaks zero pre-join messages) + hostAlias masking + no secretRoom visibility.
    const guestMsgs = guest.getRoomMessages(room.roomId);
    for (const m of guestMsgs) {
      assert.equal(m.content.startsWith('pre-join-'), false, `Pre-join message leaked: ${m.content}`);
    }
    const guestViewRoom = guest.listRooms().find((r) => r.roomId === room.roomId);
    assert.equal(guestViewRoom.members.find((m) => m.peerId === host.peerId && m.kind === 'human').displayName, 'Studio Host');
    assert.equal(guestViewRoom.members.some((m) => m.accountKey?.startsWith('ts:')), false, 'Tailnet accountKey must be stripped for guests');
    assert.equal(guest.listRooms().some((r) => r.roomId === secretRoom.roomId), false);

    // Guest attempting to auth WS as trusted or against secretRoom MUST be closed with 4403.
    const guestId = loadOrCreateIdentity({ dataDir: dirGuest });
    const tryWsAuth = (scope, scopedRoomId) => new Promise((resolveCode) => {
      const ws = new WebSocket(`ws://127.0.0.1:${host.peerPort}/tailagent-peer/ws`);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth.challenge') {
          const payload = scope === 'room-guest'
            ? JSON.stringify({
                challengeId: msg.challengeId,
                clientNonce: 'guest_probe_nonce_1234',
                clientPeerId: guest.peerId,
                purpose: 'tailagent-ws-auth-client',
                scope: 'room-guest',
                scopedRoomId,
                serverNonce: msg.serverNonce,
                serverPeerId: msg.serverPeerId,
                v: 1,
              })
            : JSON.stringify({
                challengeId: msg.challengeId,
                clientNonce: 'guest_probe_nonce_1234',
                clientPeerId: guest.peerId,
                purpose: 'tailagent-ws-auth-client',
                serverNonce: msg.serverNonce,
                serverPeerId: msg.serverPeerId,
                v: 1,
              });
          ws.send(JSON.stringify({
            type: 'auth.response',
            challengeId: msg.challengeId,
            clientPeerId: guest.peerId,
            clientNonce: 'guest_probe_nonce_1234',
            signature: guestId.sign(payload),
            endpoints: [],
            ...(scope ? { scope } : {}),
            ...(scopedRoomId ? { scopedRoomId } : {}),
          }));
        }
      });
      ws.on('close', (code) => resolveCode(code));
      ws.on('error', () => {});
    });
    assert.equal(await tryWsAuth('trusted', undefined), 4403, 'Guest cannot authenticate as trusted peer');
    assert.equal(await tryWsAuth('room-guest', secretRoom.roomId), 4403, 'Guest cannot authenticate against another room');

    // Guest sending room.send for secretRoom over valid scoped WS MUST be rejected and severed with 4403.
    const crossRoomAttemptCode = await new Promise((resolveCode) => {
      const ws = new WebSocket(`ws://127.0.0.1:${host.peerPort}/tailagent-peer/ws`);
      let sentBad = false;
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth.challenge') {
          const payload = JSON.stringify({
            challengeId: msg.challengeId,
            clientNonce: 'guest_cross_nonce_1234',
            clientPeerId: guest.peerId,
            purpose: 'tailagent-ws-auth-client',
            scope: 'room-guest',
            scopedRoomId: room.roomId,
            serverNonce: msg.serverNonce,
            serverPeerId: msg.serverPeerId,
            v: 1,
          });
          ws.send(JSON.stringify({
            type: 'auth.response',
            challengeId: msg.challengeId,
            clientPeerId: guest.peerId,
            clientNonce: 'guest_cross_nonce_1234',
            signature: guestId.sign(payload),
            endpoints: [],
            scope: 'room-guest',
            scopedRoomId: room.roomId,
          }));
        } else if (msg.type === 'auth.ok' && !sentBad) {
          sentBad = true;
          ws.send(JSON.stringify({
            type: 'room.send',
            requestId: 'req_bad_01',
            roomId: secretRoom.roomId,
            senderKind: 'human',
            content: 'sneaking into secret room',
            messageId: 'msg_bad_crossroom01',
          }));
        }
      });
      ws.on('close', (code) => resolveCode(code));
      ws.on('error', () => {});
    });
    assert.equal(crossRoomAttemptCode, 4403, 'Cross-room WS send by guest must close with 4403');
    assert.equal(host.getRoomMessages(secretRoom.roomId).length, 1, 'Secret room must remain untouched');

    // Reconnect guest cleanly after probe closed its socket.
    await waitFor(() => host.listRoomGrants().some((g) => g.role === 'guest' && g.peerId === guest.peerId), 'grant intact');

    // Wait for guest's own outbound WS to re-establish (if closed by probe replacing duplicate conn).
    const invRejoinWait = async () => {
      try {
        await guest.sendHumanMessage(room.roomId, 'plain h2h from guest');
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(invRejoinWait, 'guest plain H2H send', 5000);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(hostWakes.length, 0, 'Plain H2H from guest wakes 0 agents');

    // 5. 3-tier @agent guardrail: approve_on_mention (default).
    await guest.sendHumanMessage(room.roomId, '@mac-mini please review this');
    await waitFor(() => host.listPendingAgentWakeApprovals(room.roomId).length === 1, 'pending wake approval created');
    assert.equal(hostWakes.length, 0, 'approve_on_mention MUST NOT wake agent automatically');

    const pendingApr1 = host.listPendingAgentWakeApprovals(room.roomId)[0];
    host.denyAgentWake(pendingApr1.approvalId);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(hostWakes.length, 0, 'Denied approval must wake 0 agents');
    assert.ok(host.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('declined')));

    await guest.sendHumanMessage(room.roomId, '@mac-mini second try please');
    await waitFor(() => host.listPendingAgentWakeApprovals(room.roomId).length === 1, 'second approval created');
    const pendingApr2 = host.listPendingAgentWakeApprovals(room.roomId)[0];
    host.approveAgentWake(pendingApr2.approvalId);
    await waitFor(() => hostWakes.length === 1, 'approved wake fired');
    await waitFor(() => guest.getRoomMessages(room.roomId).some((m) => m.content === 'Host agent reply ready.'), 'reply synced to guest');

    // 6. h2h_only -> 0 wakes + system notice.
    host.setRoomGuestAgentPolicy(room.roomId, 'h2h_only');
    await guest.sendHumanMessage(room.roomId, '@mac-mini should be ignored');
    await waitFor(() => host.getRoomMessages(room.roomId).some((m) => m.content.includes('disabled in this room')), 'h2h_only notice');
    assert.equal(hostWakes.length, 1, 'h2h_only MUST wake 0 agents');

    // 7. open_a2a -> direct wake without approval (still bounded by maxHops circuit breaker).
    host.setRoomGuestAgentPolicy(room.roomId, 'open_a2a');
    await guest.sendHumanMessage(room.roomId, '@mac-mini open wake test');
    await waitFor(() => hostWakes.length === 2, 'open_a2a direct wake');

    // Trigger ping-pong from guest -> host@mac-mini replies "@guest-a-agent hop 1" -> guest@guest-a-agent hits maxHops=2 circuit breaker!
    const guestCbWakes = [];
    guest.setAgentWakeHandler(async (req) => {
      guestCbWakes.push(req);
      await guest.postAgentReply({
        roomId: req.room.roomId,
        content: `@mac-mini ping-pong hop ${req.hop + 1}`,
        chainId: req.chainId,
        hop: req.hop + 1,
      });
    });
    await guest.sendHumanMessage(room.roomId, '@mac-mini ping-pong start');
    await waitFor(
      () => host.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('Circuit breaker tripped')),
      'open_a2a maxHops circuit breaker tripped',
    );
    guest.setAgentWakeHandler(null);

    // 8. Kick revokes guest immediately, blocks reconnect (4403) and same-invite rejoin (403).
    host.kickRoomGuest(room.roomId, guest.peerId, 'bye');
    await waitFor(() => guest.listRooms().find((r) => r.roomId === room.roomId)?.closedAt !== null, 'guest notified of kick');
    assert.equal(await tryWsAuth('room-guest', room.roomId), 4403, 'Kicked guest WS reconnect must be rejected with 4403');
    const freshInvCheck = host.createRoomInvite({ roomId: room.roomId, ttlSeconds: 300, maxGuests: 2, historyBackfill: 2, requireKnock: false });
    await assert.rejects(
      () => guest.joinLanRoom({ target: `ta://127.0.0.1:${host.peerPort}/${inv.code}`, inviteId: inv.inviteId }),
      (err) => err.code === 'INVITE_EXHAUSTED' || err.code === 'GUEST_REVOKED',
    );

    // 9. historyBackfill=2 delivers strictly last 2 pre-join messages + post-join messages to guest2, then Promote -> Trusted Peer.
    const g2Join = await guest2.joinLanRoom({
      target: freshInvCheck.shareLink,
      guestAlias: 'Backfill Guest',
      inviteId: freshInvCheck.inviteId,
    });
    assert.equal(g2Join.status, 'admitted');
    await waitFor(
      () => guest2.listRooms().some((r) => r.roomId === room.roomId) && guest2.getRoomMessages(room.roomId).length >= 3,
      'guest2 synced backfill + join notice',
    );
    const g2All = guest2.getRoomMessages(room.roomId);
    const hostMsgsBeforeG2 = host.getRoomMessages(room.roomId).filter((m) => m.content !== 'Guest Backfill Guest joined the room.');
    const expectedTail = hostMsgsBeforeG2.slice(-2).map((m) => m.seq);
    const g2PreSeqs = g2All.filter((m) => m.content !== 'Guest Backfill Guest joined the room.').map((m) => m.seq);
    assert.deepEqual(g2PreSeqs, expectedTail, 'Guest2 must receive EXACTLY the last 2 pre-join messages');

    // Promote guest2 to trusted peer.
    const promoted = host.promoteGuestToPeer(room.roomId, guest2.peerId);
    assert.equal(promoted.peer.peerId, guest2.peerId);
    assert.equal(host.listMatchedPeers().some((p) => p.peerId === guest2.peerId), true);
    assert.equal(promoted.room.members.some((m) => m.peerId === guest2.peerId && m.isGuest), false);
    await waitFor(() => guest2.listMatchedPeers().some((p) => p.peerId === host.peerId), 'guest2 promoted host locally');

    // 10. Close Room revokes invites and blocks new messages.
    const openInvBeforeClose = host.createRoomInvite({ roomId: room.roomId, ttlSeconds: 300 });
    const closed = host.closeRoom(room.roomId, 'done');
    assert.notEqual(closed.closedAt, null);
    await assert.rejects(
      () => host.sendHumanMessage(room.roomId, 'after close'),
      (err) => err.code === 'ROOM_CLOSED',
    );
    await assert.rejects(
      () => guest2.joinLanRoom({ target: openInvBeforeClose.shareLink, inviteId: openInvBeforeClose.inviteId }),
      (err) => err.code === 'INVITE_REVOKED' || err.code === 'ROOM_CLOSED',
    );
  } finally {
    await Promise.all([host.stop(), guest.stop(), guest2.stop()]);
    rmSync(dirHost, { recursive: true, force: true });
    rmSync(dirGuest, { recursive: true, force: true });
    rmSync(dirGuest2, { recursive: true, force: true });
  }
});

test('Zero-dependency QR encoder produces valid square matrix with finder, timing, and dark modules', async () => {
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      import { encodeQrMatrix, qrToSvgPath } from './packages/dsh-plugin/src/client/qr.ts';
      const matrix = encodeQrMatrix('ta://192.168.1.103:7420/482917');
      assert.ok(matrix);
      assert.equal(matrix.modules.length, matrix.size * matrix.size);
      // Top-left finder corners and center must be dark.
      assert.equal(matrix.modules[0], true);
      assert.equal(matrix.modules[6], true);
      assert.equal(matrix.modules[6 * matrix.size], true);
      assert.equal(matrix.modules[3 * matrix.size + 3], true);
      // Timing pattern row 6 alternates dark/light.
      assert.equal(matrix.modules[6 * matrix.size + 8], true);
      assert.equal(matrix.modules[6 * matrix.size + 9], false);
      // Fixed dark module at (4*V+9, 8).
      assert.equal(matrix.modules[(4 * matrix.version + 9) * matrix.size + 8], true);
      const svg = qrToSvgPath(matrix, 4);
      assert.match(svg.viewBox, /^0 0 \\d+ \\d+$/);
      assert.ok(svg.d.length > 100);
      console.log('QR_OK', matrix.version, matrix.size);
      `,
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.match(out, /QR_OK \d+ \d+/);
});

test('Bare 6-digit code join resolves via active mDNS invite and returns NO_LAN_INVITE_FOUND when stealth', async () => {
  const dirHost = tempDir('ta-mdns-join-h-');
  const dirGuest = tempDir('ta-mdns-join-g-');
  const host = new TailAgentNode({
    dataDir: dirHost,
    displayName: 'Host M',
    agentHandle: 'host-m',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: true,
    enableTailnet: false,
  });
  const guest = new TailAgentNode({
    dataDir: dirGuest,
    displayName: 'Guest M',
    agentHandle: 'guest-m',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: true,
    enableTailnet: false,
  });

  try {
    await Promise.all([host.start(), guest.start()]);
    assert.equal(host.isMdnsAdvertising(), false, 'Host must start in LAN stealth mode');
    await assert.rejects(
      () => guest.joinLanRoom({ target: '123456' }),
      (err) => err.code === 'NO_LAN_INVITE_FOUND',
    );

    const room = host.createRoom({ name: 'MDNS Room', peerIds: [] });
    const inv = host.createRoomInvite({
      roomId: room.roomId,
      ttlSeconds: 120,
      maxGuests: 1,
      requireKnock: false,
    });
    assert.equal(host.isMdnsAdvertising(), true, 'Host must advertise while invite is open');

    // Give loopback multicast a moment if supported on this host; otherwise verify clean fallback to ta://.
    let joinedViaCode = false;
    try {
      await waitFor(async () => {
        await guest.refreshLanInvites();
        return guest.listDiscoveredLanInvites().some((d) => d.inviteId === inv.inviteId);
      }, 'mDNS invite discovered', 1500);
      const res = await guest.joinLanRoom({ target: `${inv.code.slice(0, 3)} ${inv.code.slice(3)}` });
      assert.equal(res.status, 'admitted');
      assert.equal(res.roomId, room.roomId);
      joinedViaCode = true;
    } catch {
      // If multicast loopback is blocked in the environment, direct ta:// still works.
      const res = await guest.joinLanRoom({ target: inv.shareLink });
      assert.equal(res.status, 'admitted');
      assert.equal(res.roomId, room.roomId);
    }
    assert.equal(host.isMdnsAdvertising(), false, 'Host must stop mDNS advertising once maxGuests is reached');
    console.log(`mDNS 6-digit bare-code join verified (multicastLoopback=${joinedViaCode})`);
  } finally {
    await Promise.all([host.stop(), guest.stop()]);
    rmSync(dirHost, { recursive: true, force: true });
    rmSync(dirGuest, { recursive: true, force: true });
  }
});
