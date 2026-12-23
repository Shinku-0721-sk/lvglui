// End-to-end integration tests for runtime `@name` gestures on a two-page
// LVGL 9.6 fixture with LV_USE_OBJ_NAME=y. Covers:
//   1. Single-call cross-page combo with zero pixel coordinates
//   2. Resolved coordinates and semantic target metadata in meta.json
//   3. Negative protection (missing, hidden, hidden ancestor, off-screen)
//      preserving the previous successful output bundle atomically
//   4. Compilation & clean runtime error when LV_USE_OBJ_NAME=0

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawnSync } from 'node:child_process';

import { findToolchain } from '../../core/toolchain.mjs';
import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture('named-gestures');
const SKIP = fx.skip ?? false;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readTree = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function findNamed(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findNamed(child, name);
    if (hit) return hit;
  }
  return null;
}

function requireNamed(node, name) {
  const hit = findNamed(node, name);
  assert.ok(hit, `missing named widget ${JSON.stringify(name)}`);
  return hit;
}

test('named gestures: single-call cross-page combo with zero pixel coordinates', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  const out = path.join(fx.outDir, 'named-combo');

  const run = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', out,
    '--frames', '1',
    '--json',
    '--gesture', 'tap:@btn_count',
    '--gesture', 'tap:@btn_goto_page2',
    '--gesture', 'longpress:@btn_reset',
    '--gesture', 'drag:@slider_val,20%',
    '--gesture', 'swipe:@list_items,up',
  ]);
  assert.equal(run.status, 0, `CLI failed (exit ${run.status})\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  const result = run.json();
  assert.equal(result.ok, true);

  const steps = result.interaction.steps;
  assert.equal(steps.length, 5);
  assert.deepEqual(result.meta.interaction, result.interaction);

  // Step 1: tap:@btn_count increments count on page 1.
  assert.equal(steps[0].type, 'tap');
  assert.equal(steps[0].target, '@btn_count');
  assert.ok(Number.isInteger(steps[0].x) && Number.isInteger(steps[0].y));
  assert.equal(requireNamed(readTree(path.join(out, steps[0].tree)).root, 'lbl_count').text, '1');

  // Step 2: tap:@btn_goto_page2 switches active screen to page 2.
  assert.equal(steps[1].type, 'tap');
  assert.equal(steps[1].target, '@btn_goto_page2');
  assert.ok(Number.isInteger(steps[1].x) && Number.isInteger(steps[1].y));
  const page2Tree = readTree(path.join(out, steps[1].tree)).root;
  assert.equal(requireNamed(page2Tree, 'lbl_reset').text, 'ready');
  assert.equal(requireNamed(page2Tree, 'slider_val').value, 80);

  // Step 3: longpress:@btn_reset fires on page 2.
  assert.equal(steps[2].type, 'longpress');
  assert.equal(steps[2].target, '@btn_reset');
  assert.ok(Number.isInteger(steps[2].x) && Number.isInteger(steps[2].y));
  assert.equal(requireNamed(readTree(path.join(out, steps[2].tree)).root, 'lbl_reset').text, 'reset');

  // Step 4: drag:@slider_val,20% drags knob from ~80 down to ~20 with settle.
  assert.equal(steps[3].type, 'drag');
  assert.equal(steps[3].target, '@slider_val');
  assert.equal(steps[3].percent, 20);
  assert.equal(steps[3].settleMs, 132);
  assert.ok(Number.isInteger(steps[3].x1) && Number.isInteger(steps[3].y1));
  assert.ok(Number.isInteger(steps[3].x2) && Number.isInteger(steps[3].y2));
  assert.ok(steps[3].x1 > steps[3].x2, `expected drag from 80% left toward 20%: ${JSON.stringify(steps[3])}`);
  const sliderVal = requireNamed(readTree(path.join(out, steps[3].tree)).root, 'slider_val').value;
  assert.ok(sliderVal >= 18 && sliderVal <= 22, `expected slider near 20, got ${sliderVal}`);

  // Step 5: swipe:@list_items,up scrolls list on page 2.
  assert.equal(steps[4].type, 'swipe');
  assert.equal(steps[4].target, '@list_items');
  assert.equal(steps[4].dir, 'up');
  assert.ok(Number.isInteger(steps[4].x1) && Number.isInteger(steps[4].y1));
  assert.ok(Number.isInteger(steps[4].x2) && Number.isInteger(steps[4].y2));
  assert.ok(steps[4].y1 > steps[4].y2, `expected upward swipe: ${JSON.stringify(steps[4])}`);
  const listNode = requireNamed(readTree(path.join(out, steps[4].tree)).root, 'list_items');
  assert.ok(listNode.scrollY > 0, `expected list scrollY > 0, got ${listNode.scrollY}`);

  // Confirm final meta.json persisted targets & resolved coords.
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
  assert.equal(meta.interaction.steps[3].percent, 20);
  assert.equal(meta.interaction.steps[3].target, '@slider_val');
  assert.equal(meta.interaction.steps[4].dir, 'up');
  assert.equal(meta.interaction.steps[4].target, '@list_items');

  // Verify drag:@slider_val,20% + wait:300ms has no drift and drag-to-current succeeds.
  const noDrift = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', out,
    '--no-build',
    '--frames', '1',
    '--json',
    '--gesture', 'tap:@btn_goto_page2',
    '--gesture', 'drag:@slider_val,20%',
    '--gesture', 'wait:300ms',
    '--gesture', 'drag:@slider_val,20%',
  ]);
  assert.equal(noDrift.status, 0, noDrift.stderr);
  const nd = noDrift.json();
  const s1 = requireNamed(readTree(path.join(out, nd.interaction.steps[1].tree)).root, 'slider_val').value;
  const s2 = requireNamed(readTree(path.join(out, nd.interaction.steps[2].tree)).root, 'slider_val').value;
  const s3 = requireNamed(readTree(path.join(out, nd.interaction.steps[3].tree)).root, 'slider_val').value;
  assert.equal(s2, s1, `slider drifted after drag settle: ${s1} -> ${s2}`);
  assert.equal(s3, s2, `same-percent drag changed slider value: ${s2} -> ${s3}`);
});

test('named gestures: rejects missing, hidden, hidden-ancestor and offscreen targets atomically', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  const out = path.join(fx.outDir, 'named-errors');

  // Produce a baseline successful render bundle first.
  const okRun = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', out,
    '--no-build',
    '--frames', '1',
    '--json',
    '--gesture', 'tap:@btn_count',
  ]);
  assert.equal(okRun.status, 0, okRun.stderr);
  const pngBefore = sha256(path.join(out, 'shot.png'));
  const metaBefore = sha256(path.join(out, 'meta.json'));

  for (const [spec, expected] of [
    ['tap:@nonexistent', /@nonexistent/],
    ['tap:@hidden_btn', /@hidden_btn/],
    ['tap:@child_in_hidden', /@child_in_hidden/],
    ['tap:@offscreen_btn', /@offscreen_btn/],
  ]) {
    const bad = runCli([
      'render',
      '--project', fx.projectDir,
      '--out', out,
      '--no-build',
      '--frames', '1',
      '--json',
      '--gesture', spec,
    ]);
    assert.notEqual(bad.status, 0, `expected failure for ${spec}`);
    const body = bad.json();
    assert.equal(body.ok, false);
    assert.match(body.error.message, expected, `unexpected error for ${spec}: ${body.error.message}`);
    assert.equal(sha256(path.join(out, 'shot.png')), pngBefore, `${spec} corrupted shot.png`);
    assert.equal(sha256(path.join(out, 'meta.json')), metaBefore, `${spec} corrupted meta.json`);
  }
});

test('named gestures: compiles and fails cleanly at runtime when LV_USE_OBJ_NAME is disabled', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-no-objname-'));
  try {
    fs.cpSync(fx.projectDir, tmpDir, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.lvglui',
    });
    const buildDir = path.join(tmpDir, '.lvglui', 'build');
    const out = path.join(tmpDir, '.lvglui', 'out');

    // Configure & generate build files once via the normal CLI.
    const initial = runCli(['build', '--project', tmpDir, '--width', '240', '--height', '320']);
    assert.equal(initial.status, 0, `initial build failed:\n${initial.stdout}\n${initial.stderr}`);

    // Override LV_USE_OBJ_NAME to 0 in the generated lv_conf.h and rebuild shot.exe
    // directly (bypassing DEFAULT_OVERRIDES so the #if !LV_USE_OBJ_NAME branch is compiled).
    // Copy host/lv_conf.h with LV_USE_OBJ_NAME forced to 0 and inject it ahead of
    // host/ (which carries a fallback lv_conf.h that sits before LVGLUI_CONF_DIR).
    const overrideDir = path.join(tmpDir, 'conf-no-objname');
    fs.mkdirSync(overrideDir, { recursive: true });
    const lvConfSrc = path.join(buildDir, 'lv_conf.h');
    const conf = fs.readFileSync(lvConfSrc, 'utf8');
    assert.match(conf, /#define\s+LV_USE_OBJ_NAME\s+1/);
    const patched = conf.replace(/#define\s+LV_USE_OBJ_NAME\s+1/g, '#define LV_USE_OBJ_NAME 0');
    assert.doesNotMatch(patched, /#define\s+LV_USE_OBJ_NAME\s+1/);
    fs.writeFileSync(path.join(overrideDir, 'lv_conf.h'), patched);

    // Build ui_entry.c and shot.exe directly with overrideDir first on include path.
    const tc = findToolchain({ root: tmpDir, env: process.env });
    assert.equal(tc.ok, true, `toolchain not found: ${(tc.problems ?? []).join('; ')}`);
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const buildCmd = path.join(tmpDir, 'build-no-name.cmd');
    const incOverride = `/I"${overrideDir}"`;
    const incUiInc = `/I"${path.join(tmpDir, 'components', 'app_ui', 'include')}"`;
    const incUi = `/I"${path.join(tmpDir, 'components', 'app_ui')}"`;
    const incPort = `/I"${path.join(tmpDir, 'components', 'ui_port', 'include')}"`;
    const incLvgl = `/I"${path.join(fx.lvglDir, 'include')}" /I"${path.join(fx.lvglDir, 'include', 'lvgl')}" /I"${path.join(fx.lvglDir, 'src')}"`;
    const uiEntryObj = path.join(buildDir, 'CMakeFiles', 'ui_obj.dir', 'host', 'ui_entry.c.obj');
    const shotExe = path.join(buildDir, 'shot.exe');
    const ninjaText = fs.readFileSync(path.join(buildDir, 'build.ninja'), 'utf8');
    const linkMatch = ninjaText.match(/build shot\.exe:[\s\S]*?LINK_LIBRARIES = ([^\r\n]+)/);
    const linkLine = linkMatch ? linkMatch[1] : '';
    const lvglLib = linkLine.match(/"([^"]*lvgl\.lib)"/)?.[1] ?? linkLine.match(/(\S*lvgl\.lib)/)?.[1];
    assert.ok(lvglLib, `could not locate lvgl.lib in build.ninja: ${linkLine}`);
    const objFiles = [
      uiEntryObj,
      path.join(buildDir, 'CMakeFiles', 'ui_obj.dir', 'host', 'path_utf8.c.obj'),
      path.join(buildDir, 'CMakeFiles', 'shot.dir', 'host', 'shot_main.c.obj'),
      path.join(buildDir, 'CMakeFiles', 'shot.dir', 'host', 'png_write.c.obj'),
    ];
    // Find the remaining app_ui object files generated by CMake.
    const uiObjDir = path.join(buildDir, 'CMakeFiles', 'ui_obj.dir');
    const walkObjs = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkObjs(full);
        else if (entry.name.endsWith('.obj') && !objFiles.includes(full)) objFiles.push(full);
      }
    };
    walkObjs(uiObjDir);
    // Copy ui_entry.c and its non-conf headers into a directory without host/lv_conf.h,
    // because MSVC searches the including source file's directory before /I for quoted
    // #include "lv_conf.h" (when LVGL's headers use quoted include from lv_conf_internal.h).
    const srcCopyDir = path.join(tmpDir, 'host-copy');
    fs.mkdirSync(srcCopyDir, { recursive: true });
    for (const file of ['ui_entry.c', 'ui_host.h', 'path_utf8.h']) {
      fs.copyFileSync(path.join(repoRoot, 'host', file), path.join(srcCopyDir, file));
    }
    const defs = '/DLVGLUI_HOST=1 /DLVGLUI_WIDTH=240 /DLVGLUI_HEIGHT=320 /DLVGLUI_ENTRY=ui_start /DLV_CONF_INCLUDE_SIMPLE /D_CRT_SECURE_NO_WARNINGS';
    const cmdLines = [
      '@echo off',
      `call "${tc.vcvars}" >nul`,
      'if errorlevel 1 exit /b %errorlevel%',
      `cl.exe /nologo /utf-8 /O2 /MD /c ${defs} ${incOverride} /I"${srcCopyDir}" ${incUiInc} ${incUi} ${incPort} ${incLvgl} "${path.join(srcCopyDir, 'ui_entry.c')}" /Fo"${uiEntryObj}"`,
      'if errorlevel 1 exit /b %errorlevel%',
      `link.exe /nologo /OUT:"${shotExe}" ${objFiles.map((f) => `"${f}"`).join(' ')} "${lvglLib}"`,
    ];
    fs.writeFileSync(buildCmd, `${cmdLines.join('\r\n')}\r\n`);
    const rebuild = spawnSync(
      'cmd.exe',
      ['/d', '/c', buildCmd],
      { encoding: 'utf8', windowsHide: true, timeout: 10 * 60 * 1000 },
    );
    assert.equal(
      rebuild.status,
      0,
      `ui_entry.c/shot.exe failed to compile with LV_USE_OBJ_NAME=0:\n${rebuild.stdout}\n${rebuild.stderr}`,
    );

    const bad = runCli([
      'render',
      '--project', tmpDir,
      '--out', out,
      '--no-build',
      '--frames', '1',
      '--json',
      '--gesture', 'tap:@btn_count',
    ]);
    assert.notEqual(bad.status, 0, 'expected runtime error when LV_USE_OBJ_NAME=0');
    const body = bad.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.stage, 'shot', `expected shot stage, got: ${JSON.stringify(body.error)}`);
    assert.match(body.error.message, /LV_USE_OBJ_NAME/);
    assert.match(body.error.message, /@btn_count/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
