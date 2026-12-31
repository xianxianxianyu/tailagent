import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

import {
  buildHarnessSpawnOptions,
  buildOmpArgv,
  computePlanHash,
  getHostToolsForRole,
  HARNESS_PROFILES,
  readSessionMessagesFromJsonl,
  renderSystemPrompt,
  TailAgentKernel,
} from "../packages/kernel/src/index.ts";
import { TailagentDaemon, runCli } from "../packages/daemon/src/index.ts";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(dir) {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await writeFile(path.join(dir, "README.md"), "# Temp Repo\n", "utf8");
  await writeFile(path.join(dir, ".gitignore"), "node_modules/\n.env\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: dir });
}

/**
 * Deterministic in-process OmpClientLike fake for testing all Kernel + Daemon contracts
 * without depending on external LLM latency.
 */
function createMockClientFactory(behavior) {
  const created = [];

  const factory = async (spawnOpts, session) => {
    const frameListeners = new Set();
    const hostToolHandlers = new Map();
    let hostUriHandler = null;
    let extUiHandler = null;
    const steeredMessages = [];
    const uiResponses = [];
    let closed = false;
    let aborted = false;

    const emitFrame = (frame) => {
      for (const fn of frameListeners) {
        void fn(frame);
      }
    };

    const client = {
      pid: 90000 + created.length,
      spawnOpts,
      session,
      steeredMessages,
      uiResponses,
      get closed() {
        return closed;
      },
      get aborted() {
        return aborted;
      },
      onFrame(fn) {
        frameListeners.add(fn);
        return () => frameListeners.delete(fn);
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
          id: `htc_${Date.now()}`,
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
      async requestApproval(frame) {
        if (!extUiHandler) throw new Error("No extUiHandler");
        const { promise, resolve } = Promise.withResolvers();
        client._pendingUiResolve = resolve;
        await extUiHandler(frame);
        return promise;
      },
      sendHostToolResult(_id, text, opts) {
        client._pendingHostToolResolve?.({ text, isError: Boolean(opts?.isError) });
      },
      sendHostUriResult(_id, payload) {
        client._pendingHostUriResolve?.(payload);
      },
      sendExtensionUiResponse(payload) {
        uiResponses.push(payload);
        client._pendingUiResolve?.(payload);
      },
      async promptAndWait(message) {
        // Persist a synthetic JSONL message for /api/sessions/:id/messages verification.
        await mkdir(session.ompSessionPath, { recursive: true });
        const jsonlFile = path.join(session.ompSessionPath, "session.jsonl");
        const existing = await readFile(jsonlFile, "utf8").catch(() => "");
        const lines = [
          JSON.stringify({ type: "message", role: "user", content: message }),
        ];

        emitFrame({
          type: "message_update",
          assistantMessageEvent: { delta: "working..." },
        });
        emitFrame({
          type: "todo_updated",
          todos: [{ id: "t1", content: "Complete step", status: "completed" }],
        });

        const reply = behavior
          ? await behavior({ session, message, client, emitFrame })
          : `ACK:${session.role}`;

        lines.push(JSON.stringify({ type: "message", role: "assistant", content: reply }));
        await writeFile(jsonlFile, existing + lines.join("\n") + "\n", "utf8");
        emitFrame({ type: "session_settled" });

        return { assistantText: reply, settled: true, events: [] };
      },
      async btwAndWait(question) {
        // Append model_usage(purpose="btw") WITHOUT a message entry (Phase 0 Probe 4 behavior).
        await mkdir(session.ompSessionPath, { recursive: true });
        const jsonlFile = path.join(session.ompSessionPath, "session.jsonl");
        const existing = await readFile(jsonlFile, "utf8").catch(() => "");
        const usageLine = JSON.stringify({ type: "model_usage", purpose: "btw", cost: 0.0001 });
        await writeFile(jsonlFile, existing + usageLine + "\n", "utf8");
        return {
          deltas: ["BTW:", question],
          finalRecord: {
            id: "btw_1",
            question,
            answer: `BTW_ANSWER:${question}`,
            status: "complete",
          },
        };
      },
      async steer(msg) {
        steeredMessages.push(msg);
        return { success: true };
      },
      async abort() {
        aborted = true;
      },
      async getSessionStats() {
        return {
          tokens: { input: 120, output: 45 },
          cost: { total: 0.0015 },
        };
      },
      async close() {
        closed = true;
        return { code: 0, signal: null };
      },
    };

    created.push(client);
    return client;
  };

  return { factory, created };
}

describe("Phase 1 — TailAgent Kernel, Local Truth, Rooms, Triggers & tailagentd", () => {
  let rootTmp;

  before(async () => {
    rootTmp = await mkdtemp(path.join(tmpdir(), "tailagent-p1-unit-"));
  });

  after(async () => {
    if (rootTmp) {
      await rm(rootTmp, { recursive: true, force: true });
    }
  });

  it("Plane 1: isomorphic .tailagent/ layout, idempotent .git/info/exclude (clean git status, .gitignore untouched), WAL schema, FTS5 & case_law dedupe", async () => {
    const homeDir = path.join(rootTmp, "p1-home");
    const repoDir = path.join(rootTmp, "p1-repo");
    await initTempGitRepo(repoDir);
    const gitignoreBefore = await readFile(path.join(repoDir, ".gitignore"), "utf8");

    const kernel = new TailAgentKernel({ homeDir });
    await kernel.boot();

    try {
      const mounted = await kernel.mountWorkspace(repoDir, { slug: "demo-repo" });
      // Idempotent second mount should not duplicate exclude entries.
      await kernel.mountWorkspace(repoDir, { slug: "demo-repo" });

      // Verify git status is 100% clean and .gitignore was NOT modified.
      const { stdout: gitStatus } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd: repoDir,
      });
      assert.equal(gitStatus.trim(), "", `Expected clean git status, got: ${gitStatus}`);

      const gitignoreAfter = await readFile(path.join(repoDir, ".gitignore"), "utf8");
      assert.equal(gitignoreAfter, gitignoreBefore, ".gitignore must never be mutated");

      const excludeText = await readFile(path.join(repoDir, ".git/info/exclude"), "utf8");
      assert.equal(excludeText.split(".tailagent/state/").length - 1, 1);

      // Verify security overlay contains worktree.clone: false.
      const overlay = await readFile(mounted.workdir.layout.securityOverlayPath, "utf8");
      assert.match(overlay, /clone:\s*false/);

      // Verify /proc snapshots exist on disk.
      const locksJson = JSON.parse(
        await readFile(mounted.workdir.layout.procLocksPath, "utf8"),
      );
      assert.deepEqual(locksJson.activeLocks, []);

      // Verify FTS5 archive search works.
      mounted.db.insertArchiveEntry({
        id: "arch_1",
        workdirId: mounted.workdir.id,
        runId: "run_test_1",
        outcome: "merged",
        title: "Implement token bucket rate limiter",
        summary: "Chose in-memory token bucket instead of Redis to avoid extra dependency.",
        decisions: ["No Redis required for single-node daemon"],
        artifactUris: ["tailagent://artifact/art_1"],
        archivedAt: Date.now(),
      });
      const hits = mounted.db.searchArchive("Redis");
      assert.equal(hits.length, 1);
      assert.equal(hits[0].id, "arch_1");

      // Verify case_law deduped by (case_id, run_id).
      const hit1 = mounted.db.recordCaseLawHit({
        id: "cl_no_ui_approval",
        workdirId: mounted.workdir.id,
        runId: "run_A",
        patternTitle: "Omit --no-ui for approval roles",
        symptom: "0 UI frames emitted",
        ruleMd: "Never pass --no-ui to coder or verifier.",
      });
      assert.equal(hit1.deduplicated, false);
      assert.equal(hit1.record.hits, 1);

      const hit1Dup = mounted.db.recordCaseLawHit({
        id: "cl_no_ui_approval",
        workdirId: mounted.workdir.id,
        runId: "run_A",
        patternTitle: "Omit --no-ui for approval roles",
        symptom: "0 UI frames emitted",
        ruleMd: "Never pass --no-ui to coder or verifier.",
      });
      assert.equal(hit1Dup.deduplicated, true);
      assert.equal(hit1Dup.record.hits, 1);

      const hit2 = mounted.db.recordCaseLawHit({
        id: "cl_no_ui_approval",
        workdirId: mounted.workdir.id,
        runId: "run_B",
        patternTitle: "Omit --no-ui for approval roles",
        symptom: "0 UI frames emitted",
        ruleMd: "Never pass --no-ui to coder or verifier.",
      });
      assert.equal(hit2.deduplicated, false);
      assert.equal(hit2.record.hits, 2);

      // Verify tailagent:// URI provider + INV-7 cross-workspace isolation.
      const procRes = await kernel.uriProvider.resolve(
        "tailagent://proc/workspace/demo-repo",
        "demo-repo",
      );
      assert.equal(procRes.isError, undefined);
      assert.ok(procRes.content.includes('"slug": "demo-repo"'));

      const archRes = await kernel.uriProvider.resolve(
        "tailagent://archive/search?q=Redis",
        "demo-repo",
      );
      assert.ok(archRes.content.includes("arch_1"));

      const clRes = await kernel.uriProvider.resolve(
        "tailagent://caselaw/query?q=approval",
        "demo-repo",
      );
      assert.ok(clRes.content.includes("cl_no_ui_approval"));

      const inv7Res = await kernel.uriProvider.resolve(
        "tailagent://proc/workspace/demo-repo",
        "other-workspace",
      );
      assert.equal(inv7Res.isError, true);
      assert.match(inv7Res.error, /INV-7/);
    } finally {
      await kernel.shutdown();
    }
  });

  it("Plane 2: frozen L1 system prompts, verified 8-role harness argv & essential host tools", () => {
    // Byte-identical L1 prefix across invocations (no volatile timestamps).
    const p1 = renderSystemPrompt("chat", { workspaceName: "Alpha", workspaceSlug: "alpha" });
    const p2 = renderSystemPrompt("chat", { workspaceName: "Alpha", workspaceSlug: "alpha" });
    assert.equal(p1, p2);

    // Chat harness: ds flash, --no-ui, --no-tools, --tools read, no --max-cost.
    const chatArgv = buildOmpArgv(
      buildHarnessSpawnOptions({
        role: "chat",
        cwd: "/tmp",
        sessionDir: "/tmp/s",
        securityOverlayPath: "/tmp/overlay.yml",
        systemPrompt: p1,
      }),
    );
    assert.ok(chatArgv.includes("deepseek/deepseek-flash"));
    assert.ok(chatArgv.includes("--no-ui"));
    assert.ok(chatArgv.includes("--no-tools"));
    assert.ok(chatArgv.includes("read"));
    assert.ok(!chatArgv.includes("--max-cost"));

    // Coder & verifier: NO --no-ui (so extension_ui_request works), approval-mode always-ask-cached, worktree.clone overlay.
    for (const role of ["coder", "verifier"]) {
      const argv = buildOmpArgv(
        buildHarnessSpawnOptions({
          role,
          cwd: "/tmp",
          sessionDir: "/tmp/s",
          securityOverlayPath: "/tmp/overlay.yml",
          systemPrompt: "sys",
        }),
      );
      assert.equal(argv.includes("--no-ui"), false, `${role} must NOT pass --no-ui`);
      assert.ok(argv.includes("google-ai-ultra/gemini-4-neon"));
      assert.ok(argv.includes("--approval-mode"));
      assert.ok(argv.includes("always-ask-cached"));
      assert.ok(argv.includes("--config"));
      assert.ok(argv.includes("/tmp/overlay.yml"));
      assert.equal(HARNESS_PROFILES[role].tokenBudget, "unlimited");
    }

    // All host tools explicitly declare loadMode: "essential".
    for (const role of [
      "chat",
      "director",
      "planner",
      "researcher",
      "reviewer",
      "verifier",
      "coder",
    ]) {
      const tools = getHostToolsForRole(role);
      assert.ok(tools.length > 0, `${role} should expose host tools`);
      for (const tool of tools) {
        assert.equal(tool.loadMode, "essential", `${role}.${tool.name} must set loadMode=essential`);
      }
    }
  });

  it("INV-3 single-writer SQLite lock, INV-5 blind reviewer/verifier fresh-session guard, plan_hash mismatch rejection & INV-4 verifier mutation guard", async () => {
    const homeDir = path.join(rootTmp, "inv-home");
    const repoDir = path.join(rootTmp, "inv-repo");
    await initTempGitRepo(repoDir);

    const { factory } = createMockClientFactory(async ({ session, client }) => {
      if (session.role === "planner") {
        await client.callHostTool("submit_plan", {
          goal: "Add add() helper",
          affectedFiles: ["math.js"],
          steps: ["Create math.js"],
          acceptanceCriteria: ["add(2, 3) === 5"],
        });
        return "Plan submitted";
      }
      if (session.role === "verifier") {
        // Intentionally mutate a file in worktree to prove INV-4 catches it!
        await writeFile(path.join(session.workdirPath, "DIRTY_MUTATION.txt"), "oops", "utf8");
        await client.callHostTool("submit_verify", {
          verdict: "pass",
          checks: [
            {
              criterion: "add(2,3)===5",
              command: "true",
              exitCode: 0,
              evidenceSummary: "ok",
              passed: true,
            },
          ],
        });
        return "Verified";
      }
      return "OK";
    });

    const kernel = new TailAgentKernel({ homeDir, clientFactory: factory });
    await kernel.boot();

    try {
      const mounted = await kernel.mountWorkspace(repoDir, { slug: "inv-proj" });

      // Create a run & plan.
      const { run } = await kernel.orchestrator.submitIntent({
        workspaceSlug: "inv-proj",
        title: "Add helper",
        intent: "Add math helper",
        awaitDirector: true,
      });
      const planRes = await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "inv-proj",
        runId: run.id,
        role: "planner",
        prompt: "Plan it",
      });
      assert.ok(planRes.plan);
      const realHash = planRes.plan.planHash;
      assert.equal(realHash, computePlanHash(planRes.plan.plan));

      // Reject plan confirm when plan_hash mismatches.
      await assert.rejects(
        kernel.orchestrator.confirmPlan(planRes.plan.id, {
          decision: "approve",
          expectedPlanHash: "0000000000000000",
          wakeDirector: false,
        }),
        (err) => err.code === "PLAN_HASH_MISMATCH",
      );

      // Reject spawning coder before plan is approved.
      await assert.rejects(
        kernel.orchestrator.spawnRoleSession({
          workspaceSlug: "inv-proj",
          runId: run.id,
          role: "coder",
          planId: planRes.plan.id,
          planHash: realHash,
          prompt: "Code it",
        }),
        (err) => err.code === "PLAN_NOT_APPROVED",
      );

      // Approve with exact plan_hash.
      await kernel.orchestrator.confirmPlan(planRes.plan.id, {
        decision: "approve",
        expectedPlanHash: realHash,
        wakeDirector: false,
      });

      // Reject spawning coder with wrong planHash even after approval.
      await assert.rejects(
        kernel.orchestrator.spawnRoleSession({
          workspaceSlug: "inv-proj",
          runId: run.id,
          role: "coder",
          planId: planRes.plan.id,
          planHash: "badhash",
          prompt: "Code it",
        }),
        (err) => err.code === "PLAN_HASH_MISMATCH",
      );

      // Allocate exclusive worktree writer lock for writer A; verify concurrent writer B is rejected!
      const wt = await kernel.orchestrator.allocateWorktreeForRun(mounted, run, "sess_coder_A");
      assert.throws(
        () => mounted.db.acquireWorktreeWriterLock(wt.id, "sess_coder_B"),
        (err) => err.code === "WORKTREE_WRITE_LOCK_CONFLICT",
      );
      // Also verify raw SQLite partial unique index idx_worktrees_single_writer rejects duplicate active writer row.
      assert.throws(() => {
        mounted.db.db
          .prepare(
            `INSERT INTO worktrees (id, workspace_id, run_id, path, branch, base_commit, active_writer_session_id, status, created_at)
             VALUES ('wt_dup', ?, ?, ?, 'b2', ?, 'sess_coder_B', 'active', 1)`,
          )
          .run(mounted.workdir.id, run.id, wt.path, wt.baseCommit);
      }, /UNIQUE constraint failed/);

      // INV-5: Blind reviewer & verifier reject session reuse.
      await assert.rejects(
        kernel.orchestrator.spawnRoleSession({
          workspaceSlug: "inv-proj",
          runId: run.id,
          role: "reviewer",
          reuseSessionId: "sess_coder_A",
          prompt: "Review",
        }),
        (err) => err.code === "BLIND_SESSION_REUSE_FORBIDDEN",
      );
      await assert.rejects(
        kernel.orchestrator.spawnRoleSession({
          workspaceSlug: "inv-proj",
          runId: run.id,
          role: "verifier",
          reuseSessionId: planRes.session.id,
          prompt: "Verify",
        }),
        (err) => err.code === "BLIND_SESSION_REUSE_FORBIDDEN",
      );

      // INV-4: Verifier mutating worktree files must flip verify verdict to FAIL!
      const updatedRun = mounted.db.getRun(run.id);
      updatedRun.worktreeId = wt.id;
      mounted.db.upsertRun(updatedRun);

      const verRes = await kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "inv-proj",
        runId: run.id,
        role: "verifier",
        prompt: "Verify worktree",
      });
      assert.equal(verRes.verify.verdict, "fail");
      assert.ok(verRes.verify.checks.some((c) => c.criterion.includes("INV-4")));

      // INV-5: resumeSession rejects verifier/reviewer session IDs.
      await assert.rejects(
        kernel.orchestrator.resumeSession(verRes.session.id, "Re-verify"),
        (err) => err.code === "BLIND_SESSION_REUSE_FORBIDDEN",
      );
    } finally {
      await kernel.shutdown();
    }
  });

  it("Unified Room Bus: @mention gating, NO_REPLY suppression, max_hops breaker, zero self-echo & Triggers (manual + room.archived chain + loop breaker)", async () => {
    const homeDir = path.join(rootTmp, "room-home");
    const repoA = path.join(rootTmp, "room-repo-a");
    const repoB = path.join(rootTmp, "room-repo-b");
    await initTempGitRepo(repoA);
    await initTempGitRepo(repoB);

    const wokenLog = [];
    const { factory } = createMockClientFactory(async ({ session, message }) => {
      wokenLog.push({ sessionId: session.id, message });
      if (message.includes("STAY_SILENT")) return "NO_REPLY";
      if (message.includes("PING_LOOP")) {
        // Ping the other participant to test max_hops circuit breaker.
        return session.workdirPath.includes("repo-a")
          ? "Ping back @repo-b PING_LOOP"
          : "Ping back @repo-a PING_LOOP";
      }
      if (message.includes("SELF_PING")) {
        return `Self mention @${session.id}`;
      }
      return `Replied from ${session.id}`;
    });

    const kernel = new TailAgentKernel({ homeDir, clientFactory: factory });
    await kernel.boot();

    try {
      const wsA = await kernel.mountWorkspace(repoA, { slug: "repo-a" });
      const wsB = await kernel.mountWorkspace(repoB, { slug: "repo-b" });

      // Multi-workspace human room.
      const room = kernel.roomBus.createRoom({
        name: "Cross-Project Room",
        kind: "human",
        ownerWorkspaceSlug: "home",
        maxHops: 3,
        participants: [
          { kind: "human", id: "human" },
          { kind: "session", id: wsA.workdir.chatSessionId, workdirSlug: "repo-a", role: "chat" },
          { kind: "session", id: wsB.workdir.chatSessionId, workdirSlug: "repo-b", role: "chat" },
        ],
      });

      // 1) No @mention in multi-party room -> 0 wakeups (H2H = 0 Token).
      const noMention = await kernel.roomBus.postMessage({
        roomId: room.id,
        senderKind: "human",
        senderId: "human",
        body: "Just talking to another human without mentions",
        awaitWakeups: true,
      });
      assert.deepEqual(noMention.wokenSessionIds, []);
      assert.equal(wokenLog.length, 0);

      // 2) Explicit @repo-a -> wakes ONLY repo-a; NO_REPLY is suppressed from room_messages.
      const silentRes = await kernel.roomBus.postMessage({
        roomId: room.id,
        senderKind: "human",
        senderId: "human",
        body: "@repo-a STAY_SILENT",
        awaitWakeups: true,
      });
      assert.deepEqual(silentRes.wokenSessionIds, [wsA.workdir.chatSessionId]);
      const msgsAfterSilent = kernel.roomBus.getMessages(room.id);
      assert.equal(msgsAfterSilent.length, 2, "NO_REPLY must not append a room message");

      // 3) Zero self-echo: repo-a mentioning itself does not re-wake repo-a.
      wokenLog.length = 0;
      await kernel.roomBus.postMessage({
        roomId: room.id,
        senderKind: "human",
        senderId: "human",
        body: "@repo-a SELF_PING",
        awaitWakeups: true,
      });
      assert.equal(wokenLog.length, 1, "Agent must never echo/wake itself");

      // 4) max_hops circuit breaker stops ping-pong at hopCount >= maxHops (3).
      wokenLog.length = 0;
      await kernel.roomBus.postMessage({
        roomId: room.id,
        senderKind: "human",
        senderId: "human",
        body: "@repo-a PING_LOOP",
        awaitWakeups: true,
      });
      const allMsgs = kernel.roomBus.getMessages(room.id);
      const maxObservedHop = Math.max(...allMsgs.map((m) => m.hopCount));
      assert.equal(maxObservedHop, 3, "Loop must halt cleanly at maxHops=3");
      assert.equal(wokenLog.length, 3);

      // 5) Declarative Trigger Engine: manual + room.archived chain + max_hops loop breaker.
      const manualTrig = await kernel.triggerEngine.registerAutomation({
        id: "trig_manual_audit",
        workspaceSlug: "repo-a",
        name: "Manual Audit",
        kind: "manual",
        boundRole: "director",
        targetRoomMode: "fresh",
      });
      const chainTrig = await kernel.triggerEngine.registerAutomation({
        id: "trig_on_archive",
        workspaceSlug: "home",
        name: "On Room Archived Followup",
        kind: "room.archived",
        config: { roomKind: "automation" },
        boundRole: "director",
        targetRoomMode: "fresh",
        maxHops: 2,
      });

      wokenLog.length = 0;
      const fired = await kernel.triggerEngine.fireTrigger(manualTrig.id, {
        payload: { reason: "nightly" },
        awaitWakeups: true,
      });
      assert.equal(fired.status, "fired");
      assert.ok(fired.roomId);
      const autoRoomMsgs = kernel.roomBus.getMessages(fired.roomId);
      assert.equal(autoRoomMsgs[0].messageType, "trigger_event");
      assert.equal(autoRoomMsgs[0].senderKind, "trigger");
      assert.equal(autoRoomMsgs[0].structuredPayload.triggerEvent.triggerId, manualTrig.id);
      assert.ok(wokenLog.some((w) => w.sessionId === wsA.workdir.directorSessionId));

      // Archive the automation room -> triggers room.archived chain with correlation_id!
      kernel.roomBus.archiveRoom(fired.roomId, {
        correlationId: "corr_chain_1",
        hopCount: 0,
      });
      await delay(100);
      const chainRuns = kernel.workspaceManager
        .getHome()
        .db.listTriggerRuns(chainTrig.id);
      assert.equal(chainRuns.length, 1);
      assert.equal(chainRuns[0].status, "fired");
      assert.equal(chainRuns[0].correlationId, "corr_chain_1");
      assert.equal(chainRuns[0].hopCount, 1);

      // Archiving the chained room at hopCount=1 pushes nextHop=2 == maxHops(2) -> blocked!
      kernel.roomBus.archiveRoom(chainRuns[0].roomId, {
        correlationId: "corr_chain_1",
        hopCount: 1,
      });
      await delay(100);
      const chainRunsAfter = kernel.workspaceManager
        .getHome()
        .db.listTriggerRuns(chainTrig.id);
      assert.equal(chainRunsAfter.length, 2);
      assert.equal(chainRunsAfter[0].status, "blocked_max_hops");
      assert.equal(chainRunsAfter[0].hopCount, 2);
    } finally {
      await kernel.shutdown();
    }
  });

  it("tailagentd HTTP + SSE API, approvals, plans, steer -> director injection, /btw JSONL filtering, CLI & restart recovery from .tailagent/ truth", async () => {
    const homeDir = path.join(rootTmp, "daemon-home");
    const repoDir = path.join(rootTmp, "daemon-repo");
    const webDist = path.join(rootTmp, "fake-web-dist");
    await initTempGitRepo(repoDir);
    await mkdir(webDist, { recursive: true });
    await writeFile(path.join(webDist, "index.html"), "<html><body>TailAgent UI</body></html>", "utf8");

    const directorInputs = [];
    const { factory } = createMockClientFactory(async ({ session, message, client }) => {
      if (session.role === "director") {
        directorInputs.push(message);
      }
      if (session.role === "coder" && message.includes("TRIGGER_APPROVAL")) {
        const decision = await client.requestApproval({
          type: "extension_ui_request",
          id: "rpc_ui_req_1",
          method: "select",
          title: "Allow tool: bash\nCommand: npm test",
          options: ["Approve", "Approve bash for this session", "Deny"],
          approval: true,
          toolCallId: "tc_bash_1",
        });
        await client.callHostTool("submit_delivery", {
          summary: `Delivered after approval=${decision.value}`,
          commits: [],
          changedFiles: ["index.js"],
          checksRun: ["npm test"],
          artifactUris: [],
          openRisks: [],
        });
        return `Approval received: ${decision.value}`;
      }
      if (session.role === "planner") {
        await client.callHostTool("submit_plan", {
          goal: "Ship feature X",
          affectedFiles: ["index.js"],
          steps: ["Implement feature X"],
          acceptanceCriteria: ["Feature X returns 42"],
        });
        return "Plan ready";
      }
      return `OK:${session.role}`;
    });

    const daemon1 = new TailagentDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      webDistDir: webDist,
      clientFactory: factory,
    });
    const { baseUrl } = await daemon1.start();

    // Connect SSE stream and collect live events.
    const sseEvents = [];
    const sseAbort = new AbortController();
    const ssePromise = (async () => {
      const res = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const block of parts) {
          const evLine = block.split("\n").find((l) => l.startsWith("event: "));
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (evLine && dataLine) {
            sseEvents.push({
              event: evLine.slice(7).trim(),
              data: JSON.parse(dataLine.slice(6)),
            });
          }
        }
      }
    })().catch(() => {});

    try {
      // Static frontend & SPA fallback.
      const indexHtml = await (await fetch(`${baseUrl}/`)).text();
      assert.ok(indexHtml.includes("TailAgent UI"));
      const spaHtml = await (await fetch(`${baseUrl}/rooms/some-client-route`)).text();
      assert.ok(spaHtml.includes("TailAgent UI"));

      // Health & mount workspace via HTTP.
      const health = await (await fetch(`${baseUrl}/api/health`)).json();
      assert.equal(health.ok, true);

      const mountRes = await fetch(`${baseUrl}/api/workspaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoPath: repoDir, slug: "web-proj" }),
      });
      assert.equal(mountRes.status, 201);
      const { workspace } = await mountRes.json();
      assert.equal(workspace.slug, "web-proj");

      // Post message to workspace direct Room via HTTP.
      const msgRes = await fetch(`${baseUrl}/api/rooms/room_direct_web-proj/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "Hello chat", awaitWakeups: true }),
      });
      assert.equal(msgRes.status, 201);

      // Run /btw on chat session and confirm /api/sessions/:id/messages filters out model_usage(purpose="btw").
      const btwRes = await (
        await fetch(`${baseUrl}/api/sessions/${workspace.chatSessionId}/btw`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question: "Quick status?" }),
        })
      ).json();
      assert.equal(btwRes.answer, "BTW_ANSWER:Quick status?");

      const sessMsgs = await (
        await fetch(`${baseUrl}/api/sessions/${workspace.chatSessionId}/messages`)
      ).json();
      assert.ok(sessMsgs.messages.length >= 2);
      assert.equal(
        sessMsgs.messages.every((m) => m.type === "message"),
        true,
        "Session messages must filter out non-message model_usage records",
      );

      // Steer session via HTTP -> records human_interventions -> injected into director's next turn!
      const steerRes = await (
        await fetch(`${baseUrl}/api/sessions/${workspace.chatSessionId}/steer`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "Focus on minimal diff" }),
        })
      ).json();
      assert.equal(steerRes.delivered, true);

      const wsMounted = daemon1.kernel.workspaceManager.getWorkspaceBySlug("web-proj");
      await daemon1.kernel.orchestrator.wakeDirector(wsMounted, "Check status");
      assert.ok(
        directorInputs.some((t) => t.includes("[Human Interventions Since Last Director Turn]")),
        "Director next turn must receive human_interventions summary",
      );
      assert.ok(directorInputs.some((t) => t.includes("Focus on minimal diff")));

      // Plan workflow + HTTP 409 on plan_hash mismatch + approve.
      const { run } = await daemon1.kernel.orchestrator.submitIntent({
        workspaceSlug: "web-proj",
        title: "Feature X",
        intent: "Build Feature X",
        awaitDirector: true,
      });
      const planOut = await daemon1.kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "web-proj",
        runId: run.id,
        role: "planner",
        prompt: "Plan X",
      });
      await daemon1.kernel.orchestrator.requestPlanConfirm(planOut.plan.id);

      const badConfirm = await fetch(`${baseUrl}/api/plans/${planOut.plan.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", planHash: "wrong_hash", wakeDirector: false }),
      });
      assert.equal(badConfirm.status, 409);

      const okConfirm = await fetch(`${baseUrl}/api/plans/${planOut.plan.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "approve",
          planHash: planOut.plan.planHash,
          wakeDirector: false,
        }),
      });
      assert.equal(okConfirm.status, 200);

      // Spawn coder that triggers a real extension_ui_request approval -> resolve via HTTP!
      const coderPromise = daemon1.kernel.orchestrator.spawnRoleSession({
        workspaceSlug: "web-proj",
        runId: run.id,
        role: "coder",
        planId: planOut.plan.id,
        planHash: planOut.plan.planHash,
        prompt: "TRIGGER_APPROVAL",
      });

      // Wait for pending approval to appear in /api/approvals.
      let pendingApproval = null;
      for (let i = 0; i < 40; i++) {
        const apprBody = await (await fetch(`${baseUrl}/api/approvals`)).json();
        if (apprBody.approvals.length > 0) {
          pendingApproval = apprBody.approvals[0];
          break;
        }
        await delay(25);
      }
      assert.ok(pendingApproval, "Expected pending approval in /api/approvals");

      const resolveRes = await fetch(`${baseUrl}/api/approvals/${pendingApproval.id}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "Approve" }),
      });
      assert.equal(resolveRes.status, 200);

      const coderOut = await coderPromise;
      assert.ok(coderOut.delivery.summary.includes("Approve"));

      // Panel aggregation + CLI ps/status smoke test.
      const panel = await (await fetch(`${baseUrl}/api/panel`)).json();
      assert.ok(panel.sessions.length >= 4);
      assert.ok(panel.totals.costUsd > 0);

      const manifestRes = await (await fetch(`${baseUrl}/api/runs/${run.id}/manifest`)).json();
      assert.equal(manifestRes.manifest.run.id, run.id);
      assert.ok(manifestRes.manifest.artifacts.length >= 2);

      // Register & fire automation via HTTP.
      const autoCreate = await (
        await fetch(`${baseUrl}/api/automations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "auto_http_1",
            workspaceSlug: "web-proj",
            name: "HTTP Manual Trigger",
            kind: "manual",
            boundRole: "director",
          }),
        })
      ).json();
      assert.equal(autoCreate.automation.id, "auto_http_1");

      const fireRes = await (
        await fetch(`${baseUrl}/api/automations/auto_http_1/fire`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ payload: { source: "test" }, awaitWakeups: true }),
        })
      ).json();
      assert.equal(fireRes.status, "fired");
      assert.ok(fireRes.roomId);

      // Verify CLI `status` and `ps` succeed against live daemon.
      assert.equal(await runCli(["status", "--url", baseUrl]), 0);
      assert.equal(await runCli(["ps", "--url", baseUrl]), 0);

      // Verify SSE delivered key real-time events.
      await delay(50);
      const sseTypes = new Set(sseEvents.map((e) => e.event));
      assert.ok(sseTypes.has("connected"));
      assert.ok(sseTypes.has("room_message"));
      assert.ok(sseTypes.has("approval_pending"));
      assert.ok(sseTypes.has("approval_resolved"));
      assert.ok(sseTypes.has("plan_confirmed"));
      assert.ok(sseTypes.has("trigger_fired"));
    } finally {
      sseAbort.abort();
      await ssePromise;
      await daemon1.stop();
    }

    // --- Restart Recovery Verification: zero daemon-only state ---
    const daemon2 = new TailagentDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      webDistDir: webDist,
      clientFactory: factory,
    });
    const { baseUrl: url2 } = await daemon2.start();
    try {
      const wsList = await (await fetch(`${url2}/api/workspaces`)).json();
      assert.ok(
        wsList.workspaces.some((w) => w.slug === "web-proj"),
        "Mounted workspace must survive daemon restart purely from .tailagent/ registry",
      );

      const roomsList = await (await fetch(`${url2}/api/rooms`)).json();
      assert.ok(roomsList.rooms.some((r) => r.id === "room_direct_web-proj"));

      const msgs = await (
        await fetch(`${url2}/api/rooms/room_direct_web-proj/messages`)
      ).json();
      assert.ok(msgs.messages.some((m) => m.body === "Hello chat"));

      const plans = await (await fetch(`${url2}/api/plans`)).json();
      assert.ok(plans.plans.some((p) => p.status === "approved"));

      const autos = await (await fetch(`${url2}/api/automations`)).json();
      assert.ok(autos.automations.some((a) => a.id === "auto_http_1"));

      const panel2 = await (await fetch(`${url2}/api/panel`)).json();
      assert.equal(
        panel2.sessions.every((s) => s.physicalState === "hibernated" || s.physicalState === "cold"),
        true,
        "Sessions from previous daemon life must reconcile to hibernated/cold on boot",
      );
    } finally {
      await daemon2.stop();
    }
  });
});
