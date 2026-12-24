import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findToolchain } from '../../core/toolchain.mjs';
import { writeBuildScript, buildHost, buildErrors } from '../../core/build.mjs';
import { toolchainKey } from '../../core/buildstamp.mjs';

function tempDir(t, prefix = 'lvglui-tc-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

function fakeTools(dir) {
  return {
    vcvars: touch(path.join(dir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')),
    cmake: touch(path.join(dir, 'bin', 'cmake.exe')),
    ninja: touch(path.join(dir, 'bin', 'ninja.exe')),
  };
}



// Plan-style context with explicit, absolute, forward-slash paths.
function planCtx(buildDir) {
  return {
    toolDir: 'D:/LVGL_preview',
    root: 'D:/proj',
    buildDir,
    uiDir: 'D:/proj/components/app_ui',
    lvgl: { dir: 'D:/proj/managed_components/lvgl__lvgl' },
    entry: 'ui_start',
    display: { width: 240, height: 320 },
    toolchain: {
      vcvars: 'C:/vs/vcvars64.bat',
      cmake: 'C:/cmake/bin/cmake.exe',
      ninja: 'C:/ninja/ninja.exe',
    },
  };
}

const NOT_FOUND = { status: 1, stdout: '', stderr: '' };

test('uses explicit config paths first', { skip: process.platform !== 'win32' }, () => {
  const r = findToolchain({
    root: 'D:/p',
    config: {
      build: {
        vcvars: 'C:/vs/vcvars64.bat',
        cmake: 'C:/cmake/bin/cmake.exe',
        ninja: 'C:/ninja/ninja.exe',
      },
    },
    idf: { path: 'E:/idf' },
    env: {},
    exists: () => true,
    run: () => ({ status: 0, stdout: '' }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.cmake, 'C:/cmake/bin/cmake.exe');
  assert.equal(r.vcvars, 'C:/vs/vcvars64.bat');
  assert.equal(r.ninja, 'C:/ninja/ninja.exe');
  assert.equal(r.source, 'config');
  assert.deepEqual(r.problems, []);
});

test('an explicitly configured missing path is a problem and does not fall back', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const tools = fakeTools(base);
  const missing = path.join(base, 'missing', 'cmake.exe');
  const r = findToolchain({
    root: base,
    config: { build: { cmake: missing } },
    env: {
      LVGLUI_VCVARS: tools.vcvars,
      LVGLUI_NINJA: tools.ninja,
    },
    run: () => ({ status: 0, stdout: tools.cmake }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.cmake, null, 'broken explicit cmake must not fall back to PATH');
  assert.equal(r.vcvars, tools.vcvars);
  assert.equal(r.ninja, tools.ninja);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /cmake/);
  assert.match(r.problems[0], /does not exist/);
});

test('env overrides explicit config paths for vcvars, cmake, and ninja (P1-6a)', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const cfgTools = fakeTools(path.join(base, 'cfg'));
  const envTools = fakeTools(path.join(base, 'env'));
  const r = findToolchain({
    root: base,
    config: {
      build: {
        vcvars: cfgTools.vcvars,
        cmake: cfgTools.cmake,
        ninja: cfgTools.ninja,
      },
    },
    env: {
      LVGLUI_VCVARS: envTools.vcvars,
      LVGLUI_CMAKE: envTools.cmake,
      LVGLUI_NINJA: envTools.ninja,
    },
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'env');
  assert.deepEqual([r.vcvars, r.cmake, r.ninja], [envTools.vcvars, envTools.cmake, envTools.ninja]);
});

test('env paths win when config has no build paths', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const tools = fakeTools(base);
  const r = findToolchain({
    root: base,
    config: {},
    env: {
      LVGLUI_VCVARS: tools.vcvars,
      LVGLUI_CMAKE: tools.cmake,
      LVGLUI_NINJA: tools.ninja,
    },
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'env');
  assert.deepEqual([r.vcvars, r.cmake, r.ninja], [tools.vcvars, tools.cmake, tools.ninja]);
});

test('relative config paths are resolved against root', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  touch(path.join(base, 'tools', 'vcvars64.bat'));
  touch(path.join(base, 'tools', 'cmake.exe'));
  touch(path.join(base, 'tools', 'ninja.exe'));
  const r = findToolchain({
    root: base,
    config: {
      build: { vcvars: 'tools/vcvars64.bat', cmake: 'tools/cmake.exe', ninja: 'tools/ninja.exe' },
    },
    env: {},
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, true);
  assert.equal(r.vcvars, path.join(base, 'tools', 'vcvars64.bat'));
  assert.equal(r.cmake, path.join(base, 'tools', 'cmake.exe'));
  assert.equal(r.ninja, path.join(base, 'tools', 'ninja.exe'));
});

test('relative env paths are resolved against root', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  touch(path.join(base, 'bin', 'vcvars64.bat'));
  touch(path.join(base, 'bin', 'cmake.exe'));
  touch(path.join(base, 'bin', 'ninja.exe'));
  const r = findToolchain({
    root: base,
    config: {},
    env: {
      LVGLUI_VCVARS: 'bin/vcvars64.bat',
      LVGLUI_CMAKE: 'bin/cmake.exe',
      LVGLUI_NINJA: 'bin/ninja.exe',
    },
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, true);
  assert.equal(r.cmake, path.resolve(base, 'bin', 'cmake.exe'));
  assert.equal(r.source, 'env');
});

test('discovers cmake and ninja through where.exe', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const tools = fakeTools(base);
  const calls = [];
  const r = findToolchain({
    root: base,
    config: { build: { vcvars: tools.vcvars } },
    env: {},
    run: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'where.exe' && args[0] === 'cmake') return { status: 0, stdout: `${tools.cmake}\r\n` };
      if (cmd === 'where.exe' && args[0] === 'ninja') return { status: 0, stdout: `${tools.ninja}\r\n` };
      return NOT_FOUND;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.cmake, tools.cmake);
  assert.equal(r.ninja, tools.ninja);
  assert.equal(r.vcvars, tools.vcvars);
  assert.equal(r.source, 'mixed', 'vcvars is config while cmake/ninja are path');
  assert.deepEqual(calls, [['where.exe', 'cmake'], ['where.exe', 'ninja']]);
});

test('discovers vcvars through vswhere', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const programFiles = path.join(base, 'Program Files');
  const vswhere = touch(path.join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'));
  const installation = path.join(base, 'VS');
  const vcvars = touch(path.join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'));
  const cmake = touch(path.join(base, 'cmake.exe'));
  const ninja = touch(path.join(base, 'ninja.exe'));
  let vswhereArgs = null;
  const r = findToolchain({
    root: base,
    config: { build: { cmake, ninja } },
    env: { 'ProgramFiles(x86)': programFiles },
    run: (cmd, args) => {
      if (cmd === vswhere) {
        vswhereArgs = args;
        return { status: 0, stdout: `${installation}\r\n` };
      }
      return NOT_FOUND;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.vcvars, vcvars);
  assert.equal(r.source, 'mixed');
  assert.deepEqual(vswhereArgs, [
    '-latest',
    '-products',
    '*',
    '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property',
    'installationPath',
  ]);
});

test('discovers vcvars through VCINSTALLDIR before vswhere', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const vcInstall = path.join(base, 'VC');
  const vcvars = touch(path.join(vcInstall, 'Auxiliary', 'Build', 'vcvars64.bat'));
  const cmake = touch(path.join(base, 'cmake.exe'));
  const ninja = touch(path.join(base, 'ninja.exe'));
  let ran = false;
  const r = findToolchain({
    root: base,
    config: { build: { toolchain: 'msvc', cmake, ninja } },
    env: { VCINSTALLDIR: vcInstall, 'ProgramFiles(x86)': path.join(base, 'none') },
    run: () => {
      ran = true;
      return NOT_FOUND;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.vcvars, vcvars);
  assert.equal(ran, false, 'vswhere must not run when VCINSTALLDIR already works');
});

test('discovers the newest cmake and ninja under IDF tools roots', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const toolsRoot = path.join(base, 'tools');
  const cmakeNew = touch(path.join(toolsRoot, 'cmake', '4.0.3', 'bin', 'cmake.exe'));
  touch(path.join(toolsRoot, 'cmake', '3.0.0', 'bin', 'cmake.exe'));
  const ninjaNew = touch(path.join(toolsRoot, 'ninja', '1.12.1', 'ninja.exe'));
  touch(path.join(toolsRoot, 'ninja', '1.10.0', 'ninja.exe'));
  const vcvars = touch(path.join(base, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'));
  const r = findToolchain({
    root: base,
    config: { build: { vcvars } },
    env: { IDF_TOOLS_PATH: toolsRoot },
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, true);
  assert.equal(r.cmake, cmakeNew);
  assert.equal(r.ninja, ninjaNew);
  assert.equal(r.source, 'mixed');
});

test('reports mixed when the three tools come from different origins', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const tools = fakeTools(base);
  const r = findToolchain({
    root: base,
    config: { build: { cmake: tools.cmake } },
    env: { LVGLUI_VCVARS: tools.vcvars, LVGLUI_NINJA: tools.ninja },
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'mixed');
});

test('missing every tool yields ok:false with one problem per item', (t) => {
  const base = tempDir(t);
  const r = findToolchain({
    root: base,
    config: {},
    env: {},
    platform: 'win32',
    exists: () => false,
    run: () => NOT_FOUND,
  });
  assert.equal(r.ok, false);
  assert.deepEqual([r.vcvars, r.cmake, r.ninja], [null, null, null]);
  assert.equal(r.problems.length, 3);
  assert.match(r.problems.join('\n'), /vcvars/);
  assert.match(r.problems.join('\n'), /cmake/);
  assert.match(r.problems.join('\n'), /ninja/);
});

test('never throws when exists/run throw', (t) => {
  const base = tempDir(t);
  const r = findToolchain({
    root: base,
    config: { build: { vcvars: 'C:/a.bat', cmake: 'C:/cmake.exe', ninja: 'C:/ninja.exe' } },
    env: {},
    exists: () => {
      throw new Error('exists boom');
    },
    run: () => {
      throw new Error('run boom');
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 3);
});

test('writes a quoted build script and cache for plan-style paths', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-build-');
  const r = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
  const script = fs.readFileSync(r.script, 'utf8');
  const cache = fs.readFileSync(r.cacheScript, 'utf8');

  assert.match(script, /vcvars64\.bat/);
  assert.match(script, /-C "/);
  assert.match(script, /--target ui shot preview/);
  assert.match(script, /set "TMP=.*\\tmp"/);
  assert.match(script, /set "TEMP=%TMP%"/);
  assert.match(script, /call "C:\\vs\\vcvars64\.bat" >"/);
  assert.match(script, /"-DCMAKE_MAKE_PROGRAM=C:\\ninja\\ninja\.exe"/);
  assert.match(cache, /set\(LVGLUI_WIDTH "240" CACHE STRING ""\)/);
  assert.match(cache, /set\(LVGLUI_HEIGHT "320" CACHE STRING ""\)/);
});

test('writes the port include dir into the cache when the project has one', (t) => {
  const buildDir = tempDir(t, 'lvglui-port-');
  const r = writeBuildScript({
    ...planCtx(buildDir),
    portInclude: 'D:/proj/components/ui_port/include',
  }, { platform: 'win32' });
  const cache = fs.readFileSync(r.cacheScript, 'utf8');
  assert.ok(
    cache.includes('set(LVGLUI_PORT_INCLUDE "D:/proj/components/ui_port/include" CACHE PATH "")'),
    cache,
  );
});

test('cache sets all seventeen variables with the exact values', (t) => {
  const buildDir = tempDir(t, 'lvglui-cache-');
  const r = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
  const cache = fs.readFileSync(r.cacheScript, 'utf8');
  const confDir = buildDir.replace(/\\/g, '/');
  const expected = `${[
    'set(LVGLUI_TOOL_DIR "D:/LVGL_preview" CACHE PATH "")',
    'set(LVGLUI_PROJECT_DIR "D:/proj" CACHE PATH "")',
    'set(LVGLUI_UI_DIR "D:/proj/components/app_ui" CACHE PATH "")',
    'set(LVGLUI_LVGL_DIR "D:/proj/managed_components/lvgl__lvgl" CACHE PATH "")',
    `set(LVGLUI_CONF_DIR "${confDir}" CACHE PATH "")`,
    'set(LVGLUI_ENTRY "ui_start" CACHE STRING "")',
    'set(LVGLUI_WIDTH "240" CACHE STRING "")',
    'set(LVGLUI_HEIGHT "320" CACHE STRING "")',
    'set(LVGLUI_FONT_NAME "" CACHE STRING "")',
    'set(LVGLUI_FREETYPE "OFF" CACHE BOOL "")',
    'set(LVGLUI_FREETYPE_DIR "" CACHE PATH "")',
    'set(LVGLUI_FONT_PATH "" CACHE FILEPATH "")',
    'set(LVGLUI_HAS_PAGES "OFF" CACHE BOOL "")',
    'set(LVGLUI_PORT_INCLUDE "" CACHE PATH "")',
    'set(LVGLUI_PREBUILT_LVGL "" CACHE FILEPATH "")',
    'set(LVGLUI_TOOLCHAIN_KIND "msvc" CACHE STRING "")',
    'set(CMAKE_BUILD_TYPE "Release" CACHE STRING "")',
  ].join('\n')}\n`;
  assert.equal(cache, expected);
});

test('build.cmd has the exact command sequence with backslash paths', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-script-');
  const r = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
  const script = fs.readFileSync(r.script, 'utf8');
  const winBuild = buildDir.replace(/\//g, '\\');
  const winCache = path.join(buildDir, 'lvglui.cmake').replace(/\//g, '\\');
  const expected = `${[
    '@echo off',
    'chcp 65001 >nul',
    String.raw`set "TMP=${winBuild}\tmp"`,
    'set "TEMP=%TMP%"',
    'if not exist "%TMP%" mkdir "%TMP%"',
    String.raw`call "C:\vs\vcvars64.bat" >"${winBuild}\tmp\vcvars.log" 2>&1`,
    'if errorlevel 1 (',
    '  echo [lvglui] vcvars64.bat failed; output follows:',
    String.raw`  type "${winBuild}\tmp\vcvars.log"`,
    '  exit /b 1',
    ')',
    String.raw`"C:\cmake\bin\cmake.exe" -S "D:\LVGL_preview" -B "${winBuild}" -G Ninja "-DCMAKE_MAKE_PROGRAM=C:\ninja\ninja.exe" -C "${winCache}"`,
    'if errorlevel 1 exit /b 1',
    String.raw`"C:\cmake\bin\cmake.exe" --build "${winBuild}" --target ui shot preview`,
  ].join('\r\n')}\r\n`;
  assert.equal(script, expected);
});

test('build.cmd keeps vcvars probe noise out of stderr unless vcvars fails', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-script-noise-');
  const script = fs.readFileSync(writeBuildScript(planCtx(buildDir)).script, 'utf8');

  // Both streams go to the scratch log: VsDevCmd.bat probes vswhere.exe with a
  // bare name, which fails (harmlessly) under
  // NoDefaultCurrentDirectoryInExePath=1 and used to leak into build stderr.
  assert.match(script, />".*\\tmp\\vcvars\.log" 2>&1/);
  const vcvarsCall = script.split('\n').find((line) => line.includes('vcvars64.bat'));
  assert.ok(vcvarsCall, vcvarsCall);
  assert.ok(!/>nul/.test(vcvarsCall), 'vcvars stdout-only redirection would leak stderr');
  // A real vcvars failure still surfaces its log instead of vanishing.
  assert.match(script, /if errorlevel 1 \(\r\n  echo \[lvglui\] vcvars64\.bat failed/);
  assert.match(script, /  type ".*\\tmp\\vcvars\.log"\r\n  exit \/b 1/);
});

test('quotes paths that contain spaces', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui space ');
  const ctx = {
    ...planCtx(buildDir),
    toolDir: 'D:/Prog Files/lvglui tool',
    root: 'D:/my proj',
    uiDir: 'D:/my proj/components/app ui',
    lvgl: { dir: 'D:/my proj/managed components/lvgl' },
    toolchain: {
      vcvars: 'D:/Program Files/VS/VC/Auxiliary/Build/vcvars64.bat',
      cmake: 'D:/Program Files/cmake/bin/cmake.exe',
      ninja: 'D:/Program Files/ninja/ninja.exe',
    },
  };
  const r = writeBuildScript(ctx);
  const script = fs.readFileSync(r.script, 'utf8');
  const cache = fs.readFileSync(r.cacheScript, 'utf8');
  assert.ok(script.includes('"D:\\Prog Files\\lvglui tool"'));
  assert.ok(cache.includes('set(LVGLUI_TOOL_DIR "D:/Prog Files/lvglui tool" CACHE PATH "")'));
  assert.ok(cache.includes('set(LVGLUI_TOOL_DIR "D:/Prog Files/lvglui tool" CACHE PATH "")'));
  assert.ok(script.includes('call "D:\\Program Files\\VS\\VC\\Auxiliary\\Build\\vcvars64.bat" >"'));
  assert.ok(script.includes('"D:\\Program Files\\cmake\\bin\\cmake.exe" -S'));
  assert.ok(script.includes('"-DCMAKE_MAKE_PROGRAM=D:\\Program Files\\ninja\\ninja.exe"'));
  assert.ok(script.includes('"D:\\Program Files\\cmake\\bin\\cmake.exe" --build'));
  assert.ok(cache.includes('set(LVGLUI_PROJECT_DIR "D:/my proj" CACHE PATH "")'));
  assert.ok(cache.includes('set(LVGLUI_UI_DIR "D:/my proj/components/app ui" CACHE PATH "")'));
  assert.ok(cache.includes('set(LVGLUI_LVGL_DIR "D:/my proj/managed components/lvgl" CACHE PATH "")'));
});

test('writeBuildScript rejects cmd metacharacters and control characters in paths', (t) => {
  const buildDir = tempDir(t);
  const base = planCtx(buildDir);
  for (const value of ['D:/bad%path', 'D:/bad"path', 'D:/bad\npath', 'D:/bad\rpath']) {
    assert.throws(() => writeBuildScript({ ...base, toolDir: value }), /must not contain/);
  }
  for (const value of ['D:/bad%root', 'D:/bad"root', 'D:/bad\nroot', 'D:/bad\rroot']) {
    assert.throws(() => writeBuildScript({ ...base, root: value }), /must not contain/);
  }
});

test('writeBuildScript names each missing required field', (t) => {
  const buildDir = tempDir(t);
  const cases = [
    ['entry', (ctx) => { delete ctx.entry; }, /entry/],
    ['toolDir', (ctx) => { delete ctx.toolDir; }, /toolDir/],
    ['toolchain.cmake', (ctx) => { delete ctx.toolchain.cmake; }, /toolchain\.cmake/],
    ['toolchain.ninja', (ctx) => { delete ctx.toolchain.ninja; }, /toolchain\.ninja/],
  ];
  for (const [name, remove, pattern] of cases) {
    const ctx = planCtx(buildDir);
    remove(ctx);
    assert.throws(() => writeBuildScript(ctx), pattern, name);
  }
});

test('returns absolute, existing script paths', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-paths-');
  const r = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
  assert.equal(r.script, path.join(buildDir, 'build.cmd'));
  assert.equal(r.cacheScript, path.join(buildDir, 'lvglui.cmake'));
  assert.equal(fs.existsSync(r.script), true);
  assert.equal(fs.existsSync(r.cacheScript), true);
});

test('writeBuildScript throws on missing display', (t) => {
  const buildDir = tempDir(t);
  const ctx = planCtx(buildDir);
  delete ctx.display;
  assert.throws(() => writeBuildScript(ctx), /display/i);
  assert.throws(() => writeBuildScript({ ...planCtx(buildDir), display: { width: 240 } }), /display|height/i);
});

test('writeBuildScript throws on missing lvgl directory and toolchain tool', (t) => {
  const buildDir = tempDir(t);
  const noLvgl = { ...planCtx(buildDir), lvgl: {} };
  assert.throws(() => writeBuildScript(noLvgl), /lvgl/i);

  const noVcvars = planCtx(buildDir);
  delete noVcvars.toolchain.vcvars;
  assert.throws(() => writeBuildScript(noVcvars), /vcvars/i);
});

test('buildHost runs the generated script and writes build.log', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  const ctx = planCtx(buildDir);
  const calls = [];
  const r = buildHost(ctx, {
    run: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return { status: 0, stdout: 'building\n', stderr: '' };
    },
  });

  assert.equal(r.ok, true);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, 'building\n');
  assert.equal(r.stderr, '');
  assert.equal(typeof r.durationMs, 'number');
  assert.ok(r.durationMs >= 0);
  assert.equal(r.logPath, path.join(buildDir, 'build.log'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'cmd.exe');
  assert.deepEqual(calls[0].args, ['/c', path.join(buildDir, 'build.cmd')]);
  assert.equal(calls[0].options.cwd, buildDir);

  const log = fs.readFileSync(r.logPath, 'utf8');
  assert.match(log, /cmd\.exe \/c ".*build\.cmd"/);
  assert.match(log, /building/);
});

test('buildHost returns ok:false for a failed build and still logs stdout and stderr', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  const r = buildHost(planCtx(buildDir), {
    run: () => ({ status: 1, stdout: 'compiling\n', stderr: 'error C2065\n' }),
  });

  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 1);
  assert.equal(r.stdout, 'compiling\n');
  assert.equal(r.stderr, 'error C2065\n');

  const log = fs.readFileSync(r.logPath, 'utf8');
  assert.ok(log.indexOf('compiling') >= 0);
  assert.ok(log.indexOf('error C2065') > log.indexOf('compiling'));
});

test('buildHost separates stdout and stderr in build.log', (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  const r = buildHost(planCtx(buildDir), {
    platform: 'win32',
    run: () => ({ status: 1, stdout: 'out', stderr: 'err' }),
  });
  assert.equal(r.ok, false);
  const log = fs.readFileSync(r.logPath, 'utf8');
  assert.ok(log.includes('out\nerr'));
});

test('buildHost returns logPath:null when build.log cannot be written', (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  fs.mkdirSync(path.join(buildDir, 'build.log'));
  const r = buildHost(planCtx(buildDir), {
    platform: 'win32',
    run: () => ({ status: 0, stdout: 'built', stderr: '' }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.logPath, null);
  assert.match(r.stderr, /build\.log/i);
});

test('buildHost reports a deliberately missing cmake as a failed build with a log', (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  const ctx = planCtx(buildDir);
  ctx.toolchain.cmake = path.join(buildDir, 'missing', 'cmake.exe');
  const r = buildHost(ctx, {
    platform: 'win32',
    run: () => ({ status: 1, stdout: '', stderr: "'cmake' is not recognized\n" }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /cmake/);
  assert.equal(fs.existsSync(r.logPath), true);
  const log = fs.readFileSync(r.logPath, 'utf8');
  assert.match(log, /cmake/);
});

test('buildHost generates lv_conf.h on a cold start before running the script', (t) => {
  const base = tempDir(t, 'lvglui-cold-');
  const buildDir = path.join(base, 'build');
  const sdkconfig = path.join(base, 'sdkconfig');
  fs.writeFileSync(sdkconfig, 'CONFIG_LV_USE_FLEX=y\nCONFIG_LV_COLOR_DEPTH=16\n');
  const lvglDir = path.join(base, 'lvgl');
  fs.mkdirSync(lvglDir, { recursive: true });
  fs.writeFileSync(
    path.join(lvglDir, 'lv_conf_template.h'),
    '#define LV_USE_FLEX 0\n#define LV_USE_GRID 0\n#define LV_COLOR_FORMAT_DEFAULT 0\n',
  );

  // This is the shared seam behind CLI `build` and MCP `build_ui`: a fresh
  // project has no .lvglui/build at all, so the CMake configure step would
  // otherwise abort with "找不到配置文件".
  const ctx = planCtx(buildDir);
  ctx.sdkconfig = sdkconfig;
  ctx.lvgl = { dir: lvglDir };
  ctx.lvConfPath = path.join(buildDir, 'lv_conf.h');
  ctx.config = { font: { mode: 'off' } };

  let existedWhenScriptRan = false;
  const r = buildHost(ctx, {
    platform: 'win32',
    run: () => {
      existedWhenScriptRan = fs.existsSync(ctx.lvConfPath);
      // A real vcvars probe can still write non-fatal noise on stderr.
      return {
        status: 0,
        stdout: 'built\n',
        stderr: "'vswhere.exe' 不是内部或外部命令，也不是可运行的程序\n",
      };
    },
  });

  assert.equal(r.ok, true);
  assert.equal(r.exitCode, 0);
  assert.equal(existedWhenScriptRan, true, 'lv_conf.h must exist before cmd.exe runs');
  const text = fs.readFileSync(ctx.lvConfPath, 'utf8');
  assert.match(text, /^#define LV_USE_FLEX 1$/m);
  assert.match(text, /^#define LV_COLOR_FORMAT_DEFAULT LV_COLOR_FORMAT_RGB565$/m);
  assert.doesNotMatch(text, /LV_COLOR_DEPTH/);
  // ok === true and exitCode === 0 means no errors, even with probe noise.
  assert.deepEqual(buildErrors(r), []);
});

test('buildHost reports a failed lv_conf.h preparation instead of running the script', (t) => {
  const base = tempDir(t, 'lvglui-cold-fail-');
  const ctx = planCtx(path.join(base, 'build'));
  ctx.sdkconfig = path.join(base, 'missing-sdkconfig');
  ctx.lvgl = { dir: path.join(base, 'lvgl') };
  ctx.lvConfPath = path.join(base, 'build', 'lv_conf.h');
  let ran = false;

  const r = buildHost(ctx, {
    run: () => {
      ran = true;
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(r.ok, false);
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /lv_conf\.h/);
  assert.equal(ran, false);
  assert.equal(fs.existsSync(ctx.lvConfPath), false);
});

test('buildErrors only reports stderr for a failed build', () => {
  assert.deepEqual(
    buildErrors({ ok: true, exitCode: 0, stderr: "'vswhere.exe' 不是内部或外部命令\n" }),
    [],
  );
  assert.deepEqual(buildErrors({ ok: true, exitCode: 0, stderr: '' }), []);
  assert.deepEqual(buildErrors({ ok: false, exitCode: 1, stderr: 'error C2065\n' }), ['error C2065']);
  assert.deepEqual(buildErrors({ ok: false, exitCode: null, stderr: '  ' }), []);
  assert.deepEqual(buildErrors(null), []);
});

test('buildHost never throws on a spawn error and logs the message', (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  const r = buildHost(planCtx(buildDir), {
    platform: 'win32',
    run: () => ({ error: new Error('spawn cmd.exe ENOENT'), status: null, stdout: '', stderr: '' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /ENOENT/);
  const log = fs.readFileSync(r.logPath, 'utf8');
  assert.match(log, /ENOENT/);
});

test('falls back to ProgramFiles when ProgramFiles(x86) has no vswhere', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t);
  const pf86 = path.join(base, 'PF86');
  fs.mkdirSync(pf86);
  const programFiles = path.join(base, 'PF');
  const vswhere = touch(path.join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'));
  const install = path.join(base, 'VS');
  const vcvars = touch(path.join(install, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat'));
  const cmake = touch(path.join(base, 'cmake.exe'));
  const ninja = touch(path.join(base, 'ninja.exe'));
  const calls = [];

  const r = findToolchain({
    root: base,
    config: { build: { cmake, ninja } },
    env: { 'ProgramFiles(x86)': pf86, ProgramFiles: programFiles },
    run: (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === vswhere) return { status: 0, stdout: `${install}\r\n`, stderr: '' };
      return NOT_FOUND;
    },
  });

  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(r.vcvars, vcvars);
  assert.equal(calls.filter((call) => call.cmd === vswhere).length, 1);
});

test('buildHost never throws on invalid ctx and reports the validation error', (t) => {
  const buildDir = tempDir(t, 'lvglui-host-');
  const ctx = planCtx(buildDir);
  delete ctx.display;
  const r = buildHost(ctx, { run: () => ({ status: 0, stdout: '', stderr: '' }) });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /display/i);
  assert.equal(r.logPath, null);
});

test('clears a CMake cache produced by a different tool checkout', (t) => {
  const buildDir = tempDir(t, 'lvglui-stale-');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(
    path.join(buildDir, 'CMakeCache.txt'),
    'CMAKE_HOME_DIRECTORY:INTERNAL=D:/other/lvglui\n',
  );
  fs.writeFileSync(path.join(buildDir, 'lv_conf.h'), '/* keep */\n');

  const r = writeBuildScript(planCtx(buildDir), { platform: 'win32' });

  assert.equal(fs.existsSync(path.join(buildDir, 'CMakeCache.txt')), false);
  assert.equal(fs.readFileSync(path.join(buildDir, 'lv_conf.h'), 'utf8'), '/* keep */\n');
  assert.equal(fs.existsSync(r.script), true);
  assert.equal(fs.existsSync(r.cacheScript), true);
});

test('clears a CMake cache when the configured uiDir changed', (t) => {
  const buildDir = tempDir(t, 'lvglui-stale-ui-');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(
    path.join(buildDir, 'CMakeCache.txt'),
    'LVGLUI_UI_DIR:PATH=D:/old/components/app_ui\n',
  );

  writeBuildScript(planCtx(buildDir));

  assert.equal(fs.existsSync(path.join(buildDir, 'CMakeCache.txt')), false);
});

// Rebuild a CMakeCache.txt from the values lvglui.cmake itself declares, i.e.
// exactly what a previous build of the same context would have produced.
function cacheTextFromScript(cacheScript) {
  const lines = fs.readFileSync(cacheScript, 'utf8').trim().split('\n');
  const entries = lines.map((line) => {
    const match = line.match(/^set\((\w+) "(.*)" CACHE (\w+) ""\)$/);
    assert.ok(match, `unexpected cache line: ${line}`);
    return `${match[1]}:${match[3]}=${match[2]}`;
  });
  entries.push('CMAKE_HOME_DIRECTORY:INTERNAL=D:/LVGL_preview');
  return `${entries.join('\n')}\n`;
}

test('keeps a CMake cache whose values all match the current context', (t) => {
  const buildDir = tempDir(t, 'lvglui-cache-fresh-');
  const first = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
  fs.writeFileSync(path.join(buildDir, 'CMakeCache.txt'), cacheTextFromScript(first.cacheScript));
  fs.writeFileSync(path.join(buildDir, 'build.ninja'), '# keep\n');

  writeBuildScript(planCtx(buildDir), { platform: 'win32' });

  assert.equal(fs.existsSync(path.join(buildDir, 'CMakeCache.txt')), true);
  assert.equal(fs.existsSync(path.join(buildDir, 'build.ninja')), true);
});

test('clears a CMake cache when the resolution changed (LVGLUI_WIDTH/LVGLUI_HEIGHT)', (t) => {
  for (const [field, value] of [['width', 480], ['height', 240]]) {
    const buildDir = tempDir(t, `lvglui-stale-${field}-`);
    const first = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
    fs.writeFileSync(path.join(buildDir, 'CMakeCache.txt'), cacheTextFromScript(first.cacheScript));

    const ctx = planCtx(buildDir);
    ctx.display = { ...ctx.display, [field]: value };
    writeBuildScript(ctx, { platform: 'win32' });

    assert.equal(
      fs.existsSync(path.join(buildDir, 'CMakeCache.txt')),
      false,
      `a new ${field} must invalidate the cache`,
    );
  }
});

test('clears a CMake cache when LVGLUI_CONF_DIR (the build dir) changed', (t) => {
  const buildDir = tempDir(t, 'lvglui-stale-confd-');
  const first = writeBuildScript(planCtx(buildDir), { platform: 'win32' });
  const cache = cacheTextFromScript(first.cacheScript)
    .replace(/^LVGLUI_CONF_DIR:PATH=.*$/m, 'LVGLUI_CONF_DIR:PATH=D:/old/build');
  fs.writeFileSync(path.join(buildDir, 'CMakeCache.txt'), cache);

  writeBuildScript(planCtx(buildDir), { platform: 'win32' });

  assert.equal(fs.existsSync(path.join(buildDir, 'CMakeCache.txt')), false);
});

test('build.cmd is UTF-8 without BOM and switches cmd.exe to code page 65001', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-cn-');
  const ctx = {
    ...planCtx(buildDir),
    toolDir: 'D:/工具/lvglui',
    root: 'D:/项目/温度计',
    uiDir: 'D:/项目/温度计/components/app_ui',
    lvgl: { dir: 'D:/项目/温度计/managed_components/lvgl__lvgl' },
  };

  const r = writeBuildScript(ctx);
  const scriptBuf = fs.readFileSync(r.script);
  const script = scriptBuf.toString('utf8');

  assert.notEqual(scriptBuf[0], 0xef, 'build.cmd must not start with a UTF-8 BOM');
  assert.equal(scriptBuf[0], 0x40, "build.cmd must start with '@echo off'");
  assert.ok(
    script.startsWith('@echo off\r\nchcp 65001 >nul\r\n'),
    `code page switch must follow @echo off:\n${script.slice(0, 80)}`,
  );
  // cmd.exe mis-parses LF-only batch files once chcp 65001 is active and the
  // file contains non-ASCII paths; every LF must be part of a CRLF pair.
  assert.equal(/(^|[^\r])\n/.test(script), false, 'build.cmd must use CRLF only');
  // Non-ASCII paths survive as UTF-8 in both generated files.
  assert.ok(script.includes('D:\\工具\\lvglui'), script);
  const cacheBuf = fs.readFileSync(r.cacheScript);
  assert.notEqual(cacheBuf[0], 0xef, 'lvglui.cmake must not start with a UTF-8 BOM');
  assert.ok(cacheBuf.toString('utf8').includes('D:/项目/温度计'));

  // writeIfChanged keeps the mtime stable when nothing changed, so a second
  // call does not make ninja rebuild the world.
  const fixed = new Date(1000);
  fs.utimesSync(r.script, fixed, fixed);
  writeBuildScript(ctx);
  assert.ok(fs.statSync(r.script).mtimeMs < 2000, 'a repeat call must not rewrite build.cmd');
});

test('auto priority prefers gcc > clang > zig > msvc', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t, 'lvglui-prio-');
  const localAppData = path.join(base, 'local');
  const gcc = touch(path.join(localAppData, 'lvglui', 'toolchains', 'w64devkit', 'bin', 'gcc.exe'));
  const ar = touch(path.join(localAppData, 'lvglui', 'toolchains', 'w64devkit', 'bin', 'ar.exe'));
  const clang = touch(path.join(localAppData, 'lvglui', 'toolchains', 'llvm', 'bin', 'clang.exe'));
  touch(path.join(localAppData, 'lvglui', 'toolchains', 'llvm', 'include', 'stdio.h'));
  const zig = touch(path.join(localAppData, 'lvglui', 'toolchains', 'zig', 'zig.exe'));
  const cmake = touch(path.join(base, 'cmake.exe'));
  const ninja = touch(path.join(base, 'ninja.exe'));
  const vcvars = touch(path.join(base, 'vs', 'Auxiliary', 'Build', 'vcvars64.bat'));

  const env = {
    LOCALAPPDATA: localAppData,
    VCINSTALLDIR: path.join(base, 'vs'),
  };
  const run = (cmd, args) => {
    if (cmd === gcc && args[0] === '-dumpmachine') return { status: 0, stdout: 'x86_64-w64-mingw32\n' };
    if (cmd === gcc && args[0] === '--version') return { status: 0, stdout: 'gcc.exe (GCC) 16.2.0\n' };
    if (cmd === clang && args[0] === '-dumpmachine') return { status: 0, stdout: 'x86_64-w64-windows-gnu\n' };
    if (cmd === clang && args[0] === '--version') return { status: 0, stdout: 'clang version 19.1.0\n' };
    if (cmd === zig && args[0] === 'version') return { status: 0, stdout: '0.14.0\n' };
    return NOT_FOUND;
  };

  // 1. All present -> gcc wins
  const r1 = findToolchain({ root: base, config: { build: { cmake, ninja } }, env, run });
  assert.equal(r1.ok, true, r1.problems.join('; '));
  assert.equal(r1.kind, 'gcc');
  assert.equal(r1.cc, gcc);
  assert.equal(r1.ar, ar);
  assert.equal(r1.vcvars, '');
  assert.equal(r1.version, '16.2.0');

  // 2. Legacy compat: explicit build.vcvars defaults to msvc even when gcc exists
  const rLegacy = findToolchain({ root: base, config: { build: { vcvars, cmake, ninja } }, env, run });
  assert.equal(rLegacy.ok, true);
  assert.equal(rLegacy.kind, 'msvc');
  assert.equal(rLegacy.vcvars, vcvars);

  // 3. LVGLUI_TOOLCHAIN overrides legacy build.vcvars and build.toolchain
  const rOverride = findToolchain({
    root: base,
    config: { build: { toolchain: 'msvc', vcvars, cmake, ninja } },
    env: { ...env, LVGLUI_TOOLCHAIN: 'gcc' },
    run,
  });
  assert.equal(rOverride.ok, true);
  assert.equal(rOverride.kind, 'gcc');
  assert.equal(rOverride.cc, gcc);

  // 4. Remove gcc -> clang wins
  fs.rmSync(gcc);
  const r2 = findToolchain({ root: base, config: { build: { cmake, ninja } }, env, run });
  assert.equal(r2.ok, true, r2.problems.join('; '));
  assert.equal(r2.kind, 'clang');
  assert.equal(r2.cc, clang);
  assert.equal(r2.version, '19.1.0');

  // 5. Remove clang -> zig wins
  fs.rmSync(clang);
  const r3 = findToolchain({ root: base, config: { build: { cmake, ninja } }, env, run });
  assert.equal(r3.ok, true, r3.problems.join('; '));
  assert.equal(r3.kind, 'zig');
  assert.equal(r3.cc, zig);
  assert.equal(r3.version, '0.14.0');

  // 6. Remove zig -> msvc fallback wins
  fs.rmSync(zig);
  const r4 = findToolchain({ root: base, config: { build: { cmake, ninja } }, env, run });
  assert.equal(r4.ok, true, r4.problems.join('; '));
  assert.equal(r4.kind, 'msvc');
  assert.equal(r4.vcvars, vcvars);
});

test('rejects xtensa/riscv cross-compilers, ESP-IDF esp-clang, and MSVC-target clang', { skip: process.platform !== 'win32' }, (t) => {
  const base = tempDir(t, 'lvglui-cross-');
  const xtensaGcc = touch(path.join(base, 'xtensa', 'bin', 'gcc.exe'));
  const riscvGcc = touch(path.join(base, 'riscv', 'bin', 'gcc.exe'));
  const espClang = touch(path.join(base, 'esp-clang', 'bin', 'clang.exe'));
  const bareClang = touch(path.join(base, 'llvm-no-sysroot', 'bin', 'clang.exe'));
  const msvcClang = touch(path.join(base, 'ProgramFilesLLVM', 'bin', 'clang.exe'));
  const cmake = touch(path.join(base, 'cmake.exe'));
  const ninja = touch(path.join(base, 'ninja.exe'));
  const vcvars = touch(path.join(base, 'vs', 'Auxiliary', 'Build', 'vcvars64.bat'));

  const run = (cmd, args) => {
    if (cmd === xtensaGcc && args[0] === '-dumpmachine') return { status: 0, stdout: 'xtensa-esp-elf\n' };
    if (cmd === riscvGcc && args[0] === '-dumpmachine') return { status: 0, stdout: 'riscv32-esp-elf\n' };
    if (cmd === espClang && args[0] === '-dumpmachine') return { status: 0, stdout: 'x86_64-w64-mingw32\n' };
    if (cmd === bareClang && args[0] === '-dumpmachine') return { status: 0, stdout: 'x86_64-w64-windows-gnu\n' };
    if (cmd === msvcClang && args[0] === '-dumpmachine') return { status: 0, stdout: 'x86_64-pc-windows-msvc\n' };
    return NOT_FOUND;
  };

  for (const [label, tc, cc, re] of [
    ['xtensa', 'gcc', xtensaGcc, /not a Windows x86\/x64 host|cross-compiler/i],
    ['riscv', 'gcc', riscvGcc, /not a Windows x86\/x64 host|cross-compiler/i],
    ['esp-clang', 'clang', espClang, /esp-clang/i],
    ['bare-clang', 'clang', bareClang, /sysroot/i],
    ['msvc-clang', 'clang', msvcClang, /MinGW\/GNU|MSVC-target/i],
  ]) {
    const r = findToolchain({
      root: base,
      config: { build: { toolchain: tc, cc, cmake, ninja } },
      env: { VCINSTALLDIR: path.join(base, 'vs') },
      run,
    });
    assert.equal(r.ok, false, `${label} must be rejected`);
    assert.match(r.problems.join('\n'), re, label);
  }

  // Auto mode with official MSVC-target LLVM + VS2022 must reject clang and fall back to msvc.
  const localAppData = path.join(base, 'local');
  const autoMsvcClang = touch(path.join(localAppData, 'lvglui', 'toolchains', 'llvm', 'bin', 'clang.exe'));
  const autoRun = (cmd, args) => {
    if (cmd === autoMsvcClang && args[0] === '-dumpmachine') return { status: 0, stdout: 'x86_64-pc-windows-msvc\n' };
    return NOT_FOUND;
  };
  const fallback = findToolchain({
    root: base,
    config: { build: { cmake, ninja } },
    env: { LOCALAPPDATA: localAppData, VCINSTALLDIR: path.join(base, 'vs') },
    run: autoRun,
  });
  assert.equal(fallback.ok, true, fallback.problems.join('; '));
  assert.equal(fallback.kind, 'msvc');
  assert.equal(fallback.vcvars, vcvars);
});

test('non-MSVC writeBuildScript omits vcvars, writes zig wrappers, and clears stale cache on switch', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-gcc-build-');
  const gccCtx = {
    ...planCtx(buildDir),
    toolchain: {
      kind: 'gcc',
      cc: 'C:/w64devkit/bin/gcc.exe',
      ar: 'C:/w64devkit/bin/ar.exe',
      vcvars: '',
      cmake: 'C:/cmake/bin/cmake.exe',
      ninja: 'C:/ninja/ninja.exe',
    },
  };
  const r = writeBuildScript(gccCtx);
  const cache = fs.readFileSync(r.cacheScript, 'utf8');
  const script = fs.readFileSync(r.script, 'utf8');

  assert.match(cache, /^set\(LVGLUI_TOOLCHAIN_KIND "gcc" CACHE STRING ""\)$/m);
  assert.match(cache, /^set\(CMAKE_C_COMPILER "C:\/w64devkit\/bin\/gcc\.exe" CACHE FILEPATH ""\)$/m);
  assert.match(cache, /^set\(CMAKE_AR "C:\/w64devkit\/bin\/ar\.exe" CACHE FILEPATH ""\)$/m);
  assert.ok(!/vcvars/i.test(script), 'non-MSVC build.cmd must not invoke vcvars64.bat');
  assert.ok(script.startsWith('@echo off\r\nchcp 65001 >nul\r\n'));
  assert.equal(/(^|[^\r])\n/.test(script), false, 'build.cmd must use CRLF only');
  assert.match(script, /set "PATH=C:\\w64devkit\\bin;%PATH%"/);

  // Non-MSVC also generates lightweight build-ui.cmd (no configure, ui target only).
  assert.equal(r.uiScript, path.join(buildDir, 'build-ui.cmd'));
  const uiBuf = fs.readFileSync(r.uiScript);
  const uiScript = uiBuf.toString('utf8');
  assert.notEqual(uiBuf[0], 0xef, 'build-ui.cmd must not start with a UTF-8 BOM');
  assert.ok(uiScript.startsWith('@echo off\r\n@chcp 65001 >nul\r\n'));
  assert.equal(/(^|[^\r])\n/.test(uiScript), false, 'build-ui.cmd must use CRLF only');
  assert.match(uiScript, /set "PATH=C:\\w64devkit\\bin;%PATH%"/);
  assert.match(uiScript, /"C:\\ninja\\ninja\.exe" -C ".*" ui/);
  assert.ok(!/cmake\.exe/i.test(uiScript), 'build-ui.cmd must not re-run cmake configure');
  assert.ok(!/\b(?:shot|preview)\b/.test(uiScript), 'build-ui.cmd must build ui target only');

  // Seed CMakeCache.txt as gcc, then switch to msvc -> must clear stale cache.
  fs.writeFileSync(path.join(buildDir, 'CMakeCache.txt'), cacheTextFromScript(r.cacheScript));
  const switched = writeBuildScript(planCtx(buildDir));
  assert.equal(switched.cacheCleared, true);
  assert.equal(switched.uiScript, null);
  assert.equal(fs.existsSync(path.join(buildDir, 'CMakeCache.txt')), false);

  // Zig mode writes zig-cc.cmd and zig-ar.cmd wrappers with @chcp 65001 >nul + CRLF.
  const zigDir = tempDir(t, 'lvglui-zig-build-');
  const zigRes = writeBuildScript({
    ...planCtx(zigDir),
    toolchain: {
      kind: 'zig',
      cc: 'C:/zig/zig.exe',
      ar: null,
      vcvars: '',
      cmake: 'C:/cmake/bin/cmake.exe',
      ninja: 'C:/ninja/ninja.exe',
    },
  });
  const zigCache = fs.readFileSync(zigRes.cacheScript, 'utf8');
  assert.match(zigCache, /^set\(LVGLUI_TOOLCHAIN_KIND "zig" CACHE STRING ""\)$/m);
  assert.match(zigCache, /zig-cc\.cmd/);
  const zigCcBuf = fs.readFileSync(path.join(zigDir, 'zig-cc.cmd'));
  const zigArBuf = fs.readFileSync(path.join(zigDir, 'zig-ar.cmd'));
  assert.notEqual(zigCcBuf[0], 0xef);
  assert.notEqual(zigArBuf[0], 0xef);
  assert.equal(zigCcBuf.toString('utf8'), '@echo off\r\n@chcp 65001 >nul\r\n"C:\\zig\\zig.exe" cc %*\r\n');
  assert.equal(zigArBuf.toString('utf8'), '@echo off\r\n@chcp 65001 >nul\r\n"C:\\zig\\zig.exe" ar %*\r\n');
});

test('non-MSVC buildHost spawns cmake and ninja directly without vcvars or cmd.exe', { skip: process.platform !== 'win32' }, (t) => {
  const buildDir = tempDir(t, 'lvglui-gcc-host-');
  const calls = [];
  const ctx = {
    ...planCtx(buildDir),
    toolchain: {
      kind: 'gcc',
      cc: 'C:/w64devkit/bin/gcc.exe',
      ar: 'C:/w64devkit/bin/ar.exe',
      vcvars: '',
      cmake: 'C:/cmake/bin/cmake.exe',
      ninja: 'C:/ninja/ninja.exe',
    },
  };
  const r = buildHost(ctx, {
    env: { PATH: 'C:/Windows/System32', LVGLUI_NO_CACHE: '1' },
    run: (cmd, args, opts) => {
      calls.push({ cmd, args, pathEnv: opts?.env?.PATH ?? '' });
      return { status: 0, stdout: 'ok\n', stderr: '' };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'C:/cmake/bin/cmake.exe');
  assert.equal(calls[1].cmd, 'C:/ninja/ninja.exe');
  assert.ok(calls[0].pathEnv.startsWith('C:\\w64devkit\\bin;'));
  assert.ok(!calls.some((c) => /cmd\.exe/i.test(c.cmd)));
  assert.notEqual(
    toolchainKey({ toolchainKind: 'gcc', cc: 'C:/w64devkit/bin/gcc.exe', cmake: 'C:/cmake/bin/cmake.exe', ninja: 'C:/ninja/ninja.exe' }),
    toolchainKey({ toolchainKind: 'msvc', vcvars: 'C:/vs/vcvars64.bat', cmake: 'C:/cmake/bin/cmake.exe', ninja: 'C:/ninja/ninja.exe' }),
  );
  assert.notEqual(
    toolchainKey({ toolchainKind: 'gcc', cc: 'C:/w64devkit/bin/gcc.exe', cmake: 'C:/cmake/bin/cmake.exe', ninja: 'C:/ninja/ninja.exe' }),
    toolchainKey({ toolchainKind: 'gcc', cc: 'C:/msys64/ucrt64/bin/gcc.exe', cmake: 'C:/cmake/bin/cmake.exe', ninja: 'C:/ninja/ninja.exe' }),
  );
});