import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyPlanMarkerDirectives,
  deriveFallbackStatusSummaryFromHandEvent,
  parsePlanMarkersFromText,
  parseWsFrame,
  stripPlanMarkerLines,
  TailAgentNode,
  TailAgentStorage,
} from '../../packages/core/lib/index.js';
import {
  bucketTasksForBoard,
  DEFAULT_STALE_THRESHOLD_MS,
  formatCompactRelativeAge,
  formatTaskFreshness,
} from '../../packages/dsh-plugin/src/shared/task-board.ts';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(baseDir) {
  const mainRepo = join(baseDir, 'repo');
  execFileSync('git', ['init', '-b', 'main', mainRepo], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test User'], { stdio: 'pipe' });
  writeFileSync(join(mainRepo, 'README.md'), '# Test Repo\n');
  execFileSync('git', ['-C', mainRepo, 'add', 'README.md'], { stdio: 'pipe' });
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init'], { stdio: 'pipe' });
  return realpathSync(mainRepo);
}

test('v0.8.0 SQLite migration adds status_summary & last_activity_at idempotently to v0.7.0 DB', () => {
  const dir = tempDir('ta-v080-mig-');
  const dbPath = join(dir, 'tailagent.sqlite');
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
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
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        parent_task_id TEXT,
        depends_on_task_id TEXT,
        review_of_task_id TEXT,
        owner_peer_id TEXT NOT NULL,
        target_peer_id TEXT,
        remote_task_id TEXT,
        playbook_name TEXT NOT NULL,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        current_rev INTEGER NOT NULL DEFAULT 1,
        confirmed_rev INTEGER,
        workspace_id TEXT,
        write_lock_held INTEGER NOT NULL DEFAULT 0,
        active_hand_session_id TEXT,
        author_hand_session_id TEXT,
        author_external_conv_id TEXT,
        pr_number INTEGER,
        head_sha TEXT,
        verdict_sha TEXT,
        patch_id TEXT,
        verdict TEXT,
        review_verdict TEXT,
        blind_review_verified INTEGER NOT NULL DEFAULT 0,
        verifier_peer_id TEXT,
        verifier_hand_session_id TEXT,
        verifier_external_conv_id TEXT,
        needs_reverify INTEGER NOT NULL DEFAULT 0,
        base_branch TEXT,
        merge_commit_sha TEXT,
        merge_conflict_files_json TEXT,
        merge_retry_count INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        error_message TEXT,
        plan_steps_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    rawDb.prepare(`
      INSERT INTO rooms VALUES ('rm_v070mig1234', 'Legacy v0.7.0 Room', 'ta_12345678901234567890', 6, 1, NULL, 100, 100)
    `).run();
    rawDb.prepare(`
      INSERT INTO tasks (task_id, room_id, owner_peer_id, playbook_name, mode, title, status, current_rev, plan_steps_json, created_at, updated_at)
      VALUES ('tsk_v070mig123', 'rm_v070mig1234', 'ta_12345678901234567890', 'feature', 'write', 'v0.7.0 Task', 'running', 1, '[]', 1000, 5555)
    `).run();
    rawDb.close();

    // First open upgrades schema.
    const s1 = new TailAgentStorage(dbPath);
    const t1 = s1.assets.getTask('tsk_v070mig123');
    assert.ok(t1);
    assert.equal(t1.statusSummary, null);
    assert.equal(t1.lastActivityAt, 5555, 'Legacy row lastActivityAt must default to updated_at');
    s1.close();

    // Second open verifies idempotency and persists explicit updates.
    const s2 = new TailAgentStorage(dbPath);
    const updated = s2.assets.updateTaskExecutionState('tsk_v070mig123', {
      statusSummary: 'Writing the page; 10 of 11 tests passed',
      lastActivityAt: 7777,
      updatedAt: 7777,
    });
    assert.equal(updated.statusSummary, 'Writing the page; 10 of 11 tests passed');
    assert.equal(updated.lastActivityAt, 7777);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.8.0 builder self-update markers ([TAILAGENT_STATUS] & summary=...) parse, apply, and strip cleanly', () => {
  const directives = parsePlanMarkersFromText([
    'Progress note',
    '[TAILAGENT_STATUS summary="Checking AltGr typing in Chromium"]',
    '[TAILAGENT_PLAN_STEP id=step_1 status=in_progress summary="Running recovery test" evidence="Started harness"]',
    '[TAILAGENT_PLAN_STEP id=step_2 status=in_progress]',
    '[TAILAGENT_PLAN_ADD title="Report edge cases" status=pending summary="Added reporting checkpoint"]',
  ].join('\n'));
  assert.equal(directives.length, 4);
  assert.equal(directives[0].kind, 'status');
  assert.equal(directives[1].kind, 'step');
  assert.equal(directives[1].summary, 'Running recovery test');
  assert.equal(directives[3].kind, 'add');
  assert.equal(directives[3].summary, 'Added reporting checkpoint');

  const applied = applyPlanMarkerDirectives(
    [
      { id: 'step_1', title: 'Lost-report recovery test', status: 'pending', updatedAt: 10 },
      { id: 'step_2', title: "The app's page", status: 'pending', updatedAt: 10 },
    ],
    directives,
    2000,
  );
  assert.equal(applied.changed, true);
  assert.equal(applied.summaryChanged, true);
  assert.equal(applied.statusSummary, 'Added reporting checkpoint');
  // Multiple simultaneous in_progress steps preserved cleanly.
  assert.equal(applied.steps.filter((s) => s.status === 'in_progress').length, 2);
  assert.equal(applied.steps[2].addedDynamically, true);

  const stripped = stripPlanMarkerLines([
    'Intro line',
    '[TAILAGENT_STATUS summary="Temp headline"]',
    '[TAILAGENT_PLAN_STEP id=step_1 status=done summary="Done step"]',
    'Final summary',
  ].join('\n'));
  assert.equal(stripped, 'Intro line\nFinal summary');
});

test('v0.8.0 BrainScheduler supports builder self-updates AND automatic fallback heartbeats without clobbering', async () => {
  const dir = tempDir('ta-v080-sched-');
  const mainRepo = initGitRepo(dir);
  let clock = 10_000;
  const taskEvents = [];

  // Hand 1: emits NO markers — relies purely on automatic fallback heartbeat.
  let handMode = 'silent';
  const fakeHand = {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      onEvent({ kind: 'init', externalConvId: `conv-${handMode}`, pid: null, model: 'mock', cwd: spec.workspacePath });
      if (handMode === 'silent') {
        clock += 5_000;
        onEvent({ kind: 'tool_call', stepIndex: 1, toolName: 'bash', detail: 'pnpm run test' });
        clock += 5_000;
        onEvent({ kind: 'tool_result', stepIndex: 1, toolName: 'bash', ok: true, durationMs: 220 });
        clock += 5_000;
        onEvent({
          kind: 'tool_result',
          stepIndex: 2,
          toolName: 'bash',
          ok: false,
          permissionDenied: true,
          errorMessage: 'rm -rf dist',
        });
        return {
          status: 'completed',
          externalConvId: 'conv-silent',
          replyText: 'Completed silent heartbeat verification.',
          exitCode: 0,
          durationMs: 100,
        };
      }
      // Hand 2: emits explicit [TAILAGENT_STATUS] + step summary — subsequent generic tool_result must NOT clobber it!
      assert.ok(spec.prompt.includes('TAILAGENT_STATUS'), 'Hand brief must teach TAILAGENT_STATUS marker');
      clock += 3_000;
      onEvent({
        kind: 'text_delta',
        stepIndex: 1,
        text: '[TAILAGENT_STATUS summary="Writing the page; 10 of 11 end-to-end tests passed"]\n',
      });
      clock += 3_000;
      onEvent({
        kind: 'text_delta',
        stepIndex: 2,
        text: '[TAILAGENT_PLAN_STEP id=step_1 status=in_progress]\n[TAILAGENT_PLAN_STEP id=step_2 status=in_progress]\n',
      });
      clock += 3_000;
      onEvent({ kind: 'tool_result', stepIndex: 3, toolName: 'bash', ok: true });
      clock += 3_000;
      onEvent({ kind: 'thinking', durationMs: 500 });
      const reply = [
        '[TAILAGENT_STATUS summary="Writing the page; 10 of 11 end-to-end tests passed"]',
        '[TAILAGENT_PLAN_STEP id=step_1 status=in_progress]',
        '[TAILAGENT_PLAN_STEP id=step_2 status=in_progress]',
        'Builder updated its own card.',
      ].join('\n');
      return {
        status: 'completed',
        externalConvId: 'conv-explicit',
        replyText: reply,
        exitCode: 0,
        durationMs: 100,
      };
    },
    async stop() {},
  };

  // Pure helper assertions.
  assert.deepEqual(
    deriveFallbackStatusSummaryFromHandEvent({ kind: 'tool_call', stepIndex: 1, toolName: 'bash', detail: 'pnpm test' }),
    { summary: 'Running bash: pnpm test', urgent: false },
  );
  assert.deepEqual(
    deriveFallbackStatusSummaryFromHandEvent({
      kind: 'tool_result',
      stepIndex: 1,
      toolName: 'bash',
      ok: false,
      permissionDenied: true,
      errorMessage: 'needs escalation',
    }),
    { summary: 'Waiting for host approval: bash (needs escalation)', urgent: true },
  );
  assert.deepEqual(
    deriveFallbackStatusSummaryFromHandEvent({ kind: 'notice', title: 'Permission required', detail: 'rm -rf tmp' }),
    { summary: 'Waiting for host approval: rm -rf tmp', urgent: true },
  );

  const node = new TailAgentNode({
    dataDir: join(dir, 'node'),
    displayName: 'host',
    agentHandle: 'host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
    now: () => clock,
    handRunner: fakeHand,
    brainPreflightRunner: {
      async plan() {
        return {
          plan: {
            workspaceDecision: 'reuse-main',
            sessionDecision: 'new-session',
            executionBrief: 'Test heartbeat & self-update.',
            reasoning: 'unit test',
          },
          fallbackUsed: false,
        };
      },
    },
  });

  try {
    await node.start();
    node.subscribe((ev) => {
      if (ev.type === 'task.updated') {
        taskEvents.push(ev.task);
      }
    });

    const reg = await node.registerProject({ path: mainRepo, name: 'hb-repo' });
    const room = node.createRoom({ name: 'Heartbeat Room', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: reg.matchedWorkspace.workspaceId, isDefault: true });

    // Run 1: silent Hand (auto heartbeat fallback).
    const t1 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Silent Hand Heartbeat',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nCheck fallback heartbeat.',
      workspaceId: reg.matchedWorkspace.workspaceId,
    });
    node.confirmTask({ taskId: t1.task.taskId, expectedRev: 1 });
    const done1 = await node.runTask(t1.task.taskId);
    assert.equal(done1.status, 'completed');
    const t1Events = taskEvents.filter((e) => e.taskId === t1.task.taskId);
    assert.ok(t1Events.some((e) => e.statusSummary === 'Brain preflight on main'), 'Expected preflight headline');
    assert.ok(t1Events.some((e) => e.statusSummary === 'Running bash: pnpm run test'), 'Expected tool_call fallback headline');
    assert.ok(t1Events.some((e) => e.statusSummary?.includes('Waiting for host approval: bash')), 'Expected permissionDenied urgent headline');
    assert.ok(done1.lastActivityAt > t1.task.lastActivityAt);

    // Run 2: explicit builder self-update.
    handMode = 'explicit';
    const t2 = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Explicit Builder Card',
      playbookName: 'investigation',
      specMarkdown: '## Plan\n- [ ] Step one\n- [ ] Step two',
      workspaceId: reg.matchedWorkspace.workspaceId,
    });
    node.confirmTask({ taskId: t2.task.taskId, expectedRev: 1 });
    const done2 = await node.runTask(t2.task.taskId);
    assert.equal(done2.status, 'completed');
    assert.equal(done2.statusSummary, 'Writing the page; 10 of 11 end-to-end tests passed', 'Explicit builder summary must not be clobbered by generic tool_result/thinking/completed');
    assert.equal(done2.planSteps.filter((s) => s.status === 'in_progress').length, 2);
    assert.ok(!done2.summary?.includes('TAILAGENT_STATUS'), 'Standalone TAILAGENT_STATUS line must be stripped from summary');
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.8.0 protocol task.event accepts optional statusSummary, planSteps, lastActivityAt & stays v0.7.0 compatible', () => {
  const legacyFrame = parseWsFrame({
    type: 'task.event',
    dispatchId: 'dsp_1',
    originTaskId: 'tsk_origin1234',
    remoteTaskId: 'tsk_remote1234',
    roomId: 'rm_room123456',
    status: 'running',
    phase: 'Hand running',
  });
  assert.ok(legacyFrame && legacyFrame.type === 'task.event');
  assert.equal(legacyFrame.statusSummary, undefined);
  assert.equal(legacyFrame.planSteps, undefined);
  assert.equal(legacyFrame.lastActivityAt, undefined);

  const enrichedFrame = parseWsFrame({
    type: 'task.event',
    dispatchId: 'dsp_2',
    originTaskId: 'tsk_origin1234',
    remoteTaskId: 'tsk_remote1234',
    roomId: 'rm_room123456',
    status: 'running',
    statusSummary: 'Running e2e tests in Chromium',
    lastActivityAt: 1798277701000,
    planSteps: [
      { id: 'step_1', title: 'Repro', status: 'done', updatedAt: 10 },
      { id: 'step_2', title: 'Verify', status: 'in_progress', updatedAt: 20 },
    ],
  });
  assert.ok(enrichedFrame && enrichedFrame.type === 'task.event');
  assert.equal(enrichedFrame.statusSummary, 'Running e2e tests in Chromium');
  assert.equal(enrichedFrame.lastActivityAt, 1798277701000);
  assert.equal(enrichedFrame.planSteps?.length, 2);
});

