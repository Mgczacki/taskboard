// Item B of task 537: the controller types the user's exact text into a task's input box.
//
// The user writes one whole message in the controller chat: `input <task number> <exact text>`, for example
// `input 408 ! echo hello` or `input 12 /compact`. The controller passes that whole message to
// POST /api/controller/input (tb input). The server, not the controller, takes the text from the message:
// - Settings > "The controller may type my input into a task" (permissions.controllerTypesUserInput) is on.
//   Only the dashboard sets it.
// - The message is one whole human message in the controller transcript (permits.userWroteCount), and it is not used
//   before (the audit log has it).
// - Protected text needs the word CONFIRM at the end of the message. A `!` shell command is checked with the guard of
//   the task (server/hooks/guard.mjs). Other text and slash commands are checked with PROTECTED_WORDS.
// - Each attempt adds one line to controller-input.jsonl: the time, the task, the exact text and the result.
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TB_DIR } from './config.ts';

export const CONFIRM_WORD = 'CONFIRM';
export const MAX_INPUT = 4000;

export class InputError extends Error { constructor(message: string, public status = 403) { super(message); } }

export interface ParsedInput { num: number; text: string; confirmed: boolean; kind: 'shell' | 'slash' | 'text' }

// `input 408 ! echo hello` -> task 408, text "! echo hello". A last word CONFIRM is taken off the text.
export function parse(words: string): ParsedInput {
  const m = /^input\s+#?(\d+)\s([\s\S]+)$/i.exec(words.trim());
  if (!m) throw new InputError('Write the user\'s message as: input <task number> <exact text>. Example: input 408 ! echo hello', 400);
  let text = m[2].replace(/^ /, '');
  let confirmed = false;
  const c = new RegExp(`(?:^|\\s+)${CONFIRM_WORD}\\s*$`).exec(text);
  if (c) { confirmed = true; text = text.slice(0, c.index); }
  if (!text.trim()) throw new InputError('The message has no text to type after the task number.', 400);
  if (text.length > MAX_INPUT) throw new InputError(`Keep the text under ${MAX_INPUT} characters.`, 400);
  const kind = text.startsWith('!') ? 'shell' : text.startsWith('/') ? 'slash' : 'text';
  return { num: Number(m[1]), text, confirmed, kind };
}

// Words that name an operation that stays manual: release, rollback, restart, Production writes, force push, group
// changes and approvals. The check is wide on purpose: a false match only asks the user for the word CONFIRM.
export const PROTECTED_WORDS = /\b(release|rollback|roll back|restart|prod|production|force[- ]push|push\s+(?:-f\b|--force)|--force-with-lease|group|manager|approve|approval|launchctl|kill-server)\w*/i;

export type GuardCheck = (command: string) => string;

// The guard of the target task decides a `!` command. It returns the denial reason, or '' when the guard allows it.
export function guardCheck(env: Record<string, string | undefined>, script = join(dirname(fileURLToPath(import.meta.url)), 'hooks', 'guard.mjs')): GuardCheck {
  return command => {
    const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, ...env, TB_GUARD_NO_LOG: '1' } });
    if (r.error) return `The guard could not run: ${r.error.message}`;
    const out = `${r.stdout || ''}`;
    if (/"permissionDecision"\s*:\s*"deny"/.test(out) || r.status === 2) {
      try { return String(JSON.parse(out).hookSpecificOutput?.permissionDecisionReason || 'The guard refused it.'); } catch { return (r.stderr || out || 'The guard refused it.').trim(); }
    }
    return '';
  };
}

// The reason that the text needs the word CONFIRM, or '' when it does not.
export function protectedReason(p: ParsedInput, guard: GuardCheck): string {
  if (p.kind === 'shell') {
    const why = guard(p.text.slice(1).trim());
    if (why) return `The guard of this task refuses this command: ${why.split('\n')[0].slice(0, 400)}`;
  }
  const word = PROTECTED_WORDS.exec(p.text);
  return word ? `The text names "${word[0]}", an operation that stays manual.` : '';
}

export interface AuditRow { at: string; task?: string; num: number; text: string; kind: ParsedInput['kind']; confirmed: boolean; userRequest: string;
  controller: { agent: string; sessionId?: string }; result: string; protected?: string }
export const AUDIT = () => join(TB_DIR, 'controller-input.jsonl');
export function audit(row: AuditRow, file = AUDIT()) { try { appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 }); } catch { /* disk full */ } }
// How many times these words made the server type or queue text. A message of the user is good for one input.
export function uses(words: string, file = AUDIT()): number {
  let text = ''; try { text = readFileSync(file, 'utf8'); } catch { return 0; }
  return text.split('\n').filter(line => { try { const r = JSON.parse(line) as AuditRow; return r.userRequest === words && /^(typed|queued)/.test(r.result); } catch { return false; } }).length;
}

export interface CheckInput {
  on: boolean;
  words: string;
  // how many whole human messages in the controller transcript are exactly these words
  userWrote: (words: string) => number;
  uses: (words: string) => number;
  guard: (num: number) => GuardCheck;
}
// All checks before the server types anything. Throws InputError with the reason for the controller.
export function check(input: CheckInput): ParsedInput & { protected?: string } {
  if (!input.on) throw new InputError('Settings > "The controller may type my input into a task" is off. Only the user turns it on, on the dashboard.');
  const words = input.words.trim();
  const p = parse(words);
  const count = input.userWrote(words);
  if (!count) throw new InputError('These words are not one whole message of the user in the controller chat. Pass the user\'s message exactly as they wrote it.');
  if (input.uses(words) >= count) throw new InputError('This message of the user was used already. Ask the user to write it again.');
  const why = protectedReason(p, input.guard(p.num));
  if (why && !p.confirmed) throw new InputError(`${why} The user can end the message with the word ${CONFIRM_WORD} to type it. Nothing was typed.`);
  return { ...p, ...(why ? { protected: why } : {}) };
}
