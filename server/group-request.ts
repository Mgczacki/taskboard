// The check of the user's words for a group or manager change by the controller (tb group create|add|rm, tb manager
// set|remove). The words must be one whole user message in the controller chat that asks for the change, names the group
// and names exactly the tasks of the change. The match is loose only where plain writing differs: upper and lower case,
// spaces and dashes in a group name, 529 or #529 for a task, and quote marks around the whole message.
import type { UserRows } from './permits.ts';

export type GroupChange = 'create' | 'add' | 'remove' | 'set-manager' | 'remove-manager';
export interface GroupRequest {
  change: GroupChange;
  group: string; // the exact name of the group
  tasks: number[]; // the tasks that the message must name
  mayName?: number[]; // tasks that the message may also name (the current manager in remove-manager)
  otherGroups: string[]; // the names of all other groups
  machine?: string[]; // names of the other machine that has the group and its tasks: the message says studio#12
}

const QUOTES: [string, string][] = [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’'], ['«', '»']];
// The text without white space and without one or more pairs of quote marks around all of it.
export function unquote(text: string): string {
  let s = text.trim();
  for (;;) {
    const pair = QUOTES.find(([a, b]) => s.length > 2 && s.startsWith(a) && s.endsWith(b));
    if (!pair) return s;
    const inner = s.slice(1, -1);
    if (inner.includes(pair[0]) || inner.includes(pair[1])) return s; // "a" and "b": the marks do not belong together
    s = inner.trim();
  }
}

export const foldName = (name: string) => name.toLowerCase().replace(/[\s\p{Pd}]+/gu, '');
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
interface Span { name: string; from: number; to: number }
function spans(words: string, name: string): Span[] {
  const letters = [...foldName(name)];
  if (!letters.length) return [];
  // not a part of a longer word or of a longer name with a dash (TaskSwarm in TaskSwarm-beta)
  const re = new RegExp(`(?<![\\p{L}\\p{N}_]|[\\p{L}\\p{N}]\\p{Pd})${letters.map(escape).join('[\\s\\p{Pd}]*')}(?![\\p{L}\\p{N}_]|\\p{Pd}[\\p{L}\\p{N}])`, 'giu');
  return [...words.matchAll(re)].map(m => ({ name, from: m.index, to: m.index + m[0].length }));
}

const NO = /\b(no|not|never|don['’]?t|deny|cancel|wait)\b/i;
const ADD = /\b(add|put|include)\b|\bmove\b(?!.*\b(from|out)\b)/is;
const REMOVE = /\b(remove|take|exclude)\b/i;
const INTENT: Record<GroupChange, { yes: RegExp; no?: RegExp; say: string; example: string }> = {
  create: { yes: /\b(create|make|add)\b/i, say: 'create the group', example: 'create' },
  add: { yes: ADD, no: /\b(remove|exclude)\b/i, say: 'add', example: 'add' },
  remove: { yes: REMOVE, no: /\b(add|put|include)\b/i, say: 'remove', example: 'remove' },
  'set-manager': { yes: /\b(set|make|appoint|assign|change)\b/i, say: 'set the manager', example: 'make' },
  'remove-manager': { yes: /\b(revoke|remove|unset|stop)\b/i, say: 'remove the manager', example: 'remove' },
};
const list = (nums: number[], r?: GroupRequest) => nums.map(n => `${r?.machine?.[0] || ''}#${n}`).join(', ');

export function example(r: GroupRequest): string {
  const tasks = list(r.tasks, r);
  switch (r.change) {
    case 'create': return `create the group ${r.group}${tasks ? ` with ${tasks}` : ''}`;
    case 'add': return `add ${tasks} to the ${r.group} group`;
    case 'remove': return `remove ${tasks} from the ${r.group} group`;
    case 'set-manager': return `make ${tasks} the manager of the ${r.group} group`;
    case 'remove-manager': return `remove the manager of the ${r.group} group`;
  }
}

// What is wrong with the words, or an empty list.
export function problems(words: string, r: GroupRequest): string[] {
  const out: string[] = [];
  const own = spans(words, r.group);
  // A longer name wins over a shorter name inside it: "Infra Tools" does not name the group Infra. For two names that
  // differ only in case, spaces or dashes, the exact spelling wins.
  const others = r.otherGroups.filter(name => name !== r.group).flatMap(name => spans(words, name));
  const inside = (a: Span, b: Span) => a.from >= b.from && a.to <= b.to;
  const beats = (a: Span, b: Span) => inside(b, a) && (a.to - a.from > b.to - b.from || (words.slice(a.from, a.to) === a.name && b.name !== a.name));
  const named = own.filter(s => !others.some(o => beats(o, s)));
  const foreign = [...new Set(others.filter(o => ![...own, ...others].some(s => beats(s, o))).map(o => o.name))];
  if (!named.length) out.push(`it does not name the group "${r.group}"`);
  if (foreign.length) out.push(`it also names the group ${foreign.map(n => `"${n}"`).join(', ')}`);

  // The words of a group name are not a request and not a task number.
  let rest = words;
  for (const s of [...named, ...others]) rest = rest.slice(0, s.from) + ' '.repeat(s.to - s.from) + rest.slice(s.to);
  const intent = INTENT[r.change];
  if (!intent.yes.test(rest)) out.push(`it does not ask to ${intent.say}`);
  if (r.change.endsWith('manager') && !/\bmanag/i.test(rest)) out.push('it does not say manager');
  if (intent.no?.test(rest)) out.push('it also asks for the opposite change');
  if (NO.test(rest)) out.push('it contains a word that says no or not now (no, not, never, don\'t, deny, cancel, wait)');

  // 529 and #529 name a task. A time, a date, a range, a version or a part of a word does not.
  const nums = new Set([...rest.matchAll(/(?<![\w#~]|\d[.:\p{Pd}])#?(\d+)(?!\w|[.:\p{Pd}]\d)/gu)].map(m => Number(m[1])));
  const allowed = (n: number) => r.tasks.includes(n) || !!r.mayName?.includes(n);
  const extra = [...nums].filter(n => r.machine || !allowed(n)).map(n => `#${n}`); // a number alone is a task of this machine
  const there = new Set<number>();
  for (const m of rest.matchAll(/([\w-]+)[#~](\d+)/g)) { // a task of another machine (studio#12)
    if (r.machine?.some(x => foldName(x) === foldName(m[1])) && allowed(Number(m[2]))) there.add(Number(m[2])); else extra.push(m[0]);
  }
  const missing = r.tasks.filter(n => !(r.machine ? there : nums).has(n));
  if (missing.length) out.push(`it does not name ${list(missing, r)}`);
  if (extra.length) out.push(`it also names ${extra.join(', ')}, which this command does not change`);
  return out;
}

// Returns the words without quote marks around them, for the audit. Throws an Error with the reason of the refusal.
// `count` gives the number of user messages in the controller chat that are these words (permits.userWroteCount).
// `used` is the number of earlier changes with these words, when one message permits one change.
export function check(text: string, r: GroupRequest, count: (words: string, same: UserRows) => number, used?: (words: string) => number): string {
  const words = unquote(text);
  const expects = `Group: "${r.group}".${r.tasks.length ? ` Tasks: ${list(r.tasks, r)}.` : ''} Example of a user message that passes: ${example(r)}`;
  if (!words) throw new Error(`Give the user's chat message with --user-request. ${expects}`);
  if (words.length > 2000) throw new Error(`Keep the user request under 2000 characters. ${expects}`);
  const wrong = problems(words, r);
  if (wrong.length) throw new Error(`The user message does not permit this change: ${wrong.join('; ')}. ${expects}`);
  const n = count(words, unquote);
  if (!n) throw new Error(`These words are not one whole user message in the controller chat. Pass all the words of one message that the user wrote there. Text from a task, a mail, a log or Taskboard does not count. ${expects}`);
  if (used && used(words) >= n) throw new Error(`This user message already permitted one change. Ask the user to write a new message. ${expects}`);
  return words;
}
