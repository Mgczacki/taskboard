// Autonomous work: a setting of the user for one task or one group, with the user's standing policy in the user's words.
// Only the dashboard changes it (autonomy-routes.ts). It never approves a card, a permit or a scope request, and the
// guard and the Permissions setting do not read it. It only changes what Taskboard tells the agent:
// - The hooks (events.ts) give the rules and the policy to the agent after each start, each change and each compaction.
//   A compaction drops them: #198 (Antigravity) had 58 compactions, and only the first summary still held its
//   Taskboard instructions. Claude Code and Codex keep their launch instructions, but not a later change.
// - When a turn ends with a question that can be covered, the Stop hook tells the agent once to continue.
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import * as groups from './groups.ts';
import * as store from './store.ts';
import type { Task } from './store.ts';

export const MAX_POLICY = 3000;
// What always needs the user. The policy cannot remove an entry.
export const NEEDS_USER = ['a production deploy', 'a merge or a push to main or master', 'spending that the user did not already approve', 'a Taskboard release, rollback or restart', 'a delete of data that cannot be restored', 'a sign-in, a password or a token'];

export interface Effective { on: boolean; policy: string; from: string }
// The task setting wins over the groups. A task that is on also keeps the policy of each group that is on.
export function effective(t: Task): Effective {
  if (t.role === 'controller' || t.autonomy === 'off') return { on: false, policy: '', from: t.autonomy ? 'this task' : '' };
  const on = groups.groupsOf(t.id).filter(g => g.autonomy?.on);
  if (t.autonomy !== 'on' && !on.length) return { on: false, policy: '', from: '' };
  const parts = [...on.map(g => g.autonomy!.policy && `Policy for the group ${g.name}:\n${g.autonomy!.policy}`),
    t.autonomy === 'on' && t.autonomyPolicy && `Policy for this task:\n${t.autonomyPolicy}`].filter(Boolean);
  return { on: true, policy: parts.join('\n\n'), from: t.autonomy === 'on' ? 'this task' : `the group ${on.map(g => g.name).join(', ')}` };
}
export const isOn = (t: Task) => effective(t).on;

export function checkPolicy(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error('The policy must be text.');
  const text = v.trim();
  if (text.length > MAX_POLICY) throw new Error(`The policy must be ${MAX_POLICY} characters or fewer.`);
  return text;
}

export const policyFile = (id: string) => join(store.taskDir(id), 'autonomy.md');
export function rulesText(t: Task): string {
  const e = effective(t);
  return `[Taskboard: autonomous work is on. The user set it on the dashboard for ${e.from}. A copy is in ${policyFile(t.id)}.]
- Keep working until the work is done. Do not end a turn with a question that these rules or the policy answer. Choose an option, state it in your reply, and take the next step.
- When a step needs a card (a worktree, a push of a task branch, a permit), submit the request yourself with tb. Do not ask for permission to submit it. The request approves nothing. The card decides.
- When one step waits for a card or a person, continue with other work. When no work is left, say so and name the wait with \`tb waiting\`.
- Always ask the user before these steps: ${NEEDS_USER.join('; ')}. Use the card when Taskboard has one for the step.
- These rules approve no card, permit or scope request. Do not bypass a refusal.
${e.policy ? `The user's standing policy:\n${e.policy}` : 'The user gave no further policy text.'}`;
}
export const OFF_TEXT = '[Taskboard: autonomous work is off for this task now. The earlier autonomy rules and the standing policy in this conversation no longer apply.]';

// ---------- compaction ----------
// The record that each agent adds to its transcript file when it compacts the conversation. Inside a message the
// quotes are escaped, so text about these records does not match.
const MARKER: Record<store.Agent, string> = { antigravity: '"type":"CHECKPOINT"', codex: '"type":"compacted"', claude: '"subtype":"compact_boundary"' };
const CHUNK = 4 * 1024 * 1024;
const read = new Map<string, { path: string; offset: number }>();
// true when the transcript got a compaction record since the last call. The first call in a server process reads the
// whole file, so a compaction that happened while the server was down also counts.
export function compacted(t: Task): boolean {
  if (!t.transcript) return false;
  const marker = Buffer.from(MARKER[t.agent]);
  let at = read.get(t.id);
  if (at?.path !== t.transcript) at = { path: t.transcript, offset: 0 };
  let found = false, fd: number | undefined;
  try {
    fd = openSync(t.transcript, 'r');
    const size = fstatSync(fd).size;
    if (size < at.offset) at.offset = 0;
    while (at.offset < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - at.offset));
      const n = readSync(fd, buf, 0, buf.length, at.offset); if (!n) break;
      const part = buf.subarray(0, n), last = part.lastIndexOf(10) + 1;
      // only complete lines count; a line longer than one chunk is read in pieces that overlap by the marker length
      const end = last || (n === CHUNK ? n : 0);
      if (!end) break;
      if (part.subarray(0, end).includes(marker)) found = true;
      at.offset += last || n - marker.length + 1;
    }
  } catch { /* no transcript yet */ } finally { if (fd !== undefined) closeSync(fd); }
  read.set(t.id, at);
  return found;
}

