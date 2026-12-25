// Types a message into an agent's input box and presses Enter only when the box holds exactly that message.
// tb send, inbox notices, review feedback and the first prompts that do not fit on the command line all use it.
//
// Observed with Codex 0.158.0 and 0.160.0 in tmux 3.7c (tmux itself delivers every byte up to its 16 KB limit):
// - Codex takes fast typed input as a paste. With the old sequence (send-keys -l with the whole text, 400 ms, Enter),
//   Codex took the Enter as part of the paste at 1,000 to 12,000 characters, and nothing was submitted. Codex 0.160.0
//   also split the text into several "[Pasted Content N chars]" parts and needed up to 50 s to take 12,000 characters.
// - A bracketed paste (tmux paste-buffer -p) arrives in about one second. Codex shows "[Pasted Content N chars]" with
//   the exact length from 2,000 characters on, and Claude Code shows "[Pasted text #1]" from 1,000 characters on.
//   Shorter pastes show the text itself.
// So text longer than TYPE_MAX is pasted, and Enter is pressed only after the box shows the text or that placeholder.
//
// A draft in the box (text that a person typed and did not send) does not stop a message (task 271). When the box text
// has not changed for DRAFT_QUIET_MS and no dashboard terminal sent a key in that time, Taskboard:
// 1. holds the keys of the dashboard terminals (terminal-input.ts), so a key cannot land in the middle;
// 2. reads the draft from the screen; when a row may be wrapped, it widens the window to WIDE_COLS for the read, so each
//    line of the draft is one row, then sets the width back;
// 3. saves the draft in TASK_DIR/drafts/ (the person can copy it from there if anything goes wrong);
// 4. empties the box with End, then Delete and Backspace keys (one for each character, plus a margin);
// 5. types the message and presses Enter, as for an empty box;
// 6. pastes the draft back without Enter (a bracketed paste keeps its lines), and checks that the box shows it.
// This is done with keys that the three agents read the same way (observed in Claude Code 2.1.289, Codex 0.160.0 and
// Antigravity 1.2.16 on 2026-10-05: a bracketed paste puts a multi-line draft in the box as text, End then Delete and
// Backspace empty it, and extra Delete and Backspace keys in an empty box do nothing). A draft that the screen does not
// show as text (a "[Pasted text #1]" or "[Image #1]" placeholder, or shell mode "!") is not moved: the message waits.
// Task 178 (Antigravity 1.5.27):
// - An Antigravity session that Taskboard started with its $EDITOR (agy-editor.ts) moves every draft through a file with
//   ctrl+g, also a pasted block, a long line, many lines and shell mode, and checks the bytes after it puts it back.
// - A box that holds only "[Pasted text #N M chars]" where M is the length of a message that Taskboard typed into the
//   task is Taskboard's own leftover: it is removed, and the message is typed.
// - An image or file attached above the box ("📎 n media attached") makes the message wait: it would go along.
//
// A pane smaller than MIN_COLS x MIN_ROWS gets USABLE_COLS x USABLE_ROWS for the delivery (task 271: at 60x16 a 658
// character message did not fit in the visible box, typing failed and the text stayed in the box). With no terminal
// attached the size stays. A dashboard terminal that shows the pane gets its own size back after the delivery.
//
// When the text that Taskboard typed did not arrive whole, or Enter did not submit it, Taskboard removes that text from
// the box (the box was empty before) and the message is tried again: such a NotTyped has the state 'retry'. Text left
// in the box made every later message wait behind it as a "draft" (task 271).
// Before removing an unsent message, Taskboard retries Enter at most twice, after 3 s with the same box text.
// Each retry checks for questions and dashboard keys. A hidden box does not prove that the message was submitted.
//
// Task 26: when Taskboard cannot remove its text at once and Enter was not pressed (a key reached the pane, or a
// question showed), the record in text-recovery.json has entered false and the caller gets CleanupPending. The watcher
// (recoverText) waits until the box and the keys are quiet for 3 s. When the box then shows only Taskboard's text, or
// the start of it, the watcher removes it and the queue types the message again. It never presses Enter for such a
// record. Text that a person added stays in the box, and the message fails once with a reason the dashboard shows.
//
// Task 287: a draft that the screen does not show as text no longer stops a message. Each agent has its own way to set
// a draft aside without loss (observed on 2026-12-12 in Claude Code 2.1.346, Codex 0.172.0 and Antigravity 1.5.30):
// - Claude Code: ctrl+s stashes the draft, also a pasted block or shell mode, and shows "draft stashed". The next submit
//   puts it back by itself, so right after Enter the box shows the draft again and not an empty box.
// - Codex: ctrl+c moves the draft into the prompt history without stopping a turn. After the message, Up shows the
//   message and a second Up shows the draft, with its pasted block.
// - Antigravity: ctrl+g with Taskboard's $EDITOR (task 178). A session without that editor gets the message from a hook
//   at its next model call (events.ts antigravityEvent), and the box is not touched.
// Every message that Taskboard starts to type leaves a mark in TASK_DIR/typed-texts.json until it is submitted or
// removed. A box that holds only marked text is Taskboard's own leftover and is emptied, never taken for a draft.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as tmux from './tmux.ts';
import * as store from './store.ts';
import * as terminalInput from './terminal-input.ts';
import * as recovery from './text-recovery.ts';
import * as agyEditor from './agy-editor.ts';
import type { EditorOp } from './agy-editor.ts';
import { attachedMedia, boxRows, draftStashed, boxState, inputBox, MARK, plainText, squash, type BoxState, type PromptAgent } from './type-command.ts';
import { agentName } from './agents.ts';
import type { Agent } from './store.ts';

export const TYPE_MAX = 100; // longer text is pasted
export const MAX_TEXT = 100_000;
export const DRAFT_QUIET_MS = 3000;
export const MIN_COLS = 100, MIN_ROWS = 24, USABLE_COLS = 200, USABLE_ROWS = 50;
export const WIDE_COLS = 2000;
const ENTER_RETRY_MS = 3000, MAX_ENTER_RETRIES = 2;
const ENTER_CHECK_MS = 250, ENTER_CHECKS = 36;

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
// the bottom of the visible screen, where a question or dialog that waits for an answer sits
export const bottom = (screen: string, lines = 15) => screen.split('\n').filter(l => l.trim()).slice(-lines).join('\n');

