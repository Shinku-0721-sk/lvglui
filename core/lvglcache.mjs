// Cross-project cache for precompiled LVGL static libraries (`lvgl.lib`).
//
// A cold build compiles ~483 LVGL C files (~13s on MSVC). When two projects
// (or a fresh rebuild of the same project) share identical LVGL sources,
// generated `lv_conf.h`, compiler binary, FreeType configuration and LVGL
// CMake flags, this module reuses the cached `lvgl.lib` through
// `LVGLUI_PREBUILT_LVGL` in CMakeLists.txt.
//
// Safety rules:
//   - Strong SHA-256 cache key across every ABI/macro/code dimension.
//   - Concurrent writes and LRU eviction are serialized with `.build-lock`.
//   - Atomic publish: copy `lvgl.lib.tmp.<pid>` -> hash -> rename `lvgl.lib`
//     -> write `manifest.json.tmp.<pid>` -> rename `manifest.json` last.
//   - Hits verify manifest schema, key, file size and recomputed SHA-256; any
//     mismatch or corruption deletes the entry and returns null (cache miss).
//   - `LVGLUI_NO_CACHE=1` disables all reads and writes.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { acquireBuildLock } from './buildlock.mjs';
import { hashFileList, walkFiles } from './buildstamp.mjs';
import { cacheDirectory, cacheDisabled } from './envcache.mjs';

export const LVGL_CACHE_SCHEMA = 'lvgl-lib-cache-v2';
export const LVGL_CACHE_RECIPE = 3;
export const LVGL_CACHE_SUBDIR = 'lvgl-lib';
export const DEFAULT_MAX_ENTRIES = 4;
export const DEFAULT_MAX_BYTES = 160 * 1024 * 1024;

