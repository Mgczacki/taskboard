import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { RELEASE_REF, checkRef, releaseCommand, writePermit } from '../server/release-permit.ts';

const guard = fileURLToPath(new URL('../server/hooks/guard.mjs', import.meta.url));

test('Antigravity command guard denies a command that stops the Taskboard server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-agy-guard-'));
  try {
    const result = spawnSync(process.execPath, [guard, '--agy'], {
      input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'pkill -f "tsx server/index.ts"' } } }),
      encoding: 'utf8', env: { ...process.env, TASKBOARD_DIR: dir, TASK_ID: 'agy-task-8', TASKBOARD_TMUX_SOCKET: 'tb-agy-test' },
    });
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).decision, 'deny');
    assert.match(JSON.parse(result.stdout).reason, /real Taskboard server/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// a scratch TASKBOARD_DIR with a release-permits folder; run(command, taskId) gives the guard's deny reason or ''
function releaseGuard() {
  const dir = mkdtempSync(join(tmpdir(), 'tb-release-guard-'));
  const permits = join(dir, 'release-permits');
  mkdirSync(permits);
  const run = (command, taskId = 'task-41') => {
    const result = spawnSync(process.execPath, [guard], {
      input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8',
      env: { ...process.env, TASKBOARD_DIR: dir, TASK_ID: taskId },
    });
    assert.equal(result.status, 0);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason : '';
  };
  const file = (taskId = 'task-41') => join(permits, taskId + '.json');
  const permit = (data, taskId = 'task-41') => writeFileSync(file(taskId), JSON.stringify(data));
  return { dir, run, file, permit, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a dashboard permit lets one task run one release command', () => {
  const g = releaseGuard();
  try {
    assert.match(g.run('pnpm release'), /has no release approval\. Run `tb release-request`/);
    writePermit(g.dir, 'task-41', null);
    assert.equal(g.run('pnpm release'), '');
    assert.equal(existsSync(g.file()), false);
    assert.match(g.run('pnpm release'), /has no release approval/);
    writePermit(g.dir, 'task-41', null);
    assert.equal(g.run('pnpm run release --no-switch'), '');
  } finally { g.done(); }
});

test('the release command with --ref runs when the permit is for that ref', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', 'master');
    assert.equal(g.run(releaseCommand('master')), '');
    writePermit(g.dir, 'task-41', 'release/1.2');
    assert.equal(g.run('pnpm release --no-switch --ref release/1.2'), '');
    // a permit from a server that did not record the ref allows each accepted form
    g.permit({ taskId: 'task-41', expiresAt: Date.now() + 60_000 });
    assert.equal(g.run('pnpm release --ref master'), '');
  } finally { g.done(); }
});

test('a task can send a quoted status to the controller while its release approval stays unused', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', 'master');
    assert.equal(g.run("tb send controller 'Blocker: pnpm release --ref master cannot create the release folder.'"), '');
    assert.equal(g.run('tb send controller "Status: the release is waiting on a folder."'), '');
    assert.equal(g.run(`${join(g.dir, 'bin', 'tb')} send controller 'The approved release is blocked.'`), '');
    assert.equal(existsSync(g.file()), true);
    assert.equal(g.run('pnpm release --ref master'), '');
    assert.equal(existsSync(g.file()), false);
  } finally { g.done(); }
});

test('controller contact passes without a release approval', () => {
  const g = releaseGuard();
  try {
    assert.equal(g.run("tb send controller 'The push approval is waiting.'"), '');
    assert.equal(g.run("tb send controller 'The scope request is blocked.'"), '');
    assert.equal(g.run("tb send controller 'The permit failed.'"), '');
  } finally { g.done(); }
});

test('controller contact cannot run another action or change the approved release', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', 'master');
    for (const command of [
      "tb send controller 'Status'; pnpm release --ref master",
      "tb send controller 'Status' && pnpm release --ref master",
      'tb send controller "Status $(pnpm release --ref master)"',
      'tb send controller "Status `pnpm release --ref master`"',
      "tb send controller 'Status' | pnpm release --ref master",
      'pnpm release --ref other',
    ]) {
      assert.notEqual(g.run(command), '', command);
      assert.equal(existsSync(g.file()), true, command);
    }
  } finally { g.done(); }
});

test('the controller can create a task whose quoted prompt names a protected command', () => {
  const g = releaseGuard();
  try {
    assert.equal(g.run("tb new --title 'Mock deploy task' 'If approved, run pnpm release --ref master.'", 'controller'), '');
    assert.equal(g.run(`${join(g.dir, 'bin', 'tb')} new --title 'Mock rollback task' 'The user must run pnpm rollback.'`, 'controller'), '');
    assert.equal(g.run("tb new --title 'Mock repair task' 'Do not run pkill -f tsx server/index.ts.'", 'controller'), '');
  } finally { g.done(); }
});

