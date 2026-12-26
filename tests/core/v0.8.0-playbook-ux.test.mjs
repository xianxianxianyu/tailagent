import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPlaybook } from '../../packages/core/lib/index.js';
import { computeTaskPlanProgress, parsePlanStepsFromMarkdown } from '../../packages/dsh-plugin/src/shared/plan-progress.ts';
import { layoutMermaidFlowchart, parseMermaidFlowchart } from '../../packages/dsh-plugin/src/shared/playbook-mermaid.ts';
import {
  applySlashCommandToDraft,
  buildSlashCommandPreview,
  buildSlashDraftSpec,
  detectSlashTrigger,
  getCloseCallsForSkill,
  getPlaybookGroups,
  getPlaybooksForSkill,
  getSkillGroups,
  getSlashPlaybookBySlug,
  matchSlashCatalog,
  mergeLivePlaybooksWithCatalog,
  PLAYBOOK_STAGE_DEFINITIONS,
  SKILL_SLOT_DEFINITIONS,
  SLASH_PLAYBOOKS,
  SLASH_SKILLS,
} from '../../packages/dsh-plugin/src/shared/slash-catalog.ts';

test('v0.8.0 Slash Catalog preserves permanent fixed 6-stage Playbook order (26) and works 100% offline', () => {
  assert.equal(SLASH_PLAYBOOKS.length, 26);
  assert.deepEqual(
    PLAYBOOK_STAGE_DEFINITIONS.map((s) => [s.titleZh, s.slugs.length]),
    [
      ['01 理解', 6],
      ['02 设计', 2],
      ['03 调试', 5],
      ['04 构建', 3],
      ['05 交付', 3],
      ['06 自治', 7],
    ],
  );
  assert.deepEqual(PLAYBOOK_STAGE_DEFINITIONS[0].slugs, [
    'investigation',
    'quick-research',
    'question-graph',
    'topic-research',
    'html-brief',
    'session-pickup',
  ]);
  assert.deepEqual(PLAYBOOK_STAGE_DEFINITIONS[1].slugs, ['prototype', 'multi-phase-plan']);
  assert.deepEqual(PLAYBOOK_STAGE_DEFINITIONS[2].slugs, [
    'bug-fix',
    'perf-issue',
    'hillclimb',
    'runtime-forensics',
    'trace-forensics',
  ]);
  assert.deepEqual(PLAYBOOK_STAGE_DEFINITIONS[3].slugs, ['feature', 'refactoring', 'visual-parity']);
  assert.deepEqual(PLAYBOOK_STAGE_DEFINITIONS[4].slugs, ['opening-a-pr', 'babysit', 'shipping']);
  assert.deepEqual(PLAYBOOK_STAGE_DEFINITIONS[5].slugs, [
    'autonomous-run',
    'autopilot-stack',
    'autopilot-full',
    'pause-safely',
    'worktree-cleanup',
    'authoring-a-skill',
    'eval',
  ]);

  // Unique slugs and classification parity with core PlaybookRegistry.
  const slugs = new Set(SLASH_PLAYBOOKS.map((p) => p.slug));
  assert.equal(slugs.size, 26);
  for (const pb of SLASH_PLAYBOOKS) {
    assert.deepEqual(
      pb.classification,
      classifyPlaybook(pb.slug, pb.stageId),
      `Classification mismatch for ${pb.slug}`,
    );
    assert.ok(pb.mermaid.trim().length > 20, `Missing offline mermaid for ${pb.slug}`);
  }

  // Offline merge returns all 26 when live list is empty; appends custom playbooks cleanly.
  assert.equal(mergeLivePlaybooksWithCatalog([]).length, 26);
  const withCustom = mergeLivePlaybooksWithCatalog([
    {
      name: 'custom-release',
      title: 'Custom Release',
      category: 'verify',
      summary: 'Custom release checklist.',
      command: 'moyu playbook get custom-release',
      classification: classifyPlaybook('custom-release', 'verify'),
    },
  ]);
  assert.equal(withCustom.length, 27);
  const groups = getPlaybookGroups(withCustom);
  assert.equal(groups.at(-1)?.id, 'custom');
  assert.equal(groups.at(-1)?.playbooks[0]?.slug, 'custom-release');
});

