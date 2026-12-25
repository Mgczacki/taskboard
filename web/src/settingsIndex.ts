// The sections of the Settings page, their groups and their settings, in page order. The side list and the search box
// read this list. Each `label` is the text that the page shows for the setting. `words` adds search terms that are
// not in the label. A section with no settings is hidden.

import { PERMISSION_TYPES } from '../../shared/permission-policy';
export interface SettingDef { id: string; label: string; words?: string }
export interface GroupDef { id: string; title?: string; settings: SettingDef[] }
export interface SectionDef { id: string; title: string; help: string; groups: GroupDef[] }

export const SECTIONS: SectionDef[] = [
  { id: 'permissions', title: 'Permissions', help: 'Choose which new approval cards Taskboard approves automatically.', groups: [
    { id: 'permissionTypes', settings: [
      ...PERMISSION_TYPES.map(row => ({ id: `permission-${row.id}`, label: row.label, words: `${row.id} auto approve manual permissions` })),
    ] },
  ] },
  { id: 'approvals', title: 'Approvals', help: 'What the controller and other agents can do without your approval.', groups: [
    { id: 'tasks', title: 'Managing tasks', settings: [
      { id: 'controllerManagesTasks', label: 'The controller may create and manage tasks without asking', words: 'tb new send park archive resume approval' },
      { id: 'agentsManageTasks', label: 'Other agents may start, type into, set aside and archive tasks without asking', words: 'tb approval' },
      { id: 'allTaskCommunication', label: 'Tasks may send messages and outbox files to any other task, and controllers may send messages to controllers of paired machines, without a card', words: 'cross group manager tb send tb doc send tb doc read named outbox file controller note paired machine' },
    ] },
    { id: 'controllerLinks', title: 'Controllers of other machines', settings: [
      { id: 'controllerNotes', label: 'Controllers of paired machines may send notes to each other without a card', words: 'tb send controller note relay machine message' },
    ] },
    { id: 'controllerApprovals', title: 'Controller approvals', settings: [
      { id: 'controllerApprovalKinds', label: 'Let the controller approve this kind when I ask in the chat', words: 'tb approve merge push force push release restart scope permit message draft chat' },
    ] },
    { id: 'groupManagers', title: 'Group managers', settings: [
      { id: 'managerRelease', label: 'A group manager may request a Taskboard release', words: 'manager release tb release-request card approval dashboard group' },
    ] },
    { id: 'allowRules', title: 'Allow always rules', settings: [
      { id: 'allowRulesList', label: 'Tasks that may type into other tasks, or send documents to them, without a card', words: 'allow always rule revoke tb send tb doc send document message between tasks pair both directions any task rate limit group manager built in' },
    ] },
    { id: 'standingRules', title: 'Standing approvals', settings: [
      { id: 'standingRulesList', label: 'Allow one action for one task and target, up to a daily limit', words: 'standing approval rule push deploy dev catalog stage daily limit manager' },
    ] },
    { id: 'scopes', title: 'Scope requests', settings: [
      { id: 'scopeLimit', label: 'Limit attached scopes per task', words: 'read folders worktree count maximum off unlimited approval' },
    ] },
    { id: 'permits', title: 'Permit requests', settings: [
      { id: 'permitRequestLimits', label: 'Limit permit requests per task', words: 'permit rate limit 10 minutes 24 hours off failed denied' },
      { id: 'controllerApprovesPermits', label: 'The controller may approve low risk suggestions', words: 'permit approval risk' },
      { id: 'controllerTypesUserInput', label: 'The controller may type my input into a task', words: 'remote input shell command slash controller chat type confirm away phone' },
      { id: 'muteNoActionNotices', label: 'Mute notices that need no action', words: 'mute quiet notice delivery wait heartbeat manager controller chat board log' },
      { id: 'holdPermissionHook', label: 'Answer Claude Code permission questions on the Waiting page', words: 'waiting inbox question hook permission dialog' },
      { id: 'confirmRisk', label: 'Ask again before Taskboard sends a risky answer on a waiting card', words: 'confirm wide access always allow rule installs software credit ends session exit' },
      { id: 'permitFolders', label: 'Extra folders for permit steps', words: 'permit path working folder shell' },
    ] },
  ] },
  { id: 'pushes', title: 'Pushes', help: 'When agents can ask to push task branches, and which repositories and branches Taskboard treats as yours or protected.', groups: [
    { id: 'pushes', settings: [
      { id: 'pushTaskBranches', label: 'Pushes of task branches to my own repositories', words: 'git github ask never' },
      { id: 'ownRepositories', label: 'Other repositories I own, one owner/repository per line', words: 'git github' },
      { id: 'protectedBranches', label: 'Extra protected branches, one per line', words: 'git main master' },
      { id: 'pushHistory', label: 'Push history', words: 'git log' },
    ] },
  ] },
  { id: 'controller', title: 'Controller', help: 'The controller of this machine: its name, its agent, how it starts, its permission prompts, its model and Remote Control.', groups: [
    { id: 'controller', settings: [
      { id: 'machineName', label: 'This machine', words: 'name host' },
      { id: 'controllerAutostart', label: 'Start the controller with Taskboard and keep it running', words: 'autostart restart' },
      { id: 'controllerAgent', label: 'Controller agent', words: 'claude code codex antigravity agy switch agents.md' },
      { id: 'controllerSkipPermissions', label: 'Controller: skip permission prompts', words: '--dangerously-skip-permissions --dangerously-bypass-approvals-and-sandbox dangerously bypass skip permissions prompts approvals sandbox' },
      { id: 'controllerModel', label: 'Controller model for', words: 'model claude codex' },
      { id: 'remoteControl', label: 'Remote Control: reach the controller from the Claude app as', words: 'mobile phone link' },
    ] },
  ] },
  { id: 'server', title: 'Taskboard server', help: 'Restart the installed Taskboard server. Agent sessions keep running in tmux. Quitting the Taskboard app does not stop the server.', groups: [
    { id: 'restart', settings: [
      { id: 'restartServer', label: 'Restart Taskboard', words: 'restart reload server tb restart launchd' },
      { id: 'serverStarts', label: 'Server starts', words: 'uptime crash crashes history start stop reason release quit app launchd login' },
    ] },
    { id: 'processes', title: 'Processes', settings: [
      { id: 'processes', label: 'Processes', words: 'cpu memory energy power top ps htop activity monitor tb# agents chrome tmux' },
    ] },
  ] },
  { id: 'phone', title: 'Phone access', help: 'Reach this Taskboard from your phone through Tailscale, with a pairing code for each phone.', groups: [
    { id: 'phone', settings: [
      { id: 'phoneAccess', label: 'Turn on phone access', words: 'android mobile pwa app tailscale serve https port listener tailnet funnel' },
      { id: 'phonePair', label: 'Make a pairing code', words: 'pair code device add phone' },
      { id: 'phoneDevices', label: 'Paired phones', words: 'revoke device push notifications forget' },
    ] },
  ] },
  { id: 'link', title: 'Machine link', help: 'Link the Taskboards of your machines through Tailscale, with a pairing code.', groups: [
    { id: 'link', settings: [
      { id: 'linkOn', label: 'Link machines over Tailscale', words: 'tailscale tailnet machine computer mac linux pair peer port 4318 network remote' },
      { id: 'linkPair', label: 'Pair a machine', words: 'pair code machine add link' },
      { id: 'linkMachines', label: 'Linked machines', words: 'remove unlink machine online offline' },
      { id: 'machinePages', label: 'Pages of other machines that are open here', words: 'localhost 127.0.0.1 port web page tunnel proxy close' },
    ] },
  ] },
  { id: 'accounts', title: 'Accounts and routing', help: 'The task limit for new accounts, and the rules that the controller uses to choose an agent and an account.', groups: [
    { id: 'accounts', title: 'Agents and accounts', settings: [
      { id: 'defaultMaxParallel', label: 'Default maximum tasks per account', words: 'limit parallel apply to all accounts' },
    ] },
    { id: 'routing', title: 'Task routing', settings: [
      { id: 'autoMoveOnLimit', label: 'Move tasks after an account limit', words: 'automatic credits same kind another kind off' },
      { id: 'routingRules', label: 'Rules for choosing an agent and account', words: 'routing controller' },
    ] },
  ] },
  { id: 'sessions', title: 'Agent sessions', help: 'How agent sessions start, how Taskboard reviews tool requests, and which agent answers questions about a session.', groups: [
    { id: 'start', settings: [
      { id: 'trustWorkspaces', label: 'Trust each task folder before an agent starts', words: 'workspace' },
      { id: 'autoReview', label: 'Review tool requests automatically', words: 'auto review permission' },
      { id: 'agySkipPermissions', label: 'Skip Antigravity task permission prompts', words: 'agy dangerously skip permissions sandbox' },
      { id: 'reviewAccount', label: 'Review account', words: 'auto review antigravity' },
      { id: 'reviewModel', label: 'Review model', words: 'auto review sonnet opus' },
    ] },
    { id: 'ask', title: 'BTW: side questions about a session', settings: [
      { id: 'askAgent', label: 'Agent', words: 'btw ask side question ? claude codex' },
      { id: 'askAccount', label: 'Account', words: 'btw ask side question ?' },
      { id: 'askModel', label: 'Model', words: 'btw ask side question ? sonnet haiku opus' },
    ] },
    { id: 'agentErrors', title: 'Model errors and auto-continue', settings: [
      { id: 'autoContinue', label: 'Auto-continue after a model error', words: 'overloaded 529 capacity rate limit retry stopped continue error api' },
      { id: 'autoContinueMessage', label: 'Auto-continue message', words: 'continue text prompt' },
      { id: 'autoContinueAccounts', label: 'Auto-continue for each account', words: 'account override' },
      { id: 'stallMinutes', label: 'Show a working task as stalled after', words: 'stall hang hung stuck spinner no output minutes' },
    ] },
  ] },
  { id: 'taskBrowsers', title: 'Task browsers', help: 'The Chrome browser of each task, the template profile that new task browsers copy, and which agents use them.', groups: [
    { id: 'agents', title: 'Agents', settings: [
      { id: 'browserClaude', label: 'Browser for Claude Code tasks', words: 'chrome mcp devtools task browser' },
      { id: 'browserCodex', label: 'Browser for Codex tasks', words: 'chrome mcp devtools chatgpt extension' },
      { id: 'claudeInChromeTasks', label: 'Claude in Chrome for Claude Code tasks', words: 'chrome extension no-chrome dialog detected prompt start' },
      { id: 'claudeInChromeController', label: 'Claude in Chrome for the controller', words: 'chrome extension no-chrome dialog detected prompt controller' },
      { id: 'chromePath', label: 'Chrome program', words: 'path binary chromium executable' },
      { id: 'browserIdleStop', label: 'Stop an unused task browser after', words: 'idle memory minutes timeout close' },
      { id: 'browserSharp', label: 'Picture of the Browser tab', words: 'sharp blurry pixel ratio density scale resolution hidpi retina' },
      { id: 'browserBackground', label: 'Use a normal Chrome in the Browser tab (macOS)', words: 'headless hidden background captcha cloudflare google sign-in login refused bot dock' },
      { id: 'browserAutoSwitch', label: 'Switch to new tabs and popups automatically', words: 'popup window open login oauth tab focus follow agent new tab' },
    ] },
    { id: 'template', title: 'Template profile', settings: [
      { id: 'templateBrowser', label: 'Template browser for sign-ins', words: 'profile cookies login copy accounts' },
      { id: 'signinSharing', label: 'Sign-in sharing', words: 'shared sign-ins cookies live sync sign out google accounts opt out' },
    ] },
  ] },
  { id: 'messages', title: 'Messages and integrations', help: 'The sign-ins that Taskboard uses, and who approves messages between you, your agents and other people.', groups: [
    { id: 'integrations', title: 'Integrations', settings: [
      { id: 'a2aNotes', label: 'A2A Notes (Slack)', words: 'slack sign-in connect setup integration' },
    ] },
    { id: 'levels', title: 'Messages from other people', settings: [
      { id: 'messageIncoming', label: 'Who lets an incoming message reach your agents', words: 'a2a notes slack level incoming' },
      { id: 'messageOutgoing', label: 'Who approves a message that your agents send', words: 'a2a notes slack level outgoing draft' },
      { id: 'checkBody', label: 'Check drafts for private working notes and internal terms', words: 'a2a notes slack flagged' },
      { id: 'trustedPeople', label: 'Trusted people', words: 'a2a notes slack trust person' },
    ] },
  ] },
  { id: 'rules', title: 'Rules files', help: 'The rules files that the controller and task sessions read.', groups: [
    { id: 'rules', settings: [
      { id: 'controllerRules', label: 'Controller rules', words: 'rules file instructions claude.md agents.md' },
      { id: 'taskRules', label: 'Task session rules', words: 'rules file instructions claude.md agents.md' },
    ] },
  ] },
  { id: 'browser', title: 'This app or browser', help: 'These choices are saved in this app or browser only.', groups: [
    { id: 'canvas', title: 'Canvas', settings: [
      { id: 'confirmEnd', label: 'Ask before ⏻ in a window header ends and archives the task', words: 'end archive confirm power' },
    ] },
    { id: 'cardAlerts', title: 'Notifications', settings: [
      { id: 'cardNotify', label: 'Desktop notification when a card arrives and this window does not have focus', words: 'notification notify alert approval card permit scope question pop-up popup stack waiting' },
      { id: 'cardSound', label: 'Sound when a card arrives and this window does not have focus', words: 'sound beep audio alert approval card permit scope question stack waiting' },
    ] },
    { id: 'controllerView', title: 'Controller view', settings: [
      { id: 'controllerGlass', label: 'See-through controller terminal', words: 'transparent transparency see-through glass ghost blur opacity background text strength shadow outline bold tint contrast slider presets' },
      { id: 'windowSee', label: 'Window see-through while the controller view is open', words: 'transparent translucent window desktop opacity see-through app' },
      { id: 'taskInfoDefault', label: 'Details of a task panel when you open it', words: 'collapse collapsed fold folded header compact bar details info notices task panel' },
    ] },
    { id: 'updates', title: 'Updates', settings: [
      { id: 'autoReload', label: 'Reload automatically when Taskboard is updated', words: 'release reload' },
    ] },
    { id: 'performance', title: 'Performance', settings: [
      { id: 'termWebgl', label: 'Draw terminals with WebGL', words: 'gpu webgl renderer terminal slow cpu draw fast' },
      { id: 'perfMonitor', label: 'Show the performance monitor', words: 'slow freeze lag cpu memory swap load event loop long task monitor' },
    ] },
  ] },
  { id: 'keys', title: 'Keyboard shortcuts', help: 'The keys for each action. These keys are saved in this app or browser only.', groups: [
    { id: 'keys', settings: [
      { id: 'keyboardShortcuts', label: 'Keyboard shortcuts', words: 'key keys hotkey shortcut' },
    ] },
  ] },
];

