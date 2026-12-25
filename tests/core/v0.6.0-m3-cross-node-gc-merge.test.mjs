import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AgyAcpRunner,
  computeGitPatchId,
  DshHandRunner,
  HandRunnerRegistry,
  parseGcAuditItems,
  parseWsFrame,
  TailAgentNode,
} from '../../packages/core/lib/index.js';

const requireFromCore = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const WebSocket = requireFromCore('ws');

function tempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(rootDir, remoteUrl) {
  execFileSync('git', ['init', '-b', 'main', rootDir], { stdio: 'pipe' });
  execFileSync('git', ['-C', rootDir, 'config', 'user.email', 'm3@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', rootDir, 'config', 'user.name', 'M3 Test'], { stdio: 'pipe' });
  writeFileSync(join(rootDir, 'README.md'), '# TailAgent M3 Fixture\n');
  writeFileSync(join(rootDir, 'base.txt'), 'line 1\nline 2\nline 3\n');
  execFileSync('git', ['-C', rootDir, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', rootDir, 'commit', '-m', 'init'], { stdio: 'pipe' });
  if (remoteUrl) {
    execFileSync('git', ['-C', rootDir, 'remote', 'add', 'origin', remoteUrl], { stdio: 'pipe' });
  }
}

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

class MockTailscaleClient {
  constructor(self) {
    this.self = self;
  }
  async getStatus() {
    return { available: true, backendState: 'Running', self: this.self, peers: [] };
  }
  async whoIs() {
    return null;
  }
}

function promotePeerToSameAccount(dataDir, peerId, login = 'owner@example.com', nodeId = 'n_remote') {
  // Use node:sqlite dynamically inside the test process to flip peer trust metadata like a Tailnet match.
  return import('node:sqlite').then(({ DatabaseSync }) => {
    const db = new DatabaseSync(join(dataDir, 'tailagent.sqlite'));
    db.prepare(`
      UPDATE peers
      SET trust_source = 'tailnet-same-account',
          same_account = 1,
          tailscale_login = ?,
          tailscale_node_id = ?
      WHERE peer_id = ?
    `).run(login, nodeId, peerId);
    db.close();
  });
}

function createFakeHandRunner({ convPrefix = 'conv-m3', replyFactory, onLaunch } = {}) {
  let seq = 0;
  return {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      seq += 1;
      const convId = spec.externalConvId || `${convPrefix}-${seq}`;
      onLaunch?.({ spec, convId, seq });
      onEvent({ kind: 'init', externalConvId: convId, pid: process.pid, model: spec.model, cwd: spec.workspacePath });
      if (spec.jsonSchema) {
        const isBlind = spec.prompt.includes('mode: verify_only') || spec.prompt.includes('Blind Review');
        const plan = {
          workspaceDecision: isBlind ? 'reuse-main' : 'create-worktree',
          sessionDecision: 'new-session',
          targetHandSessionId: null,
          branchSlug: 'm3-test',
          executionBrief: spec.prompt.slice(0, 400),
          reasoning: 'fake preflight',
        };
        onEvent({ kind: 'result', status: 'SUCCESS', response: JSON.stringify(plan), structuredOutput: plan });
        return {
          status: 'completed',
          externalConvId: convId,
          replyText: JSON.stringify(plan),
          structuredOutput: plan,
          exitCode: 0,
          durationMs: 10,
        };
      }
      const reply = replyFactory ? await replyFactory(spec, convId, seq) : `ok (${convId})`;
      onEvent({ kind: 'tool_call', stepIndex: 1, toolName: 'read_file', detail: spec.workspacePath });
      onEvent({ kind: 'tool_result', stepIndex: 1, toolName: 'read_file', ok: true, durationMs: 5 });
      onEvent({ kind: 'result', status: 'SUCCESS', response: reply });
      return {
        status: 'completed',
        externalConvId: convId,
        replyText: reply,
        exitCode: 0,
        durationMs: 20,
      };
    },
    async stop() {},
  };
}

test('v0.6.0 WP-3.1 protocol strictly rejects absolute paths in task.dispatch and fleet.telemetry', () => {
  assert.equal(
    parseWsFrame({
      type: 'task.dispatch',
      requestId: 'r1',
      dispatchId: 'd1',
      originTaskId: 'tsk_abcdefghij',
      roomId: 'rm_abcdefghij',
      projectSlug: '/Users/moyu/tailagent',
      title: 'Bad path',
      playbookName: 'investigation',
      mode: 'read_only',
      sessionPolicy: 'fresh-blind',
      revisionNum: 1,
      revisionMarkdown: '## Goal\nBad',
    }),
    undefined,
    'Absolute path in projectSlug must be rejected at protocol boundary',
  );

  assert.equal(
    parseWsFrame({
      type: 'task.dispatch',
      requestId: 'r2',
      dispatchId: 'd2',
      originTaskId: 'tsk_abcdefghij',
      roomId: 'rm_abcdefghij',
      projectSlug: 'tailagent',
      remoteUrl: 'file:///Volumes/NVMe2T/project/tailagent',
      title: 'Bad remoteUrl',
      playbookName: 'investigation',
      mode: 'read_only',
      sessionPolicy: 'fresh-blind',
      revisionNum: 1,
      revisionMarkdown: '## Goal\nBad',
    }),
    undefined,
    'file:// remoteUrl must be rejected at protocol boundary',
  );

  const valid = parseWsFrame({
    type: 'task.dispatch',
    requestId: 'r3',
    dispatchId: 'd3',
    originTaskId: 'tsk_abcdefghij',
    roomId: 'rm_abcdefghij',
    projectSlug: 'tailagent',
    remoteUrl: 'https://github.com/xianxianxianyu/tailagent.git',
    branch: 'feat/test',
    baseRef: 'main',
    title: 'Good logical targeting',
    playbookName: 'shipping',
    mode: 'verify_only',
    sessionPolicy: 'fresh-blind',
    revisionNum: 1,
    revisionMarkdown: '## Goal\nGood',
  });
  assert.ok(valid && valid.type === 'task.dispatch');
});

test('v0.6.0 WP-3.1 & WP-3.2: cross-machine task.dispatch, remote blind review (distinct convId), fleet.telemetry isolation, and 403 rejections', async () => {
  const dirA = tempDir('ta-m3-nodea-');
  const dirB = tempDir('ta-m3-nodeb-');
  const dirLan = tempDir('ta-m3-lan-');
  const repoA = tempDir('ta-m3-repoa-');
  const repoB = tempDir('ta-m3-repob-');
  initGitRepo(repoA, 'https://github.com/xianxianxianyu/tailagent.git');
  initGitRepo(repoB, 'https://github.com/xianxianxianyu/tailagent.git');

  const launchesB = [];
  const nodeA = new TailAgentNode({
    dataDir: dirA,
    displayName: 'mac-mini',
    agentHandle: 'mac-mini',
    pluginVersion: '0.6.0',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    gcIntervalMs: 0,
    tailscaleClient: new MockTailscaleClient({
      nodeId: 'n_a', hostName: 'mac-mini', dnsName: 'mac-mini.ts.net', userId: 1, userLogin: 'owner@example.com', tailscaleIps: ['100.64.0.1'],
    }),
    handRunner: createFakeHandRunner({ convPrefix: 'conv-author' }),
  });

  const nodeB = new TailAgentNode({
    dataDir: dirB,
    displayName: 'moyu-ubuntu',
    agentHandle: 'moyu',
    pluginVersion: '0.6.0',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    gcIntervalMs: 0,
    tailscaleClient: new MockTailscaleClient({
      nodeId: 'n_b', hostName: 'moyu', dnsName: 'moyu.ts.net', userId: 1, userLogin: 'owner@example.com', tailscaleIps: ['100.64.0.2'],
    }),
    handRunner: createFakeHandRunner({
      convPrefix: 'conv-reviewer',
      onLaunch: (entry) => launchesB.push(entry),
      replyFactory: async (spec) => {
        if (spec.mode === 'plan') {
          return 'Independent blind review completed.\nverdict: approved';
        }
        return 'remote task executed';
      },
    }),
  });

  const nodeLan = new TailAgentNode({
    dataDir: dirLan,
    displayName: 'LAN Peer',
    agentHandle: 'lan-peer',
    pluginVersion: '0.6.0',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    gcIntervalMs: 0,
  });

  try {
    await Promise.all([nodeA.start(), nodeB.start(), nodeLan.start()]);

    // Pair A <-> B and A <-> LAN.
    const codeB = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: codeB.code });
    const codeLan = nodeA.createPairingCode();
    await nodeLan.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: codeLan.code });

    await waitFor(
      () => nodeA.listMatchedPeers().filter((p) => p.connected).length === 2,
      'A connected to B and LAN',
    );

    // Register local projects at DISTINCT paths on A and B.
    const regA = await nodeA.registerProject({ path: repoA, name: 'tailagent' });
    await nodeB.registerProject({ path: repoB, name: 'tailagent' });

    const room = nodeA.createRoom({ name: 'M3 Cross-Node', peerIds: [nodeB.peerId, nodeLan.peerId] });
    await nodeA.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: regA.matchedWorkspace.workspaceId });

    await waitFor(() => nodeB.listRooms().some((r) => r.roomId === room.roomId), 'room synced to B');

    // LAN (non-same-account) peer MUST be rejected (403) on cross-node dispatch and excluded from fleet telemetry!
    const draftLan = nodeA.createTaskDraft({
      roomId: room.roomId,
      title: 'Blocked LAN dispatch',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nBlocked',
      workspaceId: regA.matchedWorkspace.workspaceId,
    });
    nodeA.confirmTask({ taskId: draftLan.task.taskId, expectedRev: 1 });
    await assert.rejects(
      () => nodeA.dispatchTaskToPeer({ taskId: draftLan.task.taskId, targetPeerId: nodeLan.peerId }),
      (err) => err.code === 'FORBIDDEN' && err.statusCode === 403,
    );

    // Promote A <-> B to same-account Tailnet peers and reconnect WS so telemetry exchanges cleanly.
    await promotePeerToSameAccount(dirA, nodeB.peerId, 'owner@example.com', 'n_b');
    await promotePeerToSameAccount(dirB, nodeA.peerId, 'owner@example.com', 'n_a');
    nodeA.refreshRemoteFleetTelemetry();
    nodeB.refreshRemoteFleetTelemetry();

    await waitFor(() => {
      const fleet = nodeA.getFleetSnapshot();
      const remoteB = fleet.nodes.find((n) => n.peerId === nodeB.peerId);
      return Boolean(remoteB && remoteB.remoteProjects && remoteB.remoteProjects.length === 1);
    }, 'A received remote fleet.telemetry from B');

    // Verify LAN peer received ZERO host telemetry from A!
    const lanFleet = nodeLan.getFleetSnapshot();
    const lanViewOfA = lanFleet.nodes.find((n) => n.peerId === nodeA.peerId);
    assert.equal(lanViewOfA?.remoteProjects, undefined, 'LAN peer must NOT receive host fleet telemetry');

    // Verify remote telemetry contains ZERO absolute host paths.
    const serializedFleet = JSON.stringify(nodeA.getFleetSnapshot().nodes.find((n) => n.peerId === nodeB.peerId));
    assert.equal(serializedFleet.includes(repoB), false, 'Remote telemetry must not leak host filesystem paths');

    // Unregistered project slug returns structured 404 PROJECT_NOT_REGISTERED.
    const unregDir = tempDir('ta-m3-unreg-');
    try {
      initGitRepo(unregDir);
      const regUnreg = await nodeA.registerProject({ path: unregDir, name: 'only-on-mac' });
      await nodeA.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: regUnreg.matchedWorkspace.workspaceId });
      const unregTask = nodeA.createTaskDraft({
        roomId: room.roomId,
        title: 'Unregistered slug test',
        playbookName: 'investigation',
        specMarkdown: '## Goal\nShould fail cleanly',
        workspaceId: regUnreg.matchedWorkspace.workspaceId,
      });
      nodeA.confirmTask({ taskId: unregTask.task.taskId, expectedRev: 1 });
      await assert.rejects(
        () => nodeA.dispatchTaskToPeer({ taskId: unregTask.task.taskId, targetPeerId: nodeB.peerId }),
        (err) => err.code === 'PROJECT_NOT_REGISTERED' && err.statusCode === 404,
      );
    } finally {
      rmSync(unregDir, { recursive: true, force: true });
    }

    // Create a local author write task with a real branch commit, then run REMOTE blind review on B!
    execFileSync('git', ['-C', repoA, 'worktree', 'add', '-b', 'feat/m3-review', join(dirA, 'wt-review'), 'main'], { stdio: 'pipe' });
    writeFileSync(join(dirA, 'wt-review', 'feature.txt'), 'new feature line\n');
    execFileSync('git', ['-C', join(dirA, 'wt-review'), 'add', 'feature.txt'], { stdio: 'pipe' });
    execFileSync('git', ['-C', join(dirA, 'wt-review'), 'commit', '-m', 'feat: add feature'], { stdio: 'pipe' });
    const regWt = await nodeA.registerProject({ path: join(dirA, 'wt-review'), name: 'tailagent' });
    await nodeA.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: regWt.matchedWorkspace.workspaceId });
    const wtTask = nodeA.createTaskDraft({
      roomId: room.roomId,
      title: 'Feature awaiting blind review',
      playbookName: 'feature',
      specMarkdown: '## Goal\nVerify remote fresh-blind review',
      workspaceId: regWt.matchedWorkspace.workspaceId,
    });
    nodeA.confirmTask({ taskId: wtTask.task.taskId, expectedRev: 1 });
    await nodeA.runTask(wtTask.task.taskId);

    const parentAfter = nodeA.getTaskDetail(wtTask.task.taskId).task;
    assert.ok(parentAfter.authorHandSessionId, 'Expected authorHandSessionId recorded');
    assert.ok(parentAfter.authorExternalConvId, 'Expected authorExternalConvId recorded');

    // Trigger heterogeneous remote blind review on B!
    const { reviewTask, remote } = await nodeA.triggerBlindReview({
      parentTaskId: wtTask.task.taskId,
      targetPeerId: nodeB.peerId,
    });
    assert.equal(remote, true);

    await waitFor(() => {
      const p = nodeA.getTaskDetail(wtTask.task.taskId).task;
      return p.reviewVerdict === 'approved' && p.blindReviewVerified === true;
    }, 'remote blind review verdict posted back to origin parent task');

    const finalParent = nodeA.getTaskDetail(wtTask.task.taskId).task;
    assert.equal(finalParent.status, 'ready_to_merge');
    assert.equal(finalParent.verdict, 'PASS');
    assert.equal(finalParent.verifierPeerId, nodeB.peerId);
    assert.notEqual(finalParent.verifierHandSessionId, finalParent.authorHandSessionId);
    assert.notEqual(finalParent.verifierExternalConvId, finalParent.authorExternalConvId);
    assert.ok(finalParent.patchId, 'Expected git patch-id recorded on verified parent task');
    assert.ok(launchesB.some((l) => !l.spec.jsonSchema && !l.spec.externalConvId), 'Remote blind reviewer must launch fresh conv');
    assert.equal(nodeA.getTaskDetail(reviewTask.taskId).task.status, 'completed');
  } finally {
    await Promise.allSettled([nodeA.stop(), nodeB.stop(), nodeLan.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirLan, { recursive: true, force: true });
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
  }
});