test('v0.8.0 Slash Catalog preserves permanent fixed 4-verb-slot + system Skill order (37 total)', () => {
  assert.equal(SLASH_SKILLS.length, 37);
  assert.deepEqual(
    SKILL_SLOT_DEFINITIONS.map((s) => [s.titleZh, s.skillIds.length, s.quiet]),
    [
      ['问与讲', 8, false],
      ['追与查', 7, false],
      ['修与净', 7, false],
      ['建与测', 9, false],
      ['系统入口', 3, true],
      ['Playbook 联动', 3, true],
    ],
  );

  const ids = new Set(SLASH_SKILLS.map((s) => s.id));
  assert.equal(ids.size, 37);

  const groups = getSkillGroups();
  assert.deepEqual(groups[0].skills.map((s) => s.id), [
    'how', 'why', 'teach', 'bro', 'in-your-own-words', 'sharpen', 'reframe', 'recall',
  ]);
  assert.deepEqual(groups[1].skills.map((s) => s.id), [
    'ketchup', 'ketchup-video', 'interrogate', 'blast-radius', 'benchmark-checklist', 'statechart', 'show-me-your-work',
  ]);
  assert.deepEqual(groups[2].skills.map((s) => s.id), [
    'no-comments', 'no-prose', 'unslop', 'technical-writing', 'correct', 'reflect', 'automate-me',
  ]);
  assert.deepEqual(groups[3].skills.map((s) => s.id), [
    'architect', 'arena', 'tdd', 'figure-it-out', 'create-verification-skill', 'maintain-verification-skill',
    'create-formal-verification-skill', 'maintain-formal-verification-skill', 'typescript-best-practices',
  ]);
  assert.deepEqual(groups[4].skills.map((s) => s.id), ['poteto-mode', 'poteto-help', 'setup-pstack']);
  assert.deepEqual(groups[5].skills.map((s) => s.id), ['quick-research', 'topic-research', 'topic-research-plan']);
  for (const s of groups[5].skills) {
    assert.ok(s.playbookLink, `Expected playbookLink on ${s.id}`);
  }
});

test('v0.8.0 all 26 offline Playbook SVG Canvases layout cleanly WITH mounted /skill pills', () => {
  const validSkillIds = new Set(SLASH_SKILLS.map((s) => s.id));
  const availableSlugs = SLASH_PLAYBOOKS.map((p) => p.slug);
  let totalMountedPills = 0;

  for (const pb of SLASH_PLAYBOOKS) {
    const parsed = parseMermaidFlowchart(pb.mermaid);
    const layout = layoutMermaidFlowchart(parsed, {
      availableSlugs,
      nodeSkills: pb.nodeSkillMounts,
    });

    assert.ok(layout.nodes.length >= 1, `${pb.slug}: 0 nodes`);
    for (const node of layout.nodes) {
      assert.ok(node.x >= 0 && node.y >= 0, `${pb.slug}/${node.id}: negative coords`);
      assert.ok(node.x + node.w <= layout.width + 0.5, `${pb.slug}/${node.id}: overflows width`);
      assert.ok(node.y + node.h <= layout.height + 0.5, `${pb.slug}/${node.id}: overflows height`);
      if (node.kind === 'subroutine') {
        assert.ok(
          node.targetPlaybookSlug && availableSlugs.includes(node.targetPlaybookSlug),
          `${pb.slug}/${node.id}: unresolved subroutine ${node.label}`,
        );
      }
      for (const pill of node.mountedPills ?? []) {
        totalMountedPills += 1;
        assert.ok(validSkillIds.has(pill.skillId), `${pb.slug}/${node.id}: unknown mounted skill ${pill.skillId}`);
        assert.ok(pill.x >= node.x + 2, `${pb.slug}/${node.id}/${pill.skillId}: pill overflows node left`);
        assert.ok(pill.x + pill.w <= node.x + node.w - 2, `${pb.slug}/${node.id}/${pill.skillId}: pill overflows node right`);
        assert.ok(pill.y >= node.y + 4, `${pb.slug}/${node.id}/${pill.skillId}: pill overflows node top`);
        assert.ok(pill.y + pill.h <= node.y + node.h - 2, `${pb.slug}/${node.id}/${pill.skillId}: pill overflows node bottom`);
      }
    }

    for (let i = 0; i < layout.nodes.length; i++) {
      const a = layout.nodes[i];
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const b = layout.nodes[j];
        const xOverlap = a.x < b.x + b.w - 1 && a.x + a.w - 1 > b.x;
        const yOverlap = a.y < b.y + b.h - 1 && a.y + a.h - 1 > b.y;
        assert.equal(xOverlap && yOverlap, false, `${pb.slug}: overlap between ${a.id} and ${b.id}`);
      }
    }
  }

  assert.ok(totalMountedPills >= 25, `Expected >=25 mounted /skill pills across playbooks, got ${totalMountedPills}`);
});

