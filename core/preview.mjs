// Launch the live preview window (`preview.exe`) for a project.
//
// The window shell is parameterized: it knows nothing about the tool checkout
// and never guesses `<exe dir>/ui`, `<exe dir>/build/ui.dll` or `build.bat`.
// `previewArgs` is pure so the command line can be asserted in unit tests;
// `previewProject` resolves/builds the host binary when needed and spawns it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildHost } from './build.mjs';
import { findToolchain } from './toolchain.mjs';
import { resolveMockData } from './mock.mjs';
import { LAUNCHER_SOURCES } from './hostsources.mjs';
import {
  DEFAULT_SIM_DURATION_MS,
  DEFAULT_SIM_TICK_MS,
  DEFAULT_SIM_TIMEOUT_MS,
  MAX_SIM_DURATION_MS,
  MAX_TICK_MS,
  MIN_TICK_MS,
  normalizeSimCommandArgv,
  validateSimOptions,
  validateSimTrace,
} from './sim.mjs';

export { LAUNCHER_SOURCES };

export const SIM_SPEED_MIN = 0.25;
export const SIM_SPEED_MAX = 10;

const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL('./preview-sim-bridge.mjs', import.meta.url));
const MANAGED_SIM_TRACE_RE = /^lvglui-preview-sim-\d+-[0-9a-f]+\.json$/;
const MANAGED_BRIDGE_FILE_RE = /^lvglui-preview-bridge-\d+-[0-9a-f]+\.json$/;
const BRIDGE_HANDSHAKE_TIMEOUT_MS = 10000;
const BRIDGE_HANDSHAKE_POLL_MS = 15;

function validateSimPreviewControls(opts = {}) {
  if (opts.tickMs !== undefined) {
    if (!Number.isSafeInteger(opts.tickMs) || opts.tickMs < MIN_TICK_MS || opts.tickMs > MAX_TICK_MS) {
      throw new Error(`tickMs must be an integer in ${MIN_TICK_MS}..${MAX_TICK_MS}, got ${JSON.stringify(opts.tickMs)}`);
    }
  }
  if (opts.simSpeed !== undefined) {
    if (typeof opts.simSpeed !== 'number'
      || !Number.isFinite(opts.simSpeed)
      || opts.simSpeed < SIM_SPEED_MIN
      || opts.simSpeed > SIM_SPEED_MAX) {
      throw new Error(`simSpeed must be a finite number in ${SIM_SPEED_MIN}..${SIM_SPEED_MAX}, got ${JSON.stringify(opts.simSpeed)}`);
    }
  }
  if (opts.simLoop !== undefined && typeof opts.simLoop !== 'boolean') {
    throw new Error(`simLoop must be a boolean, got ${JSON.stringify(opts.simLoop)}`);
  }
}

function sameDir(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process still exists but we lack permission to signal it.
    return e?.code === 'EPERM';
  }
}

function removeManagedBridgeFile(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return false;
  try {
    const resolved = path.resolve(filePath);
    if (!sameDir(path.dirname(resolved), os.tmpdir())) return false;
    if (!MANAGED_BRIDGE_FILE_RE.test(path.basename(resolved))) return false;
    const st = fs.lstatSync(resolved);
    if (!st.isFile()) return false;
    fs.rmSync(resolved, { force: true });
    return true;
  } catch {
    return false;
  }
}

function makeManagedBridgeFileName(kind) {
  const tag = kind === 'handshake' ? 'b' : 'a';
  return path.join(os.tmpdir(), `lvglui-preview-bridge-${process.pid}-${tag}${crypto.randomBytes(6).toString('hex')}.json`);
}

function removeManagedSimTraceFile(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return false;
  try {
    const resolved = path.resolve(filePath);
    if (!sameDir(path.dirname(resolved), os.tmpdir())) return false;
    if (!MANAGED_SIM_TRACE_RE.test(path.basename(resolved))) return false;
    const st = fs.lstatSync(resolved);
    if (!st.isFile()) return false;
    fs.rmSync(resolved, { force: true });
    return true;
  } catch {
    return false;
  }
}

