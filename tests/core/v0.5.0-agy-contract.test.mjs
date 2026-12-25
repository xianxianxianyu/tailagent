import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  AgyDirectoryRunner,
  buildAgyPrintArgs,
  isPermissionDeniedError,
  parseAgyWireLine,
  resolveAgyCandidateBins,
} from '../../packages/core/lib/index.js';

const fixturePath = resolve(process.cwd(), 'tests/fixtures/agy-stream-json.ndjson');

test('v0.5.0 Gate 0 fixture: parseAgyWireLine parses every real agy 1.6.4 NDJSON event accurately', () => {
  const lines = readFileSync(fixturePath, 'utf8').split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 10, `Expected >=10 fixture lines, got ${lines.length}`);

  const events = lines.map((line) => parseAgyWireLine(line)).filter(Boolean);
  assert.equal(events.length, lines.length);

  // init
  const initEv = events.find((e) => e.kind === 'init');
  assert.ok(initEv);
  assert.equal(initEv.conversationId, '73c316d6-a8ca-4a45-af08-35a8200cdc3d');
  assert.equal(initEv.model, 'gemini-4-neon-high');
  assert.equal(initEv.cwd, '/workspace/demo');
  assert.deepEqual(initEv.expandedCommands, [{ name: 'plan', type: 'system' }]);

  // tool_call ACTIVE & DONE
  const readActive = events.find(
    (e) => e.kind === 'step_update' && e.stepType === 'tool' && e.toolName === 'read_file' && e.state === 'ACTIVE',
  );
  assert.ok(readActive);
  assert.equal(readActive.toolInfo?.parameters?.Path, '/workspace/demo/readme.txt');

  const readDone = events.find(
    (e) => e.kind === 'step_update' && e.stepType === 'tool' && e.toolName === 'read_file' && e.state === 'DONE',
  );
  assert.ok(readDone);
  assert.equal(readDone.toolInfo?.output, '1 lines, 6 bytes');

  // permission denied tool ERROR
  const writeErr = events.find(
    (e) => e.kind === 'step_update' && e.stepType === 'tool' && e.toolName === 'write_file' && e.state === 'ERROR',
  );
  assert.ok(writeErr);
  assert.equal(writeErr.toolInfo?.error?.type, 'TOOL_ERROR');
  assert.equal(isPermissionDeniedError(writeErr.toolInfo?.error?.message), true);

  // text delta & cache_read_tokens
  const textDelta = events.find(
    (e) => e.kind === 'step_update' && e.stepType === 'agent_response' && e.textDelta === 'hello OK',
  );
  assert.ok(textDelta);
  const textDone = events.find(
    (e) => e.kind === 'step_update' && e.stepType === 'agent_response' && e.state === 'DONE' && e.usage?.cacheReadTokens === 18383,
  );
  assert.ok(textDone);

  // finish step
  const finishStep = events.find((e) => e.kind === 'step_update' && e.stepType === 'finish');
  assert.ok(finishStep);

  // SUCCESS result with structured_output and denied_actions
  const okRes = events.find((e) => e.kind === 'result' && e.status === 'SUCCESS');
  assert.ok(okRes);
  assert.deepEqual(okRes.structuredOutput, { decision: 'reuse-main', reason: 'test' });
  assert.deepEqual(okRes.deniedActions, [{ action: 'write_file', displayName: 'Edit' }]);
  assert.equal(okRes.usage?.cacheReadTokens, 18383);

  // ERROR result
  const errRes = events.find((e) => e.kind === 'result' && e.status === 'ERROR');
  assert.ok(errRes);
  assert.equal(errRes.finishedReason, 'error');
  assert.match(errRes.error ?? '', /missing the "event" field/);

  // blank / noise / unknown lines
  assert.equal(parseAgyWireLine(''), null);
  assert.equal(parseAgyWireLine('Spinner noise...'), null);
  assert.equal(parseAgyWireLine('{bad json'), null);
  const unknownEv = parseAgyWireLine('{"event":"future_ping","conversation_id":"abc"}');
  assert.deepEqual(unknownEv?.kind, 'unknown');
});

