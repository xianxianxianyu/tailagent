import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  resolveMentionedAgents,
  RoomRouter,
  TailAgentNode,
  TailAgentStorage,
} from '../../packages/core/lib/index.js';
import {
  DshAgentWakeBridge,
  formatWakePrompt,
  isTailAgentWakeSessionId,
  registerTailAgentTools,
} from '../../packages/dsh-plugin/lib/index.js';
import { shouldGroupMessage } from '../../packages/dsh-plugin/src/client/utils.ts';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeFakeContext(options = {}) {
  const listeners = new Map();
  const tools = new Map();
  const warnings = [];
  const restrictedHistory = [];
  const createCalls = [];
  const resumeCalls = [];
  const mountCalls = [];
  const resolveCalls = [];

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

  const agentCtx = {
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

  const defaultPresetRegistry = options.agentPresets ?? {
    defaultId: 'standard',
    async resolve(id) {
      resolveCalls.push(id);
      if (id === undefined || id === 'standard') return { id: 'standard' };
      throw new Error(`Unknown preset: ${id}`);
    },
    async mount(_ctx, id) {
      mountCalls.push(id);
      return { id };
    },
  };

  const ctx = {
    logger,
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    on(eventName, fn) {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    get(name) {
      if (name === 'agentPresets') return defaultPresetRegistry;
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => undefined };
      }
      if (name === 'agents') {
        return {
          currentInitiator: () => options.currentInitiator,
        };
      }
      return undefined;
    },
    agents: {
      turnBoundaryOf(session) {
        return options.turnBoundaryOf ? options.turnBoundaryOf(session) : { lastTurn: session.__lastTurn ?? 0 };
      },
      async resume(resumeOpts) {
        resumeCalls.push(resumeOpts);
        if (options.onResume) {
          return options.onResume(resumeOpts, { agentCtx, emit });
        }
        throw new Error('SESSION_NOT_FOUND');
      },
      async create(createOpts) {
        createCalls.push(createOpts);
        if (options.onCreate) {
          return options.onCreate(createOpts, { agentCtx, emit });
        }
        throw new Error('onCreate not configured');
      },
    },
  };

  return {
    ctx,
    agentCtx,
    tools,
    warnings,
    restrictedHistory,
    createCalls,
    resumeCalls,
    mountCalls,
    resolveCalls,
    emit,
  };
}

function makeRoomPair() {
  const dirA = tempDir('ta-v031-a-');
  const dirB = tempDir('ta-v031-b-');
  const nodeA = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Alpha',
    agentHandle: 'alpha',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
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
  });
  return { dirA, dirB, nodeA, nodeB };
}

