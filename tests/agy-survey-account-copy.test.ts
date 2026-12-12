import { TestResources } from './helpers/test-resources.ts';
const resources = new TestResources();
// Task 178:
// - Antigravity's feedback survey (ratings 0 to 5) stopped agents until a person pressed a key. Taskboard turns it off
//   in settings.json (showFeedbackSurvey: false) and dismisses it in sessions that started before that. It never
//   sends a rating.
// - After tb move between Claude Code accounts, Claude Code 2.1.340 asks who owns the session. Taskboard answers
//   "Copy to … and continue", then "Continue", and takes the id of the copied session from SessionStart (source fork).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-survey-copy-')));
process.env.HOME = join(root, 'home');
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = resources.socket(`tb-survey-copy-${process.pid}`);
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.TASKBOARD_DIR, { recursive: true });
writeFileSync(join(process.env.TASKBOARD_DIR, 'machine.json'), JSON.stringify({ controller: { autostart: false }, permissions: { trustWorkspaces: false } }));
// an agy that only answers "plugin install" and "plugin uninstall"
const bin = join(root, 'bin'); mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const store = await import('../server/store.ts');
const survey = await import('../server/agy-survey.ts');
const copy = await import('../server/account-copy.ts');
const events = await import('../server/events.ts');
const agents = await import('../server/agents.ts');

// ---------- the survey ----------
const box = ['─'.repeat(80), '>', '─'.repeat(80), '? for shortcuts'];
test('the survey is dismissed with its dismiss option, never with a rating', () => {
  const list = ['  How well is Antigravity doing?', '  0  1  2  3  4  5', '  ❯ Rate now', '    Dismiss', ...box].join('\n');
  assert.deepEqual(survey.surveyAction(list), { keys: ['Down', 'Enter'], label: 'Dismiss' });
  const numbered = ['  How satisfied are you with Antigravity?', '  ❯ 0. Very bad', '    1.', '    2.', '    3.', '    4.', '    5. Very good', '    Not now'].join('\n');
  assert.deepEqual(survey.surveyAction(numbered)?.keys, ['Down', 'Down', 'Down', 'Down', 'Down', 'Down', 'Enter']);
  const hint = ['  How well is Antigravity doing? Rate from 0 to 5', '  [0] [1] [2] [3] [4] [5]', '  esc to dismiss', ...box].join('\n');
  assert.deepEqual(survey.surveyAction(hint), { keys: ['Escape'], label: 'Esc (dismiss)' });
  for (const s of [list, numbered, hint]) assert.ok(!survey.surveyAction(s)!.keys.some(k => /\d/.test(k)), 'no digit key');
});

test('the survey check does nothing without all three signs, or near the input box', () => {
  // no dismiss control: the person answers
  assert.equal(survey.surveyAction(['  How well is Antigravity doing?', '  0  1  2  3  4  5', ...box].join('\n')), null);
  // no 0 to 5 scale: ordinary output
  assert.equal(survey.surveyAction(['  Thanks for the feedback on PR 12.', '  esc to dismiss', ...box].join('\n')), null);
  // no feedback words
  assert.equal(survey.surveyAction(['  Ports 0 1 2 3 4 5 are free.', '  esc to dismiss', ...box].join('\n')), null);
  // the ">" of the input box is not the highlight of a list, so Enter never goes to the box
  const nearBox = ['  How well is Antigravity doing?', '  0  1  2  3  4  5', '  Dismiss', '─'.repeat(80), '> my draft', '─'.repeat(80)].join('\n');
  assert.equal(survey.surveyAction(nearBox), null);
});

test('dismissSurvey reads the screen before each key and logs the dismissal', async () => {
  const t = store.create({ id: 'survey-1', num: 401, title: 'Survey fixture', agent: 'antigravity', status: 'working', cwd: root, folder: root, session: 'task-401', desc: '' });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  let at = 0, open = true;
  const options = ['Rate now', 'Remind me later', 'Dismiss'];
  const screen = () => open ? ['  How well is Antigravity doing?', '  0  1  2  3  4  5', ...options.map((o, i) => `  ${i === at ? '❯' : ' '} ${o}`), ...box].join('\n') : box.join('\n');
  const keys: string[] = [];
  const io = { capture: async () => screen(), wait: async () => {}, now: () => 1_000_000,
    tmux: async (...args: string[]) => { const k = args.at(-1)!; keys.push(k); if (k === 'Down') at++; if (k === 'Enter' && options[at] === 'Dismiss') open = false; return ''; } };
  assert.equal(await survey.dismissSurvey(t, screen(), io), true);
  assert.deepEqual(keys, ['Down', 'Down', 'Enter']);
  assert.match(store.readLog(t.id), /Dismissed the Antigravity feedback survey with "Dismiss"\. Taskboard sent no rating\./);
  // once each 15 s
  open = true; at = 0;
  assert.equal(await survey.dismissSurvey(t, screen(), io), false);
});