const KEY_RE = /^[0-9a-f]{64}$/;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const LVGL_SECTION_START = '# ---- LVGL 静态库';
const LVGL_SECTION_END = '# ---- 界面';
const FREETYPE_START = 'if(LVGLUI_FREETYPE)';
const HEADER_EXTS = new Set(['.h', '.hpp']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function formatLvglVersion(value) {
  if (typeof value === 'string') return value.trim();
  if (isPlainObject(value)
    && Number.isInteger(value.major)
    && Number.isInteger(value.minor)
    && Number.isInteger(value.patch)) {
    return `${value.major}.${value.minor}.${value.patch}`;
  }
  return '';
}

function sha256Text(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function sha256File(filePath, sharedBuf = null) {
  const hash = createHash('sha256');
  const buf = sharedBuf ?? Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  let size = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
      size += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest('hex'), size };
}

/**
 * Content-based deterministic fingerprint of an LVGL source tree: `src/`,
 * optional `include/`, and root `lv_version.h`/`lvgl.h` hashed by sorted
 * relative POSIX path and raw file content SHA-256 (ignoring `mtimeMs` and
 * absolute directory path so independent `idf.py` checkouts share entries).
 */
export function hashLvglSourcesContent(lvglDir) {
  const root = path.resolve(String(lvglDir));
  const srcEntries = [];
  walkFiles(path.join(root, 'src'), 'src', null, srcEntries);
  let includeState = 'missing';
  const includeEntries = [];
  try {
    const st = fs.statSync(path.join(root, 'include'));
    if (st.isDirectory()) {
      includeState = 'dir';
      walkFiles(path.join(root, 'include'), 'include', null, includeEntries);
    } else {
      includeState = 'other';
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const lvglEntries = [...srcEntries, ...includeEntries];
  for (const extra of ['lv_version.h', 'lvgl.h']) {
    const full = path.join(root, extra);
    let st;
    try {
      st = fs.statSync(full);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    if (st.isFile()) {
      lvglEntries.push({ rel: extra, full });
    }
  }
  lvglEntries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const buf = Buffer.allocUnsafe(256 * 1024);
  const hash = createHash('sha256');
  hash.update(`${includeState}\n`);
  for (const entry of lvglEntries) {
    const { sha256 } = sha256File(entry.full, buf);
    hash.update(entry.rel);
    hash.update('\0');
    hash.update(sha256);
    hash.update('\n');
  }
  return {
    hash: hash.digest('hex'),
    count: lvglEntries.length,
    includeState,
  };
}

function normalizePath(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeOptionalPath(value) {
  return typeof value === 'string' && value.trim() !== '' ? normalizePath(value) : '';
}

function statFileOrNull(filePath, statSync = fs.statSync) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return null;
  try {
    const st = statSync(filePath);
    if (!st || !st.isFile()) return null;
    if (!Number.isFinite(st.size) || !Number.isFinite(st.mtimeMs)) return null;
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** Subdirectory under the user-level cache root holding precompiled `lvgl.lib` entries. */
export function lvglCacheDirectory(env = process.env, options = {}) {
  if (typeof options?.cacheDir === 'string' && options.cacheDir.trim() !== '') {
    return path.resolve(options.cacheDir);
  }
  return path.join(cacheDirectory(env), LVGL_CACHE_SUBDIR);
}

/** Maximum number of cached `lvgl.lib` entries (`LVGLUI_LVGL_CACHE_MAX_ENTRIES` override). */
export function maxCacheEntries(env = process.env, options = {}) {
  if (Number.isInteger(options?.maxEntries) && options.maxEntries > 0) {
    return options.maxEntries;
  }
  const raw = env?.LVGLUI_LVGL_CACHE_MAX_ENTRIES;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_ENTRIES;
}

/** Maximum total bytes retained by the cache. */
export function maxCacheBytes(env = process.env, options = {}) {
  if (Number.isFinite(options?.maxBytes) && options.maxBytes > 0) {
    return options.maxBytes;
  }
  const raw = env?.LVGLUI_LVGL_CACHE_MAX_BYTES;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_BYTES;
}

function getEnvValue(envObj, key) {
  if (!isPlainObject(envObj)) return '';
  if (typeof envObj[key] === 'string') return envObj[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(envObj)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v;
  }
  return '';
}

/**
 * Resolve `cl.exe` from an explicit path or from `PATH` in `compilerEnv` / `env`.
 * Returns null when `cl.exe` cannot be found on disk.
 */
export function resolveClPath(options = {}) {
  const existsSync = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
  if (typeof options.clPath === 'string' && options.clPath.trim() !== '') {
    const candidate = path.resolve(options.clPath);
    try {
      return existsSync(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }
  const pathValue = getEnvValue(options.compilerEnv, 'PATH') || getEnvValue(options.env, 'PATH');
  if (!pathValue) return null;
  const sep = ';';
  const exe = 'cl.exe';
  for (const rawEntry of pathValue.split(sep)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    try {
      if (existsSync(candidate)) return path.resolve(candidate);
    } catch {
      // Unreadable PATH entry: keep scanning.
    }
  }
  return null;
}

/**
 * Digest the CMake instructions that affect the compiled `lvgl` static library
 * (FreeType discovery block + `lvgl` target flags/definitions). Falls back to
 * hashing the full `CMakeLists.txt` when the section markers are absent.
 */
export function lvglCmakeDigest(toolDir) {
  const cmakePath = path.join(path.resolve(String(toolDir)), 'CMakeLists.txt');
  const content = fs.readFileSync(cmakePath, 'utf8').replace(/\r\n/g, '\n');

  const parts = [];
  const ftStart = content.indexOf(FREETYPE_START);
  if (ftStart >= 0) {
    const ftEnd = content.indexOf('\nendif()', ftStart);
    if (ftEnd >= 0) parts.push(content.slice(ftStart, ftEnd + '\nendif()'.length));
  }
  const lvglStart = content.indexOf(LVGL_SECTION_START);
  const lvglEnd = content.indexOf(LVGL_SECTION_END);
  if (lvglStart >= 0 && lvglEnd > lvglStart) {
    parts.push(content.slice(lvglStart, lvglEnd));
  }

  const cStdMatch = content.match(/^set\(CMAKE_C_STANDARD\s+[^\n)]+\)/m);
  if (cStdMatch) parts.push(cStdMatch[0]);

  return sha256Text(parts.length > 0 ? parts.join('\n---\n') : content);
}

function freetypeFingerprint(freetype, freetypeDir) {
  if (!freetype) return { enabled: false, dir: '', fingerprint: '' };
  const dir = typeof freetypeDir === 'string' && freetypeDir.trim() !== ''
    ? path.resolve(freetypeDir)
    : '';
  if (!dir) return { enabled: true, dir: '', fingerprint: 'system' };

  const includeDir = path.join(dir, 'include');
  try {
    const st = fs.statSync(includeDir);
    if (st.isDirectory()) {
      const entries = [];
      walkFiles(includeDir, 'include', HEADER_EXTS, entries);
      const hashed = hashFileList(entries);
      return {
        enabled: true,
        dir: normalizePath(dir),
        fingerprint: sha256Text(`include:${hashed.count}:${hashed.hash}`),
      };
    }
  } catch {
    // Fall through to directory-level stat.
  }

  try {
    const st = fs.statSync(dir);
    return {
      enabled: true,
      dir: normalizePath(dir),
      fingerprint: sha256Text(`dir:${st.size}:${st.mtimeMs}`),
    };
  } catch {
    return { enabled: true, dir: normalizePath(dir), fingerprint: 'missing' };
  }
}

/**
 * Compute the strong SHA-256 cache key for a precompiled `lvgl.lib`.
 *
 * Returns `null` when any required input (LVGL sources, `lv_conf.h`, `cl.exe`,
 * or `CMakeLists.txt`) cannot be read or verified, so callers never alias two
 * different builds under an incomplete key.
 *
 * @param {object} inputs
 * @param {string} inputs.lvglDir
 * @param {string} inputs.lvConfPath
 * @param {string} inputs.toolDir
 * @param {string} [inputs.toolchainKind='msvc']
 * @param {string} [inputs.cc]
 * @param {string} [inputs.ccVersion]
 * @param {string} [inputs.vcvars]
 * @param {string} [inputs.buildType='Release']
 * @param {string} [inputs.arch='x64']
 * @param {boolean} [inputs.freetype=false]
 * @param {string} [inputs.freetypeDir='']
 * @param {object} [options]
 * @param {object} [options.env]
 * @param {object} [options.compilerEnv]
 * @param {string} [options.clPath]
 * @param {Function} [options.statSync]
 * @param {Function} [options.existsSync]
 * @returns {{key: string, payload: object} | null}
 */
export function computeLvglCacheKey(inputs, options = {}) {
  if (!isPlainObject(inputs)) return null;
  const lvglDir = typeof inputs.lvglDir === 'string' && inputs.lvglDir.trim() !== ''
    ? path.resolve(inputs.lvglDir)
    : '';
  const lvConfPath = typeof inputs.lvConfPath === 'string' && inputs.lvConfPath.trim() !== ''
    ? path.resolve(inputs.lvConfPath)
    : '';
  const toolDir = typeof inputs.toolDir === 'string' && inputs.toolDir.trim() !== ''
    ? path.resolve(inputs.toolDir)
    : '';
  if (!lvglDir || !lvConfPath || !toolDir) return null;

  const statSync = typeof options.statSync === 'function' ? options.statSync : fs.statSync;
  const env = isPlainObject(options.env) ? options.env : process.env;
  const compilerEnv = isPlainObject(options.compilerEnv) ? options.compilerEnv : env;

  const rawKind = text(inputs.toolchainKind).trim().toLowerCase();
  const toolchainKind = rawKind !== ''
    ? rawKind
    : (text(inputs.cc).trim() !== '' ? 'gcc' : 'msvc');

  let compilerInfo;
  if (toolchainKind === 'msvc') {
    const clPath = resolveClPath({ ...options, env, compilerEnv });
    if (!clPath) return null;
    const clStat = statFileOrNull(clPath, statSync);
    if (!clStat) return null;

    const vcvarsPath = typeof inputs.vcvars === 'string' && inputs.vcvars.trim() !== ''
      ? path.resolve(inputs.vcvars)
      : '';
    const vcvarsStat = vcvarsPath ? statFileOrNull(vcvarsPath, statSync) : null;

    compilerInfo = {
      toolchainKind: 'msvc',
      clPath: normalizePath(clPath),
      clSize: clStat.size,
      clMtimeMs: clStat.mtimeMs,
      vcvarsPath: vcvarsStat ? normalizeOptionalPath(vcvarsPath) : '',
      vcvarsSize: vcvarsStat?.size ?? 0,
      vcvarsMtimeMs: vcvarsStat?.mtimeMs ?? 0,
    };
  } else {
    const ccPath = typeof inputs.cc === 'string' && inputs.cc.trim() !== ''
      ? path.resolve(inputs.cc)
      : '';
    if (!ccPath) return null;
    const ccStat = statFileOrNull(ccPath, statSync);
    if (!ccStat) return null;

    compilerInfo = {
      toolchainKind,
      ccPath: normalizePath(ccPath),
      ccSize: ccStat.size,
      ccMtimeMs: ccStat.mtimeMs,
      ccVersion: text(inputs.ccVersion).trim(),
    };
  }

  let lvglInfo;
  let lvConfSha256;
  let cmakeDigest;
  let ftInfo;
  try {
    lvglInfo = hashLvglSourcesContent(lvglDir);
    lvConfSha256 = createHash('sha256').update(fs.readFileSync(lvConfPath)).digest('hex');
    cmakeDigest = lvglCmakeDigest(toolDir);
    ftInfo = freetypeFingerprint(Boolean(inputs.freetype), inputs.freetypeDir);
  } catch {
    return null;
  }

  const buildType = text(inputs.buildType) || 'Release';
  const arch = text(inputs.arch) || 'x64';
  const cflags = getEnvValue(compilerEnv, 'CFLAGS');

  const payload = {
    schema: LVGL_CACHE_SCHEMA,
    recipe: LVGL_CACHE_RECIPE,
    lvglSourcesHash: lvglInfo.hash,
    lvglSourcesCount: lvglInfo.count,
    lvConfSha256,
    compiler: {
      ...compilerInfo,
      arch,
      buildType,
      platform: process.platform,
      cflags,
    },
    features: ftInfo,
    cmakeLvglDigest: cmakeDigest,
  };

  const key = sha256Text(JSON.stringify(payload));
  return { key, payload };
}

function sanitizeLibName(value) {
  return value === 'liblvgl.a' || value === 'lvgl.lib' ? value : null;
}

function resolveLibName(meta, sourceLibPath) {
  const fromMeta = sanitizeLibName(meta?.libName);
  if (fromMeta) return fromMeta;
  const kind = text(meta?.toolchainKind).trim().toLowerCase();
  if (kind === 'gcc' || kind === 'clang' || kind === 'zig') return 'liblvgl.a';
  if (typeof sourceLibPath === 'string' && path.basename(sourceLibPath).toLowerCase() === 'liblvgl.a') {
    return 'liblvgl.a';
  }
  return 'lvgl.lib';
}

function entryPaths(cacheRoot, key, libName = 'lvgl.lib') {
  const entryDir = path.join(cacheRoot, key);
  const safeName = sanitizeLibName(libName) ?? 'lvgl.lib';
  return {
    entryDir,
    libName: safeName,
    libPath: path.join(entryDir, safeName),
    manifestPath: path.join(entryDir, 'manifest.json'),
  };
}

function isValidManifest(manifest, key) {
  if (!isPlainObject(manifest)) return false;
  if (manifest.schema !== LVGL_CACHE_SCHEMA) return false;
  if (manifest.key !== key) return false;
  if (typeof manifest.sha256 !== 'string' || !KEY_RE.test(manifest.sha256)) return false;
  if (!Number.isInteger(manifest.size) || manifest.size <= 0) return false;
  if (!Number.isFinite(manifest.createdAt) || manifest.createdAt <= 0) return false;
  if (!Number.isFinite(manifest.lastUsedAt) || manifest.lastUsedAt <= 0) return false;
  return true;
}

function removeEntrySafe(entryDir) {
  try {
    fs.rmSync(entryDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

function writeManifestAtomic(manifestPath, manifest) {
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${manifestPath}.tmp.${suffix}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, manifestPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Create a stable project-local reference to a cached LVGL static library
 * inside `buildDir` (`<buildDir>/.lvgl-prebuilt.<ext>`), so LRU eviction of
 * the global cache by another project never breaks an active `build.ninja` or
 * `preview.exe`. Prefers a same-volume hardlink and falls back to copying into
 * a temp file followed by atomic rename.
 */
export function materializeLvglCacheLib(sourceLibPath, buildDir, options = {}) {
  const src = path.resolve(String(sourceLibPath));
  const targetDir = path.resolve(String(buildDir));
  const rawExt = path.extname(src).toLowerCase();
  const ext = rawExt === '.a' || rawExt === '.lib' ? rawExt : '.lib';
  const dest = path.join(targetDir, `.lvgl-prebuilt${ext}`);

  let srcStat;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    srcStat = fs.statSync(src);
  } catch (e) {
    return { ok: false, path: null, method: 'stat', reason: e.message };
  }

  try {
    const dstStat = fs.statSync(dest);
    if (dstStat.isFile()) {
      if (srcStat.ino !== 0 && dstStat.dev === srcStat.dev && dstStat.ino === srcStat.ino) {
        return { ok: true, path: dest, method: 'hardlink-reused' };
      }
      const expectedSize = Number.isInteger(options.expectedSize) ? options.expectedSize : srcStat.size;
      const expectedSha = typeof options.expectedSha256 === 'string' ? options.expectedSha256 : '';
      if (expectedSha && dstStat.size === expectedSize) {
        try {
          if (sha256File(dest).sha256 === expectedSha) {
            return { ok: true, path: dest, method: 'copy-reused' };
          }
        } catch {
          // Proceed to refresh dest below.
        }
      }
    }
  } catch {
    // dest does not exist yet.
  }

  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = path.join(targetDir, `.lvgl-prebuilt${ext}.tmp.${suffix}`);
  let method = 'hardlink';
  try {
    try {
      fs.linkSync(src, tmp);
    } catch {
      method = 'copy';
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      fs.copyFileSync(src, tmp);
    }
    fs.renameSync(tmp, dest);
    return { ok: true, path: dest, method };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    return { ok: false, path: null, method, reason: e.message };
  }
}

/**
 * Look up and strictly verify a cached `lvgl.lib` entry.
 *
 * Returns null on miss, disabled cache, or corrupt entry (after removing the
 * corrupt entry directory). On hit, refreshes `lastUsedAt` best-effort.
 */
export function lookupLvglCache(key, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  if (options.noCache === true || cacheDisabled(env)) return null;
  if (typeof key !== 'string' || !KEY_RE.test(key)) return null;

  const cacheRoot = lvglCacheDirectory(env, options);
  const { entryDir, manifestPath } = entryPaths(cacheRoot, key);
  if (!fs.existsSync(entryDir)) return null;

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    removeEntrySafe(entryDir);
    return null;
  }
  if (!isValidManifest(manifest, key)) {
    removeEntrySafe(entryDir);
    return null;
  }
  const { libPath } = entryPaths(cacheRoot, key, manifest.libName);

  let st;
  try {
    st = fs.statSync(libPath);
  } catch {
    removeEntrySafe(entryDir);
    return null;
  }
  if (!st.isFile() || st.size !== manifest.size) {
    removeEntrySafe(entryDir);
    return null;
  }

  let actual;
  try {
    actual = sha256File(libPath);
  } catch {
    removeEntrySafe(entryDir);
    return null;
  }
  if (actual.size !== manifest.size || actual.sha256 !== manifest.sha256) {
    removeEntrySafe(entryDir);
    return null;
  }

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const updated = { ...manifest, lastUsedAt: now };
  try {
    writeManifestAtomic(manifestPath, updated);
  } catch (e) {
    // Concurrent access (EBUSY/EPERM/ENOENT/EACCES) on lastUsedAt update must
    // never turn a valid cache hit into a miss or break a build.
    const code = e?.code;
    if (code === 'EBUSY' || code === 'EPERM' || code === 'ENOENT' || code === 'EACCES') {
      // swallow transient lock race
    }
  }

  return {
    key,
    entryDir,
    libPath,
    manifestPath,
    manifest: updated,
  };
}

/**
 * Remove a cached `lvgl.lib` entry (used when a hit fails to build/link).
 */
export function invalidateLvglCache(key, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  if (typeof key !== 'string' || !KEY_RE.test(key)) return false;
  const cacheRoot = lvglCacheDirectory(env, options);
  const { entryDir } = entryPaths(cacheRoot, key);
  try {
    if (!fs.existsSync(entryDir)) return false;
    fs.rmSync(entryDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Evict oldest entries (by `lastUsedAt`) until entry count and total byte
 * size stay within limits. Caller should hold the cache directory lock.
 */
export function pruneLvglCache(cacheRoot, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  const maxEntries = maxCacheEntries(env, options);
  const maxBytes = maxCacheBytes(env, options);
  const keepKey = typeof options.keepKey === 'string' && KEY_RE.test(options.keepKey)
    ? options.keepKey
    : null;
  const evicted = [];

  let dirents;
  try {
    dirents = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return evicted;
  }

  const valid = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || !KEY_RE.test(dirent.name)) continue;
    const { entryDir, manifestPath } = entryPaths(cacheRoot, dirent.name);
    let manifest;
    let st;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const { libPath } = entryPaths(cacheRoot, dirent.name, manifest.libName);
      st = fs.statSync(libPath);
    } catch {
      if (dirent.name !== keepKey) {
        removeEntrySafe(entryDir);
        evicted.push(dirent.name);
      }
      continue;
    }
    if (!isValidManifest(manifest, dirent.name) || !st.isFile() || st.size !== manifest.size) {
      if (dirent.name !== keepKey) {
        removeEntrySafe(entryDir);
        evicted.push(dirent.name);
      }
      continue;
    }
    valid.push({
      key: dirent.name,
      dir: entryDir,
      size: st.size,
      lastUsedAt: manifest.lastUsedAt,
      createdAt: manifest.createdAt,
    });
  }

  valid.sort((a, b) => {
    if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  let totalBytes = valid.reduce((sum, entry) => sum + entry.size, 0);
  let remaining = valid.length;

  for (const entry of valid) {
    if (remaining <= maxEntries && totalBytes <= maxBytes) break;
    if (entry.key === keepKey) continue;
    removeEntrySafe(entry.dir);
    evicted.push(entry.key);
    remaining -= 1;
    totalBytes -= entry.size;
  }

  return evicted;
}

/**
 * Atomically publish a compiled `lvgl.lib` into the shared cache under lock
 * and run LRU eviction. Manifest is renamed last so readers never observe a
 * partially written entry.
 */
export function storeLvglCache(key, sourceLibPath, meta = {}, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  if (options.noCache === true || cacheDisabled(env)) {
    return { ok: false, reason: 'disabled' };
  }
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    return { ok: false, reason: 'invalid-key' };
  }
  if (typeof sourceLibPath !== 'string' || sourceLibPath.trim() === '') {
    return { ok: false, reason: 'missing-source' };
  }
  const sourceStat = statFileOrNull(sourceLibPath);
  if (!sourceStat || sourceStat.size <= 0) {
    return { ok: false, reason: 'invalid-source' };
  }

  const cacheRoot = lvglCacheDirectory(env, options);
  let lock;
  try {
    lock = acquireBuildLock(cacheRoot, {
      timeoutMs: Number.isFinite(options.lockTimeoutMs) ? options.lockTimeoutMs : DEFAULT_LOCK_TIMEOUT_MS,
      purpose: 'lvgl-cache',
    });
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  if (!lock.ok) {
    return { ok: false, reason: 'busy' };
  }

  const libName = resolveLibName(meta, sourceLibPath);
  const { entryDir, libPath, manifestPath } = entryPaths(cacheRoot, key, libName);
  const libTmp = path.join(entryDir, `${libName}.tmp.${process.pid}`);
  const manifestTmp = path.join(entryDir, `manifest.json.tmp.${process.pid}`);

  try {
    fs.mkdirSync(entryDir, { recursive: true });
    fs.copyFileSync(sourceLibPath, libTmp);
    const { sha256, size } = sha256File(libTmp);
    if (size <= 0) {
      throw new Error(`copied ${libName} is empty`);
    }

    fs.renameSync(libTmp, libPath);

    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const manifest = {
      schema: LVGL_CACHE_SCHEMA,
      key,
      libName,
      toolchainKind: text(meta?.toolchainKind).trim().toLowerCase() || (libName === 'liblvgl.a' ? 'gcc' : 'msvc'),
      sha256,
      size,
      createdAt: now,
      lastUsedAt: now,
      lvglVersion: formatLvglVersion(meta?.lvglVersion),
    };
    fs.writeFileSync(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.renameSync(manifestTmp, manifestPath);

    const evicted = pruneLvglCache(cacheRoot, { ...options, env, keepKey: key });
    return {
      ok: true,
      key,
      entryDir,
      libPath,
      manifestPath,
      size,
      sha256,
      manifest,
      evicted,
    };
  } catch (e) {
    try { fs.unlinkSync(libTmp); } catch { /* ignore */ }
    try { fs.unlinkSync(manifestTmp); } catch { /* ignore */ }
    return { ok: false, reason: e.message };
  } finally {
    lock.release();
  }
}
