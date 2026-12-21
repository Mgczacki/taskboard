import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastCodexRefusal } from '../server/command-refusal.ts';

test('reads a refused Codex command from its tool result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-codex-refusal-'));
  const path = join(dir, 'rollout.jsonl');
  try {
    const timestamp = new Date().toISOString();
    writeFileSync(path, [
      { timestamp, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: JSON.stringify({ cmd: 'echo test' }) } },
      { timestamp, type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'Command blocked by the sandbox: access denied' } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
    assert.deepEqual(lastCodexRefusal(path, Date.now() - 1000), { id: 'call-1', command: 'echo test', reason: 'Command blocked by the sandbox: access denied' });
    assert.equal(lastCodexRefusal(path, Date.now() + 1000), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reads a command inside a Codex functions.exec call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-codex-wrapper-'));
  const path = join(dir, 'rollout.jsonl');
  try {
    const timestamp = new Date().toISOString();
    writeFileSync(path, [
      { timestamp, type: 'response_item', payload: { type: 'custom_tool_call', name: 'functions.exec', call_id: 'call-2', input: 'const r=await tools.exec_command({cmd:"echo test",workdir:"/tmp/work"}); text(r);' } },
      { timestamp, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-2', output: 'exec command rejected by auto-review: unsafe' } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n');
    assert.deepEqual(lastCodexRefusal(path, Date.now() - 1000), { id: 'call-2', command: 'echo test', cwd: '/tmp/work', reason: 'rejected by auto-review: unsafe' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Observed 2026-12-14 to 12-21: 128 of about 161 Codex refusal cards came from Taskboard's own guard, 19 from
// "Permission denied" in ordinary output, and others from the agent's words that a tool echoed. None is a refusal
// that needs the user: the task gets the reason in the tool result and corrects the call itself.
test('Taskboard guard denials, shell permission errors and echoed words make no Codex refusal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-codex-no-refusal-'));
  const path = join(dir, 'rollout.jsonl');
  try {
    const timestamp = new Date().toISOString();
    const outputs = ['Command blocked by PreToolUse hook: Blocked by Taskboard: unknown process effect rule.',
      'ls: /private/var/root: Permission denied',
      `{"output":"${'x'.repeat(500)} the sandbox denied that read. Taskboard blocked it."}`];
    writeFileSync(path, outputs.flatMap((output, i) => [
      { timestamp, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: `c${i}`, arguments: JSON.stringify({ cmd: 'echo test' }) } },
      { timestamp, type: 'response_item', payload: { type: 'function_call_output', call_id: `c${i}`, output } },
    ]).map(x => JSON.stringify(x)).join('\n') + '\n');
    assert.equal(lastCodexRefusal(path, Date.now() - 1000), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
