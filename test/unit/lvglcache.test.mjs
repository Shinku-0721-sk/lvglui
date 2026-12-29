// Unit tests for core/lvglcache.mjs and LVGLUI_PREBUILT_LVGL integration in
// core/build.mjs + core/buildstamp.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  buildHost,
  expectedCacheScript,
  readConfiguredPrebuiltLvgl,
  writeBuildScript,
} from '../../core/build.mjs';
import {
  isBuildFresh,
  writeBuildStamp,
} from '../../core/buildstamp.mjs';
import {
  LVGL_CACHE_RECIPE,
  LVGL_CACHE_SCHEMA,
  LVGL_CACHE_SUBDIR,
  computeLvglCacheKey,
  invalidateLvglCache,
  lookupLvglCache,
  lvglCacheDirectory,
  materializeLvglCacheLib,
  maxCacheEntries,
  storeLvglCache,
} from '../../core/lvglcache.mjs';
import { LAUNCHER_SOURCES } from '../../core/hostsources.mjs';

const OLD_MTIME = new Date(Date.now() - 60_000);

function tempDir(t, prefix = 'lvglui-lvglcache-') {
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
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) freezeMtimes(full);
    else if (entry.isFile()) fs.utimesSync(full, OLD_MTIME, OLD_MTIME);
  }
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFixture(t, name = 'proj-a') {
  const base = tempDir(t);
  const toolDir = path.join(base, 'tool');
  const root = path.join(base, name);
  const buildDir = path.join(root, '.lvglui', 'build');
  const outDir = path.join(root, '.lvglui', 'out');
  const uiDir = path.join(root, 'components', 'app_ui');
  const lvglDir = path.join(base, 'shared-lvgl');
  const msvcDir = path.join(base, 'msvc', 'bin');
  const binDir = path.join(base, 'bin');
  const vcvarsDir = path.join(base, 'vs');
  const cacheDir = path.join(base, 'cache');

  writeFiles(toolDir, {
    'CMakeLists.txt': [
      'cmake_minimum_required(VERSION 3.20)',
      'project(lvglui C)',
      'set(CMAKE_C_STANDARD 11)',
      'if(LVGLUI_FREETYPE)',
      '  find_package(Freetype REQUIRED)',
      'endif()',
      '# ---- LVGL 静态库 ----------------------------------------------------------',
      'add_library(lvgl STATIC ${LVGL_SOURCES})',
      'target_compile_definitions(lvgl PUBLIC LV_CONF_INCLUDE_SIMPLE)',
      'if(MSVC)',
      '  target_compile_options(lvgl PRIVATE /utf-8 /W1 $<$<CONFIG:Release>:/O2>)',
      'endif()',
      '# ---- 界面 -----------------------------------------------------------------',
      'add_library(ui_obj OBJECT host/ui_entry.c)',
      '',
    ].join('\n'),
    'host/lv_conf.h': '#define LV_USE_FLEX 0\n',
  });
  for (const rel of LAUNCHER_SOURCES) {
    if (rel === 'CMakeLists.txt') continue;
    writeFiles(toolDir, { [rel]: `/* ${rel} */\n` });
  }

  writeFiles(lvglDir, {
    'src/lv_init.c': 'int lv_init(void) { return 0; }\n',
    'src/lv_init.h': '#pragma once\nint lv_init(void);\n',
    'include/lvgl/lvgl.h': '#pragma once\n',
    'lv_version.h': '#define LVGL_VERSION_MAJOR 9\n#define LVGL_VERSION_MINOR 6\n',
    'lv_conf_template.h': '#define LV_USE_FLEX 0\n#define LV_USE_GRID 0\n',
  });

  const uiC = path.join(uiDir, 'src', 'ui.c');
  writeFiles(uiDir, {
    'include/ui.h': '#pragma once\n',
    'src/ui.c': 'void ui_start(void) {}\n',
  });

  const sdkconfig = path.join(root, 'sdkconfig');
  fs.writeFileSync(sdkconfig, 'CONFIG_LV_USE_FLEX=y\n');
  const configFile = path.join(root, 'lvglui.json');
  fs.writeFileSync(configFile, `${JSON.stringify({
    schema: 1,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: { width: 240, height: 320, colorDepth: 16 },
    build: { dir: '.lvglui/build' },
  }, null, 2)}\n`);

  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'lv_conf.h'), '#define LV_USE_FLEX 1\n');

  const vcvars = path.join(vcvarsDir, 'vcvars64.bat');
  const cmake = path.join(binDir, 'cmake.exe');
  const ninja = path.join(binDir, 'ninja.exe');
  const cl = path.join(msvcDir, 'cl.exe');
  writeFiles(vcvarsDir, { 'vcvars64.bat': '@exit /b 0\r\n' });
  writeFiles(binDir, { 'cmake.exe': 'fake-cmake', 'ninja.exe': 'fake-ninja' });
  writeFiles(msvcDir, { 'cl.exe': 'fake-cl' });

  freezeMtimes(base);

  const env = {
    ...process.env,
    LVGLUI_CACHE_DIR: cacheDir,
    PATH: `${msvcDir};${binDir}`,
  };
  const compilerEnv = {
    PATH: `${msvcDir};C:\\Windows\\System32`,
    INCLUDE: 'C:\\MSVC\\include',
    LIB: 'C:\\MSVC\\lib',
    SystemRoot: 'C:\\Windows',
  };

  const ctx = {
    ok: true,
    toolDir,
    root,
    configFile,
    config: { font: { mode: 'off' }, build: { dir: '.lvglui/build' } },
    uiDir,
    entry: 'ui_start',
    sources: [uiC],
    portInclude: '',
    pages: { supported: false },
    idf: null,
    lvgl: { dir: lvglDir, version: '9.6.0' },
    display: { width: 240, height: 320, colorDepth: 16 },
    sdkconfig,
    stateDir: path.join(root, '.lvglui'),
    buildDir,
    outDir,
    lvConfPath: path.join(buildDir, 'lv_conf.h'),
    toolchain: { vcvars, cmake, ninja },
  };

  return {
    base,
    toolDir,
    root,
    buildDir,
    outDir,
    uiDir,
    uiC,
    lvglDir,
    msvcDir,
    binDir,
    vcvars,
    cmake,
    ninja,
    cl,
    cacheDir,
    env,
    compilerEnv,
    ctx,
  };
}

