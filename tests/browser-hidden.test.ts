// A task browser as a normal Chrome that starts hidden (server/task-browser.ts startHidden), with the real Chrome on macOS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'tb-hidden-')));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
process.env.TASKBOARD_TMUX_SOCKET = `tb-hidden-${process.pid}`;
delete process.env.TASKBOARD_BROWSER_HEADLESS; delete process.env.TEST_BROWSER_CHILDREN_FILE;
mkdirSync(process.env.TASKBOARD_DIR);
writeFileSync(join(root, 'state', 'machine.json'), JSON.stringify({ name: 'hidden-test', controller: { autostart: false, remoteControl: false } }));
const browser = await import('../server/task-browser.ts');
const machine = await import('../server/machine.ts');
const bin = browser.chromePath();
const skip = process.platform !== 'darwin' ? 'macOS only' : bin ? false : 'Chrome is not installed';
after(async () => { for (const id of ['h1', 'h2']) await browser.stop(id).catch(() => {}); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const command = (pid: number) => execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function webdriver(id: string) {
  const m = await browser.ensure(id);
  const { targetId } = await browser.once(m.ws, 'Target.createTarget', { url: 'data:text/html,<title>x</title>' });
  const list = await (await fetch(`http://127.0.0.1:${m.port}/json/list`)).json() as { id: string; webSocketDebuggerUrl: string }[];
  const r = await browser.once(list.find(t => t.id === targetId)!.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: 'navigator.webdriver + " " + /Headless/.test(navigator.userAgent)', returnByValue: true });
  return r.result.value as string;
}

test('a task browser starts as a hidden normal Chrome, stops fully, and the setting gives headless Chrome', { skip, timeout: 120000 }, async () => {
  assert.equal(await webdriver('h1'), 'false false');
  const pid = browser.readMeta('h1').pid!;
  assert.ok(!command(pid).includes('--headless'));
  assert.ok(command(pid).includes('--mute-audio'));
  assert.equal(Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })), pid, 'memory and a forced stop use the process group');
  assert.equal(browser.readMeta('h1').window, undefined, 'the view stays in the panel');
  await browser.stop('h1');
  assert.ok(!alive(pid));
  machine.update({ browserBackground: false });
  assert.equal(await webdriver('h2'), 'true true');
  assert.ok(command(browser.readMeta('h2').pid!).includes('--headless=new'));
});

test('the template and a Chrome outside an app bundle are never hidden', { skip }, () => {
  machine.update({ browserBackground: true });
  assert.ok(browser.hiddenApp('h1', bin!)?.endsWith('.app'));
  assert.equal(browser.hiddenApp('template', bin!), null);
  assert.equal(browser.hiddenApp('h1', '/usr/local/bin/chrome'), null);
});