test('v0.8.0 Slash trigger, in-place Match highlighting (order invariant!), passive pre-slash matching & ASCII boundary', () => {
  // Trigger detection
  const tStart = detectSlashTrigger('/', 1);
  assert.deepEqual(tStart, { start: 0, end: 1, preSlashText: '', postSlashQuery: '' });

  const tPostWs = detectSlashTrigger('帮我查一下这次改动会波及哪些调用方 /', '帮我查一下这次改动会波及哪些调用方 /'.length);
  assert.ok(tPostWs);
  assert.equal(tPostWs.preSlashText, '帮我查一下这次改动会波及哪些调用方');
  assert.equal(tPostWs.postSlashQuery, '');

  const tQuery = detectSlashTrigger('先看看 /blast', '先看看 /blast'.length);
  assert.ok(tQuery);
  assert.equal(tQuery.preSlashText, '先看看');
  assert.equal(tQuery.postSlashQuery, 'blast');

  // Must NOT trigger inside URLs or file paths
  assert.equal(detectSlashTrigger('https://example.com/foo', 'https://example.com/foo'.length), null);
  assert.equal(detectSlashTrigger('packages/core/src', 'packages/core/src'.length), null);

  // Snapshot fixed order before matching to prove zero scrambling
  const pbOrderBefore = getPlaybookGroups().flatMap((g) => g.playbooks.map((p) => p.slug));
  const skOrderBefore = getSkillGroups().flatMap((g) => g.skills.map((s) => s.id));

  // Passive pre-slash matching: "帮我查一下这次改动会波及哪些调用方" -> /blast-radius #1, /interrogate #2
  const blastMatch = matchSlashCatalog({
    preSlashText: '帮我查一下这次改动会波及哪些调用方',
    postSlashQuery: '',
  });
  assert.equal(blastMatch.hasQuery, true);
  assert.equal(blastMatch.preferredMode, 'skill');
  assert.equal(blastMatch.topMatches[0]?.id, 'blast-radius');
  assert.equal(blastMatch.topMatches[1]?.id, 'interrogate');
  assert.ok(blastMatch.matchedSkillIds.has('blast-radius'));
  assert.ok(blastMatch.matchedSkillIds.has('interrogate'));
  assert.equal(blastMatch.matchedSkillIds.has('ketchup-video'), false);

  // Shortened passive phrasing
  const shortBlast = matchSlashCatalog({
    preSlashText: '改动波及哪些调用方',
    postSlashQuery: '',
  });
  assert.equal(shortBlast.topMatches[0]?.id, 'blast-radius');

  // Post-slash query matching
  const featMatch = matchSlashCatalog({ preSlashText: '', postSlashQuery: 'feat' });
  assert.equal(featMatch.topMatches[0]?.id, 'feature');
  assert.equal(featMatch.preferredMode, 'playbook');

  const timeoutMatch = matchSlashCatalog({ preSlashText: '', postSlashQuery: '超时' });
  assert.ok(timeoutMatch.matchedPlaybookIds.has('bug-fix'));
  assert.ok(timeoutMatch.matchedPlaybookIds.has('investigation'));

  // ASCII word boundary: "spring" must NOT match opening-a-pr
  const springMatch = matchSlashCatalog({ preSlashText: 'spring', postSlashQuery: '' });
  assert.equal(springMatch.matchedPlaybookIds.has('opening-a-pr'), false);

  // Order strictly unchanged after matching
  assert.deepEqual(getPlaybookGroups().flatMap((g) => g.playbooks.map((p) => p.slug)), pbOrderBefore);
  assert.deepEqual(getSkillGroups().flatMap((g) => g.skills.map((s) => s.id)), skOrderBefore);
});

