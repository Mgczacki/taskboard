import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
  localStorage: storage, sessionStorage: storage, addEventListener: () => {}, removeEventListener: () => {},
  location: new URL('http://127.0.0.1/'), WebSocket: class { close() {} send() {} },
});
globals.window = globals;
const { StatusToChatButton, STATUS_TITLE, sendStatus, statusResultText } = await import('../web/src/components/StatusToChat.tsx');

const send = async () => ({ state: 'delivered' as const, chars: 10 });

test('the button shows its name, a short name in a tight toolbar, and Sending while it waits', () => {
  const html = renderToStaticMarkup(createElement(StatusToChatButton, { send, toast: () => {} }));
  assert.match(html, /^<button class="btn"[^>]*>⤴ Status to chat<\/button>$/);
  assert.ok(html.includes('aria-label="Status to chat"'));
  assert.ok(html.includes(`title="${STATUS_TITLE}"`));
  assert.match(renderToStaticMarkup(createElement(StatusToChatButton, { send, toast: () => {}, tight: true })), />⤴ Status<\/button>$/);
  const busy = renderToStaticMarkup(createElement(StatusToChatButton, { send, toast: () => {}, busy: true }));
  assert.match(busy, /disabled=""/);
  assert.match(busy, />Sending…<\/button>$/);
});

test('a press sends once and tells the user the result', async () => {
  const toasts: string[] = [];
  let calls = 0;
  await sendStatus(async () => { calls++; return { state: 'delivered', chars: 10 }; }, s => toasts.push(s));
  await sendStatus(async () => ({ state: 'queued', reason: 'The input box holds a draft.', chars: 10 }), s => toasts.push(s));
  await sendStatus(async () => ({ state: 'delivered', chars: 9000, file: '/s/status.md' }), s => toasts.push(s));
  await sendStatus(async () => { throw new Error('The controller is not running.'); }, s => toasts.push(s));
  assert.equal(calls, 1);
  assert.deepEqual(toasts, [
    'Status sent to the controller chat.',
    'Status queued for the controller chat: The input box holds a draft. Taskboard types it when the box is free.',
    'Status sent to the controller chat. The status was too long for the input box, so the chat got its path: /s/status.md',
    'The status did not reach the controller chat: The controller is not running.',
  ]);
  assert.equal(statusResultText({ state: 'failed', reason: 'archived', chars: 1 }), 'The status did not reach the controller chat: archived');
});

test('the Canvas toolbar has the button, and the API calls the dashboard-only route', () => {
  const canvas = readFileSync(new URL('../web/src/components/Canvas.tsx', import.meta.url), 'utf8');
  assert.match(canvas, /toolbar\.push\(\{ k: 'status', name: 'Status to chat', keep: \d+, end: true, node: <StatusToChatButton send=\{api\.statusToChat\} toast=\{toast\} tight=\{tight\} \/> \}\)/);
  const api = readFileSync(new URL('../web/src/api.ts', import.meta.url), 'utf8');
  assert.match(api, /statusToChat: \(\) => call<StatusToChatResult>\('POST', '\/api\/status-to-chat', \{\}\)/);
  const server = readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8');
  assert.match(server, /app\.post\('\/api\/status-to-chat', async \(req, res\) => \{\n  if \(!fromDashboard\(req\)\) return res\.status\(403\)/);
});