test('v0.3.1 single reply authority: tailagent_room_send blocked in wake sessions, allowed in interactive sessions, prompt forbids self-@', async () => {
  const dir = tempDir('ta-v031-tools-');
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
    const room = node.createRoom({ name: 'Auth Room', peerIds: [] });
    const wakeSessionId = `tailagent-${room.roomId}`;
    assert.equal(isTailAgentWakeSessionId(wakeSessionId), true);
    assert.equal(isTailAgentWakeSessionId('session-interactive-12345'), false);
    assert.equal(isTailAgentWakeSessionId('tailagent-not-a-room-id'), false);

    const fake = makeFakeContext();
    const disposeTools = registerTailAgentTools(fake.ctx, node);
    const sendTool = fake.tools.get('tailagent_room_send');
    assert.ok(sendTool);
    assert.ok(fake.tools.get('tailagent_room_read'));

    await assert.rejects(
      () => sendTool.execute({ roomId: room.roomId, content: 'spoofed human' }, { agent: { id: wakeSessionId } }),
      (err) => err.code === 'WAKE_SESSION_SEND_FORBIDDEN' && /final assistant message/i.test(err.message),
    );
    assert.equal(node.getRoomMessages(room.roomId).length, 0);

    // Interactive human session still succeeds.
    const sent = await sendTool.execute(
      { roomId: room.roomId, content: 'interactive human msg' },
      { agent: { id: 'session-human-interactive' } },
    );
    assert.equal(sent.senderKind, 'human');
    assert.equal(node.getRoomMessages(room.roomId).length, 1);

    // Wake prompt explicitly instructs direct reply, no tailagent_room_send, and no self-@mention.
    const targetAgent = room.members.find((m) => m.kind === 'agent');
    const triggerMsg = node.getRoomMessages(room.roomId)[0];
    const prompt = formatWakePrompt({
      room,
      targetAgent,
      triggerMessage: triggerMsg,
      deltaMessages: [triggerMsg],
      hop: 0,
      maxHops: room.maxHops,
      chainId: triggerMsg.chainId,
      signal: new AbortController().signal,
    });
    assert.match(prompt, /You are @alpha \(Agent\)/);
    assert.match(prompt, /Do NOT call `tailagent_room_send`/);
    assert.match(prompt, /Do NOT @mention your own handle \(@alpha\)/);
    assert.match(prompt, /automatically posts your final reply/i);

    disposeTools();
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3.1 double self-mention suppression and agent messages never trigger human-takeover', async () => {
  const { dirA, dirB, nodeA, nodeB } = makeRoomPair();
  const wakesB = [];
  let betaTakeoverAborted = false;

  try {
    await Promise.all([nodeA.start(), nodeB.start()]);
    const code = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: code.code });
    await waitFor(() =>
      nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected) &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );

    const room = nodeA.createRoom({ name: 'Self Mention', peerIds: [nodeB.peerId] });
    await waitFor(() => nodeB.listRooms().some((r) => r.roomId === room.roomId));

    const betaAgent = room.members.find((m) => m.kind === 'agent' && m.peerId === nodeB.peerId);
    const alphaAgent = room.members.find((m) => m.kind === 'agent' && m.peerId === nodeA.peerId);
    const humanMember = room.members.find((m) => m.kind === 'human');

    // Direct unit check on resolveMentionedAgents: suppresses by memberId, peerId, and handle when senderKind === 'agent'.
    assert.deepEqual(
      resolveMentionedAgents(room, '@beta hello @alpha', humanMember.memberId, {
        senderKind: 'agent',
        senderPeerId: nodeB.peerId,
        senderHandle: 'beta',
      }).map((m) => m.handle),
      ['alpha'],
    );
    assert.deepEqual(
      resolveMentionedAgents(room, '@BETA hello', humanMember.memberId, {
        senderKind: 'agent',
        senderHandle: 'beta',
      }),
      [],
    );
    // Human mentioning @beta still wakes @beta.
    assert.deepEqual(
      resolveMentionedAgents(room, '@beta hello', humanMember.memberId, {
        senderKind: 'human',
        senderPeerId: nodeA.peerId,
      }).map((m) => m.handle),
      ['beta'],
    );

    // Live 2-node room: agent reply containing @<selfHandle> stores mentions: [] and does NOT re-wake.
    nodeB.setAgentWakeHandler(async (req) => {
      wakesB.push(req);
      if (wakesB.length === 1) {
        await nodeB.postAgentReply({
          roomId: req.room.roomId,
          content: 'I am @beta replying cleanly without looping.',
          chainId: req.chainId,
          hop: req.triggerMessage.hop + 1,
        });
      } else {
        await new Promise((resolve) => {
          req.signal.addEventListener('abort', () => {
            betaTakeoverAborted = true;
            resolve();
          }, { once: true });
          setTimeout(resolve, 400).unref();
        });
      }
    });

    await nodeA.sendHumanMessage(room.roomId, '@beta who are you?');
    await waitFor(() =>
      nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'agent' && m.senderHandle === 'beta'),
    );
    await new Promise((r) => setTimeout(r, 150));

    const betaReply = nodeA.getRoomMessages(room.roomId).find(
      (m) => m.senderKind === 'agent' && m.senderHandle === 'beta',
    );
    assert.ok(betaReply);
    assert.equal(betaReply.senderMemberId, betaAgent.memberId);
    assert.equal(betaReply.hop, 1);
    assert.deepEqual(betaReply.mentions, []);
    assert.equal(wakesB.length, 1, 'Agent mentioning its own @handle must NOT re-wake itself');

    // In-flight agent wake on Beta must NOT be aborted by an agent-originated message from Alpha.
    await nodeA.sendHumanMessage(room.roomId, '@beta stay running');
    await waitFor(() => wakesB.length === 2);
    await nodeA.postAgentReply({
      roomId: room.roomId,
      content: 'cross-agent status note from alpha',
      chainId: betaReply.chainId,
      hop: 1,
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(betaTakeoverAborted, false, 'Agent message must never trigger human-takeover abort');

    // Router defense-in-depth: even a forged message with self memberId in mentions does not wake itself.
    const dbDir = tempDir('ta-v031-router-');
    const storage = new TailAgentStorage(join(dbDir, 'router.sqlite'));
    try {
      storage.upsertRoom(room);
      const forgedWakes = [];
      const router = new RoomRouter({
        localPeerId: nodeA.peerId,
        storage,
        onCircuitBreaker: () => {},
      });
      router.setWakeHandler(async (req) => {
        forgedWakes.push(req);
      });
      router.routeMessage(room, {
        roomId: room.roomId,
        seq: 99,
        messageId: 'msg_forgedself0001',
        senderMemberId: alphaAgent.memberId,
        senderPeerId: nodeA.peerId,
        senderKind: 'agent',
        senderHandle: 'alpha',
        content: '@alpha loop',
        mentions: [alphaAgent.memberId],
        hop: 1,
        maxHops: room.maxHops,
        chainId: betaReply.chainId,
        createdAt: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(forgedWakes.length, 0);
    } finally {
      storage.close();
      rmSync(dbDir, { recursive: true, force: true });
    }
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('v0.3.1 Bug 2B regression: turn-scoped state machine + cancel-then-drain ignores stale turn/end and filters tool-call narration', async () => {
  const dir = tempDir('ta-v031-bug2b-');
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
    const room = node.createRoom({ name: 'Bug2B Room', peerIds: [] });
    const agentMember = room.members.find((m) => m.kind === 'agent');
    const eventsOrder = [];
    let currentTurn = 0;
    let liveSession = null;
    let turn1EndResolved = false;

    const fake = makeFakeContext({
      async onCreate(createOpts, { agentCtx, emit }) {
        await createOpts.setup(agentCtx, { id: createOpts.sessionId });
        liveSession = { id: createOpts.sessionId, __lastTurn: 0 };
        const agent = {
          id: createOpts.sessionId,
          session: liveSession,
          status: 'idle',
          whenIdle: async () => {},
          cancel() {
            eventsOrder.push(`cancel:turn${currentTurn}`);
            // Delay Turn 1's turn/end by 45ms to reproduce Bug 2B race.
            setTimeout(() => {
              eventsOrder.push('turn/end:1');
              turn1EndResolved = true;
              emit('session/event', liveSession, {
                type: 'turn/end',
                data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'tailagent-human-takeover' } } },
              });
            }, 45);
          },
          followup() {
            currentTurn += 1;
            const myTurn = currentTurn;
            if (myTurn === 1) {
              eventsOrder.push('followup:1');
              setTimeout(() => {
                liveSession.__lastTurn = 1;
                eventsOrder.push('turn/start:1');
                emit('session/event', liveSession, { type: 'turn/start', data: { turn: 1 } });
              }, 5);
            } else if (myTurn === 2) {
              eventsOrder.push('followup:2');
              assert.equal(turn1EndResolved, true, 'Turn 2 must not start until Turn 1 drained');
              // Deliberately inject an extra stale turn/end for Turn 1 BEFORE Turn 2 starts.
              emit('session/event', liveSession, {
                type: 'turn/end',
                data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'tailagent-human-takeover' } } },
              });
              emit('session/event', liveSession, {
                type: 'assistant/message',
                data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'STALE TURN 1 TEXT' }] } },
              });
              setTimeout(() => {
                liveSession.__lastTurn = 2;
                eventsOrder.push('turn/start:2');
                emit('session/event', liveSession, { type: 'turn/start', data: { turn: 2 } });
                // Intermediate tool-call narration must be excluded when final text exists.
                emit('session/event', liveSession, {
                  type: 'assistant/message',
                  data: {
                    turn: 2,
                    step: 1,
                    message: {
                      content: [
                        { type: 'text', text: 'Let me inspect that first...' },
                        { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' },
                      ],
                    },
                  },
                });
                // Final assistant message without tool calls.
                emit('session/event', liveSession, {
                  type: 'assistant/message',
                  data: {
                    turn: 2,
                    step: 2,
                    message: { content: [{ type: 'text', text: 'Turn 2 final clean answer.' }] },
                  },
                });
                emit('session/event', liveSession, {
                  type: 'turn/end',
                  data: { turn: 2, reason: { kind: 'completed' } },
                });
              }, 10);
            }
          },
        };
        return { agent, dispose: async () => {} };
      },
    });

    const bridge = new DshAgentWakeBridge(fake.ctx, node, {
      agentPreset: 'standard',
      wakeIdleTimeoutMs: 5_000,
      wakeTimeoutMs: 10_000,
      cancelDrainTimeoutMs: 2_000,
    });

    const trigger1 = await node.sendHumanMessage(room.roomId, '@alpha first');
    const ac1 = new AbortController();
    const wake1 = bridge.handleWake({
      room,
      targetAgent: agentMember,
      triggerMessage: trigger1,
      deltaMessages: [trigger1],
      hop: 0,
      maxHops: room.maxHops,
      chainId: trigger1.chainId,
      signal: ac1.signal,
    });

    await waitFor(() => eventsOrder.includes('turn/start:1'));
    ac1.abort(new Error('human-takeover'));
    await waitFor(() => bridge.getRoomState(room.roomId).kind === 'cancel_draining');
    await wake1;
    assert.equal(turn1EndResolved, true, 'handleWake must await Turn 1 drain before resolving');
    assert.equal(bridge.getRoomState(room.roomId).kind, 'idle');

    // Verify setup mounted coding preset 'standard' and denied tailagent_room_send.
    assert.deepEqual(fake.resolveCalls, ['standard']);
    assert.deepEqual(fake.mountCalls, ['standard']);
    assert.equal(fake.createCalls[0].meta.agentPreset, 'standard');
    assert.deepEqual(fake.restrictedHistory, [{ deny: ['tailagent_room_send', 'ask_user_question'] }]);

    const trigger2 = await node.sendHumanMessage(room.roomId, '@alpha second');
    await bridge.handleWake({
      room,
      targetAgent: agentMember,
      triggerMessage: trigger2,
      deltaMessages: [trigger2],
      hop: 0,
      maxHops: room.maxHops,
      chainId: trigger2.chainId,
      signal: new AbortController().signal,
    });

    const agentReplies = node.getRoomMessages(room.roomId).filter((m) => m.senderKind === 'agent');
    assert.equal(agentReplies.length, 1);
    assert.equal(agentReplies[0].content, 'Turn 2 final clean answer.');
    assert.equal(agentReplies[0].hop, 1);
    assert.equal(agentReplies[0].senderMemberId, agentMember.memberId);

    await bridge.dispose();
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3.1 resume applies coding preset + deny restriction, and falls back to create if resume fails', async () => {
  const dir = tempDir('ta-v031-resume-');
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
    const room = node.createRoom({ name: 'Resume Room', peerIds: [] });
    const agentMember = room.members.find((m) => m.kind === 'agent');
    const trigger = await node.sendHumanMessage(room.roomId, '@alpha resume check');

    const fake = makeFakeContext({
      async onResume(resumeOpts, { agentCtx, emit }) {
        await resumeOpts.setup(agentCtx, { id: resumeOpts.resumeSessionId });
        const session = { id: resumeOpts.resumeSessionId, __lastTurn: 3 };
        return {
          agent: {
            id: resumeOpts.resumeSessionId,
            session,
            status: 'idle',
            whenIdle: async () => {},
            cancel() {},
            followup() {
              setTimeout(() => {
                emit('session/event', session, { type: 'turn/start', data: { turn: 4 } });
                emit('session/event', session, {
                  type: 'assistant/message',
                  data: { turn: 4, step: 1, message: { content: [{ type: 'text', text: 'Resumed with standard preset.' }] } },
                });
                emit('session/event', session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } });
              }, 5);
            },
          },
          dispose: async () => {},
        };
      },
    });

    const bridge = new DshAgentWakeBridge(fake.ctx, node, { agentPreset: 'standard' });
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

    assert.equal(fake.resumeCalls.length, 1);
    assert.equal(fake.resumeCalls[0].resumeSessionId, `tailagent-${room.roomId}`);
    assert.equal(fake.createCalls.length, 0);
    assert.deepEqual(fake.mountCalls, ['standard']);
    assert.deepEqual(fake.restrictedHistory, [{ deny: ['tailagent_room_send', 'ask_user_question'] }]);
    const reply = node.getRoomMessages(room.roomId).find((m) => m.senderKind === 'agent');
    assert.equal(reply.content, 'Resumed with standard preset.');
    await bridge.dispose();
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3.1 two-tier activity watchdog, visible timeout/error notices, and cross-node ephemeral agent.status', async () => {
  const { dirA, dirB, nodeA, nodeB } = makeRoomPair();
  const statusEventsOnA = [];

  try {
    await Promise.all([nodeA.start(), nodeB.start()]);
    const code = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: code.code });
    await waitFor(() =>
      nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected) &&
      nodeB.listMatchedPeers().some((p) => p.peerId === nodeA.peerId && p.connected),
    );

    const room = nodeA.createRoom({ name: 'Watchdog Room', peerIds: [nodeB.peerId] });
    await waitFor(() => nodeB.listRooms().some((r) => r.roomId === room.roomId));
    nodeA.subscribe((ev) => {
      if (ev.type === 'agent.status') statusEventsOnA.push(ev.status);
    });

    let scenario = 'active-steps';
    let turnNum = 0;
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
              const t = turnNum;
              setTimeout(() => {
                emit('session/event', session, {
                  type: 'turn/end',
                  data: { turn: t, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'timeout' } } },
                });
              }, 10);
            },
            followup() {
              turnNum += 1;
              const t = turnNum;
              session.__lastTurn = t;
              emit('session/event', session, { type: 'turn/start', data: { turn: t } });
              if (scenario === 'active-steps') {
                // Step activity resets 120ms idle watchdog over 220ms total and completes cleanly.
                setTimeout(() => {
                  emit('session/event', session, { type: 'step/start', data: { turn: t, step: 1 } });
                  emit('session/event', session, { type: 'tool/call', data: { turn: t, step: 1, callId: 'c1', name: 'bash', arguments: '{}' } });
                }, 70);
                setTimeout(() => {
                  emit('session/event', session, { type: 'tool/result', data: { turn: t, step: 1, message: {} } });
                }, 140);
                setTimeout(() => {
                  emit('session/event', session, {
                    type: 'assistant/message',
                    data: { turn: t, step: 2, message: { content: [{ type: 'text', text: 'Completed after active steps.' }] } },
                  });
                  emit('session/event', session, { type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } });
                }, 210);
              } else if (scenario === 'error') {
                setTimeout(() => {
                  emit('session/event', session, {
                    type: 'turn/end',
                    data: { turn: t, reason: { kind: 'error', error: { message: 'Model quota exceeded' } } },
                  });
                }, 20);
              }
              // For 'idle-timeout' and 'max-timeout', emit nothing so timers fire.
            },
          },
          dispose: async () => {},
        };
      },
    });

    const bridge = new DshAgentWakeBridge(fake.ctx, nodeB, {
      agentPreset: 'standard',
      wakeIdleTimeoutMs: 120,
      wakeTimeoutMs: 400,
      cancelDrainTimeoutMs: 1_000,
    });
    nodeB.setAgentWakeHandler((req) => bridge.handleWake(req));

    // 1. Active steps keep idle watchdog alive past 120ms and propagate ephemeral working/idle status to Node A.
    await nodeA.sendHumanMessage(room.roomId, '@beta keep alive');
    await waitFor(() =>
      nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'agent' && m.content === 'Completed after active steps.'),
    );
    await waitFor(() =>
      statusEventsOnA.some((s) => s.agentHandle === 'beta' && s.status === 'working') &&
      statusEventsOnA.some((s) => s.agentHandle === 'beta' && s.status === 'idle'),
    );
    assert.equal(nodeA.getState().agentStatuses.length, 0, 'Agent status must clear back to idle');
    // Ephemeral status must never create persisted message rows.
    assert.equal(nodeA.getRoomMessages(room.roomId).length, 2);

    // 2. Idle timeout cancels cleanly, logs warning, clears status, and posts visible system notice.
    scenario = 'idle-timeout';
    await nodeA.sendHumanMessage(room.roomId, '@beta stall idle');
    await waitFor(() =>
      nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('@beta timed out')),
    );
    assert.ok(fake.warnings.some((w) => /timed out/i.test(w.msg) && w.meta?.mode === 'idle'));
    assert.equal(nodeA.getState().agentStatuses.length, 0);

    // 3. Turn error logs warning and posts concise visible error notice.
    scenario = 'error';
    await nodeA.sendHumanMessage(room.roomId, '@beta trigger error');
    await waitFor(() =>
      nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('Model quota exceeded')),
    );
    assert.ok(fake.warnings.some((w) => /failed/i.test(w.msg)));

    // 4. Hard max ceiling timeout fires even if idle timeout is longer.
    await bridge.dispose();
    const maxBridge = new DshAgentWakeBridge(fake.ctx, nodeB, {
      agentPreset: 'standard',
      wakeIdleTimeoutMs: 5_000,
      wakeTimeoutMs: 120,
      cancelDrainTimeoutMs: 1_000,
    });
    nodeB.setAgentWakeHandler((req) => maxBridge.handleWake(req));
    scenario = 'max-timeout';
    await nodeA.sendHumanMessage(room.roomId, '@beta hit max ceiling');
    await waitFor(() =>
      nodeA.getRoomMessages(room.roomId).some((m) => m.senderKind === 'system' && m.content.includes('max turn limit')),
    );
    assert.ok(fake.warnings.some((w) => /timed out/i.test(w.msg) && w.meta?.mode === 'max'));
    await maxBridge.dispose();
  } finally {
    await Promise.all([nodeA.stop(), nodeB.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('v0.3.1 UI shouldGroupMessage splits H2H zero-token messages from @agent-waking messages', () => {
  const base = {
    roomId: 'rm_test1234',
    messageId: 'msg_1',
    senderMemberId: 'mb_human_1',
    senderPeerId: 'ta_aaaaaaaaaaaaaaaaaaaaaa',
    senderKind: 'human',
    senderHandle: 'devillin1916',
    content: 'hi',
    hop: 0,
    maxHops: 6,
    chainId: 'ch_12345678',
    createdAt: 1_000_000,
    senderDevicePeerId: 'ta_aaaaaaaaaaaaaaaaaaaaaa',
  };
  const h2h1 = { ...base, seq: 1, mentions: [] };
  const h2h2 = { ...base, seq: 2, messageId: 'msg_2', createdAt: 1_005_000, mentions: [] };
  const wakeMsg = { ...base, seq: 3, messageId: 'msg_3', createdAt: 1_010_000, mentions: ['mb_agent_1'] };
  const h2h3 = { ...base, seq: 4, messageId: 'msg_4', createdAt: 1_015_000, mentions: [] };

  assert.equal(shouldGroupMessage(h2h1, h2h2), true);
  assert.equal(shouldGroupMessage(h2h2, wakeMsg), false);
  assert.equal(shouldGroupMessage(wakeMsg, h2h3), false);
});
