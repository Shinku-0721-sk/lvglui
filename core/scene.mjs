// Deterministic scene recording, replay, truncation and branching (schema:
// lvglui-scene-v1). Pure ESM, zero external dependencies.
//
// Event-sourcing model: instead of snapshotting raw LVGL memory, a scene file
// records setup (page, frames, seed, initial mock), ordered timeline steps
// (gestures + dynamic mock updates/clears), budgets/assertions, and baseline
// fingerprints/digests. Replaying spawns a clean `shot` process and benefits
// from Fast Skip (buildMs === 0).

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  FRAME_MS,
  MAX_STEPS,
  MAX_TOTAL_MS,
  normalizeGestures,
  parseGesture,
  stepDurationMs,
} from './gestures.mjs';
import { loadMockFile, validateMockObject } from './mock.mjs';
import { renderProject } from './render.mjs';
import { MAX_SIM_DURATION_MS, MAX_TICK_MS, MIN_TICK_MS, validateSimTrace } from './sim.mjs';
import { evaluateExpectations, validateExpectations } from './stepdiff.mjs';

export const SCENE_SCHEMA = 'lvglui-scene-v1';
export const MOCK_SETTLE_MS = FRAME_MS;
export const MAX_SEED = 0xFFFFFFFF;
export const DEFAULT_SEED = 1;

const SAFE_SCENE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const UI_SOURCE_EXTS = new Set(['.c', '.h', '.cmake']);
const PORT_HEADER_EXTS = new Set(['.h']);
const GESTURE_TYPE_SET = new Set(['tap', 'longpress', 'swipe', 'drag', 'wait', 'key', 'enc']);
const PARSED_TIMELINE_STEPS = new WeakSet();

function markParsed(step) {
  PARSED_TIMELINE_STEPS.add(step);
  return step;
}

function stripRedundantFrames(step) {
  const copy = { ...step };
  if (copy.waitFrames !== undefined && copy.waitMs !== undefined && copy.waitFrames * FRAME_MS === copy.waitMs) {
    delete copy.waitMs;
  }
  if (copy.holdFrames !== undefined && copy.holdMs !== undefined && copy.holdFrames * FRAME_MS === copy.holdMs) {
    delete copy.holdMs;
  }
  if (copy.durationFrames !== undefined && copy.durationMs !== undefined && copy.durationFrames * FRAME_MS === copy.durationMs) {
    delete copy.durationMs;
  }
  return copy;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readToolVersion() {
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Strictly validate an optional uint32 random seed. Defaults to 1 when omitted.
 * Accepts integer numbers or canonical non-negative decimal strings.
 */
export function validateSeed(seed) {
  if (seed === undefined || seed === null) return DEFAULT_SEED;
  if (typeof seed === 'string') {
    if (!/^(?:0|[1-9]\d*)$/.test(seed)) {
      throw new Error(`seed 必须是 0..${MAX_SEED} 的无符号整数，收到 ${JSON.stringify(seed)}`);
    }
    const n = Number(seed);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SEED) {
      throw new Error(`seed 超出 uint32 范围 (0..${MAX_SEED}): ${seed}`);
    }
    return n;
  }
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0 || seed > MAX_SEED) {
    throw new Error(`seed 必须是 0..${MAX_SEED} 的无符号整数，收到 ${String(seed)}`);
  }
  return seed;
}

function formatDuration(frames, ms) {
  return frames !== undefined ? `${frames}f` : `${ms}ms`;
}

/**
 * Format a normalized gesture object back to its canonical CLI string form
 * (lossless round-trip with parseGesture).
 */
export function formatGestureSpec(step) {
  if (!isPlainObject(step) || !GESTURE_TYPE_SET.has(step.type)) {
    throw new Error(`无法格式化手势对象: ${JSON.stringify(step)}`);
  }
  const waitStr = formatDuration(step.waitFrames, step.waitMs ?? 0);
  const waitSuffix = (step.waitFrames !== undefined || (step.waitMs ?? 0) > 0) ? `,${waitStr}` : '';

  switch (step.type) {
    case 'tap':
      if (step.target !== undefined) return `tap:${step.target}${waitSuffix}`;
      return `tap:${step.x},${step.y}${waitSuffix}`;
    case 'longpress': {
      const holdStr = formatDuration(step.holdFrames, step.holdMs);
      if (step.target !== undefined) return `longpress:${step.target},${holdStr}${waitSuffix}`;
      return `longpress:${step.x},${step.y},${holdStr}${waitSuffix}`;
    }
    case 'swipe': {
      const durStr = formatDuration(step.durationFrames, step.durationMs);
      if (step.target !== undefined) return `swipe:${step.target},${step.dir},${durStr}${waitSuffix}`;
      return `swipe:${step.x1},${step.y1},${step.x2},${step.y2},${durStr}${waitSuffix}`;
    }
    case 'drag': {
      const durStr = formatDuration(step.durationFrames, step.durationMs);
      if (step.target !== undefined) {
        const dest = step.percent !== undefined ? `${step.percent}%` : step.dir;
        return `drag:${step.target},${dest},${durStr}${waitSuffix}`;
      }
      return `drag:${step.x1},${step.y1},${step.x2},${step.y2},${durStr}${waitSuffix}`;
    }
    case 'wait':
      return `wait:${formatDuration(step.waitFrames, step.waitMs)}`;
    case 'key':
      return `key:${step.key},${waitStr}`;
    case 'enc': {
      if (step.action === 'turn') {
        const signed = step.steps > 0 ? `+${step.steps}` : `${step.steps}`;
        return `enc:${signed},${waitStr}`;
      }
      if (step.action === 'press') return `enc:press,${waitStr}`;
      const holdStr = formatDuration(step.holdFrames, step.holdMs);
      return `enc:longpress,${holdStr},${waitStr}`;
    }
    default:
      throw new Error(`未知手势类型: ${JSON.stringify(step.type)}`);
  }
}

