import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { OmpRpcClient } from "../packages/kernel/src/omp-rpc-client.ts";

const execFileAsync = promisify(execFile);

const NEON_PROVIDER = "google-ai-ultra";
const NEON_MODEL_ID = "gemini-4-neon";
const NEON_SELECTOR = `${NEON_PROVIDER}/${NEON_MODEL_ID}`;

const DS_FLASH_PROVIDER = "deepseek";
const DS_FLASH_MODEL_ID = "deepseek-flash";
const DS_FLASH_SELECTOR = `${DS_FLASH_PROVIDER}/${DS_FLASH_MODEL_ID}`;

const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), `tailagent-phase0-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function baseIsolationOptions(cwd, sessionDir) {
  return {
    cwd,
    sessionDir,
    mode: "rpc-ui",
    noUi: true,
    noExtensions: true,
    noSkills: true,
    noRules: true,
    noContextFiles: true,
    onlyMcp: "",
  };
}

function extractUsage(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.usage) {
      return ev.message.usage;
    }
  }
  return null;
}

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Phase 0 — Real omp v19.9.1 Contract Probes", () => {
  it(
    "Probe 1: Model Availability (neon & ds flash) + live prompt & usage reporting",
    { timeout: 120_000 },
    async () => {
      const workDir = await makeTempDir("p1-work");
      const sessionDir = await makeTempDir("p1-sess");

      const { client, ready } = await OmpRpcClient.spawn({
        ...baseIsolationOptions(workDir, sessionDir),
        tools: ["read"],
        model: NEON_SELECTOR,
        thinking: "low",
      });

      try {
        assert.equal(ready.type, "ready");
        await client.negotiateProtocol(2);

        const available = await client.getAvailableModels();
        assert.ok(Array.isArray(available.models), "get_available_models should return models[]");

        const neonModel = available.models.find(
          (m) => m.provider === NEON_PROVIDER && m.id === NEON_MODEL_ID,
        );
        assert.ok(neonModel, `Expected ${NEON_SELECTOR} to exist in get_available_models`);

        const dsFlashModel = available.models.find(
          (m) => m.provider === DS_FLASH_PROVIDER && m.id === DS_FLASH_MODEL_ID,
        );
        assert.ok(dsFlashModel, `Expected ${DS_FLASH_SELECTOR} to exist in get_available_models`);

        const pickerNeon = await client.getModelPicker("neon", 5);
        assert.ok(pickerNeon.rows.length > 0, "get_model_picker('neon') should return matches");

        const pickerDs = await client.getModelPicker("deepseek-flash", 5);
        assert.ok(pickerDs.rows.length > 0, "get_model_picker('deepseek-flash') should return matches");

        // Live minimal prompt with neon
        await client.setModel(NEON_PROVIDER, NEON_MODEL_ID, "low");
        const neonTurn = await client.promptAndWait(
          "Reply with exactly: NEON_PROBE_OK",
          { timeoutMs: 60_000 },
        );
        assert.equal(neonTurn.promptResult?.status, "completed");
        assert.match(neonTurn.assistantText ?? "", /NEON_PROBE_OK/);
        const neonUsage = extractUsage(neonTurn.events);
        assert.ok(neonUsage, "Expected assistant usage metadata on message_end for neon");
        assert.ok(
          (neonUsage.input ?? 0) > 0 && (neonUsage.output ?? 0) > 0,
          `Expected positive input/output tokens for neon, got ${JSON.stringify(neonUsage)}`,
        );

        // Live minimal prompt with deepseek-flash
        await client.setModel(DS_FLASH_PROVIDER, DS_FLASH_MODEL_ID, "low");
        const dsTurn = await client.promptAndWait(
          "Reply with exactly: DS_FLASH_PROBE_OK",
          { timeoutMs: 60_000 },
        );
        assert.equal(dsTurn.promptResult?.status, "completed");
        assert.match(dsTurn.assistantText ?? "", /DS_FLASH_PROBE_OK/);
        const dsUsage = extractUsage(dsTurn.events);
        assert.ok(dsUsage, "Expected assistant usage metadata on message_end for ds flash");
        assert.ok(
          (dsUsage.input ?? 0) > 0 && (dsUsage.output ?? 0) > 0,
          `Expected positive input/output tokens for ds flash, got ${JSON.stringify(dsUsage)}`,
        );

        const stats = await client.getSessionStats();

        console.log(
          "[PROBE1_METRICS]",
          JSON.stringify({
            availableCount: available.models.length,
            neon: {
              provider: neonModel.provider,
              id: neonModel.id,
              name: neonModel.name,
              contextWindow: neonModel.contextWindow,
              maxTokens: neonModel.maxTokens,
              usage: neonUsage,
            },
            dsFlash: {
              provider: dsFlashModel.provider,
              id: dsFlashModel.id,
              name: dsFlashModel.name,
              contextWindow: dsFlashModel.contextWindow,
              maxTokens: dsFlashModel.maxTokens,
              usage: dsUsage,
            },
            stats,
          }),
        );
      } finally {
        const exit = await client.close();
        assert.equal(exit.code, 0, `Expected graceful exit 0, got ${JSON.stringify(exit)}`);
      }
    },
  );

  it(
    "Probe 2: Protocol v2 Lifecycle, Isolation, Event Filter (delta), Shutdown & Warm open_session Resume",
    { timeout: 120_000 },
    async () => {
      const workDir = await makeTempDir("p2-work");
      const sessionDir = await makeTempDir("p2-sess");
      const sentinel = "TAILAGENT_RESUME_SENTINEL_7391";

      // Process 1: cold boot, negotiate v2, delta filter, establish context, graceful shutdown
      const { client: c1, ready, readyLatencyMs } = await OmpRpcClient.spawn({
        ...baseIsolationOptions(workDir, sessionDir),
        tools: ["read", "glob", "grep"],
        model: NEON_SELECTOR,
        thinking: "low",
      });

      let savedSessionId;
      let savedSessionFile;
      try {
        assert.equal(ready.protocolVersion, 1);
        assert.ok(
          Array.isArray(ready.supportedProtocolVersions) &&
            ready.supportedProtocolVersions.includes(2),
          "ready frame must advertise protocol v2",
        );

        const neg = await c1.negotiateProtocol(2);
        assert.equal(neg.protocolVersion, 2);

        const filterRes = await c1.setEventFilter(null, "delta");
        assert.equal(filterRes.events, null);
        assert.equal(filterRes.messageUpdates, "delta");

        const turn1 = await c1.promptAndWait(
          `Remember this exact code word for later in this session: ${sentinel}. Reply with only: STORED`,
          { timeoutMs: 60_000 },
        );
        assert.equal(turn1.promptResult?.agentInvoked, true);
        assert.equal(turn1.promptResult?.status, "completed");
        assert.equal(turn1.settled, true);

        const idxPromptResult = turn1.events.findIndex((e) => e.type === "prompt_result");
        const idxSettled = turn1.events.findIndex((e) => e.type === "session_settled");
        assert.ok(idxPromptResult >= 0, "Expected prompt_result frame");
        assert.ok(idxSettled > idxPromptResult, "session_settled must arrive after prompt_result");

        const deltaFrames = turn1.events.filter((e) => e.type === "message_update");
        assert.ok(deltaFrames.length > 0, "Expected message_update frames");
        for (const df of deltaFrames) {
          assert.equal(
            "partial" in (df.assistantMessageEvent ?? {}),
            false,
            "delta projection should omit assistantMessageEvent.partial",
          );
        }

        const state1 = await c1.getState();
        savedSessionId = state1.sessionId;
        savedSessionFile = state1.sessionFile;
        assert.ok(typeof savedSessionId === "string" && savedSessionId.length > 0);
        assert.ok(typeof savedSessionFile === "string" && existsSync(savedSessionFile));
      } finally {
        const exit1 = await c1.close();
        assert.equal(exit1.code, 0, `Process 1 graceful shutdown failed: ${JSON.stringify(exit1)}`);
      }

      // Process 2: fresh spawn, warm resume via open_session, verify memory continuity
      const { client: c2 } = await OmpRpcClient.spawn({
        ...baseIsolationOptions(workDir, sessionDir),
        tools: ["read", "glob", "grep"],
        model: NEON_SELECTOR,
        thinking: "low",
      });

      try {
        await c2.negotiateProtocol(2);
        const tResume0 = performance.now();
        const opened = await c2.openSession({
          sessionDir,
          provider: NEON_PROVIDER,
          modelId: NEON_MODEL_ID,
        });
        const resumeLatencyMs = Math.round((performance.now() - tResume0) * 100) / 100;

        assert.equal(opened.cancelled, false);
        assert.equal(opened.resumed, true);
        assert.equal(opened.sessionId, savedSessionId);

        const turn2 = await c2.promptAndWait(
          "What exact code word did I ask you to remember earlier? Reply with ONLY that exact code word.",
          { timeoutMs: 60_000 },
        );
        assert.equal(turn2.promptResult?.status, "completed");
        assert.match(turn2.assistantText ?? "", new RegExp(sentinel));

        console.log(
          "[PROBE2_METRICS]",
          JSON.stringify({
            readyFrame: ready,
            readyLatencyMs,
            resumeLatencyMs,
            savedSessionId,
            resumedSessionId: opened.sessionId,
            recalledText: (turn2.assistantText ?? "").trim(),
          }),
        );
      } finally {
        const exit2 = await c2.close();
        assert.equal(exit2.code, 0, `Process 2 graceful shutdown failed: ${JSON.stringify(exit2)}`);
      }
    },
  );

  it(
    "Probe 3: set_host_tools & set_host_uri_schemes Roundtrip + --no-tools vs --tools matrix",
    { timeout: 120_000 },
    async () => {
      const workDir = await makeTempDir("p3-work");
      const sessionDir = await makeTempDir("p3-sess");

      const hostToolSentinel = "HOST_TOOL_SENTINEL_991";
      const hostUriSentinel = "HOST_URI_SENTINEL_882";

      // Part A: --tools read,glob,grep (NO bash) + essential host tool + tailagent:// read-only URI
      const { client } = await OmpRpcClient.spawn({
        ...baseIsolationOptions(workDir, sessionDir),
        tools: ["read", "glob", "grep"],
        model: NEON_SELECTOR,
        thinking: "low",
      });

      const observedToolCalls = [];
      const observedUriRequests = [];

      try {
        await client.negotiateProtocol(2);

        const toolReg = await client.setHostTools([
          {
            name: "ta_probe_echo",
            label: "TailAgent Probe Echo",
            description:
              "Echoes a probe token from the TailAgent host and returns a host verification sentinel.",
            loadMode: "essential",
            parameters: {
              type: "object",
              properties: {
                token: { type: "string", description: "Probe token to echo" },
              },
              required: ["token"],
              additionalProperties: false,
            },
          },
        ]);
        assert.deepEqual(toolReg.toolNames, ["ta_probe_echo"]);

        const uriReg = await client.setHostUriSchemes([
          {
            scheme: "tailagent",
            description: "Read-only TailAgent /proc and archive virtual files",
            writable: false,
            immutable: false,
          },
        ]);
        assert.deepEqual(uriReg.schemes, ["tailagent"]);

        const stateBefore = await client.getState();
        const dumpToolNames = (stateBefore.dumpTools ?? []).map((t) => t.name);
        assert.ok(
          dumpToolNames.includes("ta_probe_echo"),
          `Expected ta_probe_echo in dumpTools, got: ${JSON.stringify(dumpToolNames)}`,
        );
        assert.ok(
          dumpToolNames.includes("read"),
          `Expected read in dumpTools, got: ${JSON.stringify(dumpToolNames)}`,
        );

        client.onHostToolCall("ta_probe_echo", (frame) => {
          observedToolCalls.push(frame);
          client.sendHostToolResult(
            frame.id,
            JSON.stringify({
              echoed: frame.arguments?.token ?? null,
              sentinel: hostToolSentinel,
            }),
          );
        });

        client.onHostUriRequest((frame) => {
          observedUriRequests.push(frame);
          if (frame.operation === "read" && frame.url === "tailagent://proc/probe-check") {
            client.sendHostUriResult(frame.id, {
              content: JSON.stringify({
                status: "healthy",
                sentinel: hostUriSentinel,
              }),
              contentType: "application/json",
            });
          } else {
            client.sendHostUriResult(frame.id, {
              isError: true,
              error: `Unexpected URI request: ${frame.operation} ${frame.url}`,
            });
          }
        });

        const turn = await client.promptAndWait(
          [
            'Perform these two tool calls right now:',
            '1. Call the tool `ta_probe_echo` with `{"token": "PING_42"}`.',
            '2. Call the `read` tool on path `tailagent://proc/probe-check`.',
            'After both complete, reply with both sentinel values returned by the host.',
          ].join("\n"),
          { timeoutMs: 90_000 },
        );

        assert.equal(turn.promptResult?.status, "completed");
        assert.ok(observedToolCalls.length >= 1, "Expected at least one host_tool_call frame");
        assert.equal(observedToolCalls[0].toolName, "ta_probe_echo");
        assert.equal(observedToolCalls[0].arguments?.token, "PING_42");

        assert.ok(observedUriRequests.length >= 1, "Expected at least one host_uri_request frame");
        assert.equal(observedUriRequests[0].operation, "read");
        assert.equal(observedUriRequests[0].url, "tailagent://proc/probe-check");

        assert.match(turn.assistantText ?? "", new RegExp(hostToolSentinel));
        assert.match(turn.assistantText ?? "", new RegExp(hostUriSentinel));

        // Part B: Empirically check --no-tools + set_host_tools (essential vs discoverable)
        const noToolsSessionDir = await makeTempDir("p3-notools-sess");
        const { client: cNoTools } = await OmpRpcClient.spawn({
          ...baseIsolationOptions(workDir, noToolsSessionDir),
          noTools: true,
          model: NEON_SELECTOR,
          thinking: "low",
        });

        let noToolsSummary;
        try {
          await cNoTools.negotiateProtocol(2);
          const regNoTools = await cNoTools.setHostTools([
            {
              name: "ta_probe_essential",
              label: "Essential Host Tool",
              description: "Essential host tool under --no-tools",
              loadMode: "essential",
              parameters: {
                type: "object",
                properties: { ping: { type: "string" } },
                required: ["ping"],
                additionalProperties: false,
              },
            },
            {
              name: "ta_probe_discoverable",
              label: "Discoverable Host Tool",
              description: "Discoverable host tool under --no-tools",
              loadMode: "discoverable",
              parameters: {
                type: "object",
                properties: { ping: { type: "string" } },
                required: ["ping"],
                additionalProperties: false,
              },
            },
          ]);

          const noToolsState = await cNoTools.getState();
          const noToolsDumpNames = (noToolsState.dumpTools ?? []).map((t) => t.name);

          let noToolsHostCallReceived = false;
          cNoTools.onHostToolCall("ta_probe_essential", (frame) => {
            noToolsHostCallReceived = true;
            cNoTools.sendHostToolResult(frame.id, "NO_TOOLS_ESSENTIAL_OK");
          });

          const noToolsTurn = await cNoTools.promptAndWait(
            'If you have the tool `ta_probe_essential`, call it with `{"ping":"hi"}` and return its exact output. Otherwise reply `NO_TOOL_VISIBLE`.',
            { timeoutMs: 60_000 },
          );

          noToolsSummary = {
            registeredToolNames: regNoTools.toolNames,
            dumpToolsUnderNoTools: noToolsDumpNames,
            hostCallReceivedUnderNoTools: noToolsHostCallReceived,
            assistantText: (noToolsTurn.assistantText ?? "").trim(),
          };
        } finally {
          const exitNT = await cNoTools.close();
          assert.equal(exitNT.code, 0);
        }

        console.log(
          "[PROBE3_METRICS]",
          JSON.stringify({
            dumpToolNamesWithReadGlobGrep: dumpToolNames,
            hostToolCallFrame: observedToolCalls[0],
            hostUriRequestFrame: observedUriRequests[0],
            assistantText: (turn.assistantText ?? "").trim(),
            noToolsMatrix: noToolsSummary,
          }),
        );
      } finally {
        const exit = await client.close();
        assert.equal(exit.code, 0);
      }
    },
  );

  it(
    "Probe 4: extension_ui_request Approval (deny then allow) + /btw isolation + steer/follow_up framing",
    { timeout: 150_000 },
    async () => {
      const workDir = await makeTempDir("p4-work");
      const sessNoUi = await makeTempDir("p4-sess-noui");
      const sessUi = await makeTempDir("p4-sess-ui");

      // Part A1: Verify --mode rpc-ui --no-ui behavior with --approval-mode always-ask
      const { client: cNoUi } = await OmpRpcClient.spawn({
        ...baseIsolationOptions(workDir, sessNoUi),
        tools: ["bash"],
        approvalMode: "always-ask",
        model: NEON_SELECTOR,
        thinking: "low",
      });

      let noUiApprovalRequests = [];
      let noUiToolEnd;
      try {
        await cNoUi.negotiateProtocol(2);
        cNoUi.onExtensionUiRequest((frame) => {
          noUiApprovalRequests.push(frame);
        });
        const tNoUi = await cNoUi.promptAndWait(
          'Run `echo tailagent_noui_check` with the bash tool and report the exact result or error.',
          { timeoutMs: 60_000 },
        );
        noUiToolEnd = tNoUi.events.find((e) => e.type === "tool_execution_end") ?? null;
      } finally {
        const exitNoUi = await cNoUi.close();
        assert.equal(exitNoUi.code, 0);
      }

      // Part A2: --mode rpc-ui (WITHOUT --no-ui!) + --approval-mode always-ask + bash
      const { client } = await OmpRpcClient.spawn({
        cwd: workDir,
        sessionDir: sessUi,
        mode: "rpc-ui",
        noUi: false,
        noExtensions: true,
        noSkills: true,
        noRules: true,
        noContextFiles: true,
        onlyMcp: "",
        tools: ["bash"],
        approvalMode: "always-ask",
        model: NEON_SELECTOR,
        thinking: "low",
      });

      const approvalFrames = [];
      let approvalDecisionMode = "deny";

      try {
        await client.negotiateProtocol(2);

        client.onExtensionUiRequest((frame) => {
          approvalFrames.push(frame);
          if (frame.method === "select" && frame.approval === true) {
            const opts = Array.isArray(frame.options) ? frame.options : [];
            if (approvalDecisionMode === "deny") {
              const denyOpt = opts.find((o) => /deny|reject|cancel|no/i.test(o));
              if (denyOpt) {
                client.sendExtensionUiResponse({ id: frame.id, value: denyOpt });
              } else {
                client.sendExtensionUiResponse({ id: frame.id, cancelled: true });
              }
            } else {
              const allowOpt = opts.find((o) => /allow|approve|once|yes/i.test(o)) ?? opts[0];
              client.sendExtensionUiResponse({ id: frame.id, value: allowOpt });
            }
          } else if (frame.method === "confirm") {
            client.sendExtensionUiResponse({
              id: frame.id,
              confirmed: approvalDecisionMode === "allow",
            });
          }
        });

        // Step 1: Deny once
        approvalDecisionMode = "deny";
        const denyTurn = await client.promptAndWait(
          'Run `echo tailagent_probe_ok` using the bash tool. Do not retry if denied; just report whether it was denied.',
          { timeoutMs: 60_000 },
        );
        assert.equal(denyTurn.promptResult?.status, "completed");
        assert.ok(approvalFrames.length >= 1, "Expected extension_ui_request approval frame on deny turn");
        const firstApproval = approvalFrames[0];
        assert.equal(firstApproval.type, "extension_ui_request");
        assert.equal(firstApproval.method, "select");
        assert.equal(firstApproval.approval, true);

        const denyToolEnd = denyTurn.events.find(
          (e) => e.type === "tool_execution_end" && e.toolName === "bash",
        );
        assert.ok(denyToolEnd, "Expected bash tool_execution_end on deny turn");
        assert.equal(denyToolEnd.isError, true, "Denied bash tool call should end with isError=true");

        // Step 2: Allow once
        const countBeforeAllow = approvalFrames.length;
        approvalDecisionMode = "allow";
        const allowTurn = await client.promptAndWait(
          'Now run `echo tailagent_probe_ok` using the bash tool and reply with the exact stdout.',
          { timeoutMs: 60_000 },
        );
        assert.equal(allowTurn.promptResult?.status, "completed");
        assert.ok(
          approvalFrames.length > countBeforeAllow,
          "Expected a new extension_ui_request approval frame on allow turn",
        );
        const allowToolEnd = allowTurn.events.find(
          (e) => e.type === "tool_execution_end" && e.toolName === "bash",
        );
        assert.ok(allowToolEnd, "Expected bash tool_execution_end on allow turn");
        assert.equal(allowToolEnd.isError, false, "Allowed bash tool call should succeed");
        assert.match(allowTurn.assistantText ?? "", /tailagent_probe_ok/);

        // Part B: /btw side question must answer without appending to main session history
        const stateBeforeBtw = await client.getState();
        const pageBeforeBtw = await client.getMessagesPage(undefined, 100);
        const sessionFile = stateBeforeBtw.sessionFile;
        assert.ok(typeof sessionFile === "string" && existsSync(sessionFile));
        const jsonlEntriesBefore = (await readFile(sessionFile, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));

        const btwResult = await client.btwAndWait(
          "What exact string did the allowed bash command just print? Answer in 5 words or fewer.",
          { inject: false, timeoutMs: 60_000 },
        );
        assert.equal(btwResult.finalRecord.status, "complete");
        assert.match(btwResult.finalRecord.answer, /tailagent_probe_ok/);

        const pageAfterBtw = await client.getMessagesPage(undefined, 100);
        const jsonlEntriesAfter = (await readFile(sessionFile, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const addedJsonlEntries = jsonlEntriesAfter.slice(jsonlEntriesBefore.length);
        const addedMessageEntries = addedJsonlEntries.filter((e) => e.type === "message");

        assert.equal(
          pageAfterBtw.totalMessages,
          pageBeforeBtw.totalMessages,
          "btw must NOT append to main session messages (get_messages_page)",
        );
        assert.equal(
          addedMessageEntries.length,
          0,
          `btw must NOT append message entries to main session JSONL, got: ${JSON.stringify(addedMessageEntries)}`,
        );

        // Part C: steer & follow_up framing + queue_update observation
        const queueFrames = [];
        const unsubQueue = client.onFrame((f) => {
          if (f.type === "queue_update") queueFrames.push(f);
        });

        const steerRes = await client.steer("Acknowledge steer with STEER_ACK_OK");
        assert.equal(steerRes.type, "response");
        assert.equal(steerRes.command, "steer");
        assert.equal(steerRes.success, true);

        const followUpRes = await client.followUp("Acknowledge follow_up with FOLLOWUP_ACK_OK");
        assert.equal(followUpRes.type, "response");
        assert.equal(followUpRes.command, "follow_up");
        assert.equal(followUpRes.success, true);

        // Trigger a prompt or wait briefly to drain queued messages cleanly
        const drainTurn = await client.promptAndWait(
          "Reply with DONE_DRAIN and acknowledge any queued directives.",
          { timeoutMs: 60_000 },
        );
        unsubQueue();
        assert.equal(drainTurn.promptResult?.status, "completed");

        console.log(
          "[PROBE4_METRICS]",
          JSON.stringify({
            noUiApprovalBehavior: {
              emittedUiRequests: noUiApprovalRequests.length,
              toolEnd: noUiToolEnd,
            },
            approvalFrameSample: firstApproval,
            denyToolEnd,
            allowToolEnd,
            btw: {
              deltaCount: btwResult.deltas.length,
              recordStatus: btwResult.finalRecord.status,
              answer: btwResult.finalRecord.answer,
              totalMessagesBefore: pageBeforeBtw.totalMessages,
              totalMessagesAfter: pageAfterBtw.totalMessages,
              jsonlLinesBefore: jsonlEntriesBefore.length,
              jsonlLinesAfter: jsonlEntriesAfter.length,
              addedJsonlEntryTypes: addedJsonlEntries.map((e) => ({
                type: e.type,
                purpose: e.purpose ?? null,
              })),
            },
            steerResponse: steerRes,
            followUpResponse: followUpRes,
            queueUpdateSample: queueFrames.slice(0, 4),
          }),
        );
      } finally {
        const exit = await client.close();
        assert.equal(exit.code, 0);
      }
    },
  );

  it(
    "Probe 5: Security (worktree.clone: false via --config overlay) & Resource Footprint (latency + RSS)",
    { timeout: 120_000 },
    async () => {
      const workDir = await makeTempDir("p5-repo");
      const cfgDir = await makeTempDir("p5-cfg");
      const overlayPath = path.join(cfgDir, "tailagent-security.yml");
      await writeFile(overlayPath, "worktree:\n  clone: false\n", "utf8");

      // 1. Verify default vs overlay via `omp config get worktree.clone --json`
      const { stdout: defaultCfgOut } = await execFileAsync("omp", [
        "config",
        "get",
        "worktree.clone",
        "--json",
      ]);
      const defaultCfg = JSON.parse(defaultCfgOut);

      const { stdout: overlayCfgOut } = await execFileAsync("omp", [
        "config",
        "get",
        "worktree.clone",
        "--json",
        "--config",
        overlayPath,
      ]);
      const overlayCfg = JSON.parse(overlayCfgOut);
      assert.equal(overlayCfg.key, "worktree.clone");
      assert.equal(overlayCfg.value, false, "Expected --config overlay to set worktree.clone=false");

      // 2. Empirically test `git worktree add` inside omp bash with overlay vs untracked .env.probe
      await execFileAsync("git", ["init", "-b", "main"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.email", "probe@tailagent.local"], { cwd: workDir });
      await execFileAsync("git", ["config", "user.name", "TailAgent Probe"], { cwd: workDir });
      await writeFile(path.join(workDir, ".gitignore"), ".env.probe\n", "utf8");
      await writeFile(path.join(workDir, "README.txt"), "probe repo\n", "utf8");
      await writeFile(path.join(workDir, ".env.probe"), "DUMMY_NON_SECRET_MARKER=1\n", "utf8");
      await execFileAsync("git", ["add", ".gitignore", "README.txt"], { cwd: workDir });
      await execFileAsync("git", ["commit", "-m", "init"], { cwd: workDir });

      const wtPath = path.join(cfgDir, "wt-clone-check");

      // 3. Measure 3 cold spawn-to-ready latencies, RSS (MB), and open_session warm-resume latency
      const coldSpawnMs = [];
      const rssIdleMb = [];
      let rssAfterPromptMb = null;
      let warmResumeMs = null;
      let envCopiedIntoWorktree = null;

      const sessionDir = await makeTempDir("p5-sess");

      for (let i = 0; i < 3; i++) {
        const { client, readyLatencyMs } = await OmpRpcClient.spawn({
          ...baseIsolationOptions(workDir, sessionDir),
          tools: ["read", "bash"],
          autoApprove: true,
          configPaths: [overlayPath],
          model: NEON_SELECTOR,
          thinking: "low",
        });

        try {
          coldSpawnMs.push(readyLatencyMs);
          await client.negotiateProtocol(2);
          rssIdleMb.push(await client.getProcessRssMb());

          if (i === 0) {
            // Execute git worktree add via RPC bash command under worktree.clone: false
            const bashRes = await client.sendCommandOrThrow("bash", {
              command: `git worktree add -b probe-wt "${wtPath}" HEAD`,
              excludeFromContext: true,
            });
            assert.ok(bashRes, "Expected bash command result");
            envCopiedIntoWorktree = existsSync(path.join(wtPath, ".env.probe"));
            assert.equal(
              envCopiedIntoWorktree,
              false,
              "With worktree.clone: false, ignored .env.probe must NOT be cloned into new worktree",
            );

            // Run one minimal prompt to seed session + measure post-prompt RSS
            const p = await client.promptAndWait("Reply with: FOOTPRINT_OK", { timeoutMs: 60_000 });
            assert.equal(p.promptResult?.status, "completed");
            rssAfterPromptMb = await client.getProcessRssMb();
          } else if (i === 1) {
            const t0 = performance.now();
            const opened = await client.openSession({
              sessionDir,
              provider: NEON_PROVIDER,
              modelId: NEON_MODEL_ID,
            });
            warmResumeMs = Math.round((performance.now() - t0) * 100) / 100;
            assert.equal(opened.resumed, true);
          }
        } finally {
          const exit = await client.close();
          assert.equal(exit.code, 0);
        }
      }

      console.log(
        "[PROBE5_METRICS]",
        JSON.stringify({
          worktreeCloneDefault: defaultCfg.value,
          worktreeCloneWithOverlay: overlayCfg.value,
          envCopiedIntoWorktree,
          coldSpawnMs,
          warmResumeMs,
          rssIdleMb,
          rssAfterPromptMb,
        }),
      );
    },
  );
});