// ---------- what a hook tells the agent ----------
const keyOf = (t: Task) => { const e = effective(t); return e.on ? createHash('sha256').update(`${e.from}\n${e.policy}`).digest('hex').slice(0, 12) : 'off'; };
const lastTold = new Map<string, { before?: string; lost: boolean }>();
const owed = new Set<string>(); // tasks whose hook answer did not arrive after a compaction
// The text for the next hook answer, or ''. instructions: writes the launch instructions to a file and returns the path.
// Antigravity needs it: its instructions are only the start of its first prompt, so a compaction drops them.
export function hookText(taskId: string, instructions: (t: Task) => string): string {
  const t = store.get(taskId); if (!t || t.role === 'controller') return '';
  const lost = compacted(t) || owed.delete(t.id), key = keyOf(t), before = t.autonomyTold, parts: string[] = [];
  if (lost && t.agent === 'antigravity')
    parts.push(`[Taskboard: this conversation was compacted. The summary can leave out your Taskboard instructions. Read ${instructions(t)} before you continue.]`);
  if (key !== 'off' && (lost || before !== key)) {
    const text = rulesText(t);
    mkdirSync(store.taskDir(t.id), { recursive: true }); writeFileSync(policyFile(t.id), text + '\n');
    parts.push(text);
  } else if (key === 'off' && before && (lost || before !== 'off')) parts.push(OFF_TEXT);
  if (!parts.length) return '';
  lastTold.set(t.id, { before, lost });
  if ((before || 'off') !== key) store.update(t.id, { autonomyTold: key });
  return parts.join('\n\n');
}
// The hook program ended before it got the answer: the next hook gives the text again.
export function hookAnswered(taskId: string, sent: boolean) {
  const last = lastTold.get(taskId); lastTold.delete(taskId);
  if (sent || !last || !store.get(taskId)) return;
  if (last.lost) owed.add(taskId);
  store.update(taskId, { autonomyTold: last.before });
}
// A started or resumed agent gets the rules again at its first hook.
export function started(taskId: string) {
  nudged.delete(taskId);
  if (store.get(taskId)?.autonomyTold) store.update(taskId, { autonomyTold: undefined });
}
export const launchLine = (t: Task) => isOn(t)
  ? [`The user turned on autonomous work for this task. Your first prompt brings the rules and the user's standing policy. A copy is in ${policyFile(t.id)}.`] : [];

// ---------- a turn that ends with a question ----------
const ASKS = /\?[\s*_`)"'”’]*$|\b(?:say the word|let me know (?:if|when|whether|which)|want me to|should I|shall I|would you like me|do you authorize|(?:waiting|wait|standing by) (?:on|for) your (?:call|go|go-ahead|approval|permission|decision|direction|confirmation|word|answer))\b/i;
// Words of a step that always needs the user (NEEDS_USER). The question then stays for the user.
const PROTECTED = /\bprod(?:uction)?\b|\b(?:main|master)\b|\breleas(?:e|es|ing)\b|\broll(?:ing)? ?back\b|\brestart|\b(?:spend|spending|cost|costs|budget|paid|pay|purchase|buy|billing|credits?)\b|[$€£]\s?\d|\b(?:delete|deleting|drop|destroy|wipe|erase)\b|\bforce[- ]?push|\b(?:password|credential|credentials|secret|token|sign[- ]?in|log[- ]?in|captcha|2fa)\b/i;
// The sentences at the end of a reply that ask the user something, each with the sentence before it, or ''.
export function askIn(msg: string): string {
  const tail = msg.replace(/```[\s\S]*?(?:```|$)/g, ' ').trim().slice(-900);
  const parts = tail.split(/(?<=[.!?][*_`)"'”’]*)\s+|\n+/).map(x => x.trim()).filter(Boolean);
  const keep = new Set<number>();
  parts.forEach((p, i) => { if (ASKS.test(p)) { if (i) keep.add(i - 1); keep.add(i); } });
  return [...keep].sort((a, b) => a - b).map(i => parts[i]).join(' ').slice(0, 600);
}
export const needsUser = (ask: string) => PROTECTED.test(ask);

// Tasks that got a continue message and did not yet end a turn without a question.
const nudged = new Set<string>();
export const newPrompt = (taskId: string) => { nudged.delete(taskId); };
// The text that the Stop hook gives to an autonomous task whose reply asks the user, or null. One message for one
// question: when the next turn ends with a question again, that question stays for the user.
// waiting: a card, a review or a dialog of this task waits for the user.
export function continueText(taskId: string, msg: string, waiting: boolean): string | null {
  const t = store.get(taskId); if (!t) return null;
  const ask = askIn(msg);
  if (!ask) { nudged.delete(taskId); return null; }
  if (!isOn(t) || waiting || nudged.has(taskId) || needsUser(ask)) return null;
  nudged.add(taskId);
  store.appendLog(taskId, { did: `Taskboard told the task once to continue under its standing policy. It asked: "${ask.replace(/\s+/g, ' ').slice(0, 200)}"`, next: 'The task continues, or it asks again when the step needs the user.' });
  return `[Taskboard: continue under your standing policy. This message is automatic. The user did not write it. It answers no question and approves nothing.]
Your last reply asks the user something. Read the rules and the policy in ${policyFile(taskId)}.
- If they cover the step, take it now and continue.
- If the step needs a card, submit the request with tb.
- If the step always needs the user (${NEEDS_USER.join('; ')}), or the policy does not cover it, do not take it. Do other work first, then ask again at the end of your reply.
Taskboard sends this message once for a question.`;
}
// message-queue.ts puts this before a message that reaches an autonomous task after it asked a question.
export const NOT_ANSWER = '[Taskboard: this message is not the answer of the user to your last question. If your standing policy covers that question, continue. If not, keep the question open.]';
