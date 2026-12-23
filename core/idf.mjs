// ESP-IDF 5.x / 6.x discovery: find the installation a project points at,
// verify the version metadata, and report every candidate that was tried.
// Read-only; never invokes idf.py. A stale shell IDF_PATH must lose against
// project metadata.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readText } from './fsutil.mjs';

const MIN_SUPPORTED_MAJOR = 5;
const SUPPORTED_MAJORS = new Set([5, 6]);
const MARKER = path.join('tools', 'idf.py');
const VERSION_HEADER = path.join('components', 'esp_common', 'include', 'esp_idf_version.h');
const VERSION_CMAKE = path.join('tools', 'cmake', 'version.cmake');
const VERSION_TXT = 'version.txt';
const VERSION_DEFINE = /^\s*#define\s+ESP_IDF_VERSION_(MAJOR|MINOR|PATCH)\s+(\d+)\b/gm;
const VERSION_CMAKE_SET = /^\s*set\s*\(\s*IDF_VERSION_(MAJOR|MINOR|PATCH)\s+(\d+)\s*\)/gim;
const VERSION_TXT_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+._A-Za-z0-9]*)?$/;
const VSCODE_IDF_KEYS = ['idf.currentSetup', 'idf.espIdfPathWin', 'idf.espIdfPath'];

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw new Error(`failed to inspect ${p}: ${e.message}`);
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw new Error(`failed to inspect ${p}: ${e.message}`);
  }
}

function formatVersion(version) {
  return `${version.major}.${version.minor}.${version.patch}`;
}

function parseVersionParts(text, pattern) {
  const found = {};
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    found[match[1].toUpperCase()] = Number.parseInt(match[2], 10);
  }
  const missing = ['MAJOR', 'MINOR', 'PATCH'].filter((part) => found[part] === undefined);
  if (missing.length > 0) return { version: null, missing };
  return {
    version: { major: found.MAJOR, minor: found.MINOR, patch: found.PATCH },
    missing: [],
  };
}

function parseVersionTxt(text) {
  const line = text.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry !== '');
  if (!line) return null;
  const match = line.match(VERSION_TXT_RE);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] === undefined ? 0 : Number.parseInt(match[3], 10),
  };
}

function versionSupportProblem(version, idfAbs) {
  if (version.major < MIN_SUPPORTED_MAJOR) {
    return `需要 ESP-IDF 5.x / 6.x（最低 5.0），发现 ${formatVersion(version)} (${idfAbs})`;
  }
  return `需要 ESP-IDF 5.x / 6.x，发现不支持的主版本 ${formatVersion(version)} (${idfAbs})`;
}

/**
 * Read the ESP-IDF version from:
 * 1. `<idfPath>/components/esp_common/include/esp_idf_version.h`
 * 2. `<idfPath>/tools/cmake/version.cmake`
 * 3. `<idfPath>/version.txt`
 *
 * A missing path, missing metadata or malformed file returns `{ ok: false }`
 * with an explicit problem instead of throwing.
 */
