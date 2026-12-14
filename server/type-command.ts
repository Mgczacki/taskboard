// Types a "! <command>" into a task's agent prompt, for the hold-to-run gesture on the dashboard
// (web/src/bangCommand.ts). Claude Code, Codex and Antigravity run a prompt that starts with "!" as a shell command.
// Taskboard never runs the command itself. It sends the keys to the task's tmux pane, as the user would type them.
//
// Typed text joins any draft that is already in the prompt, and keys typed while the agent shows a question
// (for example a permission prompt, where a digit picks an answer) go to that question. So:
// 1. Before typing, the screen must end with the agent's input box with its normal prompt mark, and no question.
// 2. After typing, the input box must show "!" and exactly this command. Only then is Enter pressed.
// If check 2 fails, the text stays in the prompt, Enter is not pressed, and the user decides.
import * as tmux from './tmux.ts';
import type { Task } from './store.ts';
import { agentName, blockingQuestion } from './agents.ts';
import { CODEX_QUESTIONS, CODEX_QUESTION_OPEN, CODEX_ASYNC_OPEN } from './screen-prompts.ts';

export const MAX_LENGTH = 1000;
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
// A rule row. Claude Code draws the session name (claude --name, which the controller uses) in the upper rule, at the
// right end: "──────── Taskboard controller · Marios-MacBook-Pro ─" (observed in Claude Code 2.1.288 on 2026-10-03).
const RULE = /^─{10,}(?: [^─\n]*[^─\s] ─+)?\s*$/;

export function commandError(command: unknown): string | null {
  if (typeof command !== 'string' || !command.trim()) return 'The command is empty.';
  if (command.length > MAX_LENGTH) return `The command is longer than ${MAX_LENGTH} characters.`;
  if (HIDDEN.test(command)) return 'The command contains control characters or hidden characters.';
  return null;
}

// Where each agent shows its prompt:
// - Claude Code and Antigravity draw the input box between two horizontal rules. The prompt mark is "❯" or ">".
// - Codex 0.177.4 draws rules above and below the box. Codex 0.158.0 uses a blank row before the footer.
//   Both show "›" in column 0 for the prompt and for earlier messages. Only the last prompt can take input.
// All three show "!" in place of the prompt mark in shell mode, and run the text as a shell command on Enter.
export type PromptAgent = 'claude' | 'codex' | 'antigravity';
export const MARK: Record<PromptAgent, RegExp> = { claude: /^❯(?:\s|$)/, antigravity: /^>(?:\s|$)/, codex: /^›(?:\s|$)/ };
const FOOTER_ROWS = 4; // at most this many rows with text below the box (status rows)
// Claude Code 2.1.346 lists its background agents below the status rows, one row each: "  ⏺ main", "  ◯ general-purpose
// Running the tests" (task 280 on 2026-12-12). These rows do not count, so a session with helpers keeps its box.
const AGENT_ROW = /^ {2}[⏺◯●○◉] \S/;
const below = (lines: string[], from: number) => lines.slice(from).filter(l => l.trim() && !AGENT_ROW.test(l)).length;

// Remove only notices with no answer controls. Keep permission and update choice dialogs.
export function inputScreen(screen: string): string {
  const rows = screen.split('\n');
  const result: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = plainText(rows[i]);
    if (/^\s*[╭┌][─━][^╮┐]*[╮┐]\s*$/.test(row)) {
      const end = rows.findIndex((r, n) => n > i && /^\s*[╰└][─━]+[╯┘]\s*$/.test(plainText(r)));
      const panel = rows.slice(i, end + 1).map(plainText).join('\n');
      if (end > i && /clear text to review, send, or dismiss/i.test(panel) &&
          !blockingQuestion.test(panel) && !QUESTION.test(panel)) { i = end; continue; }
    }
    if (/^\s*[✔✓]?\s*Update installed\s*[·•]\s*\/restart to apply\s*$/.test(row)) continue;
    result.push(rows[i]);
  }
  return result.join('\n');
}