function writeManagedSimTraceFile(traceObj) {
  const normalized = validateSimTrace(traceObj);
  const name = `lvglui-preview-sim-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`;
  const target = path.join(os.tmpdir(), name);
  fs.writeFileSync(target, `${JSON.stringify(normalized)}\n`, 'utf8');
  return target;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function tail(value, limit = 2000) {
  const message = String(value ?? '');
  return message.length <= limit ? message : `...\n${message.slice(message.length - limit)}`;
}

// The arguments only need the project shape; building additionally needs the
// LVGL source and toolchain, which `buildHost` diagnoses itself.
function argsProblem(ctx) {
  if (!isPlainObject(ctx)) return 'ctx must be an object';
  for (const field of ['root', 'buildDir', 'uiDir']) {
    if (text(ctx[field]) === '') return `ctx.${field} is required`;
  }
  if (!isPlainObject(ctx.display)
    || !Number.isInteger(ctx.display.width) || ctx.display.width <= 0
    || !Number.isInteger(ctx.display.height) || ctx.display.height <= 0) {
    return 'ctx.display.width and ctx.display.height must be positive integers';
  }
  return null;
}

function projectProblem(ctx) {
  if (ctx?.ok === false) {
    const problems = Array.isArray(ctx.problems) ? ctx.problems : [];
    return problems.length > 0 ? problems.join('; ') : 'project context is not ok';
  }
  return argsProblem(ctx);
}

function validToolchain(value) {
  if (!isPlainObject(value)) return null;
  if (text(value.cmake) === '' || text(value.ninja) === '') return null;
  const kind = text(value.kind).toLowerCase();
  if (kind === 'gcc' || kind === 'clang' || kind === 'zig') {
    if (text(value.cc) === '') return null;
    return {
      kind,
      cc: value.cc,
      ar: text(value.ar) || null,
      vcvars: '',
      cmake: value.cmake,
      ninja: value.ninja,
      version: text(value.version) || null,
    };
  }
  if (text(value.vcvars) === '') return null;
  return {
    kind: kind || 'msvc',
    cc: null,
    ar: null,
    vcvars: value.vcvars,
    cmake: value.cmake,
    ninja: value.ninja,
    version: text(value.version) || null,
  };
}

function resolveToolchain(ctx, platform = process.platform) {
  const current = validToolchain(ctx.toolchain);
  if (current) return { ok: true, toolchain: current };

  let found;
  try {
    found = findToolchain({
      root: ctx.root,
      config: ctx.config,
      idf: ctx.idf,
      env: process.env,
      platform,
    });
  } catch (e) {
    return { ok: false, message: `toolchain discovery failed: ${e.message}` };
  }
  if (!found.ok) {
    return { ok: false, message: `toolchain not found: ${found.problems.join('; ')}` };
  }
  return {
    ok: true,
    toolchain: validToolchain(found),
  };
}

function failure(stage, message, args = []) {
  return { ok: false, pid: null, args, error: { stage, message } };
}

// The launcher is built once into the project's build dir. When the tool's own
// host sources change (a new release, a fix like the draggable window), an
// existing preview.exe would silently keep the old behaviour, so compare the
// mtimes of the files that make up the launcher.
function toolSourcesNewer(exePath, toolDir) {
  if (typeof toolDir !== 'string' || toolDir === '') return false;
  let stamp;
  try {
    stamp = fs.statSync(exePath).mtimeMs;
  } catch {
    return true;
  }
  for (const rel of LAUNCHER_SOURCES) {
    try {
      if (fs.statSync(path.join(toolDir, rel)).mtimeMs > stamp) return true;
    } catch {
      // A missing host file is not a reason to rebuild; the build itself will
      // report it if something is actually wrong.
    }
  }
  return false;
}

function anyFileNewerThan(dir, exts, stamp) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (anyFileNewerThan(full, exts, stamp)) return true;
    } else if (entry.isFile()) {
      if (exts && !exts.has(path.extname(entry.name).toLowerCase())) continue;
      try {
        if (fs.statSync(full).mtimeMs > stamp) return true;
      } catch {
        // Ignore transient stat failures.
      }
    }
  }
  return false;
}

const UI_SOURCE_EXTS = new Set(['.c', '.h']);
const HEADER_EXTS = new Set(['.h']);

function isUiDllStale(dllPath, ctx) {
  let stamp;
  try {
    stamp = fs.statSync(dllPath).mtimeMs;
  } catch {
    return true;
  }
  const checkFile = (filePath) => {
    if (typeof filePath !== 'string' || filePath === '') return false;
    try {
      return fs.statSync(filePath).mtimeMs > stamp;
    } catch {
      return false;
    }
  };
  if (Array.isArray(ctx.sources)) {
    for (const src of ctx.sources) {
      if (checkFile(src)) return true;
    }
  }
  if (typeof ctx.uiDir === 'string' && ctx.uiDir !== '') {
    if (anyFileNewerThan(ctx.uiDir, UI_SOURCE_EXTS, stamp)) return true;
  }
  if (typeof ctx.portInclude === 'string' && ctx.portInclude !== '') {
    if (anyFileNewerThan(ctx.portInclude, HEADER_EXTS, stamp)) return true;
  }
  const buildDir = path.resolve(ctx.buildDir);
  const root = path.resolve(ctx.root);
  const lvConfPath = text(ctx.lvConfPath) !== '' ? ctx.lvConfPath : path.join(buildDir, 'lv_conf.h');
  const configPath = text(ctx.configFile) !== '' ? ctx.configFile : path.join(root, 'lvglui.json');
  const sdkPath = text(ctx.sdkconfig) !== '' ? ctx.sdkconfig : path.join(root, 'sdkconfig');
  for (const file of [lvConfPath, path.join(buildDir, 'lvglui.cmake'), configPath, sdkPath]) {
    if (checkFile(file)) return true;
  }
  if (typeof ctx.toolDir === 'string' && ctx.toolDir !== '') {
    for (const rel of LAUNCHER_SOURCES) {
      if (checkFile(path.join(ctx.toolDir, rel))) return true;
    }
  }
  return false;
}