export function readIdfVersion(idfPath) {
  if (typeof idfPath !== 'string' || idfPath.trim() === '') {
    return { ok: false, version: null, header: null, problem: 'ESP-IDF path is empty' };
  }
  const idfAbs = path.resolve(idfPath);
  if (!isDirectory(idfAbs)) {
    return { ok: false, version: null, header: null, problem: `ESP-IDF path is not a directory: ${idfAbs}` };
  }

  let primaryError = null;

  // 1. Primary source: components/esp_common/include/esp_idf_version.h
  const header = path.join(idfAbs, VERSION_HEADER);
  if (!isFile(header)) {
    primaryError = { ok: false, version: null, header: null, problem: `version header missing: ${header}` };
  } else {
    let text = null;
    try {
      text = readText(header);
      if (text === null) {
        primaryError = { ok: false, version: null, header, problem: `version header not readable: ${header}` };
      } else {
        const parsed = parseVersionParts(text, VERSION_DEFINE);
        if (parsed.version !== null) {
          return { ok: true, version: parsed.version, header, problem: null };
        }
        primaryError = {
          ok: false,
          version: null,
          header,
          problem: `version header is malformed, missing ${parsed.missing.map((p) => `ESP_IDF_VERSION_${p}`).join(', ')}: ${header}`,
        };
      }
    } catch (e) {
      primaryError = { ok: false, version: null, header, problem: e.message };
    }
  }

  // 2. Fallback: tools/cmake/version.cmake
  const cmakeFile = path.join(idfAbs, VERSION_CMAKE);
  if (isFile(cmakeFile)) {
    try {
      const text = readText(cmakeFile);
      if (text !== null) {
        const parsed = parseVersionParts(text, VERSION_CMAKE_SET);
        if (parsed.version !== null) {
          return { ok: true, version: parsed.version, header: cmakeFile, problem: null };
        }
      }
    } catch {
      // Fall through to version.txt or primaryError.
    }
  }

  // 3. Fallback: version.txt
  const versionTxtFile = path.join(idfAbs, VERSION_TXT);
  if (isFile(versionTxtFile)) {
    try {
      const text = readText(versionTxtFile);
      if (text !== null) {
        const version = parseVersionTxt(text);
        if (version !== null) {
          return { ok: true, version, header: versionTxtFile, problem: null };
        }
      }
    } catch {
      // Fall through to primaryError.
    }
  }

  return primaryError;
}

/**
 * Remove line and block comments from JSONC while preserving string values
 * verbatim, so Windows paths and URLs that contain comment-like text are not
 * mistaken for comments.
 */
