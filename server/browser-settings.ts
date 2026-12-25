// The settings that each app or browser keeps for itself. The server cannot read them, so:
// - each dashboard reports its values when it connects and when the user changes one (values: the last report);
// - a change by the controller goes to every open dashboard, and to each other one when it connects next (set). A
//   dashboard applies each change once, by its time.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import { BROWSER_SETTINGS, KEY_PREFIX, type BrowserValue } from '../shared/browser-settings.ts';

interface State { values: Record<string, BrowserValue>; labels: Record<string, string>; set: Record<string, { value: BrowserValue; at: number }> }
const FILE = join(TB_DIR, 'browser-settings.json');
const state: State = { values: {}, labels: {}, set: {}, ...(() => { try { return JSON.parse(readFileSync(FILE, 'utf8')); } catch { return {}; } })() };
const save = () => writeFileSync(FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
const listeners = new Set<() => void>();
export const onSet = (fn: () => void) => { listeners.add(fn); };
export const message = () => JSON.stringify({ type: 'browserSettings', set: state.set });

const isKeys = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 10 && v.every(k => typeof k === 'string' && /^[A-Za-z0-9+]{1,60}$/.test(k));
const known = (name: string) => BROWSER_SETTINGS.find(s => s.name === name);
function valid(name: string, v: unknown): v is BrowserValue {
  const d = known(name);
  if (!d) return name.startsWith(KEY_PREFIX) && /^[\w.]{1,80}$/.test(name) && isKeys(v);
  return d.type === 'bool' ? typeof v === 'boolean' : d.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : d.choices!.includes(String(v));
}
export function report(input: any) {
  for (const [k, v] of Object.entries(input?.values || {})) if (valid(k, v)) state.values[k] = v;
  for (const [k, v] of Object.entries(input?.labels || {})) if (k.startsWith(KEY_PREFIX) && typeof v === 'string') state.labels[k] = v.slice(0, 200);
  save();
}
export function set(name: string, value: unknown) {
  if (!valid(name, value) || (!known(name) && !(name in state.values))) throw new Error(`Give a valid value for ${name}.`);
  state.values[name] = value;
  // a later change must have a later time, also in the same millisecond
  state.set[name] = { value, at: Math.max(Date.now(), (state.set[name]?.at || 0) + 1) };
  save(); listeners.forEach(f => f());
}
export const all = () => [
  ...BROWSER_SETTINGS.map(d => ({ ...d, value: state.values[d.name] ?? d.def, label: '' })),
  ...Object.keys(state.values).filter(k => k.startsWith(KEY_PREFIX)).map(name => ({ name, type: 'list' as const, value: state.values[name], label: state.labels[name] || '', choices: undefined, words: 'keys such as Ctrl+Alt+KeyG' })),
];
