// Shared cross-platform naming and user-level directory helpers.
// Kept dependency-free so core modules (envcache, toolchain, build, buildstamp,
// lvglcache, render, setup) can share one definition without import cycles.

import os from 'node:os';
import path from 'node:path';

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
