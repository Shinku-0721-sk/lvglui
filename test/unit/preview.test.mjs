import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LAUNCHER_SOURCES, previewArgs, previewPidPath, previewProject, stopPreview } from '../../core/preview.mjs';

// Absolute paths on purpose: previewArgs must pass project/UI paths through
// unchanged and never reconstruct them from the executable location.
function projectCtx(overrides = {}) {
  return {
    toolDir: 'D:/LVGL_preview',
    root: 'D:/proj',
    buildDir: 'D:/proj/.lvglui/build',
    uiDir: 'D:/proj/components/app_ui',
    lvConfPath: 'D:/proj/.lvglui/build/lv_conf.h',
    entry: 'ui_start',
    display: { width: 240, height: 320 },
    lvgl: { dir: 'D:/proj/managed_components/lvgl__lvgl' },
    ...overrides,
  };
}

function valueOf(args, flag) {
  const index = args.indexOf(flag);
  assert.notEqual(index, -1, `missing ${flag}`);
  return args[index + 1];
}

test('LAUNCHER_SOURCES covers every file the preview launcher is built from', () => {
  const toolDir = path.resolve(import.meta.dirname, '../..');

  // Regenerating preview.exe must notice a changed header or module-definition
  // file too, otherwise a fix there keeps the stale window behaviour.
  for (const rel of ['host/ui.def', 'host/png_write.h', 'host/path_utf8.c', 'host/path_utf8.h', 'host/ui_mock.c', 'host/ui_mock.h']) {
    assert.ok(LAUNCHER_SOURCES.includes(rel), `${rel} must trigger a launcher rebuild`);
  }
  for (const rel of LAUNCHER_SOURCES) {
    assert.ok(fs.existsSync(path.join(toolDir, rel)), `LAUNCHER_SOURCES entry does not exist: ${rel}`);
  }
});

