import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  LOCAL_WS_FEATURES,
  parseWsFrame,
  TailAgentNode,
  TailAgentStorage,
} from '../../packages/core/lib/index.js';
import {
  DEFAULT_WAKE_IDLE_TIMEOUT_MS,
  DEFAULT_WAKE_TIMEOUT_MS,
  DshAgentWakeBridge,
  formatWakePrompt,
} from '../../packages/dsh-plugin/lib/index.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate, label = 'condition', timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function makeFakeContext(options = {}) {
  const listeners = new Map();
  const warnings = [];
  const restrictedHistory = [];
  const mountCalls = [];

  const logger = {
    debug() {},
    info() {},
    warn(msg, meta) {
      warnings.push({ msg, meta });
    },
    error() {},
  };

  const emit = (eventName, ...args) => {
    for (const fn of [...(listeners.get(eventName) ?? [])]) {
      fn(...args);
    }
  };

  const addListener = (eventName, fn, opts) => {
    let arr = listeners.get(eventName);
    if (!arr) {
      arr = [];
      listeners.set(eventName, arr);
    }
    if (opts === true || opts?.prepend) {
      arr.unshift(fn);
    } else {
      arr.push(fn);
    }
    return () => {
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    };
  };

  const callApprovalWaterfall = async (req) => {
    const arr = [...(listeners.get('approval/request') ?? [])];
    const dispatch = (index) => {
      const listener = arr[index];
      if (!listener) return Promise.resolve('unavailable');
      return listener(req, () => dispatch(index + 1));
    };
    return dispatch(0);
  };

  const agentCtx = {
    on: addListener,
    get(name) {
      if (name === 'tools') {
        return {
          restrict(filter) {
            restrictedHistory.push(filter);
            return () => {};
          },
        };
      }
      return undefined;
    },
  };

  const ctx = {
    logger,
    on: addListener,
    get(name) {
      if (name === 'agentPresets') {
        return {
          defaultId: 'standard',
          async resolve(id) {
            return { id: id ?? 'standard' };
          },
          async mount(_c, id) {
            mountCalls.push(id);
            return { id };
          },
        };
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => undefined };
      }
      return undefined;
    },
    agents: {
      turnBoundaryOf(session) {
        return { lastTurn: session.__lastTurn ?? 0 };
      },
      async resume() {
        throw new Error('SESSION_NOT_FOUND');
      },
      async create(createOpts) {
        if (options.onCreate) {
          return options.onCreate(createOpts, { agentCtx, emit, callApprovalWaterfall });
        }
        throw new Error('onCreate not configured');
      },
    },
  };

  return { ctx, agentCtx, warnings, restrictedHistory, mountCalls, emit, callApprovalWaterfall };
}

class MockTailscaleClient {
  constructor(loginByIp, self) {
    this.loginByIp = loginByIp;
    this.self = self;
  }

  async getStatus() {
    return {
      available: true,
      backendState: 'Running',
      self: this.self,
      peers: [],
    };
  }

  async whoIs(remoteIp) {
    const cleanIp = String(remoteIp).replace(/^::ffff:/, '');
    const match = this.loginByIp.get(cleanIp);
    if (!match) return null;
    return match;
  }
}

