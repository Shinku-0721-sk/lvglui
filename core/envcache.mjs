// User-level cache directory, vcvars64.bat environment snapshot cache and
// shared cache helpers (used by toolchain.mjs and build.mjs).
//
// The snapshot replays the MSVC environment once captured from vcvars64.bat so
// later builds can spawn cmake/ninja directly from Node without a cmd.exe
// wrapper or a 1.5s vcvars call. Any uncertainty (missing vcvars, corrupt or
// incomplete cache, cl.exe not resolvable from the cached PATH) is a cache
// miss and the caller falls back to the generated build.cmd.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cacheRootDir } from './platform.mjs';

export const ENV_CACHE_VERSION = 2;

const CAPTURE_TIMEOUT_MS = 120_000;
const CAPTURE_MAX_BUFFER = 16 * 1024 * 1024;

// Minimal clean environment passed to vcvars64.bat so caller secrets and
// build flags (OPENAI_API_KEY, GITHUB_TOKEN, AWS_*, HTTP_PROXY, CFLAGS, ...)
// never enter the capture process or land on disk.
const MINIMAL_BASE_KEYS = new Set([
  'systemroot',
  'windir',
  'comspec',
  'systemdrive',
  'programfiles',
  'programfiles(x86)',
  'programw6432',
  'commonprogramfiles',
  'commonprogramfiles(x86)',
  'commonprogramw6432',
  'localappdata',
  'appdata',
  'userprofile',
  'temp',
  'tmp',
  'pathext',
  'processor_architecture',
  'processor_architew6432',
  'number_of_processors',
  'os',
  'vslang',
]);

const TOOLCHAIN_EXACT_KEYS = new Set([
  'include',
  'lib',
  'libpath',
  'external_include',
  'devenvdir',
  'commandprompttype',
  'extensionsdkdir',
  'fsharpinstalldir',
  'htmlhelpdir',
  'netfxsdkdir',
  'platform',
  'universalcrtsdkdir',
  'visualstudioversion',
  'windowslibpath',
  'is_x64_arch',
  'path',
]);

const TOOLCHAIN_KEY_PREFIXES = [
  'vs',
  'vc',
  'windowssdk',
  'ucrt',
  'framework',
  '__dotnet_',
  '__vscmd_',
];

function isToolchainEnvKey(key) {
  if (typeof key !== 'string' || key === '') return false;
  const lower = key.toLowerCase();
  if (lower === '__vscmd_preinit_path') return false;
  if (TOOLCHAIN_EXACT_KEYS.has(lower)) return true;
  return TOOLCHAIN_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function getEnvValue(env, name) {
  if (!isPlainObject(env)) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string') return value;
  }
  return undefined;
}