function parseInlineMockJson(payload, label) {
  const text = payload.trim();
  if (text === '') {
    throw new Error(`${label} 不能为空，期望 JSON 对象或 @文件路径`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${label} JSON 解析失败: ${e.message}`);
  }
  return validateMockObject(parsed, label);
}

/**
 * Parse one timeline step: either a string shorthand (`mock:{...}`,
 * `mock-replace:{...}`, `mock:@file.json`, `mock_clear`, `mock-clear`, or a
 * CLI gesture spec) or a structured object (`{ type: 'gesture', gesture }`,
 * `{ type: 'mock', mock, merge? }`, `{ type: 'mock_clear' }`, or one of the 7
 * gesture objects from core/gestures.mjs).
 */
export function parseTimelineStep(input, { baseDir = process.cwd(), display } = {}) {
  if (typeof input === 'string') {
    if (input === 'mock_clear' || input === 'mock-clear') {
      return { type: 'mock_clear' };
    }
    if (input.startsWith('mock-replace:')) {
      const payload = input.slice('mock-replace:'.length);
      const mock = payload.startsWith('@')
        ? loadMockFile(payload.slice(1), baseDir)
        : parseInlineMockJson(payload, 'mock-replace');
      return { type: 'mock', mock, merge: false };
    }
    if (input.startsWith('mock:')) {
      const payload = input.slice('mock:'.length);
      const mock = payload.startsWith('@')
        ? loadMockFile(payload.slice(1), baseDir)
        : parseInlineMockJson(payload, 'mock');
      return { type: 'mock', mock, merge: true };
    }
    const parsed = parseGesture(input);
    return markParsed(normalizeGestures([parsed], display)[0]);
  }

  if (!isPlainObject(input)) {
    throw new Error(`无效时间轴步骤: 期望字符串或对象，收到 ${String(input)}`);
  }

  if (input.type === 'mock_clear') {
    const keys = Object.keys(input);
    if (keys.length !== 1) {
      const extra = keys.filter((k) => k !== 'type');
      throw new Error(`mock_clear 步骤不接受额外字段: ${extra.join(', ')}`);
    }
    return { type: 'mock_clear' };
  }

  if (input.type === 'mock') {
    for (const key of Object.keys(input)) {
      if (key !== 'type' && key !== 'mock' && key !== 'merge') {
        throw new Error(`mock 步骤包含未知字段: ${JSON.stringify(key)}`);
      }
    }
    if (input.merge !== undefined && typeof input.merge !== 'boolean') {
      throw new Error('mock 步骤的 merge 必须是 boolean');
    }
    const mock = validateMockObject(input.mock, 'mock 步骤');
    return { type: 'mock', mock, merge: input.merge !== false };
  }

  if (input.type === 'gesture') {
    for (const key of Object.keys(input)) {
      if (key !== 'type' && key !== 'gesture') {
        throw new Error(`gesture 步骤包含未知字段: ${JSON.stringify(key)}`);
      }
    }
    if (typeof input.gesture === 'string') {
      return markParsed(normalizeGestures([parseGesture(input.gesture)], display)[0]);
    }
    if (isPlainObject(input.gesture)) {
      return markParsed(normalizeGestures([input.gesture], display)[0]);
    }
    throw new Error('gesture 步骤的 gesture 必须是手势字符串或对象');
  }

  if (GESTURE_TYPE_SET.has(input.type)) {
    const candidate = PARSED_TIMELINE_STEPS.has(input) ? stripRedundantFrames(input) : input;
    return markParsed(normalizeGestures([candidate], display)[0]);
  }

  throw new Error(`未知时间轴步骤类型: ${JSON.stringify(input.type)}`);
}

/**
 * Validate and normalize a full timeline step list (1..MAX_STEPS, total
 * virtual duration <= MAX_TOTAL_MS including mock settle ticks).
 */
export function normalizeTimelineSteps(steps, { baseDir = process.cwd(), display } = {}) {
  if (steps === undefined) return [];
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) {
    throw new Error(`steps must be an array of 1..${MAX_STEPS} steps`);
  }
  let totalMs = 0;
  return steps.map((raw, i) => {
    let step;
    try {
      step = parseTimelineStep(raw, { baseDir, display });
    } catch (e) {
      throw new Error(`step ${i + 1}: ${e.message}`);
    }
    totalMs += (step.type === 'mock' || step.type === 'mock_clear')
      ? MOCK_SETTLE_MS
      : stepDurationMs(step);
    if (totalMs > MAX_TOTAL_MS) {
      throw new Error(`step ${i + 1}: total duration exceeds ${MAX_TOTAL_MS} ms`);
    }
    return step;
  });
}

/** Convert a normalized timeline step into its canonical lvglui-scene-v1 entry. */
export function toSceneStep(step) {
  if (step.type === 'mock_clear') return { type: 'mock_clear' };
  if (step.type === 'mock') {
    return {
      type: 'mock',
      mock: validateMockObject(step.mock, 'mock'),
      merge: step.merge !== false,
    };
  }
  return { type: 'gesture', gesture: formatGestureSpec(step) };
}

/**
 * Materialize accumulated flat JSON snapshots for all dynamic `mock` steps
 * into `scratchDir` (which must be an OS temp dir, NEVER `buildDir`).
 * Returns a Map from 0-based step index to the generated temp JSON path.
 */
export function materializeTimelineMockSteps(initialMock, steps, scratchDir) {
  let current = initialMock ? { ...initialMock } : {};
  const files = new Map();
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'mock_clear') {
      current = {};
      continue;
    }
    if (step.type === 'mock') {
      current = step.merge !== false
        ? { ...current, ...step.mock }
        : { ...step.mock };
      const validated = validateMockObject(current, `step ${i + 1} mock`);
      current = validated;
      const filePath = path.join(scratchDir, `step-${i + 1}.json`);
      fs.writeFileSync(filePath, `${JSON.stringify(validated)}\n`, 'utf8');
      files.set(i, filePath);
    }
  }
  return files;
}

/**
 * Materialize per-step mock files preserving earlier `simTrace` `set` keys:
 * - `merge: true` writes ONLY the step's delta keys and marks `merge: true`
 *   (so shot.exe executes `mock_merge:<path>` without wiping sim keys).
 * - `merge: false` writes the explicit replacement object and marks `merge: false`
 *   (so shot.exe executes `mock:<path>` full replace).
 */
export function materializeTimelineMockStepDeltas(steps, scratchDir) {
  const files = new Map();
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type !== 'mock') continue;
    const isMerge = step.merge !== false;
    const validated = validateMockObject(step.mock, `step ${i + 1} mock`);
    const filePath = path.join(scratchDir, `step-${i + 1}.json`);
    fs.writeFileSync(filePath, `${JSON.stringify(validated)}\n`, 'utf8');
    files.set(i, { path: filePath, merge: isMerge });
  }
  return files;
}

function collectSourceFiles(dir, prefix, matchFn, out) {
  if (!dir || !fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectSourceFiles(full, rel, matchFn, out);
    } else if (entry.isFile() && matchFn(entry.name)) {
      out.push({ key: rel, full });
    }
  }
}

/**
 * Compute a content-only SHA-256 fingerprint for a project's UI sources, port
 * headers, config and display geometry. Independent of mtimeMs and checkout path.
 */
export function computeSceneFingerprint(ctx, opts = {}) {
  const files = [];

  if (typeof ctx?.uiDir === 'string' && ctx.uiDir !== '') {
    collectSourceFiles(
      path.resolve(ctx.uiDir),
      'ui',
      (name) => name === 'CMakeLists.txt' || UI_SOURCE_EXTS.has(path.extname(name).toLowerCase()),
      files,
    );
  }
  if (typeof ctx?.portInclude === 'string' && ctx.portInclude.trim() !== '') {
    collectSourceFiles(
      path.resolve(ctx.portInclude),
      'port',
      (name) => PORT_HEADER_EXTS.has(path.extname(name).toLowerCase()),
      files,
    );
  }

  const root = typeof ctx?.root === 'string' && ctx.root !== '' ? path.resolve(ctx.root) : null;
  const configPath = typeof ctx?.configFile === 'string' && ctx.configFile !== ''
    ? path.resolve(ctx.configFile)
    : (root ? path.join(root, 'lvglui.json') : null);
  if (configPath && fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
    files.push({ key: 'config/lvglui.json', full: configPath });
  }

  const sdkPath = typeof ctx?.sdkconfig === 'string' && ctx.sdkconfig !== ''
    ? path.resolve(ctx.sdkconfig)
    : (root ? path.join(root, 'sdkconfig') : null);
  if (sdkPath && fs.existsSync(sdkPath) && fs.statSync(sdkPath).isFile()) {
    files.push({ key: 'config/sdkconfig', full: sdkPath });
  }

  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const hash = createHash('sha256');
  for (const item of files) {
    hash.update(item.key);
    hash.update('\0');
    // Normalize CRLF -> LF on text source/config files so Windows and POSIX
    // checkouts produce identical sourceHash values.
    const normalized = fs.readFileSync(item.full, 'utf8').replace(/\r\n/g, '\n');
    hash.update(normalized, 'utf8');
    hash.update('\0');
  }

  const width = opts.width ?? ctx?.display?.width ?? null;
  const height = opts.height ?? ctx?.display?.height ?? null;
  const shape = opts.shape ?? ctx?.display?.shape ?? 'rect';
  const toolchain = opts.toolchain !== undefined
    ? opts.toolchain
    : (ctx?.toolchain?.kind ?? null);

  return {
    sourceHash: hash.digest('hex'),
    lvglVersion: String(ctx?.lvgl?.version ?? 'unknown'),
    width,
    height,
    shape,
    toolchain: toolchain ?? null,
  };
}

const DETERMINISTIC_FP_FIELDS = ['sourceHash', 'lvglVersion', 'width', 'height', 'shape'];

/**
 * Compare saved vs current fingerprints. `toolchain` is informational only
 * (GCC and MSVC produce bit-identical RGB565 output) and never sets match=false.
 */
export function diffSceneFingerprints(savedFp, currentFp) {
  const diff = [];
  for (const field of DETERMINISTIC_FP_FIELDS) {
    if (savedFp?.[field] !== currentFp?.[field]) diff.push(field);
  }
  const toolchainChanged = (savedFp?.toolchain ?? null) !== (currentFp?.toolchain ?? null);
  return {
    match: diff.length === 0,
    diff,
    toolchainChanged,
  };
}

const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const ILLEGAL_PATH_CHAR_RE = /[:*?"<>|\0]/;

function sameNormalizedPath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

function isInsideRoot(rootDir, targetPath) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetPath);
  const normRoot = process.platform === 'win32' ? rootAbs.toLowerCase() : rootAbs;
  const normTarget = process.platform === 'win32' ? targetAbs.toLowerCase() : targetAbs;
  const rel = path.relative(normRoot, normTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function findLinkedSegment(rootDir, targetPath) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetPath);
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  let current = rootAbs;
  for (const part of rel.split(path.sep)) {
    if (part === '') continue;
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    }
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

function assertScenePathSafe(rootDir, targetPath) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetPath);
  if (!isInsideRoot(rootAbs, targetAbs)) {
    throw new Error(`scene 路径不得逃逸出工程根目录 (${rootAbs}): ${JSON.stringify(targetPath)}`);
  }
  const linked = findLinkedSegment(rootAbs, targetAbs);
  if (linked !== null) {
    throw new Error(`scene 路径包含符号链接或目录联接，拒绝访问: ${path.relative(rootAbs, linked)} (${targetAbs})`);
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(rootAbs);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
    throw e;
  }
  const cmpRootAbs = process.platform === 'win32' ? rootAbs.toLowerCase() : rootAbs;
  let probe = targetAbs;
  while (true) {
    const cmpProbeAbs = process.platform === 'win32' ? probe.toLowerCase() : probe;
    if (cmpProbeAbs === cmpRootAbs) break;
    try {
      const realProbe = fs.realpathSync(probe);
      const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
      const cmpProbe = process.platform === 'win32' ? realProbe.toLowerCase() : realProbe;
      const rel = path.relative(cmpRoot, cmpProbe);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`scene 真实路径逃逸出工程根目录 (${realRoot}): ${targetAbs}`);
      }
      break;
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      throw e;
    }
  }
}

function assertLeafNotSymlink(filePath) {
  const resolved = path.resolve(filePath);
  const checks = [resolved];
  const dir = path.dirname(resolved);
  if (dir !== resolved) {
    checks.push(dir);
    if (path.basename(dir) === 'scenes' && path.basename(path.dirname(dir)) === '.lvglui') {
      checks.push(path.dirname(dir));
    }
  }
  for (const target of checks) {
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue;
      throw e;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`scene 路径包含符号链接或目录联接，拒绝访问: ${target}`);
    }
  }
}

/**
 * Resolve a scene name or explicit path safely.
 * Pure names (`alarm-flow`) resolve under `<ctx.root>/.lvglui/scenes/<name>.json`.
 * Explicit paths (containing `/`, `\`, Windows drive prefix `C:\`, or ending in
 * `.json`) resolve relative to `baseDir || ctx.root`, must end with `.json`
 * (when `requireJsonExt` is true), cannot contain illegal NTFS characters
 * (`:`, `*`, `?`, `"`, `<`, `>`, `|`, `\0`), and cannot escape `ctx.root`
 * unless `allowOutsideRoot: true`.
 */
export function resolveScenePath(ctx, nameOrPath, {
  baseDir,
  allowOutsideRoot = false,
  requireJsonExt = true,
} = {}) {
  if (typeof nameOrPath !== 'string') {
    throw new Error('scene 名称或路径必须是非空字符串');
  }
  if (nameOrPath.includes('\0')) {
    throw new Error('scene 名称或路径不能包含空字符 (\\0)');
  }
  const trimmed = nameOrPath.trim();
  if (trimmed === '') {
    throw new Error('scene 名称或路径不能为空或纯空白');
  }
  if (trimmed !== nameOrPath && !nameOrPath.includes('/') && !nameOrPath.includes('\\')) {
    throw new Error(`scene 名称不能包含首尾空白: ${JSON.stringify(nameOrPath)}`);
  }

  const root = ctx?.root ? path.resolve(ctx.root) : process.cwd();
  const hasWinDrive = WIN_DRIVE_PREFIX_RE.test(nameOrPath);
  const isExplicitPath = nameOrPath.includes('/')
    || nameOrPath.includes('\\')
    || hasWinDrive
    || nameOrPath.toLowerCase().endsWith('.json');

  if (!isExplicitPath) {
    if (nameOrPath.startsWith('.') || nameOrPath.includes('..') || !SAFE_SCENE_NAME_RE.test(nameOrPath)) {
      throw new Error(`scene 名称非法: ${JSON.stringify(nameOrPath)}（仅允许 [A-Za-z0-9._-]，不得以 "." 开头或包含 ".."）`);
    }
    const scenesDir = path.join(root, '.lvglui', 'scenes');
    const resolved = path.resolve(scenesDir, `${nameOrPath}.json`);
    if (!allowOutsideRoot) {
      assertScenePathSafe(root, resolved);
    } else if (!isInsideRoot(scenesDir, resolved)) {
      throw new Error(`scene 名称越界: ${JSON.stringify(nameOrPath)}`);
    }
    return resolved;
  }

  const rest = hasWinDrive ? nameOrPath.slice(2) : nameOrPath;
  if (ILLEGAL_PATH_CHAR_RE.test(rest)) {
    throw new Error(`scene 路径包含非法字符: ${JSON.stringify(nameOrPath)}`);
  }
  if (requireJsonExt && !nameOrPath.toLowerCase().endsWith('.json')) {
    throw new Error(`scene 显式路径必须以 .json 结尾: ${JSON.stringify(nameOrPath)}`);
  }

  const base = baseDir ? path.resolve(baseDir) : root;
  const resolved = path.resolve(base, nameOrPath);
  if (!allowOutsideRoot) {
    assertScenePathSafe(root, resolved);
  }
  return resolved;
}

/** Derive a display name for a scene from its file path or explicit name. */
function sceneNameFromPath(filePath) {
  return path.basename(filePath, path.extname(filePath));
}

function validateSceneObject(obj, sourceLabel = 'scene') {
  if (!isPlainObject(obj)) {
    throw new Error(`${sourceLabel}: 必须是 JSON 对象`);
  }
  if (obj.schema !== SCENE_SCHEMA) {
    throw new Error(`${sourceLabel}: 不支持的 schema ${JSON.stringify(obj.schema)}（期望 ${SCENE_SCHEMA}）`);
  }
  if (!isPlainObject(obj.setup)) {
    throw new Error(`${sourceLabel}: 缺少合法的 setup 对象`);
  }
  if (!Array.isArray(obj.steps)) {
    throw new Error(`${sourceLabel}: 缺少合法的 steps 数组`);
  }
  if (obj.setup.mock !== undefined && obj.setup.mock !== null) {
    validateMockObject(obj.setup.mock, `${sourceLabel} setup.mock`);
  }
  validateSeed(obj.setup.seed);
  if (obj.setup.frames !== undefined && (!Number.isInteger(obj.setup.frames) || obj.setup.frames <= 0)) {
    throw new Error(`${sourceLabel}: setup.frames 必须是正整数`);
  }
  if (obj.setup.scroll !== undefined && obj.setup.scroll !== null) {
    if (typeof obj.setup.scroll !== 'string' || obj.setup.scroll.trim() === '') {
      throw new Error(`${sourceLabel}: setup.scroll 必须是非空字符串或 null`);
    }
  }
  if (obj.setup.tickMs !== undefined && obj.setup.tickMs !== null) {
    if (!Number.isSafeInteger(obj.setup.tickMs) || obj.setup.tickMs < MIN_TICK_MS || obj.setup.tickMs > MAX_TICK_MS) {
      throw new Error(`${sourceLabel}: setup.tickMs 必须是 ${MIN_TICK_MS}..${MAX_TICK_MS} 的整数`);
    }
  }
  if (obj.setup.simDurationMs !== undefined && obj.setup.simDurationMs !== null) {
    if (!Number.isSafeInteger(obj.setup.simDurationMs)
      || obj.setup.simDurationMs < 0
      || obj.setup.simDurationMs > MAX_SIM_DURATION_MS) {
      throw new Error(`${sourceLabel}: setup.simDurationMs 必须是 0..${MAX_SIM_DURATION_MS} 的整数`);
    }
  }
  if (obj.setup.framesExplicit !== undefined && typeof obj.setup.framesExplicit !== 'boolean') {
    throw new Error(`${sourceLabel}: setup.framesExplicit 必须是 boolean`);
  }
  if (obj.budgets !== undefined && obj.budgets !== null) {
    if (!isPlainObject(obj.budgets)) {
      throw new Error(`${sourceLabel}: budgets 必须是对象`);
    }
    if (obj.budgets.strictSim !== undefined && typeof obj.budgets.strictSim !== 'boolean') {
      throw new Error(`${sourceLabel}: budgets.strictSim 必须是 boolean`);
    }
  }
  if (obj.simTrace !== undefined && obj.simTrace !== null) {
    validateSimTrace(obj.simTrace);
  }
  if (obj.steps.length > 0) {
    normalizeTimelineSteps(obj.steps);
  }
  return obj;
}

/**
 * Atomically persist a scene JSON object to disk (same-directory temp file +
 * rename).
 */
export function saveScene(filePath, sceneObj, { root, allowOutsideRoot = false } = {}) {
  validateSceneObject(sceneObj, filePath);
  const resolved = path.resolve(filePath);
  if (!allowOutsideRoot) {
    if (root) assertScenePathSafe(root, resolved);
    else assertLeafNotSymlink(resolved);
  }
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  if (!allowOutsideRoot) {
    if (root) assertScenePathSafe(root, resolved);
    else assertLeafNotSymlink(resolved);
  }
  const rand = Math.random().toString(36).slice(2, 10);
  const tmp = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${rand}`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(sceneObj, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, resolved);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw e;
  }
  return resolved;
}

/** Read and strictly validate a `lvglui-scene-v1` file. */
export function loadScene(filePath, { root, allowOutsideRoot = false } = {}) {
  const resolved = path.resolve(filePath);
  if (!allowOutsideRoot) {
    if (root) assertScenePathSafe(root, resolved);
    else assertLeafNotSymlink(resolved);
  }
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (e) {
    throw new Error(`无法读取剧本文件 ${resolved}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`剧本文件 JSON 解析失败 (${resolved}): ${e.message}`);
  }
  return validateSceneObject(parsed, resolved);
}

/**
 * List all saved scenes under `<ctx.root>/.lvglui/scenes/*.json`, sorted by
 * `createdAt` descending. Returns [] if the directory does not exist.
 */
export function listScenes(ctx) {
  const root = ctx?.root ? path.resolve(ctx.root) : process.cwd();
  const scenesDir = path.join(root, '.lvglui', 'scenes');
  try {
    assertScenePathSafe(root, scenesDir);
    if (!fs.lstatSync(scenesDir).isDirectory()) return [];
  } catch {
    return [];
  }

  let currentFp = null;
  try {
    currentFp = computeSceneFingerprint(ctx);
  } catch {
    currentFp = null;
  }

  const entries = fs.readdirSync(scenesDir, { withFileTypes: true });
  const items = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
    const full = path.join(scenesDir, entry.name);
    let scene;
    try {
      scene = loadScene(full, { root });
    } catch {
      continue;
    }
    const fpMatch = currentFp && scene.fingerprint
      ? diffSceneFingerprints(scene.fingerprint, currentFp).match
      : null;
    items.push({
      name: scene.name ?? sceneNameFromPath(full),
      path: full,
      createdAt: scene.createdAt ?? null,
      stepCount: Array.isArray(scene.steps) ? scene.steps.length : 0,
      page: scene.setup?.page ?? null,
      parent: scene.parent ?? null,
      fingerprintMatch: fpMatch,
      hasFailure: scene.failure !== null && scene.failure !== undefined,
    });
  }
  items.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return items;
}

