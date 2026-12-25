// The settings that each app or browser keeps for itself (Settings > This app or browser). The server knows their names
// and types, so that the controller can change them (server/browser-settings.ts, web/src/browserSettings.ts).
// The keyboard shortcuts are not here: the dashboard reports them as keyboardShortcuts.<action>.
export interface BrowserSettingDef { name: string; type: 'bool' | 'number' | 'choice'; def: boolean | number | string; choices?: string[]; words?: string }
export const BROWSER_SETTINGS: BrowserSettingDef[] = [
  { name: 'confirmEnd', type: 'bool', def: false },
  { name: 'cardNotify', type: 'bool', def: false },
  { name: 'cardSound', type: 'bool', def: false },
  { name: 'controllerGlass', type: 'number', def: 0, words: 'percent, 0 is opaque' },
  { name: 'controllerGlass.blur', type: 'number', def: 0, words: 'blur of the page behind, 0 to 30' },
  { name: 'controllerGlass.text', type: 'choice', def: 'auto', choices: ['auto', 'normal', 'shadow', 'bold', 'outline'] },
  { name: 'controllerGlass.tint', type: 'choice', def: 'panel', choices: ['panel', 'page'] },
  { name: 'windowSee', type: 'bool', def: false },
  { name: 'windowSee.opacity', type: 'number', def: 85, words: 'percent, 40 to 95' },
  { name: 'taskInfoDefault', type: 'choice', def: 'auto', choices: ['auto', 'open', 'closed'] },
  { name: 'autoReload', type: 'bool', def: true },
  { name: 'termWebgl', type: 'bool', def: true },
  { name: 'perfMonitor', type: 'bool', def: false },
];
export const KEY_PREFIX = 'keyboardShortcuts.';
export type BrowserValue = boolean | number | string | string[];