function splitPathEntries(value) {
  return String(value ?? '')
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizePathEntry(entry) {
  const unquoted = entry.replace(/^"(.*)"$/, '$1').trim();
  return process.platform === 'win32'
    ? unquoted.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : unquoted.replace(/\/+$/, '');
}

function mergePathStrings(prefix, base) {
  const seen = new Set();
  const out = [];
  for (const entry of [...splitPathEntries(prefix), ...splitPathEntries(base)]) {
    const key = normalizePathEntry(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.join(';');
}

function computeAddedPathEntries(basePath, capturedPath) {
  const baseSet = new Set(splitPathEntries(basePath).map(normalizePathEntry).filter(Boolean));
  const seen = new Set();
  const added = [];
  for (const entry of splitPathEntries(capturedPath)) {
    const key = normalizePathEntry(entry);
    if (!key || baseSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    added.push(entry);
  }
  return added.join(';');
}

function buildMinimalVcvarsBaseEnv(env) {
  const out = {};
  if (isPlainObject(env)) {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== 'string') continue;
      if (MINIMAL_BASE_KEYS.has(key.toLowerCase())) out[key] = value;
    }
  }
  const sysRoot = getEnvValue(out, 'SystemRoot') || getEnvValue(out, 'WINDIR') || '';
  const pathCandidates = [];
  if (sysRoot !== '') {
    pathCandidates.push(
      path.win32.join(sysRoot, 'System32'),
      sysRoot,
      path.win32.join(sysRoot, 'System32', 'Wbem'),
      path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    );
  }
  pathCandidates.push(path.dirname(process.execPath));
  const seen = new Set();
  const deduped = [];
  for (const entry of pathCandidates) {
    const key = normalizePathEntry(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  out.PATH = deduped.join(';');
  return out;
}

function extractVcvarsDiff(baseEnv, capturedEnv) {
  const baseByLower = new Map();
  if (isPlainObject(baseEnv)) {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (typeof value === 'string') baseByLower.set(key.toLowerCase(), value);
    }
  }
  const diff = {};
  if (!isPlainObject(capturedEnv)) return diff;
  for (const [key, value] of Object.entries(capturedEnv)) {
    if (typeof value !== 'string') continue;
    const lower = key.toLowerCase();
    if (lower === 'path') {
      const added = computeAddedPathEntries(baseByLower.get('path') ?? '', value);
      if (added !== '') diff.PATH = added;
      continue;
    }
    if (!isToolchainEnvKey(key)) continue;
    if (baseByLower.has(lower) && baseByLower.get(lower) === value) continue;
    diff[key] = value;
  }
  return diff;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizedPath(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Directory holding user-level cache files. `LVGLUI_CACHE_DIR` overrides the
 * default so tests and isolated builds can point at a private directory.
 */
export function cacheDirectory(env = process.env, platform = process.platform, homeDir = undefined) {
  const override = typeof env?.LVGLUI_CACHE_DIR === 'string' ? env.LVGLUI_CACHE_DIR.trim() : '';
  if (override !== '') return path.resolve(override);
  if (platform === 'win32') {
    const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    if (localAppData !== '') return path.join(localAppData, 'lvglui', 'cache');
    return path.join(os.tmpdir(), 'lvglui-cache');
  }
  return path.posix.join(cacheRootDir(platform, env, homeDir), 'cache');
}

/** `LVGLUI_NO_CACHE=1` disables both memory and disk caches. */
export function cacheDisabled(env = process.env) {
  const raw = env?.LVGLUI_NO_CACHE;
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function isCacheDisabled(options) {
  if (options?.noCache === true) return true;
  return cacheDisabled(options?.env ?? process.env);
}

function statOrNull(vcvarsPath, statSync) {
  try {
    const st = statSync(vcvarsPath);
    if (!st || typeof st !== 'object') return null;
    if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) return null;
    return st;
  } catch {
    return null;
  }
}

/**
 * Strong invalidation key for a vcvars environment snapshot: vcvars path +
 * size + mtimeMs + architecture/platform + VSLANG. Returns null when the
 * vcvars file cannot be statted.
 */
export function vcvarsEnvKey(vcvarsPath, options = {}) {
  if (typeof vcvarsPath !== 'string' || vcvarsPath.trim() === '') return null;
  const env = isPlainObject(options.env) ? options.env : process.env;
  const statSync = typeof options.statSync === 'function' ? options.statSync : fs.statSync;
  const st = statOrNull(vcvarsPath, statSync);
  if (!st) return null;
  return sha256(JSON.stringify({
    version: ENV_CACHE_VERSION,
    vcvars: normalizedPath(vcvarsPath),
    size: st.size,
    mtimeMs: st.mtimeMs,
    arch: process.arch,
    platform: process.platform,
    vslang: text(env.VSLANG),
  }));
}

function envCacheFile(cacheDir, key) {
  return path.join(cacheDir, `vcvars-env-${key}.json`);
}

function sanitizeEnv(env) {
  const out = {};
  if (!isPlainObject(env)) return out;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && isToolchainEnvKey(key)) out[key] = value;
  }
  return out;
}

/**
 * Validate a captured environment map: PATH/INCLUDE/LIB must be non-empty
 * (matched case-insensitively) and `cl.exe` must resolve from the cached PATH.
 */
export function validateVcvarsEnv(env, options = {}) {
  if (!isPlainObject(env)) return { ok: false, reason: 'environment is not an object' };
  const existsSync = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
  for (const key of ['PATH', 'INCLUDE', 'LIB']) {
    const value = getEnvValue(env, key);
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, reason: `cached environment is missing ${key}` };
    }
  }
  const pathVal = getEnvValue(env, 'PATH');
  const dirs = pathVal.split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    try {
      if (existsSync(path.join(dir, 'cl.exe'))) return { ok: true };
    } catch {
      // Unreadable PATH entry: keep looking.
    }
  }
  return { ok: false, reason: 'cl.exe not found on the cached PATH' };
}