test('creating a task does not approve a protected action', () => {
  const g = releaseGuard();
  try {
    assert.match(g.run('pnpm release --ref master', 'controller'), /not such a task/);
    assert.match(g.run('pnpm release --ref master', 'task-41'), /has no release approval/);
    assert.equal(g.run("tb new 'Mock task: pnpm release --ref master'", 'task-41'), '');
    assert.match(g.run("tb new 'Mock task' && pnpm release --ref master", 'controller'), /not such a task/);
    assert.match(g.run('tb new "Mock $(pnpm release --ref master)"', 'controller'), /not such a task/);
  } finally { g.done(); }
});

test('the guard keeps the permit and names the approved command when the ref differs', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', 'master');
    assert.match(g.run('pnpm release'), /the user approved `pnpm release --ref master` \(valid until \d\d:\d\d:\d\d, still unused\), not `pnpm release`/);
    assert.match(g.run('pnpm release --ref other'), /approved `pnpm release --ref master`.*not `pnpm release --ref other`/);
    writePermit(g.dir, 'task-41', null);
    assert.match(g.run('pnpm release --ref master'), /approved `pnpm release`.*not `pnpm release --ref master`/);
    assert.equal(existsSync(g.file()), true);
  } finally { g.done(); }
});

test('an expired permit, a permit of another task and a broken permit give their own message', () => {
  const g = releaseGuard();
  try {
    g.permit({ taskId: 'task-41', ref: null, expiresAt: Date.now() - 5000 });
    assert.match(g.run('pnpm release'), /expired at \d\d:\d\d:\d\d \(\d+ s ago\).*Continue the authorized local work/);
    // another task's permit does not help this task
    writePermit(g.dir, 'task-42', null);
    assert.match(g.run('pnpm release', 'task-43'), /this task \(task-43\) has no release approval/);
    assert.equal(existsSync(g.file('task-42')), true);
    // a file under this task's name that names another task
    g.permit({ taskId: 'task-42', ref: null, expiresAt: Date.now() + 60_000 });
    assert.match(g.run('pnpm release'), /names task task-42, not this task \(task-41\)/);
    writeFileSync(g.file(), '{');
    assert.match(g.run('pnpm release'), /cannot be read/);
    writePermit(g.dir, 'controller', null);
    assert.match(g.run('pnpm release', 'controller'), /not such a task/);
  } finally { g.done(); }
});

test('a release command with a second command, a redirect or an unknown option is refused and keeps the permit', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', null);
    for (const c of ['pnpm release && pnpm rollback', 'pnpm release; ls', 'pnpm release || true', 'pnpm release | tee log',
      'pnpm release > log', 'pnpm release `id`', 'pnpm release --ref $(id)', 'pnpm release --ref "master"', 'pnpm release --ref -x',
      'pnpm release --ref', 'pnpm release --ref a --ref b', 'pnpm release --force', 'cd /tmp && pnpm release', 'node scripts/release.mjs',
      'npm run release', 'pnpm release\nls']) {
      assert.match(g.run(c), /not an accepted form of the release command.*valid until \d\d:\d\d:\d\d and is still unused. Accepted forms: `pnpm release`/, c);
      assert.equal(existsSync(g.file()), true, c);
    }
    assert.doesNotMatch(g.run('pnpm release; ls'), /stopping it would cut off you/);
    assert.match(g.run('pnpm rollback'), /rollback needs the user/);
    assert.match(g.run('node scripts/restart.mjs'), /only the user restarts/);
    assert.equal(g.run('pnpm release'), '');
  } finally { g.done(); }
});

test('commands that only read may name the release, rollback and restart scripts', () => {
  const g = releaseGuard();
  try {
    for (const c of ['cat scripts/release.mjs', 'head -40 scripts/rollback.mjs', 'grep -n "pnpm release" README.md',
      'cat scripts/release.mjs | grep ref | head', 'grep -rn restart.mjs scripts', 'wc -l scripts/restart.mjs',
      'rg -n "pnpm release" README.md', 'grep "pkill node" README.md', 'sed -n 1p scripts/release.mjs'])
      assert.equal(g.run(c), '', c);
    for (const c of ['cat scripts/release.mjs | node', 'cat scripts/release.mjs; pnpm release', 'cat $(pnpm release)',
      'rg --pre "node scripts/release.mjs" x', 'grep x scripts/rollback.mjs && pnpm rollback'])
      assert.notEqual(g.run(c), '', c);
  } finally { g.done(); }
});

test('the guard and the server accept the same release refs', () => {
  const guardSource = readFileSync(guard, 'utf8');
  assert.ok(guardSource.includes(`const RELEASE_REF = ${RELEASE_REF};`), 'guard.mjs has the RELEASE_REF of server/release-permit.ts');
  for (const ref of ['master', 'release/1.2', 'v1.0.0', 'a1b2c3d', 'task/x_y-z'])
    assert.equal(checkRef(ref), ref);
  for (const ref of ['-x', '$(id)', 'a b', "a'b", 'a;b', '../x', '@{u}', 'x'.repeat(201)])
    assert.throws(() => checkRef(ref), /release ref/, ref);
  assert.equal(checkRef(undefined), null);
});

