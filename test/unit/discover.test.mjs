import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProjectRoot, discoverProject, walkSources } from '../../core/discover.mjs';
import { loadContext } from '../../core/context.mjs';
import { initProject } from '../../core/init.mjs';
import { doctor } from '../../core/doctor.mjs';
import { readText, decodeBuffer, writeIfChanged, sha256File } from '../../core/fsutil.mjs';

function tempDir(t, prefix = 'lvglui-detect-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t) {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'components', 'app_ui', 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(demo)\n');
  fs.writeFileSync(path.join(root, 'sdkconfig'), 'CONFIG_LV_COLOR_DEPTH=16\n');
  fs.writeFileSync(path.join(root, 'components', 'app_ui', 'src', 'home.c'),
    '#include "lvgl.h"\nvoid home_create(void) { lv_screen_load(home_create()); }\n');
  return root;
}

// A root with no sources yet, so each entry-selection case starts clean.
function emptyProject(t) {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(demo)\n');
  fs.writeFileSync(path.join(root, 'sdkconfig'), 'CONFIG_LV_COLOR_DEPTH=16\n');
  return root;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('finds project root from nested dir', (t) => {
  const root = fixture(t);
  const hit = findProjectRoot(path.join(root, 'components', 'app_ui'));
  assert.equal(hit.root, path.resolve(root));
  assert.equal(hit.how, 'cmake');
});

test('detects uiDir, entry from call site, and sources', (t) => {
  const root = fixture(t);
  const p = discoverProject(root, { toolRoot: 'D:/LVGL_preview' });
  assert.equal(p.ok, true);
  assert.equal(p.uiDir, path.resolve(root, 'components/app_ui'));
  assert.equal(p.entry, 'home_create');
  assert.equal(p.entryHow, 'call-site');
  assert.equal(p.sources.length, 1);
});

test('detects a call site in main outside the uiDir', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'main'));
  fs.writeFileSync(path.join(root, 'main', 'app_ui.c'),
    '#include "lvgl.h"\nvoid app_start(void) { lv_screen_load(sensor_ui_create()); }\n');
  fs.writeFileSync(path.join(root, 'components', 'app_ui', 'src', 'home.c'),
    'lv_obj_t *sensor_ui_create(lv_obj_t *parent) { return parent; }\n');
  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.uiDir, path.resolve(root, 'components/app_ui'));
  assert.equal(p.entry, 'sensor_ui_create');
  assert.equal(p.entryHow, 'call-site');
});

test('prefers the call site whose target is defined in the uiDir', (t) => {
  const root = emptyProject(t);
  // `design` sorts before `main`, so a naive first-call-site scan picks the
  // simulator entry instead of the firmware entry.
  write(path.join(root, 'components', 'app_ui', 'sensor.c'),
    'lv_obj_t *sensor_ui_create(lv_obj_t *parent) { return parent; }\n');
  write(path.join(root, 'design', 'UI', 'screens', 'screen.c'),
    'lv_obj_t *screen_components_create(void) { return NULL; }\n');
  write(path.join(root, 'design', 'UI', 'sim', 'main.c'),
    'void sim(void) { lv_screen_load(screen_components_create()); }\n');
  write(path.join(root, 'main', 'app_ui.c'),
    'void app_ui_init(void) { lv_screen_load(sensor_ui_create(NULL)); }\n');

  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.entry, 'sensor_ui_create');
  assert.equal(p.entryHow, 'call-site');
  assert.deepEqual(p.sources, [path.resolve(root, 'components/app_ui/sensor.c')]);
});

test('prefers a main call site over an earlier sorted call site', (t) => {
  const root = emptyProject(t);
  write(path.join(root, 'components', 'app_ui', 'helper.c'), 'void helper(void) {}\n');
  write(path.join(root, 'design', 'UI', 'sim', 'main.c'),
    'void sim(void) { lv_screen_load(screen_components_create()); }\n');
  write(path.join(root, 'main', 'app_ui.c'),
    'void app_ui_init(void) { lv_screen_load(sensor_ui_create(NULL)); }\n');

  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.entry, 'sensor_ui_create');
  assert.equal(p.entryHow, 'call-site');
});

test('prefers a uiDir definition over an earlier sorted project definition', (t) => {
  const root = emptyProject(t);
  // `components/aaa` sorts before `components/app_ui`.
  write(path.join(root, 'components', 'aaa', 'screen.c'),
    'lv_obj_t *screen_components_create(void) { return NULL; }\n');
  write(path.join(root, 'components', 'app_ui', 'sensor.c'),
    'lv_obj_t *sensor_ui_create(lv_obj_t *parent) { return parent; }\n');

  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.entry, 'sensor_ui_create');
  assert.equal(p.entryHow, 'definition');
  assert.deepEqual(p.sources, [path.resolve(root, 'components/app_ui/sensor.c')]);
});