// True when the agent's input box holds this text and nothing else: the text itself (rows joined, spaces ignored),
// or one paste placeholder. A Codex placeholder must name the length of the text.
export function holdsText(screen: string, text: string, agent: PromptAgent, pasted: boolean): boolean {
  const box = inputBox(plainText(screen), agent);
  if (box === null || !MARK[agent].test(box)) return false;
  const content = squash(box).slice(1);
  if (content === squash(text)) return true;
  if (!pasted) return false;
  const codex = /^\[PastedContent(\d+)chars\]$/.exec(content);
  if (codex) return textLengths(text).includes(Number(codex[1]));
  const agy = agyPasteLength(screen, agent);
  if (agy !== null) return textLengths(text).includes(agy);
  return agent !== 'codex' && /^\[Pastedtext#\d+(?:\+\d+lines?)?\]$/.test(content);
}
// The text as Taskboard types it: one line, without terminal codes. Output of a command in a message can hold escape
// codes, carriage returns, tabs and ctrl+d. The agents change these on a paste: Antigravity showed 9463 characters for a
// text of 9450, and Claude Code "[Pasted text #4 +1 line]" for a text without a line end (tasks 130 and 279, 2026-12-12).
// Taskboard then did not know its own text and left it in the box.
const ESCAPES = /\x1b(?:\[[0-9;:?<=>]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\^_]|[()][A-Za-z0-9])/g;
export const oneLine = (text: string) => text.replace(ESCAPES, '').replace(/\r?\n|[\r\t]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const controls = (text: string) => text.match(/[\x00-\x1f\x7f-\x9f]/g)?.length || 0;
// True for a placeholder of a text that an older version typed with its control characters: see oneLine. A text without
// control characters never matches, so the paste of a person is not taken for it.
function oddPaste(content: string, n: number | null, texts: string[]): boolean {
  const lines = /^\[Pastedtext#\d+\+(\d+)lines?\]$/.exec(content);
  return texts.some(text => {
    const odd = controls(text); if (!odd) return false;
    if (n !== null) return Math.abs(n - [...text].length) <= odd;
    return !!lines && Number(lines[1]) === (text.match(/\r/g)?.length || 0);
  });
}
const textLengths = (text: string) => [[...text].length, text.length, Buffer.byteLength(text)];
// Antigravity 1.5.27 shows a long paste as "[Pasted text #1 4413 chars]", with the length (observed on 2026-12-09: a
// paste of 1,500 characters or more in a 120-column pane, and of 1,007 characters in task 70). Before this, Taskboard did
// not know this form: it took its own pasted message for other text, could not remove it, and the placeholder stayed in
// the box as a draft that blocked every later message. Returns the length, or null when the box holds anything else.
export function agyPasteLength(screen: string, agent: PromptAgent): number | null {
  if (agent !== 'antigravity') return null;
  const box = inputBox(plainText(screen), agent);
  if (box === null || !MARK[agent].test(box)) return null;
  const m = /^\[Pasted text #\d+ (\d+) chars\]$/.exec(box.replace(MARK[agent], '').replace(/\s+/g, ' ').trim());
  return m ? Number(m[1]) : null;
}

// Text that the screen shows in the box but that Taskboard cannot type back: a paste or image placeholder.
const PLACEHOLDER = /\[(?:Pasted text #\d+|Pasted Content \d+ chars|Image #\d+)[^\]]*\]/;
// The draft in the box as the person typed it: the rows of the box without the prompt mark and without the indent of
// two spaces that the agents put before the other rows, each row one line. Returns null when the box holds no draft
// that can be typed back (a placeholder, shell mode), and 'wrapped' when the row ends may not be line ends.
export function draftText(screen: string, agent: PromptAgent, cols: number): string | null | 'wrapped' {
  const rows = boxRows(plainText(screen), agent);
  if (!rows?.length) return null;
  const first = rows[0].replace(/^\s+/, '');
  if (!MARK[agent].test(first)) return null; // shell mode "!" or no mark
  // Antigravity scrolls a tall box and shows "↑ 5 more lines" in place of the hidden rows (observed in 1.5.27): the
  // screen does not hold the whole draft
  if (rows.some(r => /^(?:[❯>›]\s*)?[↑↓] \d+ more lines?\s*$/.test(r.trim()))) return null;
  // The agents wrap at word ends, so a wrapped row can end well before the edge: below WIDE_COLS every draft with more
  // than one row is read again in a wide window. There, only a row that reaches the edge can be wrapped.
  if ((rows.length > 1 && cols < WIDE_COLS) || rows.some(r => r.replace(/\s+$/, '').length >= cols - 2)) return 'wrapped';
  const lines = [first.replace(MARK[agent], '') /* the mark and the space after it */, ...rows.slice(1).map(r => r.startsWith('  ') ? r.slice(2) : r.replace(/^\s+/, ''))]
    .map(l => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const text = lines.join('\n');
  if (!text.trim() || PLACEHOLDER.test(text)) return null;
  return text;
}

export interface Size { cols: number; rows: number; clients: number }
export interface DeliverIO {
  tmux: (...args: string[]) => Promise<string>;
  capture: (session: string) => Promise<string>;
  paste: (session: string, text: string) => Promise<void>;
  wait: (ms: number) => Promise<void>;
  size: (session: string) => Promise<Size | null>;
  resize: (session: string, cols: number, rows: number) => Promise<void>;
  lastKeyAt: (session: string) => number;
  hold: (session: string) => () => void;
  saveDraft: (taskId: string | undefined, text: string) => string | null;
  now: () => number;
  // Antigravity sessions that Taskboard started with its $EDITOR (agy-editor.ts): runs one editor action with ctrl+g
  editor?: (t: Target, op: EditorOp, file: string) => Promise<boolean>;
  // a new file path in TASK_DIR/drafts/ for a draft that the editor writes
  draftFile?: (taskId: string | undefined) => string | null;
  // texts of messages that Taskboard started to type into this task (message-queue.json and failed-messages/)
  typedTexts?: (taskId: string | undefined) => string[];
  // marks of texts that Taskboard typed and that were not submitted or removed yet
  marks?: { read: (taskId: string) => Mark[]; write: (taskId: string, marks: Mark[]) => void };
}
export interface Mark { at: number; lengths: number[]; hash: string; pane: string; box?: string }
const hashOf = (text: string) => createHash('sha256').update(squash(text)).digest('hex');
const MAX_MARKS = 20;
const marksFile = (taskId: string) => join(store.taskDir(taskId), 'typed-texts.json');
const fileMarks = {
  read: (taskId: string): Mark[] => { try { return JSON.parse(readFileSync(marksFile(taskId), 'utf8')) as Mark[]; } catch { return []; } },
  write: (taskId: string, marks: Mark[]) => {
    if (!marks.length) return rmSync(marksFile(taskId), { force: true });
    mkdirSync(store.taskDir(taskId), { recursive: true });
    writeFileSync(marksFile(taskId), JSON.stringify(marks.slice(-MAX_MARKS)), { mode: 0o600 });
  },
};
async function readSize(session: string): Promise<Size | null> {
  try {
    const [cols, rows, clients] = (await tmux.tmux('display-message', '-p', '-t', '=' + session + ':', '#{window_width} #{window_height} #{session_attached}')).trim().split(' ').map(Number);
    return cols > 0 && rows > 0 ? { cols, rows, clients: clients || 0 } : null;
  } catch { return null; }
}
function saveDraft(taskId: string | undefined, text: string): string | null {
  if (!taskId) return null;
  try {
    const dir = join(store.taskDir(taskId), 'drafts'); mkdirSync(dir, { recursive: true });
    const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
    writeFileSync(path, text + '\n');
    return path;
  } catch { return null; }
}
function draftFile(taskId: string | undefined): string | null {
  if (!taskId) return null;
  try {
    const dir = join(store.taskDir(taskId), 'drafts'); mkdirSync(dir, { recursive: true });
    return join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${++draftCount}.md`);
  } catch { return null; }
}
let draftCount = 0;
const TYPED_DAYS = 7;
function typedTexts(taskId: string | undefined): string[] {
  if (!taskId) return [];
  const dir = store.taskDir(taskId), since = Date.now() - TYPED_DAYS * 86_400_000, out: string[] = [];
  const take = (q: { text?: unknown; prefix?: unknown; typingStartedAt?: unknown; state?: unknown }) => {
    if (typeof q?.text !== 'string' || typeof q.typingStartedAt !== 'string' || Date.parse(q.typingStartedAt) < since) return;
    const raw = q.text.replace(/\r?\n/g, ' ');
    // a delivered text can also have left copies of earlier tries, when it has control characters
    if (q.state === 'delivered' && !controls(raw)) return;
    for (const text of [raw, ...(typeof q.prefix === 'string' ? [`${q.prefix} ${raw}`] : [])]) out.push(text);
  };
  try { for (const q of JSON.parse(readFileSync(join(dir, 'message-queue.json'), 'utf8'))) take(q); } catch { /* no queue */ }
  try {
    for (const f of readdirSync(join(dir, 'failed-messages'))) if (f.endsWith('.json')) {
      try { take(JSON.parse(readFileSync(join(dir, 'failed-messages', f), 'utf8'))); } catch { /* a broken record */ }
    }
  } catch { /* no failed messages */ }
  return out;
}
// the screen with its colors (tmux capture-pane -e): type-command.ts boxState tells a draft from a dim hint by them
const realIO: DeliverIO = {
  tmux: tmux.tmux, capture: s => tmux.captureStyled(s), paste: (s, text) => tmux.paste(s, text, false), wait,
  size: readSize, resize: (s, cols, rows) => tmux.resizeWindow(s, cols, rows),
  lastKeyAt: terminalInput.lastKeyAt, hold: terminalInput.hold, saveDraft, now: Date.now,
  editor: async (t, op, file) => !!t.id && agyEditor.swap(store.taskDir(t.id), t.session, op, file, { tmux: tmux.tmux, wait, now: Date.now }),
  draftFile, typedTexts, marks: fileMarks,
};

export interface Delivered { submitted: boolean; warning?: string; draft?: 'kept' | 'warning' }
// agyEditor: an Antigravity session that Taskboard started with its $EDITOR (agents.ts launchInner)
export interface Target { session: string; agent: Agent; num: number; id?: string; agyEditor?: boolean }

export function textError(text: unknown): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'The text is empty. Nothing was typed and Enter was not pressed.';
  if (text.length > MAX_TEXT) return `The text is longer than ${MAX_TEXT} characters. Put it in a file and send the path.`;
  return null;
}

// Thrown when no text of the message stays in the box and Enter was not pressed, so the message can be typed later
// without harm. reason says why, for the sender and the dashboard. 'retry': Taskboard typed the message, it did not
// arrive whole or was not submitted, and Taskboard removed it again.
export class NotTyped extends Error {
  constructor(readonly reason: string, readonly state: BoxState | 'busy' | 'retry') { super(`${reason} Nothing was typed.`); }
}
export class DeliveryUnconfirmed extends Error {}
// Thrown when Taskboard typed a part or all of the message, did not press Enter, and could not remove the text at once.
// The agent did not get the message. The watcher (recoverText) removes Taskboard's own text when the box is quiet, and
// the caller keeps the message for one more typing try. A retry, so the queue makes a longer pause before the next one.
export class CleanupPending extends NotTyped {
  constructor(reason: string) { super(reason, 'retry'); this.message = reason; }
}
// Task 268: a person who scrolls back in a dashboard terminal puts the pane in tmux copy mode. Any key that Taskboard
// sends to the pane then ends copy mode (the bindings in scripts/tmux-settings.mjs cancel it and pass the key on), and
// "send-keys -X cancel" ends it at once, so the view jumps to the newest output. Observed on 2026-12-12: the queue of
// Antigravity #198 tried a message every 2 to 4 s (74 to 87 tries per message), and each try ended copy mode first,
// before it found that the box held a paste placeholder and typed nothing. So Taskboard sends no key and does not
// resize a pane while a person reads: copy mode with the view above the newest output or with a selection, and a
// client attached. Copy mode at the newest output with no selection hides nothing that a person reads, so Taskboard
// ends it right before its first key. Without a client nobody reads, and copy mode ends as before.
// Task 547: a selection alone counted as reading with no time limit. The copy-mode bindings (scripts/tmux-settings.mjs)
// keep the selection and copy mode after the mouse is released (copy-pipe-no-clear, already copied to the clipboard),
// so a click that moved a few pixels leaves a selection until the next click. Observed on 2026-12-22 in #198: copy mode,
// scroll_position 0, a selection of 2 cells, 1 client, and 3 messages waited 7 minutes with the reason "scrolled
// back". Now a selection at the newest output counts as reading only for SELECTION_IDLE_MS after the last key or mouse
// event of a client (#{session_activity}: tmux sets it on client input and on attach, not on pane output or send-keys).
// A view above the newest output still counts as reading with no time limit.
export const PANE_VIEW = '#{pane_mode}|#{scroll_position}|#{selection_present}|#{session_attached}|#{session_activity}';
export const SELECTION_IDLE_MS = 60_000;
// reading: a person reads; selection: the reason is a recent selection at the newest output (not a scrolled-back view)
export interface PaneView { copy: boolean; reading: boolean; selection: boolean }
export function paneView(text: string, now = Date.now()): PaneView {
  const [mode, scroll, selection, attached, activity] = text.trim().split('|');
  const copy = mode === 'copy-mode';
  const client = copy && Number(attached) > 0;
  const scrolled = client && Number(scroll) > 0;
  // an unknown time (an older tmux, or no field) counts as recent input: the message waits, as before
  const inputAt = Number(activity) * 1000;
  const recent = !(inputAt > 0) || now - inputAt < SELECTION_IDLE_MS;
  const selecting = client && !scrolled && selection === '1' && recent;
  return { copy, reading: scrolled || selecting, selection: selecting };
}
// Task 577: the #198 wait of 2026-12-22 left no record of the tmux values, so its cause could only be inferred. Now the
// server log gets the values and the attached clients (with their sizes) when a message waits for a view, at most once
// in VIEW_LOG_MS for each session.
const VIEW_LOG_MS = 10 * 60_000;
const viewLogged = new Map<string, number>();
const readView = async (io: Pick<DeliverIO, 'tmux' | 'now'>, session: string) => {
  const text = await io.tmux('display-message', '-p', '-t', '=' + session + ':', PANE_VIEW);
  const view = paneView(text, io.now());
  if (view.reading && io.now() - (viewLogged.get(session) ?? -Infinity) >= VIEW_LOG_MS) {
    viewLogged.set(session, io.now());
    const clients = await io.tmux('list-clients', '-t', '=' + session, '-F', '#{client_tty} #{client_width}x#{client_height} activity #{client_activity}').catch(() => '');
    console.log(`${new Date(io.now()).toISOString()} ${session}: a message waits for the terminal view. ${PANE_VIEW} = ${text.trim()}; clients: ${clients.trim().split('\n').filter(Boolean).join(', ') || 'none'}`);
  }
  return view;
};
export const readingReason = (num: number, view?: PaneView) => view?.selection
  ? `A person selected text in the terminal of #${num}. Taskboard sends no key until the selection ends ("Back to live" or a click), or until ${SELECTION_IDLE_MS / 1000} s pass with no key or click in the terminal.`
  : `A person reads older output in the terminal of #${num} (scrolled back). Taskboard sends no key until the view is back at the newest output ("Back to live").`;
// the view that made the last leaveCopyMode of each session return false, for the reason text
const lastReading = new Map<string, PaneView>();
// Ends copy mode before Taskboard's keys. False, with no key sent, when a person reads older output in the pane.
async function leaveCopyMode(io: Pick<DeliverIO, 'tmux' | 'now'>, session: string): Promise<boolean> {
  const view = await readView(io, session);
  if (view.reading) { lastReading.set(session, view); return false; }
  if (view.copy) await io.tmux('send-keys', '-X', '-t', '=' + session + ':', 'cancel');
  return true;
}

// Why a screen does not take a message now, or null when its input box is empty.
export function notReadyReason(screen: string, agent: PromptAgent, name: string, num: number): NotTyped | null {
  const state = boxState(screen, agent);
  if (state === 'empty') return null;
  return new NotTyped(
    state === 'question' ? `${name} in #${num} asks a question or shows a dialog in its terminal.`
      : state === 'draft' ? `The input box of ${name} in #${num} holds a draft. Taskboard types the message when nobody has typed in the box for 3 s, and puts the draft back after it.`
      : `${name} in #${num} does not show its input box.`, state);
}

// What the box of each session showed at the last screen read, and since when. A draft is moved only after it stayed
// the same for DRAFT_QUIET_MS, which also covers keys typed from a terminal outside the dashboard.
const seenBox = new Map<string, { box: string; since: number }>();
export function noteBox(session: string, screen: string, agent: PromptAgent, now = Date.now()) {
  const box = inputBox(plainText(screen), agent) ?? '';
  const s = seenBox.get(session);
  if (!s || s.box !== box) seenBox.set(session, { box, since: now });
}
// True when the box text stayed the same, and no dashboard terminal sent a key, for DRAFT_QUIET_MS.
export function draftQuiet(session: string, screen: string, agent: PromptAgent, io: Pick<DeliverIO, 'lastKeyAt' | 'now'> = realIO): boolean {
  const now = io.now();
  noteBox(session, screen, agent, now);
  const s = seenBox.get(session)!;
  return now - s.since >= DRAFT_QUIET_MS && now - io.lastKeyAt(session) >= DRAFT_QUIET_MS;
}

// Waits until two screen reads in a row are the same (the agent finished drawing after a resize), at most `ms`.
async function settled(io: DeliverIO, session: string, ms = 2500): Promise<string> {
  let last = await io.capture(session);
  for (let waited = 0; waited < ms; waited += 200) {
    await io.wait(200);
    const next = await io.capture(session);
    if (next === last) return next;
    last = next;
  }
  return last;
}
// Task 536: an agent can keep its old screen for a time after a resize and draw its box later. Observed on 2026-12-21
// in Antigravity 1.6.1 (task 198, a long conversation, 68x27 to 200x50): the screen stayed the same, without the box,
// for about 1.5 s, then the box came back. settled() saw two equal reads and returned at once, the box check found no
// box, and Taskboard typed nothing. Every try did the same for 3 hours, so a task whose turn had ended got no message.
// So when the box showed before the resize, Taskboard waits until it shows again, at most REDRAW_MS.
// Task 539: this fix (commit 2b9c9f4) was released from its branch on 2026-12-21 06:53 UTC but was not merged to
// master. The release of master at 15:31 UTC removed it, and task 198 again got no message. Test:
// tests/resize-redraw.test.ts, with the real screens of task 198 in tests/fixtures/screens.
export const REDRAW_MS = 6000;
async function redrawn(io: DeliverIO, session: string, agent: PromptAgent): Promise<string> {
  let screen = await settled(io, session);
  for (let waited = 0; boxState(screen, agent) === 'no-box' && waited < REDRAW_MS; waited += 250) {
    await io.wait(250);
    screen = await io.capture(session);
  }
  return screen;
}
// Gives a small pane a usable size. Returns the function that gives a watched pane its size back. A pane that no
// terminal shows keeps the new size: nobody sees it, and the next check of the queue reads the same screen.
export async function usableSize(io: DeliverIO, session: string, agent?: PromptAgent): Promise<() => Promise<void>> {
  const size = await io.size(session);
  if (!size || (size.cols >= MIN_COLS && size.rows >= MIN_ROWS)) return async () => {};
  const cols = Math.max(size.cols, USABLE_COLS), rows = Math.max(size.rows, USABLE_ROWS);
  const boxBefore = !!agent && boxState(await io.capture(session), agent) !== 'no-box';
  await io.resize(session, cols, rows);
  if (boxBefore && boxState(await redrawn(io, session, agent!), agent!) === 'no-box') {
    // Task 539: the box showed at the old size and not within REDRAW_MS at the new size. Give the pane its old size
    // back and type there when the box shows again. A message that waits for ever is worse than a narrow box.
    await io.resize(session, size.cols, size.rows);
    await redrawn(io, session, agent!);
    return async () => {};
  }
  if (!boxBefore) await settled(io, session);
  if (!size.clients) return async () => {};
  return async () => {
    // a viewer that changed the size in the meantime keeps its own size
    const now = await io.size(session);
    if (now && now.cols === cols && now.rows === rows) await io.resize(session, size.cols, size.rows);
  };
}

// The 2 s loop of message-queue.ts reads the screen before it types: a small pane that no terminal shows gets a usable
// size first, so the check can find the box. A pane that a terminal shows is resized only while a message is typed.
export async function fitUnwatched(session: string, io: DeliverIO = realIO) {
  const size = await io.size(session);
  if (size && !size.clients && (size.cols < MIN_COLS || size.rows < MIN_ROWS)) await io.resize(session, Math.max(size.cols, USABLE_COLS), Math.max(size.rows, USABLE_ROWS));
}

// Empties a box that holds only text, with End, then Delete and Backspace keys. False when the box is not empty after.
async function clearBox(io: DeliverIO, t: Target, agent: PromptAgent, chars: number, allowed?: (screen: string) => boolean): Promise<boolean> {
  const target = '=' + t.session + ':';
  const n = String(Math.min(chars + 20, 20_000));
  if (!await leaveCopyMode(io, t.session)) return false;
  for (let i = 0; i < Math.max(3, Math.ceil(chars / 20_000) + 1); i++) {
    const screen = await io.capture(t.session);
    const state = boxState(screen, agent, !!allowed && allowed(screen));
    if (state === 'empty') return true;
    if (state !== 'draft') return false; // a question or dialog would take the keys as answers
    if (allowed && !allowed(screen)) return false;
    await io.tmux('send-keys', '-t', target, 'End');
    await io.tmux('send-keys', '-t', target, '-N', n, 'DC');
    await io.tmux('send-keys', '-t', target, '-N', n, 'BSpace');
    await io.wait(300);
  }
  return boxState(await io.capture(t.session), agent) === 'empty';
}

// Types the text into an empty box and presses Enter. On a failure after typing, removes the typed text when the box
// shows only text, and throws NotTyped 'retry'; otherwise throws an Error that says that a part may be in the box.
// before: what the box held before Taskboard set the draft aside. Claude Code puts a stashed draft back right after Enter.
async function typeMessage(io: DeliverIO, t: Target, text: string, agent: PromptAgent, before?: string): Promise<Delivered> {
  const name = agentName(t.agent), target = '=' + t.session + ':';
  const keyAt = io.lastKeyAt(t.session);
  const entry: recovery.Recovery = { text, session: t.session,
    pane: (await io.tmux('display-message', '-p', '-t', target, '#{pane_id}:#{pane_pid}')).trim(),
    keyAt, at: io.now(), reason: 'Taskboard has not confirmed submission.', attempts: 0 };
  if (t.id) recovery.write(t.id, entry);
  const hash = hashOf(text);
  const mark = (box?: string) => { if (t.id && io.marks) io.marks.write(t.id, [...io.marks.read(t.id).filter(m => m.hash !== hash), { at: io.now(), lengths: textLengths(text), hash, pane: entry.pane, ...(box ? { box } : {}) }]); };
  const unmark = () => { if (t.id && io.marks) io.marks.write(t.id, io.marks.read(t.id).filter(m => m.hash !== hash)); };
  let stashed = false; // Claude Code held a stashed draft when Taskboard pressed Enter
  // Clear only our own text. A changed draft or a question must receive no keys.
  const ours = (screen: string) => {
    if (io.lastKeyAt(t.session) !== keyAt) return false;
    const box = inputBox(plainText(screen), agent);
    if (!box || !MARK[agent].test(box)) return false;
    if (holdsText(screen, text, agent, text.length > TYPE_MAX))
      return !entry.box || squash(box) === entry.box;
    const content = squash(box).slice(1);
    return !!content && squash(text).startsWith(content);
  };
  const stateOf = (screen: string) => boxState(screen, agent, holdsText(screen, text, agent, text.length > TYPE_MAX));
  const asks = (screen: string) => stateOf(screen) === 'question';
  const question = `${name} in #${t.num} asks a question or shows a dialog in its terminal. Answer it there, then send again.`;
  const partly = `Enter was not pressed. The input box of #${t.num} may hold a part of the text. Taskboard removes it when the box is quiet.`;
  const removeAndRetry = async (why: string, enterPressed = false): Promise<never> => {
    if (await clearBox(io, t, agent, [...text].length + 10, ours)) {
      unmark();
      if (t.id) recovery.write(t.id, undefined);
      throw new NotTyped(`${why} Taskboard removed the text from the box and tries again.`, 'retry');
    }
    throw new Error(`${why} ${enterPressed ? 'The message may still be in the input box. Check the terminal before sending again.' : partly}`);
  };
  let wrote = false;
  try {
    const pasted = text.length > TYPE_MAX;
    const ready = await io.capture(t.session);
    const refused = notReadyReason(ready, agent, name, t.num);
    if (refused || io.lastKeyAt(t.session) !== keyAt) {
      if (t.id) recovery.write(t.id, undefined);
      throw refused || new NotTyped('A person typed before delivery started.', 'busy');
    }
    if (!await leaveCopyMode(io, t.session)) { if (t.id) recovery.write(t.id, undefined); throw new NotTyped(readingReason(t.num, lastReading.get(t.session)), 'busy'); }
    wrote = true;
    mark();
    if (pasted) await io.paste(t.session, text);
    else await io.tmux('send-keys', '-t', target, '-l', text);
    let arrived = false, screen = '';
    for (let i = 0; i < 60 && !arrived; i++) {
      await io.wait(i ? 250 : 300);
      screen = await io.capture(t.session);
      if (asks(screen)) throw new Error(`${question} ${partly}`);
      arrived = holdsText(screen, text, agent, pasted);
      if (arrived) {
        entry.box = squash(inputBox(plainText(screen), agent)!);
        mark(entry.box);
        if (t.id) recovery.write(t.id, entry);
      }
    }
    if (!arrived) return await removeAndRetry(`The text did not arrive whole in the input box of ${name} in #${t.num} within 15 s.`);
    // Codex takes an Enter that comes right after fast input as a part of that input
    await io.wait(400);
    screen = await io.capture(t.session);
    if (asks(screen)) throw new Error(`${question} ${partly}`);
    if (io.lastKeyAt(t.session) !== keyAt) throw new Error(`A dashboard terminal sent a key while Taskboard typed the message. ${partly}`);
    if (!holdsText(screen, text, agent, pasted)) return await removeAndRetry(`The input box of ${name} in #${t.num} changed before Enter.`);
    const enteredBox = squash(inputBox(plainText(screen), agent)!);
    const unchanged = (screen: string) => holdsText(screen, text, agent, pasted) && squash(inputBox(plainText(screen), agent)!) === enteredBox;
    entry.box = enteredBox;
    entry.entered = true;
    stashed = draftStashed(screen, agent);
    if (t.id) recovery.write(t.id, entry);
    await io.tmux('send-keys', '-t', target, 'Enter');
    const unconfirmed = () => new Error(`Taskboard could not confirm that the message to ${name} in #${t.num} was submitted. Enter was pressed. Check the terminal before sending again.`);
    // A redraw can hide the box without submitting the message. Only an empty box confirms submission.
    // A question or changed text stops delivery without clearing text or sending more keys.
    const submitted = (screen: string): boolean => {
      if (io.lastKeyAt(t.session) !== keyAt) throw unconfirmed();
      // Claude Code submitted the message and put the stashed draft back in the same redraw
      if (stashed && !draftStashed(screen, agent)) {
        const box = squash(inputBox(plainText(screen), agent) || '');
        if (box && box !== enteredBox && (before ? box === before : box.length > 1)) return true;
      }
      const state = stateOf(screen);
      if (state === 'question') throw unconfirmed();
      if (state === 'no-box') return false;
      if (state === 'empty' && !holdsText(screen, text, agent, pasted)) return true;
      // A redraw can show an earlier message. Wait without keys until the current input returns.
      if (!unchanged(screen)) return false;
      return false;
    };
    let retries = 0, unchangedSince: number | undefined = io.now();
    for (let i = 0; i < ENTER_CHECKS; i++) {
      await io.wait(ENTER_CHECK_MS);
      screen = await io.capture(t.session);
      if (submitted(screen)) { unmark(); if (t.id) recovery.write(t.id, { ...entry, confirmed: true }); return { submitted: true }; }
      if (!unchanged(screen)) { unchangedSince = undefined; continue; }
      unchangedSince ??= io.now();
      if (retries >= MAX_ENTER_RETRIES || io.now() - unchangedSince < ENTER_RETRY_MS) continue;
      // Keep three seconds of checks after a retry before the existing cleanup can remove the message.
      if (i + ENTER_RETRY_MS / ENTER_CHECK_MS >= ENTER_CHECKS) continue;
      // Read again just before the retry. A question can replace the box while the message waits.
      screen = await io.capture(t.session);
      if (submitted(screen)) { unmark(); if (t.id) recovery.write(t.id, { ...entry, confirmed: true }); return { submitted: true }; }
      if (!unchanged(screen)) { unchangedSince = undefined; continue; }
      retries++;
      await io.tmux('send-keys', '-t', target, 'Enter');
      if (t.id) store.appendLog(t.id, {
        did: `Enter retry ${retries} of ${MAX_ENTER_RETRIES}: the message remained in the input box of ${name} for ${ENTER_RETRY_MS / 1000} s. Taskboard sent Enter again.`,
        next: 'Check whether the input box becomes empty.',
      });
      unchangedSince = io.now();
    }
    if (!unchanged(screen)) throw unconfirmed();
    return await removeAndRetry(`Enter was pressed, but the text was still in the input box of ${name} in #${t.num} after 9 s.`, true);
  } catch (error) {
    if (error instanceof NotTyped) throw error;
    if (!wrote) { if (t.id) recovery.write(t.id, undefined); throw error; }
    const reason = error instanceof Error ? error.message : String(error);
    const cleared = await clearBox(io, t, agent, [...text].length + 10, ours).catch(() => false);
    if (cleared) unmark();
    if (!entry.entered) {
      // Enter was not pressed, so the agent did not get the message: it can be typed again without a duplicate.
      const why = reason.replace(` ${partly}`, '');
      if (cleared) {
        if (t.id) recovery.write(t.id, undefined);
        throw new NotTyped(`${why} Taskboard removed its text from the box and tries again.`, 'retry');
      }
      const wait = `${why} Enter was not pressed. Taskboard removes its own text when the input box of #${t.num} shows only that text and nobody typed for 3 s, then types the message again.`;
      if (t.id) recovery.write(t.id, { ...entry, entered: false, reason: wait });
      throw new CleanupPending(wait);
    }
    if (cleared) {
      if (t.id) recovery.write(t.id, undefined);
      // An uncertain Enter can already have submitted the message. Never type it again automatically.
      throw new DeliveryUnconfirmed(`${reason} Taskboard removed its remaining text. Submission is unknown.`);
    }
    if (t.id) recovery.write(t.id, { ...entry, reason: `${reason} Cleanup waits for a safe input box.` });
    throw new DeliveryUnconfirmed(`${reason} Cleanup waits for a safe input box. Taskboard recorded the text for its watcher.`);
  }
}

// The queue watcher calls this after delivery ends. No hook or new message may bypass unfinished cleanup.
// Results: 'submitted' (a watcher Enter submitted the message), 'cleared' (the watcher removed unsubmitted text after
// its retries). For a record with entered false (Taskboard never pressed Enter): 'retype' (the watcher removed
// Taskboard's own text, so the agent did not get the message and it can be typed again), 'emptied' (the box became
// empty and no dashboard key reached the pane: the caller checks the transcript before it types again), 'unknown' (the
// box became empty after a key: a person may have submitted or deleted the text), 'mixed' (the box holds other text
// with or instead of Taskboard's text, and Taskboard does not change it).
// For a record with Enter pressed: 'unconfirmed' (the text is not in the box any more and nothing shows whether the agent
// got it: the caller checks the transcript). Every record ends: a wait needs a question, a hidden box, a person who
// reads or types, or keys that Taskboard sent less than 3 s ago.
export type Recovered = 'submitted' | 'cleared' | 'retype' | 'emptied' | 'unknown' | 'mixed' | 'unconfirmed';
export async function recoverText(t: Target, io: DeliverIO = realIO): Promise<Recovered | void> {
  if (!t.id || recovery.active.has(t.id)) return;
  const entry = recovery.read(t.id);
  if (!entry) return;
  const agent = t.agent as PromptAgent;
  if (io.now() - entry.at >= 5 * 60_000) entry.cleanupOnly = true;
  const save = (reason: string) => recovery.write(t.id!, { ...entry, reason });
  // The record ends. The mark of the text ends with it, except when the text is still in the box.
  const end = (left = false) => {
    recovery.write(t.id!, undefined);
    if (!left && io.marks) io.marks.write(t.id!, io.marks.read(t.id!).filter(m => m.hash !== hashOf(entry.text)));
  };
  const pane = (await io.tmux('display-message', '-p', '-t', '=' + t.session + ':', '#{pane_id}:#{pane_pid}')).trim();
  const view = await readView(io, t.session);
  if (view.reading) { save(`Cleanup waits: ${readingReason(t.num, view)}`); return; }
  const screen = await io.capture(t.session);
  // The box shows only text that Taskboard typed: the whole message (or its paste placeholder), or the start of it.
  const ours = (s: string) => {
    if (holdsText(s, entry.text, agent, entry.text.length > TYPE_MAX)) return !entry.box || squash(inputBox(plainText(s), agent) || '') === entry.box;
    const box = inputBox(plainText(s), agent);
    const content = box && MARK[agent].test(box) ? squash(box).slice(1) : '';
    return !!content && squash(entry.text).startsWith(content);
  };
  // A key that reached the pane after the record does not prove that a person changed the box (task 26: a focus report
  // from a click on the dashboard counted as a key, and cleanup waited for hours). When the box still shows only
  // Taskboard's text, and the box and the keys were quiet for DRAFT_QUIET_MS, the text is Taskboard's: the key time
  // of now becomes the new base. A person who typed into the box changed it, so their text is never taken for ours.
  const keyed = io.lastKeyAt(t.session) !== entry.keyAt;
  const quiet = draftQuiet(t.session, screen, agent, io);
  if (keyed && quiet && entry.session === t.session && entry.pane === pane && ours(screen)) {
    entry.keyAt = io.lastKeyAt(t.session);
    recovery.write(t.id, entry);
  }
  const state = boxState(screen, agent, io.lastKeyAt(t.session) === entry.keyAt &&
    holdsText(screen, entry.text, agent, entry.text.length > TYPE_MAX));
  // a new agent process has a new input box: the old text is gone
  if (entry.session !== t.session || entry.pane !== pane) {
    end();
    return entry.confirmed ? undefined : entry.entered === false ? 'retype' : 'unconfirmed';
  }
  if (state === 'empty' && entry.entered === false) {
    end();
    return entry.confirmed ? undefined : keyed ? 'unknown' : 'emptied';
  }
  if (state === 'empty') {
    if (!entry.confirmed || entry.cleanupOnly || io.now() - entry.at >= 60_000) end();
    if (entry.confirmed) return;
    return entry.attempts && !entry.cleanupOnly && io.lastKeyAt(t.session) === entry.keyAt ? 'submitted' : 'unconfirmed';
  }
  if (state === 'question' || state === 'no-box') { save(`Cleanup waits: ${state === 'question' ? 'the agent shows a question or dialog' : 'the input box is hidden'}.`); return; }
  if (entry.entered === false) {
    // Enter was never pressed: remove only Taskboard's text, and never press Enter here. The queue types it again.
    if (!quiet) { save('Cleanup waits: a person typed or the input box changed.'); return; }
    const mine = (s: string) => io.lastKeyAt(t.session) === entry.keyAt && ours(s);
    if (mine(screen)) {
      if (await clearBox(io, t, agent, [...entry.text].length + 10, mine)) { end(); return entry.confirmed ? undefined : 'retype'; }
      // after 5 minutes the record ends; the mark stays, so the next delivery removes the text or types around it
      if (entry.cleanupOnly) { end(true); return entry.confirmed ? undefined : 'mixed'; }
      save('Cleanup waits: Taskboard could not empty the input box.'); return;
    }
    // Other text is in the box, and nobody changed it for 3 s. Taskboard cannot remove only its own part. The record
    // ends, so it blocks no later message: the box text counts as a draft (saved and put back around each message).
    end();
    return entry.confirmed ? undefined : 'mixed';
  }
  if (!quiet) { save('Cleanup waits: a person typed or the input box changed.'); return; }
  if (io.lastKeyAt(t.session) !== entry.keyAt) {
    // the box was quiet for 3 s and does not hold Taskboard's text: what it holds is a person's draft
    end();
    return entry.confirmed ? undefined : 'unconfirmed';
  }
  const same = (s: string) => io.lastKeyAt(t.session) === entry.keyAt &&
    holdsText(s, entry.text, agent, entry.text.length > TYPE_MAX) &&
    (entry.box ? squash(inputBox(plainText(s), agent) || '') === entry.box :
      squash(inputBox(plainText(s), agent) || '').slice(1) === squash(entry.text));
  if (!same(screen)) {
    const partial = (s: string) => {
      const box = inputBox(plainText(s), agent);
      const content = box && MARK[agent].test(box) ? squash(box).slice(1) : '';
      return io.lastKeyAt(t.session) === entry.keyAt && !!content && squash(entry.text).startsWith(content);
    };
    if (!entry.confirmed && partial(screen) && await clearBox(io, t, agent, entry.text.length, partial)) {
      end(); return 'cleared';
    }
    end();
    return entry.confirmed ? undefined : 'unconfirmed';
  }
  if (entry.attemptedAt && io.now() - entry.attemptedAt < ENTER_RETRY_MS) return;
  if (entry.attempts >= 2 || entry.cleanupOnly) {
    // When the keys do not empty the box, the mark of the text stays, and the next delivery tries again.
    end(!await clearBox(io, t, agent, [...entry.text].length + 10, same));
    return entry.confirmed ? undefined : 'cleared';
  }
  // Read again immediately before Enter. A message is never an answer to a question.
  const last = await io.capture(t.session);
  if (!same(last) || boxState(last, agent, true) !== 'draft') return;
  recovery.write(t.id, { ...entry, confirmed: false, attempts: entry.attempts + 1, attemptedAt: io.now(),
    reason: `Watcher Enter retry ${entry.attempts + 1} of 2. Submission is not confirmed.` });
  if (!await leaveCopyMode(io, t.session)) { save(`Cleanup waits: ${readingReason(t.num, lastReading.get(t.session))}`); return; }
  await io.tmux('send-keys', '-t', '=' + t.session + ':', 'Enter');
}

// Types the draft back into the empty box, without Enter, and checks that the box shows it.
async function putDraftBack(io: DeliverIO, t: Target, agent: PromptAgent, draft: string): Promise<boolean> {
  let state: BoxState = 'no-box';
  // the agent may show a question right after the message (a permission prompt): keys would answer it
  for (let i = 0; i < 20; i++) { state = boxState(await io.capture(t.session), agent); if (state === 'empty') break; await io.wait(250); }
  if (state !== 'empty' || !await leaveCopyMode(io, t.session)) return false;
  const pasted = draft.includes('\n') || draft.length > TYPE_MAX;
  if (pasted) await io.paste(t.session, draft);
  else await io.tmux('send-keys', '-t', '=' + t.session + ':', '-l', draft);
  for (let i = 0; i < 20; i++) {
    await io.wait(250);
    if (holdsText(await io.capture(t.session), draft, agent, pasted)) return true;
  }
  return false;
}

// Moves the draft out of the box, types the message, and puts the draft back. The caller made sure the draft is quiet.
async function aroundDraft(io: DeliverIO, t: Target, text: string, agent: PromptAgent, screen: string): Promise<Delivered> {
  const name = agentName(t.agent);
  const release = io.hold(t.session);
  try {
    const size = await io.size(t.session);
    let draft = draftText(screen, agent, size?.cols || 80);
    if (draft === 'wrapped' && size) {
      // a wide window shows each line of the draft on one row
      await io.resize(t.session, WIDE_COLS, size.rows);
      const wide = await settled(io, t.session);
      const now = await io.size(t.session);
      draft = draftText(wide, agent, now?.cols || size.cols);
      if (now && now.cols === WIDE_COLS) await io.resize(t.session, size.cols, size.rows);
      await settled(io, t.session);
    }
    if (draft === null || draft === 'wrapped')
      throw new NotTyped(`The input box of ${name} in #${t.num} holds text that Taskboard cannot type back exactly (a pasted block, an image, a shell command, or a line longer than ${WIDE_COLS - 2} characters). The text stays in the box. Taskboard tries again, and a hook of the agent can deliver the message without the box.`, 'draft');
    // the box must still show the same text: the screen was read before the hold started
    if (squash(inputBox(plainText(await io.capture(t.session)), agent) || '') !== squash(inputBox(plainText(screen), agent) || ''))
      throw new NotTyped(`The input box of ${name} in #${t.num} changed while Taskboard read the draft.`, 'draft');
    const file = io.saveDraft(t.id, draft);
    const kept = file ? ` It is saved in ${file}.` : '';
    if (!await clearBox(io, t, agent, [...draft].length + draft.split('\n').length)) {
      const back = await putDraftBack(io, t, agent, draft).catch(() => false);
      throw new Error(`Taskboard could not empty the input box of ${name} in #${t.num} to type the message. ${back ? 'The draft is back in the box.' : 'The box may not show the draft as it was.'}${kept}`);
    }
    let result: Delivered | undefined, failure: unknown;
    try { result = await typeMessage(io, t, text, agent); } catch (e) { failure = e; }
    // after a failure that left text in the box, the draft cannot go back without mixing with it
    // Claude Code held an older stashed draft, and the submit put it in the box: stash it again before this draft returns
    if (!failure && draftStashed(screen, agent)) {
      const s = await boxBecomes(io, t, agent, x => !draftStashed(x, agent) && boxState(x, agent) === 'draft');
      if (s && await leaveCopyMode(io, t.session)) await io.tmux('send-keys', '-t', '=' + t.session + ':', 'C-s');
    }
    const back = failure && (!(failure instanceof NotTyped) || failure instanceof CleanupPending) ? false : await putDraftBack(io, t, agent, draft).catch(() => false);
    const warning = back ? undefined : `Taskboard took a draft out of the input box of ${name} in #${t.num} to type a message, and could not put it back as it was.${kept || ' Taskboard could not save it.'}`;
    if (failure) {
      if (warning && failure instanceof Error) failure.message += ` ${warning}`;
      throw failure;
    }
    return { ...result!, draft: back ? 'kept' : 'warning', ...(warning ? { warning } : {}) };
  } finally { release(); }
}

// Waits until the box shows `want` (at most 5 s). The agent redraws the box after the editor ends.
async function boxBecomes(io: DeliverIO, t: Target, agent: PromptAgent, want: (screen: string) => boolean): Promise<string | null> {
  for (let i = 0; i < 20; i++) { const s = await io.capture(t.session); if (want(s)) return s; await io.wait(250); }
  return null;
}
const shellBox = (screen: string, agent: PromptAgent) => {
  const box = inputBox(plainText(screen), agent);
  return box !== null && /^!(?:\s|$)/.test(box);
};
// Antigravity started with Taskboard's $EDITOR (agy-editor.ts): the editor script takes the whole draft out of the box
// into TASK_DIR/drafts/, Taskboard types the message, and the script puts the draft back. Then a third ctrl+g reads
// the box again, and the bytes must be the same as the saved draft. Shell mode ("!") is left with Backspace and
// entered again with "!" before the draft goes back.
async function aroundDraftByEditor(io: DeliverIO, t: Target, text: string, agent: PromptAgent, screen: string): Promise<Delivered> {
  const name = agentName(t.agent);
  const release = io.hold(t.session);
  try {
    const file = io.draftFile?.(t.id), check = io.draftFile?.(t.id);
    if (!file || !check || !io.editor) throw new NotTyped(`Taskboard cannot save the draft of #${t.num}. The message waits until the person sends or clears that text.`, 'draft');
    if (squash(inputBox(plainText(await io.capture(t.session)), agent) || '') !== squash(inputBox(plainText(screen), agent) || ''))
      throw new NotTyped(`The input box of ${name} in #${t.num} changed while Taskboard read the draft.`, 'draft');
    const shell = shellBox(screen, agent);
    if (!await io.editor(t, 'take', file))
      throw new NotTyped(`${name} in #${t.num} did not run Taskboard's editor (ctrl+g), so Taskboard did not move the draft. The text stays in the box. Taskboard tries again, and a hook of the agent can deliver the message without the box.`, 'draft');
    const kept = ` It is saved in ${file}.`;
    const putBack = async (): Promise<boolean> => {
      const draft = readFileSync(file, 'utf8');
      if (!draft.length) return true;
      if (!await boxBecomes(io, t, agent, s => boxState(s, agent) === 'empty')) return false;
      if (shell) {
        await io.tmux('send-keys', '-t', '=' + t.session + ':', '-l', '!');
        if (!await boxBecomes(io, t, agent, s => shellBox(s, agent))) return false;
      }
      if (!await io.editor!(t, 'put', file) || !await io.editor!(t, 'read', check)) return false;
      return readFileSync(check, 'utf8').replace(/\s+$/, '') === draft.replace(/\s+$/, '');
    };
    // the box is empty now; an empty shell box shows only "!", and Backspace leaves shell mode
    let emptied = await boxBecomes(io, t, agent, s => boxState(s, agent) === 'empty' || (shell && squash(inputBox(plainText(s), agent) || '') === '!'));
    if (emptied && shell && boxState(emptied, agent) !== 'empty') {
      await io.tmux('send-keys', '-t', '=' + t.session + ':', 'BSpace');
      emptied = await boxBecomes(io, t, agent, s => boxState(s, agent) === 'empty');
    }
    if (!emptied) {
      // put whatever the editor took back: the editor replaces the whole box, so nothing is doubled
      const back = await io.editor(t, 'put', file).catch(() => false);
      throw new Error(`Taskboard could not empty the input box of ${name} in #${t.num} to type the message. ${back ? 'The draft is back in the box.' : 'The box may not show the draft as it was.'}${kept}`);
    }
    let result: Delivered | undefined, failure: unknown;
    try { result = await typeMessage(io, t, text, agent); } catch (e) { failure = e; }
    const back = failure && (!(failure instanceof NotTyped) || failure instanceof CleanupPending) ? false : await putBack().catch(() => false);
    const warning = back ? undefined : `Taskboard took a draft out of the input box of ${name} in #${t.num} to type a message, and could not put it back as it was.${kept}`;
    if (failure) {
      if (warning && failure instanceof Error) failure.message += ` ${warning}`;
      throw failure;
    }
    return { ...result!, draft: back ? 'kept' : 'warning', ...(warning ? { warning } : {}) };
  } finally { release(); }
}

// Text that Taskboard itself left in the box: an earlier try typed or pasted a message and could not remove it. The box
// counts as Taskboard's when it holds only
// - the box text that a mark of this agent process recorded (also "[Pasted text #5]", whose number is used once), or
// - the whole text of a marked message, or
// - a placeholder with the length of a marked message, or of a message in the queue files that was typed and not
//   delivered in the last 7 days (texts from before the marks existed).
// Taskboard removes it and logs it. Returns true when the box is empty after that.
export async function removeOwnText(io: DeliverIO, t: Target, agent: PromptAgent, screen: string): Promise<boolean> {
  const box = inputBox(plainText(screen), agent);
  if (!box || !MARK[agent].test(box) || attachedMedia(screen, agent)) return false;
  const whole = squash(box), content = whole.slice(1);
  if (!content) return false;
  const pane = (await io.tmux('display-message', '-p', '-t', '=' + t.session + ':', '#{pane_id}:#{pane_pid}')).trim();
  const marks = (t.id && io.marks?.read(t.id) || []).filter(m => m.pane === pane);
  const codex = /^\[PastedContent(\d+)chars\]$/.exec(content);
  const n = codex ? Number(codex[1]) : agyPasteLength(screen, agent);
  const hash = hashOf(content);
  const texts = io.typedTexts?.(t.id) || [];
  const own = marks.find(m => m.box === whole || m.hash === hash || (n !== null && m.lengths.includes(n)));
  if (!own && !(n !== null && texts.some(text => textLengths(text).includes(n))) && !oddPaste(content, n, texts)) return false;
  const keyBefore = io.lastKeyAt(t.session);
  const same = (s: string) => io.lastKeyAt(t.session) === keyBefore && (squash(inputBox(plainText(s), agent) || '') === whole);
  // one Backspace removes a placeholder; text needs one key for each character
  if (!await clearBox(io, t, agent, content.startsWith('[Pasted') ? 10 : [...box].length + 10, same)) return false;
  if (t.id && own && io.marks) io.marks.write(t.id, io.marks.read(t.id).filter(m => m.hash !== own.hash));
  if (t.id) store.appendLog(t.id, {
    did: `Removed ${n !== null ? `"[Pasted text ${n} chars]"` : 'unsent text'} from the input box of ${agentName(t.agent)}. It was an earlier message from Taskboard that was typed and not submitted.`,
    next: 'Type the waiting message.',
  });
  return true;
}

// Removes Taskboard's own leftover from a quiet box when no message waits, so it does not stay there until the next one.
// The first call notes the box; a later call acts when nothing changed. Text of a person stays (removeOwnText).
export async function cleanLeftover(t: Target, io: DeliverIO = realIO): Promise<boolean> {
  const agent = t.agent as PromptAgent;
  if (!t.id || recovery.active.has(t.id) || recovery.read(t.id)) return false;
  const screen = await io.capture(t.session);
  if (boxState(screen, agent) !== 'draft' || !draftQuiet(t.session, screen, agent, io)) return false;
  if ((await readView(io, t.session)).reading) return false;
  return removeOwnText(io, t, agent, screen);
}

// Claude Code and Codex set a draft aside themselves (see the note of task 287 at the top). Returns null when the agent
// did not set the draft aside; the box then still holds it. The caller made sure the draft is quiet.
async function aroundDraftByAgent(io: DeliverIO, t: Target, text: string, agent: PromptAgent, screen: string): Promise<Delivered | null> {
  const name = agentName(t.agent), target = '=' + t.session + ':';
  const before = squash(inputBox(plainText(screen), agent) || '');
  const boxOf = (s: string) => squash(inputBox(plainText(s), agent) || '');
  const isEmpty = (s: string) => boxState(s, agent) === 'empty';
  if (!before || draftStashed(screen, agent)) return null; // a second stash would replace the person's first one
  const now = await io.capture(t.session);
  if (boxOf(now) !== before || boxState(now, agent) !== 'draft') throw new NotTyped(`The input box of ${name} in #${t.num} changed while Taskboard read the draft.`, 'draft');
  if (!await leaveCopyMode(io, t.session)) throw new NotTyped(readingReason(t.num, lastReading.get(t.session)), 'busy');
  // Exactly one key. A second ctrl+c in an empty Codex box would stop the turn or end Codex.
  await io.tmux('send-keys', '-t', target, agent === 'claude' ? 'C-s' : 'C-c');
  if (!await boxBecomes(io, t, agent, isEmpty)) {
    if (boxOf(await io.capture(t.session)) === before) return null;
    throw new NotTyped(`${name} in #${t.num} did not show an empty input box after Taskboard set the draft aside.`, 'draft');
  }
  const restore = async (): Promise<boolean> => {
    if (agent === 'claude') {
      const shown = await boxBecomes(io, t, agent, s => boxOf(s) === before || (isEmpty(s) && draftStashed(s, agent)));
      if (!shown) return false;
      if (boxOf(shown) === before) return true;
      if (!await leaveCopyMode(io, t.session)) return false;
      await io.tmux('send-keys', '-t', target, 'C-s');
      return !!await boxBecomes(io, t, agent, s => boxOf(s) === before);
    }
    if (!await boxBecomes(io, t, agent, isEmpty)) return false;
    let last = boxOf(await io.capture(t.session));
    for (let i = 0; i < 4; i++) { // the message, then the draft
      const s = await io.capture(t.session);
      if (boxState(s, agent) === 'question' || !await leaveCopyMode(io, t.session)) return false;
      await io.tmux('send-keys', '-t', target, 'Up');
      const shown = await boxBecomes(io, t, agent, x => boxOf(x) !== last);
      if (!shown) break;
      last = boxOf(shown);
      if (last === before) return true;
    }
    // an older prompt must not stay in the box
    if (boxState(await io.capture(t.session), agent) === 'draft') await io.tmux('send-keys', '-t', target, 'C-c');
    return false;
  };
  let result: Delivered | undefined, failure: unknown;
  try { result = await typeMessage(io, t, text, agent, before); } catch (e) { failure = e; }
  const leftText = failure && (!(failure instanceof NotTyped) || failure instanceof CleanupPending);
  const back = leftText ? false : await restore().catch(() => false);
  const warning = back ? undefined : `Taskboard set a draft in ${name} #${t.num} aside to type a message, and the box does not show it again yet. ${agent === 'claude' ? 'Press ctrl+s in an empty input box to get it back.' : 'Press Up in the empty input box to get it back.'}`;
  if (failure) {
    if (warning && failure instanceof Error) failure.message += ` ${warning}`;
    throw failure;
  }
  return { ...result!, draft: back ? 'kept' : 'warning', ...(warning ? { warning } : {}) };
}

export interface DeliverOptions { keepDraft?: boolean } // false: a draft makes the message wait (default true)
export async function deliverText(t: Target, raw: string, io: DeliverIO = realIO, opts: DeliverOptions = {}): Promise<Delivered> {
  const error = textError(raw);
  if (error) throw new Error(error);
  // one line, as before: a newline in the text must not act as Enter in an agent that reads the paste as typing
  const text = oneLine(raw);
  if (!text.trim()) throw new Error('The text holds only control characters. Nothing was typed.');
  const agent = t.agent as PromptAgent;
  if (!(agent in MARK)) throw new Error('Taskboard does not know the input box of this agent.');
  const name = agentName(t.agent);
  const pending = t.id && recovery.read(t.id);
  if (pending && (!pending.confirmed || pending.cleanupOnly)) throw new NotTyped(`Message cleanup waits in #${t.num}: ${pending.reason}`, 'busy');
  if (pending && holdsText(await io.capture(t.session), pending.text, agent, pending.text.length > TYPE_MAX))
    throw new NotTyped(`A previous message remains in the input box of #${t.num}. The watcher must check it first.`, 'busy');
  if (io.now() - io.lastKeyAt(t.session) < DRAFT_QUIET_MS)
    throw new NotTyped(`A person typed in #${t.num} within the last 3 s.`, 'busy');
  // A pane in copy mode would take the keys as copy-mode commands. A person who reads older output keeps the view:
  // no key, no resize, and the message waits. Otherwise copy mode ends right before the first key (leaveCopyMode).
  const view = await readView(io, t.session);
  if (view.reading) throw new NotTyped(readingReason(t.num, view), 'busy');
  const restoreSize = await usableSize(io, t.session, agent);
  const release = io.hold(t.session);
  if (t.id) recovery.active.add(t.id);
  try {
    const screen = await io.capture(t.session);
    const state = boxState(screen, agent);
    noteBox(t.session, screen, agent, io.now());
    if (state === 'draft' && opts.keepDraft !== false) {
      if (!draftQuiet(t.session, screen, agent, io))
        throw new NotTyped(`The input box of ${name} in #${t.num} holds a draft. Taskboard types the message when the draft has not changed and no key was typed for 3 s, and puts the draft back after it.`, 'draft');
      if (attachedMedia(screen, agent))
        throw new NotTyped(`${name} in #${t.num} has an image or file attached to its next message ("media attached" above the input box). A message from Taskboard would take it along, so the message waits until the person sends or removes the attachment.`, 'draft');
      if (await removeOwnText(io, t, agent, screen)) return await typeMessage(io, t, text, agent);
      if (agent === 'antigravity' && t.agyEditor && io.editor) return await aroundDraftByEditor(io, t, text, agent, screen);
      if (agent !== 'antigravity') {
        const plain = draftText(screen, agent, (await io.size(t.session))?.cols || 80);
        if (plain === null || plain === 'wrapped') {
          const done = await aroundDraftByAgent(io, t, text, agent, screen);
          if (done) return done;
        }
      }
      return await aroundDraft(io, t, text, agent, screen);
    }
    const notReady = notReadyReason(screen, agent, name, t.num);
    if (notReady) throw notReady;
    return await typeMessage(io, t, text, agent);
  } finally { if (t.id) recovery.active.delete(t.id); release(); await restoreSize().catch(() => {}); }
}