/**
 * Build the preview.exe argv array. Pure: no filesystem access, no spawn.
 *
 * @param {object} ctx shared project context from `loadContext`
 * @param {{buildCmd?: string, extraWatch?: string[], page?: string,
 *   toolchain?: object, topmost?: boolean}} [options]
 *   `buildCmd` defaults to `<buildDir>/build.cmd`; `extraWatch` entries are
 *   passed as repeated `--watch` pairs so the C side watches them too;
 *   `page` opens that page first instead of the entry screen.
 * @returns {string[]}
 */
export function previewArgs(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const problem = argsProblem(ctx);
  if (problem) throw new Error(`previewArgs: ${problem}`);

  const buildDir = path.resolve(ctx.buildDir);
  const buildCmd = text(opts.buildCmd) !== ''
    ? opts.buildCmd
    : path.join(buildDir, 'build.cmd');

  const args = [
    '--dll', path.join(buildDir, 'ui.dll'),
    '--project', ctx.root,
    '--ui-dir', ctx.uiDir,
    '--build-dir', buildDir,
    '--build-cmd', buildCmd,
    '--width', String(ctx.display.width),
    '--height', String(ctx.display.height),
  ];

  const extraWatch = Array.isArray(opts.extraWatch) ? opts.extraWatch : [];
  for (const entry of extraWatch) {
    if (typeof entry === 'string' && entry !== '') args.push('--watch', entry);
  }

  // Optional fast-rebuild path:
  // - MSVC passes cmake and vcvars so preview.exe captures the env once and
  //   generates build-fast.cmd.
  // - Non-MSVC backends (gcc/clang/zig) pass build-ui.cmd so preview.exe
  //   rebuilds only the `ui` target without re-running configure or relinking
  //   shot.exe/preview.exe.
  const toolchain = validToolchain(opts.toolchain);
  if (toolchain && toolchain.vcvars) {
    args.push('--cmake', toolchain.cmake, '--vcvars', toolchain.vcvars);
  } else if (toolchain && (toolchain.kind === 'gcc' || toolchain.kind === 'clang' || toolchain.kind === 'zig')) {
    const fastBuild = text(opts.fastBuild) !== ''
      ? opts.fastBuild
      : path.join(buildDir, 'build-ui.cmd');
    args.push('--fast-build', fastBuild);
  } else if (text(opts.fastBuild) !== '') {
    args.push('--fast-build', opts.fastBuild);
  }

  // Start on a specific page when the UI exposes the multi-page contract.
  // The window resolves the name itself so a typo is reported there with the
  // list of pages the UI actually has.
  if (typeof opts.page === 'string' && opts.page !== '') {
    args.push('--page', opts.page);
  }

  // Keep the preview above the editor while the user writes UI code.
  if (opts.topmost === true) args.push('--topmost');

  // Optional circular bezel mask override (cli > ctx.display.shape > 'rect').
  if (opts.shape !== undefined && opts.shape !== 'rect' && opts.shape !== 'round') {
    throw new Error(`previewArgs: shape must be "rect" or "round", got ${JSON.stringify(opts.shape)}`);
  }
  const shape = opts.shape ?? ctx.display?.shape ?? 'rect';
  if (shape === 'round') args.push('--round');

  // Optional runtime mock JSON file (preview.exe watches its mtime and reloads
  // data in-place without triggering a rebuild).
  if (typeof opts.mockFile === 'string' && opts.mockFile !== '') {
    args.push('--mock-file', opts.mockFile);
  }

  // Optional virtual-clock live simulation flags.
  validateSimPreviewControls(opts);
  if (opts.simLive === true && typeof opts.simTrace === 'string' && opts.simTrace !== '') {
    throw new Error('previewArgs: simLive and simTrace cannot be combined');
  }
  if (opts.simLive === true) {
    args.push('--sim-live');
    if (opts.simDurationMs !== undefined) {
      if (!Number.isSafeInteger(opts.simDurationMs) || opts.simDurationMs < 0 || opts.simDurationMs > MAX_SIM_DURATION_MS) {
        throw new Error(`simDurationMs must be an integer in 0..${MAX_SIM_DURATION_MS}, got ${JSON.stringify(opts.simDurationMs)}`);
      }
      args.push('--sim-duration', String(opts.simDurationMs));
    }
  } else if (typeof opts.simTrace === 'string' && opts.simTrace !== '') {
    args.push('--sim-trace', opts.simTrace);
  }
  if (opts.tickMs !== undefined) {
    args.push('--tick-ms', String(opts.tickMs));
  }
  if (opts.simSpeed !== undefined) {
    args.push('--sim-speed', String(opts.simSpeed));
  }
  if (opts.simLoop === true) {
    args.push('--sim-loop');
  }
  return args;
}

