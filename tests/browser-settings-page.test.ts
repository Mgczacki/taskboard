// The page side of the settings of this app or browser (web/src/browserSettings.ts), with a stand-in for the browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const saved = new Map<string, string>(), posts: any[] = [];
const events = new EventTarget();
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } },
  addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events),
  location: { protocol: 'http:', host: 'test', search: '', hash: '' },
  WebSocket: class { close() {} send() {} },
  requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  fetch: async (path: string, o?: { body?: string }) => { if (path === '/api/browser-settings') posts.push(JSON.parse(o!.body!)); return new Response('{}'); },
});

test('the page applies each change once and reports its values', async () => {
  const { applyBrowserSettings, reportBrowserSettings } = await import('../web/src/browserSettings.ts');
  const { BROWSER_SETTINGS } = await import('../shared/browser-settings.ts');
  const { confirmEnd, setConfirmEnd } = await import('../web/src/api.ts');
  const { keysOf } = await import('../web/src/keys.ts');
  const { glassSetting } = await import('../web/src/controllerView.ts');
  applyBrowserSettings({});
  for (const d of BROWSER_SETTINGS) assert.deepEqual(posts[0].values[d.name], d.def, `${d.name}: the default on the server is the default of the page`);
  assert.deepEqual(posts[0].values['keyboardShortcuts.sidebar'], ['Meta+KeyS']);
  let told = 0; events.addEventListener('taskboard:browser-settings', () => { told++; });
  const set = { confirmEnd: { value: true, at: 5 }, controllerGlass: { value: 30, at: 6 }, 'keyboardShortcuts.sidebar': { value: ['Ctrl+Alt+KeyB'], at: 7 } };
  applyBrowserSettings(set);
  assert.deepEqual([confirmEnd(), glassSetting().see, keysOf('sidebar'), told], [true, 30, ['Ctrl+Alt+KeyB'], 1]);
  assert.equal(posts.at(-1).values.confirmEnd, true);
  // the user changes it back here: the old change does not come again at the next connection
  setConfirmEnd(false); reportBrowserSettings();
  applyBrowserSettings(set);
  assert.equal(confirmEnd(), false);
  applyBrowserSettings({ ...set, confirmEnd: { value: true, at: 8 } });
  assert.equal(confirmEnd(), true);
});
