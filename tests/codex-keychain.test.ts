import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'tb-codex-keychain-'));
process.env.TASKBOARD_DIR = join(root, 'state');
process.env.TASKBOARD_VAULT = join(root, 'vault');
mkdirSync(process.env.TASKBOARD_DIR);
writeFileSync(join(root, 'state', 'machine.json'), JSON.stringify({ controller: { autostart: false, remoteControl: false } }));
const { codexWritableArgs } = await import('../server/agents.ts');
after(() => rmSync(root, { recursive: true, force: true }));

test('Codex commands may write the macOS user cache folder, so gh can read its token from the keychain', () => {
  assert.deepEqual(codexWritableArgs([], false, 'linux'), []);
  if (process.platform !== 'darwin') return;
  const dir = execFileSync('getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim().replace(/\/+$/, '');
  assert.deepEqual(codexWritableArgs([], false), ['-c', `sandbox_workspace_write.writable_roots=["${dir}"]`]);
});

test('a new Codex session gets --add-dir, and a resumed one gets the same folders in one writable_roots list', () => {
  const dirs = ['/vault', '/app-wt/a "b"'];
  assert.deepEqual(codexWritableArgs(dirs, false, 'linux'), ['--add-dir', dirs[0], '--add-dir', dirs[1]]);
  assert.deepEqual(codexWritableArgs(dirs, true, 'linux'), ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(dirs)}`]);
  assert.deepEqual(codexWritableArgs([], true, 'linux'), []);
  if (process.platform !== 'darwin') return;
  const resumed = codexWritableArgs(dirs, true);
  assert.equal(resumed.length, 2);
  const roots = JSON.parse(resumed[1].slice(resumed[1].indexOf('=') + 1));
  assert.deepEqual(roots.slice(0, 2), dirs);
  assert.equal(roots.length, 3, 'the keychain folder stays writable');
});
