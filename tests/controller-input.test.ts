// Task 537, Items A and B: the rules of controller input (server/controller-input.ts) and of muted notices
// (server/muted-notices.ts). The route is tested in tests/controller-input-server.test.ts.
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tb-ctl-input-')));
process.env.TASKBOARD_DIR = dir;
const ci = await import('../server/controller-input.ts');
const muted = await import('../server/muted-notices.ts');

test('parse takes the exact text after the task number, and CONFIRM only as the last word', () => {
  assert.deepEqual(ci.parse('input 408 ! echo hello'), { num: 408, text: '! echo hello', confirmed: false, kind: 'shell' });
  assert.deepEqual(ci.parse('input #12 /compact'), { num: 12, text: '/compact', confirmed: false, kind: 'slash' });
  assert.deepEqual(ci.parse('Input 7 Please run the tests again.\nThen report.'), { num: 7, text: 'Please run the tests again.\nThen report.', confirmed: false, kind: 'text' });
  // spaces inside the text stay as the user wrote them
  assert.equal(ci.parse('input 3 !  ls   -la').text, '!  ls   -la');
  assert.deepEqual(ci.parse('input 9 ! pnpm release --ref x CONFIRM'), { num: 9, text: '! pnpm release --ref x', confirmed: true, kind: 'shell' });
  assert.equal(ci.parse('input 9 say CONFIRMED').confirmed, false);
  for (const bad of ['input ! echo', 'input 4', 'input 4   ', 'please input 4 hello', 'input 4 CONFIRM'])
    assert.throws(() => ci.parse(bad), ci.InputError, bad);
  assert.throws(() => ci.parse(`input 4 ${'x'.repeat(ci.MAX_INPUT + 1)}`), /under/);
});

test('protected text needs CONFIRM; a ! command is checked with the guard of the task', () => {
  const allow: import('../server/controller-input.ts').GuardCheck = () => '';
  assert.equal(ci.protectedReason(ci.parse('input 1 ! echo hello'), allow), '');
  assert.equal(ci.protectedReason(ci.parse('input 1 /compact'), allow), '');
  assert.equal(ci.protectedReason(ci.parse('input 1 Run the unit tests and report.'), allow), '');
  for (const words of ['input 1 Please release the branch', 'input 1 roll back to the last release', 'input 1 restart Taskboard', 'input 1 write to prod',
    'input 1 force-push the branch', 'input 1 ! git push --force origin x', 'input 1 make #3 the manager of the group', 'input 1 approve card 1234'])
    assert.match(ci.protectedReason(ci.parse(words), allow), /stays manual/, words);
  // the real guard of a task refuses a release command and allows an ordinary one
  const guard = ci.guardCheck({ TASK_ID: 'task-x', TASK_AGENT: 'claude', TASKBOARD_DIR: dir });
  assert.match(ci.protectedReason(ci.parse('input 1 ! P=pnpm; $P rollback'), guard), /guard of this task refuses/);
  assert.equal(ci.protectedReason(ci.parse('input 1 ! echo hello'), guard), '');
  // the guard did not log the check as a refusal of the task
  assert.throws(() => readFileSync(join(dir, 'refusals.jsonl')), /ENOENT/);
});

test('check: the switch, the whole message of the user, one use per message, and CONFIRM', () => {
  const said = new Map<string, number>([['input 4 ! echo hello', 1], ['input 4 restart the server', 1], ['input 4 restart the server CONFIRM', 1], ['input 4 /compact', 2]]);
  const used = new Map<string, number>();
  const base = { userWrote: (w: string) => said.get(w) || 0, uses: (w: string) => used.get(w) || 0, guard: () => () => '' };
  assert.throws(() => ci.check({ ...base, on: false, words: 'input 4 ! echo hello' }), /is off/);
  assert.throws(() => ci.check({ ...base, on: true, words: 'input 4 ! echo bye' }), /not one whole message of the user/);
  assert.equal(ci.check({ ...base, on: true, words: '  input 4 ! echo hello ' }).text, '! echo hello');
  used.set('input 4 ! echo hello', 1);
  assert.throws(() => ci.check({ ...base, on: true, words: 'input 4 ! echo hello' }), /used already/);
  // the user wrote this message twice: it types twice
  used.set('input 4 /compact', 1);
  assert.equal(ci.check({ ...base, on: true, words: 'input 4 /compact' }).text, '/compact');
  assert.throws(() => ci.check({ ...base, on: true, words: 'input 4 restart the server' }), /CONFIRM.*Nothing was typed/);
  const ok = ci.check({ ...base, on: true, words: 'input 4 restart the server CONFIRM' });
  assert.equal(ok.text, 'restart the server'); assert.match(ok.protected!, /restart/);
});

test('the audit log counts only typed and queued inputs', () => {
  const file = join(dir, 'input.jsonl');
  const row = (result: string) => ci.audit({ at: new Date().toISOString(), num: 4, text: '! ls', kind: 'shell', confirmed: false, userRequest: 'input 4 ! ls', controller: { agent: 'claude' }, result }, file);
  row('refused: no such task'); row('failed: not delivered');
  assert.equal(ci.uses('input 4 ! ls', file), 0);
  row('typed'); row('queued: Waiting for the agent input box.');
  assert.equal(ci.uses('input 4 ! ls', file), 2);
  assert.equal(JSON.parse(readFileSync(file, 'utf8').split('\n')[2]).text, '! ls');
});

test('muted notices: off sends as before, on records them for tb board', () => {
  const file = join(dir, 'muted.jsonl');
  assert.equal(muted.mute({ kind: 'delivery wait', num: 3, text: 'One message waits for #3.' }, file, false), false);
  assert.throws(() => readFileSync(file), /ENOENT/);
  assert.equal(muted.mute({ kind: 'delivery wait', num: 3, text: 'One message waits for #3.' }, file, true), true);
  assert.equal(muted.mute({ kind: 'manager heartbeat', num: 12, text: 'Manager #12 of G has 2 events pending.' }, file, true), true);
  const s = muted.summary(Date.now(), 20, file);
  assert.equal(s.day, 2);
  assert.deepEqual(s.byKind, { 'delivery wait': 1, 'manager heartbeat': 1 });
  assert.equal(s.last[1].num, 12);
  assert.equal(muted.summary(Date.now() + 25 * 3600_000, 20, file).day, 0);
});