function makeMockRun(proj, options = {}) {
  const calls = [];
  const run = (cmd, args, runOptions) => {
    calls.push({ cmd, args, options: runOptions });
    if (cmd === 'cmd.exe' && args[0] === '/d') {
      return { status: 0, stdout: JSON.stringify(proj.compilerEnv), stderr: '' };
    }
    if (cmd === proj.cmake) {
      const cacheIndex = args.indexOf('-C');
      const sourceIndex = args.indexOf('-S');
      const buildIndex = args.indexOf('-B');
      const targetBuildDir = buildIndex >= 0 ? args[buildIndex + 1] : proj.buildDir;
      fs.mkdirSync(targetBuildDir, { recursive: true });
      fs.writeFileSync(path.join(targetBuildDir, 'build.ninja'), '# ninja\n');
      const cacheFile = cacheIndex >= 0 ? args[cacheIndex + 1] : null;
      const entries = [];
      if (cacheFile && fs.existsSync(cacheFile)) {
        for (const line of fs.readFileSync(cacheFile, 'utf8').trim().split('\n')) {
          const match = line.match(/^set\((\w+) "(.*)" CACHE (\w+) ""\)$/);
          if (match) entries.push(`${match[1]}:${match[3]}=${match[2]}`);
        }
      }
      if (sourceIndex >= 0) entries.push(`CMAKE_HOME_DIRECTORY:INTERNAL=${args[sourceIndex + 1]}`);
      fs.writeFileSync(path.join(targetBuildDir, 'CMakeCache.txt'), `${entries.join('\n')}\n`);
      return { status: 0, stdout: 'configured\n', stderr: '' };
    }
    if (cmd === proj.ninja) {
      const buildIndex = args.indexOf('-C');
      const targetBuildDir = buildIndex >= 0 ? args[buildIndex + 1] : proj.buildDir;
      const lvgluiCmake = path.join(targetBuildDir, 'lvglui.cmake');
      const cmakeText = fs.existsSync(lvgluiCmake) ? fs.readFileSync(lvgluiCmake, 'utf8') : '';
      const prebuiltMatch = cmakeText.match(/^set\(LVGLUI_PREBUILT_LVGL "(.*)" CACHE FILEPATH ""\)$/m);
      const prebuiltPath = prebuiltMatch ? prebuiltMatch[1] : '';

      if (typeof options.onNinja === 'function') {
        const custom = options.onNinja({ targetBuildDir, prebuiltPath, args, calls });
        if (custom) return custom;
      }

      if (!prebuiltPath) {
        fs.writeFileSync(path.join(targetBuildDir, 'lvgl.lib'), options.libBytes ?? 'fake-lvgl-static-lib');
      }
      fs.writeFileSync(path.join(targetBuildDir, 'shot.exe'), `shot-${Date.now()}`);
      return { status: 0, stdout: 'ninja built\n', stderr: '' };
    }
    if (cmd === 'cmd.exe') {
      return { status: 0, stdout: 'fallback\n', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `unexpected ${cmd}` };
  };
  return {
    calls,
    run,
    configureCalls: () => calls.filter((c) => c.cmd === proj.cmake),
    ninjaCalls: () => calls.filter((c) => c.cmd === proj.ninja),
  };
}

function keyInputs(fx, overrides = {}) {
  return {
    lvglDir: fx.lvglDir,
    lvConfPath: fx.ctx.lvConfPath,
    toolDir: fx.toolDir,
    vcvars: fx.vcvars,
    buildType: 'Release',
    arch: 'x64',
    freetype: false,
    freetypeDir: '',
    ...overrides,
  };
}

test('cache key is deterministic and invalidates on LVGL, lv_conf.h, compiler, FreeType, and CMake changes', (t) => {
  const fx = makeFixture(t);
  const opts = { env: fx.env, compilerEnv: fx.compilerEnv };
  const baseKey = computeLvglCacheKey(keyInputs(fx), opts);
  assert.ok(baseKey);
  assert.match(baseKey.key, /^[0-9a-f]{64}$/);
  assert.equal(computeLvglCacheKey(keyInputs(fx), opts).key, baseKey.key);

  // 1. Editing LVGL source changes key.
  fs.appendFileSync(path.join(fx.lvglDir, 'src', 'lv_init.c'), '// edit\n');
  const afterLvgl = computeLvglCacheKey(keyInputs(fx), opts);
  assert.notEqual(afterLvgl.key, baseKey.key);

  // 2. Editing lv_conf.h content changes key.
  fs.writeFileSync(fx.ctx.lvConfPath, '#define LV_USE_FLEX 0\n');
  const afterConf = computeLvglCacheKey(keyInputs(fx), opts);
  assert.notEqual(afterConf.key, afterLvgl.key);

  // 3. Changing compiler mtime changes key.
  const later = new Date(fs.statSync(fx.cl).mtimeMs + 5000);
  fs.utimesSync(fx.cl, later, later);
  const afterClMtime = computeLvglCacheKey(keyInputs(fx), opts);
  assert.notEqual(afterClMtime.key, afterConf.key);

  // 4. Changing compiler path changes key (even with identical bytes/mtime).
  const msvc2 = path.join(fx.base, 'msvc2', 'bin');
  fs.mkdirSync(msvc2, { recursive: true });
  const cl2 = path.join(msvc2, 'cl.exe');
  fs.copyFileSync(fx.cl, cl2);
  const clStat = fs.statSync(fx.cl);
  fs.utimesSync(cl2, clStat.atime, clStat.mtime);
  const afterClPath = computeLvglCacheKey(keyInputs(fx), {
    env: fx.env,
    compilerEnv: { ...fx.compilerEnv, PATH: msvc2 },
  });
  assert.notEqual(afterClPath.key, afterClMtime.key);

  // 5. Enabling FreeType (with and without directory/headers) changes key.
  const afterFtSystem = computeLvglCacheKey(keyInputs(fx, { freetype: true }), opts);
  assert.notEqual(afterFtSystem.key, afterClMtime.key);

  const ftDir = path.join(fx.base, 'freetype');
  writeFiles(ftDir, { 'include/ft2build.h': '#pragma once\n' });
  const afterFtDir = computeLvglCacheKey(keyInputs(fx, { freetype: true, freetypeDir: ftDir }), opts);
  assert.notEqual(afterFtDir.key, afterFtSystem.key);

  fs.appendFileSync(path.join(ftDir, 'include', 'ft2build.h'), '// changed\n');
  const afterFtHeader = computeLvglCacheKey(keyInputs(fx, { freetype: true, freetypeDir: ftDir }), opts);
  assert.notEqual(afterFtHeader.key, afterFtDir.key);

  // 6. Changing LVGL compile flags in CMakeLists.txt changes key.
  const cmakeFile = path.join(fx.toolDir, 'CMakeLists.txt');
  const original = fs.readFileSync(cmakeFile, 'utf8');
  fs.writeFileSync(cmakeFile, original.replace('/O2', '/O1'));
  const afterFlags = computeLvglCacheKey(keyInputs(fx), opts);
  assert.notEqual(afterFlags.key, afterClMtime.key);

  // 7. Missing cl.exe returns null (refuses incomplete key).
  assert.equal(computeLvglCacheKey(keyInputs(fx), { env: { PATH: '' }, compilerEnv: { PATH: '' } }), null);
});

test('cache keys are separated across msvc, gcc, clang, and zig and store liblvgl.a', (t) => {
  const fx = makeFixture(t);
  const opts = { env: fx.env, compilerEnv: fx.compilerEnv };
  const fakeCc = path.join(fx.base, 'gcc.exe');
  fs.writeFileSync(fakeCc, 'fake-gcc-binary');

  const msvcKey = computeLvglCacheKey(keyInputs(fx, { toolchainKind: 'msvc' }), opts);
  const gccKey = computeLvglCacheKey(keyInputs(fx, { toolchainKind: 'gcc', cc: fakeCc, ccVersion: '16.2.0', vcvars: '' }), opts);
  const clangKey = computeLvglCacheKey(keyInputs(fx, { toolchainKind: 'clang', cc: fakeCc, ccVersion: '19.1.0', vcvars: '' }), opts);
  const zigKey = computeLvglCacheKey(keyInputs(fx, { toolchainKind: 'zig', cc: fakeCc, ccVersion: '0.14.0', vcvars: '' }), opts);

  assert.equal(new Set([msvcKey.key, gccKey.key, clangKey.key, zigKey.key]).size, 4);

  // Version change invalidates gcc bucket.
  const gccKey2 = computeLvglCacheKey(keyInputs(fx, { toolchainKind: 'gcc', cc: fakeCc, ccVersion: '15.0.0', vcvars: '' }), opts);
  assert.notEqual(gccKey2.key, gccKey.key);

  // Stores and retrieves liblvgl.a cleanly.
  const srcArchive = path.join(fx.base, 'liblvgl.a');
  fs.writeFileSync(srcArchive, '!<arch>\nfake-gcc-archive');
  const stored = storeLvglCache(gccKey.key, srcArchive, { lvglVersion: '9.6.0', toolchainKind: 'gcc', libName: 'liblvgl.a' }, { env: fx.env });
  assert.equal(stored.ok, true);
  assert.equal(path.basename(stored.libPath), 'liblvgl.a');
  const hit = lookupLvglCache(gccKey.key, { env: fx.env });
  assert.ok(hit);
  assert.equal(hit.libPath, stored.libPath);
  assert.equal(hit.manifest.libName, 'liblvgl.a');
});

test('atomic store, strict SHA-256 verification, and auto-cleanup of corrupt entries', (t) => {
  const fx = makeFixture(t);
  const key = computeLvglCacheKey(keyInputs(fx), { env: fx.env, compilerEnv: fx.compilerEnv }).key;
  const sourceLib = path.join(fx.base, 'built-lvgl.lib');
  const payload = Buffer.from('deterministic-lvgl-archive-bytes');
  fs.writeFileSync(sourceLib, payload);

  assert.equal(lvglCacheDirectory(fx.env), path.join(fx.cacheDir, LVGL_CACHE_SUBDIR));
  assert.equal(lookupLvglCache(key, { env: fx.env }), null);

  const stored = storeLvglCache(key, sourceLib, { lvglVersion: { major: 9, minor: 6, patch: 0 } }, { env: fx.env, now: 1000 });
  assert.equal(stored.ok, true, stored.reason ?? '');
  assert.equal(stored.size, payload.length);
  assert.equal(stored.sha256, sha256Buffer(payload));
  assert.equal(stored.manifest.schema, LVGL_CACHE_SCHEMA);
  assert.equal(stored.manifest.lvglVersion, '9.6.0');
  assert.equal(fs.existsSync(stored.libPath), true);
  assert.equal(fs.existsSync(stored.manifestPath), true);

  // Valid hit updates lastUsedAt.
  const hit = lookupLvglCache(key, { env: fx.env, now: 2000 });
  assert.ok(hit);
  assert.equal(hit.libPath, stored.libPath);
  assert.equal(hit.manifest.lastUsedAt, 2000);
  const savedManifest = JSON.parse(fs.readFileSync(stored.manifestPath, 'utf8'));
  assert.equal(savedManifest.lastUsedAt, 2000);

  // Same-size byte tampering triggers SHA-256 mismatch and removes entry.
  const tampered = Buffer.from(payload);
  tampered[0] ^= 0xff;
  assert.equal(tampered.length, payload.length);
  fs.writeFileSync(stored.libPath, tampered);
  assert.equal(lookupLvglCache(key, { env: fx.env }), null);
  assert.equal(fs.existsSync(stored.entryDir), false, 'corrupt entry must be deleted');

  // Re-store and corrupt manifest.json -> auto-removed and miss.
  assert.equal(storeLvglCache(key, sourceLib, {}, { env: fx.env, now: 3000 }).ok, true);
  fs.writeFileSync(stored.manifestPath, '{broken json');
  assert.equal(lookupLvglCache(key, { env: fx.env }), null);
  assert.equal(fs.existsSync(stored.entryDir), false, 'corrupt manifest entry must be deleted');

  // Re-store and invalidate explicitly.
  assert.equal(storeLvglCache(key, sourceLib, {}, { env: fx.env, now: 4000 }).ok, true);
  assert.equal(invalidateLvglCache(key, { env: fx.env }), true);
  assert.equal(fs.existsSync(stored.entryDir), false);
});

test('LRU eviction honours LVGLUI_LVGL_CACHE_MAX_ENTRIES and keeps recently hit entries', (t) => {
  const fx = makeFixture(t);
  const env = { ...fx.env, LVGLUI_LVGL_CACHE_MAX_ENTRIES: '2' };
  assert.equal(maxCacheEntries(env), 2);

  const sourceLib = path.join(fx.base, 'lib.lib');
  fs.writeFileSync(sourceLib, 'archive-content');
  const k1 = '1'.repeat(64);
  const k2 = '2'.repeat(64);
  const k3 = '3'.repeat(64);

  assert.equal(storeLvglCache(k1, sourceLib, {}, { env, now: 100 }).ok, true);
  assert.equal(storeLvglCache(k2, sourceLib, {}, { env, now: 200 }).ok, true);
  // Touch k1 so k2 becomes the least recently used entry.
  assert.ok(lookupLvglCache(k1, { env, now: 300 }));
  const third = storeLvglCache(k3, sourceLib, {}, { env, now: 400 });
  assert.equal(third.ok, true);
  assert.deepEqual(third.evicted, [k2]);

  const root = lvglCacheDirectory(env);
  assert.equal(fs.existsSync(path.join(root, k1)), true, 'recently hit entry must remain');
  assert.equal(fs.existsSync(path.join(root, k2)), false, 'oldest entry must be evicted');
  assert.equal(fs.existsSync(path.join(root, k3)), true, 'new entry must remain');
});

test('LVGLUI_NO_CACHE=1 disables reading and writing the LVGL cache', (t) => {
  const fx = makeFixture(t);
  const sourceLib = path.join(fx.base, 'lib.lib');
  fs.writeFileSync(sourceLib, 'archive-content');
  const key = 'a'.repeat(64);

  assert.equal(storeLvglCache(key, sourceLib, {}, { env: fx.env }).ok, true);

  const noCacheEnv = { ...fx.env, LVGLUI_NO_CACHE: '1' };
  assert.equal(lookupLvglCache(key, { env: noCacheEnv }), null);
  assert.equal(storeLvglCache('b'.repeat(64), sourceLib, {}, { env: noCacheEnv }).ok, false);

  const mock = makeMockRun(fx);
  const build = buildHost(fx.ctx, { run: mock.run, env: noCacheEnv, platform: 'win32' });
  assert.equal(build.ok, true, build.stderr);
  assert.equal(build.lvglCache.status, 'disabled');
  assert.equal(readConfiguredPrebuiltLvgl(fx.buildDir), '');
});

test('CMakeEntries includes LVGLUI_PREBUILT_LVGL and changing it clears stale CMakeCache', (t) => {
  const fx = makeFixture(t);
  const fakeLib = path.join(fx.base, 'cached-lvgl.lib');
  fs.writeFileSync(fakeLib, 'prebuilt');

  assert.match(expectedCacheScript(fx.ctx), /^set\(LVGLUI_PREBUILT_LVGL "" CACHE FILEPATH ""\)$/m);
  assert.match(
    expectedCacheScript(fx.ctx, { prebuiltLvgl: fakeLib }),
    new RegExp(`^set\\(LVGLUI_PREBUILT_LVGL "${fakeLib.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" CACHE FILEPATH ""\\)$`, 'm'),
  );

  // Configure with prebuilt path in CMakeCache.txt.
  const first = writeBuildScript(fx.ctx, { prebuiltLvgl: fakeLib, platform: 'win32' });
  const cacheEntries = fs.readFileSync(first.cacheScript, 'utf8').trim().split('\n').map((line) => {
    const match = line.match(/^set\((\w+) "(.*)" CACHE (\w+) ""\)$/);
    return `${match[1]}:${match[3]}=${match[2]}`;
  });
  cacheEntries.push(`CMAKE_HOME_DIRECTORY:INTERNAL=${fx.toolDir}`);
  fs.writeFileSync(path.join(fx.buildDir, 'CMakeCache.txt'), `${cacheEntries.join('\n')}\n`);
  fs.writeFileSync(path.join(fx.buildDir, 'build.ninja'), '# ninja\n');

  // Legacy writeBuildScript(ctx) preserves an existing valid prebuilt path so
  // CLI `build` / MCP `build_ui` do not wipe a warm prebuilt cache.
  const preserved = writeBuildScript(fx.ctx, { platform: 'win32' });
  assert.equal(preserved.cacheCleared, false);
  assert.equal(fs.existsSync(path.join(fx.buildDir, 'CMakeCache.txt')), true);

  // Explicitly switching LVGLUI_PREBUILT_LVGL to "" clears the stale cache.
  const cleared = writeBuildScript(fx.ctx, { prebuiltLvgl: '', platform: 'win32' });
  assert.equal(cleared.cacheCleared, true);
  assert.equal(fs.existsSync(path.join(fx.buildDir, 'CMakeCache.txt')), false);
  assert.equal(fs.existsSync(path.join(fx.buildDir, 'build.ninja')), false);
});

test('buildHost publishes on miss, hits on project B, keeps warm local builds, and falls back on prebuilt failure', (t) => {
  const fx = makeFixture(t, 'proj-a');

  // 1. Project A cold build (miss) publishes lvgl.lib into the shared cache.
  const mockA = makeMockRun(fx, { libBytes: 'compiled-lvgl-v1' });
  const buildA = buildHost(fx.ctx, { run: mockA.run, env: fx.env, platform: 'win32' });
  assert.equal(buildA.ok, true, buildA.stderr);
  assert.equal(buildA.lvglCache.status, 'miss');
  assert.ok(buildA.lvglCache.key);
  assert.ok(lookupLvglCache(buildA.lvglCache.key, { env: fx.env }));

  // 2. Project A warm local rebuild skips cache lookup and does not reconfigure.
  const mockAWarm = makeMockRun(fx);
  const buildAWarm = buildHost(fx.ctx, { run: mockAWarm.run, env: fx.env, platform: 'win32' });
  assert.equal(buildAWarm.ok, true, buildAWarm.stderr);
  assert.equal(buildAWarm.lvglCache.status, 'warm-local');
  assert.equal(mockAWarm.configureCalls().length, 0);

  // 3. Brand-new Project B with empty buildDir gets a cache hit.
  const rootB = path.join(fx.base, 'proj-b');
  const buildDirB = path.join(rootB, '.lvglui', 'build');
  fs.mkdirSync(path.join(rootB, 'components', 'app_ui', 'src'), { recursive: true });
  fs.mkdirSync(buildDirB, { recursive: true });
  fs.writeFileSync(path.join(rootB, 'components', 'app_ui', 'src', 'ui.c'), 'void ui_start(void) {}\n');
  fs.writeFileSync(path.join(rootB, 'sdkconfig'), 'CONFIG_LV_USE_FLEX=y\n');
  fs.writeFileSync(path.join(buildDirB, 'lv_conf.h'), fs.readFileSync(fx.ctx.lvConfPath, 'utf8'));
  const ctxB = {
    ...fx.ctx,
    root: rootB,
    uiDir: path.join(rootB, 'components', 'app_ui'),
    sources: [path.join(rootB, 'components', 'app_ui', 'src', 'ui.c')],
    sdkconfig: path.join(rootB, 'sdkconfig'),
    stateDir: path.join(rootB, '.lvglui'),
    buildDir: buildDirB,
    outDir: path.join(rootB, '.lvglui', 'out'),
    lvConfPath: path.join(buildDirB, 'lv_conf.h'),
  };

  const mockB = makeMockRun(fx);
  const buildB = buildHost(ctxB, { run: mockB.run, env: fx.env, platform: 'win32' });
  assert.equal(buildB.ok, true, buildB.stderr);
  assert.equal(buildB.lvglCache.status, 'hit');
  assert.equal(buildB.lvglCache.key, buildA.lvglCache.key);
  const expectedLocalB = path.join(buildDirB, '.lvgl-prebuilt.lib');
  assert.equal(path.resolve(buildB.lvglCache.path), path.resolve(expectedLocalB));
  assert.equal(path.resolve(readConfiguredPrebuiltLvgl(buildDirB)), path.resolve(expectedLocalB));
  assert.equal(fs.existsSync(expectedLocalB), true);

  // Deleting the global cache entry (simulating LRU eviction by another project)
  // must leave Project B's localized reference completely intact and readable.
  const globalEntryDir = path.join(lvglCacheDirectory(fx.env), buildA.lvglCache.key);
  fs.rmSync(globalEntryDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(globalEntryDir), false);
  assert.equal(fs.existsSync(expectedLocalB), true);
  assert.equal(fs.readFileSync(expectedLocalB, 'utf8'), 'compiled-lvgl-v1');
  // Re-store entry so Project C fallback test below hits the cache.
  assert.equal(storeLvglCache(buildA.lvglCache.key, expectedLocalB, { lvglVersion: '9.6.0' }, { env: fx.env }).ok, true);

  // 4. Fast Skip validates the prebuilt lvgl.lib path and invalidates if removed.
  freezeMtimes(fx.base);
  const startedAt = Date.now() - 5000;
  writeBuildStamp(ctxB, ctxB, startedAt, {
    cacheText: expectedCacheScript(ctxB, { prebuiltLvgl: buildB.lvglCache.path, platform: 'win32' }),
    cacheScriptPath: path.join(buildDirB, 'lvglui.cmake'),
    prebuiltLvgl: buildB.lvglCache.path,
    platform: 'win32',
  });
  assert.equal(isBuildFresh(ctxB, ctxB, {
    cacheText: expectedCacheScript(ctxB, { prebuiltLvgl: buildB.lvglCache.path, platform: 'win32' }),
    cacheScriptPath: path.join(buildDirB, 'lvglui.cmake'),
    prebuiltLvgl: buildB.lvglCache.path,
    platform: 'win32',
  }), true);

  // 5. Project C hits the cache, fails during ninja, auto-deletes the bad entry,
  // clears LVGLUI_PREBUILT_LVGL to "", and succeeds on source retry.
  const rootC = path.join(fx.base, 'proj-c');
  const buildDirC = path.join(rootC, '.lvglui', 'build');
  fs.mkdirSync(path.join(rootC, 'components', 'app_ui', 'src'), { recursive: true });
  fs.mkdirSync(buildDirC, { recursive: true });
  fs.writeFileSync(path.join(rootC, 'components', 'app_ui', 'src', 'ui.c'), 'void ui_start(void) {}\n');
  fs.writeFileSync(path.join(rootC, 'sdkconfig'), 'CONFIG_LV_USE_FLEX=y\n');
  fs.writeFileSync(path.join(buildDirC, 'lv_conf.h'), fs.readFileSync(fx.ctx.lvConfPath, 'utf8'));
  const ctxC = {
    ...ctxB,
    root: rootC,
    uiDir: path.join(rootC, 'components', 'app_ui'),
    sources: [path.join(rootC, 'components', 'app_ui', 'src', 'ui.c')],
    sdkconfig: path.join(rootC, 'sdkconfig'),
    stateDir: path.join(rootC, '.lvglui'),
    buildDir: buildDirC,
    outDir: path.join(rootC, '.lvglui', 'out'),
    lvConfPath: path.join(buildDirC, 'lv_conf.h'),
  };

  let ninjaAttempts = 0;
  const mockC = makeMockRun(fx, {
    libBytes: 'rebuilt-from-source-after-fallback',
    onNinja: ({ prebuiltPath }) => {
      ninjaAttempts += 1;
      if (prebuiltPath !== '') {
        return { status: 1, stdout: '', stderr: 'LNK2019: unresolved external symbol lv_init' };
      }
      return null;
    },
  });
  const buildC = buildHost(ctxC, { run: mockC.run, env: fx.env, platform: 'win32' });
  assert.equal(buildC.ok, true, buildC.stderr);
  assert.equal(buildC.lvglCache.status, 'fallback');
  assert.equal(buildC.lvglCache.path, null);
  assert.equal(ninjaAttempts, 2, 'must retry once from source after prebuilt failure');
  assert.equal(mockC.configureCalls().length, 2, 'fallback must reconfigure with empty LVGLUI_PREBUILT_LVGL');
  assert.equal(readConfiguredPrebuiltLvgl(buildDirC), '');
  const logC = fs.readFileSync(buildC.logPath, 'utf8');
  assert.match(logC, /prebuilt lvgl\.lib build failed; invalidated cache and retried from source/);
  const refreshed = lookupLvglCache(buildA.lvglCache.key, { env: fx.env });
  assert.ok(refreshed);
  assert.equal(fs.readFileSync(refreshed.libPath, 'utf8'), 'rebuilt-from-source-after-fallback');
});

function setTreeMtime(dir, date) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) setTreeMtime(full, date);
    else if (entry.isFile()) fs.utimesSync(full, date, date);
  }
}