/** Read and validate a cached snapshot. Any problem returns null (a miss). */
export function loadCachedVcvarsEnv(vcvarsPath, options = {}) {
  if (isCacheDisabled(options)) return null;
  const env = isPlainObject(options.env) ? options.env : process.env;
  const cacheDir = typeof options.cacheDir === 'string' && options.cacheDir !== ''
    ? path.resolve(options.cacheDir)
    : cacheDirectory(env);
  const key = vcvarsEnvKey(vcvarsPath, options);
  if (key === null) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(envCacheFile(cacheDir, key), 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(data) || data.version !== ENV_CACHE_VERSION || data.key !== key) return null;
  if (!isPlainObject(data.env)) return null;
  const sanitized = sanitizeEnv(data.env);
  const valid = validateVcvarsEnv(sanitized, options);
  if (!valid.ok) return null;
  return { key, env: sanitized };
}

/** Persist a captured snapshot. Best effort; returns true when written. */
export function saveCachedVcvarsEnv(vcvarsPath, envMap, options = {}) {
  if (isCacheDisabled(options)) return false;
  const env = isPlainObject(options.env) ? options.env : process.env;
  const cacheDir = typeof options.cacheDir === 'string' && options.cacheDir !== ''
    ? path.resolve(options.cacheDir)
    : cacheDirectory(env);
  const key = vcvarsEnvKey(vcvarsPath, options);
  if (key === null) return false;
  const sanitized = sanitizeEnv(envMap);
  const valid = validateVcvarsEnv(sanitized, options);
  if (!valid.ok) return false;
  const file = envCacheFile(cacheDir, key);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({
      version: ENV_CACHE_VERSION,
      key,
      vcvars: path.resolve(String(vcvarsPath)),
      savedAt: new Date().toISOString(),
      env: sanitized,
    })}\n`);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    return false;
  }
}

/** Delete the cached snapshot for `vcvarsPath` (used after a stale-env fallback). */
export function invalidateVcvarsEnv(vcvarsPath, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  const cacheDir = typeof options.cacheDir === 'string' && options.cacheDir !== ''
    ? path.resolve(options.cacheDir)
    : cacheDirectory(env);
  const key = vcvarsEnvKey(vcvarsPath, options);
  if (key === null) return false;
  try {
    fs.rmSync(envCacheFile(cacheDir, key), { force: true });
    return true;
  } catch {
    return false;
  }
}

function cmdSafe(value) {
  const s = String(value);
  return !/["%\r\n]/.test(s);
}

/**
 * Capture the environment vcvars64.bat produces. vcvars output goes to the
 * scratch log (so probe noise never reaches a successful build's stderr) and
 * Node writes `JSON.stringify(process.env)` as UTF-8 on stdout, keeping
 * non-ASCII paths intact.
 *
 * @returns {{ok: boolean, env: object|null, error: string|null, vcvarsLog: string}}
 */
export function captureVcvarsEnv(vcvarsPath, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  const run = typeof options.run === 'function' ? options.run : spawnSync;
  const tmpDir = typeof options.tmpDir === 'string' && options.tmpDir !== ''
    ? path.resolve(options.tmpDir)
    : path.join(os.tmpdir(), `lvglui-vcvars-${process.pid}`);
  const vcvarsLog = path.join(tmpDir, 'vcvars.log');
  const fail = (error) => ({ ok: false, env: null, error, vcvarsLog });

  if (!cmdSafe(vcvarsPath) || !cmdSafe(vcvarsLog) || !cmdSafe(process.execPath)) {
    return fail('vcvars capture path contains characters cmd.exe cannot carry safely');
  }
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
  } catch (e) {
    return fail(`cannot create ${tmpDir}: ${e.message}`);
  }

  const minimalBaseEnv = buildMinimalVcvarsBaseEnv(env);
  if (getEnvValue(minimalBaseEnv, 'TEMP') === undefined) minimalBaseEnv.TEMP = tmpDir;
  if (getEnvValue(minimalBaseEnv, 'TMP') === undefined) minimalBaseEnv.TMP = tmpDir;

  const inner = `call "${path.win32.normalize(String(vcvarsPath))}" >nul 2> "${path.win32.normalize(vcvarsLog)}"`
    + ` && "${process.execPath}" -e "process.stdout.write(JSON.stringify(process.env))"`;
  const args = ['/d', '/s', '/c', `"${inner}"`];
  const runOptions = {
    encoding: 'utf8',
    maxBuffer: CAPTURE_MAX_BUFFER,
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: CAPTURE_TIMEOUT_MS,
    env: minimalBaseEnv,
  };

  let result;
  try {
    result = run('cmd.exe', args, runOptions) || null;
  } catch (e) {
    return fail(`vcvars capture failed: ${e.message}`);
  }
  if (!result || result.error) {
    return fail(`vcvars capture failed: ${result?.error?.message ?? 'spawn failed'}`);
  }
  if (result.status !== 0) {
    return fail(`vcvars64.bat capture exited ${result.status ?? '?'}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text(result.stdout));
  } catch (e) {
    return fail(`vcvars capture produced invalid JSON: ${e.message}`);
  }
  const diff = extractVcvarsDiff(minimalBaseEnv, parsed);
  const valid = validateVcvarsEnv(diff, options);
  if (!valid.ok) return fail(`vcvars capture invalid: ${valid.reason}`);
  return { ok: true, env: diff, error: null, vcvarsLog };
}

