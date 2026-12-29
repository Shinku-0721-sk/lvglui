// Generate the host build script/CMake cache, then run the build.
//
// Hot path: once a vcvars64.bat environment snapshot is available, cmake and
// ninja are spawned directly from Node with the cached environment (skipping
// cmd.exe and the ~1.5s vcvars call). A warm build also skips the redundant
// `cmake configure` when every configure input is unchanged. The generated
// build.cmd stays in place as the compatibility/fallback path, and any failure
// that looks environment-related invalidates the snapshot and retries once
// through build.cmd.

import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { writeIfChanged } from './fsutil.mjs';
import { acquireBuildLock, describeHolder } from './buildlock.mjs';
import { ensureLvConf } from './lvconf.mjs';
import {
  CMAKE_BUILD_TYPE,
  buildStampPath,
  computeConfigureStamp,
  configureStampMatches,
  writeBuildStamp,
  writeConfigureStamp,
} from './buildstamp.mjs';
import {
  cacheDisabled,
  captureVcvarsEnv,
  invalidateVcvarsEnv,
  mergeEnv,
  resolveVcvarsEnv,
  saveCachedVcvarsEnv,
} from './envcache.mjs';
import {
  computeLvglCacheKey,
  invalidateLvglCache,
  lookupLvglCache,
  materializeLvglCacheLib,
  storeLvglCache,
} from './lvglcache.mjs';
import {
  buildTempDir,
  lvglLibName,
  pathListSeparator,
  resolveHostPath,
  resolveHostPathUnder,
  windowsAsciiPath,
} from './platform.mjs';

const MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_TARGETS_WIN32 = ['ui', 'shot', 'preview'];
const DEFAULT_TARGETS_POSIX = ['shot'];

const CMakeEntries = [
  ['LVGLUI_TOOL_DIR', 'toolDir', 'PATH'],
  ['LVGLUI_PROJECT_DIR', 'root', 'PATH'],
  ['LVGLUI_UI_DIR', 'uiDir', 'PATH'],
  ['LVGLUI_LVGL_DIR', 'lvgl', 'PATH'],
  ['LVGLUI_CONF_DIR', 'buildDir', 'PATH'],
  ['LVGLUI_ENTRY', 'entry', 'STRING'],
  ['LVGLUI_WIDTH', 'width', 'STRING'],
  ['LVGLUI_HEIGHT', 'height', 'STRING'],
  ['LVGLUI_FONT_NAME', 'fontName', 'STRING'],
  ['LVGLUI_FREETYPE', 'freetype', 'BOOL'],
  ['LVGLUI_FREETYPE_DIR', 'freetypeDir', 'PATH'],
  ['LVGLUI_FONT_PATH', 'fontPath', 'FILEPATH'],
  ['LVGLUI_HAS_PAGES', 'hasPages', 'BOOL'],
  ['LVGLUI_PORT_INCLUDE', 'portInclude', 'PATH'],
  ['LVGLUI_PREBUILT_LVGL', 'prebuiltLvgl', 'FILEPATH'],
  // Compiler backend kind (gcc|clang|zig|msvc). Recorded in the CMake cache
  // so switching backends always clears the old CMakeCache.txt and reconfigures.
  ['LVGLUI_TOOLCHAIN_KIND', 'toolchainKind', 'STRING'],
  // Release keeps /debug and /INCREMENTAL out of the link, avoiding the PDB /
  // ILK cost on the first run of every freshly linked shot.exe. Recorded in
  // the CMake cache so a pre-1.1.1 Debug cache is treated as stale and rebuilt
  // once cleanly (clearStaleCmakeCache compares this entry like any other).
  ['CMAKE_BUILD_TYPE', 'buildType', 'STRING'],
];

