import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HINT_LABEL, readableScreen } from '../server/type-command.ts';

// tb tail and the Ask panel read the task screen as plain text. A dim prompt suggestion must not read as typed text.
const RULE = '─'.repeat(40);
const E = '\x1b[';

test('labels the dim Claude Code prompt suggestion seen in task 11 (2026-11-30)', () => {
  const screen = [`⏺ Done. Shall I push?`, RULE, `❯ ${E}2mpush the new branch${E}22m`, RULE, '  ? for shortcuts'].join('\n');
  const out = readableScreen(screen, 'claude');
  assert.ok(out.includes(`❯ [${HINT_LABEL}: push the new branch]`), out);
  assert.ok(!out.includes('\x1b'), 'no escape sequences remain');
  assert.ok(out.includes('⏺ Done. Shall I push?'));
});

test('keeps text that a person typed as it is', () => {
  const screen = [RULE, `❯ ${E}39myes to all 3, go ahead`, RULE].join('\n');
  assert.equal(readableScreen(screen, 'claude'), [RULE, '❯ yes to all 3, go ahead', RULE].join('\n'));
});

test('labels only the dim part when a draft is followed by a dim completion', () => {
  const screen = [RULE, `❯ ${E}38;5;231myes ${E}2mto all 3${E}0m`, RULE].join('\n');
  assert.equal(readableScreen(screen, 'claude').split('\n')[1], `❯ yes [${HINT_LABEL}: to all 3]`);
});

test('labels only the last prompt row, and the gray Antigravity hint', () => {
  const screen = [`${E}94m>${E}39m ${E}90mAuto mode: edits & safe commands auto-approved${E}39m`].join('\n');
  assert.equal(readableScreen(screen, 'antigravity'), `> [${HINT_LABEL}: Auto mode: edits & safe commands auto-approved]`);
  assert.equal(readableScreen(`❯ ${E}2mold${E}22m\n❯ ${E}2mnew${E}22m`, 'claude'), `❯ old\n❯ [${HINT_LABEL}: new]`);
  // gray is not a hint for Claude Code, and other agents get the plain text
  assert.equal(readableScreen(`❯ ${E}90mgray${E}39m`, 'claude'), '❯ gray');
  assert.equal(readableScreen(`❯ ${E}2mdim${E}22m`, 'shell'), '❯ dim');
});
