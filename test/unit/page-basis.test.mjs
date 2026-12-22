// `--page` numeric semantics must not drift between the two surfaces:
//   render  -> 0-based index, the same number --all-pages passes to shot.exe
//   preview -> 1-based page number, matching the title bar and the 1-9 keys
// README.md / README.en.md / the CLI usage / SKILL.md all state this split.

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolvePageIndex } from '../../core/render.mjs';
import { USAGE, parseArgs } from '../../cli/lvglui.mjs';

const NAMES = ['home', 'settings', 'about'];

test('render --page numbers are 0-based indexes', () => {
  assert.equal(resolvePageIndex(0, NAMES), 0);
  assert.equal(resolvePageIndex(1, NAMES), 1);
  assert.equal(resolvePageIndex('0', NAMES), 0);
  assert.equal(resolvePageIndex('2', NAMES), 2);
  assert.equal(resolvePageIndex(3, NAMES), -1);
  assert.equal(resolvePageIndex(-1, NAMES), -1);
  assert.equal(resolvePageIndex('3', NAMES), -1);
});

test('render --page resolves an exact page name before a numeric index', () => {
  const named = ['1', 'settings'];
  assert.equal(resolvePageIndex('1', named), 0);
  assert.equal(resolvePageIndex('settings', named), 1);
  assert.equal(resolvePageIndex('missing', NAMES), -1);
  assert.equal(resolvePageIndex(null, NAMES), -1);
});

test('the CLI keeps --page as a string so render can resolve names and indexes', () => {
  const parsed = parseArgs(['render', '--page', '0']);
  assert.equal(parsed.flags.page, '0');
});

test('the CLI usage documents both page-number bases', () => {
  assert.match(USAGE, /render[^\n]*从 0 开始/);
  assert.match(USAGE, /preview[^\n]*从 1 开始/);
});