test('v0.3.2 default timeouts are disabled (0), ask_user_question is denied, and prompt mentions direct reply', async () => {
  assert.equal(DEFAULT_WAKE_IDLE_TIMEOUT_MS, 0);
  assert.equal(DEFAULT_WAKE_TIMEOUT_MS, 0);
  assert.ok(LOCAL_WS_FEATURES.includes('agent-trace'));
  assert.ok(LOCAL_WS_FEATURES.includes('agent-control'));

  const dir = tempDir('ta-v032-defaults-');
  const node = new TailAgentNode({
    dataDir: dir,
    displayName: 'Alpha',
    agentHandle: 'alpha',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });

  try {
    await node.start();
    const room = node.createRoom({ name: 'No Timeout Room', peerIds: [] });
    const agentMember = room.members.find((m) => m.kind === 'agent');
    const trigger = await node.sendHumanMessage(room.roomId, '@alpha run long');

    const prompt = formatWakePrompt({
      room,
      targetAgent: agentMember,
      triggerMessage: trigger,
      deltaMessages: [trigger],
      hop: 0,
      maxHops: room.maxHops,
      chainId: trigger.chainId,
      signal: new AbortController().signal,
    });
    assert.match(prompt, /Do NOT call `ask_user_question`/);
    assert.match(prompt, /ask directly in your normal reply text/i);

    let cancelCalls = 0;
    const fake = makeFakeContext({
      async onCreate(createOpts, { agentCtx, emit }) {
        await createOpts.setup(agentCtx, { id: createOpts.sessionId });
        const session = { id: createOpts.sessionId, __lastTurn: 0 };
        return {
          agent: {
            id: createOpts.sessionId,
            session,
            status: 'idle',
            whenIdle: async () => {},
            cancel() {
              cancelCalls += 1;
            },
            followup() {
              session.__lastTurn = 1;
              emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
              // Stay completely silent for 220ms and verify default timeouts do NOT kill it.
              setTimeout(() => {
                emit('session/event', session, {
                  type: 'assistant/message',
                  data: {
                    turn: 1,
                    step: 1,
                    message: { content: [{ type: 'text', text: 'Finished cleanly with no artificial kill.' }] },
                  },
                });
                emit('session/event', session, {
                  type: 'turn/end',
                  data: { turn: 1, reason: { kind: 'completed' } },
                });
              }, 220);
            },
          },
          dispose: async () => {},
        };
      },
    });

    const bridge = new DshAgentWakeBridge(fake.ctx, node);
    await bridge.handleWake({
      room,
      targetAgent: agentMember,
      triggerMessage: trigger,
      deltaMessages: [trigger],
      hop: 0,
      maxHops: room.maxHops,
      chainId: trigger.chainId,
      signal: new AbortController().signal,
    });

    assert.equal(cancelCalls, 0);
    assert.deepEqual(fake.restrictedHistory, [{ deny: ['tailagent_room_send', 'ask_user_question'] }]);
    const reply = node.getRoomMessages(room.roomId).find((m) => m.senderKind === 'agent');
    assert.ok(reply);
    assert.equal(reply.content, 'Finished cleanly with no artificial kill.');
    assert.ok(reply.trace);
    assert.equal(reply.trace.status, 'completed');
    assert.ok(reply.trace.steps.length >= 1);
    await bridge.dispose();
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3.2 approval bridge + security matrix: same-account Allow/Deny succeed; LAN guest & diff-account & LAN-matched strictly 403', async () => {
  const dirHost = tempDir('ta-v032-host-');
  const dirSame = tempDir('ta-v032-same-');
  const dirDiff = tempDir('ta-v032-diff-');
  const dirLan = tempDir('ta-v032-lan-');
  const dirGuest = tempDir('ta-v032-guest-');

  const whoIsMapHost = new Map([
    ['100.64.0.10', { nodeId: 'n_host', dnsName: 'host.ts.net', hostName: 'host', userId: 1, userLogin: 'owner@example.com', addresses: ['100.64.0.10'], sameAccount: true, sharedPeer: false }],
    ['100.64.0.11', { nodeId: 'n_same', dnsName: 'same.ts.net', hostName: 'same', userId: 1, userLogin: 'owner@example.com', addresses: ['100.64.0.11'], sameAccount: true, sharedPeer: false }],
    ['100.64.0.12', { nodeId: 'n_diff', dnsName: 'diff.ts.net', hostName: 'diff', userId: 2, userLogin: 'other@example.com', addresses: ['100.64.0.12'], sameAccount: false, sharedPeer: true }],
  ]);

  const nodeHost = new TailAgentNode({
    dataDir: dirHost,
    displayName: 'Host Mini',
    agentHandle: 'host-mini',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: new MockTailscaleClient(whoIsMapHost, { nodeId: 'n_host', hostName: 'host', dnsName: 'host.ts.net', userId: 1, userLogin: 'owner@example.com', tailscaleIps: ['100.64.0.10'] }),
  });
  const nodeSame = new TailAgentNode({
    dataDir: dirSame,
    displayName: 'Same Laptop',
    agentHandle: 'same-laptop',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: new MockTailscaleClient(whoIsMapHost, { nodeId: 'n_same', hostName: 'same', dnsName: 'same.ts.net', userId: 1, userLogin: 'owner@example.com', tailscaleIps: ['100.64.0.11'] }),
  });
  const nodeDiff = new TailAgentNode({
    dataDir: dirDiff,
    displayName: 'Diff User',
    agentHandle: 'diff-user',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    tailscaleClient: new MockTailscaleClient(whoIsMapHost, { nodeId: 'n_diff', hostName: 'diff', dnsName: 'diff.ts.net', userId: 2, userLogin: 'other@example.com', tailscaleIps: ['100.64.0.12'] }),
  });
  const nodeLan = new TailAgentNode({
    dataDir: dirLan,
    displayName: 'LAN Trusted',
    agentHandle: 'lan-trusted',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const nodeGuest = new TailAgentNode({
    dataDir: dirGuest,
    displayName: 'Room Guest',
    agentHandle: 'room-guest',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });

  // Override whoIs lookup cleanly for 127.0.0.1 sockets on Host/Same/Diff by seeding trusted peers via LAN code
  // and updating their tailscale metadata directly via node matching using custom MockTailscaleClient?
  // Simpler: use separate MockTailscaleClient returning matching/non-matching records on 127.0.0.1!
  let bridge = null;
  try {
    await Promise.all([nodeHost.start(), nodeSame.start(), nodeDiff.start(), nodeLan.start(), nodeGuest.start()]);

    // Seed Same-account peer (Tailnet matched with sameAccount: true, same userLogin).
    const codeSame = nodeHost.createPairingCode();
    await nodeSame.matchLan({ endpoint: `127.0.0.1:${nodeHost.peerPort}`, code: codeSame.code });
    // Seed Different-account peer.
    const codeDiff = nodeHost.createPairingCode();
    await nodeDiff.matchLan({ endpoint: `127.0.0.1:${nodeHost.peerPort}`, code: codeDiff.code });
    // Seed LAN-matched peer.
    const codeLan = nodeHost.createPairingCode();
    await nodeLan.matchLan({ endpoint: `127.0.0.1:${nodeHost.peerPort}`, code: codeLan.code });

    await waitFor(
      () =>
        nodeHost.listMatchedPeers().filter((p) => p.connected).length === 3 &&
        nodeSame.listMatchedPeers().some((p) => p.peerId === nodeHost.peerId && p.connected) &&
        nodeDiff.listMatchedPeers().some((p) => p.peerId === nodeHost.peerId && p.connected) &&
        nodeLan.listMatchedPeers().some((p) => p.peerId === nodeHost.peerId && p.connected),
      'all trusted peers connected',
    );

    // Promote Host <-> Same to sameAccount=true (owner@example.com) and Host <-> Diff to sameAccount=false (other@example.com).
    const hostDb = new TailAgentStorage(join(dirHost, 'tailagent.sqlite'));
    hostDb.upsertPeer({
      ...hostDb.getPeer(nodeSame.peerId),
      trustSource: 'tailnet-same-account',
      tailscaleNodeId: 'n_same',
      tailscaleLogin: 'owner@example.com',
      sameAccount: true,
    });
    hostDb.upsertPeer({
      ...hostDb.getPeer(nodeDiff.peerId),
      trustSource: 'tailnet-explicit',
      tailscaleNodeId: 'n_diff',
      tailscaleLogin: 'other@example.com',
      sameAccount: false,
    });
    hostDb.close();

    const sameDb = new TailAgentStorage(join(dirSame, 'tailagent.sqlite'));
    sameDb.upsertPeer({
      ...sameDb.getPeer(nodeHost.peerId),
      trustSource: 'tailnet-same-account',
      tailscaleNodeId: 'n_host',
      tailscaleLogin: 'owner@example.com',
      sameAccount: true,
    });
    sameDb.close();

    const diffDb = new TailAgentStorage(join(dirDiff, 'tailagent.sqlite'));
    diffDb.upsertPeer({
      ...diffDb.getPeer(nodeHost.peerId),
      trustSource: 'tailnet-explicit',
      tailscaleNodeId: 'n_host',
      tailscaleLogin: 'owner@example.com',
      sameAccount: false,
    });
    diffDb.close();

    const room = nodeHost.createRoom({
      name: 'Approval Matrix',
      peerIds: [nodeSame.peerId, nodeDiff.peerId, nodeLan.peerId],
    });
    await waitFor(
      () =>
        nodeSame.listRooms().some((r) => r.roomId === room.roomId) &&
        nodeDiff.listRooms().some((r) => r.roomId === room.roomId) &&
        nodeLan.listRooms().some((r) => r.roomId === room.roomId),
      'room synced to trusted peers',
    );

    // Admit LAN room-guest directly (no knock for fast test).
    const invite = nodeHost.createRoomInvite({
      roomId: room.roomId,
      ttlSeconds: 300,
      maxGuests: 1,
      guestAgentPolicy: 'open_a2a',
      requireKnock: false,
    });
    const joinRes = await nodeGuest.joinLanRoom({ target: invite.shareLink, guestAlias: 'GuestOne' });
    assert.equal(joinRes.status, 'admitted');
    await waitFor(() => nodeGuest.listRooms().some((r) => r.roomId === room.roomId), 'guest room synced');

    const hostAgentMember = room.members.find((m) => m.kind === 'agent' && m.peerId === nodeHost.peerId);
    const sameStatuses = [];
    const guestStatuses = [];
    nodeSame.subscribe((ev) => {
      if (ev.type === 'agent.status') sameStatuses.push(ev.status);
    });
    nodeGuest.subscribe((ev) => {
      if (ev.type === 'agent.status') guestStatuses.push(ev.status);
    });

    const recordedOutcomes = [];
    let turnNum = 0;
    let scenario = 'allow';
    const fake = makeFakeContext({
      async onCreate(createOpts, { agentCtx, emit, callApprovalWaterfall }) {
        await createOpts.setup(agentCtx, { id: createOpts.sessionId });
        const session = { id: createOpts.sessionId, __lastTurn: 0 };
        return {
          agent: {
            id: createOpts.sessionId,
            session,
            status: 'idle',
            whenIdle: async () => {},
            cancel() {},
            followup() {
              turnNum += 1;
              const t = turnNum;
              session.__lastTurn = t;
              emit('session/event', session, { type: 'turn/start', data: { turn: t } });
              emit('agent/assistant-stream', {
                agent: { id: createOpts.sessionId },
                frame: {
                  type: 'chunk',
                  chunk: { type: 'reasoning-delta', text: 'Need to inspect and delete target directory.' },
                },
              });
              emit('session/event', session, {
                type: 'tool/call',
                data: {
                  turn: t,
                  step: 1,
                  callId: `call_${t}`,
                  name: 'bash',
                  arguments: JSON.stringify({ command: 'rm -rf /Volumes/NVMe2T/old-worktree' }),
                },
              });
              void callApprovalWaterfall({
                agent: { id: createOpts.sessionId },
                toolName: 'bash',
                callId: `call_${t}`,
                reason: 'escalate sandbox to danger-full-access: delete old worktree',
              }).then((outcome) => {
                recordedOutcomes.push({ turn: t, outcome });
                emit('session/event', session, {
                  type: 'tool/result',
                  data: {
                    turn: t,
                    step: 1,
                    message: { toolCallId: `call_${t}`, isError: outcome !== 'allowed-once' },
                  },
                });
                emit('session/event', session, {
                  type: 'assistant/message',
                  data: {
                    turn: t,
                    step: 2,
                    message: {
                      content: [{
                        type: 'text',
                        text: outcome === 'allowed-once'
                          ? `Turn ${t} executed after allow.`
                          : `Turn ${t} respected deny.`,
                      }],
                    },
                  },
                });
                emit('session/event', session, {
                  type: 'turn/end',
                  data: { turn: t, reason: { kind: 'completed' } },
                });
              });
            },
          },
          dispose: async () => {},
        };
      },
    });

    bridge = new DshAgentWakeBridge(fake.ctx, nodeHost, { agentPreset: 'standard' });
    nodeHost.setAgentWakeHandler((req) => bridge.handleWake(req));
    nodeHost.setAgentControlHandler({
      stopRoomTurn: (roomId) => bridge.stopRoomTurn(roomId),
      decideToolApproval: (input) => bridge.decideToolApproval(input),
    });

    // Scenario 1: Allow via same-account remote peer, while guest / diff / lan are ALL rejected with 403!
    scenario = 'allow';
    await nodeSame.sendHumanMessage(room.roomId, '@host-mini clean worktree');

    const getWaitingApprovalId = (events) => {
      for (let i = events.length - 1; i >= 0; i--) {
        const step = events[i]?.trace?.steps?.find((s) => s.kind === 'approval' && s.status === 'waiting' && s.approval);
        if (step) return step.approval;
      }
      return null;
    };

    await waitFor(() => Boolean(getWaitingApprovalId(sameStatuses)), 'same-account received approval step');
    await waitFor(() => Boolean(getWaitingApprovalId(guestStatuses)), 'guest received approval step');

    const sameApproval = getWaitingApprovalId(sameStatuses);
    const guestApproval = getWaitingApprovalId(guestStatuses);
    assert.equal(sameApproval.canApprove, true, 'same-account peer must receive canApprove=true');
    assert.equal(guestApproval.canApprove, false, 'guest must receive canApprove=false');
    assert.equal(sameApproval.sandbox, 'danger-full-access');
    assert.equal(sameApproval.command, 'rm -rf /Volumes/NVMe2T/old-worktree');

    // Verify guest CANNOT approve (403 FORBIDDEN).
    await assert.rejects(
      () => nodeGuest.decideAgentToolApproval({
        roomId: room.roomId,
        agentMemberId: hostAgentMember.memberId,
        approvalId: guestApproval.approvalId,
        decision: 'allow',
      }),
      (err) => err.statusCode === 403,
    );

    // Verify different-account peer CANNOT approve (both client-side AND host-side enforcement via direct WS frame!).
    await assert.rejects(
      () => nodeDiff.decideAgentToolApproval({
        roomId: room.roomId,
        agentMemberId: hostAgentMember.memberId,
        approvalId: sameApproval.approvalId,
        decision: 'allow',
      }),
      (err) => err.statusCode === 403,
    );
    // Bypass client check on nodeDiff & nodeLan to prove HOST-SIDE WS enforcement strictly returns 403!
    const diffHostAck = await new Promise((resolve, reject) => {
      const reqId = 'forged_diff_1';
      const timer = setTimeout(() => reject(new Error('timeout waiting for diff ack')), 4000);
      nodeDiff.rooms.pendingControlAcks.set(reqId, {
        resolve: (v) => { clearTimeout(timer); resolve({ ok: true, v }); },
        reject: (err) => { clearTimeout(timer); resolve({ ok: false, err }); },
        timer,
      });
      nodeDiff.transport.sendFrame(nodeHost.peerId, {
        type: 'room.agent_approval_decide',
        requestId: reqId,
        roomId: room.roomId,
        agentMemberId: hostAgentMember.memberId,
        approvalId: sameApproval.approvalId,
        decision: 'allow',
      });
    });
    assert.equal(diffHostAck.ok, false);
    assert.equal(diffHostAck.err.statusCode, 403);

    const lanHostAck = await new Promise((resolve, reject) => {
      const reqId = 'forged_lan_1';
      const timer = setTimeout(() => reject(new Error('timeout waiting for lan ack')), 4000);
      nodeLan.rooms.pendingControlAcks.set(reqId, {
        resolve: (v) => { clearTimeout(timer); resolve({ ok: true, v }); },
        reject: (err) => { clearTimeout(timer); resolve({ ok: false, err }); },
        timer,
      });
      nodeLan.transport.sendFrame(nodeHost.peerId, {
        type: 'room.agent_approval_decide',
        requestId: reqId,
        roomId: room.roomId,
        agentMemberId: hostAgentMember.memberId,
        approvalId: sameApproval.approvalId,
        decision: 'allow',
      });
    });
    assert.equal(lanHostAck.ok, false);
    assert.equal(lanHostAck.err.statusCode, 403);

    // Bypass client check on nodeGuest to prove HOST-SIDE WS enforcement strictly returns 403!
    const guestHostAck = await new Promise((resolve, reject) => {
      const reqId = 'forged_guest_1';
      const timer = setTimeout(() => reject(new Error('timeout waiting for guest ack')), 4000);
      nodeGuest.rooms.pendingControlAcks.set(reqId, {
        resolve: (v) => { clearTimeout(timer); resolve({ ok: true, v }); },
        reject: (err) => { clearTimeout(timer); resolve({ ok: false, err }); },
        timer,
      });
      nodeGuest.transport.sendFrameToRoomHost(room.roomId, nodeHost.peerId, {
        type: 'room.agent_approval_decide',
        requestId: reqId,
        roomId: room.roomId,
        agentMemberId: hostAgentMember.memberId,
        approvalId: sameApproval.approvalId,
        decision: 'allow',
      });
    });
    assert.equal(guestHostAck.ok, false);
    assert.equal(guestHostAck.err.statusCode, 403);

    // Approval must still be waiting!
    assert.equal(recordedOutcomes.length, 0);

    // Now same-account remote peer clicks Allow!
    const allowRes = await nodeSame.decideAgentToolApproval({
      roomId: room.roomId,
      agentMemberId: hostAgentMember.memberId,
      approvalId: sameApproval.approvalId,
      decision: 'allow',
    });
    assert.equal(allowRes.resolved, true);
    assert.equal(allowRes.decision, 'allow');

    await waitFor(
      () => nodeSame.getRoomMessages(room.roomId).some((m) => m.senderKind === 'agent' && m.content.includes('Turn 1 executed after allow')),
      'turn 1 completed after remote allow',
    );
    assert.deepEqual(recordedOutcomes[0], { turn: 1, outcome: 'allowed-once' });

    // Verify persisted trace survives DB reopen and strips canApprove!
    const reopenDb = new TailAgentStorage(join(dirHost, 'tailagent.sqlite'));
    const persisted = reopenDb.getRoomMessages(room.roomId).find((m) => m.senderKind === 'agent');
    reopenDb.close();
    assert.ok(persisted?.trace);
    assert.equal(persisted.trace.status, 'completed');
    const persistedApprovalStep = persisted.trace.steps.find((s) => s.kind === 'approval');
    assert.ok(persistedApprovalStep);
    assert.equal(persistedApprovalStep.status, 'done');
    assert.equal(persistedApprovalStep.approval?.canApprove, undefined);

    // Scenario 2: Deny via same-account remote peer!
    sameStatuses.length = 0;
    scenario = 'deny';
    await nodeSame.sendHumanMessage(room.roomId, '@host-mini clean again');
    await waitFor(() => Boolean(getWaitingApprovalId(sameStatuses)), 'turn 2 waiting approval');
    const denyApproval = getWaitingApprovalId(sameStatuses);

    const denyRes = await nodeSame.decideAgentToolApproval({
      roomId: room.roomId,
      agentMemberId: hostAgentMember.memberId,
      approvalId: denyApproval.approvalId,
      decision: 'deny',
    });
    assert.equal(denyRes.resolved, true);
    assert.equal(denyRes.decision, 'deny');

    await waitFor(
      () => nodeSame.getRoomMessages(room.roomId).some((m) => m.senderKind === 'agent' && m.content.includes('Turn 2 respected deny')),
      'turn 2 completed after remote deny',
    );
    assert.deepEqual(recordedOutcomes[1], { turn: 2, outcome: 'rejected' });
  } finally {
    await bridge?.dispose();
    await Promise.all([nodeHost.stop(), nodeSame.stop(), nodeDiff.stop(), nodeLan.stop(), nodeGuest.stop()]);
    for (const d of [dirHost, dirSame, dirDiff, dirLan, dirGuest]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('v0.3.2 manual stop cancels cleanly via Cancel-then-Drain and emits non-error stopped status; guest stop rejected with 403', async () => {
  const dirHost = tempDir('ta-v032-stop-h-');
  const dirSame = tempDir('ta-v032-stop-s-');
  const dirGuest = tempDir('ta-v032-stop-g-');

  const nodeHost = new TailAgentNode({
    dataDir: dirHost,
    displayName: 'Host',
    agentHandle: 'host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const nodeSame = new TailAgentNode({
    dataDir: dirSame,
    displayName: 'Owner Remote',
    agentHandle: 'owner-remote',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const nodeGuest = new TailAgentNode({
    dataDir: dirGuest,
    displayName: 'Guest',
    agentHandle: 'guest',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });

  let bridge = null;
  try {
    await Promise.all([nodeHost.start(), nodeSame.start(), nodeGuest.start()]);
    const code = nodeHost.createPairingCode();
    await nodeSame.matchLan({ endpoint: `127.0.0.1:${nodeHost.peerPort}`, code: code.code });
    await waitFor(() => nodeHost.listMatchedPeers().some((p) => p.peerId === nodeSame.peerId && p.connected));

    // Mark nodeSame as same-account.
    const hostDb = new TailAgentStorage(join(dirHost, 'tailagent.sqlite'));
    hostDb.upsertPeer({ ...hostDb.getPeer(nodeSame.peerId), trustSource: 'tailnet-same-account', tailscaleLogin: 'me@example.com', sameAccount: true });
    hostDb.close();
    const sameDb = new TailAgentStorage(join(dirSame, 'tailagent.sqlite'));
    sameDb.upsertPeer({ ...sameDb.getPeer(nodeHost.peerId), trustSource: 'tailnet-same-account', tailscaleLogin: 'me@example.com', sameAccount: true });
    sameDb.close();

    const room = nodeHost.createRoom({ name: 'Stop Room', peerIds: [nodeSame.peerId] });
    await waitFor(() => nodeSame.listRooms().some((r) => r.roomId === room.roomId));
    const invite = nodeHost.createRoomInvite({ roomId: room.roomId, ttlSeconds: 300, maxGuests: 1, guestAgentPolicy: 'open_a2a', requireKnock: false });
    await nodeGuest.joinLanRoom({ target: invite.shareLink, guestAlias: 'GuestStop' });
    await waitFor(() => nodeGuest.listRooms().some((r) => r.roomId === room.roomId));

    const hostAgentMember = room.members.find((m) => m.kind === 'agent' && m.peerId === nodeHost.peerId);
    const sameStatuses = [];
    nodeSame.subscribe((ev) => {
      if (ev.type === 'agent.status') sameStatuses.push(ev.status);
    });

    const cancelCauses = [];
    const fake = makeFakeContext({
      async onCreate(createOpts, { agentCtx, emit }) {
        await createOpts.setup(agentCtx, { id: createOpts.sessionId });
        const session = { id: createOpts.sessionId, __lastTurn: 0 };
        return {
          agent: {
            id: createOpts.sessionId,
            session,
            status: 'idle',
            whenIdle: async () => {},
            cancel(cause) {
              cancelCauses.push(cause);
              setTimeout(() => {
                emit('session/event', session, {
                  type: 'turn/end',
                  data: { turn: 1, reason: { kind: 'aborted', reason: cause } },
                });
              }, 30);
            },
            followup() {
              session.__lastTurn = 1;
              emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
            },
          },
          dispose: async () => {},
        };
      },
    });

    bridge = new DshAgentWakeBridge(fake.ctx, nodeHost);
    nodeHost.setAgentWakeHandler((req) => bridge.handleWake(req));
    nodeHost.setAgentControlHandler({
      stopRoomTurn: (roomId) => bridge.stopRoomTurn(roomId),
      decideToolApproval: (input) => bridge.decideToolApproval(input),
    });

    await nodeSame.sendHumanMessage(room.roomId, '@host run indefinitely');
    await waitFor(() => sameStatuses.some((s) => s.status === 'working'));

    // Guest attempting stop is rejected with 403.
    await assert.rejects(
      () => nodeGuest.stopAgentTurn({ roomId: room.roomId, agentMemberId: hostAgentMember.memberId }),
      (err) => err.statusCode === 403,
    );

    // Same-account remote owner stops cleanly.
    const stopRes = await nodeSame.stopAgentTurn({ roomId: room.roomId, agentMemberId: hostAgentMember.memberId });
    assert.equal(stopRes.stopped, true);
    assert.equal(cancelCauses[0]?.kind, 'user');

    await waitFor(
      () => nodeSame.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('@host stopped by user.')),
      'stopped by user notice posted',
    );
    const stoppedIdle = sameStatuses.find((s) => s.status === 'idle' && s.trace?.status === 'stopped');
    assert.ok(stoppedIdle, 'Expected stopped idle trace status event');
  } finally {
    await bridge?.dispose();
    await Promise.all([nodeHost.stop(), nodeSame.stop(), nodeGuest.stop()]);
    for (const d of [dirHost, dirSame, dirGuest]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('v0.3.2 protocol compatibility: parseWsFrame accepts v0.3.1 room.agent_status without trace', () => {
  const frame = parseWsFrame({
    type: 'room.agent_status',
    roomId: 'rm_legacy1234',
    agentMemberId: 'mb_agent_legacy1',
    agentHandle: 'beta',
    status: 'working',
    startedAt: 123456789,
    phase: 'bash',
  });
  assert.ok(frame);
  assert.equal(frame.type, 'room.agent_status');
  assert.equal(frame.trace, undefined);
});
