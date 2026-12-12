// Claude Code 2.1.340 asks who owns a session that was started with another account. tb move (agents.ts moveAccount)
// copies the transcript to the new account and runs `claude --resume <id> "<prompt>"`, so this question now comes after
// every move between Claude Code accounts. Observed on 2026-12-09 in a 120-column pane:
//
//     This session belongs to another account
//     Started as    another account
//     Logged in as  mhg9251@nyu.edu
//     ❯ Exit Claude Code
//       Change login
//       Copy to mhg9251@nyu.edu and continue
//     Enter to confirm · Esc to exit
//
// and after "Copy to … and continue":
//
//     Copy this session to mhg9251@nyu.edu?
//     Continuing this conversation in a new account shares its history, including the files that Claude read, with that
//     account.
//       Continue
//     ❯ Go Back
//     Enter to confirm · Esc to cancel
//
// "Continue" copies the conversation into a new session on the new account ("Copied to mhg9251@nyu.edu. The original
// stays with the account that started it."), sends the prompt, and fires SessionStart with source "fork" and the new
// session id (events.ts takes that id). The options have no numbers, so Taskboard moves the highlight with the arrow
// keys and presses Enter only when a new screen read shows the highlight on the wanted option.
// Taskboard answers only for a task that it moved in the last COPY_WINDOW_MS: the move is the user's request to continue
// the conversation on the new account.
import * as store from './store.ts';
import type { Task } from './store.ts';

export const COPY_WINDOW_MS = 3 * 60_000;
const expected = new Map<string, { until: number; to: string }>();
export const expectCopy = (taskId: string, to: string, now = Date.now()) => expected.set(taskId, { until: now + COPY_WINDOW_MS, to });
export const copyExpected = (taskId: string, now = Date.now()) => (expected.get(taskId)?.until || 0) > now;
export const copyDone = (taskId: string) => expected.delete(taskId);

export interface CopyDialog { kind: 'owner' | 'confirm'; options: string[]; selected: number; want: number }
const HIGHLIGHT = /^\s*❯\s+/;
// The dialog on the screen and the option Taskboard wants, or null. screen: plain text.
export function copyDialog(screen: string): CopyDialog | null {
  const rows = screen.split('\n').map(r => r.replace(/\s+$/, '')).filter(r => r.trim()).slice(-20);
  const owner = rows.findIndex(r => /^\s*This session belongs to another account\s*$/.test(r));
  const confirm = rows.findIndex(r => /^\s*Copy this session to .+\?\s*$/.test(r));
  const kind = owner >= 0 && (confirm < 0 || owner > confirm) ? 'owner' : confirm >= 0 ? 'confirm' : null;
  if (!kind) return null;
  const start = kind === 'owner' ? owner : confirm;
  const end = rows.findIndex((r, i) => i > start && /^\s*Enter to confirm · Esc to (?:exit|cancel)\s*$/.test(r));
  if (end < 0) return null;
  const known = kind === 'owner' ? /^(?:Exit Claude Code|Change login|Copy to .+ and continue)$/ : /^(?:Continue|Go Back)$/;
  const list = rows.slice(start + 1, end).map(r => ({ label: r.replace(HIGHLIGHT, '').trim(), on: HIGHLIGHT.test(r) })).filter(o => known.test(o.label));
  const options = list.map(o => o.label), selected = list.findIndex(o => o.on);
  const want = options.findIndex(l => kind === 'owner' ? /^Copy to .+ and continue$/.test(l) : l === 'Continue');
  const count = kind === 'owner' ? 3 : 2;
  if (options.length !== count || selected < 0 || want < 0 || list.filter(o => o.on).length !== 1) return null;
  return { kind, options, selected, want };
}

export interface CopyIO { tmux: (...args: string[]) => Promise<string>; capture: (session: string) => Promise<string>; wait: (ms: number) => Promise<void>; now: () => number }
const busy = new Set<string>();
// Answers the dialog of a task that Taskboard moved. True when it pressed Enter on the wanted option.
export async function answerCopy(t: Task, screen: string, io: CopyIO): Promise<boolean> {
  if (t.agent !== 'claude' || !copyExpected(t.id, io.now()) || busy.has(t.id)) return false;
  if (!copyDialog(screen)) return false;
  busy.add(t.id);
  try {
    const target = '=' + t.session + ':';
    let d = copyDialog(await io.capture(t.session));
    for (let i = 0; d && d.selected !== d.want && i < 4; i++) {
      await io.tmux('send-keys', '-t', target, d.want > d.selected ? 'Down' : 'Up');
      await io.wait(300);
      d = copyDialog(await io.capture(t.session));
    }
    if (!d || d.selected !== d.want) return false;
    await io.tmux('send-keys', '-t', target, 'Enter');
    const to = expected.get(t.id)?.to || 'the new account';
    store.appendLog(t.id, d.kind === 'owner'
      ? { did: `Claude Code said that the moved session belongs to another account. Taskboard chose "${d.options[d.want]}" for the move to ${to}.`, next: 'Confirm the copy.' }
      : { did: `Taskboard confirmed "Continue" to copy the conversation to ${to}. Claude Code continues it in a new session.`, next: 'Continue the existing work on the new account.' });
    return true;
  } finally { busy.delete(t.id); }
}
