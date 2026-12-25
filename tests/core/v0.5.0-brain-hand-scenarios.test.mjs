import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  TailAgentError,
  TailAgentNode,
  TailAgentStorage,
} from '../../packages/core/lib/index.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(baseDir) {
  const mainRepo = join(baseDir, 'repo');
  execFileSync('git', ['init', '-b', 'main', mainRepo], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test User'], { stdio: 'pipe' });
  writeFileSync(join(mainRepo, 'app.txt'), 'baseline\n');
  execFileSync('git', ['-C', mainRepo, 'add', 'app.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init'], { stdio: 'pipe' });
  return realpathSync(mainRepo);
}

async function waitFor(predicate, label = 'condition', timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out waiting for: ${label}`);
}

function makeFakePreflight(fn) {
  return {
    async plan(input) {
      const plan = await fn(input);
      return { plan, fallbackUsed: false };
    },
  };
}

test('Scenario 1 (investigation): runs on main (0 worktrees), allows concurrent read-only tasks, resumes warm hand_session', async () => {
  const dir = tempDir('ta-v050-s1-');
  const mainRepo = initGitRepo(dir);
  const handCalls = [];
  let activeConcurrent = 0;
  let maxConcurrent = 0;
  let convSeq = 0;

  const fakeHand = {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      activeConcurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
      handCalls.push({
        taskId: spec.taskId,
        cwd: spec.workspacePath,
        mode: spec.mode,
        sandbox: spec.sandbox,
        externalConvId: spec.externalConvId ?? null,
        prompt: spec.prompt,
      });
      const convId = spec.externalConvId ?? `conv-ro-${++convSeq}`;
      onEvent({ kind: 'init', externalConvId: convId, pid: process.pid, model: spec.model, cwd: spec.workspacePath });
      await new Promise((r) => setTimeout(r, 60));
      activeConcurrent -= 1;
      onEvent({ kind: 'result', status: 'SUCCESS', response: `RO OK (${convId})`, numTurns: spec.externalConvId ? 2 : 1 });
      return {
        status: 'completed',
        externalConvId: convId,
        replyText: `RO OK (${convId})`,
        exitCode: 0,
        durationMs: 60,
      };
    },
    async stop() {},
  };

  const node = new TailAgentNode({
    dataDir: join(dir, 'node'),
    displayName: 'Mac',
    agentHandle: 'mac',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
    handRunner: fakeHand,
    brainPreflightRunner: makeFakePreflight((input) => {
      const warm = input.candidateSessions.find((s) => s.role === 'reader' && s.externalConvId && s.status === 'idle');
      return {
        workspaceDecision: 'create-worktree', // Control shell MUST override to reuse-main!
        sessionDecision: warm ? 'reuse-session' : 'new-session',
        targetHandSessionId: warm?.handSessionId ?? null,
        executionBrief: `Investigate: ${input.task.title}`,
        reasoning: 'Read-only test',
      };
    }),
  });

  try {
    await node.start();
    const room = node.createRoom({ name: 'Investigate', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });

    const t1 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Audit auth flow',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nRead auth flow',
    });
    const t2 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Compare ACP',
      playbookName: 'quick-research',
      specMarkdown: '## Goal\nCompare ACP callbacks',
    });
    node.confirmTask({ taskId: t1.task.taskId, expectedRev: 1 });
    node.confirmTask({ taskId: t2.task.taskId, expectedRev: 1 });

    // Run both concurrently on main!
    const [r1, r2] = await Promise.all([node.runTask(t1.task.taskId), node.runTask(t2.task.taskId)]);
    assert.equal(r1.status, 'completed');
    assert.equal(r2.status, 'completed');
    assert.equal(maxConcurrent, 2, 'Two read-only tasks must run concurrently on main');
    assert.equal(node.listWorkspaces().length, 1, 'No git worktree should be created for read-only tasks');
    assert.ok(handCalls.every((c) => c.cwd === mainRepo && c.mode === 'plan' && c.sandbox === true));

    const firstSession = node.listHandSessions()[0];
    assert.ok(firstSession?.externalConvId);

    // Follow-up investigation reuses the warm hand_session via --resume!
    const t3 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Follow-up auth detail',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nDrill deeper into auth',
    });
    node.confirmTask({ taskId: t3.task.taskId, expectedRev: 1 });
    const r3 = await node.runTask(t3.task.taskId);
    assert.equal(r3.status, 'completed');
    assert.equal(handCalls.at(-1).externalConvId, firstSession.externalConvId, 'Follow-up should --resume warm reader convId');
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 2 (bug-fix): two-phase transition from read-only repro on main to isolated fix/<slug> worktree', async () => {
  const dir = tempDir('ta-v050-s2-');
  const mainRepo = initGitRepo(dir);
  const calls = [];

  const fakeHand = {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      calls.push({ cwd: spec.workspacePath, mode: spec.mode, sandbox: spec.sandbox, prompt: spec.prompt });
      const convId = `conv-bug-${calls.length}`;
      onEvent({ kind: 'init', externalConvId: convId, pid: process.pid, model: spec.model, cwd: spec.workspacePath });
      if (calls.length === 2) {
        // Phase 2 runs in isolated fix/<slug> worktree — mutate a file there!
        writeFileSync(join(spec.workspacePath, 'app.txt'), 'fixed-in-worktree\n');
      }
      return {
        status: 'completed',
        externalConvId: convId,
        replyText: calls.length === 1 ? 'Root cause found on main' : 'Applied fix in isolated worktree',
        exitCode: 0,
        durationMs: 10,
      };
    },
    async stop() {},
  };

  const node = new TailAgentNode({
    dataDir: join(dir, 'node'),
    displayName: 'Mac',
    agentHandle: 'mac',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
    handRunner: fakeHand,
    brainPreflightRunner: makeFakePreflight((input) => ({
      workspaceDecision: 'reuse-main',
      sessionDecision: 'new-session',
      branchSlug: 'stop-stale-cot',
      executionBrief: `Reproduce and fix: ${input.task.title}`,
      reasoning: 'Two-phase bug-fix',
    })),
  });

  try {
    await node.start();
    const room = node.createRoom({ name: 'Bugfix', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });

    const draft = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Fix stale CoT after Stop',
      playbookName: 'bug-fix',
      specMarkdown: '## Goal\nRepro and fix stale CoT',
    });
    node.confirmTask({ taskId: draft.task.taskId, expectedRev: 1 });
    const done = await node.runTask(draft.task.taskId);

    assert.equal(done.status, 'completed');
    assert.equal(calls.length, 2, 'Two-phase bug-fix must execute Phase 1 repro + Phase 2 fix');
    assert.equal(calls[0].cwd, mainRepo);
    assert.equal(calls[0].mode, 'plan');
    assert.equal(calls[0].sandbox, true);
    assert.notEqual(calls[1].cwd, mainRepo);
    assert.equal(calls[1].mode, 'auto');

    // Main repo MUST remain completely untouched!
    const mainContent = execFileSync('git', ['-C', mainRepo, 'show', 'HEAD:app.txt'], { encoding: 'utf8' });
    assert.equal(mainContent, 'baseline\n');
    assert.equal(execFileSync('git', ['-C', mainRepo, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');

    // Worktree exists on fix/* branch and holds the fix!
    const wt = node.listWorkspaces().find((w) => w.kind === 'worktree');
    assert.ok(wt, 'Expected isolated fix worktree to be registered');
    assert.match(wt.branch ?? '', /^fix\/stop-stale-cot-/);
    assert.equal(wt.isDirty, true);
    assert.equal(existsSync(wt.path), true);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 3 (feature + rev 2 follow-up) & Blind-Review Hard Gate & Single-Writer Lock Conflict', async () => {
  const dir = tempDir('ta-v050-s3-');
  const mainRepo = initGitRepo(dir);
  const calls = [];
  let releaseSlowTurn = null;

  const fakeHand = {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      calls.push({
        taskId: spec.taskId,
        cwd: spec.workspacePath,
        mode: spec.mode,
        externalConvId: spec.externalConvId ?? null,
        prompt: spec.prompt,
      });
      const convId = spec.externalConvId ?? `conv-feat-${calls.length}`;
      onEvent({ kind: 'init', externalConvId: convId, pid: process.pid, model: spec.model, cwd: spec.workspacePath });
      if (spec.prompt.includes('HOLD_LOCK')) {
        await new Promise((resolve) => {
          releaseSlowTurn = resolve;
          spec.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      if (spec.signal.aborted) {
        return { status: 'stopped', externalConvId: convId, replyText: '', exitCode: 143, durationMs: 20 };
      }
      return {
        status: 'completed',
        externalConvId: convId,
        replyText: `Feature turn done (${convId})`,
        exitCode: 0,
        durationMs: 15,
      };
    },
    async stop() {
      releaseSlowTurn?.();
    },
  };

  const node = new TailAgentNode({
    dataDir: join(dir, 'node'),
    displayName: 'Mac',
    agentHandle: 'mac',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
    handRunner: fakeHand,
    brainPreflightRunner: makeFakePreflight((input) => ({
      workspaceDecision: input.workspace.kind === 'worktree' ? 'reuse-worktree' : 'create-worktree',
      // Deliberately suggest reusing author session even for blind review to prove Control Shell blocks it!
      sessionDecision: 'reuse-session',
      targetHandSessionId: input.candidateSessions[0]?.handSessionId ?? null,
      branchSlug: 'workspace-selector',
      executionBrief: input.revision.specMarkdown,
      reasoning: 'Feature / blind-review test',
    })),
  });

  try {
    await node.start();
    const room = node.createRoom({ name: 'Feature Room', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });

    // Rev 1: creates feat/<slug> worktree + fresh hand_session.
    const f1 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Add workspace selector',
      playbookName: 'feature',
      specMarkdown: '## Goal\nImplement rev 1 selector',
    });
    node.confirmTask({ taskId: f1.task.taskId, expectedRev: 1 });
    const done1 = await node.runTask(f1.task.taskId);
    assert.equal(done1.status, 'completed');
    const wtId = done1.workspaceId;
    const hs1Id = done1.activeHandSessionId;
    assert.ok(wtId && hs1Id);
    const wt = node.listWorkspaces().find((w) => w.workspaceId === wtId);
    assert.match(wt?.branch ?? '', /^feat\/workspace-selector-/);
    assert.equal(calls[0].externalConvId, null);

    const hs1 = node.listHandSessions(wtId).find((s) => s.handSessionId === hs1Id);
    assert.ok(hs1?.externalConvId);

    // Rev 2 follow-up: reuses SAME worktree AND calls --resume <externalConvId>!
    node.reviseTask({
      taskId: f1.task.taskId,
      expectedRev: 1,
      specMarkdown: '## Goal\nUpdate selector styling\nHOLD_LOCK',
      changeNote: 'Follow-up styling tweak',
    });
    node.confirmTask({ taskId: f1.task.taskId, expectedRev: 2 });

    const rev2Promise = node.runTask(f1.task.taskId);
    await waitFor(() => calls.length === 2, 'rev 2 started and holds write lock');
    assert.equal(calls[1].cwd, wt.path, 'rev 2 must reuse SAME feat worktree');
    assert.equal(calls[1].externalConvId, hs1.externalConvId, 'rev 2 must --resume SAME hand session');

    // Concurrent conflicting write task on the SAME worktree MUST be blocked by single-writer lease!
    const conflictTask = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Conflicting write on same wt',
      playbookName: 'feature',
      specMarkdown: '## Goal\nTry double write',
      workspaceId: wtId,
    });
    node.confirmTask({ taskId: conflictTask.task.taskId, expectedRev: 1 });
    const conflictResult = await node.runTask(conflictTask.task.taskId);
    assert.equal(conflictResult.status, 'failed');
    assert.match(conflictResult.errorMessage ?? '', /already has an active write task/i);

    // Release rev 2 cleanly.
    releaseSlowTurn?.();
    const done2 = await rev2Promise;
    assert.equal(done2.status, 'completed');

    // Blind-Review Hard Gate: shipping / verify_only MUST NEVER reuse author hand session!
    const reviewTask = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Independent review',
      playbookName: 'shipping',
      specMarkdown: '## Goal\nBlind review the worktree PR',
    });
    assert.equal(reviewTask.task.mode, 'verify_only');
    node.confirmTask({ taskId: reviewTask.task.taskId, expectedRev: 1 });
    const reviewDone = await node.runTask(reviewTask.task.taskId);
    assert.equal(reviewDone.status, 'completed');
    assert.notEqual(reviewDone.activeHandSessionId, hs1Id, 'Blind review must force a brand-new HandSession');
    assert.equal(calls.at(-1).externalConvId, null, 'Blind review must NOT pass --resume');
    assert.equal(calls.at(-1).mode, 'plan', 'Blind review must run read-only in plan mode');
  } finally {
    releaseSlowTurn?.();
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.5.0 Stale crash recovery, Stop, and Guest Hard Gate', async () => {
  const dir = tempDir('ta-v050-recov-');
  const mainRepo = initGitRepo(dir);
  const dataDir = join(dir, 'node');

  let node = new TailAgentNode({
    dataDir,
    displayName: 'Host',
    agentHandle: 'host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
  });

  let wsId;
  let crashedTaskId;
  let crashedHsId;
  try {
    await node.start();
    const room = node.createRoom({ name: 'Recovery Room', peerIds: [] });
    const bindings = await node.bindWorkspaceToRoom({ roomId: room.roomId, path: mainRepo });
    wsId = bindings[0].workspaceId;
    const draft = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Crashed write task',
      playbookName: 'feature',
      specMarkdown: '## Goal\nSimulate crash',
      workspaceId: wsId,
    });
    crashedTaskId = draft.task.taskId;
    node.confirmTask({ taskId: crashedTaskId, expectedRev: 1 });
    await node.stop();

    // Inject stale running session with dead PID 999999 + active write lock in SQLite directly.
    const storage = new TailAgentStorage(join(dataDir, 'tailagent.sqlite'));
    const hs = storage.assets.upsertHandSession({
      peerId: node.peerId,
      workspaceId: wsId,
      taskId: crashedTaskId,
      runnerKind: 'agy',
      externalConvId: 'conv-survives-crash',
      role: 'writer',
      model: 'gemini-4-neon-high',
      status: 'running',
      pid: 999999,
      lastHeartbeatAt: Date.now() - 10_000,
      createdAt: Date.now() - 10_000,
    });
    crashedHsId = hs.handSessionId;
    storage.assets.updateTaskExecutionState(crashedTaskId, {
      status: 'running',
      writeLockHeld: true,
      activeHandSessionId: crashedHsId,
      updatedAt: Date.now() - 10_000,
    });
    storage.close();

    // Restart node -> startup recovery MUST free the lock and keep externalConvId resumable!
    let stopResolved = false;
    node = new TailAgentNode({
      dataDir,
      displayName: 'Host',
      agentHandle: 'host',
      peerHost: '127.0.0.1',
      peerPort: 0,
      enableMdns: false,
      enableTailnet: false,
      brainAutoDispatch: false,
      handRunner: {
        kind: 'agy',
        async runTurn(spec, onEvent) {
          onEvent({ kind: 'init', externalConvId: 'conv-stop-test', pid: process.pid, model: spec.model });
          await new Promise((resolve) => {
            spec.signal.addEventListener('abort', () => {
              stopResolved = true;
              resolve();
            }, { once: true });
          });
          return { status: 'stopped', externalConvId: 'conv-stop-test', replyText: '', exitCode: 143, durationMs: 10 };
        },
        async stop() {},
      },
      brainPreflightRunner: makeFakePreflight((input) => ({
        workspaceDecision: 'reuse-main',
        sessionDecision: 'new-session',
        executionBrief: input.revision.specMarkdown,
        reasoning: 'stop test',
      })),
    });
    await node.start();

    const recoveredTask = node.getTaskDetail(crashedTaskId).task;
    assert.equal(recoveredTask.status, 'stopped');
    assert.equal(recoveredTask.writeLockHeld, false);

    const recoveredSession = node.listHandSessions(wsId).find((s) => s.handSessionId === crashedHsId);
    assert.equal(recoveredSession?.status, 'idle');
    assert.equal(recoveredSession?.pid, null);
    assert.equal(recoveredSession?.externalConvId, 'conv-survives-crash');

    // Manual Stop test: start a slow task and stop via stopAgentTurn({ roomId }).
    const slow = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Slow stop test',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nRun until stopped',
      workspaceId: wsId,
    });
    node.confirmTask({ taskId: slow.task.taskId, expectedRev: 1 });
    const runPromise = node.runTask(slow.task.taskId);
    await waitFor(() => node.getTaskDetail(slow.task.taskId).task.status === 'running', 'slow task running');

    const stopRes = await node.stopAgentTurn({ roomId: room.roomId });
    assert.equal(stopRes.stopped, true);
    const stoppedTask = await runPromise;
    assert.equal(stoppedTask.status, 'stopped');
    assert.equal(stoppedTask.writeLockHeld, false);
    assert.equal(stopResolved, true);
    assert.equal(node.getState().agentStatuses.length, 0, 'CoT status must clear to idle on stop');

    // Guest Hard Gate: guest peer cannot call runTask or stopTask!
    const guestNode = new TailAgentNode({
      dataDir: join(dir, 'guest'),
      displayName: 'Guest',
      agentHandle: 'guest',
      peerHost: '127.0.0.1',
      peerPort: 0,
      advertisedHosts: ['127.0.0.1'],
      enableMdns: false,
      enableTailnet: false,
    });
    try {
      await guestNode.start();
      const inv = node.createRoomInvite({ roomId: room.roomId, ttlSeconds: 60, maxGuests: 1, requireKnock: false });
      await guestNode.joinLanRoom({ target: inv.shareLink, guestAlias: 'G' });
      await waitFor(() => guestNode.listRooms().some((r) => r.roomId === room.roomId), 'guest room sync');
      await assert.rejects(
        () => guestNode.runTask(crashedTaskId),
        (err) => err instanceof TailAgentError && err.code === 'TASK_NOT_FOUND',
      );
      assert.throws(
        () => node.confirmTask({ taskId: crashedTaskId, expectedRev: 1, actorPeerId: guestNode.peerId }),
        (err) => err instanceof TailAgentError && err.code === 'GUEST_FORBIDDEN' && err.statusCode === 403,
      );
    } finally {
      await guestNode.stop();
    }
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
