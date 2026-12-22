// Multi-page rendering on the committed fixture. Its UI component defines the
// page contract (ui_page_count/ui_page_name/ui_page_show) with two pages, home
// and settings, so the test exercises the code path a user hits: lvglui.json
// points at a UI component whose pages render as one PNG each plus a sheet.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { loadContext } from '../../core/context.mjs';
import { renderProject } from '../../core/render.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const fx = ensureFixture();

test('fixture multi-page: one PNG per page plus a contact sheet', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, () => {
  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);
  assert.equal(ctx.pages.supported, true, ctx.pages.problems.join('; '));

  const all = renderProject(ctx, { allPages: true });
  assert.equal(
    all.ok,
    true,
    `all-pages render failed: ${all.error?.message ?? 'unknown error'}`,
  );
  assert.deepEqual(all.pages.map((page) => page.name), ['home', 'settings']);
  assert.equal(all.pngPath, path.join(ctx.outDir, 'shot-sheet.png'));
  assert.ok(fs.existsSync(all.pngPath), 'contact sheet should exist');
  assert.notEqual(all.pages[0].sha256, all.pages[1].sha256);
  for (const page of all.pages) {
    assert.ok(fs.existsSync(path.join(ctx.outDir, page.png)), `missing ${page.png}`);
    assert.ok(fs.existsSync(path.join(ctx.outDir, page.tree)), `missing ${page.tree}`);
  }
  assert.equal(
    fs.existsSync(path.join(ctx.outDir, 'shot.png')),
    false,
    '--all-pages must not also write the single-page shot.png',
  );

  const settings = all.pages.find((page) => page.name === 'settings');
  assert.ok(settings, 'all-pages result has no settings page');

  const single = renderProject(ctx, { page: 'settings', rebuild: false });
  assert.equal(
    single.ok,
    true,
    `--page render failed: ${single.error?.message ?? 'unknown error'}`,
  );
  assert.equal(single.page, 'settings');
  assert.equal(
    single.meta.png.sha256,
    settings.sha256,
    '--page must render exactly the page that --all-pages rendered',
  );
  assert.equal(single.names.includes('settings.title'), true);

  // Numeric --page is a 0-based index into the render order; page 0 must be
  // byte-identical to the first page of --all-pages. The preview window is the
  // only surface that counts from 1 (it shows "page 1/N").
  const first = renderProject(ctx, { page: 0, rebuild: false });
  assert.equal(first.ok, true, `--page 0 failed: ${first.error?.message ?? 'unknown error'}`);
  assert.equal(first.page, 'home');
  assert.equal(first.meta.png.sha256, all.pages[0].sha256, '--page 0 must be the first page');

  const second = renderProject(ctx, { page: '1', rebuild: false });
  assert.equal(second.ok, true, `--page 1 failed: ${second.error?.message ?? 'unknown error'}`);
  assert.equal(second.page, 'settings');
});
