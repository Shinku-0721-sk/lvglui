// Build fingerprints and stamps for the hot path:
//
// - `.configure-stamp.json` records that `cmake configure` succeeded for a
//   given lvglui.cmake content, CMakeLists.txt stat, UI source list and
//   toolchain, so a warm build can skip the ~0.4s redundant configure.
// - `.build-stamp.json` is a conservative Fast Skip fingerprint written after
//   a successful `shot` build. `render` skips buildHost only when every listed
//   input matches and every source file is older than the previous build start.
//
// The module is dependency-free (no build.mjs import) so there is no import
// cycle; callers pass the rendered lvglui.cmake text.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { LAUNCHER_SOURCES } from './hostsources.mjs';
import { resolveHostPath, shotExeName, windowsAsciiPath } from './platform.mjs';

export const CMAKE_BUILD_TYPE = 'Release';
export const BUILD_STAMP_FILE = '.build-stamp.json';
export const CONFIGURE_STAMP_FILE = '.configure-stamp.json';
export const STAMP_VERSION = 1;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Text(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizePath(value, platform = process.platform) {
  const resolved = windowsAsciiPath(resolveHostPath(value), platform);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeOptionalPath(value, platform = process.platform) {
  return typeof value === 'string' && value.trim() !== '' ? normalizePath(value, platform) : '';
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw e;
  }
}

export function walkFiles(dir, prefix, exts, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      walkFiles(full, rel, exts, out);
    } else if (entry.isFile()) {
      if (exts && !exts.has(path.extname(entry.name).toLowerCase())) continue;
      const st = fs.statSync(full);
      if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) {
        throw new Error(`invalid stat for ${full}`);
      }
      out.push({ rel, full, size: st.size, mtimeMs: st.mtimeMs });
    } else if (entry.isSymbolicLink()) {
      // A symlinked input can change target without its own stat changing;
      // treat the whole tree as unverifiable so the caller rebuilds.
      throw new Error(`unsupported symlink in build inputs: ${full}`);
    }
  }
}

export function hashFileList(entries) {
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.rel);
    hash.update('\0');
    hash.update(String(entry.size));
    hash.update('\0');
    hash.update(String(entry.mtimeMs));
    hash.update('\n');
  }
  return { hash: hash.digest('hex'), count: sorted.length };
}

function validStat(st) {
  return st && st.isFile()
    && Number.isFinite(st.mtimeMs) && st.mtimeMs > 0
    && Number.isFinite(st.size) && st.size >= 0;
}

function statFileStrict(file) {
  const st = fs.statSync(file);
  if (!validStat(st)) throw new Error(`invalid stat for ${file}`);
  return { size: st.size, mtimeMs: st.mtimeMs };
}

function statFileOptional(file, required) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT' && !required) return null;
    throw e;
  }
  if (!validStat(st)) throw new Error(`invalid stat for ${file}`);
  return { size: st.size, mtimeMs: st.mtimeMs };
}

// Path list hash used by the configure stamp: the exact `ctx.sources` list so
// adding or removing a `.c` file always forces a fresh CMake configure.
export function uiSourcesListHash(ctx) {
  let list = null;
  if (Array.isArray(ctx?.sources)) {
    list = ctx.sources.map((entry) => normalizePath(String(entry))).sort();
  } else if (typeof ctx?.uiDir === 'string' && ctx.uiDir !== '') {
    // Fallback for callers that never loaded a context: scan the UI dir.
    try {
      const entries = [];
      walkFiles(path.resolve(ctx.uiDir), '', new Set(['.c']), entries);
      list = entries.map((entry) => entry.rel).sort();
    } catch {
      list = [];
    }
  } else {
    list = [];
  }
  return sha256Text(list.join('\n'));
}