test('v0.5.0 buildAgyPrintArgs enforces Gate 0 verified CLI invariants', () => {
  const planArgs = buildAgyPrintArgs({
    model: 'gemini-4-neon-high',
    mode: 'plan',
    sandbox: true,
    dangerouslySkipPermissions: true, // MUST be stripped in plan mode
    externalConvId: 'conv-123',
    jsonSchema: '{"type":"object"}',
    timeoutSeconds: 90,
    prompt: '-leading-dash prompt',
  });
  assert.equal(planArgs.includes('--server'), false);
  assert.equal(planArgs.includes('--no-server'), false);
  assert.equal(planArgs.includes('--disable-slash-commands'), false);
  assert.equal(planArgs.includes('--dangerously-skip-permissions'), false);
  assert.ok(planArgs.includes('--sandbox'));
  assert.ok(planArgs.includes('--resume'));
  assert.ok(planArgs.includes('conv-123'));
  assert.ok(planArgs.includes('--json-schema'));
  assert.equal(planArgs.at(-1), '--print=-leading-dash prompt');

  const writeArgs = buildAgyPrintArgs({
    model: 'gemini-4-neon-high',
    mode: 'auto',
    sandbox: true,
    dangerouslySkipPermissions: false,
    prompt: 'Fix bug',
  });
  assert.equal(writeArgs.includes('--mode'), true);
  assert.equal(writeArgs[writeArgs.indexOf('--mode') + 1], 'auto');
  assert.equal(writeArgs.includes('--print-timeout'), true);
  assert.equal(writeArgs[writeArgs.indexOf('--print-timeout') + 1], '0s');
  assert.equal(writeArgs.at(-1), '--print=Fix bug');

  const candidates = resolveAgyCandidateBins({ explicitBin: '/custom/agy' });
  assert.deepEqual(candidates, ['/custom/agy']);
});

test('v0.5.0 AgyDirectoryRunner spawns in realpath cwd, emits init convId immediately, and stops cleanly with zero orphan PIDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ta-agy-runner-'));
  const fakeScript = join(dir, 'fake-agy.mjs');
  try {
    writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const printArg = args.find((a) => a.startsWith('--print=')) || '';
const prompt = printArg.slice('--print='.length);
const convId = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'conv-fake-001';
console.log(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-4-neon-high', cwd: process.cwd() } }));
if (prompt.includes('SLEEP_LONG')) {
  process.on('SIGTERM', () => {
    setTimeout(() => process.exit(143), 20);
  });
  setTimeout(() => process.exit(0), 60000);
} else {
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: process.cwd() + '/a.txt' } } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.2, tool_info: { name: 'read_file', output: 'ok' } } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'CWD=' + process.cwd(), duration_seconds: 0.3, num_turns: 1 } }));
}
`,
    );
    chmodSync(fakeScript, 0o755);

    const runner = new AgyDirectoryRunner({ agyBin: fakeScript, killGraceMs: 500 });
    const events = [];
    const res = await runner.runTurn(
      {
        handSessionId: 'hs_testrunner01',
        taskId: 'tsk_testrunner01',
        workspacePath: dir,
        model: 'gemini-4-neon-high',
        mode: 'plan',
        sandbox: true,
        prompt: 'Check cwd',
        signal: new AbortController().signal,
      },
      (ev) => events.push(ev),
    );
    assert.equal(res.status, 'completed');
    assert.equal(res.externalConvId, 'conv-fake-001');
    assert.equal(res.replyText, `CWD=${realpathSync(dir)}`);
    assert.equal(events[0].kind, 'init');
    assert.equal(events[0].externalConvId, 'conv-fake-001');
    assert.ok(events[0].pid > 0);
    assert.ok(events.some((e) => e.kind === 'tool_call' && e.toolName === 'read_file'));
    assert.ok(events.some((e) => e.kind === 'tool_result' && e.ok === true));

    // Stop test: slow turn must terminate immediately on stop().
    const ac = new AbortController();
    let spawnedPid = null;
    const stopPromise = runner.runTurn(
      {
        handSessionId: 'hs_testrunner02',
        taskId: 'tsk_testrunner02',
        workspacePath: dir,
        model: 'gemini-4-neon-high',
        mode: 'plan',
        sandbox: true,
        prompt: 'SLEEP_LONG',
        signal: ac.signal,
      },
      (ev) => {
        if (ev.kind === 'init') {
          spawnedPid = ev.pid;
          void runner.stop('hs_testrunner02');
        }
      },
    );
    const stopRes = await stopPromise;
    assert.equal(stopRes.status, 'stopped');
    assert.ok(spawnedPid > 0);
    assert.throws(() => process.kill(spawnedPid, 0), /ESRCH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
