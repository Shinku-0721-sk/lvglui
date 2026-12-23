// Fast Skip fingerprint tests: a zero-change re-render skips buildHost, while
// every tracked input change (UI .c/.h, ui_port.h, lv_conf.h, lvglui.json,
// sdkconfig, shot.exe, host/LVGL sources/toolchain, mtime races, corrupt
// stamp) must fall back to a build. `forceRebuild` must always build.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureLvConf } from '../../core/lvconf.mjs';
import { expectedCacheScript } from '../../core/build.mjs';
import {
  BUILD_STAMP_FILE,
  buildStampPath,
  isBuildFresh,
  toolchainKey,
  writeBuildStamp,
} from '../../core/buildstamp.mjs';
import { renderProject } from '../../core/render.mjs';
import { LAUNCHER_SOURCES } from '../../core/hostsources.mjs';
import { shotExeName } from '../../core/platform.mjs';

const OLD_MTIME = new Date(Date.now() - 60_000);

function tempDir(t, prefix = 'lvglui-skip-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function freezeMtimes(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) freezeMtimes(full);
    else if (entry.isFile()) fs.utimesSync(full, OLD_MTIME, OLD_MTIME);
  }
}

function makeSkipProject(t, base, name = 'proj') {
  const root = path.join(base, name);
  const toolDir = path.join(root, 'tool');
  const buildDir = path.join(root, '.lvglui', 'build');
  const outDir = path.join(root, '.lvglui', 'out');
  const uiDir = path.join(root, 'components', 'app_ui');
  const portInclude = path.join(root, 'components', 'ui_port', 'include');
  const lvglDir = path.join(root, 'managed_components', 'lvgl__lvgl');

  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(path.join(toolDir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\nproject(lvglui C)\n');
  for (const rel of LAUNCHER_SOURCES) {
    if (rel === 'CMakeLists.txt') continue;
    writeFiles(toolDir, { [rel]: `/* ${rel} */\n` });
  }
  writeFiles(toolDir, { 'host/lv_conf.h': '#define LV_USE_FLEX 0\n' });

  const uiC = path.join(uiDir, 'src', 'ui.c');
  const homeC = path.join(uiDir, 'src', 'pages', 'home.c');
  writeFiles(uiDir, {
    'include/ui.h': '#pragma once\n',
    'include/pages/home.h': '#pragma once\n',
    'src/ui.c': '#include "ui.h"\nvoid ui_start(void) {}\n',
    'src/pages/home.c': '#include "pages/home.h"\nvoid ui_home(void) {}\n',
  });
  writeFiles(portInclude, { 'ui_port.h': '#pragma once\n' });
  writeFiles(lvglDir, {
    'src/lvgl.c': 'int lvgl_dummy;\n',
    'src/lvgl.h': '#pragma once\n',
    'include/lvgl/lvgl.h': '#pragma once\n',
    'lv_version.h': '#define LVGL_VERSION_MAJOR 9\n',
    'lv_conf_template.h': '#define LV_USE_FLEX 0\n#define LV_USE_GRID 0\n#define LV_COLOR_FORMAT_DEFAULT 0\n',
  });

  const configFile = path.join(root, 'lvglui.json');
  fs.writeFileSync(configFile, `${JSON.stringify({
    schema: 1,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: { width: 240, height: 320, colorDepth: 16 },
    build: { dir: '.lvglui/build' },
  }, null, 2)}\n`);
  const sdkconfig = path.join(root, 'sdkconfig');
  fs.writeFileSync(sdkconfig, 'CONFIG_LV_USE_FLEX=y\nCONFIG_LV_COLOR_DEPTH=16\n');

  // Deliberately non-existent toolchain paths: the fingerprint only records the
  // resolved paths, and a forced rebuild fails fast through cmd.exe.
  const toolchain = {
    vcvars: path.join(root, 'no-vs', 'vcvars64.bat'),
    cmake: path.join(root, 'no-vs', 'cmake.exe'),
    ninja: path.join(root, 'no-vs', 'ninja.exe'),
  };
  writeFiles(root, { 'no-vs/vcvars64.bat': '@exit /b 0\r\n' });

  fs.mkdirSync(buildDir, { recursive: true });
  const ctx = {
    ok: true,
    toolDir,
    root,
    configFile,
    config: { font: { mode: 'off' }, build: { dir: '.lvglui/build' } },
    uiDir,
    entry: 'ui_start',
    sources: [uiC, homeC],
    portInclude,
    pages: { supported: false },
    idf: null,
    lvgl: { dir: lvglDir, version: '9.6.0' },
    display: { width: 240, height: 320, colorDepth: 16 },
    sdkconfig,
    stateDir: path.join(root, '.lvglui'),
    buildDir,
    outDir,
    lvConfPath: path.join(buildDir, 'lv_conf.h'),
    toolchain,
  };
  const proj = {
    base,
    root,
    toolDir,
    buildDir,
    outDir,
    uiDir,
    portInclude,
    lvglDir,
    configFile,
    sdkconfig,
    uiC,
    homeC,
    ctx,
    startedAt: 0,
    cacheText: '',
    cacheScript: '',
  };
  return proj;
}

function prime(proj) {
  ensureLvConf(proj.ctx);
  const cacheText = expectedCacheScript(proj.ctx);
  const cacheScript = path.join(proj.buildDir, 'lvglui.cmake');
  fs.writeFileSync(cacheScript, cacheText);
  fs.writeFileSync(path.join(proj.buildDir, shotExeName()), 'fake-shot-binary');
  freezeMtimes(proj.base);
  const startedAt = Date.now() - 10_000;
  writeBuildStamp(proj.ctx, proj.ctx, startedAt, { cacheText, cacheScriptPath: cacheScript });
  proj.startedAt = startedAt;
  proj.cacheText = cacheText;
  proj.cacheScript = cacheScript;
  return proj;
}

function freshCheck(proj, mutator = null) {
  const ctx = mutator ? mutator(proj) || proj.ctx : proj.ctx;
  let cacheText = null;
  try {
    cacheText = expectedCacheScript(ctx);
  } catch {
    cacheText = proj.cacheText;
  }
  return isBuildFresh(ctx, ctx, {
    cacheText,
    cacheScriptPath: path.join(proj.buildDir, 'lvglui.cmake'),
  });
}

test('zero-change fingerprint matches and Fast Skip would skip the build', (t) => {
  const base = tempDir(t);
  const proj = prime(makeSkipProject(t, base));
  assert.equal(freshCheck(proj), true);
  assert.equal(fs.existsSync(path.join(proj.buildDir, BUILD_STAMP_FILE)), true);
});

const STALE_CASES = [
  ['edit UI .c', (p) => fs.appendFileSync(p.uiC, '// edited\n')],
  ['edit nested UI .h', (p) => fs.appendFileSync(path.join(p.uiDir, 'include', 'pages', 'home.h'), '// edited\n')],
  ['add UI .h', (p) => writeFiles(p.uiDir, { 'include/extra.h': '#pragma once\n' })],
  ['add UI .c', (p) => writeFiles(p.uiDir, { 'src/extra.c': 'void extra(void) {}\n' })],
  ['delete UI .c', (p) => fs.rmSync(p.homeC)],
  ['edit ui_port.h', (p) => fs.appendFileSync(path.join(p.portInclude, 'ui_port.h'), '// edited\n')],
  ['edit lv_conf.h', (p) => fs.writeFileSync(p.ctx.lvConfPath, '#define LV_USE_FLEX 0\n')],
  ['delete lv_conf.h', (p) => fs.rmSync(p.ctx.lvConfPath)],
  ['edit lvglui.json', (p) => {
    const data = JSON.parse(fs.readFileSync(p.configFile, 'utf8'));
    data.build = { ...data.build, cmake: 'changed' };
    fs.writeFileSync(p.configFile, `${JSON.stringify(data, null, 2)}\n`);
  }],
  ['edit sdkconfig', (p) => fs.appendFileSync(p.sdkconfig, 'CONFIG_LV_USE_GRID=y\n')],
  ['delete sdkconfig', (p) => fs.rmSync(p.sdkconfig)],
  ['delete shot binary', (p) => fs.rmSync(path.join(p.buildDir, shotExeName()))],
  ['replace shot binary', (p) => fs.writeFileSync(path.join(p.buildDir, shotExeName()), 'a different longer shot binary')],
  ['modify lvglui.cmake on disk', (p) => fs.writeFileSync(p.cacheScript, 'set(WRONG "x")\n')],
  ['delete lvglui.cmake', (p) => fs.rmSync(p.cacheScript)],
  ['edit toolDir CMakeLists.txt', (p) => fs.appendFileSync(path.join(p.toolDir, 'CMakeLists.txt'), '# changed\n')],
  ['edit host source', (p) => fs.appendFileSync(path.join(p.toolDir, 'host', 'ui_entry.c'), '/* edited */\n')],
  ['edit LVGL source', (p) => fs.appendFileSync(path.join(p.lvglDir, 'src', 'lvgl.c'), '// edited\n')],
  ['edit LVGL header', (p) => fs.appendFileSync(path.join(p.lvglDir, 'include', 'lvgl', 'lvgl.h'), '// edited\n')],
  ['add LVGL source', (p) => writeFiles(p.lvglDir, { 'src/extra_lvgl.c': 'int x;\n' })],
  ['change lvglDir path', (p) => {
    const moved = path.join(p.root, 'moved_lvgl');
    fs.cpSync(p.lvglDir, moved, { recursive: true });
    freezeMtimes(moved);
    const ctx = { ...p.ctx, lvgl: { ...p.ctx.lvgl, dir: moved } };
    fs.writeFileSync(path.join(p.buildDir, 'lvglui.cmake'), expectedCacheScript(ctx));
    p.ctx = ctx;
  }],
  ['change toolchain cmake path', (p) => {
    const next = path.join(p.root, 'no-vs', 'cmake2.exe');
    p.ctx = { ...p.ctx, toolchain: { ...p.ctx.toolchain, cmake: next } };
  }],
  ['touch UI .c after build start', (p) => {
    const now = new Date();
    fs.utimesSync(p.uiC, now, now);
  }],
  ['corrupt build stamp', (p) => fs.writeFileSync(buildStampPath(p.buildDir), '{not json')],
  ['delete build stamp', (p) => fs.rmSync(buildStampPath(p.buildDir))],
];

for (const [name, mutate] of STALE_CASES) {
  test(`Fast Skip is stale after: ${name}`, (t) => {
    const base = tempDir(t);
    const proj = prime(makeSkipProject(t, base));
    mutate(proj);
    assert.equal(freshCheck(proj), false, `${name} must force a build`);
  });
}

test('Fast Skip rejects a stamp whose buildStartedAt is not older than an input mtime', (t) => {
  const base = tempDir(t);
  const proj = prime(makeSkipProject(t, base));
  const stampFile = buildStampPath(proj.buildDir);
  const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  assert.equal(freshCheck(proj), true);
  // Same fingerprint, but the build start timestamp equals the file mtime:
  // the conservative >= guard must reject it.
  stamp.buildStartedAt = fs.statSync(proj.uiC).mtimeMs;
  fs.writeFileSync(stampFile, `${JSON.stringify(stamp, null, 2)}\n`);
  assert.equal(freshCheck(proj), false);
});

test('renderProject skips buildHost on a fresh stamp, but forceRebuild/stale inputs build', (t) => {
  const project = prime(makeSkipProject(t, tempDir(t), 'render-proj'));
  const logPath = path.join(project.buildDir, 'build.log');
  assert.equal(fs.existsSync(logPath), false);

  // Fresh stamp: Fast Skip must skip buildHost entirely (no build.log, buildMs 0).
  const skipped = renderProject(project.ctx, { frames: 1 });
  assert.equal(skipped.buildMs, 0, `unexpected build: ${skipped.error?.message ?? ''}`);
  assert.notEqual(skipped.error?.stage, 'build');
  assert.equal(fs.existsSync(logPath), false, 'Fast Skip must not run buildHost');

  // A changed UI .c invalidates the fingerprint and forces a build attempt.
  fs.appendFileSync(project.uiC, '// changed for stale render\n');
  const stale = renderProject(project.ctx, { frames: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.error?.stage, 'build', JSON.stringify(stale.error));
  assert.ok(stale.buildMs >= 0);
  assert.equal(fs.existsSync(logPath), true, 'stale fingerprint must reach buildHost');
  assert.ok(fs.readFileSync(logPath, 'utf8').length > 0, 'stale build must write build.log');

  // Re-prime, then forceRebuild:true must build even with a fresh fingerprint.
  const project2 = prime(makeSkipProject(t, tempDir(t), 'force-proj'));
  const log2 = path.join(project2.buildDir, 'build.log');
  assert.equal(fs.existsSync(log2), false);
  const forced = renderProject(project2.ctx, { frames: 1, forceRebuild: true });
  assert.equal(forced.ok, false);
  assert.equal(forced.error?.stage, 'build', JSON.stringify(forced.error));
  assert.ok(forced.buildMs >= 0, 'forceRebuild must run buildHost');
  assert.equal(fs.existsSync(log2), true);
  assert.ok(fs.readFileSync(log2, 'utf8').length > 0, 'forceRebuild must write build.log');

  // rebuild:false never touches buildHost for an existing shot.exe.
  const project3 = prime(makeSkipProject(t, tempDir(t), 'nobuild-proj'));
  const noBuild = renderProject(project3.ctx, { frames: 1, rebuild: false });
  assert.equal(noBuild.buildMs, 0);
  assert.notEqual(noBuild.error?.stage, 'build');
  assert.equal(fs.existsSync(path.join(project3.buildDir, 'build.log')), false);
});

test('Fast Skip and toolchainKey invalidate on compiler binary stat or CFLAGS changes (P1-10)', (t) => {
  const base = tempDir(t);
  const proj = prime(makeSkipProject(t, base));
  const ccPath = path.join(proj.root, 'fake-gcc.exe');
  fs.writeFileSync(ccPath, 'gcc-v1');
  const oldDate = new Date(Date.now() - 60_000);
  fs.utimesSync(ccPath, oldDate, oldDate);

  const gccCtx = {
    ...proj.ctx,
    toolchain: {
      kind: 'gcc',
      cc: ccPath,
      ar: '',
      vcvars: '',
      cmake: proj.ctx.toolchain.cmake,
      ninja: proj.ctx.toolchain.ninja,
    },
  };
  const cacheText = expectedCacheScript(gccCtx);
  fs.writeFileSync(proj.cacheScript, cacheText);
  const prevCflags = process.env.CFLAGS;
  try {
    process.env.CFLAGS = '';
    const startedAt = Date.now() - 5_000;
    writeBuildStamp(gccCtx, gccCtx, startedAt, { cacheText, cacheScriptPath: proj.cacheScript });
    assert.equal(isBuildFresh(gccCtx, gccCtx, { cacheText, cacheScriptPath: proj.cacheScript }), true);

    const keyBase = toolchainKey({ ...gccCtx.toolchain, toolchainKind: 'gcc' });

    // 1. In-place CFLAGS change invalidates both toolchainKey and Fast Skip.
    process.env.CFLAGS = '-O3';
    assert.notEqual(toolchainKey({ ...gccCtx.toolchain, toolchainKind: 'gcc' }), keyBase);
    assert.equal(isBuildFresh(gccCtx, gccCtx, { cacheText, cacheScriptPath: proj.cacheScript }), false);
    process.env.CFLAGS = '';
    assert.equal(isBuildFresh(gccCtx, gccCtx, { cacheText, cacheScriptPath: proj.cacheScript }), true);

    // 2. Compiler binary size change (even keeping old mtime) invalidates both.
    fs.writeFileSync(ccPath, 'gcc-v2-upgraded-binary');
    fs.utimesSync(ccPath, oldDate, oldDate);
    assert.notEqual(toolchainKey({ ...gccCtx.toolchain, toolchainKind: 'gcc' }), keyBase);
    assert.equal(isBuildFresh(gccCtx, gccCtx, { cacheText, cacheScriptPath: proj.cacheScript }), false);

    // 3. Compiler binary mtime change (same size) invalidates both.
    writeBuildStamp(gccCtx, gccCtx, startedAt, { cacheText, cacheScriptPath: proj.cacheScript });
    assert.equal(isBuildFresh(gccCtx, gccCtx, { cacheText, cacheScriptPath: proj.cacheScript }), true);
    const keyAfterSize = toolchainKey({ ...gccCtx.toolchain, toolchainKind: 'gcc' });
    const later = new Date(oldDate.getTime() + 2_000);
    fs.utimesSync(ccPath, later, later);
    assert.notEqual(toolchainKey({ ...gccCtx.toolchain, toolchainKind: 'gcc' }), keyAfterSize);
    assert.equal(isBuildFresh(gccCtx, gccCtx, { cacheText, cacheScriptPath: proj.cacheScript }), false);
  } finally {
    if (prevCflags === undefined) delete process.env.CFLAGS;
    else process.env.CFLAGS = prevCflags;
  }
});