test('LVGL cache key matches across directories and rewritten mtimeMs, hitting shared cache', (t) => {
  const fx = makeFixture(t, 'proj-a');
  const opts = { env: fx.env, compilerEnv: fx.compilerEnv };
  const lvglB = path.join(fx.base, 'independent-idf', 'managed_components', 'lvgl__lvgl');
  fs.cpSync(fx.lvglDir, lvglB, { recursive: true });
  const differentMtime = new Date('2020-05-06T07:08:09.000Z');
  setTreeMtime(lvglB, differentMtime);

  const statA = fs.statSync(path.join(fx.lvglDir, 'src', 'lv_init.c'));
  const statB = fs.statSync(path.join(lvglB, 'src', 'lv_init.c'));
  assert.notEqual(statA.mtimeMs, statB.mtimeMs);

  const keyA = computeLvglCacheKey(keyInputs(fx), opts);
  const keyB = computeLvglCacheKey(keyInputs(fx, { lvglDir: lvglB }), opts);
  assert.ok(keyA && keyB);
  assert.equal(keyA.payload.schema, LVGL_CACHE_SCHEMA);
  assert.equal(keyA.payload.recipe, LVGL_CACHE_RECIPE);
  assert.equal(keyB.key, keyA.key);
  assert.equal(keyB.payload.lvglSourcesHash, keyA.payload.lvglSourcesHash);
  assert.equal(keyB.payload.lvglSourcesCount, keyA.payload.lvglSourcesCount);

  const mockA = makeMockRun(fx, { libBytes: 'compiled-lvgl-copy-a' });
  const buildA = buildHost(fx.ctx, { run: mockA.run, env: fx.env, platform: 'win32' });
  assert.equal(buildA.ok, true, buildA.stderr);
  assert.equal(buildA.lvglCache.status, 'miss');

  const rootB = path.join(fx.base, 'proj-b');
  const buildDirB = path.join(rootB, '.lvglui', 'build');
  fs.mkdirSync(path.join(rootB, 'components', 'app_ui', 'src'), { recursive: true });
  fs.mkdirSync(buildDirB, { recursive: true });
  fs.writeFileSync(path.join(rootB, 'components', 'app_ui', 'src', 'ui.c'), 'void ui_start(void) {}\n');
  fs.writeFileSync(path.join(rootB, 'sdkconfig'), 'CONFIG_LV_USE_FLEX=y\n');
  fs.writeFileSync(path.join(buildDirB, 'lv_conf.h'), fs.readFileSync(fx.ctx.lvConfPath, 'utf8'));
  const ctxB = {
    ...fx.ctx,
    root: rootB,
    uiDir: path.join(rootB, 'components', 'app_ui'),
    sources: [path.join(rootB, 'components', 'app_ui', 'src', 'ui.c')],
    lvgl: { dir: lvglB, version: '9.6.0' },
    sdkconfig: path.join(rootB, 'sdkconfig'),
    stateDir: path.join(rootB, '.lvglui'),
    buildDir: buildDirB,
    outDir: path.join(rootB, '.lvglui', 'out'),
    lvConfPath: path.join(buildDirB, 'lv_conf.h'),
  };

  const mockB = makeMockRun(fx);
  const buildB = buildHost(ctxB, { run: mockB.run, env: fx.env, platform: 'win32' });
  assert.equal(buildB.ok, true, buildB.stderr);
  assert.equal(buildB.lvglCache.status, 'hit');
  assert.equal(buildB.lvglCache.key, buildA.lvglCache.key);
});