test('v0.8.0 Close-Calls disambiguation, reverse Playbook backlinks, command preview & draft spec', () => {
  const expectedTitles = [
    ['how', '/how · /why · /teach'],
    ['blast-radius', '/interrogate · /blast-radius'],
    ['interrogate', '/interrogate · /blast-radius'],
    ['recall', '/recall · /ketchup · session-pickup'],
    ['in-your-own-words', '/in-your-own-words · /sharpen · /reframe'],
    ['no-comments', '/no-comments · /no-prose · /unslop'],
    ['arena', '/arena · /swarm · run_workflow'],
  ];
  for (const [skillId, expectedTitle] of expectedTitles) {
    const groups = getCloseCallsForSkill(skillId);
    assert.ok(
      groups.some((g) => g.title === expectedTitle),
      `Expected close-call group "${expectedTitle}" for ${skillId}, got ${JSON.stringify(groups.map((g) => g.title))}`,
    );
  }

  assert.deepEqual(getPlaybooksForSkill('blast-radius').map((p) => p.slug), ['bug-fix', 'refactoring']);
  assert.deepEqual(getPlaybooksForSkill('interrogate').map((p) => p.slug), ['bug-fix', 'feature']);
  assert.deepEqual(getPlaybooksForSkill('how').map((p) => p.slug), ['investigation']);

  const featurePb = getSlashPlaybookBySlug('feature');
  assert.ok(featurePb);
  const featGraph = parseMermaidFlowchart(featurePb.mermaid);
  const delegateNode = featGraph.nodes.find((n) => n.id === 'delegate');
  assert.ok(delegateNode);

  // Mounted skill toggle preview
  const preview = buildSlashCommandPreview({
    mode: 'playbook',
    playbook: featurePb,
    attachedSkills: ['interrogate'],
    focusedNode: delegateNode,
    locale: 'zh',
  });
  assert.equal(preview, '/feature + /interrogate · 从「委派编码实现」切入');

  // Composer replacement preserves pre-slash text
  const draftText = '帮我查一下这次改动会波及哪些调用方 /blast';
  const trigger = detectSlashTrigger(draftText, draftText.length);
  const replaced = applySlashCommandToDraft({
    draft: draftText,
    trigger,
    command: '/blast-radius',
  });
  assert.equal(replaced.nextDraft, '帮我查一下这次改动会波及哪些调用方 /blast-radius ');

  // Draft spec includes mounted skills + skipped prior plan items
  const bugFix = getSlashPlaybookBySlug('bug-fix');
  const bugGraph = parseMermaidFlowchart(bugFix.mermaid);
  const fixNode = bugGraph.nodes.find((n) => n.id === 'fix');
  const spec = buildSlashDraftSpec({
    playbook: bugFix,
    attachedSkills: ['blast-radius'],
    focusedNode: fixNode,
    graph: bugGraph,
    goalText: '修复 WebSocket 心跳超时',
    locale: 'zh',
  });
  assert.ok(spec.title.includes('修复 WebSocket 心跳超时'));
  assert.ok(spec.specMarkdown.includes('## 挂载技能'));
  assert.ok(spec.specMarkdown.includes('`/blast-radius`'));
  assert.ok(spec.specMarkdown.includes('## 切入步骤'));

  const parsedSteps = parsePlanStepsFromMarkdown(spec.specMarkdown, { nowMs: 100 });
  assert.equal(parsedSteps.length, 3);
  assert.deepEqual(parsedSteps.map((s) => s.status), ['skipped', 'skipped', 'pending']);
  const progress = computeTaskPlanProgress(parsedSteps);
  assert.equal(progress.skippedCount, 2, `Expected 2 prior steps skipped, got ${progress.skippedCount}`);
  assert.equal(progress.activeTotal, 1);
});
