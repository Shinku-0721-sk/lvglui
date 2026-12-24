// Unit tests for POSIX cross-platform helpers, build.sh generation, toolchain
// discovery, ESP-IDF path discovery, preview rejection, and serve signal kill.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildTempDir,
  cacheRootDir,
  defaultToolchainsDir,
  exeName,
  hasNonAscii,
  lvglLibName,
  pathListSeparator,
  resolveHostPath,
  resolveHostPathUnder,
  shotExeName,
  windowsAsciiPath,
} from '../../core/platform.mjs';
import { cacheDirectory } from '../../core/envcache.mjs';
import { writeBuildScript } from '../../core/build.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { findIdf } from '../../core/idf.mjs';
import { previewProject } from '../../core/preview.mjs';
import { terminateChild } from '../../cli/serve.mjs';

test('platform helpers return expected names and directories for win32/linux/darwin', () => {
  assert.equal(shotExeName('win32'), 'shot.exe');
  assert.equal(shotExeName('linux'), 'shot');
  assert.equal(shotExeName('darwin'), 'shot');

  assert.equal(lvglLibName('msvc', 'win32'), 'lvgl.lib');
  assert.equal(lvglLibName('gcc', 'win32'), 'liblvgl.a');
  assert.equal(lvglLibName('gcc', 'linux'), 'liblvgl.a');
  assert.equal(lvglLibName('clang', 'darwin'), 'liblvgl.a');

  assert.equal(exeName('cmake', 'win32'), 'cmake.exe');
  assert.equal(exeName('cmake', 'linux'), 'cmake');
  assert.equal(pathListSeparator('win32'), ';');
  assert.equal(pathListSeparator('linux'), ':');

  assert.equal(
    cacheRootDir('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }),
    'C:\\Users\\a\\AppData\\Local\\lvglui',
  );
  assert.equal(
    cacheRootDir('darwin', { HOME: '/Users/dev' }),
    '/Users/dev/Library/Caches/lvglui',
  );
  assert.equal(
    cacheRootDir('linux', { HOME: '/home/dev' }),
    '/home/dev/.cache/lvglui',
  );
  assert.equal(
    cacheRootDir('linux', { HOME: '/home/dev', XDG_CACHE_HOME: '/tmp/xdg' }),
    '/tmp/xdg/lvglui',
  );

  assert.equal(
    defaultToolchainsDir('linux', { HOME: '/home/dev' }),
    '/home/dev/.cache/lvglui/toolchains',
  );
  assert.equal(
    cacheDirectory({ HOME: '/home/dev' }, 'linux'),
    '/home/dev/.cache/lvglui/cache',
  );
  assert.equal(
    cacheDirectory({ HOME: '/Users/dev' }, 'darwin'),
    '/Users/dev/Library/Caches/lvglui/cache',
  );
});

test('Windows path helpers keep drive paths absolute and leave POSIX paths untouched', () => {
  assert.equal(hasNonAscii('plain/ascii'), false);
  assert.equal(hasNonAscii('unicode-项目'), true);

  // D:/... is absolute on every host and is never glued onto the cwd.
  assert.equal(
    resolveHostPath('D:/proj/components/ui_port/include').replace(/\\/g, '/'),
    'D:/proj/components/ui_port/include',
  );
  assert.equal(
    resolveHostPathUnder('D:/proj', 'fonts/a.ttf').replace(/\\/g, '/'),
    'D:/proj/fonts/a.ttf',
  );
  // Non-Windows targets never call the Windows 8.3 resolver.
  assert.equal(windowsAsciiPath('/tmp/unicode-项目', 'linux'), '/tmp/unicode-项目');
  assert.equal(windowsAsciiPath('D:/unicode-项目/x', 'linux'), 'D:/unicode-项目/x');
  // buildTempDir keeps the historical <buildDir>/tmp on POSIX paths.
  assert.equal(buildTempDir('/tmp/proj', 'linux'), path.join('/tmp/proj', 'tmp'));
  assert.equal(buildTempDir('/tmp/proj', 'win32'), path.join('/tmp/proj', 'tmp'));
});

test('writeBuildScript generates LF build.sh on POSIX without cmd.exe or build-ui.cmd', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-posix-build-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const buildDir = path.join(tmpDir, '.lvglui', 'build');

  const res = writeBuildScript({
    toolDir: tmpDir,
    root: tmpDir,
    buildDir,
    uiDir: path.join(tmpDir, 'components', 'app_ui'),
    lvgl: { dir: path.join(tmpDir, 'lvgl') },
    entry: 'ui_start',
    display: { width: 240, height: 320 },
    toolchain: {
      kind: 'gcc',
      cc: '/usr/bin/gcc',
      ar: '/usr/bin/ar',
      cmake: '/usr/bin/cmake',
      ninja: '/usr/bin/ninja',
    },
  }, { platform: 'linux' });

  assert.equal(path.basename(res.script), 'build.sh');
  assert.equal(res.uiScript, null);
  const content = fs.readFileSync(res.script, 'utf8');
  assert.ok(content.startsWith('#!/usr/bin/env sh\nset -e\n'));
  assert.equal(content.includes('\r'), false, 'build.sh must use LF line endings');
  assert.match(content, /--target shot/);
  assert.doesNotMatch(content, /cmd\.exe|vcvars|build\.cmd/);
});

