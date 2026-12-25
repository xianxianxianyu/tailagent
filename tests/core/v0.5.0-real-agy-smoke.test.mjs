import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgyDirectoryRunner, resolveAgyCandidateBins } from '../../packages/core/lib/index.js';

function findRealAgyBin() {
  const candidates = resolveAgyCandidateBins();
  for (const bin of candidates) {
    if (bin.includes('/') && existsSync(bin)) return bin;
    if (!bin.includes('/')) {
      try {
        const out = execFileSync('which', [bin], { encoding: 'utf8' }).trim();
        if (out) return out;
      } catch {
        // continue
      }
    }
  }
  return null;
}

test('v0.5.0 Real agy CLI live smoke: stream-json parse, real externalConvId, and --resume recall', async (t) => {
  const agyBin = findRealAgyBin();
  if (!agyBin) {
    t.skip('agy CLI binary not installed in this environment');
    return;
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ta-real-agy-smoke-')));
  try {
    execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'smoke@example.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Smoke'], { stdio: 'pipe' });
    writeFileSync(join(dir, 'token.txt'), 'TAILAGENT_M2_SMOKE_42\n');
    execFileSync('git', ['-C', dir, 'add', 'token.txt'], { stdio: 'pipe' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'pipe' });

    const runner = new AgyDirectoryRunner({ agyBin });
    const turn1Events = [];
    const turn1 = await runner.runTurn(
      {
        handSessionId: 'hs_realsmoke01',
        taskId: 'tsk_realsmoke01',
        workspacePath: dir,
        model: 'gemini-4-neon-high',
        mode: 'plan',
        sandbox: true,
        timeoutSeconds: 90,
        prompt: 'Read token.txt and reply directly in your final message with only its exact literal contents (do NOT create any implementation_plan.md or ask for confirmation).',
        signal: new AbortController().signal,
      },
      (ev) => turn1Events.push(ev),
    );

    assert.equal(turn1.status, 'completed', `Turn 1 failed: ${turn1.errorMessage ?? ''}`);
    assert.ok(turn1.externalConvId && turn1.externalConvId.length >= 8, 'Expected real conversation_id');
    assert.match(turn1.replyText, /TAILAGENT_M2_SMOKE_42/);
    assert.ok(turn1Events.some((e) => e.kind === 'init'), 'Expected real init event');
    assert.ok(turn1Events.some((e) => e.kind === 'tool_call' && e.toolName === 'read_file'), 'Expected real read_file tool_call');
    assert.ok(turn1Events.some((e) => e.kind === 'tool_result' && e.ok === true), 'Expected real tool_result');

    // Turn 2: --resume real conversation_id and verify Prompt Cache hit + recall!
    const turn2 = await runner.runTurn(
      {
        handSessionId: 'hs_realsmoke01',
        taskId: 'tsk_realsmoke02',
        workspacePath: dir,
        externalConvId: turn1.externalConvId,
        model: 'gemini-4-neon-high',
        mode: 'plan',
        sandbox: true,
        timeoutSeconds: 90,
        prompt: 'What filename did you read in the previous turn? Reply with only the filename.',
        signal: new AbortController().signal,
      },
      () => {},
    );

    assert.equal(turn2.status, 'completed', `Turn 2 failed: ${turn2.errorMessage ?? ''}`);
    assert.equal(turn2.externalConvId, turn1.externalConvId, 'Resume must preserve exact conversation_id');
    assert.match(turn2.replyText, /token\.txt/);
    assert.ok((turn2.usage?.cacheReadTokens ?? 0) > 0, `Expected cacheReadTokens > 0 on resume, got ${String(turn2.usage?.cacheReadTokens)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
