// Moves an Antigravity draft through Taskboard's $EDITOR (server/hooks/agy-editor.mjs), so a message can be typed while
// the input box holds text that the screen cannot show exactly: a pasted block ("[Pasted text #1 2500 chars]"), a
// line longer than the window, many lines, or a box that scrolls ("↑ 5 more lines").
//
// Observed with Antigravity CLI 1.5.27 on 2026-12-09:
// - ctrl+g runs $EDITOR with a file that holds the whole box. A pasted block is written out in full (a box of
//   "abc [Pasted text #1 2500 chars] xyz" gave a file of 2,508 bytes).
// - When the editor leaves the file empty, the box is empty. When the editor writes text, the box shows that text, and
//   a second ctrl+g gives the same bytes back.
// - In shell mode the file holds the command without "!", and the box keeps shell mode. Backspace in an empty shell
//   box leaves shell mode.
// - The setting "editor" in settings.json (Settings > Editor) can name another editor. Taskboard then does not use ctrl+g.
// - A running agy does not read settings.json again, so the choice is made when Taskboard starts the session.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TB_DIR } from './config.ts';
import { AGY_EDITOR_BIN } from './instance.ts';

export type EditorOp = 'take' | 'put' | 'read';
export const editorBin = () => join(TB_DIR, 'bin', AGY_EDITOR_BIN);

// The environment for a new Antigravity session, or null when the account's settings name their own editor.
// settings: the account's settings.json (accounts.agyConfigDir). realEditor: what $VISUAL or $EDITOR was before.
export function editorEnv(settingsFile: string, realEditor = process.env.VISUAL || process.env.EDITOR || ''): Record<string, string> | null {
  try {
    const editor = JSON.parse(readFileSync(settingsFile, 'utf8')).editor;
    if (editor !== undefined && editor !== null && !/^(auto|)$/i.test(String(editor).trim())) return null;
  } catch { /* no settings file yet: agy uses $EDITOR */ }
  const bin = editorBin();
  return { EDITOR: bin, VISUAL: bin, TB_REAL_EDITOR: realEditor.includes(AGY_EDITOR_BIN) ? '' : realEditor };
}

export interface SwapIO { tmux: (...args: string[]) => Promise<string>; wait: (ms: number) => Promise<void>; now: () => number }
// Asks the editor script for one action and presses ctrl+g. True when the script reports that it did the action.
// A request that the script did not take within 4 s is removed, so a later ctrl+g of a person opens the real editor.
export async function swap(taskDir: string, session: string, op: EditorOp, file: string, io: SwapIO): Promise<boolean> {
  const id = randomUUID();
  const request = join(taskDir, 'editor-request.json'), done = join(taskDir, 'editor-done.json');
  rmSync(done, { force: true });
  writeFileSync(`${request}.tmp`, JSON.stringify({ id, op, file, at: io.now() }), { mode: 0o600 });
  renameSync(`${request}.tmp`, request);
  await io.tmux('send-keys', '-t', '=' + session + ':', 'C-g');
  for (let waited = 0; waited < 4000; waited += 100) {
    await io.wait(100);
    let result: { id?: string; ok?: boolean } | undefined;
    try { result = JSON.parse(readFileSync(done, 'utf8')); } catch { continue; }
    if (result?.id !== id) continue;
    rmSync(done, { force: true });
    return result.ok === true;
  }
  rmSync(request, { force: true });
  return false;
}
