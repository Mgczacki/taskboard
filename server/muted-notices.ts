// Item A of task 537: notices that need no action from the user do not go to the controller chat when Settings >
// "Mute notices that need no action" (permissions.muteNoActionNotices) is on. They go to muted-notices.jsonl, and
// tb board shows them (GET /api/muted-notices).
//
// The muted kinds (observed in the controller transcript, 2026-12-14 to 12-21):
// - 'delivery wait': "Message delivery waits for #N" files (message-queue.ts tellSupervisors). Taskboard keeps
//   trying by itself.
// - 'manager heartbeat': "Manager #N of G has K events pending and has not updated for 30 minutes"
//   (manager-events.ts).
// Cards, questions, sign-in requests, releases, permit results and manager reports are not muted.
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import * as machine from './machine.ts';

export type MutedKind = 'delivery wait' | 'manager heartbeat';
export interface MutedNotice { at: string; kind: MutedKind; task?: string; num?: number; text: string }

export const FILE = () => join(TB_DIR, 'muted-notices.jsonl');
const MAX_BYTES = 4 * 1024 * 1024;

export const on = () => machine.get().permissions.muteNoActionNotices === true;

// true: the notice is muted and recorded; the caller does not send it. false: send it as before.
export function mute(n: Omit<MutedNotice, 'at'>, file = FILE(), isOn = on()): boolean {
  if (!isOn) return false;
  try {
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...n, text: n.text.slice(0, 1000) }) + '\n');
    if (statSync(file).size > MAX_BYTES) { const lines = readFileSync(file, 'utf8').trim().split('\n'); writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n'); }
    return true;
  } catch (e) { console.error('could not record a muted notice', e); return false; } // a notice is never lost
}

export function read(sinceMs = 0, file = FILE()): MutedNotice[] {
  let text = ''; try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out: MutedNotice[] = [];
  for (const line of text.split('\n')) { try { const n = JSON.parse(line) as MutedNotice; if (Date.parse(n.at) >= sinceMs) out.push(n); } catch { /* a cut line */ } }
  return out;
}

// For tb board: the count of the last 24 hours by kind, and the last `limit` notices.
export function summary(now = Date.now(), limit = 20, file = FILE()) {
  const day = read(now - 24 * 3600_000, file);
  const byKind: Record<string, number> = {};
  for (const n of day) byKind[n.kind] = (byKind[n.kind] || 0) + 1;
  return { on: on(), day: day.length, byKind, last: day.slice(-limit) };
}
