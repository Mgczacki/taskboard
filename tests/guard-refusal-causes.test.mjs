// Task 537: the guard refused about 300 Claude calls and 260 Codex calls from 2026-12-14 to 12-21. Most were commands
// that do no protected operation. Covers the causes that the guard now handles, and the protected forms that it still
// refuses:
//   - a command name in a variable that the line sets to literal text ($PY -m pytest): 80 of 151 Claude refusals
//   - $(( )) arithmetic, which the parser read as a command named $(): 22 of 151
//   - tb git push-request / push-result in a line with other commands (| tail, 2>&1, cd): about 100 Claude and 90 Codex
//   - read-only Git calls with an output redirect (git branch -a --contains X 2>/dev/null)
//   - git checkout -- <paths>, which changes no ref
//   - the refusal log line that each denial appends to refusals.jsonl
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { commandCalls, gitReadOnly } from '../server/hooks/script-command.mjs';

const guard = fileURLToPath(new URL('../server/hooks/guard.mjs', import.meta.url));

test('the parser resolves literal command variables and reads $(( )) as arithmetic', () => {
  const unknown = c => commandCalls(c).some(w => w[0] === 'unclassified-code');
  assert.deepEqual(commandCalls('PY=/usr/bin/python3; $PY -m pytest'), [['python3', '-m', 'pytest']]);
  assert.deepEqual(commandCalls('G="env -u GH_TOKEN gh"; $G pr view 3'), [['gh', 'pr', 'view', '3']]);
  assert.deepEqual(commandCalls('echo $(( (3 + 4) * 2 ))'), [['echo', '0']]);
  assert.equal(unknown('T=$(( $(date +%s) - 86400 )); echo $T'), false);
  // each literal value counts, also one set later or in a branch
  assert.deepEqual(commandCalls('X=git; false && X=ls; $X push').filter(w => w[1] === 'push'), [['git', 'push'], ['ls', 'push']]);
  assert.deepEqual(commandCalls('while true; do $X status; X=git; done').filter(w => w[1] === 'status'), [['git', 'status']]);
  // a value that the shell computes stays unknown
  for (const c of ['X=$(which git); $X push', 'for X in ls git; do $X push; done', 'read X; $X', 'X=a; X+=b; $X', '$UNSET -x', '`printf ls`'])
    assert.equal(unknown(c), true, c);
  // a command inside the arithmetic is still found
  assert.ok(commandCalls('echo $(( 1 + $(pnpm release) ))').some(w => w[0] === 'pnpm' && w[1] === 'release'));
  // a heredoc fed to a variable interpreter is inspected
  assert.ok(commandCalls("PY=/usr/bin/python3; $PY - <<'EOF'\nimport subprocess\nsubprocess.run(['pnpm', 'release'])\nEOF").some(w => w[0] === 'pnpm'));
});

test('read-only Git calls stay read-only with an output redirect', () => {
  for (const c of ['git branch -a --contains abc 2>/dev/null', 'git branch --show-current 2>&1', 'git tag --contains abc > /tmp/tags'])
    assert.equal(gitReadOnly(commandCalls(c).find(w => w[0] === 'git')), true, c);
  assert.equal(gitReadOnly(commandCalls('git branch -D x 2>/dev/null').find(w => w[0] === 'git')), false);
});

test('the guard lets ordinary local work run and still refuses protected operations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-guard-causes-'));
  const run = (command, env = {}) => {
    const result = spawnSync(process.execPath, [guard], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8',
      env: { ...process.env, TASKBOARD_DIR: dir, TASK_ID: 'task-537', TASK_AGENT: 'claude', ...env } });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  const installed = join(dir, 'bin', 'tb');
  try {
    for (const command of [
      'PY=/Users/me/repo/.venv/bin/python; $PY -m pytest -q tests/test_a.py 2>&1 | tail -3',
      'V=/Users/me/.venv/bin/python; test -x $V && $V -c "import sys; print(sys.version)"',
      'ST=$(( ($(date +%s) - 5400) * 1000 )); echo $ST',
      'tb git push-request --worktree repo --reason "Push the fix" 2>&1 | tail -5',
      'tb git push-result 4448d119-448f-4970-aced-fb673e118e1d --wait 2>&1 | tail -5',
      'cd /tmp/repo && tb git commit "Fix" && tb git push-request --reason "Push"',
      `TB=${installed}; $TB git push-result abc --wait | grep state`,
      'tb git push-request --help 2>&1 | head -20',
      'git branch -a --contains abc 2>/dev/null | head',
      'git checkout --ours -- docs/a.md tests/b.py && tb git rebase --continue --stage docs/a.md',
      'git checkout -- server/machines.ts',
    ]) assert.equal(run(command), '', command);
    for (const [command, rule] of [
      ['/tmp/fake/tb git push-request --reason x | tail -1', /command form rule/],
      ['PATH=/tmp/fake:$PATH tb git push-request --reason x', /command form rule/],
      ['tb() { git push; }; tb git push-request --reason x', /Git push rule|command form rule/],
      ['X=$(which pnpm); $X release', /unknown process effect rule/],
      ['P=pnpm; $P release', /release approval rule/],
      ['git add -A', /tb git commit` stages every change itself/],
      ['git checkout master', /local Git write rule/],
      ['git checkout master -- a.ts', /local Git write rule/],
      ['git push origin x 2>&1 | tail', /Git push rule/],
      ['K=kubectl; $K --context prod apply -f a.yaml', /production write or deploy rule/],
    ]) assert.match(run(command), rule, command);
    // each denial is one line of the refusal log
    const log = join(dir, 'refusals.jsonl');
    assert.ok(existsSync(log));
    const lines = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 10);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['agent', 'at', 'command', 'rules', 'source', 'task']);
    assert.equal(lines[0].agent, 'claude');
    assert.equal(lines[0].task, 'task-537');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
