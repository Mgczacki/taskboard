// The autonomy setting of a task or a group (autonomy.ts). Only the dashboard changes it: an agent that could turn it
// on, or write the policy, would give itself the user's permission.
import type { Express, Request } from 'express';
import * as autonomy from './autonomy.ts';
import * as groups from './groups.ts';
import * as store from './store.ts';

export function mount(app: Express, deps: { dashboard: (req: Request) => boolean; view: (t: store.Task) => unknown }) {
  const refused = { error: 'Only the user changes autonomous work, on the dashboard.' };
  app.post('/api/tasks/:id/autonomy', (req, res) => {
    if (!deps.dashboard(req)) return res.status(403).json(refused);
    const t = store.get(req.params.id);
    if (!t || t.role === 'controller') return res.status(404).json({ error: 'No such task.' });
    const value = req.body?.value;
    if (!['on', 'off', 'default'].includes(value)) return res.status(400).json({ error: 'Give on, off or default.' });
    try {
      const policy = req.body.policy === undefined ? t.autonomyPolicy : autonomy.checkPolicy(req.body.policy) || undefined;
      store.update(t.id, { autonomy: value === 'default' ? undefined : value, autonomyPolicy: policy });
      store.appendLog(t.id, { did: `The user set autonomous work to ${value} on the dashboard.` });
      res.json(deps.view(store.get(t.id)!));
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });
  app.post('/api/groups/:id/autonomy', (req, res) => {
    if (!deps.dashboard(req)) return res.status(403).json(refused);
    const g = groups.get(req.params.id);
    if (!g) return res.status(404).json({ error: 'No such group.' });
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'on must be true or false.' });
    try {
      const policy = req.body.policy === undefined ? g.autonomy?.policy || '' : autonomy.checkPolicy(req.body.policy);
      res.json(groups.update(g.id, { autonomy: { on: req.body.on, policy, at: new Date().toISOString() } }));
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });
}