const fold = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');

// A test for one query: true when every word of the query is in the text. Null for an empty query.
export function matcher(query: string): ((text: string) => boolean) | null {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  return text => { const t = fold(text); return words.every(w => t.includes(w)); };
}

// The text that the search compares with the query: the section title, the group title, the label and the extra words.
export function settingText(id: string): string {
  for (const s of SECTIONS) for (const g of s.groups) for (const d of g.settings) if (d.id === id) return [s.title, g.title, d.label, d.words].filter(Boolean).join(' ');
  return '';
}

export interface SettingsFilter {
  query: string;
  shows(id: string): boolean;
  groupShows(sectionId: string, groupId: string): boolean;
  count(sectionId: string): number;
  total: number;
}

// Which settings the page shows for a query. `extra` adds search text that only the page knows, for example the
// names of the keyboard actions. An empty query shows every setting.
export function filterSettings(query: string, extra: Record<string, string> = {}): SettingsFilter {
  const test = matcher(query);
  const shown = new Set<string>();
  for (const s of SECTIONS) for (const g of s.groups) for (const d of g.settings) {
    if (!test || test(settingText(d.id)) || (extra[d.id] && test(extra[d.id]))) shown.add(d.id);
  }
  const section = (id: string) => SECTIONS.find(s => s.id === id);
  const groupShows = (sectionId: string, groupId: string) => !!section(sectionId)?.groups.find(g => g.id === groupId)?.settings.some(d => shown.has(d.id));
  const count = (sectionId: string) => section(sectionId)?.groups.reduce((n, g) => n + g.settings.filter(d => shown.has(d.id)).length, 0) || 0;
  return { query, shows: id => shown.has(id), groupShows, count, total: shown.size };
}
