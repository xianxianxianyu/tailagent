import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  classifyPlaybook,
  LOCAL_WS_FEATURES,
  parseGitWorktreePorcelain,
  PlaybookRegistry,
  TailAgentError,
  TailAgentNode,
  TailAgentStorage,
} from '../../packages/core/lib/index.js';
import {
  DshAgentWakeBridge,
  formatWakePrompt,
  registerTailAgentTools,
} from '../../packages/dsh-plugin/lib/index.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initTempGitRepoWithWorktree(baseDir) {
  const mainRepo = join(baseDir, 'repo-main');
  const wtDir = join(baseDir, 'repo-wt-feat');
  execFileSync('git', ['init', '-b', 'main', mainRepo], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test User'], { stdio: 'pipe' });
  writeFileSync(join(mainRepo, 'README.md'), '# Test Repo\n');
  execFileSync('git', ['-C', mainRepo, 'add', 'README.md'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'feat/sample', wtDir, 'main'], { stdio: 'pipe' });
  return { mainRepo: realpathSync(mainRepo), wtDir: realpathSync(wtDir) };
}

async function waitFor(predicate, label = 'condition', timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out waiting for: ${label}`);
}

test('v0.4.0 SQLite idempotent migration: fresh DB & legacy v0.3.2 DB upgrade 13 -> 20 tables cleanly without data loss', () => {
  const dir = tempDir('ta-v040-migrate-');
  try {
    // 1. Fresh DB
    const freshPath = join(dir, 'fresh.sqlite');
    const fresh = new TailAgentStorage(freshPath);
    const freshTables = fresh.listTableNames();
    const requiredNew = [
      'projects',
      'workspaces',
      'room_workspace_bindings',
      'tasks',
      'task_revisions',
      'hand_sessions',
      'maintenance_audits',
    ];
    for (const tbl of requiredNew) {
      assert.ok(freshTables.includes(tbl), `Fresh DB missing table ${tbl}`);
    }
    assert.equal(freshTables.length, 20, `Expected 20 tables, got ${freshTables.length}: ${freshTables.join(', ')}`);
    fresh.close();

    // 2. Re-opening is idempotent
    const reopened = new TailAgentStorage(freshPath);
    assert.equal(reopened.listTableNames().length, 20);
    reopened.close();

    // 3. Synthetic legacy v0.3.2 DB (13 tables, no node_settings_json column)
    const legacyPath = join(dir, 'legacy.sqlite');
    const raw = new DatabaseSync(legacyPath);
    raw.exec(`
      CREATE TABLE peers (
        peer_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, display_name TEXT NOT NULL,
        agent_handle TEXT NOT NULL, trust_source TEXT NOT NULL, endpoints_json TEXT NOT NULL,
        tailscale_node_id TEXT, tailscale_login TEXT, same_account INTEGER NOT NULL DEFAULT 0,
        matched_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
      );
      CREATE TABLE tombstones (peer_id TEXT PRIMARY KEY, tailscale_node_id TEXT, dismatched_at INTEGER NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE pending_matches (
        peer_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, display_name TEXT NOT NULL,
        agent_handle TEXT NOT NULL, endpoint TEXT NOT NULL, tailscale_node_id TEXT NOT NULL,
        tailscale_login TEXT NOT NULL, same_account INTEGER NOT NULL DEFAULT 0,
        shared_peer INTEGER NOT NULL DEFAULT 0, tombstoned INTEGER NOT NULL DEFAULT 0, requested_at INTEGER NOT NULL
      );
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_peer_id TEXT NOT NULL,
        max_hops INTEGER NOT NULL, next_seq INTEGER NOT NULL DEFAULT 1,
        circuit_broken_chain_id TEXT, guest_agent_policy TEXT NOT NULL DEFAULT 'approve_on_mention',
        closed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE room_members (
        room_id TEXT NOT NULL, member_id TEXT NOT NULL, peer_id TEXT NOT NULL, kind TEXT NOT NULL,
        handle TEXT NOT NULL, display_name TEXT NOT NULL, joined_at INTEGER NOT NULL,
        account_key TEXT, device_peer_ids_json TEXT, is_guest INTEGER NOT NULL DEFAULT 0,
        guest_invite_id TEXT, PRIMARY KEY (room_id, member_id)
      );
      CREATE TABLE messages (
        room_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
        sender_member_id TEXT NOT NULL, sender_peer_id TEXT NOT NULL, sender_kind TEXT NOT NULL,
        sender_handle TEXT NOT NULL, content TEXT NOT NULL, mentions_json TEXT NOT NULL,
        hop INTEGER NOT NULL, max_hops INTEGER NOT NULL, chain_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, sender_device_peer_id TEXT, sender_device_name TEXT,
        trace_json TEXT, PRIMARY KEY (room_id, seq)
      );
      CREATE TABLE agent_cursors (room_id TEXT NOT NULL, agent_member_id TEXT NOT NULL, last_read_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (room_id, agent_member_id));
      CREATE TABLE tailnet_intents (target_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE local_profile (id INTEGER PRIMARY KEY CHECK (id = 1), display_name TEXT NOT NULL, agent_handle TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE room_invites (
        invite_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, code TEXT NOT NULL, room_alias TEXT NOT NULL,
        host_alias TEXT NOT NULL, share_link TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        max_guests INTEGER NOT NULL DEFAULT 1, used_count INTEGER NOT NULL DEFAULT 0, failed_attempts INTEGER NOT NULL DEFAULT 0,
        max_failed_attempts INTEGER NOT NULL DEFAULT 5, history_backfill INTEGER NOT NULL DEFAULT 0,
        guest_agent_policy TEXT NOT NULL DEFAULT 'approve_on_mention', require_knock INTEGER NOT NULL DEFAULT 1, revoked_at INTEGER
      );
      CREATE TABLE room_grants (
        room_id TEXT NOT NULL, peer_id TEXT NOT NULL, role TEXT NOT NULL, public_key TEXT NOT NULL,
        display_name TEXT NOT NULL, agent_handle TEXT NOT NULL, endpoints_json TEXT NOT NULL,
        invite_id TEXT NOT NULL, host_alias TEXT, joined_at INTEGER NOT NULL, joined_seq INTEGER NOT NULL DEFAULT 0,
        history_backfill INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER, revoked_reason TEXT,
        PRIMARY KEY (room_id, peer_id, role)
      );
      CREATE TABLE room_knocks (
        knock_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, invite_id TEXT NOT NULL, guest_peer_id TEXT NOT NULL,
        guest_public_key TEXT NOT NULL, guest_display_name TEXT NOT NULL, guest_agent_handle TEXT NOT NULL,
        guest_endpoints_json TEXT NOT NULL, binding_material TEXT NOT NULL, host_proof TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, resolved_at INTEGER
      );
      CREATE TABLE agent_wake_approvals (
        approval_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, message_id TEXT NOT NULL, message_seq INTEGER NOT NULL,
        guest_peer_id TEXT NOT NULL, guest_display_name TEXT NOT NULL, guest_handle TEXT NOT NULL,
        target_agent_member_id TEXT NOT NULL, target_agent_handle TEXT NOT NULL, prompt_snippet TEXT NOT NULL,
        chain_id TEXT NOT NULL, hop INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL, resolved_at INTEGER
      );
      INSERT INTO local_profile VALUES (1, 'Legacy Mac', 'legacy-mac', 1000);
      INSERT INTO rooms VALUES ('rm_legacy001', 'Legacy Room', 'ta_aaaaaaaaaaaaaaaaaaaaaa', 6, 2, NULL, 'approve_on_mention', NULL, 1000, 1000);
      INSERT INTO room_members VALUES ('rm_legacy001', 'mb_legacy:agent', 'ta_aaaaaaaaaaaaaaaaaaaaaa', 'agent', 'legacy-mac', 'Legacy Mac', 1000, NULL, NULL, 0, NULL);
      INSERT INTO messages VALUES ('rm_legacy001', 1, 'msg_legacy0001', 'mb_legacy:agent', 'ta_aaaaaaaaaaaaaaaaaaaaaa', 'agent', 'legacy-mac', 'preserved hello', '[]', 0, 6, 'ch_legacy001', 1000, NULL, NULL, NULL);
    `);
    raw.close();

    const upgraded = new TailAgentStorage(legacyPath);
    assert.equal(upgraded.listTableNames().length, 20);
    assert.equal(upgraded.getLocalProfile()?.displayName, 'Legacy Mac');
    assert.equal(upgraded.getRoom('rm_legacy001')?.name, 'Legacy Room');
    assert.equal(upgraded.getRoomMessages('rm_legacy001')[0]?.content, 'preserved hello');
    assert.equal(upgraded.getNodeSettings(), undefined);
    upgraded.setNodeSettings(
      {
        defaultWorkspaceRoot: '',
        permissionPreset: 'read-only',
        mouthProvider: 'deepseek-official',
        mouthModel: 'deepseek-chat',
        brainCli: 'agy',
        brainModel: 'gemini-4-neon-high',
        handCli: 'agy',
        handModel: 'gemini-4-neon-high',
      },
      { displayName: 'Legacy Mac', agentHandle: 'legacy-mac' },
      2000,
    );
    assert.equal(upgraded.getNodeSettings()?.permissionPreset, 'read-only');
    assert.equal(upgraded.getLocalProfile()?.displayName, 'Legacy Mac');
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.4.0 partial unique index: blocks 2 active writers on same workspace, allows concurrent read-only tasks on main', async () => {
  const dir = tempDir('ta-v040-locks-');
  const node = new TailAgentNode({
    dataDir: join(dir, 'node'),
    displayName: 'LockNode',
    agentHandle: 'lock-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
  });
  try {
    await node.start();
    const { mainRepo } = initTempGitRepoWithWorktree(dir);
    const room = node.createRoom({ name: 'Locks Room', peerIds: [] });
    const bindings = await node.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });
    const mainWsId = bindings[0].workspaceId;

    // Concurrent read-only tasks on main are allowed.
    const ro1 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'RO 1',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nRead only 1',
      workspaceId: mainWsId,
    });
    const ro2 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'RO 2',
      playbookName: 'quick-research',
      specMarkdown: '## Goal\nRead only 2',
      workspaceId: mainWsId,
    });
    assert.equal(ro1.task.mode, 'read_only');
    assert.equal(ro2.task.mode, 'read_only');
    assert.equal(ro1.task.writeLockHeld, false);
    assert.equal(ro2.task.writeLockHeld, false);

    // Two write tasks can be drafted, but ONLY ONE can hold write_lock_held=1 on the same workspace.
    const w1 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Write 1',
      playbookName: 'feature',
      specMarkdown: '## Goal\nWrite 1',
      workspaceId: mainWsId,
    });
    const w2 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Write 2',
      playbookName: 'bug-fix',
      specMarkdown: '## Goal\nWrite 2',
      workspaceId: mainWsId,
    });
    const locked = node.acquireTaskWriteLock(w1.task.taskId);
    assert.equal(locked.writeLockHeld, true);

    assert.throws(
      () => node.acquireTaskWriteLock(w2.task.taskId),
      (err) => err instanceof TailAgentError && err.code === 'WORKSPACE_WRITE_LOCKED' && err.statusCode === 409,
    );

    // Releasing/cancelling w1 lets w2 acquire the write lock.
    node.cancelTask({ taskId: w1.task.taskId });
    const locked2 = node.acquireTaskWriteLock(w2.task.taskId);
    assert.equal(locked2.writeLockHeld, true);
    node.releaseTaskWriteLock(w2.task.taskId);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.4.0 PlaybookRegistry: parses real moyu CLI JSON, caches, classifies, and degrades gracefully when CLI missing', async () => {
  assert.ok(LOCAL_WS_FEATURES.includes('task-panel'));

  // Degraded mode when binary missing
  const missingReg = new PlaybookRegistry({
    moyuBin: 'definitely-nonexistent-moyu-binary-xyz',
  });
  const missingList = await missingReg.list();
  assert.equal(missingList.available, false);
  assert.equal(missingList.count, 0);
  assert.deepEqual(missingList.playbooks, []);
  assert.ok(missingList.error);
  await assert.rejects(
    () => missingReg.get('investigation'),
    (err) => err instanceof TailAgentError && err.code === 'PLAYBOOK_UNAVAILABLE',
  );

  // Real moyu CLI (if installed in this environment)
  const realReg = new PlaybookRegistry();
  const realList = await realReg.list();
  assert.equal(realList.available, true, `Expected real moyu CLI to be available: ${realList.error ?? ''}`);
  assert.ok(realList.count >= 20, `Expected >=20 playbooks, got ${realList.count}`);
  const invSummary = realList.playbooks.find((p) => p.name === 'investigation');
  assert.ok(invSummary);
  assert.deepEqual(invSummary.classification, {
    mutationMode: 'read-only',
    workspacePolicy: 'reuse-main',
    sessionPolicy: 'reuse-preferred',
  });
  assert.deepEqual(classifyPlaybook('bug-fix'), {
    mutationMode: 'write',
    workspacePolicy: 'two-phase',
    sessionPolicy: 'reuse-preferred',
  });
  assert.deepEqual(classifyPlaybook('shipping'), {
    mutationMode: 'read-only',
    workspacePolicy: 'reuse-main',
    sessionPolicy: 'fresh-blind',
  });

  const detail = await realReg.get('investigation');
  assert.equal(detail.name, 'investigation');
  assert.ok(detail.markdown.length > 50);
  assert.match(detail.fingerprint, /^[0-9a-f]{16}$/);

  const filtered = await realReg.list({ query: 'bug-fix' });
  assert.ok(filtered.playbooks.some((p) => p.name === 'bug-fix'));
  assert.ok(filtered.count < realList.count);
});

test('v0.4.0 Workspace binding (main + worktree), CAS 409 conflicts, confirm validation, and hard GUEST_FORBIDDEN', async () => {
  const dir = tempDir('ta-v040-ws-');
  const nodeHost = new TailAgentNode({
    dataDir: join(dir, 'host'),
    displayName: 'Host',
    agentHandle: 'host-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });
  const nodeGuest = new TailAgentNode({
    dataDir: join(dir, 'guest'),
    displayName: 'Guest',
    agentHandle: 'guest-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
  });

  try {
    await Promise.all([nodeHost.start(), nodeGuest.start()]);
    const { mainRepo, wtDir } = initTempGitRepoWithWorktree(dir);

    const parsedWt = parseGitWorktreePorcelain(
      `worktree ${mainRepo}\nHEAD abcdef\nbranch refs/heads/main\n\nworktree ${wtDir}\nHEAD 123456\nbranch refs/heads/feat/sample\n`,
    );
    assert.equal(parsedWt.length, 2);
    assert.equal(parsedWt[0].branch, 'main');
    assert.equal(parsedWt[1].branch, 'feat/sample');

    const room = nodeHost.createRoom({ name: 'Dev Room', peerIds: [] });

    // Confirm without bound workspace fails with WORKSPACE_REQUIRED.
    const unboundDraft = nodeHost.createTaskDraft({
      roomId: room.roomId,
      title: 'Need WS',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nCheck workspace requirement',
    });
    assert.throws(
      () => nodeHost.confirmTask({ taskId: unboundDraft.task.taskId, expectedRev: 1 }),
      (err) => err instanceof TailAgentError && err.code === 'WORKSPACE_REQUIRED' && err.statusCode === 400,
    );

    // Register & bind main + worktree.
    const afterMain = await nodeHost.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });
    assert.equal(afterMain.length, 1);
    assert.equal(afterMain[0].workspace.kind, 'main');
    assert.equal(afterMain[0].isDefault, true);
    const allWs = nodeHost.listWorkspaces();
    assert.equal(allWs.length, 2, 'Should auto-discover both main and worktree');
    const wtWs = allWs.find((w) => w.kind === 'worktree');
    assert.ok(wtWs);

    const afterWt = await nodeHost.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: wtWs.workspaceId });
    assert.equal(afterWt.length, 2);

    // Revise task with CAS + stale conflict returning 409 + latest revision details.
    const boundTask = nodeHost.createTaskDraft({
      roomId: room.roomId,
      title: 'Audit approvals',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nv1 spec',
    });
    const rev2 = nodeHost.reviseTask({
      taskId: boundTask.task.taskId,
      expectedRev: 1,
      specMarkdown: '## Goal\nv2 spec',
      changeNote: 'Added scope',
    });
    assert.equal(rev2.task.currentRev, 2);
    assert.equal(rev2.revision.rev, 2);

    assert.throws(
      () =>
        nodeHost.reviseTask({
          taskId: boundTask.task.taskId,
          expectedRev: 1,
          specMarkdown: '## Goal\nstale overwrite',
        }),
      (err) =>
        err instanceof TailAgentError &&
        err.code === 'REVISION_CONFLICT' &&
        err.statusCode === 409 &&
        err.details?.currentRev === 2 &&
        err.details?.latestRevision?.specMarkdown === '## Goal\nv2 spec',
    );

    // Confirm rev 2 -> queued.
    const confirmed = nodeHost.confirmTask({ taskId: boundTask.task.taskId, expectedRev: 2 });
    assert.equal(confirmed.status, 'queued');
    assert.equal(confirmed.confirmedRev, 2);

    // Unbind worktree cleanly.
    const afterUnbind = nodeHost.unbindWorkspaceFromRoom({ roomId: room.roomId, workspaceId: wtWs.workspaceId });
    assert.equal(afterUnbind.length, 1);

    // Guest node joins via LAN invite -> MUST get 403 GUEST_FORBIDDEN on both guest and host actorPeerId checks.
    const invite = nodeHost.createRoomInvite({
      roomId: room.roomId,
      ttlSeconds: 120,
      maxGuests: 1,
      requireKnock: false,
    });
    const joined = await nodeGuest.joinLanRoom({ target: invite.shareLink, guestAlias: 'GuestUser' });
    assert.equal(joined.status, 'admitted');
    await waitFor(() => nodeGuest.listRooms().some((r) => r.roomId === room.roomId), 'guest room sync');

    await assert.rejects(
      () => nodeGuest.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo }),
      (err) => err instanceof TailAgentError && err.code === 'GUEST_FORBIDDEN' && err.statusCode === 403,
    );
    assert.throws(
      () =>
        nodeGuest.createTaskDraft({
          roomId: room.roomId,
          title: 'Guest hack',
          playbookName: 'feature',
          specMarkdown: '## Goal\nEvil',
        }),
      (err) => err instanceof TailAgentError && err.code === 'GUEST_FORBIDDEN' && err.statusCode === 403,
    );
    assert.throws(
      () => nodeHost.createTaskDraft({
        roomId: room.roomId,
        title: 'Guest actor on host',
        playbookName: 'feature',
        specMarkdown: '## Goal\nBlocked',
        actorPeerId: nodeGuest.peerId,
      }),
      (err) => err instanceof TailAgentError && err.code === 'GUEST_FORBIDDEN' && err.statusCode === 403,
    );

    // Node settings persist and NEVER leak defaultWorkspaceRoot in getSelfInfo() or /hello.
    const updatedSettings = nodeHost.updateNodeSettings({
      defaultWorkspaceRoot: mainRepo,
      permissionPreset: 'read-only',
      mouthModel: 'deepseek-chat',
    });
    assert.equal(updatedSettings.defaultWorkspaceRoot, mainRepo);
    assert.equal(JSON.stringify(nodeHost.getSelfInfo()).includes(mainRepo), false);
    const helloText = await (await fetch(`http://127.0.0.1:${nodeHost.peerPort}/tailagent-peer/hello`)).text();
    assert.equal(helloText.includes(mainRepo), false);
  } finally {
    await Promise.all([nodeHost.stop(), nodeGuest.stop()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.4.0 Mouth tools & session-level fast-model selection (no global agentDefaultModel mutation)', async () => {
  const dir = tempDir('ta-v040-mouth-');
  const node = new TailAgentNode({
    dataDir: join(dir, 'node'),
    displayName: 'MouthNode',
    agentHandle: 'mouth-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    defaultNodeSettings: {
      mouthProvider: 'deepseek-official',
      mouthModel: 'deepseek-chat',
    },
  });
  try {
    await node.start();
    const { mainRepo } = initTempGitRepoWithWorktree(dir);
    const room = node.createRoom({ name: 'Mouth Room', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });

    const tools = new Map();
    const listeners = new Map();
    let globalDefault = { provider: 'deepseek-official', model: 'deepseek-reasoner' };
    const createOptsSeen = [];
    const modelSelectCalls = [];
    const fakeCtx = {
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      tools: {
        register(def) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      on(ev, fn) {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
        return () => {};
      },
      get(name) {
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ ...globalDefault }) };
        }
        if (name === 'llm') {
          return {
            listProviders: () => [{ id: 'deepseek-official' }],
            listModels: async () => [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
          };
        }
        return undefined;
      },
      agents: {
        turnBoundaryOf: () => ({ lastTurn: 0 }),
        async resume() { throw new Error('not found'); },
        async create(opts) {
          createOptsSeen.push(opts);
          const session = { id: opts.sessionId, __lastTurn: 0 };
          let currentModel = { provider: globalDefault.provider, model: globalDefault.model };
          return {
            agent: {
              id: opts.sessionId,
              session,
              status: 'idle',
              model: {
                current: () => currentModel,
                select: (next) => {
                  modelSelectCalls.push(next);
                  currentModel = next;
                },
              },
              whenIdle: async () => {},
              cancel() {},
              followup() {
                setTimeout(() => {
                  for (const fn of listeners.get('session/event') ?? []) {
                    fn(session, { type: 'turn/start', data: { turn: 1 } });
                    fn(session, {
                      type: 'assistant/message',
                      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Drafted rev 1.' }] } },
                    });
                    fn(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
                  }
                }, 5);
              },
            },
            dispose: async () => {},
          };
        },
      },
    };

    const disposeTools = registerTailAgentTools(fakeCtx, node);
    for (const toolName of [
      'tailagent_playbook_list',
      'tailagent_playbook_get',
      'tailagent_workspace_list',
      'tailagent_task_draft',
      'tailagent_task_revise',
      'tailagent_task_dispatch',
    ]) {
      assert.ok(tools.has(toolName), `Missing Mouth tool ${toolName}`);
    }

    const wsList = await tools.get('tailagent_workspace_list').execute({ roomId: room.roomId });
    assert.equal(wsList.roomWorkspaces.length, 1);

    const drafted = await tools.get('tailagent_task_draft').execute({
      roomId: room.roomId,
      title: 'Mouth Drafted Task',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nInvestigate routing',
    });
    assert.equal(drafted.task.currentRev, 1);
    assert.equal(drafted.revisions[0].authorKind, 'mouth');

    // Dispatch BEFORE human confirm must fail with TASK_NOT_CONFIRMED.
    await assert.rejects(
      () => tools.get('tailagent_task_dispatch').execute({ taskId: drafted.task.taskId }),
      (err) => err.code === 'TASK_NOT_CONFIRMED',
    );

    const revised = await tools.get('tailagent_task_revise').execute({
      taskId: drafted.task.taskId,
      expectedRev: 1,
      specMarkdown: '## Goal\nInvestigate routing and approvals',
      changeNote: 'Added approvals scope',
    });
    assert.equal(revised.task.currentRev, 2);

    // Human confirms rev 2 -> dispatch tool now accepts cleanly.
    node.confirmTask({ taskId: drafted.task.taskId, expectedRev: 2 });
    const dispatched = await tools.get('tailagent_task_dispatch').execute({ taskId: drafted.task.taskId });
    assert.equal(dispatched.status, 'queued');

    // Verify WakeBridge applies Mouth fast model at session level WITHOUT mutating global default.
    const bridge = new DshAgentWakeBridge(fakeCtx, node);
    const trigger = await node.sendHumanMessage(room.roomId, '@mouth-node draft a task');
    await bridge.handleWake({
      room,
      targetAgent: room.members.find((m) => m.kind === 'agent'),
      triggerMessage: trigger,
      deltaMessages: [trigger],
      hop: 0,
      maxHops: room.maxHops,
      chainId: trigger.chainId,
      signal: new AbortController().signal,
    });
    assert.equal(createOptsSeen[0].agentOptions.model, 'deepseek-chat');
    assert.equal(modelSelectCalls[0].model, 'deepseek-chat');
    assert.equal(globalDefault.model, 'deepseek-reasoner', 'Global agentDefaultModel must NOT be mutated');

    // formatWakePrompt includes bound workspace context & two-stage drafting rule.
    const prompt = formatWakePrompt(
      {
        room,
        targetAgent: room.members.find((m) => m.kind === 'agent'),
        triggerMessage: trigger,
        deltaMessages: [trigger],
        hop: 0,
        maxHops: room.maxHops,
        chainId: trigger.chainId,
        signal: new AbortController().signal,
      },
      {
        boundWorkspaces: wsList.roomWorkspaces.map((b) => ({
          workspaceId: b.workspaceId,
          projectName: b.projectName,
          kind: b.workspace.kind,
          branch: b.workspace.branch,
          isDefault: b.isDefault,
        })),
      },
    );
    assert.match(prompt, /Bound local workspaces in this room:/);
    assert.match(prompt, /tailagent_task_draft/);
    assert.match(prompt, /WITHOUT fabricating/i);

    await bridge.dispose();
    disposeTools();
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