/**
 * Ensure preview.exe exists, then spawn it without waiting for the window to
 * close. A missing binary is built with the generated host build command first
 * (resolving the MSVC toolchain on demand when the context has none).
 *
 * @param {object} ctx shared project context from `loadContext`
 * @param {{buildCmd?: string, extraWatch?: string[], page?: string,
 *   topmost?: boolean, simTrace?: string|object, tickMs?: number,
 *   simSpeed?: number, simLoop?: boolean, spawn?: Function}} [options]
 * @returns {{ok: boolean, pid: number|null, args: string[],
 *   error: {stage: string, message: string}|null}}
 */
export function previewProject(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const problem = projectProblem(ctx);
  if (problem) return failure('ctx', problem);

  if (opts.sim !== undefined && opts.sim !== null) {
    return failure('sim', 'previewProject() is synchronous; call await previewProjectAsync() when passing options.sim');
  }

  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32') {
    return failure(
      'platform',
      '原生 Win32 预览窗口 (preview.exe) 仅支持 Windows；'
        + '在 Linux/macOS 上请使用 `lvglui serve` 启动浏览器热重载预览，'
        + '或使用无头 `lvglui render` / MCP `render_ui`。',
    );
  }

  try {
    validateSimPreviewControls(opts);
  } catch (e) {
    return failure('sim', e.message);
  }

  const resolved = resolveToolchain(ctx, platform);
  const toolchain = resolved.ok ? resolved.toolchain : null;

  const buildDir = path.resolve(ctx.buildDir);
  const exe = path.join(buildDir, 'preview.exe');
  const dll = path.join(buildDir, 'ui.dll');

  // Resolve optional mock data: a lone mockFile is passed straight through so
  // editing the JSON file live-reloads data without rebuilding; inline mock
  // (alone or merged over mockFile) is materialized to preview-mock.json.
  const hasInlineMock = opts.mock !== undefined && opts.mock !== null;
  const hasMockFile = opts.mockFile !== undefined && opts.mockFile !== null;
  const mockBaseDir = text(opts.mockBaseDir) !== '' ? opts.mockBaseDir : ctx.root;
  let effectiveMockFile;
  if (hasMockFile || hasInlineMock) {
    let resolvedMock;
    try {
      resolvedMock = resolveMockData({
        mock: hasInlineMock ? opts.mock : undefined,
        mockFile: hasMockFile ? opts.mockFile : undefined,
        baseDir: mockBaseDir,
      });
    } catch (e) {
      return failure('mock', e.message);
    }
    if (hasMockFile && !hasInlineMock) {
      effectiveMockFile = path.resolve(mockBaseDir, opts.mockFile);
    } else if (resolvedMock !== null) {
      try {
        fs.mkdirSync(buildDir, { recursive: true });
        effectiveMockFile = path.join(buildDir, 'preview-mock.json');
        fs.writeFileSync(effectiveMockFile, `${JSON.stringify(resolvedMock, null, 2)}\n`, 'utf8');
      } catch (e) {
        return failure('mock', `cannot write ${path.join(buildDir, 'preview-mock.json')}: ${e.message}`);
      }
    }
  }

  // Materialize an inline/baked simTrace object strictly inside os.tmpdir()
  // so buildDir never changes and Fast Skip / isUiDllStale stay untouched.
  let effectiveSimTracePath;
  let managedSimTraceFile = null;
  if (opts.simTrace !== undefined && opts.simTrace !== null) {
    if (typeof opts.simTrace === 'string') {
      if (opts.simTrace.trim() === '') return failure('sim', 'simTrace path must be non-empty');
      effectiveSimTracePath = opts.simTrace;
    } else {
      try {
        managedSimTraceFile = writeManagedSimTraceFile(opts.simTrace);
        effectiveSimTracePath = managedSimTraceFile;
      } catch (e) {
        return failure('sim', e.message);
      }
    }
  }

  const cleanupManaged = () => {
    if (managedSimTraceFile) {
      removeManagedSimTraceFile(managedSimTraceFile);
      managedSimTraceFile = null;
    }
  };

  let args;
  try {
    args = previewArgs(ctx, {
      ...opts,
      toolchain,
      mockFile: effectiveMockFile,
      simTrace: effectiveSimTracePath,
    });
  } catch (e) {
    cleanupManaged();
    return failure('ctx', e.message);
  }

  // Rebuild the launcher when missing or when tool host sources changed; also
  // rebuild ui.dll when missing or older than UI sources / config (for example
  // after `render` only built `targets: ['shot']`). When both are already up
  // to date, spawn directly with no build overhead.
  const hadExe = fs.existsSync(exe);
  const hadDll = fs.existsSync(dll);
  const needExe = !hadExe || toolSourcesNewer(exe, ctx.toolDir);
  const needUi = needExe || !hadDll || isUiDllStale(dll, ctx);
  if (needExe || needUi) {
    const targets = needExe ? ['ui', 'preview'] : ['ui'];
    if (!toolchain) {
      if (!hadExe || !hadDll) {
        cleanupManaged();
        return failure('toolchain', resolved.message, args);
      }
    } else {
      const build = buildHost({ ...ctx, buildDir, toolchain }, { targets, platform });
      if (!build.ok) {
        const detail = text(build.stderr).trim();
        const label = needExe ? 'preview.exe' : 'ui.dll';
        const message = `${label} build failed (exit ${build.exitCode ?? '?'})`
          + (detail ? `: ${tail(detail)}` : '');
        if (!hadExe || !hadDll) {
          cleanupManaged();
          return failure('build', message, args);
        }
        console.error(`[lvglui] ${label} 重建失败，先用旧二进制：${message}`);
      }
    }
    if (!fs.existsSync(exe)) {
      cleanupManaged();
      return failure('build', `preview.exe not found after build: ${exe}`, args);
    }
    if (!fs.existsSync(dll)) {
      cleanupManaged();
      return failure('build', `ui.dll not found after build: ${dll}`, args);
    }
  }

  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  let child;
  try {
    child = spawnFn(exe, args, {
      cwd: buildDir,
      // The preview window must outlive the CLI process that launched it;
      // otherwise the terminal closing the console takes the window with it.
      detached: true,
      stdio: 'ignore',
    });
  } catch (e) {
    cleanupManaged();
    return failure('spawn', `cannot start ${exe}: ${e.message}`, args);
  }
  if (!child) {
    cleanupManaged();
    return failure('spawn', `cannot start ${exe}`, args);
  }

  // spawn errors are asynchronous; attach the handler before checking pid so a
  // failed launch cannot become an unhandled 'error' event.
  if (typeof child.on === 'function') {
    child.on('error', (error) => {
      console.error(`[preview] ${error.message}`);
    });
  }
  if (typeof child.pid !== 'number') {
    cleanupManaged();
    return failure('spawn', `cannot start ${exe}`, args);
  }
  const pidFile = previewPidPath(ctx);
  try {
    const prev = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    if (prev?.simTraceFile && prev.simTraceFile !== managedSimTraceFile && !isPidAlive(prev.pid)) {
      removeManagedSimTraceFile(prev.simTraceFile);
    }
  } catch {
    // No previous pid file or malformed JSON.
  }
  try {
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(pidFile, JSON.stringify({
      pid: child.pid,
      startedAt: new Date().toISOString(),
      args,
      ...(managedSimTraceFile ? { simTraceFile: managedSimTraceFile } : {}),
    }));
  } catch {
    // The pid file only powers preview stop; failing to write it must not
    // prevent the window from opening.
  }
  if (typeof child.unref === 'function') child.unref();

  return {
    ok: true,
    pid: child.pid,
    args,
    error: null,
    ...(managedSimTraceFile ? { simTraceFile: managedSimTraceFile } : {}),
  };
}

