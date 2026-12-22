// A record of refused tool calls and refused permit requests: one JSON line each in TB_DIR/refusals.jsonl.
// The guard (server/hooks/guard.mjs) appends its own denials. The server appends permit validation refusals and the
// refusals that an agent's own permission check made (events.ts recordCommandRefusal). approvals.json keeps only the
// last 100 closed cards, so without this file a review of last week's refusals had to read the agent transcripts.
// `tb refusals [--days N]` and GET /api/refusals read it. Nothing here asks the user for a decision.
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';

export interface RefusalEntry {
  at: string;
  // guard: Taskboard's PreToolUse guard. permit: Taskboard refused a permit request. agent: the agent's own check
  source: 'guard' | 'permit' | 'agent';
  agent?: string;
  task: string;
  rules?: string[];
  command?: string;
  reason?: string;
  // what Taskboard did next, for example "permit 1234abcd created" or "card 89abcdef"
  outcome?: string;
}

export const FILE = () => join(TB_DIR, 'refusals.jsonl');
const MAX_BYTES = 8 * 1024 * 1024;

export function record(entry: Omit<RefusalEntry, 'at'> & { at?: string }, file = FILE()) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry, command: entry.command?.slice(0, 2000), reason: entry.reason?.slice(0, 1000) }) + '\n';
  try {
    appendFileSync(file, line);
    // keep the newer half when the file grows past the limit
    if (statSync(file).size > MAX_BYTES) {
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, text.slice(text.indexOf('\n', text.length / 2) + 1));
    }
  } catch (e) { console.error('could not record a refusal', e); }
}

export function read(sinceMs: number, file = FILE()): RefusalEntry[] {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const since = new Date(sinceMs).toISOString();
  return text.split('\n').flatMap(line => {
    try { const e = JSON.parse(line) as RefusalEntry; return e.at >= since ? [e] : []; } catch { return []; }
  });
}

// The number of refusals for each source and rule, the largest first
export function summary(entries: RefusalEntry[]): { source: string; rule: string; count: number; tasks: number }[] {
  const groups = new Map<string, { source: string; rule: string; count: number; tasks: Set<string> }>();
  for (const e of entries) for (const rule of e.rules?.length ? e.rules : [e.reason?.split('.')[0] || 'unknown']) {
    const key = `${e.source}\u0000${rule}`;
    const g = groups.get(key) || { source: e.source, rule, count: 0, tasks: new Set<string>() };
    g.count++; g.tasks.add(e.task); groups.set(key, g);
  }
  return [...groups.values()].map(g => ({ source: g.source, rule: g.rule, count: g.count, tasks: g.tasks.size })).sort((a, b) => b.count - a.count);
}
