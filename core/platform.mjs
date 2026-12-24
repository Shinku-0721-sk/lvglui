// Shared cross-platform naming and user-level directory helpers.
// Kept dependency-free so core modules (envcache, toolchain, build, buildstamp,
// lvglcache, render, setup) can share one definition without import cycles.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const NON_ASCII_RE = /[^\x00-\x7f]/;
const WINDOWS_ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

/** True when `value` contains a character outside 7-bit ASCII. */
export function hasNonAscii(value) {
  return NON_ASCII_RE.test(String(value));
}

/** True for `D:/...`, `D:\...` and UNC (`\\server\share`) paths. */
export function isWindowsAbsolutePath(value) {
  return WINDOWS_ABSOLUTE_RE.test(String(value));
}

/**
 * Resolve a path supplied by a caller. Windows drive/UNC paths stay absolute
 * even when a POSIX host is simulating Windows, so `D:/proj/...` never gets
 * the current directory glued in front of it.
 */
export function resolveHostPath(value) {
  const raw = String(value);
  if (process.platform !== 'win32' && isWindowsAbsolutePath(raw)) return path.win32.resolve(raw);
  return path.resolve(raw);
}

/** Like {@link resolveHostPath} for a path relative to `root`. */
export function resolveHostPathUnder(root, value) {
  const rootText = String(root);
  if (process.platform !== 'win32' && isWindowsAbsolutePath(rootText)) {
    return path.win32.resolve(rootText, String(value));
  }
  return path.resolve(rootText, String(value));
}

const shortPathCache = new Map();

/**
 * Windows 8.3 short path for paths whose characters are outside the process
 * ANSI code page. MinGW's GNU assembler/linker/archiver and some compiler
 * drivers still pass argv through that code page, so a non-ASCII project or
 * build directory turns into `??` there and fails; the short form is pure
 * ASCII and resolves to the same files.
 *
 * Returns `value` unchanged off Windows, for pure-ASCII paths, for paths that
 * do not exist, or when 8.3 names are disabled on the volume. Never throws.
 */
export function windowsAsciiPath(value, platform = process.platform) {
  if (platform !== 'win32' || process.platform !== 'win32') return value;
  const text = String(value);
  if (text === '' || !NON_ASCII_RE.test(text)) return text;
  if (shortPathCache.has(text)) return shortPathCache.get(text);
  let resolved = text;
  try {
    if (fs.existsSync(text)) {
      const result = spawnSync(
        'cmd.exe',
        ['/d', '/s', '/c', '"for %I in ("%LVGLUI_SHORT_PATH%") do @echo %~sI"'],
        {
          encoding: 'utf8',
          env: { ...process.env, LVGLUI_SHORT_PATH: text },
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 5000,
        },
      );
      const line = typeof result.stdout === 'string'
        ? result.stdout.trim().split(/\r?\n/).pop().trim()
        : '';
      if (result.status === 0 && line !== '' && !NON_ASCII_RE.test(line)) resolved = line;
    }
  } catch {
    resolved = text;
  }
  shortPathCache.set(text, resolved);
  return resolved;
}

/**
 * Scratch directory handed to cmake/ninja/compilers as TMP/TEMP/TMPDIR.
 * Normally `<buildDir>/tmp`. On Windows, when that path still contains
 * non-ASCII characters (8.3 short names unavailable), fall back to
 * `<os.tmpdir()>/lvglui-tmp-<hash>` whose name is pure ASCII, because compiler
 * temp files go through ANSI path APIs.
 */
export function buildTempDir(buildDir, platform = process.platform, key = buildDir) {
  const safeBuildDir = windowsAsciiPath(buildDir, platform);
  const dir = path.join(safeBuildDir, 'tmp');
  if (platform !== 'win32' || process.platform !== 'win32' || !NON_ASCII_RE.test(dir)) return dir;
  const digest = crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
  const fallback = path.join(windowsAsciiPath(os.tmpdir(), platform), `lvglui-tmp-${digest}`);
  return NON_ASCII_RE.test(fallback) ? dir : fallback;
}

/** Headless renderer executable basename for `platform`. */
export function shotExeName(platform = process.platform) {
  return platform === 'win32' ? 'shot.exe' : 'shot';
}

/** Static LVGL library basename for toolchain `kind` and `platform`. */
export function lvglLibName(kind = 'msvc', platform = process.platform) {
  const normalized = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (platform === 'win32' && (normalized === '' || normalized === 'msvc')) {
    return 'lvgl.lib';
  }
  return normalized === 'msvc' ? 'lvgl.lib' : 'liblvgl.a';
}

/**
 * User-level lvglui data/cache root directory:
 * - Windows: `%LOCALAPPDATA%\lvglui` (fallback: `<tmpdir>\lvglui`)
 * - macOS:   `~/Library/Caches/lvglui`
 * - Linux:   `$XDG_CACHE_HOME/lvglui` (fallback: `~/.cache/lvglui`)
 */
export function cacheRootDir(platform = process.platform, env = process.env, homeDir = undefined) {
  if (platform === 'win32') {
    const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    if (localAppData !== '') return path.win32.join(localAppData, 'lvglui');
    return path.join(os.tmpdir(), 'lvglui');
  }
  const home = (typeof homeDir === 'string' && homeDir.trim() !== '')
    ? homeDir.trim()
    : ((typeof env?.HOME === 'string' && env.HOME.trim() !== '') ? env.HOME.trim() : os.homedir());
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Caches', 'lvglui');
  }
  const xdg = typeof env?.XDG_CACHE_HOME === 'string' ? env.XDG_CACHE_HOME.trim() : '';
  if (xdg !== '') return path.posix.join(xdg, 'lvglui');
  return path.posix.join(home, '.cache', 'lvglui');
}

/**
 * Default directory holding portable toolchains installed by `lvglui setup`.
 * Aligns 100% with `core/toolchain.mjs`'s `%LOCALAPPDATA%\lvglui\toolchains`.
 */
export function defaultToolchainsDir(platform = process.platform, env = process.env, homeDir = undefined) {
  if (platform === 'win32') {
    const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    if (localAppData !== '') return path.join(localAppData, 'lvglui', 'toolchains');
    return '';
  }
  return path.posix.join(cacheRootDir(platform, env, homeDir), 'toolchains');
}

/** Executable basename with `.exe` on Windows only. */
export function exeName(base, platform = process.platform) {
  return platform === 'win32' ? `${base}.exe` : base;
}

/**
 * POSIX/Windows path-list separator for `platform` (avoid leaking the host
 * separator when unit tests simulate another OS).
 */
export function pathListSeparator(platform = process.platform) {
  return platform === 'win32' ? ';' : ':';
}
