// Runtime mock data validation and parsing for zero-rebuild ui_port scenario
// injection. Pure ESM, zero dependencies.

import fs from 'node:fs';
import path from 'node:path';

export const MAX_MOCK_ENTRIES = 128;
export const MAX_MOCK_KEY_LEN = 64;
export const MAX_MOCK_VALUE_BYTES = 255;

const MOCK_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const STRICT_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateKey(key) {
  if (typeof key !== 'string' || !MOCK_KEY_RE.test(key)) {
    throw new Error(`mock 键名非法: ${JSON.stringify(key)}（仅允许 [A-Za-z0-9_.-]{1,64}）`);
  }
}

function validateValue(key, value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`mock "${key}" 的数值必须是有限数，收到 ${String(value)}`);
    }
    return value;
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      throw new Error(`mock "${key}" 的字符串值不能包含空字符 (\\0)`);
    }
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > MAX_MOCK_VALUE_BYTES) {
      throw new Error(`mock "${key}" 的字符串值 UTF-8 长度 ${bytes} 超过上限 ${MAX_MOCK_VALUE_BYTES} 字节`);
    }
    return value;
  }
  throw new Error(`mock "${key}" 的值只允许 string | number | boolean，收到 ${value === null ? 'null' : (Array.isArray(value) ? 'array' : typeof value)}`);
}

/**
 * Validate a flat plain object of mock key-value pairs.
 * @param {unknown} obj
 * @param {string} [label]
 * @returns {Record<string, string|number|boolean>}
 */
export function validateMockObject(obj, label = 'mock') {
  if (!isPlainObject(obj)) {
    throw new Error(`${label} 必须是平面 JSON 对象`);
  }
  const keys = Object.keys(obj);
  if (keys.length > MAX_MOCK_ENTRIES) {
    throw new Error(`${label} 项数 ${keys.length} 超过上限 ${MAX_MOCK_ENTRIES}`);
  }
  const out = {};
  for (const key of keys) {
    validateKey(key);
    out[key] = validateValue(key, obj[key]);
  }
  return out;
}

/**
 * Parse repeatable CLI `--mock key=value` entries with type inference:
 * - "true" / "false" -> boolean
 * - strict finite decimal /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/ -> number
 * - everything else -> string (UTF-8 <= 255 bytes)
 *
 * @param {string[]|undefined|null} pairs
 * @returns {Record<string, string|number|boolean>}
 */
export function parseMockPairs(pairs) {
  if (pairs === undefined || pairs === null) return {};
  if (!Array.isArray(pairs)) {
    throw new Error('mock 必须是 key=value 字符串数组');
  }
  const out = {};
  for (const entry of pairs) {
    if (typeof entry !== 'string') {
      throw new Error('--mock 需要 key=value 字符串');
    }
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      throw new Error(`--mock 必须包含 "=" 且键名非空: ${JSON.stringify(entry)}`);
    }
    const key = entry.slice(0, eq);
    const raw = entry.slice(eq + 1);
    validateKey(key);

    let value;
    if (raw === 'true') {
      value = true;
    } else if (raw === 'false') {
      value = false;
    } else if (STRICT_DECIMAL_RE.test(raw)) {
      const n = Number(raw);
      value = Number.isFinite(n) ? n : raw;
    } else {
      value = raw;
    }
    out[key] = validateValue(key, value);
  }
  if (Object.keys(out).length > MAX_MOCK_ENTRIES) {
    throw new Error(`mock 项数 ${Object.keys(out).length} 超过上限 ${MAX_MOCK_ENTRIES}`);
  }
  return out;
}

/**
 * Load and validate a flat JSON mock file.
 * @param {string} filePath
 * @param {string} [baseDir]
 * @returns {Record<string, string|number|boolean>}
 */
export function loadMockFile(filePath, baseDir = process.cwd()) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('mockFile 必须是非空文件路径字符串');
  }
  const resolved = path.resolve(baseDir, filePath);
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (e) {
    throw new Error(`无法读取 mock 文件 ${resolved}: ${e.message}`);
  }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`mock 文件 JSON 解析失败 (${resolved}): ${e.message}`);
  }
  return validateMockObject(parsed, `mock 文件 (${resolved})`);
}

/**
 * Merge optional `mockFile` and inline `mock` (inline wins on key collision).
 * Returns null when neither supplies any entries.
 *
 * @param {{mock?: object|null, mockFile?: string|null, baseDir?: string}} [options]
 * @returns {Record<string, string|number|boolean>|null}
 */
export function resolveMockData({ mock, mockFile, baseDir = process.cwd() } = {}) {
  const hasFile = mockFile !== undefined && mockFile !== null;
  const hasInline = mock !== undefined && mock !== null;
  const fromFile = hasFile ? loadMockFile(mockFile, baseDir) : {};
  const fromInline = hasInline ? validateMockObject(mock, 'mock') : {};
  const merged = { ...fromFile, ...fromInline };
  const validated = validateMockObject(merged, 'mock');
  return Object.keys(validated).length > 0 ? validated : null;
}