test('v0.6.0 WP-3.3 Project GC: read-only scan, bucket classification, post-scan dirtiness refusal, and confirmed cleanup preserving branch ref', async () => {
  const dir = tempDir('ta-m3-gc-');
  const repo = tempDir('ta-m3-gc-repo-');
  const wtCleanMerged = join(dir, 'wt-clean-merged');
  const wtDirty = join(dir, 'wt-dirty');
  const wtProtected = join(dir, 'wt-protected');
  initGitRepo(repo);

  // Clean merged worktree.
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/merged-clean', wtCleanMerged, 'main'], { stdio: 'pipe' });
  writeFileSync(join(wtCleanMerged, 'merged.txt'), 'done\n');
  execFileSync('git', ['-C', wtCleanMerged, 'add', 'merged.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wtCleanMerged, 'commit', '-m', 'feat: merged change'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'merge', '--no-ff', 'feat/merged-clean', '-m', 'merge clean'], { stdio: 'pipe' });

  // Dirty merged worktree -> MUST be needs_review and refused even if confirmed!
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/dirty-wt', wtDirty, 'main'], { stdio: 'pipe' });
  writeFileSync(join(wtDirty, 'wip.txt'), 'uncommitted\n');

  // Protected worktree with active write lease -> MUST be active_protected!
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/protected-wt', wtProtected, 'main'], { stdio: 'pipe' });

  const node = new TailAgentNode({
    dataDir: dir,
    displayName: 'GC Node',
    agentHandle: 'gc-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    gcIntervalMs: 0,
  });

  try {
    await node.start();
    const reg = await node.registerProject({ path: repo, name: 'gc-repo' });
    const room = node.createRoom({ name: 'GC Room', peerIds: [] });
    const protWs = reg.workspaces.find((w) => w.branch === 'feat/protected-wt');
    assert.ok(protWs);
    const activeTask = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Protected write task',
      playbookName: 'feature',
      specMarkdown: '## Goal\nHold lease',
      workspaceId: protWs.workspaceId,
    });
    node.acquireTaskWriteLock(activeTask.task.taskId);

    const [audit] = await node.runProjectGcAudit(reg.project.projectId);
    assert.ok(audit);
    assert.equal(audit.status, 'pending_confirm');
    const items = parseGcAuditItems(audit.itemsJson);
    const cleanItem = items.find((i) => i.branch === 'feat/merged-clean');
    const dirtyItem = items.find((i) => i.branch === 'feat/dirty-wt');
    const protItem = items.find((i) => i.branch === 'feat/protected-wt');

    assert.equal(cleanItem?.bucket, 'safe_to_remove');
    assert.equal(dirtyItem?.bucket, 'needs_review');
    assert.equal(protItem?.bucket, 'active_protected');

    // Scan MUST be 100% read-only.
    assert.equal(existsSync(wtCleanMerged), true);
    assert.equal(existsSync(wtDirty), true);
    assert.equal(existsSync(wtProtected), true);

    // Explicit cleanup attempt on dirty or active_protected MUST throw 409 GC_SAFETY_INVARIANT_FAILED.
    await assert.rejects(
      () => node.confirmGcCleanup({ auditId: audit.auditId, workspacePaths: [wtDirty] }),
      (err) => err.code === 'GC_SAFETY_INVARIANT_FAILED' && err.statusCode === 409,
    );
    await assert.rejects(
      () => node.confirmGcCleanup({ auditId: audit.auditId, workspacePaths: [wtProtected] }),
      (err) => err.code === 'GC_SAFETY_INVARIANT_FAILED' && err.statusCode === 409,
    );

    // Simulate worktree becoming dirty AFTER scan -> re-verification invariant refuses removal!
    writeFileSync(join(wtCleanMerged, 'late-edit.txt'), 'oops\n');
    await assert.rejects(
      () => node.confirmGcCleanup({ auditId: audit.auditId, workspacePaths: [wtCleanMerged] }),
      (err) => err.code === 'GC_SAFETY_INVARIANT_FAILED' && err.statusCode === 409,
    );
    assert.equal(existsSync(wtCleanMerged), true);

    // Clean it back up, then confirmed cleanup removes directory while preserving branch ref!
    rmSync(join(wtCleanMerged, 'late-edit.txt'));
    const res = await node.confirmGcCleanup({ auditId: audit.auditId, workspacePaths: [wtCleanMerged] });
    assert.equal(res.removedPaths.length, 1);
    assert.equal(res.audit.status, 'executed');
    assert.equal(existsSync(wtCleanMerged), false);
    const refSha = execFileSync('git', ['-C', repo, 'rev-parse', 'refs/heads/feat/merged-clean'], { encoding: 'utf8' }).trim();
    assert.ok(refSha.length >= 7, 'Branch ref must be preserved after worktree removal');
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('v0.6.0 WP-3.4 Stacked Merge: topological order, patch-id drift invalidation (needs_reverify), and clean conflict abort', async () => {
  const dir = tempDir('ta-m3-merge-');
  const repo = tempDir('ta-m3-merge-repo-');
  const wtA = join(dir, 'wt-a');
  const wtB = join(dir, 'wt-b');
  const wtConflict = join(dir, 'wt-conflict');
  initGitRepo(repo);

  // Task A on feat/stack-a
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/stack-a', wtA, 'main'], { stdio: 'pipe' });
  writeFileSync(join(wtA, 'a.txt'), 'alpha\n');
  execFileSync('git', ['-C', wtA, 'add', 'a.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wtA, 'commit', '-m', 'feat: task A'], { stdio: 'pipe' });

  // Task B stacked on feat/stack-a
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/stack-b', wtB, 'feat/stack-a'], { stdio: 'pipe' });
  writeFileSync(join(wtB, 'b.txt'), 'beta\n');
  execFileSync('git', ['-C', wtB, 'add', 'b.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wtB, 'commit', '-m', 'feat: task B'], { stdio: 'pipe' });

  // Conflicting worktree
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/conflict', wtConflict, 'main'], { stdio: 'pipe' });
  writeFileSync(join(wtConflict, 'base.txt'), 'conflict line from branch\n');
  execFileSync('git', ['-C', wtConflict, 'add', 'base.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wtConflict, 'commit', '-m', 'feat: conflicting edit'], { stdio: 'pipe' });
  writeFileSync(join(repo, 'base.txt'), 'conflict line from main\n');
  execFileSync('git', ['-C', repo, 'add', 'base.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'main: conflicting edit'], { stdio: 'pipe' });

  const node = new TailAgentNode({
    dataDir: dir,
    displayName: 'Merge Node',
    agentHandle: 'merge-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    gcIntervalMs: 0,
    handRunner: createFakeHandRunner({
      convPrefix: 'conv-merge',
      replyFactory: async (spec) => (spec.mode === 'plan' ? 'verdict: approved' : 'implemented'),
    }),
  });

  try {
    await node.start();
    const reg = await node.registerProject({ path: repo, name: 'merge-repo' });
    const room = node.createRoom({ name: 'Merge Room', peerIds: [] });

    const wsA = reg.workspaces.find((w) => w.branch === 'feat/stack-a');
    const wsB = reg.workspaces.find((w) => w.branch === 'feat/stack-b');
    const wsC = reg.workspaces.find((w) => w.branch === 'feat/conflict');

    const tA = node.createTaskDraft({ roomId: room.roomId, title: 'Stack A', playbookName: 'feature', specMarkdown: '## Goal\nA', workspaceId: wsA.workspaceId }).task;
    const tB = node.createTaskDraft({ roomId: room.roomId, title: 'Stack B', playbookName: 'feature', specMarkdown: '## Goal\nB', workspaceId: wsB.workspaceId, dependsOnTaskId: tA.taskId }).task;
    const tC = node.createTaskDraft({ roomId: room.roomId, title: 'Conflict Task', playbookName: 'feature', specMarkdown: '## Goal\nConflict', workspaceId: wsC.workspaceId }).task;

    // Run local blind review on A and B (and C) so they hold verified verdicts & patch-ids.
    for (const t of [tA, tB, tC]) {
      const { reviewTask } = await node.triggerBlindReview({ parentTaskId: t.taskId });
      await waitFor(() => node.getTaskDetail(t.taskId).task.reviewVerdict === 'approved', `blind review for ${t.title}`);
      assert.equal(node.getTaskDetail(reviewTask.taskId).task.blindReviewVerified, true);
    }

    // Bottom-up merge stack executes A then B cleanly.
    const stackRes = await node.executeMergeStack({ taskIds: [tB.taskId, tA.taskId] });
    assert.equal(stackRes.stoppedAt, undefined);
    assert.equal(stackRes.merged.length, 2);
    assert.equal(stackRes.merged[0].task.taskId, tA.taskId);
    assert.equal(stackRes.merged[1].task.taskId, tB.taskId);
    assert.equal(node.getTaskDetail(tA.taskId).task.status, 'merged');
    assert.ok(node.getTaskDetail(tA.taskId).task.mergeCommitSha);
    assert.equal(node.getTaskDetail(tB.taskId).task.status, 'merged');

    // Conflict task aborts cleanly leaving main spotless and reports conflict files!
    await assert.rejects(
      () => node.executeTaskMerge({ taskId: tC.taskId }),
      (err) =>
        err.code === 'MERGE_CONFLICT' &&
        err.statusCode === 409 &&
        Array.isArray(err.details?.conflictFiles) &&
        err.details.conflictFiles.includes('base.txt'),
    );
    const mainStatus = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    assert.equal(mainStatus, '', 'main worktree must remain spotless after conflict abort');

    // Patch-id drift test: amend a commit on a reviewed branch -> inspectStack MUST mark needs_reverify!
    const wtDrift = join(dir, 'wt-drift');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/drift', wtDrift, 'main'], { stdio: 'pipe' });
    writeFileSync(join(wtDrift, 'drift.txt'), 'v1\n');
    execFileSync('git', ['-C', wtDrift, 'add', 'drift.txt'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtDrift, 'commit', '-m', 'feat: drift v1'], { stdio: 'pipe' });
    const regDrift = await node.registerProject({ path: wtDrift, name: 'merge-repo' });
    const tD = node.createTaskDraft({ roomId: room.roomId, title: 'Drift Task', playbookName: 'feature', specMarkdown: '## Goal\nDrift', workspaceId: regDrift.matchedWorkspace.workspaceId }).task;
    await node.triggerBlindReview({ parentTaskId: tD.taskId });
    await waitFor(() => node.getTaskDetail(tD.taskId).task.reviewVerdict === 'approved', 'drift task blind review');

    const beforePatch = await computeGitPatchId(repo, 'main', 'feat/drift');
    assert.equal(node.getTaskDetail(tD.taskId).task.patchId, beforePatch);

    // Mutate diff content on branch -> patch-id changes -> verdict auto-invalidated!
    writeFileSync(join(wtDrift, 'drift.txt'), 'v2 drifted\n');
    execFileSync('git', ['-C', wtDrift, 'add', 'drift.txt'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtDrift, 'commit', '--amend', '--no-edit'], { stdio: 'pipe' });

    const inspection = await node.inspectMergeStack(reg.project.projectId);
    const driftEntry = inspection.entries.find((e) => e.taskId === tD.taskId);
    assert.equal(driftEntry?.readiness, 'needs_reverify');
    assert.equal(driftEntry?.patchIdPreserved, false);
    assert.equal(node.getTaskDetail(tD.taskId).task.needsReverify, true);
    assert.equal(node.getTaskDetail(tD.taskId).task.reviewVerdict, null);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('v0.6.0 WP-3.1 Blind-Review Isolation Gate blocks same externalConvId self-review', async () => {
  const dir = tempDir('ta-m3-blind-gate-');
  const repo = tempDir('ta-m3-blind-repo-');
  initGitRepo(repo);

  const fixedConvId = 'conv-identical-session-xyz';
  const node = new TailAgentNode({
    dataDir: dir,
    displayName: 'Blind Gate Node',
    agentHandle: 'blind-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    gcIntervalMs: 0,
    handRunner: createFakeHandRunner({
      convPrefix: 'conv-bg',
      replyFactory: async () => 'verdict: approved',
      onLaunch: () => {},
    }),
  });
  // Register a custom runner that always returns the exact same externalConvId.
  node.registerHandRunner(
    {
      kind: 'agy',
      async runTurn(spec, onEvent) {
        onEvent({ kind: 'init', externalConvId: fixedConvId, pid: process.pid, model: spec.model, cwd: spec.workspacePath });
        if (spec.jsonSchema) {
          const plan = {
            workspaceDecision: 'reuse-main',
            sessionDecision: 'new-session',
            targetHandSessionId: null,
            branchSlug: 'bg-test',
            executionBrief: spec.prompt.slice(0, 200),
            reasoning: 'bg',
          };
          return { status: 'completed', externalConvId: fixedConvId, replyText: JSON.stringify(plan), structuredOutput: plan, exitCode: 0, durationMs: 5 };
        }
        return { status: 'completed', externalConvId: fixedConvId, replyText: 'verdict: approved', exitCode: 0, durationMs: 5 };
      },
      async stop() {},
    },
    { isDefault: true },
  );

  try {
    await node.start();
    const reg = await node.registerProject({ path: repo, name: 'bg-repo' });
    const room = node.createRoom({ name: 'BG Room', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: reg.matchedWorkspace.workspaceId });
    const parent = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Authored feature',
      playbookName: 'feature',
      specMarkdown: '## Goal\nAuthor task',
      workspaceId: reg.matchedWorkspace.workspaceId,
    }).task;
    node.confirmTask({ taskId: parent.taskId, expectedRev: 1 });
    await node.runTask(parent.taskId);

    const { reviewTask } = await node.triggerBlindReview({ parentTaskId: parent.taskId });
    await waitFor(() => node.getTaskDetail(reviewTask.taskId).task.status === 'completed', 'blind review finished');

    const parentAfter = node.getTaskDetail(parent.taskId).task;
    assert.equal(parentAfter.blindReviewVerified, false, 'Identical externalConvId MUST fail blind-review isolation');
    assert.equal(parentAfter.reviewVerdict, 'blocked');
    assert.equal(parentAfter.verdict, 'FAIL');
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('v0.6.0 WP-3.5 HandRunnerRegistry + DshHandRunner fallback + AgyAcpRunner seam', async () => {
  const dir = tempDir('ta-m3-runner-');
  const repo = tempDir('ta-m3-runner-repo-');
  initGitRepo(repo);

  let dshInvoked = false;
  const dshRunner = new DshHandRunner({
    executor: {
      async runTurn(req) {
        dshInvoked = true;
        assert.equal(req.readOnly, true);
        req.onEvent({ kind: 'init', externalConvId: 'dsh-conv-1', pid: process.pid, model: req.model, cwd: req.workspacePath });
        req.onEvent({ kind: 'result', status: 'SUCCESS', response: 'Executed by DshHandRunner' });
        return { status: 'completed', externalConvId: 'dsh-conv-1', replyText: 'Executed by DshHandRunner', numTurns: 1 };
      },
    },
  });

  const registry = new HandRunnerRegistry();
  registry.register(new AgyAcpRunner());
  registry.register(dshRunner, { isDefault: true });
  assert.deepEqual(registry.listKinds().sort(), ['agy-acp', 'dsh']);

  const acpRes = await registry.get('agy-acp').runTurn(
    {
      handSessionId: 'hs_acptest01',
      taskId: 'tsk_acptest01',
      workspacePath: repo,
      model: 'gemini-4-neon-high',
      mode: 'plan',
      sandbox: true,
      prompt: 'hi',
      signal: new AbortController().signal,
    },
    () => {},
  );
  assert.equal(acpRes.status, 'error');
  assert.match(acpRes.errorMessage, /AgyAcpRunner/);

  const node = new TailAgentNode({
    dataDir: dir,
    displayName: 'DSH Runner Node',
    agentHandle: 'dsh-node',
    peerHost: '127.0.0.1',
    peerPort: 0,
    enableMdns: false,
    enableTailnet: false,
    gcIntervalMs: 0,
    defaultNodeSettings: { handCli: 'dsh' },
    handRunner: dshRunner,
  });

  try {
    await node.start();
    const reg = await node.registerProject({ path: repo, name: 'dsh-repo' });
    const room = node.createRoom({ name: 'DSH Runner Room', peerIds: [] });
    await node.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: reg.matchedWorkspace.workspaceId });
    const draft = node.createTaskDraft({
      roomId: room.roomId,
      title: 'Run via DshHandRunner',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nExecute with DSH fallback runner',
      workspaceId: reg.matchedWorkspace.workspaceId,
    });
    node.confirmTask({ taskId: draft.task.taskId, expectedRev: 1 });
    const completed = await node.runTask(draft.task.taskId);
    assert.equal(dshInvoked, true);
    assert.equal(completed.status, 'completed');
    assert.match(completed.summary, /DshHandRunner/);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('v0.6.0 WP-3.1/3.3/3.4 security & cancel: room-guest WS task.dispatch gets 403+4403, GC/merge reject guest, remote task.cancel stops task', async () => {
  const dirA = tempDir('ta-m3-sec-a-');
  const dirB = tempDir('ta-m3-sec-b-');
  const dirGuest = tempDir('ta-m3-sec-g-');
  const repoA = tempDir('ta-m3-sec-ra-');
  const repoB = tempDir('ta-m3-sec-rb-');
  initGitRepo(repoA, 'https://github.com/xianxianxianyu/sec-demo.git');
  initGitRepo(repoB, 'https://github.com/xianxianxianyu/sec-demo.git');

  let releaseSlowTurn = null;
  const slowRunnerB = {
    kind: 'agy',
    async runTurn(spec, onEvent) {
      onEvent({ kind: 'init', externalConvId: 'conv-slow-b', pid: process.pid, model: spec.model, cwd: spec.workspacePath });
      if (spec.jsonSchema) {
        const plan = {
          workspaceDecision: 'reuse-main',
          sessionDecision: 'new-session',
          targetHandSessionId: null,
          branchSlug: 'slow',
          executionBrief: spec.prompt.slice(0, 120),
          reasoning: 'slow test',
        };
        return { status: 'completed', externalConvId: 'conv-slow-b', replyText: JSON.stringify(plan), structuredOutput: plan, exitCode: 0, durationMs: 5 };
      }
      return new Promise((resolveTurn) => {
        const timer = setTimeout(() => resolveTurn({ status: 'completed', externalConvId: 'conv-slow-b', replyText: 'late', exitCode: 0, durationMs: 100 }), 15_000);
        timer.unref();
        const done = () => {
          clearTimeout(timer);
          resolveTurn({ status: 'stopped', externalConvId: 'conv-slow-b', replyText: '', exitCode: null, durationMs: 20 });
        };
        releaseSlowTurn = done;
        spec.signal.addEventListener('abort', done, { once: true });
      });
    },
    async stop() {
      releaseSlowTurn?.();
    },
  };

  const nodeA = new TailAgentNode({
    dataDir: dirA,
    displayName: 'Host Sec',
    agentHandle: 'host-sec',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    gcIntervalMs: 0,
    tailscaleClient: new MockTailscaleClient({
      nodeId: 'n_sa', hostName: 'host-sec', dnsName: 'host-sec.ts.net', userId: 1, userLogin: 'owner@example.com', tailscaleIps: ['100.64.0.1'],
    }),
  });
  const nodeB = new TailAgentNode({
    dataDir: dirB,
    displayName: 'Remote Sec',
    agentHandle: 'remote-sec',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: true,
    gcIntervalMs: 0,
    tailscaleClient: new MockTailscaleClient({
      nodeId: 'n_sb', hostName: 'remote-sec', dnsName: 'remote-sec.ts.net', userId: 1, userLogin: 'owner@example.com', tailscaleIps: ['100.64.0.2'],
    }),
    handRunner: slowRunnerB,
  });
  const nodeGuest = new TailAgentNode({
    dataDir: dirGuest,
    displayName: 'Guest Sec',
    agentHandle: 'guest-sec',
    peerHost: '127.0.0.1',
    peerPort: 0,
    advertisedHosts: ['127.0.0.1'],
    enableMdns: false,
    enableTailnet: false,
    gcIntervalMs: 0,
  });

  try {
    await Promise.all([nodeA.start(), nodeB.start(), nodeGuest.start()]);

    // Pair A <-> B and promote to same-account.
    const pairCode = nodeA.createPairingCode();
    await nodeB.matchLan({ endpoint: `127.0.0.1:${nodeA.peerPort}`, code: pairCode.code });
    await waitFor(() => nodeA.listMatchedPeers().some((p) => p.peerId === nodeB.peerId && p.connected), 'A <-> B connected');
    await promotePeerToSameAccount(dirA, nodeB.peerId, 'owner@example.com', 'n_sb');
    await promotePeerToSameAccount(dirB, nodeA.peerId, 'owner@example.com', 'n_sa');

    const regA = await nodeA.registerProject({ path: repoA, name: 'sec-demo' });
    await nodeB.registerProject({ path: repoB, name: 'sec-demo' });
    const room = nodeA.createRoom({ name: 'Sec Room', peerIds: [nodeB.peerId] });
    await nodeA.bindWorkspaceToRoom({ roomId: room.roomId, workspaceId: regA.matchedWorkspace.workspaceId });
    await waitFor(() => nodeB.listRooms().some((r) => r.roomId === room.roomId), 'Sec room synced to B');

    // Admit nodeGuest via room-scoped LAN invite (no knock for test speed).
    const inv = nodeA.createRoomInvite({ roomId: room.roomId, ttlSeconds: 120, maxGuests: 1, requireKnock: false });
    const joinRes = await nodeGuest.joinLanRoom({ target: inv.shareLink, guestAlias: 'GuestOne' });
    assert.equal(joinRes.status, 'admitted');
    await waitFor(() => nodeA.listRoomGrants().some((g) => g.peerId === nodeGuest.peerId && g.connected), 'guest connected');

    // GC & Merge MUST reject room-guest actorPeerId with 403!
    const [audit] = await nodeA.runProjectGcAudit(regA.project.projectId);
    await assert.rejects(
      () => nodeA.confirmGcCleanup({ auditId: audit.auditId, actorPeerId: nodeGuest.peerId }),
      (err) => err.statusCode === 403,
    );
    const writeDraft = nodeA.createTaskDraft({
      roomId: room.roomId,
      title: 'Guest merge target',
      playbookName: 'feature',
      specMarkdown: '## Goal\nBlocked for guest',
      workspaceId: regA.matchedWorkspace.workspaceId,
    }).task;
    await assert.rejects(
      () => nodeA.executeTaskMerge({ taskId: writeDraft.taskId, actorPeerId: nodeGuest.peerId }),
      (err) => err.statusCode === 403,
    );

    // Raw room-guest WS sending task.dispatch must receive task.dispatch_ack(403, FORBIDDEN) and close 4403!
    const { readFileSync } = await import('node:fs');
    const { createPrivateKey, sign } = await import('node:crypto');
    const guestIdJson = JSON.parse(readFileSync(join(dirGuest, 'identity.json'), 'utf8'));
    const privKey = createPrivateKey({ key: Buffer.from(guestIdJson.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
    const wsOutcome = await new Promise((resolveOutcome, rejectOutcome) => {
      let ack = null;
      const ws = new WebSocket(`ws://127.0.0.1:${nodeA.peerPort}/tailagent-peer/ws`);
      const timer = setTimeout(() => { ws.terminate(); rejectOutcome(new Error('guest raw WS timeout')); }, 5000);
      timer.unref();
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'auth.challenge') {
          const clientNonce = randomBytes(24).toString('base64url');
          const canonical = JSON.stringify({
            challengeId: msg.challengeId,
            clientNonce,
            clientPeerId: guestIdJson.peerId,
            purpose: 'tailagent-ws-auth-client',
            scope: 'room-guest',
            scopedRoomId: room.roomId,
            serverNonce: msg.serverNonce,
            serverPeerId: nodeA.peerId,
            v: 1,
          });
          const sig = sign(null, Buffer.from(canonical), privKey).toString('base64');
          ws.send(JSON.stringify({
            type: 'auth.response',
            challengeId: msg.challengeId,
            clientPeerId: guestIdJson.peerId,
            clientNonce,
            signature: sig,
            endpoints: [],
            scope: 'room-guest',
            scopedRoomId: room.roomId,
            features: ['task-dispatch', 'fleet-telemetry'],
          }));
        } else if (msg.type === 'auth.ok') {
          ws.send(JSON.stringify({
            type: 'task.dispatch',
            requestId: 'req_g1',
            dispatchId: 'dsp_g1',
            originTaskId: writeDraft.taskId,
            roomId: room.roomId,
            projectSlug: 'sec-demo',
            title: 'Guest attack',
            playbookName: 'investigation',
            mode: 'read_only',
            sessionPolicy: 'fresh-blind',
            revisionNum: 1,
            revisionMarkdown: '## Goal\nBlocked',
          }));
        } else if (msg.type === 'task.dispatch_ack') {
          ack = msg;
        }
      });
      ws.on('close', (code) => {
        clearTimeout(timer);
        resolveOutcome({ ack, code });
      });
      ws.on('error', () => {});
    });
    assert.equal(wsOutcome.ack?.ok, false);
    assert.equal(wsOutcome.ack?.statusCode, 403);
    assert.equal(wsOutcome.ack?.code, 'FORBIDDEN');
    assert.equal(wsOutcome.code, 4403);

    // Remote task.cancel cleanly stops an in-flight remotely dispatched task!
    const slowTask = nodeA.createTaskDraft({
      roomId: room.roomId,
      title: 'Slow remote task',
      playbookName: 'investigation',
      specMarkdown: '## Goal\nWait for remote cancel',
      workspaceId: regA.matchedWorkspace.workspaceId,
    }).task;
    nodeA.confirmTask({ taskId: slowTask.taskId, expectedRev: 1 });
    const dispatched = await nodeA.dispatchTaskToPeer({ taskId: slowTask.taskId, targetPeerId: nodeB.peerId });
    assert.ok(dispatched.remoteTaskId);
    await waitFor(() => Boolean(releaseSlowTurn), 'remote slow task started on B');
    const cancelled = await nodeA.cancelRemoteTask(slowTask.taskId);
    assert.equal(cancelled.status, 'stopped');
    await waitFor(
      () => nodeB.getTaskDetail(dispatched.remoteTaskId).task.status === 'stopped',
      'remote task transitioned to stopped on B',
    );
  } finally {
    await Promise.allSettled([nodeA.stop(), nodeB.stop(), nodeGuest.stop()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirGuest, { recursive: true, force: true });
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
  }
});