// The rows of the agent's input box as the plain screen shows them (the first row starts with the prompt mark), or null
// when the screen does not end with one.
export function boxRows(screen: string, agent: PromptAgent = 'claude'): string[] | null {
  const lines = plainText(inputScreen(screen)).trimEnd().split('\n');
  const range = inputRange(lines, agent);
  return range && lines.slice(range.start, range.end);
}
// Start at the prompt mark. Stop before the lower rule or the blank row before the footer.
function inputRange(lines: string[], agent: PromptAgent): { start: number; end: number } | null {
  if (agent === 'codex') {
    const start = lastIndex(lines, l => /^[›!](?:\s|$)/.test(l));
    if (start < 0) return null;
    let end = start + 1;
    if (start > 0 && RULE.test(lines[start - 1])) {
      // Blank lines can belong to a draft. Wait for the lower rule before accepting the box.
      while (end < lines.length && (!lines[end].trim() || lines[end].startsWith('  '))) end++;
      if (end === lines.length || !RULE.test(lines[end])) return null;
    } else {
      while (end < lines.length && /^ {2}\S/.test(lines[end])) end++;
      if (end < lines.length && lines[end].trim()) return null;
    }
    // A rule below the footer can be part of a new box that Codex is still drawing.
    if (below(lines, end + 1) > FOOTER_ROWS || lines.slice(end + 1).some(l => RULE.test(l))) return null;
    return { start, end };
  }
  const span = boxSpan(lines);
  return span && { start: span.top + 1, end: span.bottom };
}
// The rules above and below the input box of Claude Code or Antigravity, as row indexes. Usually the last two rules.
// Antigravity 1.5.27 draws a second panel between rules below the box while a background command runs (observed in
// task 70 on 2026-12-09):
//   ─────
//   >
//   ─────
//     ● [02:12:25] tb inbox wait --timeout 3000 running
//   ─────
//   ? for shortcuts                       auto · Gemini 4 Neon · xhigh · 1 task(s) · /tasks
// Before this, Taskboard read that panel as the box. It has no prompt mark, so the empty box counted as a draft that
// cannot be typed back, and every message waited until it failed after 5 minutes (tasks 54, 68, 70 and 139).
// So a pair of rules higher up is the box when its first row starts with the prompt mark or "!" (shell mode) and the
// last pair does not. At most PANEL_ROWS rows may sit between the box and the footer.
const PANEL_ROWS = 12;
const PROMPT_ROW = /^[❯>!](?:\s|$)/;
function boxSpan(lines: string[]): { top: number; bottom: number } | null {
  // Claude Code puts the session title in the upper rule. A title as long as the pane is wide leaves only the last "─"
  // (task 117 on 2026-12-12), so such a row counts when the prompt row follows it and a full rule ends the box.
  const titled = (i: number) => /\S ─\s*$/.test(lines[i]) && PROMPT_ROW.test(lines[i + 1] || '') && lines.slice(i + 2).some(l => RULE.test(l));
  const rules = lines.flatMap((l, i) => RULE.test(l) || titled(i) ? [i] : []);
  if (rules.length < 2) return null;
  const last = rules.length - 1;
  const fits = (k: number) => rules[k] - rules[k - 1] >= 2;
  let k = last;
  if (fits(last) && !PROMPT_ROW.test(lines[rules[last - 1] + 1]) && rules.length >= 3 && fits(last - 1) &&
      PROMPT_ROW.test(lines[rules[last - 2] + 1]) && rules[last] - rules[last - 1] - 1 <= PANEL_ROWS) k = last - 1;
  const top = rules[k - 1], bottom = rules[k];
  if (bottom - top < 2 || below(lines, rules[last] + 1) > FOOTER_ROWS) return null;
  return { top, bottom };
}
const boxText = (rows: string[]) => rows.map(l => l.trim()).join('\n');
// The text in the agent's input box, its rows trimmed and joined, or null when the screen does not end with one.
export function inputBox(screen: string, agent: PromptAgent = 'claude'): string | null {
  const rows = boxRows(screen, agent);
  return rows && boxText(rows);
}
export const squash = (s: string) => s.replace(/\s+/g, '');
const lastIndex = (list: string[], test: (s: string) => boolean) => { for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return i; return -1; };
// The agents' own questions. A permission prompt lists numbered answers after a mark ("❯ 1. Yes", "> 1. Yes, run
// command"). Its text is, for example, "Do you want to proceed?", "Would you like to run" or "Run this command?".
const QUESTION = /Do you want to|Would you like to|Requesting permission|Run this command\?|^\s*[❯>›]\s*\d+\.\s/m;
// What the bottom of an agent's screen shows, for typing a message into it:
// - empty: the input box holds no text, or only the agent's dim hint. The agent may be working: Claude Code and Codex
//   keep text that is submitted during a turn and give it to the model after the next tool call or at the end of the turn.
// - draft: the box holds text that a person typed (or the "!" of shell mode). Typed text would join it.
// - question: a permission question or another dialog waits for an answer. Typed keys would answer it.
// - no-box: the screen does not end with an input box (the agent starts, or shows a full-screen view).
// Only the box and the rows below it are searched for question words. Earlier output above the box often contains the
// same words (Claude Code 2.1.287 showed its own reply "Do you want to approve the merge?" above an empty box), and
// the agents draw their questions in place of the box or in it: Claude Code and Antigravity replace the box, and Codex
// shows the numbered answers with its "›" mark, where inputBox finds them.
export type BoxState = 'empty' | 'draft' | 'question' | 'no-box';
export function boxState(screen: string, agent: PromptAgent = 'claude', ownText = false): BoxState {
  screen = inputScreen(screen);
  const plain = plainText(screen);
  if (agent === 'codex' && (CODEX_QUESTIONS.test(plain) || CODEX_QUESTION_OPEN.test(plain) || CODEX_ASYNC_OPEN.test(plain))) return 'question';
  const lines = plain.trimEnd().split('\n');
  const range = inputRange(lines, agent);
  const asks = (text: string) => blockingQuestion.test(text) || QUESTION.test(text);
  if (!range) return asks(lines.filter(l => l.trim()).slice(-15).join('\n')) ? 'question' : 'no-box';
  const box = boxText(lines.slice(range.start, range.end));
  // Taskboard can quote a question in a message or command. Still check for choices and dialogs below the box.
  const ours = ownText && (MARK[agent].test(box) || box.startsWith('!'));
  const from = ours ? range.end + 1 : agent === 'codex' ? range.start : range.start - 1;
  if (asks(lines.slice(from).join('\n'))) return 'question';
  if (/^\s*[❯>›]\s*\d+\.\s/m.test(box)) return 'question';
  // Blank rows after the mark are no draft: there is nothing to keep, and the message can follow them (observed in
  // Antigravity on 2026-12-12: task 68 took no message for hours because of two blank rows).
  if (!MARK[agent].test(box) || (box.includes('\n') && squash(box).length > 1)) return 'draft';
  if (attachedMedia(plain, agent)) return 'draft';
  return typedText(screen, agent, range.start) ? 'draft' : 'empty';
}
// Antigravity 1.5.27 shows an image or file that waits to go with the next message in a row right above the input box,
// "  ▸ 📎 2 media attached  (ctrl+o to expand)", and the box itself stays empty (observed on 2026-12-09 after a pasted
// image path). A message typed into that box would take the attachment with it, so the box counts as a draft.
export function attachedMedia(screen: string, agent: PromptAgent): boolean {
  if (agent !== 'antigravity') return false;
  const lines = plainText(inputScreen(screen)).replace(/\s+$/, '').split('\n');
  const span = boxSpan(lines);
  if (!span) return false;
  for (let i = span.top - 1; i >= 0; i--) if (lines[i].trim()) return /📎\s*\d+\s+media attached/.test(lines[i]);
  return false;
}
// Claude Code 2.1.346 shows "draft stashed" in the row above the input box while it keeps a draft that ctrl+s set aside.
export function draftStashed(screen: string, agent: PromptAgent): boolean {
  if (agent !== 'claude') return false;
  const lines = plainText(inputScreen(screen)).replace(/\s+$/, '').split('\n');
  const span = boxSpan(lines);
  if (!span) return false;
  for (let i = span.top - 1; i >= 0 && i >= span.top - 3; i--) if (lines[i].trim()) return /(?:^|\s{2,}|·\s*)draft stashed\s*$/.test(lines[i]);
  return false;
}
// True when the box is empty: no question, and the box row has no text or only a hint.
export const readyForInput = (screen: string, agent: PromptAgent = 'claude') => boxState(screen, agent) === 'empty';