function compilerStat(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return null;
  try {
    const st = fs.statSync(filePath);
    if (!validStat(st)) return null;
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function toolchainKey(values, env = process.env) {
  const kind = typeof values?.toolchainKind === 'string' && values.toolchainKind !== ''
    ? values.toolchainKind
    : (typeof values?.kind === 'string' && values.kind !== '' ? values.kind : '');
  const ccPath = normalizeOptionalPath(values?.cc);
  const vcvarsPath = normalizeOptionalPath(values?.vcvars);
  return sha256Text(JSON.stringify({
    kind,
    cc: ccPath,
    ccStat: compilerStat(values?.cc),
    ar: normalizeOptionalPath(values?.ar),
    vcvars: vcvarsPath,
    vcvarsStat: compilerStat(values?.vcvars),
    cmake: normalizeOptionalPath(values?.cmake),
    ninja: normalizeOptionalPath(values?.ninja),
    cflags: typeof env?.CFLAGS === 'string' ? env.CFLAGS : '',
    buildType: CMAKE_BUILD_TYPE,
  }));
}

/**
 * Expected `.configure-stamp.json` content for the current build inputs.
 * Returns null when toolDir/CMakeLists.txt cannot be statted (configure needed).
 */
export function computeConfigureStamp(values, ctx, cacheText) {
  if (!values || typeof values.toolDir !== 'string' || values.toolDir === '') return null;
  let cmakeLists;
  try {
    cmakeLists = statFileStrict(path.join(path.resolve(values.toolDir), 'CMakeLists.txt'));
  } catch {
    return null;
  }
  return {
    version: STAMP_VERSION,
    lvgluiCmakeSha256: sha256Text(cacheText),
    cmakeListsMtime: cmakeLists.mtimeMs,
    cmakeListsSize: cmakeLists.size,
    uiSourcesHash: uiSourcesListHash(ctx),
    toolchainKey: toolchainKey(values),
  };
}

export function configureStampPath(buildDir) {
  return path.join(path.resolve(buildDir), CONFIGURE_STAMP_FILE);
}

export function readConfigureStamp(buildDir) {
  try {
    const data = JSON.parse(fs.readFileSync(configureStampPath(buildDir), 'utf8'));
    return isPlainObject(data) ? data : null;
  } catch {
    return null;
  }
}

export function configureStampMatches(buildDir, expected) {
  if (!isPlainObject(expected)) return false;
  const stamp = readConfigureStamp(buildDir);
  if (!stamp || stamp.version !== STAMP_VERSION) return false;
  for (const key of ['lvgluiCmakeSha256', 'cmakeListsMtime', 'cmakeListsSize', 'uiSourcesHash', 'toolchainKey']) {
    if (stamp[key] !== expected[key]) return false;
  }
  return true;
}

export function writeConfigureStamp(buildDir, stamp) {
  writeFileAtomic(configureStampPath(buildDir), `${JSON.stringify(stamp, null, 2)}\n`);
}

/**
 * Deterministic fingerprint of an LVGL source tree: `src/`, optional
 * `include/`, and root `lv_version.h`/`lvgl.h` (relative path + size +
 * mtimeMs). Shared by Fast Skip (`buildstamp.mjs`) and the precompiled
 * `lvgl.lib` cache (`lvglcache.mjs`).
 */
export function hashLvglSources(lvglDir, options = {}) {
  const root = path.resolve(String(lvglDir));
  const guardFiles = Array.isArray(options.guardFiles) ? options.guardFiles : null;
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
      lvglEntries.push({ rel: extra, full, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  if (guardFiles) {
    for (const entry of lvglEntries) guardFiles.push({ file: entry.full, mtimeMs: entry.mtimeMs });
  }
  const lvgl = hashFileList(lvglEntries);
  return {
    hash: sha256Text(`${includeState}\n${lvgl.hash}`),
    count: lvglEntries.length,
    includeState,
  };
}

/**
 * Collect every input of the Fast Skip fingerprint plus the source files whose
 * mtime must stay strictly older than the previous build's start timestamp.
 * Throws on any missing/unreadable input; callers treat that as "not fresh".
 */
export function collectBuildFingerprint(ctx, buildCtx, options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const root = path.resolve(String(ctx.root));
  const buildDir = path.resolve(String(ctx.buildDir ?? buildCtx?.buildDir ?? ''));
  const uiDir = path.resolve(String(ctx.uiDir));
  if (typeof ctx.lvgl?.dir !== 'string' || ctx.lvgl.dir === '') {
    throw new Error('ctx.lvgl.dir is required');
  }
  const lvglDir = path.resolve(ctx.lvgl.dir);
  const toolDir = typeof ctx.toolDir === 'string' && ctx.toolDir !== ''
    ? path.resolve(ctx.toolDir)
    : path.resolve(String(buildCtx?.toolDir ?? ''));
  if (typeof options.cacheText !== 'string') throw new Error('cacheText is required');

  const guardFiles = [];

  // 1. UI sources: every .c/.h under uiDir (relative path + size + mtimeMs).
  const uiEntries = [];
  walkFiles(uiDir, '', new Set(['.c', '.h']), uiEntries);
  for (const entry of uiEntries) guardFiles.push({ file: entry.full, mtimeMs: entry.mtimeMs });
  const ui = hashFileList(uiEntries);

  // 2. ui_port headers (portInclude), when the project has one.
  const portEntries = [];
  if (typeof ctx.portInclude === 'string' && ctx.portInclude.trim() !== '') {
    walkFiles(path.resolve(ctx.portInclude), '', new Set(['.h']), portEntries);
    for (const entry of portEntries) guardFiles.push({ file: entry.full, mtimeMs: entry.mtimeMs });
  }
  const port = hashFileList(portEntries);

  // 3. lv_conf.h content hash (derived, so content instead of mtime).
  const lvConfPath = typeof ctx.lvConfPath === 'string' && ctx.lvConfPath !== ''
    ? path.resolve(ctx.lvConfPath)
    : path.join(buildDir, 'lv_conf.h');
  const lvConfSha256 = sha256Bytes(fs.readFileSync(lvConfPath));

  // 4. lvglui.cmake target content (and the on-disk file must match it).
  const lvgluiCmakeSha256 = sha256Text(options.cacheText);
  if (typeof options.cacheScriptPath === 'string' && options.cacheScriptPath !== '') {
    const actual = fs.readFileSync(path.resolve(options.cacheScriptPath));
    if (sha256Bytes(actual) !== lvgluiCmakeSha256) {
      throw new Error('lvglui.cmake does not match the expected content');
    }
  }

  // 5. lvglui.json and sdkconfig (optional files: null when absent).
  const configPath = typeof ctx.configFile === 'string' && ctx.configFile !== ''
    ? path.resolve(ctx.configFile)
    : path.join(root, 'lvglui.json');
  const configStat = statFileOptional(configPath, typeof ctx.configFile === 'string' && ctx.configFile !== '');
  if (configStat) guardFiles.push({ file: configPath, mtimeMs: configStat.mtimeMs });

  const sdkRequired = typeof ctx.sdkconfig === 'string' && ctx.sdkconfig !== '';
  const sdkPath = sdkRequired ? path.resolve(ctx.sdkconfig) : path.join(root, 'sdkconfig');
  const sdkStat = statFileOptional(sdkPath, sdkRequired);
  if (sdkStat) guardFiles.push({ file: sdkPath, mtimeMs: sdkStat.mtimeMs });

  // 6. Tool-side sources (CMakeLists.txt + host/*).
  const hostEntries = [];
  for (const rel of LAUNCHER_SOURCES) {
    const full = path.join(toolDir, rel);
    const st = statFileStrict(full);
    hostEntries.push({ rel, full, size: st.size, mtimeMs: st.mtimeMs });
    guardFiles.push({ file: full, mtimeMs: st.mtimeMs });
  }
  const host = hashFileList(hostEntries);

  // 7. LVGL tree: path + version headers + every file under src/ and include/.
  const lvgl = hashLvglSources(lvglDir, { guardFiles });
  const lvglSourcesHash = lvgl.hash;

  // 8. Optional precompiled lvgl.lib referenced by lvglui.cmake.
  let prebuiltLvgl = null;
  if (typeof options.prebuiltLvgl === 'string' && options.prebuiltLvgl.trim() !== '') {
    const resolvedPrebuilt = resolveHostPath(options.prebuiltLvgl);
    const st = statFileStrict(resolvedPrebuilt);
    prebuiltLvgl = { path: normalizePath(resolvedPrebuilt, platform), size: st.size, mtimeMs: st.mtimeMs };
    guardFiles.push({ file: resolvedPrebuilt, mtimeMs: st.mtimeMs });
  }

  // 9. Resolved toolchain paths + binary stats + kind + CFLAGS + CMAKE_BUILD_TYPE.
  const env = isPlainObject(options.env) ? options.env : process.env;
  const toolchain = {
    kind: typeof buildCtx?.toolchain?.kind === 'string' ? buildCtx.toolchain.kind : '',
    cc: normalizeOptionalPath(buildCtx?.toolchain?.cc, platform),
    ccStat: compilerStat(buildCtx?.toolchain?.cc),
    ar: normalizeOptionalPath(buildCtx?.toolchain?.ar, platform),
    vcvars: normalizeOptionalPath(buildCtx?.toolchain?.vcvars, platform),
    vcvarsStat: compilerStat(buildCtx?.toolchain?.vcvars),
    cmake: normalizeOptionalPath(buildCtx?.toolchain?.cmake, platform),
    ninja: normalizeOptionalPath(buildCtx?.toolchain?.ninja, platform),
    cflags: typeof env.CFLAGS === 'string' ? env.CFLAGS : '',
    buildType: CMAKE_BUILD_TYPE,
  };

  const fingerprint = {
    uiSourcesHash: ui.hash,
    uiSourcesCount: ui.count,
    portIncludeHash: port.hash,
    portIncludeCount: port.count,
    lvConfSha256,
    lvgluiCmakeSha256,
    config: { lvgluiJson: configStat, sdkconfig: sdkStat },
    hostSourcesHash: host.hash,
    lvglDir: normalizePath(lvglDir, platform),
    lvglSourcesHash,
    lvglSourcesCount: lvgl.count,
    prebuiltLvgl,
    toolchain,
  };
  return { fingerprint, files: guardFiles };
}

export function buildStampPath(buildDir) {
  return path.join(path.resolve(buildDir), BUILD_STAMP_FILE);
}

/**
 * Write `.build-stamp.json` after a successful build of the `shot` target.
 * `startMs` is the timestamp taken before configure/compile started.
 */
export function writeBuildStamp(ctx, buildCtx, startMs, options = {}) {
  const buildDir = path.resolve(String(ctx.buildDir ?? buildCtx?.buildDir ?? ''));
  const collected = collectBuildFingerprint(ctx, buildCtx, options);
  const shot = statFileStrict(path.join(buildDir, shotExeName(options.platform)));
  const stamp = {
    version: STAMP_VERSION,
    buildStartedAt: startMs,
    fingerprint: collected.fingerprint,
    shot,
    builtAt: Date.now(),
  };
  writeFileAtomic(buildStampPath(buildDir), `${JSON.stringify(stamp, null, 2)}\n`);
  return stamp;
}

/**
 * Conservative Fast Skip check. Returns true only when the stamp matches every
 * tracked input, shot.exe matches the recorded stat, every source file is
 * strictly older than the recorded build start, and nothing failed to stat.
 * Any error or ambiguity returns false (caller runs a normal build).
 */
export function isBuildFresh(ctx, buildCtx, options = {}) {
  try {
    const buildDir = path.resolve(String(ctx.buildDir ?? buildCtx?.buildDir ?? ''));
    const raw = fs.readFileSync(buildStampPath(buildDir), 'utf8');
    const stamp = JSON.parse(raw);
    if (!isPlainObject(stamp) || stamp.version !== STAMP_VERSION) return false;
    if (!Number.isFinite(stamp.buildStartedAt) || stamp.buildStartedAt <= 0) return false;
    if (!isPlainObject(stamp.fingerprint) || !isPlainObject(stamp.shot)) return false;

    const shotStat = statFileStrict(path.join(buildDir, shotExeName(options.platform)));
    if (stamp.shot.size !== shotStat.size || stamp.shot.mtimeMs !== shotStat.mtimeMs) return false;

    const collected = collectBuildFingerprint(ctx, buildCtx, options);
    if (JSON.stringify(collected.fingerprint) !== JSON.stringify(stamp.fingerprint)) return false;

    for (const entry of collected.files) {
      if (!Number.isFinite(entry.mtimeMs)) return false;
      if (entry.mtimeMs >= stamp.buildStartedAt) return false;
    }
    return true;
  } catch {
    return false;
  }
}