function prepareMockFile(ctx, opts) {
  const buildDir = path.resolve(ctx.buildDir);
  const hasInlineMock = opts.mock !== undefined && opts.mock !== null;
  const hasMockFile = opts.mockFile !== undefined && opts.mockFile !== null;
  const mockBaseDir = text(opts.mockBaseDir) !== '' ? opts.mockBaseDir : ctx.root;
  if (!hasMockFile && !hasInlineMock) return { ok: true, effectiveMockFile: undefined };
  let resolvedMock;
  try {
    resolvedMock = resolveMockData({
      mock: hasInlineMock ? opts.mock : undefined,
      mockFile: hasMockFile ? opts.mockFile : undefined,
      baseDir: mockBaseDir,
    });
  } catch (e) {
    return { ok: false, error: failure('mock', e.message) };
  }
  if (hasMockFile && !hasInlineMock) {
    return { ok: true, effectiveMockFile: path.resolve(mockBaseDir, opts.mockFile) };
  }
  if (resolvedMock !== null) {
    try {
      fs.mkdirSync(buildDir, { recursive: true });
      const effectiveMockFile = path.join(buildDir, 'preview-mock.json');
      fs.writeFileSync(effectiveMockFile, `${JSON.stringify(resolvedMock, null, 2)}\n`, 'utf8');
      return { ok: true, effectiveMockFile };
    } catch (e) {
      return {
        ok: false,
        error: failure('mock', `cannot write ${path.join(buildDir, 'preview-mock.json')}: ${e.message}`),
      };
    }
  }
  return { ok: true, effectiveMockFile: undefined };
}

