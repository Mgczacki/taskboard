// Antigravity's feedback survey ("HaTS": the agy binary 1.5.27 has hats-survey-sample-percent 5 and a cooldown of 30
// days) asks in the terminal how well the agent does, with the ratings 0 to 5. The agent waits until a person answers.
// Taskboard turns the survey off in settings.json (agents.ts installAgyPlugin, showFeedbackSurvey: false), but a running
// agy keeps the value that it read at start (observed). For those sessions, this module dismisses the survey.
//
// Taskboard has no saved screen of the survey (unknown layout), so the check is strict. It acts only when the bottom
// of the screen shows all three of:
// - words of a feedback question (feedback, survey, "how well", "how satisfied", "how likely", "rate", "rating");
// - the ratings 0, 1, 2, 3, 4 and 5 in order, on one row or as numbered options;
// - a way to dismiss: an option such as "Dismiss", "Skip", "Not now" or "No thanks", or a hint "esc to dismiss/skip".
// It never presses a digit, so it never sends a rating. Without a dismiss control, the person answers it.
import * as store from './store.ts';
import type { Task } from './store.ts';

export type SurveyAction = { keys: string[]; label: string } | null;
const QUESTION = /\bfeedback\b|\bsurvey\b|how (?:well|satisfied|likely|would you rate|is .{1,40} doing)|\brat(?:e|ing)\b/i;
const DISMISS_LABEL = /^(?:dismiss|skip|not now|no,? thanks|close|maybe later|don['’]t ask again)\b/i;
const DISMISS_HINT = /\besc(?:ape)?\s*(?:to|:|·)?\s*(?:dismiss|skip|close)\b/i;
const MARKS = /^[❯>›▶●]\s*/;

function scale(rows: string[]): boolean {
  // one row with the numbers 0 1 2 3 4 5 next to each other ("0  1  2  3  4  5", "[0] [1] … [5]")
  if (rows.some(r => ` ${(r.match(/\d+/g) || []).join(' ')} `.includes(' 0 1 2 3 4 5 '))) return true;
  // numbered options "0. ..." to "5. ..." on their own rows, in order
  const nums = rows.map(r => /^\s*(?:[❯>›▶●]\s*)?(\d)[.)](?:\s|$)/.exec(r)?.[1]).filter(Boolean).join('');
  return nums.includes('012345');
}

// What to press to dismiss the survey on this screen, or null. screen: the plain text of the visible screen.
export function surveyAction(screen: string): SurveyAction {
  const rows = screen.split('\n').filter(r => r.trim()).slice(-20);
  const text = rows.join('\n');
  if (!QUESTION.test(text) || !scale(rows)) return null;
  // a dismiss option in a list: move the highlight to it with arrows, then Enter
  // The input box of agy is a ">" row between two rules: a row next to a rule is never taken for the highlight, and the
  // list between the highlight and the option must not cross a rule.
  const rule = (i: number) => /^\s*[─━]{10,}/.test(rows[i] || '');
  // a row of the input box: between two rules, and the first row after the upper rule has the prompt mark
  const inBox = (i: number) => {
    let top = i - 1; while (top >= 0 && !rule(top)) top--;
    let end = i + 1; while (end < rows.length && !rule(end)) end++;
    return top >= 0 && end < rows.length && /^[>!](?:\s|$)/.test(rows[top + 1] || '');
  };
  const options = rows.map((r, i) => ({ i, label: r.trim().replace(MARKS, '').replace(/^\d[.)]\s*/, '').trim() }));
  const dismiss = options.find(o => DISMISS_LABEL.test(o.label) && !inBox(o.i));
  const selected = options.find(o => /^\s*[❯>›▶]\s/.test(rows[o.i]) && !inBox(o.i));
  if (dismiss && selected) {
    const from = Math.min(dismiss.i, selected.i), to = Math.max(dismiss.i, selected.i);
    const steps = to - from;
    if (steps <= 10 && !rows.slice(from, to + 1).some((_, k) => rule(from + k)))
      return { keys: [...Array(steps).fill(dismiss.i > selected.i ? 'Down' : 'Up'), 'Enter'], label: dismiss.label };
  }
  if (DISMISS_HINT.test(text)) return { keys: ['Escape'], label: 'Esc (dismiss)' };
  return null;
}

const last = new Map<string, number>();
export interface SurveyIO { tmux: (...args: string[]) => Promise<string>; capture: (session: string) => Promise<string>; wait: (ms: number) => Promise<void>; now: () => number }
// Dismisses the survey of an Antigravity task. Reads the screen again before each key. At most once each 15 s per task.
export async function dismissSurvey(t: Task, screen: string, io: SurveyIO): Promise<boolean> {
  if (t.agent !== 'antigravity') return false;
  const first = surveyAction(screen);
  if (!first || io.now() - (last.get(t.id) || 0) < 15_000) return false;
  last.set(t.id, io.now());
  const target = '=' + t.session + ':';
  // one key at a time, from a new screen read each time: Enter or Esc only when that is the whole plan, and each arrow
  // must bring the highlight closer to the dismiss option
  let left = first.keys.length, label = first.label;
  for (let i = 0; i < 12; i++) {
    const now = i ? surveyAction(await io.capture(t.session)) : first;
    if (!now) return false;
    if (now.keys.length >= left && i) return false;
    left = now.keys.length; label = now.label;
    await io.tmux('send-keys', '-t', target, now.keys[0]);
    await io.wait(250);
    if (now.keys.length === 1) break;
  }
  if (left !== 1) return false;
  store.appendLog(t.id, {
    did: `Dismissed the Antigravity feedback survey with "${label}". Taskboard sent no rating.`,
    next: 'The agent continues. New Antigravity sessions start with the survey turned off.',
  });
  return true;
}