// Error signatures that point at a stale/incomplete MSVC environment rather
// than a real project error. Only these trigger the build.cmd retry.
const STALE_ENV_PATTERNS = [
  /is not recognized as an internal or external command/i,
  /不是内部或外部命令/,
  /'?(?:cl|cl\.exe|rc|rc\.exe|cvtres|cvtres\.exe|mt|mt\.exe|link|link\.exe|lib|lib\.exe)'?\s+(?:is not recognized|不是内部或外部命令)/i,
  /fatal error C1083:\s*Cannot open include file:\s*['"]?(?:windows\.h|stddef\.h|stdint\.h|vcruntime\.h|corecrt\.h|eh\.h|type_traits|crtdefs\.h)/i,
  /LNK1158/,
  /cannot run ['"]?(?:rc|cvtres|mt)\.exe['"]?/i,
  /could not find ['"]?(?:rc|cvtres|mt)\.exe['"]?/i,
  /mspdbcore\.dll|mspdb\d+\.dll/i,
  /is not able to compile a simple test program/i,
  /No CMAKE_C_COMPILER could be found/i,
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requiredText(ctx, field, value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`writeBuildScript: ctx.${field} is required`);
  }
  return value;
}

function requiredDimension(ctx, field, value) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`writeBuildScript: ctx.display.${field} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

// Parse the public `ctx` shape once; every failure here is a programmer error.
function readCtx(ctx, options = {}) {
  if (!isPlainObject(ctx)) throw new Error('writeBuildScript: ctx must be an object');

  const toolDir = requiredText(ctx, 'toolDir', ctx.toolDir);
  const root = requiredText(ctx, 'root', ctx.root);
  const buildDir = requiredText(ctx, 'buildDir', ctx.buildDir);
  const uiDir = requiredText(ctx, 'uiDir', ctx.uiDir);
  const entry = requiredText(ctx, 'entry', ctx.entry);

  if (!isPlainObject(ctx.lvgl)) throw new Error('writeBuildScript: ctx.lvgl.dir is required');
  const lvglDir = requiredText(ctx, 'lvgl.dir', ctx.lvgl.dir);

  if (!isPlainObject(ctx.display)) {
    throw new Error('writeBuildScript: ctx.display.width and ctx.display.height are required');
  }
  const width = requiredDimension(ctx, 'width', ctx.display.width);
  const height = requiredDimension(ctx, 'height', ctx.display.height);

  if (!isPlainObject(ctx.toolchain)) throw new Error('writeBuildScript: ctx.toolchain is required');
  const rawKind = typeof ctx.toolchain.kind === 'string' ? ctx.toolchain.kind.trim().toLowerCase() : '';
  const rawVcvars = typeof ctx.toolchain.vcvars === 'string' ? ctx.toolchain.vcvars.trim() : '';
  const rawCc = typeof ctx.toolchain.cc === 'string' ? ctx.toolchain.cc.trim() : '';
  const rawAr = typeof ctx.toolchain.ar === 'string' ? ctx.toolchain.ar.trim() : '';
  const ccVersion = typeof ctx.toolchain.version === 'string' ? ctx.toolchain.version.trim() : '';
  const toolchainKind = rawKind !== ''
    ? rawKind
    : ((rawVcvars !== '' || rawCc === '') ? 'msvc' : 'gcc');
  if (!['gcc', 'clang', 'zig', 'msvc'].includes(toolchainKind)) {
    throw new Error(`writeBuildScript: unsupported ctx.toolchain.kind: ${JSON.stringify(toolchainKind)}`);
  }
  const vcvars = toolchainKind === 'msvc'
    ? requiredText(ctx, 'toolchain.vcvars', ctx.toolchain.vcvars)
    : '';
  const cc = toolchainKind === 'msvc'
    ? ''
    : requiredText(ctx, 'toolchain.cc', ctx.toolchain.cc);
  const ar = toolchainKind === 'msvc' ? '' : rawAr;
  const cmake = requiredText(ctx, 'toolchain.cmake', ctx.toolchain.cmake);
  const ninja = requiredText(ctx, 'toolchain.ninja', ctx.toolchain.ninja);
  const font = isPlainObject(ctx.config?.font) ? ctx.config.font : {};
  const fontName = font.mode === 'project' ? text(font.name) : '';
  if (fontName !== '' && !/^[A-Za-z_]\w*$/.test(fontName)) {
    throw new Error(`writeBuildScript: invalid font symbol: ${fontName}`);
  }
  const freetype = font.mode === 'freetype';
  const freetypeDir = freetype ? text(font.freetypeDir) : '';
  if (freetypeDir !== '' && (freetypeDir.includes('"') || freetypeDir.includes('\r') || freetypeDir.includes('\n'))) {
    throw new Error('writeBuildScript: invalid font.freetypeDir');
  }
  const fontPath = freetype && text(font.file) !== '' ? resolveHostPathUnder(ctx.root, text(font.file)) : '';
  if (fontPath !== '' && (fontPath.includes('"') || fontPath.includes('\r') || fontPath.includes('\n'))) {
    throw new Error('writeBuildScript: invalid font.file');
  }
  // Optional page contract: ctx.pages comes from loadContext's static scan.
  // Compiling the host with LVGLUI_HAS_PAGES is what lets ui_entry.c call the
  // three ui_page_* symbols; without it they are simply not referenced.
  const hasPages = ctx.pages?.supported === true;
  const portInclude = typeof ctx.portInclude === 'string' && ctx.portInclude !== '' ? resolveHostPath(ctx.portInclude) : '';
  if (portInclude !== '' && (portInclude.includes('"') || portInclude.includes('\r') || portInclude.includes('\n'))) {
    throw new Error('writeBuildScript: ctx.portInclude must not contain quotes or newlines');
  }
  const rawPrebuilt = typeof options.prebuiltLvgl === 'string'
    ? options.prebuiltLvgl
    : (typeof ctx.prebuiltLvgl === 'string' ? ctx.prebuiltLvgl : '');
  const prebuiltLvgl = rawPrebuilt.trim() !== '' ? resolveHostPath(rawPrebuilt) : '';
  if (prebuiltLvgl !== '' && (prebuiltLvgl.includes('"') || prebuiltLvgl.includes('\r') || prebuiltLvgl.includes('\n') || prebuiltLvgl.includes('%'))) {
    throw new Error('writeBuildScript: prebuiltLvgl must not contain quotes, "%" or newlines');
  }

  return {
    toolDir,
    root,
    buildDir: resolveHostPath(buildDir),
    uiDir,
    lvglDir,
    entry,
    width,
    height,
    fontName,
    freetype,
    freetypeDir,
    fontPath,
    hasPages,
    portInclude,
    prebuiltLvgl,
    buildType: CMAKE_BUILD_TYPE,
    toolchainKind,
    cc,
    ar,
    ccVersion,
    vcvars,
    cmake,
    ninja,
  };
}

// Batch files cannot carry `%` in a path (cmd would expand it) and cannot
// represent a literal double quote. Reject both instead of writing a script
// that silently points somewhere else.
function cmdPath(value, label) {
  const text = String(value);
  if (text.includes('%')) {
    throw new Error(`writeBuildScript: ${label} must not contain "%": ${text}`);
  }
  if (text.includes('"')) {
    throw new Error(`writeBuildScript: ${label} must not contain a double quote: ${text}`);
  }
  if (text.includes('\r') || text.includes('\n')) {
    throw new Error(`writeBuildScript: ${label} must not contain a carriage return or newline`);
  }
  return text.replace(/\//g, '\\');
}

function cmdQuote(value, label) {
  return `"${cmdPath(value, label)}"`;
}

// CMake prefers forward slashes on Windows; a backslash inside a quoted
// argument is an escape sequence, so paths are normalized rather than escaped.
function cmakeQuote(value, label) {
  const text = String(value);
  if (text.includes('%')) {
    throw new Error(`writeBuildScript: ${label} must not contain "%": ${text}`);
  }
  if (text.includes('"')) {
    throw new Error(`writeBuildScript: ${label} must not contain a double quote: ${text}`);
  }
  if (text.includes('\r') || text.includes('\n')) {
    throw new Error(`writeBuildScript: ${label} must not contain a carriage return or newline`);
  }
  return `"${text.replace(/\\/g, '/')}"`;
}

// Single source of truth for every cache variable's expected value. Both the
// generated `lvglui.cmake` and the stale-cache comparison read this mapping, so
// adding a CMakeEntries row can never leave the cache check out of sync again.
function cacheValues(values, buildDir) {
  return {
    toolDir: values.toolDir,
    root: values.root,
    uiDir: values.uiDir,
    lvgl: values.lvglDir,
    buildDir,
    entry: values.entry,
    width: String(values.width),
    height: String(values.height),
    fontName: values.fontName,
    freetype: values.freetype ? 'ON' : 'OFF',
    freetypeDir: values.freetypeDir,
    fontPath: values.fontPath,
    hasPages: values.hasPages ? 'ON' : 'OFF',
    portInclude: values.portInclude,
    prebuiltLvgl: values.prebuiltLvgl ?? '',
    toolchainKind: values.toolchainKind ?? 'msvc',
    buildType: values.buildType ?? CMAKE_BUILD_TYPE,
  };
}

// `cacheValues` with every PATH/FILEPATH entry translated through
// `cmakePath`, so the generated lvglui.cmake and the stale-cache comparison
// agree on the exact strings CMake sees.
function cmakeCacheValues(values, buildDir, platform) {
  const mapped = cacheValues(values, buildDir);
  for (const key of ['toolDir', 'root', 'uiDir', 'lvgl', 'buildDir', 'freetypeDir', 'fontPath', 'portInclude', 'prebuiltLvgl']) {
    mapped[key] = cmakePath(mapped[key], platform);
  }
  return mapped;
}

// CMake/compiler arguments must stay representable in the Windows ANSI code
// page (MinGW as/ld/ar still convert argv through it). Non-ASCII paths are
// replaced by their pure-ASCII 8.3 short form when the volume provides one;
// off Windows or for ASCII paths this is an identity function.
function cmakePath(value, platform) {
  return typeof value === 'string' && value !== '' ? windowsAsciiPath(value, platform) : value;
}

function expectedCCompiler(values, buildDir, platform = process.platform) {
  if (values.toolchainKind === 'msvc') return '';
  if (values.toolchainKind === 'zig') {
    return path.join(cmakePath(buildDir, platform), platform === 'win32' ? 'zig-cc.cmd' : 'zig-cc.sh');
  }
  return cmakePath(values.cc, platform);
}

function shQuote(value, label) {
  const s = String(value);
  if (s.includes('\r') || s.includes('\n')) {
    throw new Error(`writeBuildScript: ${label} must not contain a newline`);
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function writeExecutableIfChanged(filePath, content) {
  const res = writeIfChanged(filePath, content);
  try { fs.chmodSync(filePath, 0o755); } catch { /* Windows ignores POSIX exec bit */ }
  return res;
}

function writeZigWrappers(buildDir, zigPath, platform = process.platform) {
  if (platform !== 'win32') {
    const quoted = shQuote(zigPath, 'toolchain.cc');
    const ccSh = path.join(buildDir, 'zig-cc.sh');
    const arSh = path.join(buildDir, 'zig-ar.sh');
    writeExecutableIfChanged(ccSh, `#!/usr/bin/env sh\nexec ${quoted} cc "$@"\n`);
    writeExecutableIfChanged(arSh, `#!/usr/bin/env sh\nexec ${quoted} ar "$@"\n`);
    return { ccCmd: ccSh, arCmd: arSh };
  }
  const quoted = cmdQuote(zigPath, 'toolchain.cc');
  const ccCmd = path.join(buildDir, 'zig-cc.cmd');
  const arCmd = path.join(buildDir, 'zig-ar.cmd');
  writeIfChanged(ccCmd, `@echo off\r\n@chcp 65001 >nul\r\n${quoted} cc %*\r\n`);
  writeIfChanged(arCmd, `@echo off\r\n@chcp 65001 >nul\r\n${quoted} ar %*\r\n`);
  return { ccCmd, arCmd };
}

