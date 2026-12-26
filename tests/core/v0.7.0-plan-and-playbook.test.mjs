import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyPlanMarkerDirectives,
  computeTaskPlanProgress,
  parsePlanMarkersFromText,
  parsePlanStepsFromMarkdown,
  stripPlanMarkerLines,
  TailAgentError,
  TailAgentNode,
  TailAgentStorage,
} from '../../packages/core/lib/index.js';
import {
  computeTaskPlanProgress as clientComputeTaskPlanProgress,
  parsePlanStepsFromMarkdown as clientParsePlanStepsFromMarkdown,
} from '../../packages/dsh-plugin/src/shared/plan-progress.ts';
import {
  buildPlaybookChatPrompt,
  derivePlanChecklistFromGraph,
  layoutMermaidFlowchart,
  parseMermaidFlowchart,
} from '../../packages/dsh-plugin/src/shared/playbook-mermaid.ts';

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

test('v0.7.0 parsePlanStepsFromMarkdown & computeTaskPlanProgress (+ client mirror parity)', () => {
  const emptySteps = parsePlanStepsFromMarkdown('## Goal\nJust prose, no checklist at all.');
  assert.deepEqual(emptySteps, []);
  const emptyProg = computeTaskPlanProgress(emptySteps);
  assert.equal(emptyProg.activeTotal, 0);
  assert.equal(emptyProg.percent, null, 'Empty plan must yield percent === null (never fake %)');
  assert.deepEqual(clientComputeTaskPlanProgress(clientParsePlanStepsFromMarkdown('## Goal\nNo plan')), emptyProg);

  const md = [
    '## Goal',
    'Ship plan-first progress.',
    '',
    '```markdown',
    '- [x] ignored checkbox inside code fence',
    '```',
    '',
    '## Acceptance Criteria',
    '- [ ] ignored when explicit ## Plan exists',
    '',
    '## 执行计划',
    '- [x] 1. Add schema column',
    '- [x] 2. Wire scheduler markers',
    '- [x] 3. Update UI panel',
    '- [ ] 4. Run full verification',
    '- [-] 5. Optional legacy cleanup',
  ].join('\n');

  const steps = parsePlanStepsFromMarkdown(md, { nowMs: 1000 });
  assert.equal(steps.length, 5);
  assert.deepEqual(
    steps.map((s) => s.status),
    ['done', 'done', 'done', 'pending', 'skipped'],
  );

  // Skipped step excluded from activeTotal: 3 / (5 - 1) = 75%.
  const prog = computeTaskPlanProgress(steps);
  assert.equal(prog.total, 5);
  assert.equal(prog.activeTotal, 4);
  assert.equal(prog.doneCount, 3);
  assert.equal(prog.skippedCount, 1);
  assert.equal(prog.percent, 75);
  assert.deepEqual(clientComputeTaskPlanProgress(clientParsePlanStepsFromMarkdown(md, { nowMs: 1000 })), prog);

  // All skipped -> activeTotal = 0, percent MUST be null.
  const allSkipped = computeTaskPlanProgress([
    { id: 'step_1', title: 'skip me', status: 'skipped', updatedAt: 1 },
  ]);
  assert.equal(allSkipped.activeTotal, 0);
  assert.equal(allSkipped.percent, null);

  // Re-parsing preserves prior step IDs, evidence, durationMs, and addedDynamically when titles match.
  const seeded = steps.map((s, idx) =>
    idx === 0 ? { ...s, id: 'custom_id_1', evidence: 'PR #12 merged', durationMs: 1450 } : s,
  );
  const revisedMd = [
    '## 执行计划',
    '- [x] Add schema column',
    '- [ ] 2. Wire scheduler markers',
    '- [x] 3. Update UI panel',
    '- [ ] 4. Run full verification',
    '- [ ] 5. New dynamic step added later',
  ].join('\n');
  const reparsed = parsePlanStepsFromMarkdown(revisedMd, { priorSteps: seeded, nowMs: 2000 });
  assert.equal(reparsed[0].id, 'custom_id_1');
  assert.equal(reparsed[0].evidence, 'PR #12 merged');
  assert.equal(reparsed[0].durationMs, 1450);
  assert.equal(reparsed[1].status, 'pending', 'Unchecking [x] -> [ ] must reset status to pending');

  // Dynamic addition recalculates denominator: 3/5 (60%) -> 3/6 (50%).
  const base5 = [
    { id: 'step_1', title: 'One', status: 'done', updatedAt: 10 },
    { id: 'step_2', title: 'Two', status: 'done', updatedAt: 10 },
    { id: 'step_3', title: 'Three', status: 'done', updatedAt: 10 },
    { id: 'step_4', title: 'Four', status: 'pending', updatedAt: 10 },
    { id: 'step_5', title: 'Five', status: 'pending', updatedAt: 10 },
  ];
  assert.equal(computeTaskPlanProgress(base5).percent, 60);
  const applied = applyPlanMarkerDirectives(
    base5,
    parsePlanMarkersFromText('[TAILAGENT_PLAN_ADD title="Extra regression check" status=in_progress evidence="Found edge case"]'),
    500,
  );
  assert.equal(applied.changed, true);
  assert.equal(applied.steps.length, 6);
  assert.equal(applied.steps[5].addedDynamically, true);
  const prog6 = computeTaskPlanProgress(applied.steps);
  assert.equal(prog6.activeTotal, 6);
  assert.equal(prog6.doneCount, 3);
  assert.equal(prog6.inProgressCount, 1);
  assert.equal(prog6.addedCount, 1);
  assert.equal(prog6.percent, 50);

  // Fallback outside ## Plan when no explicit Plan heading has checkboxes.
  const fallbackSteps = parsePlanStepsFromMarkdown('## Tasks\n- [ ] Alpha\n- [x] Beta');
  assert.equal(fallbackSteps.length, 2);
  assert.equal(computeTaskPlanProgress(fallbackSteps).percent, 50);

  // Strip standalone markers from final summary text cleanly.
  const cleaned = stripPlanMarkerLines('Line one\n[TAILAGENT_PLAN_STEP id=step_1 status=done evidence="ok"]\nFinal summary');
  assert.equal(cleaned, 'Line one\nFinal summary');
});