function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (next !== undefined) {
          out += next;
          i += 1;
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripJsonTrailingCommas(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) {
          out += text[i + 1];
          i += 1;
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Read a JSON (or JSONC) metadata file. Missing, unreadable, malformed or
 * non-object files are recorded in `attempts` and return null so discovery can
 * continue with the next candidate.
 */
function readMetadata(file, label, attempts, { jsonc = false } = {}) {
  if (!isFile(file)) {
    attempts.push({ label, path: file, reason: 'file not found' });
    return null;
  }

  let text;
  try {
    text = readText(file);
  } catch (e) {
    attempts.push({ label, path: file, reason: e.message });
    return null;
  }
  if (text === null) {
    attempts.push({ label, path: file, reason: 'file not readable' });
    return null;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (jsonc) text = stripJsonTrailingCommas(stripJsonComments(text));

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    attempts.push({ label, path: file, reason: `invalid JSON: ${e.message}` });
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    attempts.push({ label, path: file, reason: 'expected a JSON object' });
    return null;
  }
  return parsed;
}

function candidatePath(root, value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return path.resolve(root, value);
}

function resolveCheckout(dir) {
  if (!isDirectory(dir)) return { path: dir, problem: 'directory not found' };
  if (isFile(path.join(dir, MARKER))) return { path: dir, problem: null };
  // Support wrapper directories such as E:\Espressif\frameworks\v5.3.1\esp-idf
  // when a caller points at the parent directory (v5.3.1).
  const nested = path.join(dir, 'esp-idf');
  if (isDirectory(nested) && isFile(path.join(nested, MARKER))) {
    return { path: nested, problem: null };
  }
  return { path: dir, problem: 'missing tools/idf.py' };
}

function readVscodeIdfPath(settings) {
  for (const key of VSCODE_IDF_KEYS) {
    const value = settings[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

/**
 * Find the ESP-IDF installation for a project. Candidates are tried in this
 * order: `config.idfPath`, `<root>/build/project_description.json#idf_path`,
 * `<root>/.vscode/settings.json` (`idf.currentSetup` / `idf.espIdfPathWin` /
 * `idf.espIdfPath`), then `env.IDF_PATH`.
 *
 * A candidate without `tools/idf.py` (or `esp-idf/tools/idf.py`) is skipped
 * and recorded. A candidate that has the marker but a wrong/missing version is
 * a hard failure: the project explicitly selected that installation, so a
 * later candidate must not hide the problem.
 */
function commonPosixIdfDirs(env, homeDir) {
  const home = (typeof homeDir === 'string' && homeDir.trim() !== '')
    ? homeDir.trim()
    : ((typeof env?.HOME === 'string' && env.HOME.trim() !== '') ? env.HOME.trim() : os.homedir());
  if (!home) return [];
  const candidates = [path.join(home, 'esp', 'esp-idf')];
  const espRoot = path.join(home, 'esp');
  let entries = [];
  try {
    entries = fs.readdirSync(espRoot, { withFileTypes: true });
  } catch {
    return candidates;
  }
  const versionDirs = entries
    .filter((entry) => entry.isDirectory() && /^v\d+/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of versionDirs) {
    candidates.push(path.join(espRoot, name, 'esp-idf'));
  }
  return candidates;
}

export function findIdf(options = {}) {
  const { root, config, env = process.env, platform = process.platform, homeDir } = options;
  const rootAbs = path.resolve(root ?? '.');
  const data = config !== null && typeof config === 'object' ? config : {};
  const attempts = [];

  function attempt(source, label, dir) {
    const requested = path.resolve(dir);
    const resolved = resolveCheckout(requested);
    if (resolved.problem) {
      attempts.push({ label, path: requested, reason: resolved.problem });
      return null;
    }

    const abs = resolved.path;
    const info = readIdfVersion(abs);
    if (!info.ok || info.version === null) {
      return { ok: false, path: abs, version: null, source, problem: info.problem };
    }
    if (!SUPPORTED_MAJORS.has(info.version.major)) {
      return {
        ok: false,
        path: abs,
        version: info.version,
        source,
        problem: versionSupportProblem(info.version, abs),
      };
    }
    return { ok: true, path: abs, version: info.version, source, problem: null };
  }

  // 1. lvglui.json's idfPath (relative paths resolve against the project root).
  const configured = candidatePath(rootAbs, data.idfPath);
  if (configured === null) {
    attempts.push({ label: 'config.idfPath', path: null, reason: 'not configured' });
  } else {
    const result = attempt('config', 'config.idfPath', configured);
    if (result) return result;
  }

  // 2. build/project_description.json, written by the project's last configure.
  const descriptionFile = path.join(rootAbs, 'build', 'project_description.json');
  const description = readMetadata(descriptionFile, 'build/project_description.json', attempts);
  if (description !== null) {
    const idfValue = description.idf_path;
    if (typeof idfValue !== 'string' || idfValue.trim() === '') {
      attempts.push({ label: 'build/project_description.json', path: descriptionFile, reason: 'no idf_path' });
    } else {
      const result = attempt('project-description', 'build/project_description.json', path.resolve(rootAbs, idfValue));
      if (result) return result;
    }
  }

  // 3. VS Code ESP-IDF extension settings (JSONC).
  const settingsFile = path.join(rootAbs, '.vscode', 'settings.json');
  const settings = readMetadata(settingsFile, '.vscode/settings.json', attempts, { jsonc: true });
  if (settings !== null) {
    // VS Code settings use flat, dotted keys rather than a nested object.
    const idfValue = readVscodeIdfPath(settings);
    if (idfValue === null) {
      attempts.push({ label: '.vscode/settings.json', path: settingsFile, reason: 'no idf.currentSetup' });
    } else {
      const result = attempt('vscode', '.vscode/settings.json', path.resolve(rootAbs, idfValue));
      if (result) return result;
    }
  }

  // 4. The shell environment is the last resort; it may be stale.
  const fromEnv = candidatePath(rootAbs, env?.IDF_PATH);
  if (fromEnv === null) {
    attempts.push({ label: 'IDF_PATH', path: null, reason: 'not set' });
  } else {
    const result = attempt('env', 'IDF_PATH', fromEnv);
    if (result) return result;
  }

  // 5. On POSIX, probe common ESP-IDF install locations (~/esp/esp-idf, ~/esp/v*/esp-idf).
  if (platform !== 'win32') {
    for (const dir of commonPosixIdfDirs(env, homeDir)) {
      const result = attempt('common', 'common-posix', dir);
      if (result) return result;
    }
  }

  const lines = attempts.map((entry) => {
    const where = entry.path === null ? '' : ` "${entry.path}"`;
    return `- ${entry.label}${where}: ${entry.reason}`;
  });
  return {
    ok: false,
    path: null,
    version: null,
    source: null,
    problem: `未找到可用的 ESP-IDF 5.x / 6.x，已尝试:\n${lines.join('\n')}`,
  };
}