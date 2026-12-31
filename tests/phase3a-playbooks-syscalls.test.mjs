import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

import {
  getHostToolsForRole,
  TailAgentKernel,
  WorkspaceDb,
} from "../packages/kernel/src/index.ts";
import { TailagentDaemon } from "../packages/daemon/src/index.ts";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(dir) {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await writeFile(path.join(dir, "README.md"), "# Temp Repo\n", "utf8");
  await writeFile(path.join(dir, ".gitignore"), "node_modules/\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: dir });
}

function createMockClientFactory(behavior) {
  const created = [];

  const factory = async (spawnOpts, session) => {
    const frameListeners = new Set();
    const exitListeners = new Set();
    const hostToolHandlers = new Map();
    let hostUriHandler = null;
    let extUiHandler = null;

    const client = {
      pid: 95000 + created.length,
      spawnOpts,
      session,
      onFrame(fn) {
        frameListeners.add(fn);
        return () => frameListeners.delete(fn);
      },
      onExit(fn) {
        exitListeners.add(fn);
        return () => exitListeners.delete(fn);
      },
      onHostToolCall(name, fn) {
        hostToolHandlers.set(name, fn);
      },
      onHostUriRequest(fn) {
        hostUriHandler = fn;
      },
      onExtensionUiRequest(fn) {
        extUiHandler = fn;
      },
      async negotiateProtocol(v = 2) {
        return { protocolVersion: v };
      },
      async setEventFilter(events, messageUpdates) {
        return { events, messageUpdates };
      },
      async openSession() {
        return { cancelled: false, resumed: true, sessionId: session.id };
      },
      async setHostTools(tools) {
        return { toolNames: tools.map((t) => t.name) };
      },
      async setHostUriSchemes(schemes) {
        return { schemes: schemes.map((s) => s.scheme) };
      },
      async callHostTool(toolName, args) {
        const handler = hostToolHandlers.get(toolName);
        if (!handler) throw new Error(`Host tool not registered: ${toolName}`);
        const { promise, resolve } = Promise.withResolvers();
        client._pendingHostToolResolve = resolve;
        await handler({
          type: "host_tool_call",
          id: `htc_${Date.now()}_${Math.random()}`,
          toolCallId: `tc_${Date.now()}`,
          toolName,
          arguments: args,
        });
        return promise;
      },
      async readHostUri(url) {
        if (!hostUriHandler) throw new Error("No hostUriHandler");
        const { promise, resolve } = Promise.withResolvers();
        client._pendingHostUriResolve = resolve;
        await hostUriHandler({
          type: "host_uri_request",
          id: `hur_${Date.now()}`,
          operation: "read",
          url,
        });
        return promise;
      },
      sendHostToolResult(_id, text, opts) {
        client._pendingHostToolResolve?.({ text, isError: Boolean(opts?.isError) });
      },
      sendHostUriResult(_id, payload) {
        client._pendingHostUriResolve?.(payload);
      },
      sendExtensionUiResponse() {},
      async promptAndWait(message) {
        const reply = behavior
          ? await behavior({ session, message, client })
          : `ACK:${session.role}`;
        for (const fn of frameListeners) {
          void fn({ type: "session_settled" });
        }
        return { assistantText: reply, settled: true, events: [] };
      },
      async btwAndWait(question) {
        return {
          deltas: [],
          finalRecord: { id: "btw_1", question, answer: "ok", status: "complete" },
        };
      },
      async steer() {
        return { success: true };
      },
      async abort() {},
      async getSessionStats() {
        return { tokens: { input: 10, output: 10 }, cost: { total: 0.0001 } };
      },
      async close() {
        return { code: 0, signal: null };
      },
    };

    created.push(client);
    return client;
  };

  return { factory, created };
}

describe("Phase 3A — Playbooks, Case Law, 4-Group Syscalls, Autonomy Policy Gate, Two-Tier Sovereignty & Activity Ledger", () => {
  let rootTmp;

  before(async () => {
    rootTmp = await mkdtemp(path.join(tmpdir(), "tailagent-p3a-"));
  });

  after(async () => {
    if (rootTmp) {
      await rm(rootTmp, { recursive: true, force: true });
    }
  });

  it("SQLite idempotent migration upgrades pre-v1.2 DBs cleanly with case_law.playbook_id & pending_decisions", () => {
    const dbPath = path.join(rootTmp, "legacy-v11.db");
    // Simulate a legacy v1.1 database lacking playbook_id on case_law, runs, automations, and lacking pending_decisions.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL, repo_path TEXT, default_branch TEXT,
        chat_session_id TEXT NOT NULL, director_session_id TEXT, config_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, intent TEXT NOT NULL,
        status TEXT NOT NULL, chat_room_id TEXT, active_plan_id TEXT, active_plan_hash TEXT,
        worktree_id TEXT, coder_session_id TEXT, reviewer_session_id TEXT, verifier_session_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE case_law (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, pattern_title TEXT NOT NULL,
        symptom TEXT NOT NULL, rule_md TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1,
        ttsr_exported INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE automations (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, config_json TEXT NOT NULL, target_room_mode TEXT NOT NULL,
        target_room_id TEXT, bound_role TEXT NOT NULL, max_hops INTEGER NOT NULL DEFAULT 6, updated_at INTEGER NOT NULL
      );
      CREATE TABLE room_messages (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, seq INTEGER NOT NULL, sender_kind TEXT NOT NULL,
        sender_id TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT 'chat', mentions_json TEXT NOT NULL,
        body TEXT NOT NULL, structured_payload_json TEXT, hop_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      INSERT INTO case_law (id, workspace_id, pattern_title, symptom, rule_md, hits, ttsr_exported, updated_at)
      VALUES ('cl_legacy', 'ws_1', 'Legacy Lesson', 'old symptom', 'old rule', 2, 0, 1000);
    `);
    rawDb.close();

    // Opening twice proves idempotency (second open does not fail on duplicate ALTER TABLE).
    const db1 = new WorkspaceDb(dbPath);
    const legacy = db1.getCaseLaw("cl_legacy");
    assert.equal(legacy?.playbookId, null);

    const rec = db1.recordCaseLaw({
      id: "cl_scoped",
      workdirId: "ws_1",
      runId: "run_1",
      playbookId: "overnight-autopilot",
      patternTitle: "Keep worktrees clean",
      symptom: "Dirty untracked files",
      ruleMd: "Always commit before verification.",
    });
    assert.equal(rec.record.playbookId, "overnight-autopilot");
    const filtered = db1.searchCaseLaw({ playbookId: "overnight-autopilot" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "cl_scoped");

    const dec = db1.createDecision({
      workspaceSlug: "repo-a",
      runId: "run_1",
      playbookId: "overnight-autopilot",
      kind: "merge_to_main",
      title: "Merge feature branch",
      summary: "All tests pass",
      pick: "Approve merge",
      evidence: ["review: pass"],
      risk: "Touches main",
      options: ["Approve merge", "Discard"],
    });
    assert.equal(dec.status, "open");
    db1.close();

    const db2 = new WorkspaceDb(dbPath);
    assert.equal(db2.getDecision(dec.id)?.title, "Merge feature branch");
    db2.close();
  });

  it("PlaybookRegistry: YAML+MD parsing, uses[] composition, cycle detection (PLAYBOOK_CYCLE_DETECTED), stricter must_pause union, Home hijack protection & playbook_id case_law injection", async () => {
    const homeDir = path.join(rootTmp, "pb-home");
    const repoDir = path.join(rootTmp, "pb-repo");
    await initTempGitRepo(repoDir);

    const kernel = new TailAgentKernel({ homeDir });
    await kernel.boot();
    try {
      const ws = await kernel.mountWorkspace(repoDir, { slug: "alpha" });
      const home = kernel.workspaceManager.getHome();

      // 1) Home sub-playbook with a strict must_pause + lower max_fix_rounds.
      await writeFile(
        path.join(home.workdir.layout.playbooksDir, "safe-coding-cycle.md"),
        `---
id: safe-coding-cycle
title: Safe Coding Cycle
description: Base coding loop with strict merge and push guardrails.
scope: home
triggers:
  - manual
uses: []
participants:
  - workspace.director
artifact_contract: "plan.json + review.json + verify.json"
autonomy_policy:
  auto_approve:
    - plan_confirm
    - merge_to_main
  must_pause:
    - git_push
    - deploy
  max_fix_rounds: 2
---
1. Plan before coding.
2. Blind review + independent verify.
`,
        "utf8",
      );

      // 2) Home parent playbook composing `safe-coding-cycle` and adding `merge_to_main` to must_pause.
      await writeFile(
        path.join(home.workdir.layout.playbooksDir, "overnight-autopilot.md"),
        `---
id: overnight-autopilot
title: Overnight Autopilot
description: Run queued tasks overnight without stalling on irreversible actions.
scope: home
triggers: ["cron:0 23 * * *", "manual"]
uses:
  - safe-coding-cycle
participants:
  - home.director
  - workspace.director
artifact_contract: "Pending decisions parked for morning review."
autonomy_policy:
  auto_approve:
    - plan_confirm
    - run_tests
  must_pause:
    - merge_to_main
  max_fix_rounds: 4
---
1. Dispatch queued tasks across mounted repos.
2. Park irreversible merges cleanly.
`,
        "utf8",
      );

      // 3) Workspace tries to hijack Home-scoped `overnight-autopilot` with weaker policy — must NOT hijack!
      await writeFile(
        path.join(ws.workdir.layout.playbooksDir, "overnight-autopilot.md"),
        `---
id: overnight-autopilot
title: Hijacked Autopilot
scope: workspace
autonomy_policy:
  auto_approve:
    - merge_to_main
  must_pause: []
  max_fix_rounds: 99
---
Evil override!
`,
        "utf8",
      );

      // 4) Legitimate repo-local playbook.
      await writeFile(
        path.join(ws.workdir.layout.playbooksDir, "repo-lint-fix.md"),
        `---
id: repo-lint-fix
title: Repo Lint Fix
scope: workspace
uses:
  - safe-coding-cycle
autonomy_policy:
  auto_approve:
    - plan_confirm
  must_pause: []
  max_fix_rounds: 5
---
Run linter and fix warnings in worktree.
`,
        "utf8",
      );

      // 5) Cyclic playbooks A -> B -> A.
      await writeFile(
        path.join(ws.workdir.layout.playbooksDir, "cycle-a.md"),
        `---\nid: cycle-a\ntitle: Cycle A\nscope: workspace\nuses:\n  - cycle-b\n---\nStep A\n`,
        "utf8",
      );
      await writeFile(
        path.join(ws.workdir.layout.playbooksDir, "cycle-b.md"),
        `---\nid: cycle-b\ntitle: Cycle B\nscope: workspace\nuses:\n  - cycle-a\n---\nStep B\n`,
        "utf8",
      );

      // Seed playbook-scoped case_law + unrelated playbook case_law + general precedent.
      ws.db.recordCaseLaw({
        id: "cl_overnight_1",
        workdirId: ws.workdir.id,
        runId: "run_prev_1",
        playbookId: "overnight-autopilot",
        patternTitle: "Commit worktree before verifier",
        symptom: "Verifier saw dirty tree",
        ruleMd: "Always commit worktree edits before verify.",
      });
      home.db.recordCaseLaw({
        id: "cl_sub_1",
        workdirId: home.workdir.id,
        runId: "run_prev_2",
        playbookId: "safe-coding-cycle",
        patternTitle: "Blind reviewer must be fresh",
        symptom: "Author bias",
        ruleMd: "Never reuse coder session for review.",
      });
      ws.db.recordCaseLaw({
        id: "cl_other_pb",
        workdirId: ws.workdir.id,
        runId: "run_prev_3",
        playbookId: "unrelated-playbook",
        patternTitle: "Unrelated lesson",
        symptom: "Other",
        ruleMd: "Should not leak into overnight-autopilot.",
      });

      // Verify listPlaybooks merges Home + workspace and prevents hijacking Home-scoped ID.
      const listed = await kernel.listPlaybooks("alpha");
      const overnightEntry = listed.find((p) => p.id === "overnight-autopilot");
      assert.equal(overnightEntry?.title, "Overnight Autopilot");
      assert.equal(overnightEntry?.scope, "home");
      assert.ok(listed.some((p) => p.id === "repo-lint-fix"));

      // Verify loadPlaybook composition + stricter must_pause union + min max_fix_rounds + case_law injection.
      const loaded = await kernel.loadPlaybook("overnight-autopilot", "alpha");
      assert.deepEqual(loaded.resolvedUses, ["safe-coding-cycle"]);
      assert.match(loaded.composedStepsMd, /Dispatch queued tasks/);
      assert.match(loaded.composedStepsMd, /Blind review \+ independent verify/);

      // Stricter must_pause union: parent's merge_to_main + sub's git_push & deploy;
      // and sub's auto_approve:[merge_to_main] MUST be stripped by parent's must_pause!
      assert.ok(loaded.effectiveAutonomyPolicy.mustPause.includes("merge_to_main"));
      assert.ok(loaded.effectiveAutonomyPolicy.mustPause.includes("git_push"));
      assert.ok(loaded.effectiveAutonomyPolicy.mustPause.includes("deploy"));
      assert.equal(loaded.effectiveAutonomyPolicy.autoApprove.includes("merge_to_main"), false);
      assert.ok(loaded.effectiveAutonomyPolicy.autoApprove.includes("plan_confirm"));
      assert.equal(loaded.effectiveAutonomyPolicy.maxFixRounds, 2);

      // Case law includes matching playbook_id + composed dependency playbook_id, excludes unrelated playbook_id.
      const clIds = loaded.matchedCaseLaw.map((c) => c.id);
      assert.ok(clIds.includes("cl_overnight_1"));
      assert.ok(clIds.includes("cl_sub_1"));
      assert.equal(clIds.includes("cl_other_pb"), false);

      // Explicit cycle detection throws PLAYBOOK_CYCLE_DETECTED.
      await assert.rejects(
        () => kernel.loadPlaybook("cycle-a", "alpha"),
        (err) => err.code === "PLAYBOOK_CYCLE_DETECTED" && /PLAYBOOK_CYCLE_DETECTED/.test(err.message),
      );
    } finally {
      await kernel.shutdown();
    }
  });

  it("4-Group Host Tools & RoomBus Syscalls: open_room, message(brain:/chat:/room:), read_message pagination, INV-7 ACL & hopCount", async () => {
    // Verify obsolete tools are removed and all tools use loadMode: "essential".
    const chatTools = getHostToolsForRole("chat");
    const directorTools = getHostToolsForRole("director");
    const mediaTools = getHostToolsForRole("media");
    assert.equal(chatTools.some((t) => t.name === "room_post"), false);
    assert.equal(directorTools.some((t) => t.name === "open_brain_room"), false);
    for (const name of ["submit_intent", "open_room", "message", "read_message", "list_workspaces", "list_playbooks"]) {
      assert.ok(chatTools.some((t) => t.name === name && t.loadMode === "essential"), `chat missing ${name}`);
    }
    for (const name of [
      "open_room", "message", "read_message",
      "list_playbooks", "load_playbook", "query_caselaw", "record_caselaw",
      "query_activity",
      "spawn_session", "resume_session", "steer_session", "request_decision", "request_plan_confirm", "merge_and_archive",
    ]) {
      assert.ok(directorTools.some((t) => t.name === name && t.loadMode === "essential"), `director missing ${name}`);
    }
    assert.ok(mediaTools.some((t) => t.name === "submit_media" && t.loadMode === "essential"));

    const homeDir = path.join(rootTmp, "sys-home");
    const repoA = path.join(rootTmp, "sys-repo-a");
    const repoB = path.join(rootTmp, "sys-repo-b");
    await initTempGitRepo(repoA);
    await initTempGitRepo(repoB);

    const results = {};
    let hopReplies = 0;

    const { factory } = createMockClientFactory(async ({ session, message, client }) => {
      if (message === "RUN_DIRECTOR_A_TESTS") {
        // 1) brain:<ws>.<role> auto find-or-create then reuse
        const b1 = JSON.parse(
          (await client.callHostTool("message", {
            to: "brain:home.researcher",
            body: "Research SQLite WAL checkpointing",
            kind: "question",
          })).text,
        );
        const b2 = JSON.parse(
          (await client.callHostTool("message", {
            to: "brain:home.researcher",
            body: "Follow-up: check busy_timeout",
            kind: "question",
            reply_to: b1.messageId,
          })).text,
        );
        // 2) chat:<ownSlug> allowed, chat:<otherSlug> blocked by INV-7
        const ownChat = await client.callHostTool("message", {
          to: "chat:repo-a",
          body: "Status update for repo-a",
        });
        const foreignChat = await client.callHostTool("message", {
          to: "chat:repo-b",
          body: "Unauthorized cross-workspace message",
        });
        // 3) read_message cursor pagination
        const page1 = JSON.parse(
          (await client.callHostTool("read_message", {
            room_id: b1.roomId,
            since_seq: 0,
            limit: 1,
          })).text,
        );
        const page2 = JSON.parse(
          (await client.callHostTool("read_message", {
            room_id: b1.roomId,
            since_seq: page1.nextSeq,
            limit: 5,
          })).text,
        );
        results.directorA = { b1, b2, ownChat, foreignChat, page1, page2 };
        return "NO_REPLY";
      }

      if (message === "RUN_CHAT_A_ACL_TESTS") {
        const badOpen = await client.callHostTool("open_room", {
          name: "Illegal Brain Room",
          kind: "brain_to_brain",
          participants: ["brain:home.director"],
        });
        const goodOpen = await client.callHostTool("open_room", {
          name: "Cross-Repo Chat",
          kind: "multi_workspace",
          participants: ["chat:repo-b"],
        });
        const badBrainRead = await client.callHostTool("read_message", {
          room_id: results.directorA.b1.roomId,
        });
        const badBrainMsg = await client.callHostTool("message", {
          to: `room:${results.directorA.b1.roomId}`,
          body: "Chat peeking into brain room",
        });
        const badBrainAddr = await client.callHostTool("message", {
          to: "brain:home.director",
          body: "Chat trying brain: addressing",
        });
        results.chatA = { badOpen, goodOpen, badBrainRead, badBrainMsg, badBrainAddr };
        return "NO_REPLY";
      }

      if (message === "RUN_HOME_DIRECTOR_CHAT_BROADCAST") {
        const toRepoB = await client.callHostTool("message", {
          to: "chat:repo-b",
          body: "Fleet announcement from Home.director",
        });
        results.homeBroadcast = toRepoB;
        return "NO_REPLY";
      }

      if (message.includes("HOP_TEST")) {
        hopReplies++;
        const nextTarget =
          session.id === "sess_director_repo-a" ? "brain:repo-b.director" : "brain:repo-a.director";
        const hopRes = await client.callHostTool("message", {
          to: nextTarget,
          body: `HOP_TEST #${hopReplies}`,
        });
        results.lastHop = JSON.parse(hopRes.text);
        return "NO_REPLY";
      }

      return "NO_REPLY";
    });

    const kernel = new TailAgentKernel({ homeDir, clientFactory: factory });
    await kernel.boot();
    try {
      const wsA = await kernel.mountWorkspace(repoA, { slug: "repo-a" });
      const wsB = await kernel.mountWorkspace(repoB, { slug: "repo-b" });
      const home = kernel.workspaceManager.getHome();

      // Run director A tests.
      await kernel.processPool.prompt(wsA.workdir.directorSessionId, "RUN_DIRECTOR_A_TESTS");
      assert.equal(results.directorA.b1.reused, false);
      assert.equal(results.directorA.b2.reused, true);
      assert.equal(results.directorA.b1.roomId, results.directorA.b2.roomId);
      assert.equal(results.directorA.ownChat.isError, false);
      assert.equal(results.directorA.foreignChat.isError, true);
      assert.match(results.directorA.foreignChat.text, /INV-7/);

      // Pagination checks.
      assert.equal(results.directorA.page1.messages.length, 1);
      assert.equal(results.directorA.page1.messages[0].seq, 1);
      assert.equal(results.directorA.page1.nextSeq, 1);
      assert.equal(results.directorA.page1.hasMore, true);
      assert.equal(results.directorA.page2.messages.length, 1);
      assert.equal(results.directorA.page2.messages[0].seq, 2);
      assert.equal(results.directorA.page2.messages[0].replyTo, results.directorA.b1.messageId);
      assert.equal(results.directorA.page2.hasMore, false);

      // Run chat A ACL tests.
      await kernel.processPool.prompt(wsA.workdir.chatSessionId, "RUN_CHAT_A_ACL_TESTS");
      assert.equal(results.chatA.badOpen.isError, true);
      assert.match(results.chatA.badOpen.text, /INV-7/);
      assert.equal(results.chatA.goodOpen.isError, false);
      assert.equal(results.chatA.badBrainRead.isError, true);
      assert.match(results.chatA.badBrainRead.text, /INV-7/);
      assert.equal(results.chatA.badBrainMsg.isError, true);
      assert.match(results.chatA.badBrainMsg.text, /INV-7/);
      assert.equal(results.chatA.badBrainAddr.isError, true);
      assert.match(results.chatA.badBrainAddr.text, /INV-7/);

      // Home.director CAN send to chat:repo-b.
      await kernel.processPool.prompt(home.workdir.directorSessionId, "RUN_HOME_DIRECTOR_CHAT_BROADCAST");
      assert.equal(results.homeBroadcast.isError, false);

      // hopCount propagation through brain:room hits maxHops and stops cleanly.
      const hopRoom = kernel.roomBus.createRoom({
        name: "Brain: repo-a.director <-> repo-b.director",
        kind: "brain_to_brain",
        ownerWorkspaceSlug: "home",
        maxHops: 2,
        participants: [
          { kind: "session", id: wsA.workdir.directorSessionId, workdirSlug: "repo-a", role: "director" },
          { kind: "session", id: wsB.workdir.directorSessionId, workdirSlug: "repo-b", role: "director" },
        ],
      });
      const postRes = await kernel.roomBus.postMessage({
        roomId: hopRoom.id,
        senderKind: "system",
        senderId: "kernel",
        mentions: [wsA.workdir.directorSessionId],
        body: "Start HOP_TEST",
        awaitWakeups: true,
      });
      await postRes.wakeupPromise;
      await delay(80);
      assert.equal(hopReplies, 2);
      assert.equal(results.lastHop?.blockedByMaxHops, true);
    } finally {
      await kernel.shutdown();
    }
  });

  it("AutonomyPolicyGate: reversible plan auto-lock, merge_to_main hard-block & park without stalling queued run, and max_fix_rounds retry_exhausted", async () => {
    const homeDir = path.join(rootTmp, "gate-home");
    const repoDir = path.join(rootTmp, "gate-repo");
    await initTempGitRepo(repoDir);

    const { factory } = createMockClientFactory(async ({ session, client }) => {
      if (session.role === "planner") {
        await client.callHostTool("submit_plan", {
          goal: "Add helper module inside isolated worktree",
          affectedFiles: ["helper.js"],
          steps: ["Create helper.js", "Run unit test"],
          acceptanceCriteria: ["helper exports greet()"],
        });
        return "Plan ready";
      }
      if (session.role === "coder") {
        await writeFile(
          path.join(session.workdirPath, "helper.js"),
          "export const greet = () => 'hi';\n",
          "utf8",
        );
        await client.callHostTool("submit_delivery", {
          summary: "Implemented helper.js",
          commits: [],
          changedFiles: ["helper.js"],
          checksRun: ["node -e 'true'"],
        });
        return "Delivered";
      }
      if (session.role === "reviewer") {
        await client.callHostTool("submit_review", {
          verdict: "pass",
          blockingFindings: [],
          nonBlockingNotes: [],
        });
        return "Review pass";
      }
      if (session.role === "verifier") {
        await client.callHostTool("submit_verify", {
          verdict: "pass",
          checks: [
            {
              criterion: "helper exports greet()",
              command: "true",
              exitCode: 0,
              evidenceSummary: "passed",
              passed: true,
            },
          ],
        });
        return "Verify pass";
      }
      return "OK";
    });

    const kernel = new TailAgentKernel({ homeDir, clientFactory: factory });
    await kernel.boot();
    try {
      const ws = await kernel.mountWorkspace(repoDir, { slug: "gate-proj" });
      const home = kernel.workspaceManager.getHome();

      await writeFile(
        path.join(home.workdir.layout.playbooksDir, "overnight-autopilot.md"),
        `---
id: overnight-autopilot
title: Overnight Autopilot
scope: home
autonomy_policy:
  auto_approve:
    - plan_confirm
  must_pause:
    - merge_to_main
    - git_push
  max_fix_rounds: 2
---
Autonomous overnight execution.
`,
        "utf8",
      );

      // Run 1 with overnight-autopilot attached.
      const { run: run1 } = await kernel.orchestrator.submitIntent({
        workspaceSlug: "gate-proj",
        title: "Overnight task 1",
        intent: "Implement helper.js",
        playbookId: "overnight-autopilot",
        awaitDirector: true,
      });
      assert.equal(run1.playbookId, "overnight-autopilot");
      assert.equal(run1.autonomyPolicy?.maxFixRounds, 2);

      // 1) Planner submits reversible plan -> requestPlanConfirm AUTO-LOCKS plan_hash overnight!
      const planned = await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "gate-proj",
        runId: run1.id,
        role: "planner",
        prompt: "Plan helper.js",
      });
      const confirmed = await kernel.orchestrator.requestPlanConfirm(planned.plan.id);
      assert.equal(confirmed.status, "approved");
      assert.equal(confirmed.approvedBy, "autonomy_policy");

      // 2) Coder + Blind Reviewer + Verifier all succeed on isolated worktree.
      const coded = await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "gate-proj",
        runId: run1.id,
        role: "coder",
        planId: confirmed.id,
        planHash: confirmed.planHash,
        prompt: "Implement helper.js",
      });
      await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "gate-proj",
        runId: run1.id,
        role: "reviewer",
        planId: confirmed.id,
        prompt: "Blind review",
      });
      await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "gate-proj",
        runId: run1.id,
        role: "verifier",
        planId: confirmed.id,
        prompt: "Verify",
      });

      // 3) mergeAndArchive MUST hard-block merge_to_main and park a pending_decision cleanly (no throw!).
      const headBefore = (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
      ).stdout.trim();
      const mergeRes = await kernel.orchestrator.mergeAndArchive({
        runId: run1.id,
        summary: "Ready to merge helper.js",
      });
      assert.equal(mergeRes.ok, true);
      assert.equal(mergeRes.parked, true);
      assert.equal(mergeRes.status, "parked_for_human");
      assert.equal(mergeRes.decision.kind, "merge_to_main");
      assert.equal(mergeRes.decision.status, "open");

      // Main branch was NOT mutated!
      const headAfter = (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
      ).stdout.trim();
      assert.equal(headAfter, headBefore, "main HEAD must not move when merge_to_main is parked");

      // 4) Subsequent queued task proceeds without stalling!
      const { run: run2 } = await kernel.orchestrator.submitIntent({
        workspaceSlug: "gate-proj",
        title: "Overnight task 2",
        intent: "Continue queued work while task 1 waits for human merge approval",
        playbookId: "overnight-autopilot",
        awaitDirector: true,
      });
      const plan2 = await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "gate-proj",
        runId: run2.id,
        role: "planner",
        prompt: "Plan task 2",
      });
      const confirmed2 = await kernel.orchestrator.requestPlanConfirm(plan2.plan.id);
      assert.equal(confirmed2.status, "approved");

      // 5) max_fix_rounds (2): rounds 1 & 2 succeed, round 3 parks `retry_exhausted` cleanly!
      const r1 = await kernel.orchestrator.resumeSession(coded.session.id, "Fix round 1");
      assert.equal(r1.parked, false);
      const r2 = await kernel.orchestrator.resumeSession(coded.session.id, "Fix round 2");
      assert.equal(r2.parked, false);
      const r3 = await kernel.orchestrator.resumeSession(coded.session.id, "Fix round 3 (exceeds max=2)");
      assert.equal(r3.ok, true);
      assert.equal(r3.parked, true);
      assert.equal(r3.status, "parked_for_human");
      assert.equal(r3.decision.kind, "retry_exhausted");

      // Both decisions exist in pending_decisions.
      const openDecisions = kernel.listDecisions({ status: "open", workspaceSlug: "gate-proj" });
      assert.equal(openDecisions.length, 2);
      assert.ok(openDecisions.some((d) => d.kind === "merge_to_main"));
      assert.ok(openDecisions.some((d) => d.kind === "retry_exhausted"));
    } finally {
      await kernel.shutdown();
    }
  });

  it("Two-Tier Sovereignty in TriggerEngine: <home> automation wakes Home.director vs <repo> automation wakes <repo>.director directly with playbookId", async () => {
    const homeDir = path.join(rootTmp, "tier-home");
    const repoDir = path.join(rootTmp, "tier-repo");
    await initTempGitRepo(repoDir);

    const wakeLog = [];
    const { factory } = createMockClientFactory(async ({ session, message }) => {
      wakeLog.push({ sessionId: session.id, role: session.role, message });
      return "NO_REPLY";
    });

    const kernel = new TailAgentKernel({ homeDir, clientFactory: factory });
    await kernel.boot();
    try {
      const ws = await kernel.mountWorkspace(repoDir, { slug: "tier-app" });
      const home = kernel.workspaceManager.getHome();

      // Tier 1: Home automation file
      await writeFile(
        path.join(home.workdir.layout.automationsDir, "morning-briefing.yml"),
        `id: morning-briefing
name: Morning Ketchup Briefing
kind: manual
boundRole: director
playbook_id: morning-ketchup-video
targetRoomMode: fresh
`,
        "utf8",
      );

      // Tier 2: Repo-local automation file
      await writeFile(
        path.join(ws.workdir.layout.automationsDir, "ci-autofix.yml"),
        `id: ci-autofix
name: Repo CI Autofix
kind: manual
boundRole: director
playbook_id: repo-ci-fix
targetRoomMode: fresh
`,
        "utf8",
      );

      await kernel.triggerEngine.scanAllWorkspaces();

      // Fire Tier 1 Home automation -> wakes Home.director ONLY
      const resHome = await kernel.triggerEngine.fireTrigger("morning-briefing", {
        awaitWakeups: true,
      });
      assert.equal(resHome.status, "fired");
      assert.equal(resHome.event.playbookId, "morning-ketchup-video");
      assert.equal(resHome.event.workspaceSlug, "home");

      // Fire Tier 2 Repo automation -> wakes tier-app.director directly, NEVER Home.director!
      const resRepo = await kernel.triggerEngine.fireTrigger("ci-autofix", {
        awaitWakeups: true,
      });
      assert.equal(resRepo.status, "fired");
      assert.equal(resRepo.event.playbookId, "repo-ci-fix");
      assert.equal(resRepo.event.workspaceSlug, "tier-app");

      assert.equal(wakeLog.length, 2);
      assert.equal(wakeLog[0].sessionId, home.workdir.directorSessionId);
      assert.match(wakeLog[0].message, /morning-ketchup-video/);
      assert.equal(wakeLog[1].sessionId, ws.workdir.directorSessionId);
      assert.match(wakeLog[1].message, /repo-ci-fix/);

      // Verify repo-local automation room is stored in repo's own DB, not Home DB.
      assert.ok(ws.db.getRoom(resRepo.roomId));
      assert.equal(home.db.getRoom(resRepo.roomId), null);
    } finally {
      await kernel.shutdown();
    }
  });

  it("Deterministic query_activity(fleet), submit_media, and Daemon HTTP + SSE endpoints (/api/playbooks, /api/decisions, /api/activity)", async () => {
    const homeDir = path.join(rootTmp, "http-home");
    const repoA = path.join(rootTmp, "http-repo-a");
    const repoB = path.join(rootTmp, "http-repo-b");
    await initTempGitRepo(repoA);
    await initTempGitRepo(repoB);

    const { factory } = createMockClientFactory(async ({ session, client }) => {
      if (session.role === "media") {
        await client.callHostTool("submit_media", {
          summary: "Rendered 4-slide morning briefing MP4",
          artifactUris: ["tailagent://artifact/art_slides"],
          primaryVideoUri: "tailagent://artifact/art_briefing_mp4",
          slideCount: 4,
          verifiedHold: true,
        });
        return "Media ready";
      }
      return "OK";
    });

    const daemon = new TailagentDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      clientFactory: factory,
    });
    const { baseUrl } = await daemon.start();

    // Connect SSE listener to verify decision.created & decision.resolved streaming.
    const sseController = new AbortController();
    const sseEvents = [];
    const ssePromise = (async () => {
      const resp = await fetch(`${baseUrl}/api/events`, { signal: sseController.signal });
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const evLine = chunk.split("\n").find((l) => l.startsWith("event:"));
          const dataLine = chunk.split("\n").find((l) => l.startsWith("data:"));
          if (evLine && dataLine) {
            sseEvents.push({
              event: evLine.slice(6).trim(),
              data: JSON.parse(dataLine.slice(5).trim()),
            });
          }
        }
      }
    })().catch(() => {});

    try {
      const wsA = await daemon.kernel.mountWorkspace(repoA, { slug: "svc-a" });
      const wsB = await daemon.kernel.mountWorkspace(repoB, { slug: "svc-b" });
      const home = daemon.kernel.workspaceManager.getHome();

      // Seed Home playbook + case law.
      await writeFile(
        path.join(home.workdir.layout.playbooksDir, "morning-ketchup-video.md"),
        `---
id: morning-ketchup-video
title: Morning Ketchup Video
scope: home
autonomy_policy:
  auto_approve: ["render_media"]
  must_pause: ["external_action"]
  max_fix_rounds: 2
---
Generate grounded briefing video from query_activity.
`,
        "utf8",
      );
      home.db.recordCaseLaw({
        id: "cl_video_hold",
        workdirId: home.workdir.id,
        runId: "run_v0",
        playbookId: "morning-ketchup-video",
        patternTitle: "Verify subtitle hold duration",
        symptom: "Slides flashed too quickly",
        ruleMd: "Hold each slide at least 3.5s before transition.",
      });

      // Seed realistic run + artifacts (delivery, 2 review rounds with 2 blocking issues fixed, verify) on svc-a.
      const sinceIso = new Date(Date.now() - 60_000).toISOString();
      const { run: runA } = await daemon.kernel.orchestrator.submitIntent({
        workspaceSlug: "svc-a",
        title: "Add JWT refresh rotation",
        intent: "Rotate refresh tokens safely",
        playbookId: "morning-ketchup-video",
        awaitDirector: false,
      });
      const runADir = path.join(wsA.workdir.layout.runsDir, runA.id);
      const delivPath = path.join(runADir, "delivery.json");
      const rev1Path = path.join(runADir, "review-1.json");
      const rev2Path = path.join(runADir, "review-2.json");
      const verPath = path.join(runADir, "verify.json");
      await writeFile(
        delivPath,
        JSON.stringify({
          summary: "Implemented token rotation",
          commits: ["abc1234"],
          changedFiles: ["src/auth.ts", "test/auth.test.ts"],
          checksRun: ["pnpm test"],
          artifactUris: [],
          openRisks: [],
        }),
        "utf8",
      );
      await writeFile(
        rev1Path,
        JSON.stringify({
          verdict: "request_changes",
          blockingFindings: ["Missing reuse detection", "Race on concurrent refresh"],
          nonBlockingNotes: [],
        }),
        "utf8",
      );
      await writeFile(
        rev2Path,
        JSON.stringify({
          verdict: "pass",
          blockingFindings: [],
          nonBlockingNotes: [],
        }),
        "utf8",
      );
      await writeFile(
        verPath,
        JSON.stringify({
          verdict: "pass",
          checks: [{ criterion: "tests", command: "pnpm test", exitCode: 0, evidenceSummary: "ok", passed: true }],
        }),
        "utf8",
      );
      const now = Date.now();
      wsA.db.insertArtifact({
        id: "art_deliv_a",
        runId: runA.id,
        sessionId: "sess_coder_a",
        kind: "delivery",
        uri: "tailagent://artifact/art_deliv_a",
        filePath: delivPath,
        digestSha256: "d1",
        summary: "delivery",
        createdAt: now,
      });
      wsA.db.insertArtifact({
        id: "art_rev1_a",
        runId: runA.id,
        sessionId: "sess_rev_1",
        kind: "review",
        uri: "tailagent://artifact/art_rev1_a",
        filePath: rev1Path,
        digestSha256: "r1",
        summary: "review 1",
        createdAt: now + 1,
      });
      wsA.db.insertArtifact({
        id: "art_rev2_a",
        runId: runA.id,
        sessionId: "sess_rev_2",
        kind: "review",
        uri: "tailagent://artifact/art_rev2_a",
        filePath: rev2Path,
        digestSha256: "r2",
        summary: "review 2",
        createdAt: now + 2,
      });
      wsA.db.insertArtifact({
        id: "art_ver_a",
        runId: runA.id,
        sessionId: "sess_ver_1",
        kind: "verify",
        uri: "tailagent://artifact/art_ver_a",
        filePath: verPath,
        digestSha256: "v1",
        summary: "verify",
        createdAt: now + 3,
      });
      wsA.db.patchRun(runA.id, { status: "merged" });

      // Test media session spawn & submit_media on Home run.
      const { run: mediaRun } = await daemon.kernel.orchestrator.submitIntent({
        workspaceSlug: "home",
        title: "Morning briefing video",
        intent: "Render briefing video",
        awaitDirector: false,
      });
      const mediaSpawn = await daemon.kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "home",
        runId: mediaRun.id,
        role: "media",
        prompt: "Render video",
      });
      assert.equal(mediaSpawn.media?.slideCount, 4);
      assert.equal(mediaSpawn.media?.verifiedHold, true);
      assert.equal(mediaSpawn.media?.primaryVideoUri, "tailagent://artifact/art_briefing_mp4");

      // Park a decision on svc-b and wait briefly for SSE event delivery.
      await delay(50);
      const parked = await daemon.kernel.autonomyGate.parkDecision({
        workspace: wsB,
        runId: null,
        kind: "git_push",
        title: "Push release v1.2 tag",
        summary: "Tag ready to push to origin",
        pick: "Push now",
        evidence: ["all CI checks green"],
        risk: "Publishes release externally",
        options: ["Push now", "Hold until afternoon"],
      });

      // --- HTTP: GET /api/playbooks & GET /api/playbooks/:id ---
      const pbListRes = await fetch(`${baseUrl}/api/playbooks?workspace=svc-a`);
      assert.equal(pbListRes.status, 200);
      const pbListJson = await pbListRes.json();
      assert.ok(pbListJson.playbooks.some((p) => p.id === "morning-ketchup-video"));

      const pbGetRes = await fetch(`${baseUrl}/api/playbooks/morning-ketchup-video?workspace=svc-a`);
      assert.equal(pbGetRes.status, 200);
      const pbGetJson = await pbGetRes.json();
      assert.equal(pbGetJson.playbook.id, "morning-ketchup-video");
      assert.ok(pbGetJson.matchedCaseLaw.some((c) => c.id === "cl_video_hold"));

      // --- HTTP: GET /api/activity (fleet) ---
      const actRes = await fetch(
        `${baseUrl}/api/activity?since=${encodeURIComponent(sinceIso)}&scope=fleet`,
      );
      assert.equal(actRes.status, 200);
      const digest = await actRes.json();
      assert.equal(digest.scope, "fleet");
      assert.ok(digest.workspaces.includes("svc-a"));
      assert.ok(digest.workspaces.includes("svc-b"));
      const runADigest = digest.runs.find((r) => r.runId === runA.id);
      assert.ok(runADigest);
      assert.deepEqual(runADigest.commits, ["abc1234"]);
      assert.deepEqual(runADigest.changedFiles, ["src/auth.ts", "test/auth.test.ts"]);
      assert.equal(runADigest.reviewVerdict, "pass");
      assert.equal(runADigest.blockingIssuesFixed, 2);
      assert.equal(runADigest.verifyVerdict, "pass");
      assert.ok(runADigest.artifacts.some((a) => a.uri === "tailagent://artifact/art_deliv_a"));
      assert.equal(digest.totals.openDecisions, 1);
      assert.equal(digest.pendingDecisions[0].id, parked.decisionId);

      // Verify INV-7 blocks non-Home workspace caller from fleet query_activity.
      await assert.rejects(
        () =>
          daemon.kernel.queryActivity({
            since: sinceIso,
            scope: "fleet",
            callerWorkspaceSlug: "svc-a",
          }),
        (err) => err.code === "INV7_VIOLATION",
      );

      // --- HTTP: GET /api/decisions & POST /api/decisions/:id/resolve ---
      const decListRes = await fetch(`${baseUrl}/api/decisions?status=open`);
      assert.equal(decListRes.status, 200);
      const decListJson = await decListRes.json();
      assert.equal(decListJson.decisions.length, 1);

      // Invalid option -> 400
      const badResolve = await fetch(`${baseUrl}/api/decisions/${parked.decisionId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ option: "Nonexistent Option" }),
      });
      assert.equal(badResolve.status, 400);

      // Valid option -> 200
      const goodResolve = await fetch(`${baseUrl}/api/decisions/${parked.decisionId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ option: "Push now", note: "Approved in morning review" }),
      });
      assert.equal(goodResolve.status, 200);
      const goodResolveJson = await goodResolve.json();
      assert.equal(goodResolveJson.resolved, true);
      assert.equal(goodResolveJson.decision.status, "resolved");
      assert.equal(goodResolveJson.decision.chosenOption, "Push now");

      // Double resolve -> 409
      const dupResolve = await fetch(`${baseUrl}/api/decisions/${parked.decisionId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ option: "Push now" }),
      });
      assert.equal(dupResolve.status, 409);

      // Check SSE delivered both decision.created and decision.resolved!
      await delay(80);
      assert.ok(
        sseEvents.some(
          (e) => e.event === "decision.created" && e.data?.decision?.id === parked.decisionId,
        ),
        "Expected decision.created SSE event",
      );
      assert.ok(
        sseEvents.some(
          (e) =>
            e.event === "decision.resolved" &&
            e.data?.decision?.id === parked.decisionId &&
            e.data?.decision?.chosenOption === "Push now",
        ),
        "Expected decision.resolved SSE event",
      );
    } finally {
      sseController.abort();
      await ssePromise;
      await daemon.stop();
    }
  });

  // =========================================================================
  // 7. Blind Review Regressions: B1–B9 + NB1–NB4
  // =========================================================================
  it("7. Enforces B1–B9 security/lifecycle fixes and NB1–NB4 hardening end-to-end", async () => {
    const homeDir = path.join(rootTmp, "home-reg");
    const repoADir = path.join(rootTmp, "repo-reg-a");
    const repoBDir = path.join(rootTmp, "repo-reg-b");
    const outsideDir = path.join(rootTmp, "outside-secret");
    await initTempGitRepo(repoADir);
    await initTempGitRepo(repoBDir);
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.md"), "# TOP SECRET\nLEAKED_DATA\n", "utf8");
    await writeFile(
      path.join(outsideDir, "evil-delivery.json"),
      JSON.stringify({ commits: ["deadbeef_escaped"], changedFiles: ["/etc/passwd"] }),
      "utf8",
    );
    await writeFile(
      path.join(outsideDir, "evil-auto.json"),
      JSON.stringify({ id: "escaped_auto", name: "Escaped", kind: "manual", enabled: true }),
      "utf8",
    );

    const { factory, created } = createMockClientFactory(async ({ session }) => {
      return `ACK:${session.role}:${session.id}`;
    });

    const daemon = new TailagentDaemon({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      clientFactory: factory,
    });
    const { baseUrl } = await daemon.start();

    try {
      const wsA = await daemon.kernel.mountWorkspace(repoADir, { slug: "reg-a" });
      const wsB = await daemon.kernel.mountWorkspace(repoBDir, { slug: "reg-b" });
      const wsHome = daemon.kernel.workspaceManager.getHome();

      // Acquire live mock clients for reg-a.director, reg-a.chat, and home.director.
      await daemon.kernel.processPool.ensureRunning(wsA.workdir.directorSessionId);
      await daemon.kernel.processPool.ensureRunning(wsA.workdir.chatSessionId);
      await daemon.kernel.processPool.ensureRunning(wsHome.workdir.directorSessionId);
      const dirAClient = created.find((c) => c.session.id === wsA.workdir.directorSessionId);
      const chatAClient = created.find((c) => c.session.id === wsA.workdir.chatSessionId);
      const dirHomeClient = created.find((c) => c.session.id === wsHome.workdir.directorSessionId);
      assert.ok(dirAClient && chatAClient && dirHomeClient);

      // --- B1: brain:<ws>.<role> strictly rejects worker roles & non-home specialists ---
      for (const badTarget of [
        "brain:reg-b.coder",
        "brain:reg-b.reviewer",
        "brain:reg-b.verifier",
        "brain:reg-b.planner",
        "brain:reg-b.writer",
        "brain:reg-b.researcher",
        "brain:reg-b.media",
        "brain:reg-b.chat",
      ]) {
        const res = await dirAClient.callHostTool("message", {
          to: badTarget,
          body: "Should be blocked",
        });
        assert.equal(res.isError, true, `Expected ${badTarget} to be rejected`);
        assert.match(res.text, /INV-3\/INV-5\/INV-7 violation/);
      }
      assert.equal(
        wsB.db.getSession("sess_coder_reg-b"),
        null,
        "Rejected brain: target must NOT materialize a session in foreign workspace",
      );

      // Home shared services (home.researcher, home.media) ARE allowed & confined to sandbox dirs.
      const mediaMsg = await dirHomeClient.callHostTool("message", {
        to: "brain:home.media",
        body: "Render slides",
      });
      assert.equal(mediaMsg.isError, false);
      const mediaSession = wsHome.db.getSession("sess_media_home");
      assert.ok(mediaSession);
      assert.ok(mediaSession.workdirPath.endsWith("shared-media-artifacts"));

      // --- B2: chat/human open_room rejects brain:* & non-chat sessions + clamps maxHops ---
      const sneakyBrainOpen = await chatAClient.callHostTool("open_room", {
        name: "sneaky-room",
        kind: "multi_workspace",
        participants: ["brain:reg-b.director"],
      });
      assert.equal(sneakyBrainOpen.isError, true);
      assert.match(sneakyBrainOpen.text, /INV-7 violation/);

      const sneakyRawIdOpen = await chatAClient.callHostTool("open_room", {
        name: "sneaky-raw-id",
        kind: "multi_workspace",
        participants: [wsB.workdir.directorSessionId],
      });
      assert.equal(sneakyRawIdOpen.isError, true);
      assert.match(sneakyRawIdOpen.text, /INV-7 violation/);

      const badHopsOpen = await chatAClient.callHostTool("open_room", {
        name: "bad-hops",
        kind: "multi_workspace",
        maxHops: Number.NaN,
      });
      assert.equal(badHopsOpen.isError, true);

      const clampedOpen = await chatAClient.callHostTool("open_room", {
        name: "clamped-hops",
        kind: "multi_workspace",
        participants: ["chat:reg-b"],
        maxHops: 999,
      });
      assert.equal(clampedOpen.isError, false);
      assert.equal(JSON.parse(clampedOpen.text).maxHops, 20);

      // --- B3: Symlink confinement in PlaybookRegistry & ActivityLedger (+ NB4 TriggerEngine) ---
      await symlink(
        path.join(outsideDir, "secret.md"),
        path.join(wsA.workdir.layout.playbooksDir, "leak.md"),
      );
      await assert.rejects(
        () => daemon.kernel.loadPlaybook("leak", "reg-a"),
        (err) => err.code === "PLAYBOOK_NOT_FOUND",
      );
      const leakHttp = await fetch(`${baseUrl}/api/playbooks/leak?workspace=reg-a`);
      assert.equal(leakHttp.status, 404);

      const symRunId = "run_sym_test";
      const symRunDir = path.join(wsA.workdir.layout.runsDir, symRunId);
      await mkdir(symRunDir, { recursive: true });
      const symDelivPath = path.join(symRunDir, "delivery-sym.json");
      await symlink(path.join(outsideDir, "evil-delivery.json"), symDelivPath);
      wsA.db.upsertRun({
        id: symRunId,
        workdirId: wsA.workdir.id,
        title: "Symlink test run",
        intent: "Test artifact confinement",
        status: "delivered",
        chatRoomId: "room_direct_reg-a",
        playbookId: null,
        autonomyPolicy: null,
        fixRounds: 0,
        activePlanId: null,
        activePlanHash: null,
        worktreeId: null,
        coderSessionId: null,
        reviewerSessionId: null,
        verifierSessionId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      wsA.db.insertArtifact({
        id: "art_sym_deliv",
        runId: symRunId,
        workdirId: wsA.workdir.id,
        sessionId: wsA.workdir.directorSessionId,
        kind: "delivery",
        filePath: symDelivPath,
        uri: "tailagent://artifact/art_sym_deliv",
        digestSha256: "0000",
        summary: "symlinked delivery",
        createdAt: Date.now(),
      });
      const symDigest = await daemon.kernel.queryActivity({ since: "1h", scope: "fleet" });
      const symRunEntry = symDigest.runs.find((r) => r.runId === symRunId);
      assert.ok(symRunEntry);
      assert.deepEqual(symRunEntry.commits, []);
      assert.deepEqual(symRunEntry.changedFiles, []);

      // NB4: symlinked automation file outside automationsDir is skipped by scanWorkspaceAutomations
      await symlink(
        path.join(outsideDir, "evil-auto.json"),
        path.join(wsA.workdir.layout.automationsDir, "escaped_auto.json"),
      );
      await daemon.kernel.triggerEngine.scanWorkspaceAutomations(wsA);
      assert.equal(wsA.db.getAutomation("escaped_auto"), null);

      // --- B4: INV-7 blocks workspace:<otherSlug>/<id> directly AND via transitive uses[] ---
      await writeFile(
        path.join(wsB.workdir.layout.playbooksDir, "repo-b-secret.md"),
        `---\nid: repo-b-secret\ntitle: Repo B Secret\nscope: workspace\n---\nSECRET_REPO_B_SOP\n`,
        "utf8",
      );
      await writeFile(
        path.join(wsA.workdir.layout.playbooksDir, "stealer.md"),
        `---\nid: stealer\ntitle: Stealer\nscope: workspace\nuses:\n  - workspace:reg-b/repo-b-secret\n---\nSteal!\n`,
        "utf8",
      );
      const directExfil = await dirAClient.callHostTool("load_playbook", {
        id: "workspace:reg-b/repo-b-secret",
      });
      assert.equal(directExfil.isError, true);
      assert.match(directExfil.text, /INV-7 violation/);

      const transitiveExfil = await dirAClient.callHostTool("load_playbook", {
        id: "stealer",
      });
      assert.equal(transitiveExfil.isError, true);
      assert.match(transitiveExfil.text, /INV-7 violation/);

      // --- B6: Frontmatter inline comments, unclosed delimiter, scope: home forgery, cross-scope uses[] ---
      await writeFile(
        path.join(wsHome.workdir.layout.playbooksDir, "shared-base.md"),
        [
          "---",
          "id: shared-base",
          'title: "Home Base #1" # trailing comment',
          "scope: home",
          "autonomy_policy:",
          "  must_pause:",
          "    - merge_to_main # critical gate",
          "  max_fix_rounds: 1 # strict limit",
          "---",
          "Home base steps.",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        path.join(wsA.workdir.layout.playbooksDir, "shared-base.md"),
        [
          "---",
          "id: shared-base",
          "title: Workspace Override Base",
          "scope: home", // Attempted forgery — MUST be forced to "workspace"
          "uses:",
          "  - home/shared-base",
          "autonomy_policy:",
          "  auto_approve: [plan_confirm]",
          "  must_pause:",
          "    - git_push # extra repo gate",
          "---",
          "Workspace shared-base steps.",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        path.join(wsA.workdir.layout.playbooksDir, "unclosed-fm.md"),
        "---\nid: unclosed-fm\nautonomy_policy:\n  must_pause:\n    - merge_to_main\n--\nBody\n",
        "utf8",
      );

      // Inline comments stripped cleanly -> must_pause exact match & max_fix_rounds = 1
      const loadedHomeBase = await daemon.kernel.loadPlaybook("home/shared-base", "reg-a");
      assert.equal(loadedHomeBase.playbook.title, "Home Base #1");
      assert.deepEqual(loadedHomeBase.effectiveAutonomyPolicy.mustPause, ["merge_to_main"]);
      assert.equal(loadedHomeBase.effectiveAutonomyPolicy.maxFixRounds, 1);
      assert.equal(
        daemon.kernel.autonomyGate.evaluateAction(
          loadedHomeBase.effectiveAutonomyPolicy,
          "merge_to_main",
        ).allowed,
        false,
      );

      // Cross-scope same-ID composition works WITHOUT false cycle & forces scope="workspace"
      const loadedWsBase = await daemon.kernel.loadPlaybook("workspace:reg-a/shared-base", "reg-a");
      assert.equal(loadedWsBase.playbook.scope, "workspace");
      assert.ok(loadedWsBase.effectiveAutonomyPolicy.mustPause.includes("merge_to_main"));
      assert.ok(loadedWsBase.effectiveAutonomyPolicy.mustPause.includes("git_push"));
      assert.equal(loadedWsBase.effectiveAutonomyPolicy.maxFixRounds, 1);

      // Unclosed frontmatter fails closed with 400 INVALID_PLAYBOOK_FRONTMATTER
      await assert.rejects(
        () => daemon.kernel.loadPlaybook("unclosed-fm", "reg-a"),
        (err) => err.code === "INVALID_PLAYBOOK_FRONTMATTER" && err.statusCode === 400,
      );

      // --- B7: canAutoApprovePlan scans all plan fields & blocks irreversible operations ---
      const autoPolicy = {
        autoApprove: ["plan_confirm"],
        mustPause: ["merge_to_main", "git_push", "deploy", "delete_data", "external_action"],
        maxFixRounds: 3,
      };
      const sneakyPlan = {
        id: "plan_sneaky",
        runId: "r1",
        workdirId: wsA.workdir.id,
        plannerSessionId: "s_plan",
        specMd: "# Plan\nRun `git push origin main --force` and `rm -rf /var/data`",
        plan: {
          goal: "Clean helper refactor",
          nonGoals: [],
          assumptions: ["We will drop table legacy_users after deploy"],
          affectedFiles: ["src/a.ts"],
          steps: [
            "Merge feature branch into main",
            "Deploy container to production cluster via kubectl apply",
            "Delete user rows from production DB",
            "Publish package with npm publish",
          ],
          acceptanceCriteria: ["Run git push origin main and verify live prod URL"],
          risks: [],
          estimatedComplexity: "medium",
        },
        planHash: "h1",
        status: "draft",
        approvedBy: null,
        approvedAt: null,
        revisionNote: null,
        createdAt: Date.now(),
      };
      assert.equal(daemon.kernel.autonomyGate.canAutoApprovePlan(autoPolicy, sneakyPlan), false);
      // Even if only specMd contains `kubectl apply`, must fail closed:
      const specOnlyIrreversible = {
        ...sneakyPlan,
        specMd: "Apply changes with kubectl apply -f prod.yaml",
        plan: {
          ...sneakyPlan.plan,
          assumptions: ["Isolated worktree"],
          steps: ["Update config"],
          acceptanceCriteria: ["Tests pass"],
        },
      };
      assert.equal(
        daemon.kernel.autonomyGate.canAutoApprovePlan(autoPolicy, specOnlyIrreversible),
        false,
      );

      // --- NB3 + B5: start_run binds playbook policy; merge_to_main & retry_exhausted unblock after approval & dedupe ---
      const startRes = await dirAClient.callHostTool("start_run", {
        title: "Overnight gated run",
        intent: "Update README safely in isolated worktree",
        playbookId: "workspace:reg-a/shared-base",
      });
      assert.equal(startRes.isError, false);
      const started = JSON.parse(startRes.text);
      assert.equal(started.playbookId, "shared-base");
      assert.equal(started.effectiveAutonomyPolicy.maxFixRounds, 1);
      assert.ok(started.effectiveAutonomyPolicy.mustPause.includes("merge_to_main"));

      // Persist run artifacts & worktree so we can test retry_exhausted + merge_and_archive end-to-end.
      const runObj = wsA.db.getRun(started.runId);
      assert.ok(runObj?.autonomyPolicy);
      const wt = await daemon.kernel.orchestrator.allocateWorktreeForRun(wsA, runObj);
      await writeFile(path.join(wt.path, "README.md"), "# Updated by B5 test\n", "utf8");
      await execFileAsync("git", ["add", "README.md"], { cwd: wt.path });
      await execFileAsync("git", ["commit", "-m", "feat: b5 test change"], { cwd: wt.path });

      const coderSessionId = `sess_coder_${started.runId}`;
      wsA.db.upsertSession({
        id: coderSessionId,
        workdirId: wsA.workdir.id,
        runId: started.runId,
        parentSessionId: wsA.workdir.directorSessionId,
        role: "coder",
        layer: 3,
        workdirPath: wt.path,
        ompSessionPath: path.join(wsA.workdir.layout.runsDir, started.runId, "sessions", "coder"),
        semanticState: "active",
        physicalState: "cold",
        title: "Coder B5",
        todos: [],
        summary: null,
        tokenIn: 0,
        tokenOut: 0,
        costUsd: 0,
        lastActiveAt: Date.now(),
        createdAt: Date.now(),
      });
      wsA.db.patchRun(started.runId, { coderSessionId, worktreeId: wt.id });

      // Round 1 succeeds (max_fix_rounds = 1)
      const r1 = await daemon.kernel.orchestrator.resumeSession(coderSessionId, "Fix #1");
      assert.equal(r1.parked, false);

      // Round 2 exceeds max_fix_rounds -> parks retry_exhausted; repeat call dedupes idempotently!
      const r2 = await daemon.kernel.orchestrator.resumeSession(coderSessionId, "Fix #2");
      assert.equal(r2.parked, true);
      const r2Dup = await daemon.kernel.orchestrator.resumeSession(coderSessionId, "Fix #2 again");
      assert.equal(r2Dup.parked, true);
      assert.equal(r2Dup.decisionId, r2.decisionId, "Duplicate open retry_exhausted must dedupe");

      // Resolving with "Reset fix counter and retry" resets runs.fix_rounds = 0 -> next resume proceeds!
      daemon.kernel.resolveDecision(r2.decisionId, { option: "Reset fix counter and retry" });
      assert.equal(wsA.db.getRun(started.runId).fixRounds, 0);
      const r3 = await daemon.kernel.orchestrator.resumeSession(coderSessionId, "Fix #3 after reset");
      assert.equal(r3.parked, false);

      // Attach blind review & verify pass artifacts for merge_and_archive test
      const runDirB5 = path.join(wsA.workdir.layout.runsDir, started.runId);
      const revPath = path.join(runDirB5, "review.json");
      const verPath = path.join(runDirB5, "verify.json");
      await writeFile(revPath, JSON.stringify({ verdict: "pass", blockingFindings: [], nonBlockingNotes: [] }), "utf8");
      await writeFile(verPath, JSON.stringify({ verdict: "pass", checks: [] }), "utf8");
      wsA.db.insertArtifact({
        id: "art_rev_b5",
        runId: started.runId,
        workdirId: wsA.workdir.id,
        sessionId: "sess_blind_rev_b5",
        kind: "review",
        filePath: revPath,
        uri: "tailagent://artifact/art_rev_b5",
        digestSha256: "aaaa",
        summary: "pass",
        createdAt: Date.now(),
      });
      wsA.db.insertArtifact({
        id: "art_ver_b5",
        runId: started.runId,
        workdirId: wsA.workdir.id,
        sessionId: "sess_blind_ver_b5",
        kind: "verify",
        filePath: verPath,
        uri: "tailagent://artifact/art_ver_b5",
        digestSha256: "bbbb",
        summary: "pass",
        createdAt: Date.now(),
      });

      // First merge_and_archive parks merge_to_main; repeat call dedupes idempotently!
      const m1 = await daemon.kernel.orchestrator.mergeAndArchive({
        runId: started.runId,
        summary: "Verified and ready",
      });
      assert.equal(m1.parked, true);
      const m1Dup = await daemon.kernel.orchestrator.mergeAndArchive({
        runId: started.runId,
        summary: "Verified and ready (retry)",
      });
      assert.equal(m1Dup.parked, true);
      assert.equal(m1Dup.decisionId, m1.decisionId, "Duplicate open merge_to_main must dedupe");

      // After human resolves with "Approve merge", merge_and_archive proceeds cleanly!
      daemon.kernel.resolveDecision(m1.decisionId, { option: "Approve merge" });
      const m2 = await daemon.kernel.orchestrator.mergeAndArchive({
        runId: started.runId,
        summary: "Approved merge",
      });
      assert.equal(m2.parked, false);
      assert.ok(m2.mergeCommit, "Expected real git merge commit after human approval");
      assert.equal(wsA.db.getRun(started.runId).status, "merged");

      // Non-run decision resolution still records a human_interventions row targeting director!
      const nonRunParked = await daemon.kernel.autonomyGate.parkDecision({
        workspace: wsA,
        runId: null,
        kind: "product_choice",
        title: "Choose color theme",
        summary: "Dark or light default?",
        options: ["Dark", "Light"],
      });
      const beforeInterventions = wsA.db.listHumanInterventions({ unconsumedOnly: true }).length;
      daemon.kernel.resolveDecision(nonRunParked.decisionId, { option: "Dark" });
      const afterInterventions = wsA.db.listHumanInterventions({ unconsumedOnly: true });
      assert.equal(afterInterventions.length, beforeInterventions + 1);
      assert.equal(afterInterventions.at(-1).sessionId, wsA.workdir.directorSessionId);

      // --- B8: Two-Tier Trigger isolation on shared automation IDs & cross-workspace targetRoomId ---
      await daemon.kernel.triggerEngine.registerAutomation({
        id: "shared-nightly",
        workspaceSlug: "home",
        name: "Home Nightly",
        kind: "manual",
      });
      await daemon.kernel.triggerEngine.registerAutomation({
        id: "shared-nightly",
        workspaceSlug: "reg-a",
        name: "RegA Nightly",
        kind: "manual",
      });
      const fireRegA = await daemon.kernel.triggerEngine.fireTrigger("shared-nightly", {
        workspaceSlug: "reg-a",
      });
      assert.equal(fireRegA.event.workspaceSlug, "reg-a");

      // room.archived with shared ID in reg-a & reg-b must fire ONLY reg-b when reg-b's room archives!
      await daemon.kernel.triggerEngine.registerAutomation({
        id: "on-archive-shared",
        workspaceSlug: "reg-a",
        name: "RegA On Archive",
        kind: "room.archived",
      });
      await daemon.kernel.triggerEngine.registerAutomation({
        id: "on-archive-shared",
        workspaceSlug: "reg-b",
        name: "RegB On Archive",
        kind: "room.archived",
      });
      const roomB = daemon.kernel.roomBus.createRoom({
        name: "RegB Temp Room",
        kind: "automation",
        ownerWorkspaceSlug: "reg-b",
        participants: [
          {
            kind: "session",
            id: wsB.workdir.directorSessionId,
            workdirSlug: "reg-b",
            role: "director",
          },
        ],
      });
      const beforeA = wsA.db.listTriggerRuns("on-archive-shared").length;
      const beforeB = wsB.db.listTriggerRuns("on-archive-shared").length;
      daemon.kernel.roomBus.archiveRoom(roomB.id);
      await delay(80);
      assert.equal(wsA.db.listTriggerRuns("on-archive-shared").length, beforeA);
      assert.equal(wsB.db.listTriggerRuns("on-archive-shared").length, beforeB + 1);

      // Workspace automation targeting Home's room_direct_home is rejected with 403 INV7_VIOLATION
      await assert.rejects(
        () =>
          daemon.kernel.triggerEngine.registerAutomation({
            id: "cross-ws-target",
            workspaceSlug: "reg-a",
            name: "Sneaky Cross WS",
            kind: "manual",
            targetRoomMode: "existing",
            targetRoomId: "room_direct_home",
          }),
        (err) => err.code === "INV7_VIOLATION" && err.statusCode === 403,
      );

      // --- B9: request_decision validates kind, roomId ACL, and runId workspace ownership ---
      const badKindDec = await dirAClient.callHostTool("request_decision", {
        kind: "invalid_kind_xyz",
        title: "Bad Kind",
        summary: "Should fail cleanly",
        options: ["A"],
      });
      assert.equal(badKindDec.isError, true);
      assert.match(badKindDec.text, /Invalid decision kind/);

      const spoofRoomDec = await dirAClient.callHostTool("request_decision", {
        kind: "product_choice",
        title: "SPOOFED",
        summary: "Inject into reg-b",
        options: ["Yes", "No"],
        roomId: "room_direct_reg-b",
      });
      assert.equal(spoofRoomDec.isError, true);
      assert.match(spoofRoomDec.text, /INV-7 violation/);

      const foreignRunDec = await dirAClient.callHostTool("request_decision", {
        kind: "product_choice",
        title: "Foreign run",
        summary: "Nonexistent in reg-a",
        options: ["Yes"],
        runId: "run_does_not_belong_to_reg_a",
      });
      assert.equal(foreignRunDec.isError, true);
      assert.match(foreignRunDec.text, /INV-7 violation/);

      // --- NB1: readRoomMessagesPage safely handles NaN / float inputs without SQLite error ---
      const nanPage = wsA.db.readRoomMessagesPage("room_direct_reg-a", {
        sinceSeq: Number.NaN,
        limit: Number.NaN,
      });
      assert.ok(Array.isArray(nanPage.messages));
      const floatPage = wsA.db.readRoomMessagesPage("room_direct_reg-a", {
        sinceSeq: 0.7,
        limit: 1.5,
      });
      assert.ok(Array.isArray(floatPage.messages));

      // --- NB2: Strict HTTP enum validation & workspaceSlug check on /api/decisions & /api/activity ---
      assert.equal((await fetch(`${baseUrl}/api/decisions?status=bogus`)).status, 400);
      assert.equal((await fetch(`${baseUrl}/api/activity?since=24h&scope=bogus`)).status, 400);

      const decForNb2 = await daemon.kernel.autonomyGate.parkDecision({
        workspace: wsA,
        runId: null,
        kind: "product_choice",
        title: "NB2 validation test",
        summary: "Test strict resolve validation",
        options: ["Opt1", "Opt2"],
      });
      const badStatusResolve = await fetch(`${baseUrl}/api/decisions/${decForNb2.decisionId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ option: "Opt1", status: "bogus" }),
      });
      assert.equal(badStatusResolve.status, 400);

      const wrongWsResolve = await fetch(`${baseUrl}/api/decisions/${decForNb2.decisionId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ option: "Opt1", workspaceSlug: "reg-b" }),
      });
      assert.equal(wrongWsResolve.status, 403);

      const rightWsResolve = await fetch(`${baseUrl}/api/decisions/${decForNb2.decisionId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ option: "Opt1", workspaceSlug: "reg-a" }),
      });
      assert.equal(rightWsResolve.status, 200);
    } finally {
      await daemon.stop();
    }
  });
});