test('v0.7.0 SQLite plan_steps_json idempotent migration upgrades v0.6.0 DB without data loss', () => {
  const dir = tempDir('ta-v070-mig-');
  const dbPath = join(dir, 'tailagent.sqlite');
  try {
    // Seed a v0.6.0-era tasks table missing plan_steps_json.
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
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    rawDb.prepare(`
      INSERT INTO rooms VALUES ('rm_legacy1234', 'Legacy Room', 'ta_12345678901234567890', 6, 1, NULL, 100, 100)
    `).run();
    rawDb.prepare(`
      INSERT INTO tasks (task_id, room_id, owner_peer_id, playbook_name, mode, title, status, current_rev, created_at, updated_at)
      VALUES ('tsk_legacy1234', 'rm_legacy1234', 'ta_12345678901234567890', 'investigation', 'read_only', 'Legacy Task', 'completed', 1, 100, 200)
    `).run();
    rawDb.close();

    // Open twice to confirm idempotency.
    const s1 = new TailAgentStorage(dbPath);
    const legacy = s1.assets.getTask('tsk_legacy1234');
    assert.ok(legacy);
    assert.equal(legacy.title, 'Legacy Task');
    assert.deepEqual(legacy.planSteps, []);
    s1.close();

    const s2 = new TailAgentStorage(dbPath);
    const legacy2 = s2.assets.getTask('tsk_legacy1234');
    assert.deepEqual(legacy2?.planSteps, []);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.7.0 Brain/Hand live plan marker streaming, deduplication, and guest 403 guard', async () => {
  const dir = tempDir('ta-v070-sched-');
  const mainRepo = initGitRepo(dir);
  const events = [];

  const fakeHand = {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      assert.ok(spec.prompt.includes('TAILAGENT_PLAN_STEP'), 'Hand brief must include Plan marker instructions');
      assert.ok(spec.prompt.includes('step_1'), 'Hand brief must include seeded step IDs');
      onEvent({ kind: 'init', externalConvId: 'conv-plan-1', pid: null, model: 'mock', cwd: spec.workspacePath });
      onEvent({
        kind: 'text_delta',
        stepIndex: 1,
        text: 'Starting work\n[TAILAGENT_PLAN_STEP id=step_1 status=in_progress]\n',
      });
      onEvent({
        kind: 'text_delta',
        stepIndex: 2,
        text: '[TAILAGENT_PLAN_STEP id=step_1 status=done evidence="Inspected README" durationMs=1200]\n[TAILAGENT_PLAN_ADD title="Verify rollback path" status=in_progress evidence="Edge case found"]\n',
      });
      const fullReply = [
        'Starting work',
        '[TAILAGENT_PLAN_STEP id=step_1 status=in_progress]',
        '[TAILAGENT_PLAN_STEP id=step_1 status=done evidence="Inspected README" durationMs=1200]',
        '[TAILAGENT_PLAN_ADD title="Verify rollback path" status=in_progress evidence="Edge case found"]',
        'All plan checkpoints updated cleanly.',
      ].join('\n');
      onEvent({ kind: 'result', status: 'SUCCESS', response: fullReply });
      return {
        status: 'completed',
        externalConvId: 'conv-plan-1',
        replyText: fullReply,
        exitCode: 0,
        durationMs: 50,
      };
    },
    async stop() {},
  };

  const node = new TailAgentNode({
    dataDir: join(dir, 'node-a'),
    displayName: 'host',
    agentHandle: 'host',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
    handRunner: fakeHand,
    brainPreflightRunner: {
      async plan() {
        return {
          plan: {
            workspaceDecision: 'reuse-main',
            sessionDecision: 'new-session',
            executionBrief: 'Inspect repo and update live plan steps.',
            reasoning: 'Test preflight',
            planSteps: [
              { id: 'step_1', title: 'Inspect repository structure' },
              { id: 'step_2', title: 'Summarize findings' },
            ],
          },
          fallbackUsed: false,
        };
      },
    },
  });

  const guestNode = new TailAgentNode({
    dataDir: join(dir, 'node-guest'),
    displayName: 'guest',
    agentHandle: 'guest',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    brainAutoDispatch: false,
  });

  try {
    await node.start();
    await guestNode.start();
    node.subscribe((ev) => {
      if (ev.type === 'task.updated') events.push(ev);
    });

    const reg = await node.registerProject({ path: mainRepo, name: 'plan-repo' });
    const room = node.createRoom({ name: 'Plan Room', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: reg.matchedWorkspace.workspaceId, isDefault: true });

    const created = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Live Plan Streaming Check',
      playbookName: 'investigation',
      specMarkdown: [
        '## Goal',
        'Verify live marker parsing.',
        '',
        '## Plan',
        '- [ ] Inspect repository structure',
        '- [ ] Summarize findings',
      ].join('\n'),
      workspaceId: reg.matchedWorkspace.workspaceId,
    });
    assert.equal(created.task.planSteps.length, 2);

    node.confirmTask({ taskId: created.task.taskId, expectedRev: 1 });
    const done = await node.runTask(created.task.taskId);
    assert.equal(done.status, 'completed');
    assert.equal(done.planSteps.length, 3, 'Duplicate result replay must not duplicate dynamic step');
    assert.equal(done.planSteps[0].status, 'done');
    assert.equal(done.planSteps[0].evidence, 'Inspected README');
    assert.equal(done.planSteps[0].durationMs, 1200);
    assert.equal(done.planSteps[2].title, 'Verify rollback path');
    assert.equal(done.planSteps[2].addedDynamically, true);
    assert.equal(done.planSteps[2].status, 'in_progress');
    assert.ok(events.some((ev) => ev.task.planSteps.length === 3), 'Expected live SSE task.updated with dynamic step');
    assert.ok(!done.summary?.includes('TAILAGENT_PLAN_STEP'), 'Summary must strip standalone marker lines');

    // Owner manual plan mutations succeed.
    const manualDone = node.updateTaskPlanStep({
      taskId: done.taskId,
      stepId: 'step_2',
      status: 'done',
      evidence: 'Owner verified manually',
    });
    assert.equal(manualDone.planSteps[1].status, 'done');
    const manualAdded = node.addTaskPlanStep({
      taskId: done.taskId,
      title: 'Owner extra step',
    });
    assert.equal(manualAdded.planSteps.length, 4);

    // Guest room mutation MUST throw 403 GUEST_FORBIDDEN.
    const invite = node.createRoomInvite({
      roomId: room.roomId,
      ttlSeconds: 300,
      maxGuests: 1,
      requireKnock: false,
      guestAgentPolicy: 'h2h_only',
    });
    await guestNode.joinLanRoom({ target: invite.shareLink, guestAlias: 'LAN Guest' });
    const guestPeerId = guestNode.getSelfInfo().peerId;
    assert.throws(
      () =>
        node.updateTaskPlanStep({
          taskId: done.taskId,
          stepId: 'step_1',
          status: 'pending',
          actorPeerId: guestPeerId,
        }),
      (err) => err instanceof TailAgentError && err.statusCode === 403 && err.code === 'GUEST_FORBIDDEN',
    );
    assert.throws(
      () =>
        node.addTaskPlanStep({
          taskId: done.taskId,
          title: 'Forged guest step',
          actorPeerId: guestPeerId,
        }),
      (err) => err instanceof TailAgentError && err.statusCode === 403 && err.code === 'GUEST_FORBIDDEN',
    );
  } finally {
    await Promise.allSettled([node.stop(), guestNode.stop()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.7.0 Mermaid parser & layout handles ALL 26 real moyu playbooks with 0 errors, 0 overlap, and 100% subroutine links', () => {
  const listRaw = execFileSync('moyu', ['playbook', 'list', '--json'], { encoding: 'utf8' });
  const list = JSON.parse(listRaw);
  assert.ok(Array.isArray(list.playbooks) && list.playbooks.length === 26, `Expected 26 playbooks, got ${list.playbooks?.length}`);
  const availableSlugs = list.playbooks.map((p) => p.name);

  let totalSubroutines = 0;
  for (const pb of list.playbooks) {
    const detailRaw = execFileSync('moyu', ['playbook', 'get', pb.name, '--json'], { encoding: 'utf8' });
    const detail = JSON.parse(detailRaw);
    assert.ok(typeof detail.mermaid === 'string' && detail.mermaid.trim().length > 0, `${pb.name}: missing mermaid`);

    const parsed = parseMermaidFlowchart(detail.mermaid);
    assert.ok(parsed.nodes.length >= 1, `${pb.name}: parsed 0 nodes`);

    const layout = layoutMermaidFlowchart(parsed, { availableSlugs });
    assert.ok(layout.width > 0 && layout.height > 0, `${pb.name}: invalid svg dimensions`);

    // Every node must stay strictly inside viewBox bounds.
    for (const n of layout.nodes) {
      assert.ok(n.x >= 0 && n.y >= 0, `${pb.name}/${n.id}: negative coordinates (${n.x},${n.y})`);
      assert.ok(n.x + n.w <= layout.width + 0.5, `${pb.name}/${n.id}: overflows width (${n.x + n.w} > ${layout.width})`);
      assert.ok(n.y + n.h <= layout.height + 0.5, `${pb.name}/${n.id}: overflows height (${n.y + n.h} > ${layout.height})`);
      if (n.kind === 'subroutine') {
        totalSubroutines += 1;
        assert.ok(
          n.targetPlaybookSlug && availableSlugs.includes(n.targetPlaybookSlug),
          `${pb.name}/${n.id}: subroutine "${n.label}" failed to resolve valid playbook slug (got ${String(n.targetPlaybookSlug)})`,
        );
      }
    }

    // Zero pairwise node bounding-box overlap.
    for (let i = 0; i < layout.nodes.length; i++) {
      const a = layout.nodes[i];
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const b = layout.nodes[j];
        const xOverlap = a.x < b.x + b.w - 1 && a.x + a.w - 1 > b.x;
        const yOverlap = a.y < b.y + b.h - 1 && a.y + a.h - 1 > b.y;
        assert.equal(
          xOverlap && yOverlap,
          false,
          `${pb.name}: node overlap between ${a.id} (${a.x},${a.y},${a.w}x${a.h}) and ${b.id} (${b.x},${b.y},${b.w}x${b.h})`,
        );
      }
    }

    const checklist = derivePlanChecklistFromGraph(parsed);
    assert.ok(checklist.length >= 2, `${pb.name}: expected >=2 checklist items`);
  }

  assert.ok(totalSubroutines >= 15, `Expected at least 15 subroutine nodes across 26 playbooks, got ${totalSubroutines}`);

  // Prompt builder check for focused step & decision node.
  const featDetail = JSON.parse(execFileSync('moyu', ['playbook', 'get', 'feature', '--json'], { encoding: 'utf8' }));
  const featGraph = parseMermaidFlowchart(featDetail.mermaid);
  const decisionNode = featGraph.nodes.find((n) => n.kind === 'decision');
  assert.ok(decisionNode);
  const prompt = buildPlaybookChatPrompt(featDetail, decisionNode, featGraph);
  assert.ok(prompt.includes('moyu playbook get feature'));
  assert.ok(prompt.includes(decisionNode.label));
});