test('findToolchain discovers POSIX gcc/clang and rejects xtensa/riscv/esp-clang cross-compilers', () => {
  const existing = new Set([
    '/opt/esp/xtensa-esp-elf/bin/gcc',
    '/opt/esp/esp-clang/bin/clang',
    '/usr/bin/gcc',
    '/usr/bin/ar',
    '/usr/bin/cmake',
    '/usr/bin/ninja',
  ]);
  const linuxTc = findToolchain({
    root: '/tmp/proj',
    platform: 'linux',
    env: { PATH: '/opt/esp/xtensa-esp-elf/bin:/opt/esp/esp-clang/bin:/usr/bin' },
    exists: (p) => existing.has(p),
    run: (cmd, args) => {
      if (cmd === '/usr/bin/gcc' && args[0] === '-dumpmachine') {
        return { status: 0, stdout: 'x86_64-linux-gnu\n', stderr: '' };
      }
      if (cmd === '/usr/bin/gcc' && args[0] === '--version') {
        return { status: 0, stdout: 'gcc (Ubuntu 13.2.0) 13.2.0\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(linuxTc.ok, true, JSON.stringify(linuxTc));
  assert.equal(linuxTc.kind, 'gcc');
  assert.equal(linuxTc.cc, '/usr/bin/gcc');
  assert.equal(linuxTc.ar, '/usr/bin/ar');
  assert.equal(linuxTc.cmake, '/usr/bin/cmake');
  assert.equal(linuxTc.ninja, '/usr/bin/ninja');

  // macOS Apple /usr/bin/cc detected as clang + Homebrew cmake/ninja
  const macFiles = new Set([
    '/usr/bin/cc',
    '/opt/homebrew/bin/cmake',
    '/opt/homebrew/bin/ninja',
  ]);
  const macTc = findToolchain({
    root: '/tmp/proj',
    platform: 'darwin',
    env: { PATH: '/usr/bin:/opt/homebrew/bin' },
    exists: (p) => macFiles.has(p),
    run: (cmd, args) => {
      if (cmd === '/usr/bin/cc' && args[0] === '-dumpmachine') {
        return { status: 0, stdout: 'arm64-apple-darwin23.6.0\n', stderr: '' };
      }
      if (cmd === '/usr/bin/cc' && args[0] === '--version') {
        return { status: 0, stdout: 'Apple clang version 16.0.0\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(macTc.ok, true, JSON.stringify(macTc));
  assert.equal(macTc.kind, 'clang');
  assert.equal(macTc.cc, '/usr/bin/cc');
  assert.equal(macTc.cmake, '/opt/homebrew/bin/cmake');
  assert.equal(macTc.ninja, '/opt/homebrew/bin/ninja');

  // Explicit MSVC request on POSIX fails cleanly
  const msvcOnLinux = findToolchain({
    root: '/tmp/proj',
    platform: 'linux',
    env: { LVGLUI_TOOLCHAIN: 'msvc' },
    exists: () => false,
    run: () => ({ status: 1, stdout: '', stderr: '' }),
  });
  assert.equal(msvcOnLinux.ok, false);
  assert.ok(msvcOnLinux.problems.some((p) => /Windows/i.test(p)));
});

test('findIdf probes ~/esp/esp-idf and ~/esp/v*/esp-idf on POSIX', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-posix-idf-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const idfDir = path.join(tmpHome, 'esp', 'v5.4.1', 'esp-idf');
  fs.mkdirSync(path.join(idfDir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(idfDir, 'tools', 'idf.py'), '# idf\n');
  fs.mkdirSync(path.join(idfDir, 'components', 'esp_common', 'include'), { recursive: true });
  fs.writeFileSync(
    path.join(idfDir, 'components', 'esp_common', 'include', 'esp_idf_version.h'),
    '#define ESP_IDF_VERSION_MAJOR 5\n#define ESP_IDF_VERSION_MINOR 4\n#define ESP_IDF_VERSION_PATCH 1\n',
  );

  const projDir = path.join(tmpHome, 'my-proj');
  fs.mkdirSync(projDir, { recursive: true });

  const found = findIdf({
    root: projDir,
    config: {},
    env: { HOME: tmpHome },
    platform: 'linux',
    homeDir: tmpHome,
  });
  assert.equal(found.ok, true, JSON.stringify(found));
  assert.equal(found.path, idfDir);
  assert.equal(found.source, 'common');
  assert.deepEqual(found.version, { major: 5, minor: 4, patch: 1 });
});

test('previewProject returns structured platform error on Linux/macOS', () => {
  const ctx = {
    ok: true,
    root: '/tmp/proj',
    buildDir: '/tmp/proj/.lvglui/build',
    uiDir: '/tmp/proj/components/app_ui',
    display: { width: 240, height: 320 },
  };
  for (const platform of ['linux', 'darwin']) {
    const res = previewProject(ctx, { platform });
    assert.equal(res.ok, false);
    assert.equal(res.error.stage, 'platform');
    assert.match(res.error.message, /lvglui serve/);
  }
});

test('serve terminateChild uses SIGTERM on POSIX and taskkill on Windows', () => {
  const signals = [];
  const fakeChild = {
    pid: 12345,
    kill: (sig) => signals.push(sig),
  };
  let taskkillCalled = false;
  const okPosix = terminateChild(fakeChild, 'linux', () => {
    taskkillCalled = true;
    return { status: 0 };
  });
  assert.equal(okPosix, true);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(taskkillCalled, false);

  const killCalls = [];
  const okWin = terminateChild(fakeChild, 'win32', (cmd, args) => {
    killCalls.push([cmd, args]);
    return { status: 0 };
  });
  assert.equal(okWin, true);
  assert.equal(killCalls.length, 1);
  assert.equal(killCalls[0][0], 'taskkill');
  assert.deepEqual(killCalls[0][1], ['/PID', '12345', '/T', '/F']);
});
