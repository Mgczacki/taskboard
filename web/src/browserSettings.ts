// The settings of this app or browser that the controller can change (server/browser-settings.ts). The page reports its
// values to the server, and applies each change from the server once, by its time.
import { BROWSER_SETTINGS, KEY_PREFIX, type BrowserValue } from '../../shared/browser-settings';
import { autoReload, confirmEnd, setAutoReload, setConfirmEnd } from './api';
import { cardNotify, cardSound, setCardNotify, setCardSound } from './cardAlert';
import { glassSetting, setGlass, setWindowSee, windowSee } from './controllerView';
import { ACTIONS, CTX_NAME, keysOf, setKeys } from './keys';
import { perfOn, setPerfOn } from './perfStats';
import { infoDefault, setInfoDefault } from './taskNotices';
import { setWebglOn, webglOn } from './terminalRenderer';

const ACCESS: Record<string, [() => BrowserValue, (v: any) => void]> = {
  confirmEnd: [confirmEnd, setConfirmEnd], cardNotify: [cardNotify, setCardNotify], cardSound: [cardSound, setCardSound],
  controllerGlass: [() => glassSetting().see, v => setGlass({ see: v })], 'controllerGlass.blur': [() => glassSetting().blur, v => setGlass({ blur: v })],
  'controllerGlass.text': [() => glassSetting().text, v => setGlass({ text: v })], 'controllerGlass.tint': [() => glassSetting().tint, v => setGlass({ tint: v })],
  windowSee: [() => windowSee().on, v => setWindowSee({ on: v })], 'windowSee.opacity': [() => windowSee().opacity, v => setWindowSee({ opacity: v })],
  taskInfoDefault: [infoDefault, setInfoDefault], autoReload: [autoReload, setAutoReload], termWebgl: [webglOn, setWebglOn], perfMonitor: [perfOn, setPerfOn],
};
const APPLIED = 'tb-settings-applied';
const applied = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(APPLIED) || '{}') || {}; } catch { return {}; } };

let last = '';
export function reportBrowserSettings() {
  const values: Record<string, BrowserValue> = {}, labels: Record<string, string> = {};
  for (const d of BROWSER_SETTINGS) values[d.name] = ACCESS[d.name][0]();
  for (const a of ACTIONS) { values[KEY_PREFIX + a.id] = keysOf(a.id); labels[KEY_PREFIX + a.id] = `Keys for: ${CTX_NAME[a.ctx]}, ${a.label}`; }
  const body = JSON.stringify({ values, labels });
  if (body === last) return;
  last = body;
  fetch('/api/browser-settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => { last = ''; });
}
export function applyBrowserSettings(set: Record<string, { value: BrowserValue; at: number }>) {
  const done = applied();
  let changed = false;
  for (const [name, { value, at }] of Object.entries(set || {}).sort((a, b) => a[1].at - b[1].at)) {
    if (at <= (done[name] || 0)) continue;
    if (name.startsWith(KEY_PREFIX)) setKeys(name.slice(KEY_PREFIX.length), value as string[]); else ACCESS[name]?.[1](value);
    done[name] = at; changed = true;
  }
  if (changed) { try { localStorage.setItem(APPLIED, JSON.stringify(done)); } catch { /* storage off */ } dispatchEvent(new CustomEvent('taskboard:browser-settings')); }
  reportBrowserSettings();
}
// The user changes these settings in several places, so the page compares them when it loses the focus or closes.
addEventListener('blur', reportBrowserSettings);
addEventListener('pagehide', reportBrowserSettings);