test('installAgyPlugin turns the survey off and keeps the other settings', async () => {
  const dir = join(process.env.HOME!, '.gemini', 'antigravity-cli'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ trustedWorkspaces: ['/a'] }));
  await agents.installAgyPlugin();
  const cfg = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
  assert.equal(cfg.showFeedbackSurvey, false);
  assert.deepEqual(cfg.trustedWorkspaces, ['/a']);
  assert.match(cfg.statusLine.command, /agy-statusline\.mjs/);
});

// ---------- the account copy prompt (observed screens) ----------
const OWNER = [
  '❯ Say hi.', '⏺ Hi.', '▔'.repeat(80),
  '  This session belongs to another account', '  Started as    another account', '  Logged in as  person@example.edu',
  '  ❯ Exit Claude Code', '    Change login', '    Copy to person@example.edu and continue', '  Enter to confirm · Esc to exit'];
const CONFIRM = [
  '❯ Say hi.', '⏺ Hi.', '▔'.repeat(80),
  '  Copy this session to person@example.edu?',
  '  Continuing this conversation in a new account shares its history, including the files that Claude read, with that',
  '  account.', '    Continue', '  ❯ Go Back', '  Enter to confirm · Esc to cancel'];

test('copyDialog reads both dialogs and the option Taskboard wants', () => {
  assert.deepEqual(copy.copyDialog(OWNER.join('\n')), { kind: 'owner', options: ['Exit Claude Code', 'Change login', 'Copy to person@example.edu and continue'], selected: 0, want: 2 });
  assert.deepEqual(copy.copyDialog(CONFIRM.join('\n')), { kind: 'confirm', options: ['Continue', 'Go Back'], selected: 1, want: 0 });
  assert.equal(copy.copyDialog(['❯ ', 'This session belongs to another account, so nothing was sent.'].join('\n')), null);
});

test('answerCopy answers both dialogs after a move, and nothing without a move', async () => {
  const t = store.create({ id: 'copy-1', num: 402, title: 'Copy fixture', agent: 'claude', status: 'working', cwd: root, folder: root, session: 'task-402', desc: '', sessionId: 'old-session' });
  mkdirSync(store.taskDir(t.id), { recursive: true });
  let dialog: 'owner' | 'confirm' | null = 'owner', at = 0;
  const render = () => {
    if (!dialog) return '❯ ';
    const base = dialog === 'owner' ? OWNER : CONFIRM;
    const labels = dialog === 'owner' ? ['Exit Claude Code', 'Change login', 'Copy to person@example.edu and continue'] : ['Continue', 'Go Back'];
    return base.map(r => { const l = labels.find(x => r.trim().replace(/^❯\s+/, '') === x); return l === undefined ? r : `  ${labels.indexOf(l) === at ? '❯ ' : '  '}${l}`; }).join('\n');
  };
  const keys: string[] = [];
  const io = { capture: async () => render(), wait: async () => {}, now: () => Date.now(),
    tmux: async (...args: string[]) => {
      const k = args.at(-1)!; keys.push(k);
      if (k === 'Down') at++; if (k === 'Up') at--;
      if (k === 'Enter' && dialog === 'owner' && at === 2) { dialog = 'confirm'; at = 1; }
      else if (k === 'Enter' && dialog === 'confirm' && at === 0) dialog = null;
      return '';
    } };
  assert.equal(await copy.answerCopy(t, render(), io), false, 'no move: Taskboard types nothing');
  assert.deepEqual(keys, []);
  copy.expectCopy(t.id, 'NYU Claude');
  assert.equal(await copy.answerCopy(t, render(), io), true);
  assert.equal(await copy.answerCopy(t, render(), io), true);
  assert.deepEqual(keys, ['Down', 'Down', 'Enter', 'Up', 'Enter']);
  assert.equal(dialog, null);
  assert.match(store.readLog(t.id), /chose "Copy to person@example\.edu and continue" for the move to NYU Claude/);
  assert.match(store.readLog(t.id), /confirmed "Continue"/);

  // SessionStart with source fork gives the task the copied session, and ends the wait for the dialog
  events.claudeEvent(t.id, { hook_event_name: 'SessionStart', source: 'fork', session_id: 'new-session', transcript_path: '/x/new-session.jsonl' });
  const after = store.get(t.id)!;
  assert.equal(after.sessionId, 'new-session');
  assert.equal(after.transcript, '/x/new-session.jsonl');
  assert.deepEqual(after.pastSessions, ['old-session']);
  assert.equal(copy.copyExpected(t.id), false);
  // a resume of another id is still ignored (task 495)
  events.claudeEvent(t.id, { hook_event_name: 'SessionStart', source: 'resume', session_id: 'other' });
  assert.equal(store.get(t.id)!.sessionId, 'new-session');
});
