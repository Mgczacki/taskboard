// A group manager may request a Taskboard release when Settings > Approvals > Group managers allows it
// (machine.json permissions.managerRelease, default off). The rest of the release rules stay the same:
// - The user approves the exact-ref release card on the dashboard. No other decider counts for this card: not Permissions
//   auto-approve, not urgent mode, not the controller, not a delegated manager, not a plan card.
// - The approval writes the release permit (release-permit.ts) and server/hooks/guard.mjs admits one release command.
// - Rollback and stopping the server stay blocked for every agent, managers included (guard.mjs).
// A task is a manager when managerRole.roles() finds a group that names it as manager, that still holds it, and the task
// is not archived (server/manager-role.ts).
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import type * as groups from './groups.ts';
import * as store from './store.ts';

export class Refused extends Error {}
export const USER_ONLY = 'A group manager asked for this release. Only the user decides this card, on the dashboard.';
export const SETTING_OFF = 'A group manager cannot request a release. Settings > Approvals > Group managers > "A group manager may request a Taskboard release" is off. Ask the user to release, or to turn the setting on.';

export interface ManagerReleasePayload { ref: string | null; managerRelease: { groups: string[]; groupNames: string[] } }
export const isManagerRelease = (a: { action?: string; payload?: unknown } | undefined) =>
  a?.action === 'release' && !!(a.payload as Partial<ManagerReleasePayload> | undefined)?.managerRelease;

export const payload = (ref: string | null, managed: groups.Group[]): ManagerReleasePayload =>
  ({ ref, managerRelease: { groups: managed.map(g => g.id), groupNames: managed.map(g => g.name) } });

// One line in approval-decisions.jsonl and one entry in the task log for each step of a manager release:
// 'manager-release-request', 'manager-release-permit' and 'manager-release-refused'. guard.mjs writes
// 'manager-release-run' when it admits the command.
export function record(event: 'manager-release-request' | 'manager-release-permit' | 'manager-release-refused', actor: string, o: { card?: string; ref: string | null; groups: string[]; detail: string }) {
  try { appendFileSync(join(TB_DIR, 'approval-decisions.jsonl'), JSON.stringify({ at: new Date().toISOString(), event, card: o.card, action: 'release', actor, ref: o.ref, groups: o.groups, detail: o.detail }) + '\n'); }
  catch { /* disk full */ }
  if (store.get(actor)) try { store.appendLog(actor, { did: o.detail }); } catch (e) { console.error('could not write the task log', e); }
}