test('v0.8.0 task-board bucketing (Needs you / In flight / Completed) & freshness/stale formatting', () => {
  const now = 1_000_000_000;
  const makeTask = (overrides) => ({
    taskId: 'tsk_default',
    roomId: 'rm_1',
    parentTaskId: null,
    dependsOnTaskId: null,
    reviewOfTaskId: null,
    ownerPeerId: 'ta_host',
    targetPeerId: null,
    remoteTaskId: null,
    playbookName: 'feature',
    mode: 'write',
    title: 'Sample',
    status: 'running',
    currentRev: 1,
    confirmedRev: 1,
    workspaceId: 'ws_1',
    writeLockHeld: false,
    activeHandSessionId: null,
    authorHandSessionId: null,
    authorExternalConvId: null,
    prNumber: null,
    headSha: null,
    verdictSha: null,
    patchId: null,
    verdict: null,
    reviewVerdict: null,
    blindReviewVerified: false,
    verifierPeerId: null,
    verifierHandSessionId: null,
    verifierExternalConvId: null,
    needsReverify: false,
    baseBranch: null,
    mergeCommitSha: null,
    mergeConflictFiles: [],
    mergeRetryCount: 0,
    summary: null,
    errorMessage: null,
    planSteps: [],
    statusSummary: null,
    lastActivityAt: now - 10_000,
    createdAt: now - 60_000,
    updatedAt: now - 10_000,
    ...overrides,
  });

  // Empty Needs you case (only active + completed tasks).
  const calmBoard = bucketTasksForBoard([
    makeTask({ taskId: 'tsk_a', status: 'running', lastActivityAt: now - 5_000 }),
    makeTask({ taskId: 'tsk_b', status: 'completed', updatedAt: now - 120_000 }),
  ]);
  assert.equal(calmBoard.needsYou.length, 0);
  assert.equal(calmBoard.inFlight.length, 1);
  assert.equal(calmBoard.completed.length, 1);

  // Rich Needs you prioritization: approval > blocked > ready_to_merge > draft.
  const workingAgents = [
    {
      roomId: 'rm_1',
      peerId: 'ta_host',
      agentMemberId: 'mem_1',
      agentHandle: 'mac-mini',
      status: 'working',
      startedAt: now - 30_000,
      trace: {
        status: 'awaiting_approval',
        startedAt: now - 30_000,
        agentMemberId: 'mem_1',
        agentHandle: 'mac-mini',
        agentDisplayName: 'mac-mini',
        steps: [
          {
            id: 'apr_1',
            kind: 'approval',
            title: 'Permission required',
            status: 'waiting',
            startedAt: now - 5_000,
            approval: {
              approvalId: 'apr_abc',
              toolName: 'bash',
              command: 'rm -rf tmp',
              canApprove: true,
            },
          },
        ],
      },
    },
  ];
  const fullBoard = bucketTasksForBoard(
    [
      makeTask({ taskId: 'tsk_draft', status: 'drafting', lastActivityAt: now - 1_000 }),
      makeTask({ taskId: 'tsk_merge', status: 'ready_to_merge', lastActivityAt: now - 2_000 }),
      makeTask({
        taskId: 'tsk_blocked',
        status: 'running',
        targetPeerId: 'ta_other',
        planSteps: [{ id: 's1', title: 'Wait for env', status: 'blocked', updatedAt: now }],
        lastActivityAt: now - 3_000,
      }),
      makeTask({ taskId: 'tsk_approval', status: 'running', ownerPeerId: 'ta_host', lastActivityAt: now - 4_000 }),
      makeTask({ taskId: 'tsk_run', status: 'queued', ownerPeerId: 'ta_other', lastActivityAt: now - 5_000 }),
      makeTask({ taskId: 'tsk_done', status: 'merged', updatedAt: now - 60_000 }),
    ],
    { workingAgents },
  );
  assert.deepEqual(
    fullBoard.needsYou.map((e) => [e.task.taskId, e.needsYouReason]),
    [
      ['tsk_approval', 'approval'],
      ['tsk_blocked', 'blocked'],
      ['tsk_merge', 'ready_to_merge'],
      ['tsk_draft', 'draft'],
    ],
  );
  assert.equal(fullBoard.needsYou[0].pendingApproval?.approvalId, 'apr_abc');
  assert.deepEqual(fullBoard.inFlight.map((e) => e.task.taskId), ['tsk_run']);
  assert.deepEqual(fullBoard.completed.map((e) => e.task.taskId), ['tsk_done']);

  // Freshness & stale thresholds.
  const justNowEn = formatTaskFreshness({ lastActivityAt: now - 20_000, nowMs: now, isWorking: true, locale: 'en' });
  assert.equal(justNowEn.label, 'Updated just now');
  assert.equal(justNowEn.isStale, false);

  const justNowZh = formatTaskFreshness({ lastActivityAt: now - 20_000, nowMs: now, isWorking: true, locale: 'zh' });
  assert.equal(justNowZh.label, '刚刚更新');

  const minAgoEn = formatTaskFreshness({ lastActivityAt: now - 3 * 60_000, nowMs: now, isWorking: true, locale: 'en' });
  assert.equal(minAgoEn.label, 'Updated 3 min ago');
  assert.equal(minAgoEn.isStale, false);

  const staleWorkingEn = formatTaskFreshness({
    lastActivityAt: now - (DEFAULT_STALE_THRESHOLD_MS + 60_000),
    nowMs: now,
    isWorking: true,
    locale: 'en',
  });
  assert.equal(staleWorkingEn.label, 'Updated 16 min ago');
  assert.equal(staleWorkingEn.isStale, true);
  assert.equal(staleWorkingEn.staleLabel, 'no word for a while');

  const staleWorkingZh = formatTaskFreshness({
    lastActivityAt: now - 22 * 60_000,
    nowMs: now,
    isWorking: true,
    locale: 'zh',
  });
  assert.equal(staleWorkingZh.label, '22 分钟前更新');
  assert.equal(staleWorkingZh.isStale, true);
  assert.equal(staleWorkingZh.staleLabel, '已静默一段时间');

  // Completed / queued (non-working) tasks must NEVER show stale amber warning.
  const nonWorkingOld = formatTaskFreshness({
    lastActivityAt: now - 30 * 60_000,
    nowMs: now,
    isWorking: false,
    locale: 'en',
  });
  assert.equal(nonWorkingOld.isStale, false);
  assert.equal(nonWorkingOld.staleLabel, null);

  // Custom threshold works.
  const customStale = formatTaskFreshness({
    lastActivityAt: now - 2 * 60_000,
    nowMs: now,
    isWorking: true,
    staleThresholdMs: 60_000,
    locale: 'en',
  });
  assert.equal(customStale.isStale, true);

  // Compact age for completed rows.
  assert.equal(formatCompactRelativeAge(now - 5_000, now, 'en'), 'just now');
  assert.equal(formatCompactRelativeAge(now - 120_000, now, 'en'), '2 min ago');
  assert.equal(formatCompactRelativeAge(now - 120_000, now, 'zh'), '2 分钟前');
});