test('LVGL cache key changes on same-size 1-byte edit even with identical mtimeMs', (t) => {
  const fx = makeFixture(t);
  const opts = { env: fx.env, compilerEnv: fx.compilerEnv };
  const lvglB = path.join(fx.base, 'lvgl-copy-b');
  fs.cpSync(fx.lvglDir, lvglB, { recursive: true });
  setTreeMtime(lvglB, OLD_MTIME);

  const keyA = computeLvglCacheKey(keyInputs(fx), opts);
  const keyBInitial = computeLvglCacheKey(keyInputs(fx, { lvglDir: lvglB }), opts);
  assert.equal(keyBInitial.key, keyA.key);

  // Flip 1 byte in a .c file while preserving exact size and mtimeMs.
  const cFileA = path.join(fx.lvglDir, 'src', 'lv_init.c');
  const cFileB = path.join(lvglB, 'src', 'lv_init.c');
  const origC = fs.readFileSync(cFileA);
  const mutatedC = Buffer.from(origC);
  const idxC = mutatedC.indexOf('0');
  assert.ok(idxC >= 0);
  mutatedC[idxC] = '1'.charCodeAt(0);
  assert.equal(mutatedC.length, origC.length);
  const origCStat = fs.statSync(cFileA);
  fs.writeFileSync(cFileB, mutatedC);
  fs.utimesSync(cFileB, origCStat.atime, origCStat.mtime);
  assert.equal(fs.statSync(cFileB).size, origCStat.size);
  assert.equal(fs.statSync(cFileB).mtimeMs, origCStat.mtimeMs);

  const keyAfterC = computeLvglCacheKey(keyInputs(fx, { lvglDir: lvglB }), opts);
  assert.notEqual(keyAfterC.key, keyA.key);
  assert.notEqual(keyAfterC.payload.lvglSourcesHash, keyA.payload.lvglSourcesHash);

  // Restore .c file, then flip 1 byte in a .h file with same size and mtimeMs.
  fs.writeFileSync(cFileB, origC);
  fs.utimesSync(cFileB, origCStat.atime, origCStat.mtime);
  assert.equal(computeLvglCacheKey(keyInputs(fx, { lvglDir: lvglB }), opts).key, keyA.key);

  const hFileA = path.join(fx.lvglDir, 'lv_version.h');
  const hFileB = path.join(lvglB, 'lv_version.h');
  const origH = fs.readFileSync(hFileA);
  const mutatedH = Buffer.from(origH);
  const idxH = mutatedH.indexOf('9');
  assert.ok(idxH >= 0);
  mutatedH[idxH] = '8'.charCodeAt(0);
  assert.equal(mutatedH.length, origH.length);
  const origHStat = fs.statSync(hFileA);
  fs.writeFileSync(hFileB, mutatedH);
  fs.utimesSync(hFileB, origHStat.atime, origHStat.mtime);
  assert.equal(fs.statSync(hFileB).size, origHStat.size);
  assert.equal(fs.statSync(hFileB).mtimeMs, origHStat.mtimeMs);

  const keyAfterH = computeLvglCacheKey(keyInputs(fx, { lvglDir: lvglB }), opts);
  assert.notEqual(keyAfterH.key, keyA.key);
  assert.notEqual(keyAfterH.payload.lvglSourcesHash, keyA.payload.lvglSourcesHash);
});