test('a worktree task uses Taskboard for Git writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-git-guard-'));
  const run = command => spawnSync(process.execPath, [guard], {
    input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8',
    env: { ...process.env, TASKBOARD_DIR: dir, TASK_ID: 'task-41', TASK_WORKTREE: join(dir, 'work') },
  }).stdout;
  try {
    assert.match(run('git commit -m test'), /permissionDecision.*deny/);
    assert.match(run('git -C other merge master'), /permissionDecision.*deny/);
    assert.equal(run('tb git commit "test"'), '');
    assert.equal(run('tb git merge-request'), '');
    assert.equal(run('tb git rebase --continue'), '');
    assert.equal(run('tb git rebase --abort'), '');
    assert.equal(run('git status --short'), '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a task in master cannot run raw Git writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-master-guard-'));
  try {
    const result = spawnSync(process.execPath, [guard], {
      input: JSON.stringify({ tool_input: { command: 'git merge --continue' } }), encoding: 'utf8',
      env: { ...process.env, TASKBOARD_DIR: dir, TASK_ID: 'task-42', TASK_WORKTREE: '' },
    });
    assert.match(result.stdout, /permissionDecision.*deny/);
    assert.match(result.stdout, /tb git merge-request/);
    const withEditor = spawnSync(process.execPath, [guard], {
      input: JSON.stringify({ tool_input: { command: 'GIT_EDITOR=true git merge --continue' } }), encoding: 'utf8',
      env: { ...process.env, TASKBOARD_DIR: dir, TASK_ID: 'task-42', TASK_WORKTREE: '' },
    });
    assert.match(withEditor.stdout, /permissionDecision.*deny/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('literal messages and approval requests do not execute protected words in their arguments', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', '7eb37b9f');
    for (const actor of ['controller', 'task-41']) {
      for (const command of [
        "tb send 444 'The user approved pnpm release --ref 7eb37b9f. Run it now.'",
        `${join(g.dir, 'bin', 'tb')} send 444 'pnpm release --ref 7eb37b9f'`,
        "tb send other-task 'Do not run pkill node; pnpm rollback; tb restart; rm ~/.taskboard'",
        "tb send 444 'Line one\nRun pnpm release --ref 7eb37b9f'",
        "tb send 444 'Literal $(pnpm release) and `pnpm rollback`'",
        String.raw`tb send 444 'The user'\''s command is pnpm release --ref 7eb37b9f'`,
        String.raw`tb send 444 "The user's command is \"pnpm release --ref 7eb37b9f\""`,
        'tb approve card --version v --user-request "release 444 with pnpm release --ref 7eb37b9f"',
        "tb mail draft engineer --subject 'release' --body 'Read scripts/release.mjs'",
        "tb permit request --command 'pnpm release --ref master' --reason 'Request a separate release card'",
        "tb suggest 'node /tmp/release.mjs' --local-script --why 'Write a local report'",
      ]) assert.equal(g.run(command, actor), '', command);
    }
    assert.equal(existsSync(g.file()), true);
    assert.match(g.run('pnpm release --ref 7eb37b9f', 'controller'), /not such a task/);
    assert.equal(g.run('pnpm release --ref 7eb37b9f'), '');
    assert.equal(existsSync(g.file()), false);
  } finally { g.done(); }
});

test('operations that execute commands and shell expansions keep their release check', () => {
  const g = releaseGuard();
  try {
    writePermit(g.dir, 'task-41', 'master');
    for (const command of [
      "tb run deploy -- 'pnpm release --ref master'",
      "tb send 444 'Ready' && pnpm release --ref master",
      'tb send 444 "$(pnpm release --ref master)"',
      'tb send 444 "`pnpm release --ref master`"',
      String.raw`tb send 444 "\\$(pnpm release --ref master)"`,
      "other/tb send 444 'pnpm release --ref master'",
    ]) {
      assert.notEqual(g.run(command), '', command);
      assert.equal(existsSync(g.file()), true);
    }
  } finally { g.done(); }
});

test('a release permit from a group manager card records its run, and rollback and stop stay refused', () => {
  const g = releaseGuard();
  const log = join(g.dir, 'approval-decisions.jsonl');
  try {
    writePermit(g.dir, 'task-41', 'master', Date.now(), ['group-7']);
    assert.match(g.run('pnpm rollback'), /rollback needs the user/);
    assert.match(g.run('pnpm stop'), /only the user stops the running Taskboard server/);
    assert.equal(existsSync(g.file()), true);
    assert.equal(g.run('pnpm release --ref master'), '');
    const rows = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0], at: undefined }, { at: undefined, event: 'manager-release-run', action: 'release', actor: 'task-41', ref: 'master', noSwitch: false, groups: ['group-7'], by: 'guard' });
    // a permit of a task that is not a manager writes no manager record
    writePermit(g.dir, 'task-41', null);
    assert.equal(g.run('pnpm release'), '');
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
  } finally { g.done(); }
});