function ensurePreviewBinaries(ctx, toolchain, platform, args) {
  const buildDir = path.resolve(ctx.buildDir);
  const exe = path.join(buildDir, 'preview.exe');
  const dll = path.join(buildDir, 'ui.dll');
  const hadExe = fs.existsSync(exe);
  const hadDll = fs.existsSync(dll);
  const needExe = !hadExe || toolSourcesNewer(exe, ctx.toolDir);
  const needUi = needExe || !hadDll || isUiDllStale(dll, ctx);
  if (needExe || needUi) {
    const targets = needExe ? ['ui', 'preview'] : ['ui'];
    if (!toolchain) {
      if (!hadExe || !hadDll) {
        return { ok: false, exe, dll, error: null };
      }
    } else {
      const build = buildHost({ ...ctx, buildDir, toolchain }, { targets, platform });
      if (!build.ok) {
        const detail = text(build.stderr).trim();
        const label = needExe ? 'preview.exe' : 'ui.dll';
        const message = `${label} build failed (exit ${build.exitCode ?? '?'})`
          + (detail ? `: ${tail(detail)}` : '');
        if (!hadExe || !hadDll) {
          return { ok: false, exe, dll, error: failure('build', message, args) };
        }
        console.error(`[lvglui] ${label} 重建失败，先用旧二进制：${message}`);
      }
    }
    if (!fs.existsSync(exe)) {
      return { ok: false, exe, dll, error: failure('build', `preview.exe not found after build: ${exe}`, args) };
    }
    if (!fs.existsSync(dll)) {
      return { ok: false, exe, dll, error: failure('build', `ui.dll not found after build: ${dll}`, args) };
    }
  }
  return { ok: true, exe, dll, error: null };
}

function readHandshakeFile(handshakePath) {
  try {
    const raw = fs.readFileSync(handshakePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed) && typeof parsed.ok === 'boolean') return parsed;
  } catch {
    // Handshake file not ready yet.
  }
  return null;
}

export async function waitForHandshake(handshakePath, timeoutOrOpts = BRIDGE_HANDSHAKE_TIMEOUT_MS) {
  const opts = isPlainObject(timeoutOrOpts)
    ? timeoutOrOpts
    : { timeoutMs: timeoutOrOpts };
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : BRIDGE_HANDSHAKE_TIMEOUT_MS;
  const bridgePid = Number.isInteger(opts.bridgePid) && opts.bridgePid > 0
    ? opts.bridgePid
    : null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const parsed = readHandshakeFile(handshakePath);
    if (parsed) return parsed;
    if (bridgePid !== null && !isPidAlive(bridgePid)) {
      const lastTry = readHandshakeFile(handshakePath);
      if (lastTry) return lastTry;
      return {
        ok: false,
        stage: 'spawn',
        message: 'preview sim bridge exited before writing handshake',
      };
    }
    await new Promise((r) => setTimeout(r, BRIDGE_HANDSHAKE_POLL_MS));
  }
  return null;
}

/**
 * Async wrapper around `previewProject` that launches `preview.exe --sim-live`
 * behind the detached `core/preview-sim-bridge.mjs` process when `options.sim`
 * is provided, enabling real-time bidirectional closed-loop simulation.
 * Static offline `options.simTrace` (file path or object) keeps using
 * `previewProject` directly without a bridge.
 */