test('materializeLvglCacheLib creates a stable local file immune to global deletion', (t) => {
  const fx = makeFixture(t);
  const src = path.join(fx.base, 'global', 'liblvgl.a');
  const buildDir = path.join(fx.base, 'proj-local', '.lvglui', 'build');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, '!<arch>\nhello-lvgl-a');

  const first = materializeLvglCacheLib(src, buildDir);
  assert.equal(first.ok, true, first.reason ?? '');
  assert.equal(first.path, path.join(buildDir, '.lvgl-prebuilt.a'));
  assert.equal(fs.readFileSync(first.path, 'utf8'), '!<arch>\nhello-lvgl-a');

  // Re-materializing the same file reuses it cleanly.
  const second = materializeLvglCacheLib(src, buildDir);
  assert.equal(second.ok, true);
  assert.equal(second.path, first.path);

  // Deleting the global source leaves the localized copy/hardlink usable.
  fs.rmSync(src, { force: true });
  assert.equal(fs.existsSync(first.path), true);
  assert.equal(fs.readFileSync(first.path, 'utf8'), '!<arch>\nhello-lvgl-a');
});

test('LVGL cache key separates architectures (x64 vs arm64) and build.mjs passes host arch for non-MSVC', (t) => {
  const fx = makeFixture(t);
  const opts = { env: fx.env, compilerEnv: fx.compilerEnv };
  const fakeCc = path.join(fx.base, 'gcc');
  fs.writeFileSync(fakeCc, 'fake-gcc');
  const keyX64 = computeLvglCacheKey(keyInputs(fx, {
    toolchainKind: 'gcc', cc: fakeCc, ccVersion: '16.2.0', vcvars: '', arch: 'x64',
  }), opts);
  const keyArm64 = computeLvglCacheKey(keyInputs(fx, {
    toolchainKind: 'gcc', cc: fakeCc, ccVersion: '16.2.0', vcvars: '', arch: 'arm64',
  }), opts);
  assert.ok(keyX64 && keyArm64);
  assert.notEqual(keyX64.key, keyArm64.key);
  assert.equal(keyX64.payload.compiler.arch, 'x64');
  assert.equal(keyArm64.payload.compiler.arch, 'arm64');

  const buildSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../../core/build.mjs'), 'utf8');
  assert.match(buildSrc, /arch:\s*isMsvc\s*\?\s*'x64'\s*:\s*process\.arch/);
});

