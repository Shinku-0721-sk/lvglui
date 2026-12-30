import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LAUNCHER_SOURCES, previewArgs, previewPidPath, previewProject, previewProjectAsync, stopPreview } from '../../core/preview.mjs';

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
  for (const rel of ['host/ui.def', 'host/png_write.h', 'host/path_utf8.c', 'host/path_utf8.h', 'host/ui_mock.c', 'host/ui_mock.h', 'host/ui_sim.c', 'host/ui_sim.h']) {
    assert.ok(LAUNCHER_SOURCES.includes(rel), `${rel} must trigger a launcher rebuild`);
  }
  for (const rel of LAUNCHER_SOURCES) {
    assert.ok(fs.existsSync(path.join(toolDir, rel)), `LAUNCHER_SOURCES entry does not exist: ${rel}`);
  }
});

test('host ABI declares and exports 29 symbols including pointer, keypad, encoder, mock, emit, sim and live bridge', () => {
  const toolDir = path.resolve(import.meta.dirname, '../..');
  const def = fs.readFileSync(path.join(toolDir, 'host/ui.def'), 'utf8');
  const exports = def
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('LIBRARY') && !line.startsWith('EXPORTS') && !line.startsWith(';'));

  assert.equal(exports.length, 29);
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
    'ui_mock_emit_int',
    'ui_mock_emit_double',
    'ui_mock_emit_bool',
    'ui_mock_emit_str',
    'ui_sim_load_file',
    'ui_sim_clear',
    'ui_sim_reset',
    'ui_sim_step_to',
    'ui_sim_get_info',
    'ui_sim_set_tick_ms',
    'ui_sim_apply_live_json',
    'ui_mock_emit_drain_json',
  ]);

  const header = fs.readFileSync(path.join(toolDir, 'host/ui_host.h'), 'utf8');
  assert.match(header, /UI_EXPORT\s+int\s+ui_pointer_event\s*\(\s*int\s+x\s*,\s*int\s+y\s*,\s*int\s+pressed\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_key_event\s*\(\s*uint32_t\s+key\s*,\s*int\s+pressed\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_encoder_event\s*\(\s*int\s+diff\s*,\s*int\s+pressed\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_mock_load_file\s*\(\s*const\s+char\s*\*\s*utf8_path\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+void\s+ui_mock_clear\s*\(\s*void\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_mock_emit_drain_json\s*\(/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_sim_load_file\s*\(\s*const\s+char\s*\*\s*utf8_path\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+void\s+ui_sim_clear\s*\(\s*void\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+void\s+ui_sim_reset\s*\(\s*void\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_sim_step_to\s*\(\s*uint32_t\s+target_ms\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_sim_get_info\s*\(/);
  assert.match(header, /UI_EXPORT\s+void\s+ui_sim_set_tick_ms\s*\(\s*uint32_t\s+tick_ms\s*\)\s*;/);
  assert.match(header, /UI_EXPORT\s+int\s+ui_sim_apply_live_json\s*\(\s*const\s+char\s*\*\s*json_line\s*\)\s*;/);

  const preview = fs.readFileSync(path.join(toolDir, 'host/preview_main.c'), 'utf8');
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_pointer_event"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_key_event"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_encoder_event"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_mock_load_file"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_mock_clear"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_mock_emit_drain_json"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_load_file"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_clear"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_reset"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_step_to"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_get_info"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_set_tick_ms"\s*\)/);
  assert.match(preview, /GetProcAddress\(\s*lib\s*,\s*"ui_sim_apply_live_json"\s*\)/);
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

test('M30a: previewProjectAsync launches preview-sim-bridge in --sim-live mode and preserves offline simTrace', async () => {
  const toolDir = path.resolve(import.meta.dirname, '../..');
  const simScript = path.join(toolDir, 'examples', 'demo-sensor', 'sim_sensor.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-preview-sim-'));
  const buildDir = path.join(dir, 'build');
  const uiDir = path.join(dir, 'ui');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'preview.exe'), 'stub-exe');
  fs.writeFileSync(path.join(buildDir, 'ui.dll'), 'stub-dll');
  const ctx = projectCtx({ toolDir: dir, root: dir, buildDir, uiDir });

  const calls = [];
  const fakeSpawn = (exe, argv, opts) => {
    calls.push({ exe, argv, opts });
    return {
      pid: 999999,
      on() {},
      unref() {},
    };
  };

  try {
    // 1. Live mode spawns core/preview-sim-bridge.mjs and passes --sim-live / --sim-duration.
    const res = await previewProjectAsync(ctx, {
      platform: 'win32',
      sim: [process.execPath, simScript],
      simDurationMs: 500,
      tickMs: 16,
      simSpeed: 2,
      simLoop: true,
      seed: 42,
      spawn: fakeSpawn,
    });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.simMode, 'live');
    assert.equal(res.bridgePid, 999999);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].exe, process.execPath);
    assert.ok(calls[0].argv[0].endsWith(path.join('core', 'preview-sim-bridge.mjs')));
    assert.equal(calls[0].argv[1], '--config');

    const args1 = res.args;
    assert.ok(args1.includes('--sim-live'));
    assert.equal(args1.includes('--sim-trace'), false);
    assert.equal(valueOf(args1, '--sim-duration'), '500');
    assert.equal(valueOf(args1, '--tick-ms'), '16');
    assert.equal(valueOf(args1, '--sim-speed'), '2');
    assert.ok(args1.includes('--sim-loop'));

    const pidData1 = JSON.parse(fs.readFileSync(previewPidPath(ctx), 'utf8'));
    assert.equal(pidData1.simMode, 'live');
    assert.equal(pidData1.bridgePid, 999999);

    // 2. Offline static simTrace object keeps using direct --sim-trace in os.tmpdir().
    const traceObj = { protocol: 'lvglui-sim-v1', durationMs: 250, tickMs: 33, events: [] };
    const offline = await previewProjectAsync(ctx, {
      platform: 'win32',
      simTrace: traceObj,
      spawn: fakeSpawn,
    });
    assert.equal(offline.ok, true, JSON.stringify(offline.error));
    const tracePath = valueOf(offline.args, '--sim-trace');
    assert.equal(path.dirname(path.resolve(tracePath)).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.equal(offline.args.includes('--sim-live'), false);
    assert.ok(fs.existsSync(tracePath));

    const stopped = stopPreview(ctx, { platform: 'win32' });
    assert.equal(stopped.ok, true);
    assert.equal(fs.existsSync(tracePath), false);
    assert.equal(fs.existsSync(previewPidPath(ctx)), false);

    // 3. Bridge spawn failure cleans up temp bridge files.
    const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('lvglui-preview-bridge-')));
    const failSpawn = await previewProjectAsync(ctx, {
      platform: 'win32',
      sim: [process.execPath, simScript],
      simDurationMs: 250,
      spawn: () => { throw new Error('boom'); },
    });
    assert.equal(failSpawn.ok, false);
    assert.equal(failSpawn.error.stage, 'spawn');
    const afterTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('lvglui-preview-bridge-') && !beforeTmp.has(n));
    assert.deepEqual(afterTmp, [], `leaked temp bridge file on spawn error: ${afterTmp.join(', ')}`);

    // 4. Non-Windows returns platform error without leaking temp files.
    const posix = await previewProjectAsync(ctx, {
      platform: 'linux',
      sim: [process.execPath, simScript],
      simDurationMs: 250,
      spawn: fakeSpawn,
    });
    assert.equal(posix.ok, false);
    assert.equal(posix.error.stage, 'platform');
    const afterPosix = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('lvglui-preview-bridge-') && !beforeTmp.has(n));
    assert.deepEqual(afterPosix, []);

    // 5. Mutual exclusion & invalid controls.
    assert.throws(() => previewArgs(ctx, { simLive: true, simTrace: 'foo.json' }), /cannot be combined/);
    const conflict = await previewProjectAsync(ctx, {
      platform: 'win32',
      sim: [process.execPath, simScript],
      simTrace: traceObj,
      spawn: fakeSpawn,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.stage, 'sim');

    const badSpeed = await previewProjectAsync(ctx, {
      platform: 'win32',
      sim: [process.execPath, simScript],
      simSpeed: 99,
      spawn: fakeSpawn,
    });
    assert.equal(badSpeed.ok, false);
    assert.equal(badSpeed.error.stage, 'sim');

    const badLoop = await previewProjectAsync(ctx, {
      platform: 'win32',
      sim: [process.execPath, simScript],
      simLoop: 'yes',
      spawn: fakeSpawn,
    });
    assert.equal(badLoop.ok, false);
    assert.equal(badLoop.error.stage, 'sim');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-11: previewProject preserves previous simTraceFile when old preview.pid is alive or EPERM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-preview-alive-'));
  const buildDir = path.join(dir, 'build');
  const uiDir = path.join(dir, 'ui');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'preview.exe'), 'stub-exe');
  fs.writeFileSync(path.join(buildDir, 'ui.dll'), 'stub-dll');
  const ctx = projectCtx({ toolDir: dir, root: dir, buildDir, uiDir });
  const pidFile = previewPidPath(ctx);
  const fakeSpawn = () => ({ pid: 999998, on() {}, unref() {} });

  const makeManagedTrace = (hex) => {
    const file = path.join(os.tmpdir(), `lvglui-preview-sim-${process.pid}-${hex}.json`);
    fs.writeFileSync(file, '{}', 'utf8');
    return file;
  };

  const created = [];
  const origKill = process.kill;
  try {
    // 1. Alive PID (current process): oldTrace must survive.
    const aliveTrace = makeManagedTrace('aa0000000001');
    created.push(aliveTrace);
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, simTraceFile: aliveTrace }), 'utf8');
    const r1 = previewProject(ctx, { platform: 'win32', spawn: fakeSpawn });
    assert.equal(r1.ok, true, JSON.stringify(r1.error));
    assert.equal(fs.existsSync(aliveTrace), true, 'alive preview trace must not be deleted');

    // 2. EPERM (process alive, no signal permission): oldTrace must survive.
    const epermTrace = makeManagedTrace('aa0000000002');
    created.push(epermTrace);
    fs.writeFileSync(pidFile, JSON.stringify({ pid: 424242, simTraceFile: epermTrace }), 'utf8');
    process.kill = (pid, sig) => {
      if (sig === 0 && pid === 424242) {
        const err = new Error('EPERM');
        err.code = 'EPERM';
        throw err;
      }
      return origKill.call(process, pid, sig);
    };
    const r2 = previewProject(ctx, { platform: 'win32', spawn: fakeSpawn });
    assert.equal(r2.ok, true, JSON.stringify(r2.error));
    assert.equal(fs.existsSync(epermTrace), true, 'EPERM preview trace must not be deleted');

    // 3. ESRCH (process exited): oldTrace must be cleaned up.
    const deadTrace = makeManagedTrace('aa0000000003');
    created.push(deadTrace);
    fs.writeFileSync(pidFile, JSON.stringify({ pid: 424243, simTraceFile: deadTrace }), 'utf8');
    process.kill = (pid, sig) => {
      if (sig === 0 && pid === 424243) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
      return origKill.call(process, pid, sig);
    };
    const r3 = previewProject(ctx, { platform: 'win32', spawn: fakeSpawn });
    assert.equal(r3.ok, true, JSON.stringify(r3.error));
    assert.equal(fs.existsSync(deadTrace), false, 'exited preview trace must be cleaned up');
  } finally {
    process.kill = origKill;
    for (const file of created) fs.rmSync(file, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
