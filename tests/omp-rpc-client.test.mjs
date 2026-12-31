import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OmpRpcClient } from "../packages/kernel/src/omp-rpc-client.ts";

const uncaughtErrors = [];
const unhandledRejections = [];
let scriptDir;
let scriptCounter = 0;

function onUncaught(err) {
  uncaughtErrors.push(err);
}

function onUnhandled(reason) {
  unhandledRejections.push(reason);
}

function isPidAlive(pid) {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function makeMockOmpBin(bodyJs) {
  const file = path.join(scriptDir, `mock-omp-${++scriptCounter}.cjs`);
  const content = `#!${process.execPath}\n"use strict";\n${bodyJs}\n`;
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
  return file;
}

before(async () => {
  scriptDir = await mkdtemp(path.join(tmpdir(), "tailagent-rpc-unit-"));
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUnhandled);
});

after(async () => {
  process.off("uncaughtException", onUncaught);
  process.off("unhandledRejection", onUnhandled);
  if (scriptDir) {
    await rm(scriptDir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  uncaughtErrors.length = 0;
  unhandledRejections.length = 0;
});

async function assertNoProcessLevelErrors() {
  await delay(40);
  assert.equal(uncaughtErrors.length, 0, `Unexpected uncaughtException: ${uncaughtErrors.join("; ")}`);
  assert.equal(
    unhandledRejections.length,
    0,
    `Unexpected unhandledRejection: ${unhandledRejections.join("; ")}`,
  );
}

import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

async function makeMockShBin(bodySh) {
  const file = path.join(scriptDir, `mock-omp-${++scriptCounter}.sh`);
  const content = `#!/bin/sh\n[ "$1" = "--warmup" ] && exit 0\n${bodySh}\n`;
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
  // Warm up macOS first-exec trust scan before starting tight startupTimeoutMs timers.
  await execFileAsync(file, ["--warmup"]);
  return file;
}

describe("OmpRpcClient — Regression & Hardening Unit Tests", () => {
  it("Defect 1: startup timeout terminates and reaps child process (no zombie PID)", async () => {
    const stubbornBin = await makeMockShBin(`trap '' TERM\necho ARMED >&2\nexec sleep 30`);

    const client = new OmpRpcClient({
      ompBin: stubbornBin,
      cwd: scriptDir,
      startupTimeoutMs: 600,
    });
    const capturedPid = client.pid;
    assert.equal(typeof capturedPid, "number");
    assert.equal(isPidAlive(capturedPid), true);

    await assert.rejects(client.waitReady(), /Timed out waiting for omp ready frame/);
    assert.ok(client.getStderr().includes("ARMED"), "stubborn child should have armed SIGTERM trap");

    // SIGKILL fallback inside terminateChild must kill even SIGTERM-ignoring child
    const deadline = Date.now() + 2_500;
    while (isPidAlive(capturedPid) && Date.now() < deadline) {
      await delay(50);
    }
    assert.equal(isPidAlive(capturedPid), false, `Child PID ${capturedPid} leaked after startup timeout`);

    // Also verify OmpRpcClient.spawn() reaps a SIGTERM-ignoring child before rejecting
    const pidFile = path.join(scriptDir, "spawn-timeout.pid");
    const spawnHangBin = await makeMockShBin(
      `trap '' TERM\nprintf '%s' "$$" > ${JSON.stringify(pidFile)}\nexec sleep 30`,
    );
    await assert.rejects(
      OmpRpcClient.spawn({ ompBin: spawnHangBin, cwd: scriptDir, startupTimeoutMs: 600 }),
      /Timed out waiting for omp ready frame/,
    );
    const leakedPid = Number.parseInt(
      await (await import("node:fs/promises")).readFile(pidFile, "utf8"),
      10,
    );
    assert.equal(isPidAlive(leakedPid), false, `OmpRpcClient.spawn leaked PID ${leakedPid}`);

    await assertNoProcessLevelErrors();
  });

  it("Defect 2: spawn ENOENT rejects cleanly without uncaughtException, and stdin error is handled", async () => {
    await assert.rejects(
      OmpRpcClient.spawn({
        ompBin: "/nonexistent/tailagent-missing-omp-binary-xyz",
        cwd: scriptDir,
        startupTimeoutMs: 2_000,
      }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.equal(err.code, "ENOENT");
        return true;
      },
    );

    const fastExitBin = await makeMockOmpBin(`
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      process.stdin.resume();
    `);
    const { client } = await OmpRpcClient.spawn({ ompBin: fastExitBin, cwd: scriptDir });
    client.proc.kill("SIGKILL");
    await delay(100);
    assert.throws(() => client.sendRaw({ type: "get_state" }), /Cannot write to closed/);
    await assertNoProcessLevelErrors();
  });

  it("Defect 3: malformed / out-of-order / oversized rpc_chunk rejects cleanly with 0 uncaughtException (and valid chunking works)", async () => {
    const badChunkBin = await makeMockOmpBin(`
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxReassembledFrameBytes: 1024 }) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "get_state") {
          process.stdout.write(JSON.stringify({ type: "rpc_chunk", chunkId: "c1", index: 1, count: 2, byteLength: 10, data: "e30=" }) + "\\n");
        }
      });
    `);
    const { client: c1 } = await OmpRpcClient.spawn({ ompBin: badChunkBin, cwd: scriptDir });
    const badPid = c1.pid;
    await assert.rejects(c1.getState(), /Invalid rpc_chunk sequence/);

    const deadline = Date.now() + 2_000;
    while (isPidAlive(badPid) && Date.now() < deadline) {
      await delay(30);
    }
    assert.equal(isPidAlive(badPid), false, "Corrupted child should be terminated after rpc_chunk error");

    const goodChunkBin = await makeMockOmpBin(`
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxReassembledFrameBytes: 65536 }) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "get_state") {
          const payload = Buffer.from(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { ok: "chunked_ok" } }), "utf8");
          const mid = Math.floor(payload.length / 2);
          process.stdout.write(JSON.stringify({ type: "rpc_chunk", chunkId: "ok1", index: 0, count: 2, byteLength: payload.length, data: payload.subarray(0, mid).toString("base64") }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "rpc_chunk", chunkId: "ok1", index: 1, count: 2, byteLength: payload.length, data: payload.subarray(mid).toString("base64") }) + "\\n");
        }
      });
    `);
    const { client: c2 } = await OmpRpcClient.spawn({ ompBin: goodChunkBin, cwd: scriptDir });
    try {
      const state = await c2.getState();
      assert.equal(state.ok, "chunked_ok");
    } finally {
      await c2.close();
    }

    await assertNoProcessLevelErrors();
  });

  it("Defect 4: mid-turn crash rejects promptAndWait & btwAndWait promptly with 0 unhandledRejection", async () => {
    const crashPromptBin = await makeMockOmpBin(`
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "prompt") {
          process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
          setTimeout(() => process.exit(42), 30);
        }
      });
    `);
    const { client: cPrompt } = await OmpRpcClient.spawn({ ompBin: crashPromptBin, cwd: scriptDir });
    const t0 = performance.now();
    await assert.rejects(
      cPrompt.promptAndWait("hello", { timeoutMs: 30_000 }),
      /omp exited \(code=42/,
    );
    assert.ok(performance.now() - t0 < 3_000, "promptAndWait must reject promptly on child crash");

    const crashBtwBin = await makeMockOmpBin(`
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "btw") {
          process.stdout.write(JSON.stringify({
            type: "response",
            id: msg.id,
            command: "btw",
            success: true,
            data: { record: { id: "btw_1", question: msg.question, answer: "", status: "running", leafId: null, createdAt: 1, updatedAt: 1 } }
          }) + "\\n");
          setTimeout(() => process.exit(43), 30);
        }
      });
    `);
    const { client: cBtw } = await OmpRpcClient.spawn({ ompBin: crashBtwBin, cwd: scriptDir });
    const t1 = performance.now();
    await assert.rejects(
      cBtw.btwAndWait("quick?", { timeoutMs: 30_000 }),
      /omp exited \(code=43/,
    );
    assert.ok(performance.now() - t1 < 3_000, "btwAndWait must reject promptly on child crash");

    const failPromptAckBin = await makeMockOmpBin(`
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "prompt") {
          process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: false, error: "session_busy" }) + "\\n");
        }
      });
    `);
    const { client: cFailAck } = await OmpRpcClient.spawn({ ompBin: failPromptAckBin, cwd: scriptDir });
    try {
      await assert.rejects(cFailAck.promptAndWait("hi", { timeoutMs: 1_000 }), /session_busy/);
    } finally {
      await cFailAck.close();
    }

    await assertNoProcessLevelErrors();
  });

  it("Defect 5: frames are opt-in/bounded and stderr retention is capped by maxStderrBytes", async () => {
    const spamBin = await makeMockOmpBin(`
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      for (let i = 0; i < 20; i++) {
        process.stdout.write(JSON.stringify({ type: "notice", seq: i }) + "\\n");
      }
      process.stderr.write("中".repeat(4000) + "TAIL_MARKER_END");
      process.stdin.resume();
    `);

    const { client: cDefault } = await OmpRpcClient.spawn({
      ompBin: spamBin,
      cwd: scriptDir,
      maxStderrBytes: 512,
    });
    try {
      await delay(80);
      assert.equal(cDefault.frames.length, 0, "frames must default to opt-in (0 retained)");
      const stderrText = cDefault.getStderr();
      assert.ok(
        Buffer.byteLength(stderrText, "utf8") <= 512,
        `stderr bytes must be <= 512, got ${Buffer.byteLength(stderrText, "utf8")}`,
      );
      assert.ok(stderrText.endsWith("TAIL_MARKER_END"), "bounded stderr should keep latest tail");
    } finally {
      await cDefault.close();
    }

    const { client: cBounded } = await OmpRpcClient.spawn({
      ompBin: spamBin,
      cwd: scriptDir,
      maxRecordedFrames: 5,
    });
    try {
      await delay(80);
      assert.equal(cBounded.frames.length, 5);
      assert.deepEqual(
        cBounded.frames.map((f) => f.seq),
        [15, 16, 17, 18, 19],
      );
    } finally {
      await cBounded.close();
    }

    await assertNoProcessLevelErrors();
  });

  it("Hardening: auto-error replies on unhandled host callbacks, async listener isolation, abort(), and close() SIGKILL reap", async () => {
    const hardeningBin = await makeMockOmpBin(`
      const rl = require("node:readline").createInterface({ input: process.stdin });
      const received = [];
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "abort") {
          process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "abort", success: true }) + "\\n");
        } else if (msg.type === "get_state") {
          process.stdout.write(JSON.stringify({ type: "host_tool_call", id: "ht_1", toolCallId: "tc_1", toolName: "unregistered_tool", arguments: {} }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "host_uri_request", id: "hu_1", operation: "read", url: "tailagent://unhandled" }) + "\\n");
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { received } }) + "\\n");
          }, 50);
        } else if (msg.type === "host_tool_result" || msg.type === "host_uri_result") {
          received.push(msg);
        }
      });
    `);

    const { client } = await OmpRpcClient.spawn({ ompBin: hardeningBin, cwd: scriptDir });
    client.onFrame(async () => {
      throw new Error("async listener boom");
    });

    try {
      await client.abort();
      const state = await client.getState();
      const received = state.received;
      assert.equal(received.length, 2);
      const toolReply = received.find((m) => m.type === "host_tool_result");
      const uriReply = received.find((m) => m.type === "host_uri_result");
      assert.equal(toolReply?.id, "ht_1");
      assert.equal(toolReply?.isError, true);
      assert.equal(uriReply?.id, "hu_1");
      assert.equal(uriReply?.isError, true);
    } finally {
      await client.close();
    }

    const stubbornCloseBin = await makeMockOmpBin(`
      process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
      process.stdin.on("end", () => {});
      setInterval(() => {}, 10_000);
    `);
    const { client: cStubborn } = await OmpRpcClient.spawn({ ompBin: stubbornCloseBin, cwd: scriptDir });
    const stubbornPid = cStubborn.pid;
    await assert.rejects(cStubborn.close(100), /Timed out waiting for omp graceful close/);
    assert.equal(isPidAlive(stubbornPid), false, "Stubborn child must be reaped before close() rejects");

    await assertNoProcessLevelErrors();
  });
});