/**
 * Resolve the MSVC environment: a validated cache hit first, otherwise a fresh
 * capture persisted to the cache. Caching can be disabled with `noCache` or
 * `LVGLUI_NO_CACHE=1`, in which case capture runs every time and nothing is
 * read from or written to disk.
 *
 * @returns {{ok: boolean, env: object|null, cached: boolean, key: string|null, error: string|null}}
 */
export function resolveVcvarsEnv(vcvarsPath, options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env;
  const noCache = isCacheDisabled(options);
  const key = vcvarsEnvKey(vcvarsPath, options);
  if (key === null) {
    return { ok: false, env: null, cached: false, key: null, error: `vcvars64.bat not found: ${vcvarsPath}` };
  }
  if (!noCache) {
    const hit = loadCachedVcvarsEnv(vcvarsPath, options);
    if (hit) return { ok: true, env: hit.env, cached: true, key: hit.key, error: null };
  }
  const captured = captureVcvarsEnv(vcvarsPath, { ...options, env });
  if (!captured.ok) {
    return { ok: false, env: null, cached: false, key, error: captured.error };
  }
  if (!noCache) saveCachedVcvarsEnv(vcvarsPath, captured.env, { ...options, env });
  return { ok: true, env: captured.env, cached: false, key, error: null };
}

/**
 * Merge the base process environment with the cached vcvars toolchain diff
 * (case-insensitive dedup; cached PATH segments are prepended before baseEnv
 * PATH, and non-toolchain keys in cachedEnv are ignored so caller variables
 * such as CFLAGS/LDFLAGS/secrets are never clobbered) and explicit overrides
 * such as TMP/TEMP.
 */
export function mergeEnv(baseEnv, cachedEnv, overrides = {}) {
  const merged = new Map();
  const apply = (source, { toolchainOnly = false, prependPath = false } = {}) => {
    if (!isPlainObject(source)) return;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue;
      const lower = key.toLowerCase();
      if (lower === 'path' && prependPath) {
        const existing = merged.get('path');
        const combined = mergePathStrings(value, existing ? existing[1] : '');
        merged.set('path', [key, combined]);
        continue;
      }
      if (toolchainOnly && !isToolchainEnvKey(key)) continue;
      merged.set(lower, [key, value]);
    }
  };
  apply(baseEnv);
  apply(cachedEnv, { toolchainOnly: true, prependPath: true });
  apply(overrides);
  const out = {};
  for (const [key, value] of merged.values()) out[key] = value;
  return out;
}
