// `ensureLvConf` is the cold-start seam shared by CLI `build`, MCP `build_ui`,
// render and preview: CMake refuses to configure without lv_conf.h.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureLvConf } from '../../core/lvconf.mjs';

const TOOL_DIR = path.resolve(import.meta.dirname, '../..');

function tempDir(t, prefix = 'lvglui-lvconf-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseCtx(dir) {
  return {
    toolDir: TOOL_DIR,
    root: dir,
    buildDir: path.join(dir, '.lvglui', 'build'),
    lvConfPath: path.join(dir, '.lvglui', 'build', 'lv_conf.h'),
    lvgl: { dir: null },
    sdkconfig: null,
    config: { font: { mode: 'off' } },
  };
}

test('ensureLvConf copies the bundled host config when there is no sdkconfig', (t) => {
  const dir = tempDir(t);
  const ctx = baseCtx(dir);
  const warnings = [];

  const result = ensureLvConf(ctx, warnings);

  assert.equal(result.source, 'bundled');
  assert.equal(result.file, ctx.lvConfPath);
  const text = fs.readFileSync(ctx.lvConfPath, 'utf8');
  // The preview overrides are applied on top of the bundled file.
  assert.match(text, /^#define LV_USE_FLEX 1$/m);
  assert.match(text, /#define LV_COLOR_FORMAT_DEFAULT LV_COLOR_FORMAT_RGB565/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no sdkconfig/);

  // A second call is a byte/no-mtime no-op (writeIfChanged keeps Ninja quiet).
  const mtime = fs.statSync(ctx.lvConfPath).mtimeMs;
  ensureLvConf(ctx, warnings);
  assert.equal(fs.statSync(ctx.lvConfPath).mtimeMs, mtime);
});

test('ensureLvConf translates sdkconfig through the lv_conf_template.h whitelist', (t) => {
  const dir = tempDir(t);
  const ctx = baseCtx(dir);
  const lvglDir = path.join(dir, 'lvgl');
  fs.mkdirSync(lvglDir, { recursive: true });
  fs.writeFileSync(
    path.join(lvglDir, 'lv_conf_template.h'),
    '#define LV_USE_FLEX 0\n#define LV_USE_GRID 0\n#define LV_COLOR_DEPTH 16\n',
  );
  fs.writeFileSync(
    path.join(dir, 'sdkconfig'),
    'CONFIG_LV_USE_FLEX=y\nCONFIG_LV_COLOR_DEPTH=16\nCONFIG_LV_NOT_A_REAL_OPTION=y\n',
  );
  ctx.lvgl = { dir: lvglDir };
  ctx.sdkconfig = path.join(dir, 'sdkconfig');

  const result = ensureLvConf(ctx);

  assert.equal(result.source, 'sdkconfig');
  const text = fs.readFileSync(ctx.lvConfPath, 'utf8');
  assert.match(text, /^#define LV_USE_FLEX 1$/m);
  // LV_COLOR_DEPTH is deprecated in LVGL 9 and would be a fatal #warning on MSVC.
  assert.doesNotMatch(text, /#define LV_COLOR_DEPTH\b/);
  // Not in the template whitelist, so the sdkconfig value is dropped.
  assert.doesNotMatch(text, /LV_NOT_A_REAL_OPTION/);
});

test('ensureLvConf requires a destination path', () => {
  assert.throws(() => ensureLvConf({ config: {} }), /lvConfPath/);
});
