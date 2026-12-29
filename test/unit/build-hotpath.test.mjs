// Hot-path build tests: CMake Release default before project(), vcvars
// environment snapshot cache, Node-direct builds with build.cmd fallback,
// configure skip and toolchain discovery caching.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildErrors,
  buildHost,
  expectedCacheScript,
  writeBuildScript,
} from '../../core/build.mjs';
import {
  ENV_CACHE_VERSION,
  cacheDirectory,
  cacheDisabled,
  captureVcvarsEnv,
  invalidateVcvarsEnv,
  loadCachedVcvarsEnv,
  mergeEnv,
  resolveVcvarsEnv,
  saveCachedVcvarsEnv,
  validateVcvarsEnv,
  vcvarsEnvKey,
} from '../../core/envcache.mjs';
import {
  configureStampPath,
  readConfigureStamp,
  CONFIGURE_STAMP_FILE,
  BUILD_STAMP_FILE,
} from '../../core/buildstamp.mjs';
import { clearToolchainCache, findToolchain } from '../../core/toolchain.mjs';
import { LAUNCHER_SOURCES } from '../../core/hostsources.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const NOT_FOUND = { status: 1, stdout: '', stderr: '' };

function tempDir(t, prefix = 'lvglui-hot-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function assertPathEqual(actual, expected, message) {
  const norm = (value) => path.resolve(value).replace(/\\/g, '/').toLowerCase();
  assert.equal(norm(actual), norm(expected), message);
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function makeHotProject(t) {
  const base = tempDir(t, 'lvglui-hot-');
  const toolDir = path.join(base, 'tool');
  const root = path.join(base, 'proj');
  const buildDir = path.join(root, '.lvglui', 'build');
  const outDir = path.join(root, '.lvglui', 'out');
  const uiDir = path.join(root, 'components', 'app_ui');
  const lvglDir = path.join(root, 'managed_components', 'lvgl__lvgl');
  const portInclude = path.join(root, 'components', 'ui_port', 'include');
  const binDir = path.join(base, 'bin');
  const msvcDir = path.join(base, 'msvc', 'bin');
  const vcvarsDir = path.join(base, 'vs');

  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(
    path.join(toolDir, 'CMakeLists.txt'),
    'cmake_minimum_required(VERSION 3.20)\nproject(lvglui C)\n',
  );
  for (const rel of LAUNCHER_SOURCES) {
    if (rel === 'CMakeLists.txt') continue;
    writeFiles(toolDir, { [rel]: `/* ${rel} */\n` });
  }
  writeFiles(toolDir, {
    'host/lv_conf.h': '#define LV_USE_FLEX 0\n',
  });

  const uiC = path.join(uiDir, 'src', 'ui.c');
  writeFiles(uiDir, {
    'include/ui.h': '#pragma once\n',
    'src/ui.c': '#include "ui.h"\nvoid ui_start(void) {}\n',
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

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(msvcDir, { recursive: true });
  fs.mkdirSync(vcvarsDir, { recursive: true });
  const vcvars = path.join(vcvarsDir, 'vcvars64.bat');
  const cmake = path.join(binDir, 'cmake.exe');
  const ninja = path.join(binDir, 'ninja.exe');
  fs.writeFileSync(vcvars, '@exit /b 0\r\n');
  fs.writeFileSync(cmake, 'fake cmake');
  fs.writeFileSync(ninja, 'fake ninja');
  fs.writeFileSync(path.join(msvcDir, 'cl.exe'), 'fake cl');

  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'lv_conf.h'), '#define LV_USE_FLEX 1\n');

  const ctx = {
    ok: true,
    toolDir,
    root,
    configFile,
    config: { font: { mode: 'off' }, build: { dir: '.lvglui/build' } },
    uiDir,
    entry: 'ui_start',
    sources: [uiC],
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
    toolchain: { vcvars, cmake, ninja },
  };
  const cacheDir = path.join(base, 'cache');
  const env = {
    ...process.env,
    LVGLUI_CACHE_DIR: cacheDir,
    VSLANG: '1033',
  };
  const cachedVcvarsEnv = {
    PATH: `${msvcDir};C:\\Windows\\System32`,
    INCLUDE: 'C:\\Program Files\\MSVC\\Include',
    LIB: 'C:\\Program Files\\MSVC\\Lib',
    TEMP: 'C:\\orig-temp',
    TMP: 'C:\\orig-tmp',
    SystemRoot: 'C:\\Windows',
    VSCMD_VER: '17.0.0',
  };
  return {
    base,
    toolDir,
    root,
    buildDir,
    outDir,
    uiDir,
    lvglDir,
    portInclude,
    configFile,
    sdkconfig,
    uiC,
    binDir,
    msvcDir,
    vcvars,
    cmake,
    ninja,
    cacheDir,
    env,
    cachedVcvarsEnv,
    ctx,
  };
}

function makeDirectRun(proj, options = {}) {
  const calls = [];
  let captureCount = 0;
  const run = (cmd, args, runOptions) => {
    calls.push({ cmd, args, options: runOptions });
    if (cmd === 'cmd.exe' && args[0] === '/d') {
      captureCount += 1;
      if (options.captureFails) return { status: 1, stdout: '', stderr: 'vcvars failed' };
      if (options.captureThrows) return { error: new Error('spawn cmd.exe ENOENT'), status: null, stdout: '', stderr: '' };
      const payload = captureCount > 1 && options.refreshEnv ? options.refreshEnv : proj.cachedVcvarsEnv;
      return { status: 0, stdout: JSON.stringify(payload), stderr: '' };
    }
    if (cmd === 'cmd.exe') {
      // build.cmd fallback
      fs.writeFileSync(path.join(proj.buildDir, 'shot.exe'), `fallback-${Date.now()}`);
      return { status: 0, stdout: 'fallback built\n', stderr: '' };
    }
    if (cmd === proj.cmake) {
      fs.writeFileSync(path.join(proj.buildDir, 'build.ninja'), '# ninja\n');
      // Mimic what real cmake writes: every -C cache variable plus the home dir.
      const cacheIndex = args.indexOf('-C');
      const sourceIndex = args.indexOf('-S');
      const cacheFile = cacheIndex >= 0 ? args[cacheIndex + 1] : null;
      let cacheText = 'CMAKE_BUILD_TYPE:STRING=Release\n';
      if (cacheFile && fs.existsSync(cacheFile)) {
        const entries = fs.readFileSync(cacheFile, 'utf8').trim().split('\n').map((line) => {
          const match = line.match(/^set\((\w+) "(.*)" CACHE (\w+) ""\)$/);
          return match ? `${match[1]}:${match[3]}=${match[2]}` : null;
        }).filter(Boolean);
        if (sourceIndex >= 0) entries.push(`CMAKE_HOME_DIRECTORY:INTERNAL=${args[sourceIndex + 1]}`);
        cacheText = `${entries.join('\n')}\n`;
      }
      fs.writeFileSync(path.join(proj.buildDir, 'CMakeCache.txt'), cacheText);
      return { status: 0, stdout: 'configured\n', stderr: '' };
    }
    if (cmd === proj.ninja || (options.ninjaPath && cmd === options.ninjaPath)) {
      if (typeof options.directFail === 'function') return options.directFail(args, runOptions);
      if (options.directFail) return options.directFail;
      fs.writeFileSync(path.join(proj.buildDir, 'shot.exe'), `shot-${Date.now()}-${Math.random()}`);
      return { status: 0, stdout: 'ninja built\n', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `unexpected command ${cmd}` };
  };
  return {
    calls,
    run,
    get captureCount() {
      return captureCount;
    },
    captureCalls: () => calls.filter((call) => call.cmd === 'cmd.exe' && call.args[0] === '/d'),
    scriptCalls: () => calls.filter((call) => call.cmd === 'cmd.exe' && call.args[0] === '/c'),
    configureCalls: () => calls.filter((call) => call.cmd === proj.cmake),
    ninjaCalls: () => calls.filter((call) => call.cmd === proj.ninja),
  };
}

// ---------------------------------------------------------------------------
// 1. CMakeLists.txt / CMakeEntries Release default
// ---------------------------------------------------------------------------

test('CMakeLists.txt selects Release before project()', () => {
  const content = fs.readFileSync(path.join(ROOT, 'CMakeLists.txt'), 'utf8');
  const buildTypeIndex = content.indexOf('set(CMAKE_BUILD_TYPE Release');
  const projectIndex = content.indexOf('project(lvglui C)');
  assert.ok(buildTypeIndex >= 0, 'CMakeLists.txt must set CMAKE_BUILD_TYPE Release');
  assert.ok(projectIndex >= 0, 'CMakeLists.txt must call project(lvglui C)');
  assert.ok(
    buildTypeIndex < projectIndex,
    'CMAKE_BUILD_TYPE must be selected before project() so CMake does not seed Debug',
  );
});

test('lvglui.cmake records CMAKE_BUILD_TYPE=Release', (t) => {
  const proj = makeHotProject(t);
  const cacheText = expectedCacheScript(proj.ctx, { platform: 'win32' });
  assert.match(cacheText, /^set\(CMAKE_BUILD_TYPE "Release" CACHE STRING ""\)$/m);
  const { cacheScript } = writeBuildScript(proj.ctx, { platform: 'win32' });
  assert.match(fs.readFileSync(cacheScript, 'utf8'), /^set\(CMAKE_BUILD_TYPE "Release" CACHE STRING ""\)$/m);
});

function cacheTextFromScript(cacheScript, homeDir) {
  const lines = fs.readFileSync(cacheScript, 'utf8').trim().split('\n');
  const entries = lines.map((line) => {
    const match = line.match(/^set\((\w+) "(.*)" CACHE (\w+) ""\)$/);
    assert.ok(match, `unexpected cache line: ${line}`);
    return `${match[1]}:${match[3]}=${match[2]}`;
  });
  entries.push(`CMAKE_HOME_DIRECTORY:INTERNAL=${homeDir}`);
  return `${entries.join('\n')}\n`;
}

test('an old Debug CMake cache is cleared once and a Release cache is kept', (t) => {
  const proj = makeHotProject(t);
  const first = writeBuildScript(proj.ctx, { platform: 'win32' });
  const debugCache = cacheTextFromScript(first.cacheScript, proj.toolDir)
    .replace(/^CMAKE_BUILD_TYPE:STRING=.*$/m, 'CMAKE_BUILD_TYPE:STRING=Debug');
  fs.writeFileSync(path.join(proj.buildDir, 'CMakeCache.txt'), debugCache);
  fs.writeFileSync(path.join(proj.buildDir, 'build.ninja'), '# stale\n');
  fs.writeFileSync(path.join(proj.buildDir, 'shot.pdb'), 'stale');
  fs.writeFileSync(path.join(proj.buildDir, 'ui.ilk'), 'stale');
  fs.writeFileSync(configureStampPath(proj.buildDir), '{"version":1}\n');
  fs.writeFileSync(path.join(proj.buildDir, 'lv_conf.h'), '/* keep */\n');

  const second = writeBuildScript(proj.ctx, { platform: 'win32' });
  assert.equal(second.cacheCleared, true);
  assert.equal(fs.existsSync(path.join(proj.buildDir, 'CMakeCache.txt')), false);
  assert.equal(fs.existsSync(path.join(proj.buildDir, 'build.ninja')), false);
  assert.equal(fs.existsSync(path.join(proj.buildDir, 'shot.pdb')), false);
  assert.equal(fs.existsSync(path.join(proj.buildDir, 'ui.ilk')), false);
  assert.equal(fs.existsSync(configureStampPath(proj.buildDir)), false);
  assert.equal(fs.readFileSync(path.join(proj.buildDir, 'lv_conf.h'), 'utf8'), '/* keep */\n');

  // A Release cache matching every entry is kept.
  const releaseCache = cacheTextFromScript(second.cacheScript, proj.toolDir);
  fs.writeFileSync(path.join(proj.buildDir, 'CMakeCache.txt'), releaseCache);
  fs.writeFileSync(path.join(proj.buildDir, 'build.ninja'), '# keep\n');
  const third = writeBuildScript(proj.ctx, { platform: 'win32' });
  assert.equal(third.cacheCleared, false);
  assert.equal(fs.existsSync(path.join(proj.buildDir, 'CMakeCache.txt')), true);
  assert.equal(fs.existsSync(path.join(proj.buildDir, 'build.ninja')), true);
});

// ---------------------------------------------------------------------------
// 2. vcvars environment snapshot cache
// ---------------------------------------------------------------------------

function writeFakeCl(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cl.exe'), 'fake cl');
  return dir;
}

function captureEnvFor(clDir, extra = {}) {
  return {
    PATH: `${clDir};C:\\Windows\\System32`,
    INCLUDE: 'C:\\Program Files\\MSVC\\Include',
    LIB: 'C:\\Program Files\\MSVC\\Lib',
    SystemRoot: 'C:\\Windows',
    ...extra,
  };
}

test('vcvars snapshot cache: hit, key invalidation, corrupt JSON and cl validation', (t) => {
  const base = tempDir(t, 'lvglui-envcache-');
  const cacheDir = path.join(base, 'cache');
  const vcvars = path.join(base, 'vs', 'vcvars64.bat');
  fs.mkdirSync(path.dirname(vcvars), { recursive: true });
  fs.writeFileSync(vcvars, '@exit /b 0\r\n');
  const clDir = writeFakeCl(path.join(base, 'msvc', 'bin'));
  const env = { LVGLUI_CACHE_DIR: cacheDir, VSLANG: '1033' };
  let captures = 0;
  const run = () => {
    captures += 1;
    return { status: 0, stdout: JSON.stringify(captureEnvFor(clDir, { VSCMD_VER: `17.${captures}.0` })), stderr: '' };
  };

  const first = resolveVcvarsEnv(vcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(first.ok, true, first.error ?? '');
  assert.equal(first.cached, false);
  assert.equal(captures, 1);

  const second = resolveVcvarsEnv(vcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(second.env.VSCMD_VER, '17.1.0');
  assert.equal(captures, 1, 'cache hit must not recapture');

  const cacheFiles = fs.readdirSync(cacheDir).filter((name) => name.startsWith('vcvars-env-'));
  assert.equal(cacheFiles.length, 1);

  // mtime-only change invalidates the key.
  const { mtimeMs } = fs.statSync(vcvars);
  const later = new Date(mtimeMs + 5000);
  fs.utimesSync(vcvars, later, later);
  const third = resolveVcvarsEnv(vcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(third.ok, true);
  assert.equal(third.cached, false);
  assert.equal(captures, 2);

  // size change invalidates the key.
  fs.writeFileSync(vcvars, '@exit /b 0\r\nrem changed size\r\n');
  const fourth = resolveVcvarsEnv(vcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(fourth.cached, false);
  assert.equal(captures, 3);

  // path change gives a different key (even with identical bytes).
  const otherVcvars = path.join(base, 'vs2', 'vcvars64.bat');
  fs.mkdirSync(path.dirname(otherVcvars), { recursive: true });
  fs.copyFileSync(vcvars, otherVcvars);
  const st = fs.statSync(vcvars);
  fs.utimesSync(otherVcvars, st.atime, st.mtime);
  const fifth = resolveVcvarsEnv(otherVcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(fifth.cached, false);
  assert.equal(captures, 4);

  // Corrupt JSON is a miss and is re-captured/rewritten.
  const currentKey = vcvarsEnvKey(otherVcvars, { env });
  const corruptFile = path.join(cacheDir, `vcvars-env-${currentKey}.json`);
  fs.writeFileSync(corruptFile, '{not json');
  const sixth = resolveVcvarsEnv(otherVcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(sixth.ok, true);
  assert.equal(sixth.cached, false);
  assert.equal(captures, 5);
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(corruptFile, 'utf8')));

  // Valid JSON whose cached PATH cannot resolve cl.exe is rejected.
  const cached = JSON.parse(fs.readFileSync(corruptFile, 'utf8'));
  cached.env.PATH = 'C:\\NoSuchMSVC\\bin';
  fs.writeFileSync(corruptFile, JSON.stringify(cached));
  assert.equal(loadCachedVcvarsEnv(otherVcvars, { env }), null);
  assert.equal(validateVcvarsEnv(cached.env).ok, false);
  const seventh = resolveVcvarsEnv(otherVcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(seventh.cached, false);
  assert.equal(captures, 6);
});

test('vcvars snapshot cache: LVGLUI_NO_CACHE=1 skips disk reads and writes', (t) => {
  const base = tempDir(t, 'lvglui-nocache-');
  const cacheDir = path.join(base, 'cache');
  const vcvars = path.join(base, 'vcvars64.bat');
  fs.writeFileSync(vcvars, '@exit /b 0\r\n');
  const clDir = writeFakeCl(path.join(base, 'msvc'));
  const env = { LVGLUI_CACHE_DIR: cacheDir, LVGLUI_NO_CACHE: '1' };
  let captures = 0;
  const run = () => {
    captures += 1;
    return { status: 0, stdout: JSON.stringify(captureEnvFor(clDir, { CAPTURE: String(captures) })), stderr: '' };
  };
  assert.equal(cacheDisabled(env), true);
  const a = resolveVcvarsEnv(vcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  const b = resolveVcvarsEnv(vcvars, { env, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.cached, false);
  assert.equal(b.cached, false);
  assert.equal(captures, 2);
  assert.equal(fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).length > 0, false);
});

test('cache directory honours LVGLUI_CACHE_DIR, LOCALAPPDATA and tmpdir fallback', () => {
  assert.equal(cacheDirectory({ LVGLUI_CACHE_DIR: '/tmp/custom-cache' }), path.resolve('/tmp/custom-cache'));
  assert.equal(
    cacheDirectory({ LOCALAPPDATA: 'C:/Users/a/AppData/Local' }, 'win32'),
    path.join('C:/Users/a/AppData/Local', 'lvglui', 'cache'),
  );
  assert.equal(cacheDirectory({}, 'win32'), path.join(os.tmpdir(), 'lvglui-cache'));
  assert.equal(cacheDisabled({ LVGLUI_NO_CACHE: '1' }), true);
  assert.equal(cacheDisabled({ LVGLUI_NO_CACHE: '0' }), false);
  assert.equal(cacheDisabled({}), false);
});

test('mergeEnv prepends cached PATH, preserves caller non-toolchain vars, and overrides TMP/TEMP', () => {
  const merged = mergeEnv(
    { Path: 'C:\\base', TEMP: 'C:\\base-temp', KEEP: 'yes', CFLAGS: '-O2', LDFLAGS: '-Wl,--gc-sections' },
    { PATH: 'C:\\msvc', TEMP: 'C:\\vcvars-temp', INCLUDE: 'C:\\msvc\\inc', CFLAGS: '-evil', KEEP: 'clobber' },
    { TMP: 'C:\\build\\tmp', TEMP: 'C:\\build\\tmp' },
  );
  assert.equal(merged.PATH, 'C:\\msvc;C:\\base');
  assert.equal(merged.Path, undefined);
  assert.equal(merged.TEMP, 'C:\\build\\tmp');
  assert.equal(merged.TMP, 'C:\\build\\tmp');
  assert.equal(merged.INCLUDE, 'C:\\msvc\\inc');
  assert.equal(merged.KEEP, 'yes');
  assert.equal(merged.CFLAGS, '-O2');
  assert.equal(merged.LDFLAGS, '-Wl,--gc-sections');
});

test('P0-2 & P1-17: envcache strips secrets, saves diff-only schema v2, and validates Path case-insensitively', (t) => {
  assert.equal(ENV_CACHE_VERSION, 2);
  const base = tempDir(t, 'lvglui-envsec-');
  const cacheDir = path.join(base, 'cache');
  const vcvars = path.join(base, 'vcvars64.bat');
  fs.writeFileSync(vcvars, '@exit /b 0\r\n');
  const clDir = writeFakeCl(path.join(base, 'msvc', 'bin'));
  const callerEnv = {
    LVGLUI_CACHE_DIR: cacheDir,
    SystemRoot: 'C:\\Windows',
    OPENAI_API_KEY: 'sk-secret',
    GITHUB_TOKEN: 'ghp_secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    HTTP_PROXY: 'http://proxy:8080',
    CFLAGS: '-Wall',
    CUSTOM_APP_VAR: 'keep-me',
  };
  let seenChildEnv = null;
  const run = (_cmd, _args, runOptions) => {
    seenChildEnv = runOptions.env;
    // Even if a rogue/legacy stdout echoed secrets, diff filtering must drop them.
    return {
      status: 0,
      stdout: JSON.stringify({
        Path: `${clDir};C:\\Windows\\System32`,
        INCLUDE: 'C:\\MSVC\\include',
        LIB: 'C:\\MSVC\\lib',
        VCINSTALLDIR: 'C:\\MSVC\\VC\\',
        OPENAI_API_KEY: 'sk-secret',
        GITHUB_TOKEN: 'ghp_secret',
        CFLAGS: '-bad',
      }),
      stderr: '',
    };
  };

  const res = resolveVcvarsEnv(vcvars, { env: callerEnv, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(res.ok, true, res.error ?? '');
  for (const forbidden of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'HTTP_PROXY', 'CFLAGS', 'CUSTOM_APP_VAR']) {
    assert.equal(Object.hasOwn(seenChildEnv, forbidden), false, `child env leaked ${forbidden}`);
    assert.equal(Object.hasOwn(res.env, forbidden), false, `cached env leaked ${forbidden}`);
  }
  const files = fs.readdirSync(cacheDir).filter((n) => n.startsWith('vcvars-env-'));
  assert.equal(files.length, 1);
  const raw = fs.readFileSync(path.join(cacheDir, files[0]), 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 2);
  assert.doesNotMatch(raw, /sk-secret|ghp_secret|aws-secret|proxy:8080|CFLAGS|CUSTOM_APP_VAR/);
  assert.equal(parsed.env.PATH, clDir, 'diff PATH must omit base System32 entry');
  assert.equal(parsed.env.VCINSTALLDIR, 'C:\\MSVC\\VC\\');

  // P1-17: validateVcvarsEnv accepts mixed-case Path/Include/Lib.
  assert.equal(validateVcvarsEnv({
    Path: `${clDir};C:\\Windows\\System32`,
    Include: 'C:\\MSVC\\include',
    Lib: 'C:\\MSVC\\lib',
  }).ok, true);

  // Old v1 cache files must be treated as a miss.
  parsed.version = 1;
  fs.writeFileSync(path.join(cacheDir, files[0]), JSON.stringify(parsed));
  assert.equal(loadCachedVcvarsEnv(vcvars, { env: callerEnv }), null);
});

test('captureVcvarsEnv runs the prescribed cmd.exe command and validates output', (t) => {
  const base = tempDir(t, 'lvglui-capture-');
  const vcvars = path.join(base, 'VC', 'vcvars64.bat');
  const clDir = writeFakeCl(path.join(base, 'msvc'));
  const calls = [];
  const run = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return { status: 0, stdout: JSON.stringify(captureEnvFor(clDir)), stderr: '' };
  };
  const result = captureVcvarsEnv(vcvars, { env: {}, run, tmpDir: path.join(base, 'tmp') });
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'cmd.exe');
  assert.equal(calls[0].args[0], '/d');
  assert.equal(calls[0].args[1], '/s');
  assert.equal(calls[0].args[2], '/c');
  const inner = calls[0].args[3];
  assert.ok(inner.startsWith('"') && inner.endsWith('"'), inner);
  assert.ok(inner.includes(`call "${path.win32.normalize(vcvars)}" >nul 2> "`), inner);
  assert.ok(inner.includes('&&'), 'node must only run when vcvars succeeded');
  assert.ok(inner.includes(process.execPath), inner);
  assert.ok(inner.includes('process.stdout.write(JSON.stringify(process.env))'), inner);
  assert.equal(result.vcvarsLog, path.join(path.resolve(base, 'tmp'), 'vcvars.log'));
  assert.equal(calls[0].options.windowsVerbatimArguments, true);

  const badJson = captureVcvarsEnv(vcvars, {
    env: {},
    run: () => ({ status: 0, stdout: 'not-json', stderr: '' }),
    tmpDir: path.join(base, 'tmp'),
  });
  assert.equal(badJson.ok, false);
  const badStatus = captureVcvarsEnv(vcvars, {
    env: {},
    run: () => ({ status: 1, stdout: '', stderr: 'boom' }),
    tmpDir: path.join(base, 'tmp'),
  });
  assert.equal(badStatus.ok, false);
});

test('invalidateVcvarsEnv removes the cached snapshot for the current key', (t) => {
  const base = tempDir(t, 'lvglui-invalidate-');
  const cacheDir = path.join(base, 'cache');
  const vcvars = path.join(base, 'vcvars64.bat');
  fs.writeFileSync(vcvars, '@exit /b 0\r\n');
  const clDir = writeFakeCl(path.join(base, 'msvc'));
  const env = { LVGLUI_CACHE_DIR: cacheDir };
  assert.equal(saveCachedVcvarsEnv(vcvars, captureEnvFor(clDir), { env }), true);
  const key = vcvarsEnvKey(vcvars, { env });
  assert.equal(fs.existsSync(path.join(cacheDir, `vcvars-env-${key}.json`)), true);
  assert.equal(invalidateVcvarsEnv(vcvars, { env }), true);
  assert.equal(fs.existsSync(path.join(cacheDir, `vcvars-env-${key}.json`)), false);
  assert.equal(loadCachedVcvarsEnv(vcvars, { env }), null);
});

// ---------------------------------------------------------------------------
// 2b/3. Node-direct build, build.cmd fallback and configure skip
// ---------------------------------------------------------------------------

test('buildHost uses the cached vcvars env to spawn cmake/ninja directly with TMP/TEMP', (t) => {
  const proj = makeHotProject(t);
  const mock = makeDirectRun(proj);
  const build = buildHost(proj.ctx, { run: mock.run, env: proj.env, platform: 'win32' });

  assert.equal(build.ok, true, build.stderr);
  assert.equal(build.exitCode, 0);
  assert.equal(mock.captureCount, 1, 'first build captures vcvars once');
  assert.equal(mock.scriptCalls().length, 0, 'cmd.exe build.cmd must not run');
  assert.equal(mock.configureCalls().length, 1);
  assert.equal(mock.ninjaCalls().length, 1);

  const configure = mock.configureCalls()[0];
  assertPathEqual(configure.cmd, proj.cmake);
  assert.deepEqual(configure.args.slice(0, 6), ['-S', proj.toolDir, '-B', proj.buildDir, '-G', 'Ninja']);
  assert.ok(configure.args.includes(`-DCMAKE_MAKE_PROGRAM=${proj.ninja}`));
  assert.deepEqual(configure.args.slice(-2), ['-C', path.join(proj.buildDir, 'lvglui.cmake')]);
  assert.equal(configure.options.env.TMP, path.join(proj.buildDir, 'tmp'));
  assert.equal(configure.options.env.TEMP, path.join(proj.buildDir, 'tmp'));
  assert.ok(configure.options.env.PATH.startsWith(proj.msvcDir));

  const ninja = mock.ninjaCalls()[0];
  assertPathEqual(ninja.cmd, proj.ninja);
  assert.deepEqual(ninja.args, ['-C', proj.buildDir, 'ui', 'shot', 'preview']);
  assert.equal(ninja.options.env.TMP, path.join(proj.buildDir, 'tmp'));

  const log = fs.readFileSync(build.logPath, 'utf8');
  assert.ok(log.includes('configured'));
  assert.ok(log.includes('ninja built'));
  assert.ok(!log.includes('vcvars64.bat'), 'successful direct build log has no vcvars noise');
  assert.deepEqual(buildErrors(build), []);

  // Second call hits the snapshot cache: no capture, and no configure because
  // the configure stamp matches.
  const mock2 = makeDirectRun(proj);
  const second = buildHost(proj.ctx, { run: mock2.run, env: proj.env, platform: 'win32' });
  assert.equal(second.ok, true, second.stderr);
  assert.equal(mock2.captureCount, 0, 'cached snapshot must be reused');
  assert.equal(mock2.configureCalls().length, 0, 'unchanged inputs skip cmake configure');
  assert.equal(mock2.ninjaCalls().length, 1);
  assert.deepEqual(mock2.ninjaCalls()[0].args, ['-C', proj.buildDir, 'ui', 'shot', 'preview']);

  // buildHost honours an explicit targets list.
  const mock3 = makeDirectRun(proj);
  const third = buildHost(proj.ctx, { run: mock3.run, env: proj.env, targets: ['shot'], platform: 'win32' });
  assert.equal(third.ok, true, third.stderr);
  assert.deepEqual(mock3.ninjaCalls()[0].args, ['-C', proj.buildDir, 'shot']);
});

test('buildHost falls back to build.cmd when capture fails, keeping probe noise out of errors', (t) => {
  const proj = makeHotProject(t);
  const mock = makeDirectRun(proj, { captureFails: true });
  const build = buildHost(proj.ctx, { run: mock.run, env: proj.env, platform: 'win32' });
  assert.equal(build.ok, true, build.stderr);
  assert.equal(mock.captureCount, 1);
  assert.equal(mock.configureCalls().length, 0);
  assert.equal(mock.ninjaCalls().length, 0);
  assert.equal(mock.scriptCalls().length, 1);
  assert.deepEqual(mock.scriptCalls()[0].args, ['/c', path.join(proj.buildDir, 'build.cmd')]);
  assert.equal(
    fs.existsSync(proj.cacheDir)
      ? fs.readdirSync(proj.cacheDir).filter((n) => n.startsWith('vcvars-env-')).length
      : 0,
    0,
  );
  assert.deepEqual(buildErrors(build), []);
});

test('P1-4: build.cmd fallback forwards caller options.env on both capture failure and stale-env retry', (t) => {
  const customEnv = {
    CUSTOM_CALLER_FLAG: 'enabled',
    CFLAGS: '-DCUSTOM_FLAG=1',
  };

  // Case 1: vcvars capture fails -> direct fallback to build.cmd.
  const proj1 = makeHotProject(t);
  const mock1 = makeDirectRun(proj1, { captureFails: true });
  const build1 = buildHost(proj1.ctx, {
    run: mock1.run,
    env: { ...proj1.env, ...customEnv },
    platform: 'win32',
  });
  assert.equal(build1.ok, true, build1.stderr);
  assert.equal(mock1.scriptCalls().length, 1);
  assert.equal(mock1.scriptCalls()[0].options.env.CUSTOM_CALLER_FLAG, 'enabled');
  assert.equal(mock1.scriptCalls()[0].options.env.CFLAGS, '-DCUSTOM_FLAG=1');

  // Case 2: stale-env error during ninja -> fallback retry via build.cmd.
  const proj2 = makeHotProject(t);
  const mock2 = makeDirectRun(proj2, {
    directFail: () => ({
      status: 1,
      stdout: '',
      stderr: "'cl.exe' is not recognized as an internal or external command\r\n",
    }),
  });
  const build2 = buildHost(proj2.ctx, {
    run: mock2.run,
    env: { ...proj2.env, ...customEnv },
    platform: 'win32',
  });
  assert.equal(build2.ok, true, build2.stderr);
  assert.equal(mock2.scriptCalls().length, 1);
  assert.equal(mock2.scriptCalls()[0].options.env.CUSTOM_CALLER_FLAG, 'enabled');
  assert.equal(mock2.scriptCalls()[0].options.env.CFLAGS, '-DCUSTOM_FLAG=1');
});

test('buildHost invalidates a stale snapshot, retries through build.cmd and refreshes the cache', (t) => {
  const proj = makeHotProject(t);
  const refreshedClDir = writeFakeCl(path.join(proj.base, 'msvc-refreshed'));
  const refreshedEnv = captureEnvFor(refreshedClDir, { VSCMD_VER: '17.9.0-refreshed' });
  const mock = makeDirectRun(proj, {
    directFail: () => ({
      status: 1,
      stdout: 'ninja: build stopped: subcommand failed.\n',
      stderr: "'cl.exe' is not recognized as an internal or external command\r\n",
    }),
    refreshEnv: refreshedEnv,
  });
  const build = buildHost(proj.ctx, { run: mock.run, env: proj.env, platform: 'win32' });

  assert.equal(build.ok, true, build.stderr);
  assert.equal(build.exitCode, 0);
  assert.equal(mock.configureCalls().length, 1);
  assert.equal(mock.ninjaCalls().length, 1);
  assert.equal(mock.scriptCalls().length, 1, 'suspected env failure must retry build.cmd once');
  assert.equal(mock.captureCount, 2, 'snapshot is invalidated and re-captured after the retry');
  const log = fs.readFileSync(build.logPath, 'utf8');
  assert.ok(log.includes('cl.exe'), log);
  const cacheFiles = fs.readdirSync(proj.cacheDir).filter((n) => n.startsWith('vcvars-env-'));
  assert.equal(cacheFiles.length, 1);
  const cached = JSON.parse(fs.readFileSync(path.join(proj.cacheDir, cacheFiles[0]), 'utf8'));
  assert.equal(cached.env.VSCMD_VER, '17.9.0-refreshed');
  // configure stamp and Fast Skip stamp are valid after the successful retry.
  assert.ok(fs.existsSync(configureStampPath(proj.buildDir)));
  assert.ok(fs.existsSync(path.join(proj.buildDir, BUILD_STAMP_FILE)));
});

test('buildHost does not retry build.cmd for a genuine compile error', (t) => {
  const proj = makeHotProject(t);
  const mock = makeDirectRun(proj, {
    directFail: () => ({
      status: 1,
      stdout: 'ui.c\r\n',
      stderr: 'ui.c(3): error C2065: \'undeclared\': undeclared identifier\r\n',
    }),
  });
  const build = buildHost(proj.ctx, { run: mock.run, env: proj.env, platform: 'win32' });
  assert.equal(build.ok, false);
  assert.equal(build.exitCode, 1);
  assert.equal(mock.scriptCalls().length, 0, 'a real compile error must not be retried');
  assert.equal(mock.captureCount, 1);
  const log = fs.readFileSync(build.logPath, 'utf8');
  assert.ok(log.includes('C2065'));
  assert.equal(fs.existsSync(path.join(proj.buildDir, BUILD_STAMP_FILE)), false);
});

test('configure is re-run when inputs change or forceConfigure is set', (t) => {
  const proj = makeHotProject(t);
  const runOnce = (ctx, options = {}) => {
    const mock = makeDirectRun(proj);
    const build = buildHost(ctx, { run: mock.run, env: proj.env, platform: 'win32', ...options });
    assert.equal(build.ok, true, build.stderr);
    return mock;
  };

  // 1. Cold build configures.
  const first = runOnce(proj.ctx);
  assert.equal(first.configureCalls().length, 1);
  assert.ok(fs.existsSync(configureStampPath(proj.buildDir)));

  // 2. Unchanged inputs skip configure.
  const second = runOnce(proj.ctx);
  assert.equal(second.configureCalls().length, 0);

  // 3. forceConfigure re-runs configure.
  const forced = runOnce(proj.ctx, { forceConfigure: true });
  assert.equal(forced.configureCalls().length, 1);

  // 4. A changed lvglui.cmake on disk is rewritten and forces configure.
  fs.writeFileSync(path.join(proj.buildDir, 'lvglui.cmake'), 'set(WRONG "x")\n');
  const cacheEdited = runOnce(proj.ctx);
  assert.equal(cacheEdited.configureCalls().length, 1);
  assert.match(fs.readFileSync(path.join(proj.buildDir, 'lvglui.cmake'), 'utf8'), /LVGLUI_WIDTH "240"/);

  // 5. Adding a UI .c file (ctx.sources changes) forces configure.
  const newC = path.join(proj.uiDir, 'src', 'extra.c');
  fs.writeFileSync(newC, 'void extra(void) {}\n');
  const withNewSource = { ...proj.ctx, sources: [...proj.ctx.sources, newC] };
  const added = runOnce(withNewSource);
  assert.equal(added.configureCalls().length, 1);

  // 6. Deleting that UI .c file forces configure again.
  fs.rmSync(newC);
  const removed = runOnce(proj.ctx);
  assert.equal(removed.configureCalls().length, 1);

  // 7. Changing CMakeLists.txt (stat in the configure stamp) forces configure.
  fs.appendFileSync(path.join(proj.toolDir, 'CMakeLists.txt'), '# changed\n');
  const cmakeListsChanged = runOnce(proj.ctx);
  assert.equal(cmakeListsChanged.configureCalls().length, 1);

  // 8. Changing the toolchain (ninja path) forces configure.
  const ninja2 = path.join(proj.binDir, 'ninja2.exe');
  fs.copyFileSync(proj.ninja, ninja2);
  const ctx2 = { ...proj.ctx, toolchain: { ...proj.ctx.toolchain, ninja: ninja2 } };
  const mock = makeDirectRun(proj, { ninjaPath: ninja2 });
  const build = buildHost(ctx2, { run: mock.run, env: proj.env, platform: 'win32' });
  assert.equal(build.ok, true, build.stderr);
  assert.equal(mock.configureCalls().length, 1);
  assert.ok(mock.configureCalls()[0].args.includes(`-DCMAKE_MAKE_PROGRAM=${ninja2}`));

  // 9. The stamped values are recorded in .configure-stamp.json.
  const stamp = readConfigureStamp(proj.buildDir);
  assert.equal(stamp.version, 1);
  assert.match(stamp.lvgluiCmakeSha256, /^[0-9a-f]{64}$/);
  assert.match(stamp.uiSourcesHash, /^[0-9a-f]{64}$/);
  assert.match(stamp.toolchainKey, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(path.join(proj.buildDir, CONFIGURE_STAMP_FILE)), true);
});

// ---------------------------------------------------------------------------
// 5. findToolchain cache + probe order
// ---------------------------------------------------------------------------

function makeToolchainFixture(t) {
  const base = tempDir(t, 'lvglui-tc-cache-');
  const paths = {
    vcvars: path.join(base, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'),
    cmake: path.join(base, 'bin', 'cmake.exe'),
    ninja: path.join(base, 'bin', 'ninja.exe'),
  };
  for (const value of Object.values(paths)) {
    fs.mkdirSync(path.dirname(value), { recursive: true });
    fs.writeFileSync(value, '');
  }
  const cacheDir = path.join(base, 'cache');
  return { base, paths, cacheDir };
}

test('findToolchain uses memory and disk caches and validates paths on every hit', (t) => {
  const fx = makeToolchainFixture(t);
  const config = { build: { ...fx.paths } };
  const env = { LVGLUI_CACHE_DIR: fx.cacheDir, PATH: '' };
  clearToolchainCache();

  const first = findToolchain({ root: fx.base, config, env, platform: 'win32' });
  assert.equal(first.ok, true);
  assert.equal(first.source, 'config');
  assertPathEqual(first.cmake, fx.paths.cmake);
  const files = fs.readdirSync(fx.cacheDir).filter((n) => n.startsWith('toolchain-'));
  assert.equal(files.length, 1);
  const cacheFile = path.join(fx.cacheDir, files[0]);

  // Overwrite the disk entry with a sentinel and clear memory: a disk hit must
  // return the sentinel without re-probing config.
  const sentinelCmake = path.join(fx.base, 'bin', 'sentinel-cmake.exe');
  fs.writeFileSync(sentinelCmake, '');
  const entry = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  entry.cmake = sentinelCmake;
  entry.source = 'idf-tools';
  fs.writeFileSync(cacheFile, JSON.stringify(entry));
  clearToolchainCache();
  const diskHit = findToolchain({ root: fx.base, config, env, platform: 'win32' });
  assert.equal(diskHit.ok, true);
  assertPathEqual(diskHit.cmake, sentinelCmake);
  assert.equal(diskHit.source, 'idf-tools');

  // Deleting a cached path invalidates both memory and disk entries and
  // re-probes; the explicit config path now wins again.
  fs.rmSync(sentinelCmake);
  const reprobed = findToolchain({ root: fx.base, config, env, platform: 'win32' });
  assert.equal(reprobed.ok, true);
  assertPathEqual(reprobed.cmake, fx.paths.cmake);
  assert.equal(reprobed.source, 'config');

  // Memory hit that later loses its file re-probes and reports the problem.
  const memHit = findToolchain({ root: fx.base, config, env, platform: 'win32' });
  assert.equal(memHit.ok, true);
  fs.rmSync(fx.paths.cmake);
  const missing = findToolchain({ root: fx.base, config, env, platform: 'win32' });
  assert.equal(missing.ok, false);
  assert.equal(missing.cmake, null);
  assert.match(missing.problems.join('\n'), /cmake/);
});

test('findToolchain cache key changes with env overrides and honours LVGLUI_NO_CACHE', (t) => {
  const fx = makeToolchainFixture(t);
  const ninjaB = path.join(fx.base, 'bin', 'ninja-b.exe');
  fs.writeFileSync(ninjaB, '');
  const envA = {
    LVGLUI_CACHE_DIR: fx.cacheDir,
    LVGLUI_VCVARS: fx.paths.vcvars,
    LVGLUI_CMAKE: fx.paths.cmake,
    LVGLUI_NINJA: fx.paths.ninja,
    PATH: '',
  };
  const envB = { ...envA, LVGLUI_NINJA: ninjaB };
  clearToolchainCache();
  const a = findToolchain({ root: fx.base, config: {}, env: envA, platform: 'win32' });
  assert.equal(a.ok, true, a.problems.join('\n'));
  assertPathEqual(a.ninja, fx.paths.ninja);
  const b = findToolchain({ root: fx.base, config: {}, env: envB, platform: 'win32' });
  assert.equal(b.ok, true, b.problems.join('\n'));
  assertPathEqual(b.ninja, ninjaB, 'changing LVGLUI_NINJA must use a different cache key');

  const noCacheDir = path.join(fx.base, 'cache-disabled');
  const noCacheEnv = { ...envA, LVGLUI_CACHE_DIR: noCacheDir, LVGLUI_NO_CACHE: '1' };
  const c = findToolchain({ root: fx.base, config: {}, env: noCacheEnv, platform: 'win32' });
  assert.equal(c.ok, true);
  assert.equal(fs.existsSync(noCacheDir), false, 'LVGLUI_NO_CACHE=1 must not write the disk cache');
});

test('findToolchain prefers IDF tools directories before spawning where.exe', (t) => {
  const base = tempDir(t, 'lvglui-tc-idf-');
  const toolsRoot = path.join(base, 'idf-tools');
  const cmake = path.join(toolsRoot, 'cmake', '4.0.3', 'bin', 'cmake.exe');
  const ninja = path.join(toolsRoot, 'ninja', '1.12.1', 'ninja.exe');
  const vcvars = path.join(base, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  for (const file of [cmake, ninja, vcvars]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  let whereCalls = 0;
  const r = findToolchain({
    root: base,
    config: { build: { vcvars } },
    env: { IDF_TOOLS_PATH: toolsRoot, PATH: '' },
    platform: 'win32',
    run: (cmd) => {
      if (cmd === 'where.exe') whereCalls += 1;
      return NOT_FOUND;
    },
  });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assertPathEqual(r.cmake, cmake);
  assertPathEqual(r.ninja, ninja);
  assert.equal(whereCalls, 0, 'where.exe must not be spawned when IDF tools resolve both');

  // IDF_TOOLS_PATH pointing at the parent of tools/ (the real ESP-IDF shape)
  // works as well.
  const idfBase = path.join(base, 'Espressif');
  const toolsBase = path.join(idfBase, 'tools');
  const cmake2 = path.join(toolsBase, 'cmake', '4.0.3', 'bin', 'cmake.exe');
  const ninja2 = path.join(toolsBase, 'ninja', '1.12.1', 'ninja.exe');
  for (const file of [cmake2, ninja2]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  const r2 = findToolchain({
    root: base,
    config: { build: { vcvars } },
    env: { IDF_TOOLS_PATH: idfBase, PATH: '' },
    platform: 'win32',
    run: () => {
      whereCalls += 1;
      return NOT_FOUND;
    },
  });
  assert.equal(r2.ok, true, r2.problems.join('\n'));
  assertPathEqual(r2.cmake, cmake2);
  assertPathEqual(r2.ninja, ninja2);
  assert.equal(whereCalls, 0);
});

test('buildHost returns script and CLI/MCP do not call writeBuildScript outside buildHost (P1-5)', (t) => {
  const proj = makeHotProject(t);
  const mock = makeDirectRun(proj);
  const build = buildHost(proj.ctx, { run: mock.run, env: proj.env, platform: 'win32' });
  assert.equal(build.ok, true, build.stderr);
  assert.equal(build.script, path.join(proj.buildDir, 'build.cmd'));
  assert.equal(fs.existsSync(build.script), true);

  for (const rel of ['cli/lvglui.mjs', 'cli/lvglui-mcp.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      /\bwriteBuildScript\b/.test(src),
      false,
      `${rel} must delegate writeBuildScript to buildHost under .build-lock`,
    );
  }
});