test('host ABI declares and exports 17 symbols including pointer, keypad, encoder and mock', () => {
  const toolDir = path.resolve(import.meta.dirname, '../..');
  const def = fs.readFileSync(path.join(toolDir, 'host/ui.def'), 'utf8');
  const exports = def
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('LIBRARY') && !line.startsWith('EXPORTS') && !line.startsWith(';'));

  assert.equal(exports.length, 17);
  assert.deepEqual(exports, [
    'ui_attach',
    'ui_tick',
    'ui_pixels',
    'ui_detach',
    'ui_page_total',
    'ui_page_name_at',
    'ui_set_page',
    'ui_page_index',
    'ui_goto_page',
    'ui_scroll',
    'ui_wheel',
    'ui_pointer_event',
    'ui_key_event',
    'ui_encoder_event',
    'ui_mem_info',
    'ui_mock_load_file',
    'ui_mock_clear',
  ]);

  const header = fs.readFileSync(path.join(toolDir, 'host/ui_host.h'), 'utf8');
  assert.match(header, /UI_EXPORT\s+int\s+ui_pointer_event\s*\(\s*int\s+x\s*,\s*int\s+y\s*,\s*int\s+pressed\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_key_event\s*\(\s*uint32_t\s+key\s*,\s*int\s+pressed\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_encoder_event\s*\(\s*int\s+diff\s*,\s*int\s+pressed\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_mock_load_file\s*\(\s*const\s+char\s*\*\s*utf8_path\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+void\s+ui_mock_clear\s*\(\s*void\s*\)\s*;/);

  const preview = fs.readFileSync(path.join(toolDir, 'host/preview_main.c'), 'utf8');
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_pointer_event"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_key_event"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_encoder_event"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_mock_load_file"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_mock_clear"\s*\)/);
  assert.doesNotMatch(preview, /if\s*\(\s*hit\s*==\s*HTCLIENT\s*\)\s*hit\s*=\s*HTCAPTION/);
});

test('previewArgs builds the full parameterized command line', () => {
  const ctx = projectCtx();

  const args = previewArgs(ctx);

  assert.deepEqual(args, [
    '--dll', path.join(path.resolve(ctx.buildDir), 'ui.dll'),
    '--project', ctx.root,
    '--ui-dir', ctx.uiDir,
    '--build-dir', path.resolve(ctx.buildDir),
    '--build-cmd', path.join(path.resolve(ctx.buildDir), 'build.cmd'),
    '--width', '240',
    '--height', '320',
  ]);
  assert.equal(args.length, 14);
});

test('previewArgs pins the window only when asked', () => {
  const off = previewArgs(projectCtx());
  assert.ok(!off.includes('--topmost'));

  const on = previewArgs(projectCtx(), { topmost: true });
  assert.equal(on[on.length - 1], '--topmost');
  assert.equal(on.length, off.length + 1);
});

test('previewArgs passes --round when display shape is round or overridden', () => {
  assert.equal(previewArgs(projectCtx()).includes('--round'), false);
  assert.equal(previewArgs(projectCtx({ display: { width: 240, height: 240, shape: 'round' } })).includes('--round'), true);
  assert.equal(previewArgs(projectCtx(), { shape: 'round' }).includes('--round'), true);
  assert.equal(previewArgs(projectCtx({ display: { width: 240, height: 240, shape: 'round' } }), { shape: 'rect' }).includes('--round'), false);
  assert.throws(() => previewArgs(projectCtx(), { shape: 'circle' }), /shape/);
});

test('previewArgs starts on the requested page and ignores an empty name', () => {
  const withPage = previewArgs(projectCtx(), { page: 'settings', topmost: true });
  assert.equal(valueOf(withPage, '--page'), 'settings');
  assert.equal(withPage[withPage.length - 1], '--topmost');

  const empty = previewArgs(projectCtx(), { page: '' });
  assert.equal(empty.includes('--page'), false);
});

test('previewArgs never emits the legacy exe-relative paths', () => {
  const ctx = projectCtx();
  const args = previewArgs(ctx);
  const dll = valueOf(args, '--dll');
  const buildCmd = valueOf(args, '--build-cmd');
  const buildDir = path.resolve(ctx.buildDir);

  // The old shell guessed "<exe dir>/build/ui.dll" and "<exe dir>/ui".
  assert.equal(path.basename(dll), 'ui.dll');
  assert.equal(dll, path.join(buildDir, 'ui.dll'));
  assert.equal(path.basename(buildCmd), 'build.cmd');
  assert.equal(buildCmd, path.join(buildDir, 'build.cmd'));
  assert.ok(!args.some((arg) => /build(-cli)?\.bat$/i.test(arg)));
  assert.ok(!args.some((arg) => /[\\/]ui[\\/]/i.test(arg)));
});

test('previewArgs preserves spaces in paths', () => {
  const ctx = projectCtx({
    root: 'D:/my project',
    buildDir: 'D:/my project/.lvglui/build dir',
    uiDir: 'D:/my project/components/app ui',
  });

  const args = previewArgs(ctx, { buildCmd: 'D:/my project/build tools/run build.cmd' });

  assert.equal(valueOf(args, '--dll'), path.join(path.resolve(ctx.buildDir), 'ui.dll'));
  assert.equal(valueOf(args, '--project'), 'D:/my project');
  assert.equal(valueOf(args, '--ui-dir'), 'D:/my project/components/app ui');
  assert.equal(valueOf(args, '--build-dir'), path.resolve(ctx.buildDir));
  assert.equal(valueOf(args, '--build-cmd'), 'D:/my project/build tools/run build.cmd');
  // The argv array, not a shell string, carries each space verbatim.
  assert.equal(args[args.indexOf('--ui-dir') + 1], 'D:/my project/components/app ui');
});

test('previewArgs appends extra watch paths as repeated --watch pairs', () => {
  const ctx = projectCtx();

  const args = previewArgs(ctx, {
    extraWatch: ['D:/proj/sdkconfig', 'D:/proj/extra/theme.c'],
  });

  assert.deepEqual(args.slice(-4), [
    '--watch', 'D:/proj/sdkconfig',
    '--watch', 'D:/proj/extra/theme.c',
  ]);
});

test('previewArgs passes the toolchain fast-rebuild flags per backend', () => {
  const ctx = projectCtx();

  assert.equal(previewArgs(ctx).includes('--cmake'), false);
  assert.equal(previewArgs(ctx).includes('--fast-build'), false);

  const withMsvc = previewArgs(ctx, {
    toolchain: { vcvars: 'D:/vs/vcvars64.bat', cmake: 'D:/cmake/bin/cmake.exe', ninja: 'D:/ninja/ninja.exe' },
  });
  assert.equal(valueOf(withMsvc, '--cmake'), 'D:/cmake/bin/cmake.exe');
  assert.equal(valueOf(withMsvc, '--vcvars'), 'D:/vs/vcvars64.bat');
  assert.equal(withMsvc.includes('--fast-build'), false);

  // Non-MSVC backends pass --fast-build <buildDir>/build-ui.cmd and omit vcvars.
  const withGcc = previewArgs(ctx, {
    toolchain: {
      kind: 'gcc',
      cc: 'C:/w64devkit/bin/gcc.exe',
      ar: 'C:/w64devkit/bin/ar.exe',
      vcvars: '',
      cmake: 'C:/cmake/bin/cmake.exe',
      ninja: 'C:/ninja/ninja.exe',
    },
  });
  assert.equal(valueOf(withGcc, '--fast-build'), path.join(path.resolve(ctx.buildDir), 'build-ui.cmd'));
  assert.equal(withGcc.includes('--vcvars'), false);
  assert.equal(withGcc.includes('--cmake'), false);

  // A partial toolchain is ignored rather than passed half-configured.
  const partial = previewArgs(ctx, { toolchain: { cmake: 'D:/cmake/bin/cmake.exe' } });
  assert.equal(partial.includes('--cmake'), false);
  assert.equal(partial.includes('--fast-build'), false);
});

test('previewProject reports a failed spawn without an unhandled error', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-preview-spawn-'));
  const buildDir = path.join(dir, 'build');
  const uiDir = path.join(dir, 'ui');
  fs.mkdirSync(uiDir, { recursive: true });
  // existsSync is true, but CreateProcessW cannot execute a directory: the
  // ENOENT arrives as an asynchronous ChildProcess "error" event. Also place
  // a fresh ui.dll so the staleness check keeps the fast direct-spawn path.
  fs.mkdirSync(path.join(buildDir, 'preview.exe'), { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'ui.dll'), 'fresh');
  const ctx = projectCtx({ root: dir, buildDir, uiDir });

  const logged = [];
  const originalError = console.error;
  console.error = (...parts) => logged.push(parts.join(' '));
  try {
    const result = previewProject(ctx, { platform: 'win32' });

    assert.equal(result.ok, false);
    assert.equal(result.pid, null);
    assert.equal(result.error.stage, 'spawn');
    assert.match(result.error.message, /cannot start/);

    // Let the deferred error event fire. Without a handler this would be an
    // uncaught exception and fail the run.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[preview\]/);
  } finally {
    console.error = originalError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('previewProject triggers ui.dll rebuild when ui.dll is missing or stale (P0-1)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-preview-stale-'));
  const buildDir = path.join(dir, 'build');
  const uiDir = path.join(dir, 'ui');
  const toolDir = path.join(dir, 'tool');
  const uiC = path.join(uiDir, 'ui.c');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(uiDir, { recursive: true });
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(uiC, 'void ui_start(void) {}\n');

  const oldTime = new Date(Date.now() - 60_000);
  const newTime = new Date(Date.now() - 5_000);
  fs.utimesSync(uiC, oldTime, oldTime);

  const exePath = path.join(buildDir, 'preview.exe');
  const dllPath = path.join(buildDir, 'ui.dll');
  fs.writeFileSync(exePath, 'exe');
  fs.utimesSync(exePath, newTime, newTime);

  const badToolchain = {
    kind: 'gcc',
    cc: path.join(dir, 'no-gcc.exe'),
    vcvars: '',
    cmake: path.join(dir, 'no-cmake.exe'),
    ninja: path.join(dir, 'no-ninja.exe'),
  };
  const baseCtx = projectCtx({
    toolDir,
    root: dir,
    buildDir,
    uiDir,
    sources: [uiC],
    lvgl: { dir: path.join(dir, 'lvgl') },
    entry: 'ui_start',
    toolchain: badToolchain,
  });

  try {
    // 1. Missing ui.dll must attempt to build ui.dll (not skip to spawn).
    const missing = previewProject(baseCtx, { platform: 'win32' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.stage, 'build');
    assert.match(missing.error.message, /ui\.dll build failed/);

    // 2. Stale ui.dll (older than ui.c) must also attempt a ui.dll rebuild.
    fs.writeFileSync(dllPath, 'old-dll');
    const veryOld = new Date(Date.now() - 120_000);
    fs.utimesSync(dllPath, veryOld, veryOld);
    const logged = [];
    const origError = console.error;
    console.error = (...parts) => logged.push(parts.join(' '));
    try {
      const stale = previewProject(baseCtx, { platform: 'win32' });
      // Falls back to spawn after warning when old ui.dll exists on disk.
      assert.ok(logged.some((line) => line.includes('ui.dll 重建失败')), JSON.stringify(logged));
      assert.equal(stale.error?.stage, 'spawn');
    } finally {
      console.error = origError;
    }

    // 3. Fresh ui.dll + fresh preview.exe must skip buildHost completely.
    fs.rmSync(path.join(buildDir, 'build.log'), { force: true });
    fs.utimesSync(dllPath, newTime, newTime);
    const fresh = previewProject(baseCtx, { platform: 'win32' });
    assert.equal(fresh.error?.stage, 'spawn');
    assert.equal(fs.existsSync(path.join(buildDir, 'build.log')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-7: stopPreview rejects non-positive or malformed pid without calling process.kill', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-preview-pid-'));
  const buildDir = path.join(dir, 'build');
  fs.mkdirSync(buildDir, { recursive: true });
  const ctx = projectCtx({ root: dir, buildDir });
  const pidFile = previewPidPath(ctx);
  const origKill = process.kill;
  const killed = [];
  process.kill = (pid, sig) => {
    killed.push({ pid, sig });
    throw new Error('process.kill must not be called for invalid pid');
  };
  try {
    for (const bad of [0, -1, -42, 1.5, '123', null]) {
      fs.writeFileSync(pidFile, JSON.stringify({ pid: bad }), 'utf8');
      const res = stopPreview(ctx, { platform: 'linux' });
      assert.equal(res.ok, true, String(bad));
      assert.equal(res.stopped, false, String(bad));
      assert.equal(res.pid, null, String(bad));
      assert.equal(fs.existsSync(pidFile), false, `pid file must be removed for ${String(bad)}`);
    }
    assert.deepEqual(killed, []);
  } finally {
    process.kill = origKill;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
