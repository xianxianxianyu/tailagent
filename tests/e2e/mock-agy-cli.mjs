#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const printArg = args.find((a) => a.startsWith('--print=')) ?? '';
const prompt = printArg.slice('--print='.length);
const hasJsonSchema = args.includes('--json-schema');
const resumeIdx = args.indexOf('--resume');
const resumedConvId = resumeIdx !== -1 ? args[resumeIdx + 1] : null;
const modeIdx = args.indexOf('--mode');
const mode = modeIdx !== -1 ? args[modeIdx + 1] : 'plan';
const convId = resumedConvId || `conv-e2e-${Date.now()}-${Math.floor(Math.random() * 10000)}`;

const logPath = process.env.TAILAGENT_MOCK_AGY_LOG;
if (logPath) {
  appendFileSync(
    logPath,
    JSON.stringify({
      ts: Date.now(),
      cwd: process.cwd(),
      hasJsonSchema,
      resumedConvId,
      mode,
      convId,
      promptSnippet: prompt.slice(0, 140),
    }) + '\n',
  );
}

process.stdout.write(
  JSON.stringify({
    event: 'init',
    conversation_id: convId,
    init: {
      model: 'gemini-4-neon-high',
      cwd: process.cwd(),
      permission_mode: 'request-review',
    },
  }) + '\n',
);

if (hasJsonSchema) {
  const isWorktree = process.cwd().includes('.worktrees');
  const isReadOnly = prompt.includes('mode: read_only');
  const hasWarmReader = /- (hs_[A-Za-z0-9_-]+) \| .*role=reader \| status=idle \| turns=[1-9]\d* \| hasConv=true/.exec(prompt);
  const plan = {
    workspaceDecision: isReadOnly ? 'reuse-main' : (isWorktree ? 'reuse-worktree' : 'create-worktree'),
    sessionDecision: (isWorktree || (isReadOnly && hasWarmReader)) ? 'reuse-session' : 'new-session',
    targetHandSessionId: isReadOnly && hasWarmReader ? hasWarmReader[1] : null,
    branchSlug: 'e2e-m2-task',
    executionBrief: prompt.includes('SLEEP_FOR_STOP')
      ? 'SLEEP_FOR_STOP — run until user clicks Stop'
      : `Grounded brief from cwd=${process.cwd()}\n${prompt.slice(0, 300)}`,
    reasoning: 'Mock Brain preflight decision',
  };
  process.stdout.write(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'SUCCESS',
        response: JSON.stringify(plan),
        structured_output: plan,
        duration_seconds: 0.05,
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 40, thinking_tokens: 10, cache_read_tokens: 0, total_tokens: 140 },
      },
    }) + '\n',
  );
  process.exit(0);
}

if (prompt.includes('SLEEP_FOR_STOP')) {
  process.stdout.write(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 60' } },
      },
    }) + '\n',
  );
  const stop = () => {
    setTimeout(() => process.exit(143), 20);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  setTimeout(() => process.exit(0), 60_000);
} else {
  process.stdout.write(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { Path: join(process.cwd(), 'README.md') } },
      },
    }) + '\n',
  );
  setTimeout(() => {
    if (mode === 'auto' && process.cwd().includes('.worktrees')) {
      writeFileSync(join(process.cwd(), 'm2-hand-marker.txt'), `conv=${convId}\n`);
    }
    process.stdout.write(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'read_file',
          duration_seconds: 0.08,
          tool_info: { name: 'read_file', output: '1 lines' },
        },
      }) + '\n',
    );
    const isBlindReview = prompt.includes('Blind Review') || prompt.includes('verdict: approved');
    const reply = isBlindReview
      ? `Independent blind review OK (conv=${convId}, fresh=${!resumedConvId}).\nverdict: approved`
      : `Mock Hand OK (conv=${convId}, resumed=${Boolean(resumedConvId)}, mode=${mode})`;
    process.stdout.write(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 2,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: reply,
          duration_seconds: 0.1,
          usage: { input_tokens: 120, output_tokens: 30, thinking_tokens: 5, cache_read_tokens: resumedConvId ? 90 : 0, total_tokens: 150 },
        },
      }) + '\n',
    );
    process.stdout.write(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: convId,
          status: 'SUCCESS',
          response: reply,
          duration_seconds: 0.2,
          num_turns: resumedConvId ? 2 : 1,
          usage: { input_tokens: 120, output_tokens: 30, thinking_tokens: 5, cache_read_tokens: resumedConvId ? 90 : 0, total_tokens: 150 },
        },
      }) + '\n',
    );
  }, 120);
}