test('P1-3: materializeLvglCacheLib returns ok:false on ENOENT and buildHost degrades to miss without throwing', (t) => {
  const fx = makeFixture(t, 'proj-evict');
  const missingSrc = path.join(fx.base, 'evicted', 'lvgl.lib');
  const direct = materializeLvglCacheLib(missingSrc, fx.buildDir);
  assert.equal(direct.ok, false);
  assert.equal(direct.path, null);
  assert.equal(direct.method, 'stat');
  assert.match(direct.reason, /ENOENT/);

  // Seed the cache through buildHost (so ensureLvConf produces the exact key
  // that buildHost computes), then simulate concurrent eviction on a second
  // cold project right as lookupLvglCache finishes refreshing manifest.json.
  const mockSeed = makeMockRun(fx, { libBytes: 'cached-bytes' });
  const seedBuild = buildHost(fx.ctx, { run: mockSeed.run, env: fx.env, platform: 'win32' });
  assert.equal(seedBuild.ok, true, seedBuild.stderr);
  assert.equal(seedBuild.lvglCache.status, 'miss');
  const key = seedBuild.lvglCache.key;
  const entryDir = path.join(lvglCacheDirectory(fx.env), key);
  const manifestPath = path.join(entryDir, 'manifest.json');
  assert.equal(fs.existsSync(manifestPath), true);

  const root2 = path.join(fx.base, 'proj-evict-2');
  const buildDir2 = path.join(root2, '.lvglui', 'build');
  fs.mkdirSync(path.join(root2, 'components', 'app_ui', 'src'), { recursive: true });
  fs.mkdirSync(buildDir2, { recursive: true });
  fs.writeFileSync(path.join(root2, 'components', 'app_ui', 'src', 'ui.c'), 'void ui_start(void) {}\n');
  fs.writeFileSync(path.join(root2, 'sdkconfig'), 'CONFIG_LV_USE_FLEX=y\n');
  fs.writeFileSync(path.join(buildDir2, 'lv_conf.h'), fs.readFileSync(fx.ctx.lvConfPath, 'utf8'));
  const ctx2 = {
    ...fx.ctx,
    root: root2,
    uiDir: path.join(root2, 'components', 'app_ui'),
    sources: [path.join(root2, 'components', 'app_ui', 'src', 'ui.c')],
    sdkconfig: path.join(root2, 'sdkconfig'),
    stateDir: path.join(root2, '.lvglui'),
    buildDir: buildDir2,
    outDir: path.join(root2, '.lvglui', 'out'),
    lvConfPath: path.join(buildDir2, 'lv_conf.h'),
  };

  const origRenameSync = fs.renameSync;
  let evictedOnce = false;
  fs.renameSync = (from, to) => {
    const out = origRenameSync.call(fs, from, to);
    if (!evictedOnce && path.resolve(String(to)) === path.resolve(manifestPath)) {
      evictedOnce = true;
      fs.rmSync(entryDir, { recursive: true, force: true });
    }
    return out;
  };
  try {
    const mock2 = makeMockRun(fx);
    const build2 = buildHost(ctx2, { run: mock2.run, env: fx.env, platform: 'win32' });
    assert.equal(evictedOnce, true, 'test hook must evict cache entry after lookup hit');
    assert.equal(build2.ok, true, build2.stderr);
    assert.equal(build2.lvglCache.status, 'miss');
  } finally {
    fs.renameSync = origRenameSync;
  }
});