export async function previewProjectAsync(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const problem = projectProblem(ctx);
  if (problem) return failure('ctx', problem);

  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32') {
    return failure(
      'platform',
      '原生 Win32 预览窗口 (preview.exe) 仅支持 Windows；'
        + '在 Linux/macOS 上请使用 `lvglui serve` 启动浏览器热重载预览，'
        + '或使用无头 `lvglui render` / MCP `render_ui`。',
    );
  }

  const hasSim = opts.sim !== undefined && opts.sim !== null;
  const hasSimTrace = opts.simTrace !== undefined && opts.simTrace !== null;
  if (hasSim && hasSimTrace) {
    return failure('sim', 'sim and simTrace cannot be combined; pass only one');
  }
  try {
    validateSimPreviewControls(opts);
  } catch (e) {
    return failure('sim', e.message);
  }
  if (!hasSim) {
    return previewProject(ctx, opts);
  }

  let simCommand;
  let simDurationMs = opts.simDurationMs ?? DEFAULT_SIM_DURATION_MS;
  let simTickMs = opts.tickMs ?? DEFAULT_SIM_TICK_MS;
  let simTimeoutMs = opts.simTimeoutMs ?? DEFAULT_SIM_TIMEOUT_MS;
  let seed = opts.seed ?? 1;
  try {
    simCommand = normalizeSimCommandArgv(opts.sim);
    ({ durationMs: simDurationMs, tickMs: simTickMs, timeoutMs: simTimeoutMs, seed } = validateSimOptions({
      durationMs: simDurationMs,
      tickMs: simTickMs,
      timeoutMs: simTimeoutMs,
      seed,
    }));
  } catch (e) {
    return failure('sim', e.message);
  }

  const resolved = resolveToolchain(ctx, platform);
  const toolchain = resolved.ok ? resolved.toolchain : null;
  const mockPrep = prepareMockFile(ctx, opts);
  if (!mockPrep.ok) return mockPrep.error;

  const buildDir = path.resolve(ctx.buildDir);
  let args;
  try {
    args = previewArgs(ctx, {
      ...opts,
      toolchain,
      mockFile: mockPrep.effectiveMockFile,
      simLive: true,
      simDurationMs,
    });
  } catch (e) {
    return failure('ctx', e.message);
  }

  const bins = ensurePreviewBinaries(ctx, toolchain, platform, args);
  if (!bins.ok) {
    return bins.error ?? failure('toolchain', resolved.message, args);
  }

  const configPath = makeManagedBridgeFileName('config');
  const handshakePath = makeManagedBridgeFileName('handshake');
  const bridgeConfig = {
    previewExe: bins.exe,
    previewArgs: args,
    previewCwd: buildDir,
    simCommand,
    simDurationMs,
    tickMs: simTickMs,
    simTimeoutMs,
    seed,
    simCwd: opts.simCwd ?? opts.mockBaseDir ?? ctx.root ?? process.cwd(),
    handshakePath,
    configPath,
  };

  try {
    fs.writeFileSync(configPath, `${JSON.stringify(bridgeConfig)}\n`, 'utf8');
  } catch (e) {
    return failure('spawn', `cannot write bridge config: ${e.message}`, args);
  }

  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  let bridgeChild;
  try {
    bridgeChild = spawnFn(process.execPath, [BRIDGE_SCRIPT_PATH, '--config', configPath], {
      cwd: buildDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (e) {
    removeManagedBridgeFile(configPath);
    removeManagedBridgeFile(handshakePath);
    return failure('spawn', `cannot start preview sim bridge: ${e.message}`, args);
  }
  if (!bridgeChild) {
    removeManagedBridgeFile(configPath);
    removeManagedBridgeFile(handshakePath);
    return failure('spawn', 'cannot start preview sim bridge', args);
  }
  if (typeof bridgeChild.on === 'function') {
    bridgeChild.on('error', (error) => {
      console.error(`[preview-bridge] ${error.message}`);
    });
  }
  if (typeof bridgeChild.pid !== 'number') {
    removeManagedBridgeFile(configPath);
    removeManagedBridgeFile(handshakePath);
    return failure('spawn', 'cannot start preview sim bridge', args);
  }

  let previewPid = bridgeChild.pid;
  const isCustomStubSpawn = typeof opts.spawn === 'function';
  if (!isCustomStubSpawn) {
    try {
      const hs = await waitForHandshake(handshakePath, {
        bridgePid: bridgeChild.pid,
        timeoutMs: BRIDGE_HANDSHAKE_TIMEOUT_MS,
      });
      if (!hs) {
        stopSinglePid(bridgeChild.pid, platform);
        return failure('spawn', 'preview sim bridge handshake timed out', args);
      }
      if (!hs.ok) {
        stopSinglePid(bridgeChild.pid, platform);
        return failure(hs.stage || 'spawn', hs.message || 'preview sim bridge failed to start preview.exe', args);
      }
      if (Number.isInteger(hs.previewPid) && hs.previewPid > 0) {
        previewPid = hs.previewPid;
      }
    } finally {
      removeManagedBridgeFile(handshakePath);
      removeManagedBridgeFile(configPath);
    }
  } else {
    removeManagedBridgeFile(handshakePath);
    removeManagedBridgeFile(configPath);
  }

  let warning = null;
  const pidFile = previewPidPath(ctx);
  try {
    const prev = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    if (prev?.simTraceFile && !isPidAlive(prev.pid)) {
      removeManagedSimTraceFile(prev.simTraceFile);
    }
    if (Number.isInteger(prev?.bridgePid) && prev.bridgePid > 0 && prev.bridgePid !== bridgeChild.pid && isPidAlive(prev.bridgePid)) {
      warning = `previous live preview bridge (bridgePid=${prev.bridgePid}, pid=${prev.pid ?? '?'}) is still running; preview.pid now tracks the new instance`;
    } else if (prev?.simMode === 'live' && Number.isInteger(prev?.pid) && prev.pid > 0 && prev.pid !== previewPid && isPidAlive(prev.pid)) {
      warning = `previous live preview window (pid=${prev.pid}) is still running; preview.pid now tracks the new instance`;
    }
  } catch {
    // No previous pid file or malformed JSON.
  }
  try {
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(pidFile, JSON.stringify({
      pid: previewPid,
      bridgePid: bridgeChild.pid,
      simMode: 'live',
      startedAt: new Date().toISOString(),
      args,
    }));
  } catch {
    // The pid file only powers preview stop.
  }
  if (typeof bridgeChild.unref === 'function') bridgeChild.unref();

  return {
    ok: true,
    pid: previewPid,
    bridgePid: bridgeChild.pid,
    simMode: 'live',
    args,
    error: null,
    ...(warning ? { warning } : {}),
  };
}

export function previewPidPath(ctx) {
  return path.join(path.resolve(ctx.buildDir), 'preview.pid');
}

function stopSinglePid(pid, platform) {
  if (!isPidAlive(pid)) return { wasRunning: false, ok: true };
  if (platform !== 'win32') {
    try {
      process.kill(pid, 'SIGTERM');
      return { wasRunning: true, ok: true };
    } catch {
      return { wasRunning: true, ok: false };
    }
  }
  try {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    return { wasRunning: true, ok: r.status === 0 || !isPidAlive(pid) };
  } catch {
    return { wasRunning: true, ok: !isPidAlive(pid) };
  }
}

/**
 * Stop the preview window this tool started, if any. The pid file is written
 * by `previewProject` / `previewProjectAsync`; taskkill /T also covers a
 * bridge process, simulator child tree, or build the window spawned.
 *
 * @returns {{ok: boolean, stopped: boolean, pid: number|null, message: string}}
 */
export function stopPreview(ctx, options = {}) {
  const platform = typeof options?.platform === 'string' ? options.platform : process.platform;
  const file = previewPidPath(ctx);
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: true, stopped: false, pid: null, message: 'no preview pid file; the window was not started by lvglui' };
  }
  const cleanupPidTrace = () => removeManagedSimTraceFile(data?.simTraceFile);
  const pid = Number.isInteger(data?.pid) && data.pid > 0 ? data.pid : null;
  const bridgePid = Number.isInteger(data?.bridgePid) && data.bridgePid > 0 ? data.bridgePid : null;
  if (pid === null && bridgePid === null) {
    cleanupPidTrace();
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    return { ok: true, stopped: false, pid: null, message: 'preview pid file is malformed' };
  }
  // Stop bridge first so its signal handler / taskkill /T tears down both
  // preview.exe and any live simulator subprocess cleanly.
  const bridgeRes = bridgePid !== null ? stopSinglePid(bridgePid, platform) : { wasRunning: false, ok: true };
  const previewRes = (pid !== null && pid !== bridgePid)
    ? stopSinglePid(pid, platform)
    : { wasRunning: false, ok: true };

  cleanupPidTrace();
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }

  const reportedPid = pid ?? bridgePid;
  if (!bridgeRes.wasRunning && !previewRes.wasRunning) {
    return { ok: true, stopped: false, pid: reportedPid, message: 'preview is not running' };
  }
  if (!bridgeRes.ok || !previewRes.ok) {
    return {
      ok: false,
      stopped: false,
      pid: reportedPid,
      message: platform === 'win32'
        ? 'taskkill failed; close the window manually'
        : 'failed to send SIGTERM to preview process',
    };
  }
  return { ok: true, stopped: true, pid: reportedPid, message: 'preview stopped' };
}
