import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

import { TailagentDaemon } from "../packages/daemon/src/index.ts";

const execFileAsync = promisify(execFile);

async function createSampleGitRepo(repoDir) {
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await mkdir(path.join(repoDir, "tests"), { recursive: true });

  await writeFile(
    path.join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "calc-repo",
        version: "0.1.0",
        type: "module",
        scripts: {
          test: "node --test tests/*.test.mjs",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  await writeFile(
    path.join(repoDir, "src/math.mjs"),
    `export function add(a, b) {\n  return a + b;\n}\n`,
    "utf8",
  );

  await writeFile(
    path.join(repoDir, "tests/math.test.mjs"),
    `import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\n\ndescribe("math", () => {\n  it("adds numbers", () => {\n    assert.equal(add(2, 3), 5);\n  });\n});\n`,
    "utf8",
  );

  await writeFile(path.join(repoDir, ".gitignore"), "node_modules/\n.env\n", "utf8");

  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "TailAgent E2E"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "e2e@tailagent.local"], { cwd: repoDir });
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "initial calc repo"], { cwd: repoDir });
}

describe("Phase 1 — Live Real `omp` End-to-End Verification (ds flash + neon)", () => {
  let rootTmp;
  let homeDir;
  let repoDir;
  let daemon;
  let baseUrl;
  let mountedWorkspace;

  before(async () => {
    rootTmp = await mkdtemp(path.join(tmpdir(), "tailagent-p1-live-"));
    homeDir = path.join(rootTmp, "home");
    repoDir = path.join(rootTmp, "calc-repo");
    await createSampleGitRepo(repoDir);

    daemon = new TailagentDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir,
    });
    const info = await daemon.start();
    baseUrl = info.baseUrl;

    const mountRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoPath: repoDir, slug: "calc-repo", name: "Calc Repo" }),
    });
    assert.equal(mountRes.status, 201);
    mountedWorkspace = (await mountRes.json()).workspace;
  });

  after(async () => {
    if (daemon) {
      await daemon.stop();
    }
    if (rootTmp) {
      await rm(rootTmp, { recursive: true, force: true });
    }
  });

  it("Flow 1: chat answers workspace status via tailagent://proc/... with 0 brain wakeups", { timeout: 120_000 }, async () => {
    const res = await fetch(`${baseUrl}/api/rooms/room_direct_calc-repo/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        body: "Read tailagent://proc/workspace/calc-repo and tell me the workspace slug, defaultBranch, and number of active locks. Do NOT start any task or call submit_intent.",
        awaitWakeups: true,
      }),
    });
    assert.equal(res.status, 201);

    const msgsBody = await (
      await fetch(`${baseUrl}/api/rooms/room_direct_calc-repo/messages`)
    ).json();
    const chatReplies = msgsBody.messages.filter(
      (m) => m.senderKind === "session" && m.senderId === mountedWorkspace.chatSessionId,
    );
    assert.ok(chatReplies.length >= 1, "Expected chat reply in direct room");
    const lastReply = chatReplies.at(-1).body;
    assert.match(lastReply, /calc-repo|main/i, `Expected workspace status in reply, got: ${lastReply}`);

    // Verify 0 brain wakeups (director remained cold and 0 runs created).
    const directorInfo = await (
      await fetch(`${baseUrl}/api/sessions/${mountedWorkspace.directorSessionId}`)
    ).json();
    assert.equal(
      directorInfo.session.physicalState,
      "cold",
      `Director must NOT be woken for status query (was ${directorInfo.session.physicalState})`,
    );
    const ws = daemon.kernel.workspaceManager.getWorkspaceBySlug("calc-repo");
    assert.equal(ws.db.listRuns().length, 0, "Status query must create 0 runs");
  });

  it("Flow 2: full pyramid E2E (chat -> director -> planner -> plan_hash confirm -> coder in worktree w/ approval -> blind reviewer + verifier -> deterministic merge & archive)", { timeout: 420_000 }, async () => {
    const resolvedApprovals = [];
    let stopApprovalWatcher = false;

    // Poll /api/approvals and approve real extension_ui_request prompts via HTTP API.
    const approvalWatcher = (async () => {
      const seen = new Set();
      while (!stopApprovalWatcher) {
        try {
          const body = await (await fetch(`${baseUrl}/api/approvals`)).json();
          for (const appr of body.approvals) {
            if (seen.has(appr.id)) continue;
            seen.add(appr.id);
            const approveOption =
              appr.options.find((opt) => opt === "Approve") ??
              appr.options.find((opt) => /approve/i.test(opt)) ??
              "Approve";
            const r = await fetch(`${baseUrl}/api/approvals/${appr.id}/resolve`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ value: approveOption, actor: "e2e-human" }),
            });
            if (r.ok) {
              resolvedApprovals.push({ id: appr.id, title: appr.title, chosen: approveOption });
            }
          }
        } catch {
          // Ignore transient poll errors during shutdown.
        }
        await delay(250);
      }
    })();

    try {
      // 1) Human asks chat to implement a tiny pure helper + unit test.
      const postRes = await fetch(`${baseUrl}/api/rooms/room_direct_calc-repo/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: "Please implement a pure function `multiply(a, b)` returning `a * b` in `src/math.mjs` and add a unit test for `multiply` in `tests/math.test.mjs` so `node --test` passes. Please call submit_intent so the director plans and implements it.",
          awaitWakeups: true,
        }),
      });
      assert.equal(postRes.status, 201);

      // 2) Wait for director -> planner -> request_plan_confirm.
      let awaitingPlan = null;
      const planDeadline = Date.now() + 150_000;
      while (Date.now() < planDeadline) {
        const plansBody = await (
          await fetch(`${baseUrl}/api/plans?status=awaiting_confirm`)
        ).json();
        if (plansBody.plans.length > 0) {
          awaitingPlan = plansBody.plans[0];
          break;
        }
        await delay(500);
      }
      assert.ok(awaitingPlan, "Expected a plan in awaiting_confirm state");
      assert.match(awaitingPlan.planHash, /^[0-9a-f]{64}$/, "plan_hash must be SHA-256 hex");

      // 3) Human approves plan locking plan_hash via REST API.
      const confirmRes = await fetch(`${baseUrl}/api/plans/${awaitingPlan.id}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "approve",
          planHash: awaitingPlan.planHash,
          actor: "e2e-human",
        }),
      });
      assert.equal(confirmRes.status, 200);

      // 4) Wait for coder -> blind reviewer -> independent verifier -> deterministic merge & archive.
      let manifest = null;
      const mergeDeadline = Date.now() + 240_000;
      while (Date.now() < mergeDeadline) {
        const res = await fetch(`${baseUrl}/api/runs/${awaitingPlan.runId}/manifest`);
        if (res.ok) {
          const body = await res.json();
          manifest = body.manifest;
          if (manifest.run.status === "merged" || manifest.run.status === "failed") {
            break;
          }
        }
        await delay(1_000);
      }

      assert.ok(manifest, "Expected run manifest");
      assert.equal(
        manifest.run.status,
        "merged",
        `Expected run status "merged", got "${manifest.run.status}". Artifacts: ${JSON.stringify(manifest.artifacts.map((a) => ({ kind: a.kind, summary: a.summary })))}`,
      );

      // Verify INV-5: blind reviewer & verifier ran in distinct fresh sessions from coder & planner.
      assert.ok(manifest.run.coderSessionId, "Expected coderSessionId");
      assert.ok(manifest.run.reviewerSessionId, "Expected reviewerSessionId");
      assert.ok(manifest.run.verifierSessionId, "Expected verifierSessionId");
      assert.notEqual(manifest.run.reviewerSessionId, manifest.run.coderSessionId);
      assert.notEqual(manifest.run.verifierSessionId, manifest.run.coderSessionId);
      assert.notEqual(manifest.run.reviewerSessionId, awaitingPlan.plannerSessionId);
      assert.notEqual(manifest.run.verifierSessionId, awaitingPlan.plannerSessionId);
      assert.notEqual(manifest.run.reviewerSessionId, manifest.run.verifierSessionId);

      // Verify real extension_ui_request approval(s) were intercepted and resolved via API.
      assert.ok(
        resolvedApprovals.length >= 1,
        "Expected at least one real omp extension_ui_request approval resolved via HTTP API",
      );

      // Verify archive_entries persisted in <repo>/.tailagent/state/workspace.db & searchable.
      const archiveSearch = await (
        await fetch(`${baseUrl}/api/archive/search?q=multiply&workspace=calc-repo`)
      ).json();
      assert.ok(
        archiveSearch.results.some((r) => r.runId === awaitingPlan.runId && r.outcome === "merged"),
        "Expected merged archive entry in workspace.db",
      );

      // Verify real merged repository code & unit tests pass on main branch!
      const mathSrc = await readFile(path.join(repoDir, "src/math.mjs"), "utf8");
      assert.match(mathSrc, /export\s+function\s+multiply/, "src/math.mjs should export multiply");

      const cleanEnv = { ...process.env };
      delete cleanEnv.NODE_TEST_CONTEXT;
      const { stdout: testOut } = await execFileAsync(
        "node",
        ["--test", "--test-reporter=spec", "tests/math.test.mjs"],
        { cwd: repoDir, env: cleanEnv },
      );
      assert.match(testOut, /pass\s+[2-9]/i, `Expected >=2 passing tests, got:\n${testOut}`);

      // Also execute multiply(6, 7) directly against merged module.
      const { stdout: evalOut } = await execFileAsync(
        "node",
        ["-e", 'import("./src/math.mjs").then((m) => console.log(m.multiply(6, 7)))'],
        { cwd: repoDir },
      );
      assert.equal(evalOut.trim(), "42");

      // Verify repo working tree is clean (.tailagent/ ignored via .git/info/exclude).
      const { stdout: gitStatus } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd: repoDir,
      });
      assert.equal(gitStatus.trim(), "", `Expected clean merged git repo, got: ${gitStatus}`);

      // Verify token & cost telemetry persisted into Panel.
      const panel = await (await fetch(`${baseUrl}/api/panel`)).json();
      assert.ok(panel.totals.tokenIn > 0, "Expected non-zero tokenIn telemetry");
      assert.ok(panel.totals.costUsd > 0, "Expected non-zero costUsd telemetry");
    } finally {
      stopApprovalWatcher = true;
      await approvalWatcher;
    }
  });

  it("Flow 3: fire declarative Trigger via API -> creates Automation Room with TriggerEvent and wakes real bound agent", { timeout: 120_000 }, async () => {
    const createRes = await fetch(`${baseUrl}/api/automations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "trig_live_healthcheck",
        workspaceSlug: "calc-repo",
        name: "Live Healthcheck Trigger",
        kind: "manual",
        targetRoomMode: "fresh",
        boundRole: "chat",
      }),
    });
    assert.equal(createRes.status, 201);

    const fireRes = await fetch(`${baseUrl}/api/automations/trig_live_healthcheck/fire`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payload: { check: "e2e_trigger_probe", instruction: "Acknowledge this trigger concisely with TRIGGER_ACK_OK." },
        awaitWakeups: true,
      }),
    });
    assert.equal(fireRes.status, 200);
    const fireBody = await fireRes.json();
    assert.equal(fireBody.status, "fired");
    assert.ok(fireBody.roomId);

    const roomMsgs = await (
      await fetch(`${baseUrl}/api/rooms/${fireBody.roomId}/messages`)
    ).json();
    assert.ok(roomMsgs.messages.length >= 2, "Expected TriggerEvent + woken agent reply in Automation Room");
    assert.equal(roomMsgs.messages[0].senderKind, "trigger");
    assert.equal(roomMsgs.messages[0].messageType, "trigger_event");
    assert.equal(
      roomMsgs.messages[0].structuredPayload.triggerEvent.triggerId,
      "trig_live_healthcheck",
    );
    assert.equal(roomMsgs.messages[1].senderKind, "session");
    assert.equal(roomMsgs.messages[1].senderId, mountedWorkspace.chatSessionId);
  });
});