test('walkSources ignores build and hidden dirs', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'components', 'app_ui', 'build'));
  fs.writeFileSync(path.join(root, 'components', 'app_ui', 'build', 'x.c'), '');
  fs.mkdirSync(path.join(root, 'components', 'app_ui', '.cache'));
  fs.writeFileSync(path.join(root, 'components', 'app_ui', '.cache', 'y.c'), '');
  const list = walkSources(path.join(root, 'components/app_ui'));
  assert.equal(list.length, 1);
  assert.match(list[0], /src[\\/]home\.c$/);
});

test('reports a config marker as root', (t) => {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'lvglui.json'), '{"schema":1}\n');
  const hit = findProjectRoot(root);
  assert.equal(hit.root, path.resolve(root));
  assert.equal(hit.how, 'config');
});

test('a project() CMakeLists without sdkconfig or main is not a root', (t) => {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'project(demo)\n');
  fs.mkdirSync(path.join(root, 'nested'));
  assert.equal(findProjectRoot(path.join(root, 'nested')), null);
});

test('skipDir and its descendants are never project roots', (t) => {
  const outer = tempDir(t);
  fs.writeFileSync(path.join(outer, 'CMakeLists.txt'), 'project(demo)\n');
  fs.writeFileSync(path.join(outer, 'sdkconfig'), '');
  const tool = path.join(outer, 'tool');
  fs.mkdirSync(tool);
  fs.writeFileSync(path.join(tool, 'lvglui.json'), '{"schema":1}\n');
  const hit = findProjectRoot(tool, { skipDir: tool });
  assert.equal(hit.root, path.resolve(outer));
  assert.equal(hit.how, 'cmake');
});

test('config beats directory conventions for uiDir and entry', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'components', 'ui'));
  fs.writeFileSync(path.join(root, 'components', 'ui', 'custom.c'),
    'lv_obj_t *custom_entry(lv_obj_t *parent) { return parent; }\n');
  fs.writeFileSync(path.join(root, 'lvglui.json'), JSON.stringify({
    schema: 1,
    uiDir: 'components/ui',
    entry: 'custom_entry',
  }));
  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.rootHow, 'config');
  assert.equal(p.uiDir, path.resolve(root, 'components/ui'));
  assert.equal(p.uiDirHow, 'config');
  assert.equal(p.entry, 'custom_entry');
  assert.equal(p.entryHow, 'config');
  assert.equal(p.sources.length, 1);
});

test('requireUi false tolerates a project without UI', (t) => {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'project(demo)\n');
  fs.writeFileSync(path.join(root, 'sdkconfig'), '');
  const p = discoverProject(root, { requireUi: false });
  assert.equal(p.ok, true);
  assert.equal(p.uiDir, null);
  assert.equal(p.entry, null);
  assert.deepEqual(p.sources, []);
  assert.deepEqual(p.problems, []);
});

test('walkSources returns absolute, sorted paths and honours depth', (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'b', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'b.c'), '');
  fs.writeFileSync(path.join(root, 'a.c'), '');
  fs.writeFileSync(path.join(root, 'b', 'c.c'), '');
  fs.writeFileSync(path.join(root, 'b', 'deep', 'd.c'), '');
  fs.writeFileSync(path.join(root, 'ignored.h'), '');
  const list = walkSources(root);
  assert.deepEqual(list, [...list].sort());
  assert.equal(list.length, 4);
  assert.ok(list.every((file) => path.isAbsolute(file)));
  assert.equal(walkSources(root, { maxDepth: 0 }).length, 2);
  assert.equal(walkSources(root, { exts: ['.h'] }).length, 1);
});

test('readText returns null for a missing file', (t) => {
  const root = tempDir(t);
  assert.equal(readText(path.join(root, 'missing.c')), null);
});

test('decodeBuffer falls back to GBK when UTF-8 is invalid', () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  assert.equal(decodeBuffer(gbk), '中文');
  assert.equal(decodeBuffer(Buffer.from('中文', 'utf8')), '中文');
});

