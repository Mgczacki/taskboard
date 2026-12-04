// The last status report of each group manager (`tb manager report`). The dashboard shows it in the group drop-down.
// A report is task text for the user to read. It is never an approval and changes no task.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import * as role from './manager-role.ts';

export const FIELDS = ['works', 'broken', 'blocked', 'decisions'] as const;
export type Report = { at: string; task: string } & Record<typeof FIELDS[number], string>;
const file = join(TB_DIR, 'manager-reports.json');
const load = (): Record<string, Report> => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };

export const get = (group: string): Report | undefined => load()[group];
export function save(actor: string, group: string, input: Record<string, unknown>): Report {
  if (!role.roles(actor).some(g => g.id === group)) throw new Error('Only the manager of this group can report on it.');
  const text = Object.fromEntries(FIELDS.map(f => [f, typeof input[f] === 'string' ? (input[f] as string).trim() : ''])) as Record<typeof FIELDS[number], string>;
  if (!FIELDS.some(f => text[f])) throw new Error('Give at least one of --works, --broken, --blocked and --decisions.');
  if (FIELDS.some(f => text[f].length > 2000)) throw new Error('Keep each part of the report under 2000 characters.');
  const report: Report = { at: new Date().toISOString(), task: actor, ...text };
  writeFileSync(file, JSON.stringify({ ...load(), [group]: report }, null, 2), { mode: 0o600 });
  return report;
}