// Screens from `tmux capture-pane -e` keep the colors as SGR escape sequences ("ESC [ ... m"). The agents draw their
// hint text dim (SGR 2): Claude Code 2.1.287 shows "ESC[2mTry "fix lint errors"" and "ESC[2mPress up to edit queued
// messages", Codex 0.160.0 shows "ESC[2mAsk Codex to do anything". A person's draft is not dim. A plain screen (no
// escape sequence at all) cannot show this, so the text after the mark then counts as a hint, as before.
// Antigravity 1.5.20 draws its hint gray, not dim: "ESC[94m>ESC[39m ESC[90mAuto mode: edits & safe commands
// auto-approved (shift+tab to cycle)ESC[39m" (observed on 2026-11-30). Its typed draft has the default color. So for
// Antigravity the gray foreground (SGR 90) also marks a hint. Before this, Taskboard took that hint for a draft, could
// not delete it, and no message reached the task ("could not empty the input box", tasks 6 and 8).
const ESCAPES = /\x1b\[[0-9;:?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g;
export const plainText = (screen: string) => screen.replace(ESCAPES, '');
function typedText(screen: string, agent: PromptAgent, start: number): boolean {
  if (!screen.includes('\x1b[')) return false;
  const row = screen.split('\n')[start];
  let style: Style = { dim: false, gray: false }, seenMark = false;
  const hint = () => style.dim || (agent === 'antigravity' && style.gray);
  for (const part of row.split(/(\x1b\[[0-9;:]*m)/)) {
    const sgr = /^\x1b\[([0-9;:]*)m$/.exec(part);
    if (sgr) { style = sgrStyle(sgr[1], style); continue; }
    for (const ch of plainText(part)) {
      if (!seenMark) { if (ch.trim()) seenMark = true; continue; } // the mark itself
      if (ch.trim() && !hint()) return true;
    }
  }
  return false;
}
// The plain text of a styled screen for an agent or a person to read (tb tail, the Ask panel). In the last prompt row,
// the dim hint after the mark is put in brackets with a label. Without colors, Claude Code's prompt suggestion
// ("❯ ESC[2myes to all 3, go ahead", observed in tasks 2, 3, 5 and 11 on 2026-11-30) reads as text a person typed.
// Task 1 took about 15 such suggestions for user decisions and sent several to other tasks.
export const HINT_LABEL = 'input hint from the agent, not typed by anyone';
export function readableScreen(screen: string, agent?: string): string {
  if (!agent || !(agent in MARK) || !screen.includes('\x1b[')) return plainText(screen);
  const a = agent as PromptAgent;
  const rows = screen.split('\n');
  const at = lastIndex(rows, r => MARK[a].test(plainText(r)));
  return rows.map((r, i) => i === at ? markHint(r, a) : plainText(r)).join('\n');
}
function markHint(row: string, agent: PromptAgent): string {
  let style: Style = { dim: false, gray: false }, seenMark = false, out = '', hint = '';
  const isHint = () => style.dim || (agent === 'antigravity' && style.gray);
  const flush = () => {
    if (!hint.trim()) { out += hint; hint = ''; return; }
    const lead = hint.match(/^\s*/)![0], trail = hint.match(/\s*$/)![0];
    out += `${lead}[${HINT_LABEL}: ${hint.trim()}]${trail}`; hint = '';
  };
  for (const part of row.split(/(\x1b\[[0-9;:]*m)/)) {
    const sgr = /^\x1b\[([0-9;:]*)m$/.exec(part);
    if (sgr) { style = sgrStyle(sgr[1], style); continue; }
    for (const ch of plainText(part)) {
      if (!seenMark) { if (ch.trim()) seenMark = true; out += ch; continue; }
      if (isHint()) hint += ch;
      else if (!ch.trim() && hint) hint += ch; // a space between hint words keeps the hint together
      else { flush(); out += ch; }
    }
  }
  flush();
  return out;
}
// dim: the dim attribute (SGR 2). gray: the foreground is bright black (SGR 90).
interface Style { dim: boolean; gray: boolean }
// The style after one SGR sequence. 38 and 48 (and 58) take a color as 5;n or 2;r;g;b, which is skipped.
function sgrStyle(params: string, style: Style): Style {
  let { dim, gray } = style;
  const p = params.split(/[;:]/).map(x => x === '' ? 0 : Number(x));
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 38 || n === 48 || n === 58) { if (n === 38) gray = false; i += p[i + 1] === 5 ? 2 : p[i + 1] === 2 ? 4 : 1; continue; }
    if (n === 0) { dim = false; gray = false; }
    else if (n === 22) dim = false;
    else if (n === 2) dim = true;
    else if (n === 90) gray = true;
    else if (n === 39 || (n >= 30 && n <= 37) || (n >= 91 && n <= 97)) gray = false;
  }
  return { dim, gray };
}
// The box shows the shell mode "!" and then exactly this command.
export const showsCommand = (screen: string, command: string, agent: PromptAgent = 'claude') => {
  const box = inputBox(screen, agent);
  return box !== null && box.startsWith('!') && squash(box) === '!' + squash(command);
};

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface Typed { ran: boolean; message: string }
export async function typeCommand(t: Task, command: string, io = { tmux: tmux.tmux, capture: tmux.captureStyled, wait }): Promise<Typed> {
  const error = commandError(command);
  if (error) throw new Error(error);
  const agent = t.agent as PromptAgent;
  if (!(agent in MARK)) throw new Error('Hold to run does not know the prompt of this agent.');
  if (t.status === 'archived' || t.status === 'parked') throw new Error('This task is archived or set aside.');
  if (t.openElsewhere) throw new Error('This task is open in another terminal.');
  const target = '=' + t.session + ':';
  // a pane in copy mode would take the keys as copy-mode commands
  if ((await io.tmux('display-message', '-p', '-t', target, '#{pane_mode}')).trim() === 'copy-mode') await io.tmux('send-keys', '-X', '-t', target, 'cancel');
  if (!readyForInput(await io.capture(t.session), agent))
    throw new Error(`${agentName(t.agent)} does not show an empty prompt. It may ask a question or have text in its prompt. Nothing was typed.`);
  await io.tmux('send-keys', '-t', target, '-l', '!' + command);
  // Codex takes fast input as a paste and would take an Enter that comes at once as part of it (tmux.ts sendKeys)
  await io.wait(400);
  for (let i = 0; i < 20; i++) {
    if (i) await io.wait(100);
    const screen = await io.capture(t.session);
    const shown = showsCommand(screen, command, agent);
    // Codex can open a question while the command stays in the box.
    if (boxState(screen, agent, shown) === 'question') break;
    if (shown) {
      await io.tmux('send-keys', '-t', target, 'Enter');
      return { ran: true, message: `Typed "! ${command}" into #${t.num} and pressed Enter.` };
    }
  }
  return { ran: false, message: `Typed "! ${command}" into #${t.num}, but its prompt did not show only this command. Enter was not pressed. Check the terminal.` };
}