test('writeIfChanged creates parents and only rewrites changed content', (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'nested', 'dir', 'file.txt');
  assert.deepEqual(writeIfChanged(file, 'one\n'), { changed: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\n');
  assert.deepEqual(writeIfChanged(file, 'one\n'), { changed: false });
  assert.deepEqual(writeIfChanged(file, 'two\n'), { changed: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'two\n');
});

test('sha256File hashes the file bytes', (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'x.bin');
  fs.writeFileSync(file, 'abc');
  assert.equal(sha256File(file),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('discoverProject ignores commented-out call sites and definitions', (t) => {
  const root = emptyProject(t);
  write(path.join(root, 'components', 'app_ui', 'ui.c'), [
    '/* lv_obj_t *fake_def(void) { return NULL; } */',
    '// lv_screen_load(old_entry_create());',
    'const char *note = "lv_screen_load(string_entry_create())";',
    'lv_obj_t *real_entry_create(lv_obj_t *parent) { return parent; }',
    'void boot(void) { lv_screen_load(real_entry_create(NULL)); }',
    '',
  ].join('\n'));

  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.entry, 'real_entry_create');
  assert.equal(p.entryHow, 'call-site');
});

test('discoverProject excludes static functions and forward declarations when picking definition entry', (t) => {
  const root = emptyProject(t);
  write(path.join(root, 'components', 'app_ui', 'ui.c'), [
    'lv_obj_t *forward_only_create(lv_obj_t *parent);',
    'static lv_obj_t *private_helper_create(lv_obj_t *parent) { return parent; }',
    'lv_obj_t *public_entry_create(lv_obj_t *parent) { return private_helper_create(parent); }',
    '',
  ].join('\n'));

  const p = discoverProject(root);
  assert.equal(p.ok, true);
  assert.equal(p.entry, 'public_entry_create');
  assert.equal(p.entryHow, 'definition');
});

test('ESP-IDF 5.3.1 project supports init -> discover -> loadContext -> doctor chain', (t) => {
  const root = tempDir(t, 'lvglui-idf5-chain-');
  const idf = path.join(root, 'esp-idf-v5.3.1');
  const lvgl = path.join(root, 'managed_components', 'lvgl__lvgl');

  write(path.join(root, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(demo)\n');
  write(path.join(root, 'main', 'app_main.c'), 'void app_main(void) {}\n');
  write(path.join(root, 'sdkconfig'), [
    '#',
    '# Automatically generated file. DO NOT EDIT.',
    '# Espressif IoT Development Framework (ESP-IDF) 5.3.1 Project Configuration',
    '#',
    'CONFIG_IDF_TARGET="esp32s3"',
    'CONFIG_LV_COLOR_DEPTH=16',
    'CONFIG_LV_USE_OBJ_NAME=y',
    '',
  ].join('\n'));

  write(path.join(idf, 'tools', 'idf.py'), '');
  write(
    path.join(idf, 'tools', 'cmake', 'version.cmake'),
    'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 3)\nset(IDF_VERSION_PATCH 1)\n',
  );

  fs.mkdirSync(path.join(lvgl, 'src'), { recursive: true });
  write(path.join(lvgl, 'lvgl.h'), '#pragma once\n');
  write(
    path.join(lvgl, 'lv_version.h'),
    '#define LVGL_VERSION_MAJOR 9\n#define LVGL_VERSION_MINOR 6\n#define LVGL_VERSION_PATCH 0\n',
  );

  write(path.join(root, '.vscode', 'settings.json'), JSON.stringify({ 'idf.espIdfPathWin': idf }));

  const preCtx = loadContext({ projectDir: root, cliWidth: 240, cliHeight: 320, requireUi: false });
  assert.equal(preCtx.ok, true, preCtx.problems.join('; '));
  assert.deepEqual(preCtx.idf.version, { major: 5, minor: 3, patch: 1 });
  assert.equal(preCtx.idf.source, 'vscode');

  const initRes = initProject(preCtx, { width: 240, height: 320 });
  assert.equal(initRes.ok, true, initRes.problems.join('; '));

  const discovered = discoverProject(root);
  assert.equal(discovered.ok, true, discovered.problems.join('; '));
  assert.equal(discovered.uiDir, path.resolve(root, 'components', 'app_ui'));
  assert.equal(discovered.entry, 'ui_start');

  const ctx = loadContext({ projectDir: root });
  assert.equal(ctx.ok, true, ctx.problems.join('; '));
  assert.deepEqual(ctx.idf.version, { major: 5, minor: 3, patch: 1 });

  const toolDir = path.resolve(import.meta.dirname, '..', '..');
  const docRes = doctor(ctx, {
    toolchain: {
      ok: true,
      vcvars: path.join(toolDir, 'package.json'),
      cmake: path.join(toolDir, 'package.json'),
      ninja: path.join(toolDir, 'package.json'),
    },
  });
  assert.equal(docRes.ok, true, JSON.stringify(docRes.problems));
  assert.deepEqual(docRes.problems, []);
  const idfCheck = docRes.checks.find((c) => c.id === 'idf');
  assert.equal(idfCheck.status, 'ok');
  assert.match(idfCheck.message, /ESP-IDF 5\.3/);
});