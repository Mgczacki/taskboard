import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// HOME is set before the server modules load, so ~ and ~/taskboard-wt point into this test folder.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'taskboard-terminal-links-')));
process.env.HOME = root;
process.env.TASKBOARD_VAULT = join(root, 'AgentVault');
process.env.TASKBOARD_DIR = join(root, 'server');
const store = await import('../server/store.ts');
const docs = await import('../server/docs.ts');

const worktree = join(root, 'taskboard-wt', 'wt1');
for (const dir of ['docs', 'src', 'data']) mkdirSync(join(worktree, dir), { recursive: true });
writeFileSync(join(worktree, 'docs', 'plan.md'), '# Plan\n');
writeFileSync(join(worktree, 'data', 'a.json'), '{}');
writeFileSync(join(worktree, 'src', 'a.ts'), 'export {};\n');
writeFileSync(join(worktree, 'notes'), 'no extension\n');
writeFileSync(join(root, 'secret.txt'), 'outside the allowed folders\n');
mkdirSync(join(root, 'AgentVault'), { recursive: true });
writeFileSync(join(root, 'AgentVault', 'notes.md'), '# Notes\n');
store.create({ id: 'term-test', num: 1, title: 'Test', agent: 'claude', status: 'idle', cwd: worktree, folder: worktree, session: 'term-test', desc: '' });
const outbox = docs.outboxDir('term-test');
mkdirSync(outbox, { recursive: true });
writeFileSync(join(outbox, 'design.md'), '# Design\n');

const link = (path: string, cwd = worktree) => docs.resolveTerminalLink('term-test', path, cwd);

test('resolves relative paths from the terminal folder', () => {
  assert.deepEqual(link('docs/plan.md'), { kind: 'local', path: join(worktree, 'docs', 'plan.md') });
  assert.deepEqual(link('./data/a.json'), { kind: 'source', path: join(worktree, 'data', 'a.json') });
  assert.deepEqual(link('../docs/plan.md', join(worktree, 'src')), { kind: 'local', path: join(worktree, 'docs', 'plan.md') });
  assert.deepEqual(link('../notes', join(worktree, 'src')), { kind: 'source', path: join(worktree, 'notes') });
  // the same text from another folder is another file
  assert.equal(link('docs/plan.md', join(worktree, 'src')), null);
});

test('keeps a line and column suffix apart from the path', () => {
  assert.deepEqual(link('data/a.json:12:3'), { kind: 'source', path: join(worktree, 'data', 'a.json'), line: 12, column: 3 });
  assert.deepEqual(link('data/a.json:7'), { kind: 'source', path: join(worktree, 'data', 'a.json'), line: 7 });
  const doc = link('outbox/design.md:3:2');
  assert.equal(doc?.kind, 'document');
  assert.equal(doc?.kind === 'document' && doc.document?.line, 3);
  assert.equal(doc?.column, 2);
});

test('resolves ~ from the home folder of the server user', () => {
  assert.deepEqual(link('~/AgentVault/notes.md'), { kind: 'vault-document', path: join(root, 'AgentVault', 'notes.md') });
  assert.deepEqual(link('~/taskboard-wt/wt1/docs/plan.md'), { kind: 'local', path: join(worktree, 'docs', 'plan.md') });
  assert.equal(link('~/secret.txt'), null);
  assert.equal(link('~other/taskboard-wt/wt1/docs/plan.md'), null);
});

test('keeps absolute paths, file URLs and task documents working', () => {
  assert.deepEqual(link(join(worktree, 'docs', 'plan.md')), { kind: 'local', path: join(worktree, 'docs', 'plan.md') });
  assert.deepEqual(link(pathToFileURL(join(worktree, 'data', 'a.json')).href), { kind: 'source', path: join(worktree, 'data', 'a.json') });
  assert.equal(link('outbox/design.md')?.kind, 'document');
  assert.equal(link(join(outbox, 'design.md'))?.kind, 'document');
});

test('refuses paths outside the vault and the worktrees, also with ../ and symlinks', () => {
  assert.equal(link('../../secret.txt'), null);
  assert.equal(link('../../../../../../../etc/hosts'), null);
  assert.equal(link('/etc/hosts'), null);
  assert.equal(link(join(root, 'secret.txt')), null);
  assert.equal(link('docs/../../../secret.txt'), null);
  symlinkSync(join(root, 'secret.txt'), join(worktree, 'docs', 'leak.md'));
  assert.equal(link('docs/leak.md'), null);
  // a terminal folder outside the allowed folders does not widen the rule
  assert.equal(link('secret.txt', root), null);
});

test('refuses missing files and folders', () => {
  assert.equal(link('docs/missing.md'), null);
  assert.equal(link('docs'), null);
  assert.equal(docs.resolveTerminalLink('no-such-task', 'docs/plan.md', worktree), null);
  assert.equal(link('docs/plan.md\0'), null);
});

test('shows source files as text and never gives scripts to the operating system', () => {
  const source = join(worktree, 'src', 'a.ts'), run = join(worktree, 'data', 'run.txt');
  assert.deepEqual(link('./src/a.ts:12:3'), { kind: 'source', path: source, line: 12, column: 3 });
  assert.equal(docs.readSourceFile(source), 'export {};\n');
  assert.equal(docs.openableLocalPath(source), null);
  writeFileSync(run, 'echo test');
  chmodSync(run, 0o755);
  assert.deepEqual(link('data/run.txt'), { kind: 'source', path: run });
});

test('the source window reads only text files of at most 2 MiB in the allowed folders', () => {
  const at = (name: string, data: string | Buffer) => { const path = join(worktree, 'data', name); writeFileSync(path, data); return path; };
  assert.equal(docs.readSourceFile(join(root, 'secret.txt')), null);
  assert.equal(docs.readSourceFile(worktree + '/../../secret.txt'), null);
  symlinkSync(join(root, 'secret.txt'), join(worktree, 'src', 'leak.ts'));
  assert.equal(docs.readSourceFile(join(worktree, 'src', 'leak.ts')), null);
  assert.equal(link('src/leak.ts'), null);
  assert.equal(docs.readSourceFile(worktree), null);
  assert.equal(docs.readSourceFile(at('nul.ts', 'a\0b')), null);
  assert.equal(docs.readSourceFile(at('big.ts', 'x'.repeat(2 * 1024 * 1024 + 1))), null);
  assert.equal(link('data/big.ts'), null);
  // a binary file that the operating system may open keeps doing so
  assert.deepEqual(link(at('image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]))), { kind: 'local', path: join(worktree, 'data', 'image.png') });
});