function readRootScreenName(treeFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(treeFile, 'utf8'));
    const name = raw?.root?.name ?? raw?.name ?? '';
    return typeof name === 'string' && name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/**
 * Construct a `lvglui-scene-v1` object from a completed render result.
 */
export function buildSceneFromRender(ctx, renderResult, options = {}) {
  const meta = renderResult?.meta ?? {};
  const name = options.name ?? (options.scenePath ? sceneNameFromPath(options.scenePath) : 'scene');
  const display = meta.display ?? ctx.display;
  const effectiveToolchain = options.toolchain !== undefined
    ? options.toolchain
    : (renderResult?.toolchain ?? ctx?.toolchain?.kind ?? null);
  const fingerprint = options.fingerprint ?? computeSceneFingerprint(ctx, {
    width: display?.width,
    height: display?.height,
    shape: display?.shape,
    toolchain: effectiveToolchain,
  });

  const normalizedSteps = Array.isArray(options.steps)
    ? options.steps.map((s) => parseTimelineStep(s, { baseDir: options.baseDir ?? ctx.root, display }))
    : [];
  const sceneSteps = normalizedSteps.map((s) => toSceneStep(s));

  const outDir = renderResult?.metaPath ? path.dirname(renderResult.metaPath) : null;
  const hasBaseline = Boolean(renderResult && renderResult.ok !== false && renderResult.meta);

  let baseline = null;
  if (hasBaseline) {
    const interaction = renderResult.interaction ?? meta.interaction ?? null;
    const baselineSteps = [];
    const step0Screen = interaction?.initialScreen
      ?? (sceneSteps.length === 0 && renderResult.treePath ? readRootScreenName(renderResult.treePath) : null);
    baselineSteps.push({
      step: 0,
      virtualTimeMs: interaction?.initialVirtualTimeMs ?? meta.virtualTimeMs ?? (meta.frames ?? 12) * FRAME_MS,
      sha256: interaction?.initialPngSha256 ?? (sceneSteps.length === 0 ? (meta.png?.sha256 ?? null) : null),
      screen: step0Screen ?? null,
    });

    if (interaction && Array.isArray(interaction.steps)) {
      for (const s of interaction.steps) {
        const screen = outDir && s.tree ? readRootScreenName(path.join(outDir, s.tree)) : null;
        baselineSteps.push({
          step: s.step,
          virtualTimeMs: s.virtualTimeMs ?? s.captureMs ?? null,
          sha256: s.sha256 ?? null,
          screen,
        });
      }
    }

    const heapInfo = meta.memory?.lvgl
      ? {
          usedPct: meta.memory.lvgl.usedPct ?? null,
          fragPct: meta.memory.lvgl.fragPct ?? null,
        }
      : null;

    baseline = {
      virtualTimeMs: meta.virtualTimeMs ?? baselineSteps.at(-1)?.virtualTimeMs ?? null,
      finalSha256: meta.png?.sha256 ?? null,
      warnings: Array.isArray(meta.warnings) ? meta.warnings : [],
      heap: heapInfo,
      steps: baselineSteps,
    };
  }

  const budgets = {};
  if (options.maxHeapPct !== undefined && options.maxHeapPct !== null) {
    budgets.maxHeapPct = options.maxHeapPct;
  } else if (meta.budget?.heapPct !== undefined) {
    budgets.maxHeapPct = meta.budget.heapPct;
  }
  if (Array.isArray(options.expect) && options.expect.length > 0) {
    budgets.expect = options.expect;
  }
  if (options.strictSim === true) {
    budgets.strictSim = true;
  }

  const resolvedPage = options.page !== undefined ? options.page : (meta.page ?? null);
  const resolvedScroll = meta.scroll?.spec ?? options.scroll ?? null;
  const resolvedTickMs = options.tickMs ?? meta.tickMs ?? null;
  const resolvedSimDurationMs = options.simDurationMs ?? meta.simDurationMs ?? null;
  const rawSimTrace = options.simTrace ?? renderResult?.simTrace ?? null;
  const resolvedSimTrace = rawSimTrace !== null && rawSimTrace !== undefined
    ? validateSimTrace(rawSimTrace)
    : null;
  const resolvedSimMeta = options.simMeta ?? renderResult?.simMeta ?? (meta.sim
    ? {
        mode: meta.sim.mode ?? 'trace',
        eventCount: meta.sim.events ?? 0,
        setOps: meta.sim.set ?? 0,
        pushOps: meta.sim.push ?? 0,
        emittedCount: meta.sim.emittedCount ?? 0,
        emittedDropped: meta.sim.emittedDropped ?? 0,
        emittedTopics: Array.isArray(meta.sim.emittedTopics) ? meta.sim.emittedTopics : [],
      }
    : null);
  const resolvedFramesExplicit = options.framesExplicit !== undefined
    ? options.framesExplicit
    : (meta.framesExplicit ?? renderResult?.framesExplicit);

  const setup = {
    page: resolvedPage,
    scroll: resolvedScroll,
    frames: meta.frames ?? options.frames ?? 12,
    seed: validateSeed(meta.seed ?? options.seed),
    mock: meta.mock ?? options.mock ?? null,
    ...(resolvedTickMs !== null && resolvedTickMs !== FRAME_MS ? { tickMs: resolvedTickMs } : {}),
    ...(resolvedSimDurationMs !== null ? { simDurationMs: resolvedSimDurationMs } : {}),
    ...(resolvedSimDurationMs !== null && typeof resolvedFramesExplicit === 'boolean'
      ? { framesExplicit: resolvedFramesExplicit }
      : {}),
  };

  return {
    schema: SCENE_SCHEMA,
    name,
    createdAt: new Date().toISOString(),
    lvgluiVersion: readToolVersion(),
    fingerprint,
    setup,
    steps: sceneSteps,
    ...(resolvedSimTrace ? { simTrace: resolvedSimTrace } : {}),
    ...(resolvedSimMeta ? { simMeta: resolvedSimMeta } : {}),
    budgets,
    baseline,
    failure: options.failure ?? null,
    parent: options.parent ?? null,
  };
}