function renderBuildSh(values, buildDir, cacheScript) {
  const ccDir = path.dirname(values.cc);
  const lines = [
    '#!/usr/bin/env sh',
    'set -e',
    `export PATH=${shQuote(ccDir, 'toolchain.cc')}:"$PATH"`,
    `${shQuote(values.cmake, 'toolchain.cmake')} -S ${shQuote(values.toolDir, 'toolDir')}`
      + ` -B ${shQuote(buildDir, 'buildDir')} -G Ninja`
      + ` -DCMAKE_MAKE_PROGRAM=${shQuote(values.ninja, 'toolchain.ninja')}`
      + ` -C ${shQuote(cacheScript, 'cacheScript')}`,
    `${shQuote(values.cmake, 'toolchain.cmake')} --build ${shQuote(buildDir, 'buildDir')} --target shot`,
  ];
  return `${lines.join('\n')}\n`;
}

function renderUiScript(values, buildDir, platform = process.platform) {
  const safeBuildDir = cmakePath(buildDir, platform);
  const tmp = cmdPath(buildTempDir(buildDir, platform), 'buildDir');
  const ccDir = cmdPath(path.dirname(cmakePath(values.cc, platform)), 'toolchain.cc');
  const lines = [
    '@echo off',
    '@chcp 65001 >nul',
    `set "TMP=${tmp}"`,
    'set "TEMP=%TMP%"',
    'if not exist "%TMP%" mkdir "%TMP%"',
    `set "PATH=${ccDir};%PATH%"`,
    `${cmdQuote(cmakePath(values.ninja, platform), 'toolchain.ninja')} -C ${cmdQuote(safeBuildDir, 'buildDir')} ui`,
  ];
  return `${lines.join('\r\n')}\r\n`;
}

