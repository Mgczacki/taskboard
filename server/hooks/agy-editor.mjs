#!/usr/bin/env node
// $EDITOR of the Antigravity tasks that Taskboard starts (agents.ts launchInner, server/agy-editor.ts).
// Antigravity runs $EDITOR with a file that holds the whole input box when ctrl+g is pressed, and puts the file back in
// the box when the editor ends. A pasted block ("[Pasted text #1 2500 chars]") is written out in full (observed in
// Antigravity CLI 1.5.27 on 2026-12-09). Taskboard uses this to move a draft out of the box, type a message, and put the
// draft back. The screen alone cannot show such a draft.
//
// TASK_DIR/editor-request.json asks for one action. This script claims it (rename), and writes the result to
// TASK_DIR/editor-done.json:
//   take: copy the box to `file`, then empty the box     put: copy `file` into the box     read: copy the box to `file`
// A request older than 15 s is ignored. Without a request, the person pressed ctrl+g: the editor that was set before
// Taskboard started the task (TB_REAL_EDITOR) opens, or vi.
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const prompt = process.argv[process.argv.length - 1];
const dir = process.env.TASK_DIR;
const MAX_AGE_MS = 15_000;

function claim() {
  if (!dir || !prompt) return null;
  const request = join(dir, 'editor-request.json'), mine = `${request}.${process.pid}`;
  try { renameSync(request, mine); } catch { return null; }
  try {
    const r = JSON.parse(readFileSync(mine, 'utf8'));
    if (typeof r.id !== 'string' || typeof r.file !== 'string' || !['take', 'put', 'read'].includes(r.op)) return null;
    if (!(Date.now() - Number(r.at) < MAX_AGE_MS)) return null;
    return r;
  } catch { return null; } finally { rmSync(mine, { force: true }); }
}

const r = claim();
if (r) {
  let done;
  try {
    if (r.op === 'put') copyFileSync(r.file, prompt);
    else copyFileSync(prompt, r.file);
    if (r.op === 'take') writeFileSync(prompt, '');
    done = { id: r.id, ok: true, bytes: statSync(r.file).size };
  } catch (e) { done = { id: r.id, ok: false, error: String(e && e.message || e) }; }
  const out = join(dir, 'editor-done.json');
  writeFileSync(`${out}.tmp`, JSON.stringify(done)); renameSync(`${out}.tmp`, out);
  process.exit(done.ok ? 0 : 1);
}
const real = process.env.TB_REAL_EDITOR || 'vi';
const run = spawnSync('/bin/sh', ['-c', `${real} "$@"`, 'editor', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(run.status ?? 1);