function diffWarnings(baselineWarnings = [], actualWarnings = []) {
  const baseSet = new Set(baselineWarnings);
  const actualSet = new Set(actualWarnings);
  return {
    added: actualWarnings.filter((w) => !baseSet.has(w)),
    removed: baselineWarnings.filter((w) => !actualSet.has(w)),
  };
}

/**
 * Deterministically replay a saved scene (optionally truncated to `toStep`
 * and/or forked with `branchMock` / `branchSteps`).
 */
export function replayScene(ctx, opts = {}) {
  const baseDir = opts.baseDir ?? process.cwd();
  const scenePath = resolveScenePath(ctx, opts.scene, {
    baseDir,
    allowOutsideRoot: opts.allowOutsideRoot === true,
  });
  const scene = loadScene(scenePath, {
    root: ctx?.root,
    allowOutsideRoot: opts.allowOutsideRoot === true,
  });
  const totalSavedSteps = scene.steps.length;

  let targetStep = totalSavedSteps;
  if (opts.toStep !== undefined && opts.toStep !== null) {
    if (!Number.isSafeInteger(opts.toStep) || opts.toStep < 0 || opts.toStep > totalSavedSteps) {
      throw new Error(`toStep 越界: 收到 ${String(opts.toStep)}，允许范围 0..${totalSavedSteps}`);
    }
    targetStep = opts.toStep;
  }

  // Prefer explicit overrides, then current project ctx.display so config edits
  // (e.g. resolution or shape) are faithfully detected in fingerprintDiff.
  const width = opts.width ?? ctx.display?.width ?? scene.fingerprint?.width;
  const height = opts.height ?? ctx.display?.height ?? scene.fingerprint?.height;
  const shape = opts.shape ?? ctx.display?.shape ?? scene.fingerprint?.shape ?? 'rect';
  const effectiveDisplay = { ...ctx.display, width, height, shape };
  const effectiveCtx = { ...ctx, display: effectiveDisplay };

  // Pre-validate saveAs before running any build/render.
  const savePath = opts.saveAs
    ? resolveScenePath(effectiveCtx, opts.saveAs, { baseDir, allowOutsideRoot: false })
    : null;

  const branchNormalized = [];
  if (opts.branchMock !== undefined && opts.branchMock !== null) {
    branchNormalized.push({
      type: 'mock',
      mock: validateMockObject(opts.branchMock, 'branchMock'),
      merge: true,
    });
  }
  if (opts.branchSteps !== undefined && opts.branchSteps !== null) {
    if (!Array.isArray(opts.branchSteps)) {
      throw new Error('branchSteps 必须是数组');
    }
    for (let i = 0; i < opts.branchSteps.length; i++) {
      try {
        branchNormalized.push(parseTimelineStep(opts.branchSteps[i], { baseDir, display: effectiveDisplay }));
      } catch (e) {
        throw new Error(`branchSteps[${i}]: ${e.message}`);
      }
    }
  }

  const branched = branchNormalized.length > 0;
  const prefixSteps = scene.steps.slice(0, targetStep).map((s) => parseTimelineStep(s, { baseDir, display: effectiveDisplay }));
  const effectiveSteps = prefixSteps.concat(branchNormalized);
  if (effectiveSteps.length > MAX_STEPS) {
    throw new Error(`重放总步数 ${effectiveSteps.length} 超过上限 ${MAX_STEPS}`);
  }

  // Only inherit saved expectations when replaying the exact unbranched full timeline.
  const hasExplicitExpect = opts.expect !== undefined;
  const effectiveExpect = hasExplicitExpect
    ? opts.expect
    : (!branched && targetStep === totalSavedSteps && Array.isArray(scene.budgets?.expect) && scene.budgets.expect.length > 0
      ? scene.budgets.expect
      : undefined);

  if (effectiveExpect !== undefined) {
    validateExpectations(effectiveExpect, { stepCount: effectiveSteps.length });
  }

  const effectiveMaxHeapPct = opts.maxHeapPct !== undefined
    ? opts.maxHeapPct
    : (scene.budgets?.maxHeapPct ?? undefined);

  let effectiveStrictSim;
  if (opts.strictSim !== undefined && opts.strictSim !== null) {
    if (typeof opts.strictSim !== 'boolean') {
      throw new Error('strictSim 必须是 boolean');
    }
    effectiveStrictSim = opts.strictSim;
  } else {
    effectiveStrictSim = scene.budgets?.strictSim === true;
  }
  if (effectiveStrictSim && !scene.simTrace) {
    throw new Error('strictSim 需要剧本包含 simTrace（该剧本未烘焙模拟事件流）');
  }

  // Page: only pass page when the saved scene explicitly recorded one.
  // If the scene requires a page but the project lost ui_page_* support, fail
  // loudly instead of silently falling back to the single-entry path.
  const savedPage = scene.setup?.page ?? null;
  let usePage;
  if (savedPage !== null) {
    if (effectiveCtx.pages?.supported !== true) {
      throw new Error(`剧本要求页面 ${JSON.stringify(savedPage)}，但当前工程不支持 ui_page_* 多页契约`);
    }
    usePage = savedPage;
  }

  const savedTickMs = scene.setup?.tickMs;
  const savedSimDurationMs = scene.setup?.simDurationMs;
  const savedFramesExplicit = scene.setup?.framesExplicit;
  let effectiveSimTrace;
  let effectiveSimDurationMs = savedSimDurationMs;
  let simInitMs;

  if (scene.simTrace) {
    const validatedTrace = validateSimTrace(scene.simTrace);
    if (!branched && targetStep === totalSavedSteps) {
      effectiveSimTrace = validatedTrace;
    } else {
      const baseVt = Array.isArray(scene.baseline?.steps)
        ? scene.baseline.steps.find((s) => s.step === targetStep)?.virtualTimeMs
        : undefined;
      const fallbackTick = savedTickMs ?? validatedTrace.tickMs ?? FRAME_MS;
      const fallbackVt = (scene.setup?.frames ?? 12) * fallbackTick
        + prefixSteps.reduce((sum, s) => sum + ((s.type === 'mock' || s.type === 'mock_clear') ? MOCK_SETTLE_MS : stepDurationMs(s)), 0);
      const branchVt = Number.isSafeInteger(baseVt) && baseVt >= 0 ? baseVt : fallbackVt;
      effectiveSimTrace = {
        ...validatedTrace,
        durationMs: branchVt,
        events: validatedTrace.events.filter((ev) => ev.t <= branchVt),
      };
      effectiveSimDurationMs = branchVt;
      if (branched && prefixSteps.length === 0) {
        simInitMs = branchVt;
      }
    }
  }

  const preserveImplicitFrames = savedSimDurationMs !== undefined
    && savedSimDurationMs !== null
    && savedFramesExplicit === false;

  const renderOpts = {
    ...(preserveImplicitFrames ? { framesExplicit: false } : { frames: scene.setup?.frames ?? 12 }),
    seed: validateSeed(scene.setup?.seed),
    mock: scene.setup?.mock ?? undefined,
    page: usePage,
    scroll: scene.setup?.scroll ?? undefined,
    shape,
    maxHeapPct: effectiveMaxHeapPct,
    rebuild: opts.noBuild === true ? false : undefined,
    outDir: opts.outDir,
    ...(savedTickMs !== undefined && savedTickMs !== null ? { tickMs: savedTickMs } : {}),
    ...(effectiveSimDurationMs !== undefined && effectiveSimDurationMs !== null ? { simDurationMs: effectiveSimDurationMs } : {}),
    ...(simInitMs !== undefined ? { simInitMs } : {}),
    ...(effectiveSimTrace ? { simTrace: effectiveSimTrace } : {}),
    ...(effectiveStrictSim ? { strictSim: true } : {}),
    ...(effectiveSteps.length > 0 ? { gestures: effectiveSteps } : {}),
  };

  const renderRes = renderProject(effectiveCtx, renderOpts);
  if (!renderRes.ok) {
    const strictSimFailed = renderRes.error?.stage === 'strict-sim';
    return {
      ok: false,
      ...(effectiveStrictSim ? { strictSimOk: strictSimFailed ? false : null } : {}),
      ...(effectiveStrictSim ? { verifyOk: false } : {}),
      scenePath,
      sceneName: scene.name ?? sceneNameFromPath(scenePath),
      render: renderRes,
      error: renderRes.error,
      diagnostics: renderRes.diagnostics,
    };
  }

  // Evaluate assertions if applicable.
  let assertions = null;
  if (effectiveExpect !== undefined) {
    const outDir = path.dirname(renderRes.metaPath);
    const readJsonSafe = (file) => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    };
    const finalTree = readJsonSafe(renderRes.treePath) ?? renderRes.tree;
    const stepTrees = (renderRes.interaction?.steps ?? []).map((s) => readJsonSafe(path.join(outDir, s.tree)));
    assertions = evaluateExpectations(effectiveExpect, {
      finalTree,
      stepTrees,
      stepDiffs: renderRes.interaction?.stepDiffs ?? [],
    });
  }

  const currentFp = computeSceneFingerprint(effectiveCtx, {
    width,
    height,
    shape,
    toolchain: opts.toolchain !== undefined ? opts.toolchain : (renderRes.toolchain ?? effectiveCtx.toolchain?.kind ?? null),
  });
  const fpDiff = diffSceneFingerprints(scene.fingerprint, currentFp);

  const baselineStep = !branched && Array.isArray(scene.baseline?.steps)
    ? (scene.baseline.steps.find((s) => s.step === targetStep) ?? null)
    : null;

  const actualSha256 = renderRes.meta?.png?.sha256 ?? null;
  const actualVirtualTimeMs = renderRes.meta?.virtualTimeMs ?? null;
  const isFullReplay = !branched && targetStep === totalSavedSteps;
  const baselineSha256 = isFullReplay
    ? (scene.baseline?.finalSha256 ?? baselineStep?.sha256 ?? null)
    : (baselineStep?.sha256 ?? null);
  const baselineVirtualTimeMs = isFullReplay
    ? (scene.baseline?.virtualTimeMs ?? baselineStep?.virtualTimeMs ?? null)
    : (baselineStep?.virtualTimeMs ?? null);
  const hasBaseline = baselineSha256 !== null || baselineVirtualTimeMs !== null;
  const pixelMatch = baselineSha256 !== null && actualSha256 !== null
    ? actualSha256 === baselineSha256
    : null;
  const virtualTimeMatch = baselineVirtualTimeMs !== null && actualVirtualTimeMs !== null
    ? actualVirtualTimeMs === baselineVirtualTimeMs
    : null;
  const determinismOk = fpDiff.match && !branched && hasBaseline
    ? (pixelMatch === true && virtualTimeMatch === true)
    : null;

  const warningsDelta = diffWarnings(scene.baseline?.warnings ?? [], renderRes.meta?.warnings ?? []);
  const baseHeap = scene.baseline?.heap ?? null;
  const actualHeap = renderRes.meta?.memory?.lvgl ?? null;
  const heapDelta = baseHeap && actualHeap
    ? {
        usedPctDelta: (actualHeap.usedPct ?? 0) - (baseHeap.usedPct ?? 0),
        fragPctDelta: (actualHeap.fragPct ?? 0) - (baseHeap.fragPct ?? 0),
      }
    : null;

  const budgetExceeded = renderRes.budget?.exceeded === true;
  const verify = opts.verify === true;
  const verifyReasons = [];
  if (verify) {
    if (fpDiff.match && !branched) {
      if (pixelMatch === false) {
        verifyReasons.push(`像素 SHA-256 不一致 (expected ${baselineSha256}, actual ${actualSha256})`);
      } else if (pixelMatch === null) {
        verifyReasons.push(`缺少第 ${targetStep} 步基线像素 SHA-256`);
      }
      if (virtualTimeMatch === false) {
        verifyReasons.push(`虚拟时间不一致 (expected ${baselineVirtualTimeMs}ms, actual ${actualVirtualTimeMs}ms)`);
      } else if (virtualTimeMatch === null) {
        verifyReasons.push(`缺少第 ${targetStep} 步基线虚拟时间`);
      }
    }
    if (assertions && !assertions.ok) {
      verifyReasons.push(`断言失败 (${assertions.failed}/${assertions.passed + assertions.failed})`);
    }
    if (budgetExceeded) {
      verifyReasons.push(`堆预算超限 (${actualHeap?.usedPct}% > ${renderRes.budget?.heapPct}%)`);
    }
    if (effectiveStrictSim && renderRes.strictSimOk === false) {
      verifyReasons.push(`严格模拟覆盖检查失败 (${renderRes.error?.message ?? 'missing sim keys/topics'})`);
    }
  }
  const strictSimOk = effectiveStrictSim ? renderRes.strictSimOk !== false : null;
  const verifyOk = verify ? verifyReasons.length === 0 && (!effectiveStrictSim || strictSimOk === true) : null;

  let savedAs = null;
  let saveBlockedReason = null;
  if (savePath) {
    const isSelfOverwrite = sameNormalizedPath(savePath, scenePath);
    if (verify && verifyOk === false && isSelfOverwrite) {
      saveBlockedReason = 'verify 失败，拒绝覆盖原黄金基线剧本（如需保存失败现场，请将 --save 指向新路径）';
    } else {
      const parent = isSelfOverwrite
        ? (scene.parent ?? null)
        : ((branched || targetStep < totalSavedSteps)
          ? { name: scene.name ?? sceneNameFromPath(scenePath), path: scenePath, fromStep: targetStep }
          : null);
      const failure = (assertions?.ok === false || budgetExceeded)
        ? {
            ...(assertions?.ok === false ? { expectFailed: assertions.results.filter((r) => !r.ok) } : {}),
            ...(budgetExceeded ? { heapBudgetExceeded: true } : {}),
          }
        : null;
      const newScene = buildSceneFromRender(effectiveCtx, renderRes, {
        name: sceneNameFromPath(savePath),
        scenePath: savePath,
        baseDir,
        fingerprint: currentFp,
        toolchain: currentFp.toolchain,
        page: savedPage,
        scroll: scene.setup?.scroll ?? null,
        frames: scene.setup?.frames ?? 12,
        seed: scene.setup?.seed ?? DEFAULT_SEED,
        mock: scene.setup?.mock ?? null,
        tickMs: savedTickMs ?? null,
        simDurationMs: effectiveSimDurationMs ?? null,
        simTrace: effectiveSimTrace ?? null,
        simMeta: scene.simMeta ?? null,
        ...(savedFramesExplicit !== undefined ? { framesExplicit: savedFramesExplicit } : {}),
        steps: effectiveSteps,
        maxHeapPct: effectiveMaxHeapPct,
        expect: effectiveExpect,
        strictSim: effectiveStrictSim,
        failure,
        parent,
      });
      saveScene(savePath, newScene, { root: effectiveCtx.root, allowOutsideRoot: false });
      savedAs = {
        name: newScene.name,
        path: savePath,
        stepCount: newScene.steps.length,
        parent,
      };
    }
  }

  const replay = {
    scenePath,
    sceneName: scene.name ?? sceneNameFromPath(scenePath),
    replayedToStep: targetStep,
    totalSavedSteps,
    branched,
    branchStepCount: branchNormalized.length,
    effectiveStepCount: effectiveSteps.length,
    fingerprintMatch: fpDiff.match,
    fingerprintDiff: fpDiff.diff,
    toolchainChanged: fpDiff.toolchainChanged,
    sourceChanged: !fpDiff.match,
    baselineSha256,
    actualSha256,
    pixelMatch,
    baselineVirtualTimeMs,
    actualVirtualTimeMs,
    virtualTimeMatch,
    determinismOk,
    warningsDelta,
    heapDelta,
    verify,
    verifyOk,
    ...(effectiveStrictSim ? { strictSimOk } : {}),
    ...(verifyReasons.length > 0 ? { verifyReasons } : {}),
    ...(savedAs ? { savedAs } : {}),
    ...(saveBlockedReason ? { saveBlockedReason } : {}),
  };

  return {
    ok: true,
    verifyOk,
    ...(effectiveStrictSim ? { strictSimOk } : {}),
    replay,
    render: renderRes,
    assertions,
    savedAs,
    ...(saveBlockedReason ? { saveBlockedReason } : {}),
    warnings: renderRes.meta?.warnings ?? [],
    diagnostics: renderRes.diagnostics,
  };
}