function renderCache(values, buildDir, platform = process.platform) {
  const mapped = cmakeCacheValues(values, buildDir, platform);
  const lines = CMakeEntries.map(([name, key, type]) => (
    `set(${name} ${cmakeQuote(mapped[key], key)} CACHE ${type} "")`
  ));
  if (values.toolchainKind !== 'msvc') {
    const compiler = expectedCCompiler(values, buildDir, platform);
    lines.push(`set(CMAKE_C_COMPILER ${cmakeQuote(compiler, 'toolchain.cc')} CACHE FILEPATH "")`);
    if (values.toolchainKind === 'zig') {
      const arName = platform === 'win32' ? 'zig-ar.cmd' : 'zig-ar.sh';
      lines.push(`set(CMAKE_AR ${cmakeQuote(path.join(mapped.buildDir, arName), 'toolchain.ar')} CACHE FILEPATH "")`);
    } else if (values.ar) {
      lines.push(`set(CMAKE_AR ${cmakeQuote(cmakePath(values.ar, platform), 'toolchain.ar')} CACHE FILEPATH "")`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The exact lvglui.cmake text the current context will write. Used by the
 * Fast Skip fingerprint without touching disk.
 */
export function expectedCacheScript(ctx, options = {}) {
  const values = readCtx(ctx, options);
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  return renderCache(values, values.buildDir, platform);
}

function renderScript(values, buildDir, cacheScript, platform = process.platform) {
  const safeBuildDir = cmakePath(buildDir, platform);
  const safeCacheScript = path.join(safeBuildDir, path.basename(cacheScript));
  const safeCmake = cmakePath(values.cmake, platform);
  const safeNinja = cmakePath(values.ninja, platform);
  const safeToolDir = cmakePath(values.toolDir, platform);
  const tmp = cmdPath(buildTempDir(buildDir, platform), 'buildDir');
  if (values.toolchainKind !== 'msvc') {
    const ccDir = cmdPath(path.dirname(cmakePath(values.cc, platform)), 'toolchain.cc');
    const lines = [
      '@echo off',
      'chcp 65001 >nul',
      `set "TMP=${tmp}"`,
      'set "TEMP=%TMP%"',
      'if not exist "%TMP%" mkdir "%TMP%"',
      `set "PATH=${ccDir};%PATH%"`,
      `${cmdQuote(safeCmake, 'toolchain.cmake')} -S ${cmdQuote(safeToolDir, 'toolDir')}`
        + ` -B ${cmdQuote(safeBuildDir, 'buildDir')} -G Ninja`
        + ` "-DCMAKE_MAKE_PROGRAM=${cmdPath(safeNinja, 'toolchain.ninja')}"`
        + ` -C ${cmdQuote(safeCacheScript, 'cacheScript')}`,
      'if errorlevel 1 exit /b 1',
      `${cmdQuote(safeCmake, 'toolchain.cmake')} --build ${cmdQuote(safeBuildDir, 'buildDir')} --target ui shot preview`,
    ];
    return `${lines.join('\r\n')}\r\n`;
  }
  // vcvars64.bat probes the installation with tools it expects on PATH; under
  // `NoDefaultCurrentDirectoryInExePath=1` (some IDE/agent shells set it) that
  // probing writes a harmless "'vswhere.exe' is not recognized" line to stderr.
  // Redirect both streams into a scratch log and replay it only when vcvars
  // really fails, so a successful build's stderr stays empty.
  const vcvarsLog = `${tmp}\\vcvars.log`;
  const lines = [
    '@echo off',
    // The script is UTF-8 (no BOM). Without this, cmd.exe on a Chinese Windows
    // interprets it as CP936 and mangles non-ASCII project paths in every
    // command below, so builds from D:\项目\... fail with "file not found".
    'chcp 65001 >nul',
    `set "TMP=${tmp}"`,
    'set "TEMP=%TMP%"',
    'if not exist "%TMP%" mkdir "%TMP%"',
    `call ${cmdQuote(cmakePath(values.vcvars, platform), 'toolchain.vcvars')} >"${vcvarsLog}" 2>&1`,
    'if errorlevel 1 (',
    '  echo [lvglui] vcvars64.bat failed; output follows:',
    `  type "${vcvarsLog}"`,
    '  exit /b 1',
    ')',
    `${cmdQuote(safeCmake, 'toolchain.cmake')} -S ${cmdQuote(safeToolDir, 'toolDir')}`
      + ` -B ${cmdQuote(safeBuildDir, 'buildDir')} -G Ninja`
      + ` "-DCMAKE_MAKE_PROGRAM=${cmdPath(safeNinja, 'toolchain.ninja')}"`
      + ` -C ${cmdQuote(safeCacheScript, 'cacheScript')}`,
    'if errorlevel 1 exit /b 1',
    `${cmdQuote(safeCmake, 'toolchain.cmake')} --build ${cmdQuote(safeBuildDir, 'buildDir')} --target ui shot preview`,
  ];
  // CRLF matters: cmd.exe's batch parser loses its place on LF-only files as
  // soon as `chcp 65001` is active and the file contains multi-byte characters
  // (it reports "'\Program' is not recognized" / "ailed" and the build dies
  // before vcvars runs). The script is UTF-8 without BOM; CRLF is the native
  // batch line ending and keeps non-ASCII project paths intact.
  return `${lines.join('\r\n')}\r\n`;
}

function text(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

/**
 * Write `<buildDir>/lvglui.cmake` and `<buildDir>/build.cmd`.
 *
 * @param {object} ctx
 * @param {string} ctx.toolDir lvglui checkout (CMake source dir)
 * @param {string} ctx.root target project root
 * @param {string} ctx.buildDir state build directory
 * @param {string} ctx.uiDir UI source directory
 * @param {{dir: string}} ctx.lvgl LVGL source root
 * @param {string} ctx.entry UI entry function
 * @param {{width: number, height: number}} ctx.display preview size
 * @param {{vcvars: string, cmake: string, ninja: string}} ctx.toolchain
 * @returns {{script: string, cacheScript: string, cacheCleared: boolean, cacheChanged: boolean}}
 *   absolute generated paths plus whether the stale-cache check cleared the
 *   CMake cache and whether lvglui.cmake content changed
 */
function readCacheEntry(buildDir, key) {
  const cacheFile = path.join(buildDir, 'CMakeCache.txt');
  let content;
  try {
    content = fs.readFileSync(cacheFile, 'utf8');
  } catch {
    return null;
  }
  const match = content.match(new RegExp(`^${key}:[^=]+=(.*)$`, 'm'));
  return match ? match[1].trim() : null;
}

/**
 * Read the `LVGLUI_PREBUILT_LVGL` path configured for `buildDir` (checking
 * `lvglui.cmake` first, then `CMakeCache.txt`). Returns `''` when absent.
 */
export function readConfiguredPrebuiltLvgl(buildDir) {
  if (typeof buildDir !== 'string' || buildDir === '') return '';
  const resolved = path.resolve(buildDir);
  try {
    const script = fs.readFileSync(path.join(resolved, 'lvglui.cmake'), 'utf8');
    const match = script.match(/^set\(LVGLUI_PREBUILT_LVGL "(.*)" CACHE FILEPATH ""\)$/m);
    if (match) return match[1].trim();
  } catch {
    // Fall back to CMakeCache.txt when lvglui.cmake is absent.
  }
  const cached = readCacheEntry(resolved, 'LVGLUI_PREBUILT_LVGL');
  return cached ?? '';
}

function isCmakeCacheStale(buildDir, values, options = {}) {
  const cacheFile = path.join(buildDir, 'CMakeCache.txt');
  if (!fs.existsSync(cacheFile)) return false;
  const content = fs.readFileSync(cacheFile, 'utf8');

  const value = (key) => {
    const match = content.match(new RegExp(`^${key}:[^=]+=(.*)$`, 'm'));
    return match ? match[1].trim() : null;
  };
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const samePath = (actual, expected) => {
    if (actual === null) return true;
    if (actual === '' || expected === '') return actual === expected;
    const a = resolveHostPath(actual);
    const b = resolveHostPath(expected);
    return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  };
  const sameValue = (actual, expected) => actual === null || actual === expected;
  const PATH_TYPES = new Set(['PATH', 'FILEPATH']);
  const ignore = options.ignoreKeys instanceof Set
    ? options.ignoreKeys
    : new Set(Array.isArray(options.ignoreKeys) ? options.ignoreKeys : []);

  const mapped = cmakeCacheValues(values, values.buildDir, platform);
  if (!samePath(value('CMAKE_HOME_DIRECTORY'), cmakePath(values.toolDir, platform))) return true;
  for (const [name, key, type] of CMakeEntries) {
    if (ignore.has(name)) continue;
    const actual = value(name);
    const same = PATH_TYPES.has(type) ? samePath : sameValue;
    // A missing entry means the cache predates this variable; -C cannot set
    // it once the cache exists, so treat it as stale and reconfigure.
    if (actual === null || !same(actual, mapped[key])) return true;
  }
  if (values.toolchainKind !== 'msvc' && !ignore.has('CMAKE_C_COMPILER')) {
    const expectedCc = expectedCCompiler(values, values.buildDir, platform);
    const actualCc = value('CMAKE_C_COMPILER');
    if (actualCc !== null && !samePath(actualCc, expectedCc)) return true;
  }
  return false;
}

export function writeBuildScript(ctx, options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  let effectiveOptions = options;
  const hasExplicitPrebuilt = typeof options?.prebuiltLvgl === 'string' || typeof ctx?.prebuiltLvgl === 'string';
  if (!hasExplicitPrebuilt && typeof ctx?.buildDir === 'string' && ctx.buildDir !== '') {
    // Legacy callers (CLI `build`, MCP `build_ui`) call writeBuildScript()
    // before buildHost() resolves the LVGL cache; keep an existing valid
    // prebuilt path intact instead of wiping a warm CMake cache prematurely.
    const existing = readCacheEntry(path.resolve(ctx.buildDir), 'LVGLUI_PREBUILT_LVGL');
    if (existing && existing !== '' && fs.existsSync(existing)) {
      effectiveOptions = { ...options, prebuiltLvgl: existing };
    }
  }
  const values = readCtx(ctx, effectiveOptions);
  const cacheScript = path.join(values.buildDir, 'lvglui.cmake');

  const cacheCleared = clearStaleCmakeCache(values.buildDir, values, platform);
  if (values.toolchainKind === 'zig') {
    writeZigWrappers(values.buildDir, cmakePath(values.cc, platform), platform);
  }
  const cacheWrite = writeIfChanged(cacheScript, renderCache(values, values.buildDir, platform));

  if (platform !== 'win32') {
    const script = path.join(values.buildDir, 'build.sh');
    writeExecutableIfChanged(script, renderBuildSh(values, values.buildDir, cacheScript));
    return { script, cacheScript, uiScript: null, cacheCleared, cacheChanged: cacheWrite.changed };
  }

  const script = path.join(values.buildDir, 'build.cmd');
  const uiScript = values.toolchainKind !== 'msvc'
    ? path.join(values.buildDir, 'build-ui.cmd')
    : null;
  writeIfChanged(script, renderScript(values, values.buildDir, cacheScript, platform));
  if (uiScript) {
    writeIfChanged(uiScript, renderUiScript(values, values.buildDir, platform));
  }

  return { script, cacheScript, uiScript, cacheCleared, cacheChanged: cacheWrite.changed };
}

// A checkout moved or cloned keeps the same relative .lvglui/build path, but
// CMakeCache.txt records the old tool source directory. Changing lvglui.json
// (uiDir/entry/font/lvgl), LVGLUI_PREBUILT_LVGL or CMAKE_BUILD_TYPE (an old
// Debug cache) also leaves values that -C cannot override after the first
// configure. Clear only generated CMake/Ninja state when any of those inputs
// differs; keep lv_conf.h (written before buildHost) and the build log.
function clearStaleCmakeCache(buildDir, values, platform = process.platform) {
  if (!isCmakeCacheStale(buildDir, values, { platform })) return false;

  for (const name of [
    'CMakeCache.txt',
    'CMakeFiles',
    'build.ninja',
    '.ninja_deps',
    '.ninja_log',
    'cmake_install.cmake',
    '.configure-stamp.json',
    // Debug leftovers from an older lvglui (PDB/ILK are unused by Release).
    'ui.pdb',
    'ui.ilk',
    'shot.pdb',
    'shot.ilk',
    'preview.pdb',
    'preview.ilk',
  ]) {
    fs.rmSync(path.join(buildDir, name), { recursive: true, force: true });
  }
  return true;
}

/**
 * `errors` entries for a build result: a successful build (`ok` and exit 0)
 * has none, even when the toolchain emitted non-fatal probe noise on stderr
 * (for example vcvars looking for `vswhere.exe`). A failed build keeps the
 * captured stderr as a single entry; the parsed diagnostics come from the log.
 *
 * @param {{ok?: boolean, exitCode?: number|null, stderr?: string}|null|undefined} result
 * @returns {string[]}
 */
export function buildErrors(result) {
  if (result && result.ok === true && result.exitCode === 0) return [];
  const text = typeof result?.stderr === 'string' ? result.stderr.trim() : '';
  return text ? [text] : [];
}

function normalizeTargets(targets, platform = process.platform) {
  const list = Array.isArray(targets)
    ? targets.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
    : [];
  const defaults = platform === 'win32' ? DEFAULT_TARGETS_WIN32 : DEFAULT_TARGETS_POSIX;
  if (list.length === 0) return [...defaults];
  return [...new Set(list)];
}

function combineOutput(stdout, stderr) {
  let combined = stdout;
  if (stderr) {
    if (combined && !combined.endsWith('\n')) combined += '\n';
    combined += stderr;
  }
  return combined;
}

function joinChunk(acc, chunk) {
  if (!chunk) return acc;
  if (acc && !acc.endsWith('\n')) return `${acc}\n${chunk}`;
  return `${acc}${chunk}`;
}

function formatCommand(cmd, args) {
  const quote = (value) => (/[\s"]/.test(String(value)) ? `"${String(value)}"` : String(value));
  return [cmd, ...args].map(quote).join(' ');
}

function sectionText(display, result) {
  return `$ ${display}\n\n${combineOutput(result.stdout, result.stderr)}`;
}

function looksLikeStaleEnv(text) {
  const value = String(text ?? '');
  return STALE_ENV_PATTERNS.some((pattern) => pattern.test(value));
}

function ensureTrailingNewline(value) {
  return value.endsWith('\n') ? value : `${value}\n`;
}

/**
 * Run the build. Never throws: spawn failures and invalid contexts become
 * `ok:false` with a message in `stderr`. A UTF-8 log with the exact command(s)
 * plus combined stdout/stderr is always attempted. When the context carries
 * `lvConfPath`, `lv_conf.h` is generated before building so a cold project
 * builds on the first call.
 *
 * @param {object} ctx same shape as `writeBuildScript`
 * @param {{quiet?: boolean, run?: Function, env?: object, targets?: string[],
 *   forceConfigure?: boolean, lockTimeoutMs?: number}} [options]
 *   `quiet` is accepted for call-site symmetry; `targets` defaults to
 *   `['ui', 'shot', 'preview']`; `forceConfigure` disables the configure skip.
 *   `env` defaults to `process.env` and drives the cache/toolchain lookups.
 * @returns {{ok: boolean, exitCode: number|null, durationMs: number,
 *   stdout: string, stderr: string, logPath: string|null}}
 */
export function buildHost(ctx, options = {}) {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const opts = isPlainObject(options) ? options : {};
  const injectedRun = typeof opts.run === 'function' ? opts.run : null;
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const targets = normalizeTargets(opts.targets, platform);
  const forceConfigure = opts.forceConfigure === true;

  // Serialize with any other lvglui process (a second CLI/MCP call, or the
  // preview window's watcher) before touching CMake/Ninja state.
  const lockRoot = typeof ctx?.buildDir === 'string' && ctx.buildDir !== '' ? ctx.buildDir : null;
  const lock = lockRoot
    ? acquireBuildLock(lockRoot, {
        timeoutMs: Number.isFinite(opts.lockTimeoutMs) ? opts.lockTimeoutMs : 10_000,
        purpose: 'build',
      })
    : { ok: true, release() {} };
  if (!lock.ok) {
    return {
      ok: false,
      exitCode: null,
      durationMs: elapsed(),
      stdout: '',
      stderr: `another lvglui build is running: ${describeHolder(lock.holder)}`,
      logPath: null,
      script: null,
      busy: { holder: lock.holder, dir: lock.dir },
    };
  }

  try {
  // Taken after acquiring the lock and before any source is read for this
  // build; the Fast Skip mtime guard requires inputs to be strictly older.
  const buildStartedAt = Date.now();

  // Validate ctx before touching lv_conf.h or build state.
  let baseValues;
  try {
    baseValues = readCtx(ctx, { prebuiltLvgl: '' });
  } catch (e) {
    return {
      ok: false,
      exitCode: null,
      durationMs: elapsed(),
      stdout: '',
      stderr: e.message,
      logPath: null,
    };
  }

  // CMake refuses to configure without lv_conf.h. Preparing it at this seam
  // keeps every caller (CLI `build`, MCP `build_ui`, render, preview) working
  // on a cold start; ensureLvConf writes through writeIfChanged, so a warm
  // project keeps the same mtime and does not trigger a mass rebuild. Preparing
  // it before cache lookup guarantees the prebuilt lvgl.lib key hashes the
  // exact lv_conf.h that this build will consume.
  if (typeof ctx?.lvConfPath === 'string' && ctx.lvConfPath !== '') {
    try {
      ensureLvConf(ctx);
    } catch (e) {
      return {
        ok: false,
        exitCode: null,
        durationMs: elapsed(),
        stdout: '',
        stderr: `cannot create lv_conf.h: ${e.message}`,
        logPath: null,
      };
    }
  }

  const buildDir = baseValues.buildDir;
  // CMake/compiler-facing path: pure-ASCII 8.3 short path when the build
  // directory contains non-ASCII characters (the Node-side files above stay
  // on the real path; both name the same directory).
  const buildDirForCmake = windowsAsciiPath(buildDir, platform);
  const logPath = path.join(buildDir, 'build.log');
  const tmpDir = buildTempDir(buildDir, platform);
  const vcvarsForRun = windowsAsciiPath(baseValues.vcvars, platform);
  const noCache = cacheDisabled(env);

  const runOptionsBase = {
    cwd: buildDirForCmake,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  };
  const runChild = (cmd, args, runOptions) => {
    try {
      const result = injectedRun
        ? injectedRun(cmd, args, runOptions)
        : spawnSync(cmd, args, runOptions);
      if (result && result.error) {
        return { stdout: '', stderr: text(result.error.message), exitCode: null, spawnError: true };
      }
      const exitCode = typeof result?.status === 'number' ? result.status : null;
      return { stdout: text(result?.stdout), stderr: text(result?.stderr), exitCode, spawnError: false };
    } catch (e) {
      return { stdout: '', stderr: e.message, exitCode: null, spawnError: true };
    }
  };

  const isMsvc = baseValues.toolchainKind === 'msvc';
  let snapshot = null;
  if (isMsvc && platform === 'win32') {
    snapshot = resolveVcvarsEnv(vcvarsForRun, {
      env,
      run: injectedRun ?? undefined,
      tmpDir,
    });
  }

  // Decide whether to use a shared precompiled LVGL static library (`lvgl.lib`
  // on MSVC, `liblvgl.a` on GCC/Clang/Zig).
  // - Disabled (`LVGLUI_NO_CACHE=1`): skip cache reads and writes.
  // - Warm local build (existing lib + `build.ninja` + matching cache):
  //   keep building locally without touching the cache or reconfiguring.
  // - Cold build, stale cache, or existing prebuilt build: compute the strong
  //   cache key (which hashes the current `lv_conf.h`, LVGL sources, compiler
  //   binary, toolchain kind and FreeType config) and look it up.
  const localLvglLibName = lvglLibName(baseValues.toolchainKind, platform);
  const localLvglLib = path.join(buildDir, localLvglLibName);
  const lvConfPath = typeof ctx?.lvConfPath === 'string' && ctx.lvConfPath !== ''
    ? path.resolve(ctx.lvConfPath)
    : path.join(buildDir, 'lv_conf.h');
  let prebuiltLvgl = '';
  let cacheKey = null;
  let cacheStatus = 'skip';

  if (noCache) {
    cacheStatus = 'disabled';
  } else if (!isMsvc || (snapshot && snapshot.ok)) {
    const hasBuildNinja = fs.existsSync(path.join(buildDir, 'build.ninja'));
    const existingPrebuilt = readCacheEntry(buildDir, 'LVGLUI_PREBUILT_LVGL');
    const otherStale = isCmakeCacheStale(buildDir, baseValues, {
      ignoreKeys: ['LVGLUI_PREBUILT_LVGL'],
      platform,
    });
    const isWarmLocal = !forceConfigure
      && hasBuildNinja
      && !otherStale
      && existingPrebuilt === ''
      && fs.existsSync(localLvglLib);

    if (isWarmLocal) {
      cacheStatus = 'warm-local';
    } else {
      const keyResult = computeLvglCacheKey({
        lvglDir: baseValues.lvglDir,
        lvConfPath,
        toolDir: baseValues.toolDir,
        toolchainKind: baseValues.toolchainKind,
        cc: baseValues.cc,
        ccVersion: baseValues.ccVersion,
        vcvars: baseValues.vcvars,
        buildType: baseValues.buildType,
        arch: isMsvc ? 'x64' : process.arch,
        freetype: baseValues.freetype,
        freetypeDir: baseValues.freetypeDir,
      }, {
        env,
        compilerEnv: snapshot ? mergeEnv(env, snapshot.env) : env,
      });
      if (keyResult) {
        cacheKey = keyResult.key;
        const hit = lookupLvglCache(cacheKey, { env });
        if (hit) {
          const localized = materializeLvglCacheLib(hit.libPath, buildDir, {
            expectedSize: hit.manifest?.size,
            expectedSha256: hit.manifest?.sha256,
          });
          if (localized.ok) {
            prebuiltLvgl = localized.path;
            cacheStatus = 'hit';
          } else {
            cacheStatus = 'miss';
          }
        } else {
          cacheStatus = 'miss';
        }
      }
    }
  }

  let prepared;
  try {
    prepared = writeBuildScript(ctx, { prebuiltLvgl, platform });
  } catch (e) {
    return {
      ok: false,
      exitCode: null,
      durationMs: elapsed(),
      stdout: '',
      stderr: e.message,
      logPath: null,
    };
  }

  let values = readCtx(ctx, { prebuiltLvgl });

  const runBuildAttempt = (attemptPrepared, attemptValues, attemptForceConfigure) => {
    const scriptCommandDisplay = `cmd.exe /c "${attemptPrepared.script}"`;
    const runScript = () => {
      const result = runChild('cmd.exe', ['/c', path.join(buildDirForCmake, 'build.cmd')], { ...runOptionsBase, env });
      result.display = scriptCommandDisplay;
      return result;
    };

    let configureStamp = null;
    let configureStampPresent = false;
    try {
      const cacheText = renderCache(attemptValues, attemptValues.buildDir, platform);
      configureStamp = computeConfigureStamp(attemptValues, ctx, cacheText);
    } catch {
      configureStamp = null;
    }

    if (!isMsvc) {
      const configureNeeded = attemptForceConfigure
        || attemptPrepared.cacheCleared
        || attemptPrepared.cacheChanged
        || !fs.existsSync(path.join(buildDir, 'build.ninja'))
        || !fs.existsSync(path.join(buildDir, 'CMakeCache.txt'))
        || !configureStampMatches(buildDir, configureStamp);
      const ccDir = path.normalize(path.dirname(windowsAsciiPath(attemptValues.cc, platform)));
      let existingPath = '';
      for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === 'path' && typeof v === 'string') {
          existingPath = v;
          break;
        }
      }
      const pathSep = pathListSeparator(platform);
      const nextPath = existingPath ? `${ccDir}${pathSep}${existingPath}` : ccDir;
      const childEnv = platform === 'win32'
        ? mergeEnv(env, {}, { PATH: nextPath, TMP: tmpDir, TEMP: tmpDir })
        : mergeEnv(env, {}, { PATH: nextPath, TMPDIR: tmpDir });
      try {
        fs.mkdirSync(tmpDir, { recursive: true });
      } catch {
        // The child will report a real error if tmpDir cannot be created.
      }
      const directRunOptions = { ...runOptionsBase, env: childEnv };
      const sections = [];
      let directStdout = '';
      let directStderr = '';
      let failure = null;

      const record = (display, result) => {
        directStdout = joinChunk(directStdout, result.stdout);
        directStderr = joinChunk(directStderr, result.stderr);
        sections.push(sectionText(display, result));
      };

      if (configureNeeded) {
        const args = [
          '-S', windowsAsciiPath(attemptValues.toolDir, platform),
          '-B', buildDirForCmake,
          '-G', 'Ninja',
          `-DCMAKE_MAKE_PROGRAM=${windowsAsciiPath(attemptValues.ninja, platform)}`,
          '-C', path.join(buildDirForCmake, 'lvglui.cmake'),
        ];
        const display = formatCommand(attemptValues.cmake, args);
        const result = runChild(attemptValues.cmake, args, directRunOptions);
        record(display, result);
        if (result.spawnError || result.exitCode !== 0) {
          failure = { ...result, stage: 'configure' };
        } else if (configureStamp) {
          try {
            writeConfigureStamp(buildDir, configureStamp);
            configureStampPresent = true;
          } catch {
            // Best effort: a missing stamp only costs one extra configure.
          }
        }
      }

      if (!failure) {
        const args = ['-C', buildDirForCmake, ...targets];
        const display = formatCommand(attemptValues.ninja, args);
        const result = runChild(attemptValues.ninja, args, directRunOptions);
        record(display, result);
        if (result.spawnError || result.exitCode !== 0) {
          failure = { ...result, stage: 'build' };
        }
      }

      return {
        ok: !failure,
        exitCode: failure ? failure.exitCode : 0,
        stdout: directStdout,
        stderr: directStderr,
        logText: ensureTrailingNewline(sections.join('\n')),
      };
    }

    if (snapshot && snapshot.ok) {
      const configureNeeded = attemptForceConfigure
        || attemptPrepared.cacheCleared
        || attemptPrepared.cacheChanged
        || !fs.existsSync(path.join(buildDir, 'build.ninja'))
        || !fs.existsSync(path.join(buildDir, 'CMakeCache.txt'))
        || !configureStampMatches(buildDir, configureStamp);
      const childEnv = mergeEnv(env, snapshot.env, { TMP: tmpDir, TEMP: tmpDir });
      try {
        fs.mkdirSync(tmpDir, { recursive: true });
      } catch {
        // Capture already created it; the child will report a real error.
      }
      const directRunOptions = { ...runOptionsBase, env: childEnv };
      const sections = [];
      let directStdout = '';
      let directStderr = '';
      let failure = null;

      const record = (display, result) => {
        directStdout = joinChunk(directStdout, result.stdout);
        directStderr = joinChunk(directStderr, result.stderr);
        sections.push(sectionText(display, result));
      };

      if (configureNeeded) {
        const args = [
          '-S', windowsAsciiPath(attemptValues.toolDir, platform),
          '-B', buildDirForCmake,
          '-G', 'Ninja',
          `-DCMAKE_MAKE_PROGRAM=${windowsAsciiPath(attemptValues.ninja, platform)}`,
          '-C', path.join(buildDirForCmake, 'lvglui.cmake'),
        ];
        const display = formatCommand(attemptValues.cmake, args);
        const result = runChild(attemptValues.cmake, args, directRunOptions);
        record(display, result);
        if (result.spawnError || result.exitCode !== 0) {
          failure = { ...result, stage: 'configure' };
        } else if (configureStamp) {
          try {
            writeConfigureStamp(buildDir, configureStamp);
            configureStampPresent = true;
          } catch {
            // Best effort: a missing stamp only costs one extra configure.
          }
        }
      }

      if (!failure) {
        const args = ['-C', buildDirForCmake, ...targets];
        const display = formatCommand(attemptValues.ninja, args);
        const result = runChild(attemptValues.ninja, args, directRunOptions);
        record(display, result);
        if (result.spawnError || result.exitCode !== 0) {
          failure = { ...result, stage: 'build' };
        }
      }

      if (!failure) {
        return {
          ok: true,
          exitCode: 0,
          stdout: directStdout,
          stderr: directStderr,
          logText: ensureTrailingNewline(sections.join('\n')),
        };
      }

      const failureText = `${failure.stdout}\n${failure.stderr}`;
      const staleEnv = failure.spawnError
        || failure.exitCode === null
        || looksLikeStaleEnv(failureText);
      if (staleEnv) {
        try {
          invalidateVcvarsEnv(vcvarsForRun, { env });
        } catch {
          // Cache invalidation is best effort.
        }
        const fallback = runScript();
        const fallbackSection = sectionText(fallback.display, fallback);
        const fallbackOk = fallback.exitCode === 0;
        if (fallbackOk) {
          // build.cmd always runs cmake configure, so the configure stamp is
          // valid again; refresh the invalidated environment snapshot too.
          if (configureStamp) {
            try {
              writeConfigureStamp(buildDir, configureStamp);
              configureStampPresent = true;
            } catch {
              // best effort
            }
          }
          if (!noCache) {
            try {
              const recaptured = captureVcvarsEnv(vcvarsForRun, {
                env,
                run: injectedRun ?? undefined,
                tmpDir,
              });
              if (recaptured.ok) {
                saveCachedVcvarsEnv(vcvarsForRun, recaptured.env, { env });
                snapshot = recaptured;
              }
            } catch {
              // A failed refresh just means the next build captures again.
            }
          }
        }
        return {
          ok: fallbackOk,
          exitCode: fallback.exitCode,
          stdout: joinChunk(directStdout, fallback.stdout),
          stderr: joinChunk(directStderr, fallback.stderr),
          logText: ensureTrailingNewline([...sections, fallbackSection].join('\n')),
        };
      }

      return {
        ok: false,
        exitCode: failure.exitCode,
        stdout: directStdout,
        stderr: directStderr,
        logText: ensureTrailingNewline(sections.join('\n')),
      };
    }

    const result = runScript();
    const scriptOk = result.exitCode === 0;
    if (scriptOk && configureStamp && !configureStampPresent) {
      try {
        writeConfigureStamp(buildDir, configureStamp);
      } catch {
        // best effort
      }
    }
    return {
      ok: scriptOk,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      logText: ensureTrailingNewline(`$ ${scriptCommandDisplay}\n\n${combineOutput(result.stdout, result.stderr)}`),
    };
  };

  let attempt = runBuildAttempt(prepared, values, forceConfigure);
  let stdout = attempt.stdout;
  let stderr = attempt.stderr;
  let exitCode = attempt.exitCode;
  let ok = attempt.ok;
  let logText = attempt.logText;

  // Never let a corrupt or incompatible cached `lvgl.lib` break a build:
  // remove the entry, clear the stale CMake cache, and retry once from source.
  if (!ok && prebuiltLvgl !== '') {
    const failedPrebuilt = prebuiltLvgl;
    if (cacheKey) invalidateLvglCache(cacheKey, { env });
    // Remove project-local materialized copy/hardlink so no stale artifact lingers.
    if (path.dirname(path.resolve(failedPrebuilt)).toLowerCase() === path.resolve(buildDir).toLowerCase()
      && path.basename(failedPrebuilt).startsWith('.lvgl-prebuilt')) {
      try { fs.rmSync(failedPrebuilt, { force: true }); } catch { /* ignore */ }
    }
    prebuiltLvgl = '';
    cacheStatus = 'fallback';
    try {
      prepared = writeBuildScript(ctx, { prebuiltLvgl: '', platform });
      values = readCtx(ctx, { prebuiltLvgl: '' });
      const retry = runBuildAttempt(prepared, values, true);
      const note = '\n[lvglui] prebuilt lvgl.lib build failed; invalidated cache and retried from source\n\n';
      logText = ensureTrailingNewline(`${logText}${note}${retry.logText}`);
      stdout = joinChunk(stdout, retry.stdout);
      stderr = joinChunk(stderr, retry.stderr);
      exitCode = retry.exitCode;
      ok = retry.ok;
    } catch (e) {
      stderr = joinChunk(stderr, `lvgl cache fallback failed: ${e.message}`);
    }
  }

  // Publish the freshly compiled `lvgl.lib` on a cache miss (or after a
  // fallback source rebuild). Errors are ignored so cache I/O never breaks a
  // successful build.
  if (ok && !noCache && prebuiltLvgl === '' && cacheKey && fs.existsSync(localLvglLib)) {
    try {
      storeLvglCache(
        cacheKey,
        localLvglLib,
        {
          lvglVersion: ctx?.lvgl?.version,
          libName: localLvglLibName,
          toolchainKind: baseValues.toolchainKind,
        },
        { env },
      );
    } catch {
      // Best effort: never turn a successful build into a failure.
    }
  }

  let writtenLogPath = null;
  try {
    writeIfChanged(logPath, logText);
    writtenLogPath = logPath;
  } catch (e) {
    stderr = stderr ? `${stderr}\n${e.message}` : e.message;
  }

  // Update the Fast Skip stamp only when this build produced shot.exe; any
  // other outcome (failure, or a target list without shot) invalidates it so
  // the next render cannot skip a build with a stale shot.exe.
  try {
    if (ok && values && targets.includes('shot')) {
      const cacheText = renderCache(values, values.buildDir, platform);
      const stampCtx = {
        ...ctx,
        buildDir,
        toolchain: {
          kind: values.toolchainKind,
          cc: values.cc,
          ar: values.ar,
          vcvars: values.vcvars,
          cmake: values.cmake,
          ninja: values.ninja,
        },
      };
      writeBuildStamp(stampCtx, stampCtx, buildStartedAt, {
        cacheText,
        cacheScriptPath: prepared.cacheScript,
        prebuiltLvgl,
        env,
        platform,
      });
    } else {
      fs.rmSync(buildStampPath(buildDir), { force: true });
    }
  } catch {
    // Stamping is best effort: never turn a successful build into a failure.
    try {
      fs.rmSync(buildStampPath(buildDir), { force: true });
    } catch {
      // ignore
    }
  }

  return {
    ok,
    exitCode,
    durationMs: elapsed(),
    stdout,
    stderr,
    logPath: writtenLogPath,
    script: prepared.script,
    lvglCache: {
      status: cacheStatus,
      key: cacheKey,
      path: prebuiltLvgl || null,
    },
  };
  } finally {
    lock.release();
  }
}
