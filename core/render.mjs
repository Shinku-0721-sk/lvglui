// Render a project headlessly: resolve the toolchain, generate lv_conf.h,
// build the host targets, run shot.exe for raw pixels plus the widget tree,
// encode the PNG, and write the output metadata.
//
// Deterministic: the shot binary uses a fixed frame cadence, so identical
// project + config + frame count produces an identical PNG sha256. Only
// `meta.json` carries a timestamp.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { buildHost, expectedCacheScript, readConfiguredPrebuiltLvgl } from './build.mjs';
import { buildStampPath, isBuildFresh } from './buildstamp.mjs';
import { ensureLvConf } from './lvconf.mjs';
import { findToolchain } from './toolchain.mjs';
import { parseDiagnostics } from './diagnostics.mjs';
import { readTree, compactTree, collectNames, treeWarnings } from './tree.mjs';
import { buildStepDiffs } from './stepdiff.mjs';
import { writeIfChanged, sha256File, readText } from './fsutil.mjs';
import { encodeRgb565Png } from './png.mjs';
import { fontStatus } from './font.mjs';
import { detectPages, pageFileStems } from './pages.mjs';
import { composeSheet } from './sheet.mjs';
import { FRAME_MS, normalizeTaps } from './taps.mjs';
import { DRAG_SETTLE_MS, ENC_TURN_TICK_MS, KEY_HOLD_MS, shotGestureArg } from './gestures.mjs';
import { resolveMockData } from './mock.mjs';
import {
  DEFAULT_SIM_DURATION_MS,
  DEFAULT_SIM_TICK_MS,
  DEFAULT_SIM_TIMEOUT_MS,
  MAX_SIM_DURATION_MS,
  MAX_TICK_MS,
  MIN_TICK_MS,
  runLiveBidirectionalSim,
  validateSimOptions,
  validateSimTrace,
} from './sim.mjs';
import {
  DEFAULT_SEED,
  MOCK_SETTLE_MS,
  materializeTimelineMockStepDeltas,
  normalizeTimelineSteps,
  validateSeed,
} from './scene.mjs';
import { checkManagedDirs, publishBundle } from './publish.mjs';
import { shotExeName } from './platform.mjs';

const DEFAULT_FRAMES = 12;
const SHOT_TIMEOUT_MS = 120_000;
const RESULT_LINE = /^\d+\s+\d+\s+\d+\s+/;

function writePng(file, png) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, png);
  fs.renameSync(tmp, file);
}

function readStepCoords(coordFile) {
  let text;
  try {
    text = fs.readFileSync(coordFile, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const fields = {};
  for (const token of text.trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const val = Number(token.slice(eq + 1));
    if (Number.isInteger(val)) fields[key] = val;
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

function readStepVt(vtFile) {
  let text;
  try {
    text = fs.readFileSync(vtFile, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const n = Number(text.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseLabeledUint(stdout, label) {
  const re = new RegExp(`^${label}\\s+(\\d+)$`);
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim())
    .reverse()
    .find((value) => re.test(value));
  if (!line) return null;
  const n = Number(line.split(/\s+/)[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Build the per-step interaction record. `atMs` is the virtual time when the
// step starts; `releaseMs` is when the pointer is released (gestures) and
// `captureMs` is when the post-step wait ends and the snapshot is taken.
function stepRecord(step, number, atMs, artifacts, resolved = null) {
  if (step.type === 'tap') {
    const captureMs = atMs + step.waitMs;
    const coords = step.target !== undefined
      ? (resolved && Number.isInteger(resolved.x) && Number.isInteger(resolved.y)
        ? { target: step.target, x: resolved.x, y: resolved.y }
        : (() => { throw new Error(`step ${number} (tap ${step.target}): resolved coordinates missing`); })())
      : { x: step.x, y: step.y };
    return {
      step: number,
      type: 'tap',
      ...coords,
      ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
      waitMs: step.waitMs,
      atMs,
      captureMs,
      ...artifacts,
    };
  }
  if (step.type === 'longpress') {
    const releaseMs = atMs + step.holdMs;
    const captureMs = releaseMs + step.waitMs;
    const coords = step.target !== undefined
      ? (resolved && Number.isInteger(resolved.x) && Number.isInteger(resolved.y)
        ? { target: step.target, x: resolved.x, y: resolved.y }
        : (() => { throw new Error(`step ${number} (longpress ${step.target}): resolved coordinates missing`); })())
      : { x: step.x, y: step.y };
    return {
      step: number,
      type: 'longpress',
      ...coords,
      ...(step.holdFrames !== undefined && { holdFrames: step.holdFrames }),
      holdMs: step.holdMs,
      ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
      waitMs: step.waitMs,
      atMs,
      releaseMs,
      captureMs,
      ...artifacts,
    };
  }
  if (step.type === 'swipe' || step.type === 'drag') {
    const settleMs = step.type === 'drag' ? DRAG_SETTLE_MS : 0;
    const releaseMs = atMs + step.durationMs + settleMs;
    const captureMs = releaseMs + step.waitMs;
    const coords = step.target !== undefined
      ? (resolved
        && Number.isInteger(resolved.x1) && Number.isInteger(resolved.y1)
        && Number.isInteger(resolved.x2) && Number.isInteger(resolved.y2)
        ? {
            target: step.target,
            ...(step.dir !== undefined && { dir: step.dir }),
            ...(step.percent !== undefined && { percent: step.percent }),
            x1: resolved.x1, y1: resolved.y1, x2: resolved.x2, y2: resolved.y2,
          }
        : (() => { throw new Error(`step ${number} (${step.type} ${step.target}): resolved coordinates missing`); })())
      : { x1: step.x1, y1: step.y1, x2: step.x2, y2: step.y2 };
    return {
      step: number,
      type: step.type,
      ...coords,
      ...(step.durationFrames !== undefined && { durationFrames: step.durationFrames }),
      durationMs: step.durationMs,
      ...(step.type === 'drag' && { settleMs: DRAG_SETTLE_MS }),
      ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
      waitMs: step.waitMs,
      atMs,
      releaseMs,
      captureMs,
      ...artifacts,
    };
  }
  if (step.type === 'wait') {
    const captureMs = atMs + step.waitMs;
    return {
      step: number,
      type: 'wait',
      ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
      waitMs: step.waitMs,
      atMs,
      captureMs,
      ...artifacts,
    };
  }
  if (step.type === 'key') {
    const releaseMs = atMs + KEY_HOLD_MS;
    const captureMs = releaseMs + step.waitMs;
    return {
      step: number,
      type: 'key',
      key: step.key,
      ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
      waitMs: step.waitMs,
      atMs,
      releaseMs,
      captureMs,
      ...artifacts,
    };
  }
  if (step.type === 'enc') {
    if (step.action === 'turn') {
      const releaseMs = atMs + Math.abs(step.steps) * ENC_TURN_TICK_MS;
      const captureMs = releaseMs + step.waitMs;
      return {
        step: number,
        type: 'enc',
        action: 'turn',
        steps: step.steps,
        ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
        waitMs: step.waitMs,
        atMs,
        releaseMs,
        captureMs,
        ...artifacts,
      };
    }
    const releaseMs = atMs + step.holdMs;
    const captureMs = releaseMs + step.waitMs;
    return {
      step: number,
      type: 'enc',
      action: step.action,
      ...(step.holdFrames !== undefined && { holdFrames: step.holdFrames }),
      holdMs: step.holdMs,
      ...(step.waitFrames !== undefined && { waitFrames: step.waitFrames }),
      waitMs: step.waitMs,
      atMs,
      releaseMs,
      captureMs,
      ...artifacts,
    };
  }
  if (step.type === 'mock') {
    return {
      step: number,
      type: 'mock',
      action: 'mock',
      merge: step.merge !== false,
      mock: step.mock,
      settleMs: MOCK_SETTLE_MS,
      atMs,
      captureMs: atMs + MOCK_SETTLE_MS,
      ...artifacts,
    };
  }
  if (step.type === 'mock_clear') {
    return {
      step: number,
      type: 'mock_clear',
      action: 'mock_clear',
      settleMs: MOCK_SETTLE_MS,
      atMs,
      captureMs: atMs + MOCK_SETTLE_MS,
      ...artifacts,
    };
  }
  throw new Error(`step ${number}: unknown gesture type ${JSON.stringify(step.type)}`);
}

function captureSteps(scratch, outDir, steps, geometry, initialFrames, tickMs = FRAME_MS) {
  const stepDir = path.join(outDir, 'taps');
  fs.mkdirSync(stepDir, { recursive: true });

  // Read the optional step 0 baseline captured by shot.exe before step 1.
  // Reusing an older shot.exe with --no-build simply leaves it null so Step 1
  // falls back to shaChanged: null and an empty diff instead of failing.
  let initialSnapshot = null;
  let initialPngSha256 = null;
  let initialVirtualTimeMs = readStepVt(path.join(scratch, '0.vt'));
  const baselineTreeFile = path.join(scratch, '0.json');
  const baselineRawFile = path.join(scratch, '0.bin');
  const baselineTree = readTree(baselineTreeFile);
  if (baselineTree && fs.existsSync(baselineRawFile)) {
    const baselineRawBuf = fs.readFileSync(baselineRawFile);
    const baselineRawSha = createHash('sha256').update(baselineRawBuf).digest('hex');
    const baselinePng = encodeRgb565Png(baselineRawBuf, geometry.width, geometry.height);
    initialPngSha256 = createHash('sha256').update(baselinePng).digest('hex');
    initialSnapshot = { tree: baselineTree, rawSha256: baselineRawSha };
  }
  const initialScreen = baselineTree?.root?.name || baselineTree?.name || null;

  const stepSnapshots = [];
  let atMs = initialVirtualTimeMs ?? (initialFrames * tickMs);
  const stepsOut = steps.map((step, i) => {
    const stepNumber = i + 1;
    const png = `taps/step-${stepNumber}.png`;
    const tree = `taps/step-${stepNumber}.json`;
    const rawTree = path.join(scratch, `${stepNumber}.json`);
    const parsedTree = readTree(rawTree);
    if (!parsedTree) {
      throw new Error(`step ${stepNumber} (${step.type}): widget tree missing or unreadable`);
    }
    const rawBuf = fs.readFileSync(path.join(scratch, `${stepNumber}.bin`));
    const rawSha256 = createHash('sha256').update(rawBuf).digest('hex');
    const frame = encodeRgb565Png(rawBuf, geometry.width, geometry.height);
    writePng(path.join(outDir, png), frame);
    fs.copyFileSync(rawTree, path.join(outDir, tree));
    const resolved = step.target !== undefined
      ? readStepCoords(path.join(scratch, `${stepNumber}.coord`))
      : null;
    const stepVt = readStepVt(path.join(scratch, `${stepNumber}.vt`));
    const sha256 = createHash('sha256').update(frame).digest('hex');
    stepSnapshots.push({
      step: stepNumber,
      gesture: step.type,
      ...(step.target !== undefined ? { target: step.target } : {}),
      tree: parsedTree,
      rawSha256,
    });
    const record = stepRecord(step, stepNumber, atMs, {
      png,
      tree,
      sha256,
      ...(stepVt !== null ? { virtualTimeMs: stepVt } : {}),
    }, resolved);
    atMs = record.captureMs;
    return record;
  });
  for (const file of fs.readdirSync(stepDir)) {
    const match = /^step-(\d+)\.(?:png|json)$/.exec(file);
    if (match && Number(match[1]) > steps.length) fs.rmSync(path.join(stepDir, file));
  }
  const stepDiffs = buildStepDiffs(initialSnapshot, stepSnapshots);
  return {
    initialFrames,
    frameMs: tickMs,
    ...(initialVirtualTimeMs !== null ? { initialVirtualTimeMs } : {}),
    ...(initialPngSha256 !== null ? { initialPngSha256 } : {}),
    ...(initialScreen ? { initialScreen } : {}),
    steps: stepsOut,
    stepDiffs,
  };
}

function emptyDiagnostics() {
  return {
    errors: [],
    summary: { errors: 0, warnings: 0, total: 0 },
    hints: [],
    warnings: [],
  };
}

function mergeWarnings(diagnostics, warnings) {
  if (warnings.length === 0) return diagnostics;
  const summary = diagnostics.summary ?? { errors: 0, warnings: 0, total: 0 };
  return {
    ...diagnostics,
    summary: {
      errors: summary.errors,
      warnings: summary.warnings + warnings.length,
      total: summary.total + warnings.length,
    },
    warnings: [...(diagnostics.warnings ?? []), ...warnings],
  };
}

function tail(text, limit = 4000) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `...\n${value.slice(value.length - limit)}`;
}

// One shot.exe invocation. Never throws; the caller decides what a failure
// means for the stage it is in.
function shotRun(shotPath, args, timeoutMs = SHOT_TIMEOUT_MS) {
  const started = Date.now();
  const res = spawnSync(shotPath, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return {
    elapsed: Date.now() - started,
    status: res.status,
    error: res.error ?? null,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

// Parse the trailing `<w> <h> <repaints> <path>` line shot.exe prints.
function lastResultLine(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hit = [...lines].reverse().find((line) => RESULT_LINE.test(line));
  if (!hit) return null;
  const [widthText, heightText, repaintsText] = hit.split(/\s+/);
  const width = Number(widthText);
  const height = Number(heightText);
  const repaints = Number(repaintsText);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) return null;
  return { width, height, repaints, line: hit, lines };
}

// Parse the `scroll <target|-> <x> <y>` line shot.exe prints after --scroll.
// Match from the end (like lastResultLine) so UI debug prints cannot hijack it.
export function scrollInfo(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim());
  const line = [...lines].reverse().find((value) => /^scroll\s/.test(value));
  if (!line) return null;
  const [, target, xText, yText] = line.split(/\s+/);
  const x = Number(xText);
  const y = Number(yText);
  if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
  return { target: target === '-' ? null : target, x, y };
}

// Parse the `mem total=... free=... max_used=... used_cnt=... used_pct=...
// frag_pct=...` line shot.exe prints after the frames. The numbers describe
// LVGL's own heap, which the firmware allocates from as well.
function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

// One-sentence conclusion for humans and agents; the structured fields stay
// authoritative. `usedPct` is current usage, `maxUsed` this run's peak, `free`
// is what is left at sample time.
function memorySummary(info) {
  if (!info || !Number.isFinite(info.total) || info.total <= 0) return null;
  const free = Number.isFinite(info.free) ? info.free : null;
  const maxUsed = Number.isFinite(info.maxUsed) ? info.maxUsed : null;
  const givenPct = Number.isFinite(info.usedPct) ? info.usedPct : null;
  const usedPct = givenPct ?? (free === null ? null : Math.round(((info.total - free) / info.total) * 100));
  if (free === null && maxUsed === null && usedPct === null) return null;

  const parts = [];
  if (free !== null) parts.push(`${usedPct ?? '?'}% used (${kb(info.total - free)})`);
  else if (usedPct !== null) parts.push(`${usedPct}% used`);
  if (maxUsed !== null) parts.push(`peak ${kb(maxUsed)}`);
  if (free !== null) parts.push(`${kb(free)} free`);
  return parts.length === 0
    ? `LVGL heap ${kb(info.total)}`
    : `LVGL heap ${kb(info.total)}: ${parts.join(', ')}`;
}

export function memInfo(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim());
  // Last matching line wins: shot.exe prints its own line after the frames, so
  // an earlier `printf("mem ...")` from the UI must not hijack the heap budget.
  const line = [...lines].reverse().find((value) => /^mem\s/.test(value));
  if (!line) return null;
  const fields = {};
  for (const token of line.split(/\s+/).slice(1)) {
    const [key, raw] = token.split('=');
    const n = Number(raw);
    if (key && Number.isFinite(n)) fields[key] = n;
  }
  if (fields.total === undefined) return null;
  const info = {
    total: fields.total,
    free: fields.free ?? null,
    maxUsed: fields.max_used ?? null,
    usedCount: fields.used_cnt ?? null,
    usedPct: fields.used_pct ?? null,
    fragPct: fields.frag_pct ?? null,
  };
  const summary = memorySummary(info);
  return summary === null ? info : { ...info, summary };
}

// Parse the trailing `sim events=... set=... push=... dropped=... remaining=...`
// line printed by shot.exe when --sim-trace is active (reverse scan prevents
// UI printf output from hijacking the summary).
export function simInfo(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim());
  const line = [...lines].reverse().find((value) => /^sim\s/.test(value));
  if (!line) return null;
  const fields = {};
  for (const token of line.split(/\s+/).slice(1)) {
    const [key, raw] = token.split('=');
    const n = Number(raw);
    if (key && Number.isSafeInteger(n) && n >= 0) fields[key] = n;
  }
  if (fields.events === undefined) return null;
  return {
    events: fields.events,
    set: fields.set ?? 0,
    push: fields.push ?? 0,
    dropped: fields.dropped ?? 0,
    remaining: fields.remaining ?? 0,
  };
}

// Parse the trailing `sim_cov {...}` coverage line printed by shot.exe when
// --sim-trace is active (reverse scan prevents spoofed UI printf lines).
export function simCoverageInfo(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim());
  const line = [...lines].reverse().find((value) => value.startsWith('sim_cov '));
  if (!line) return null;
  let parsed;
  try {
    parsed = JSON.parse(line.slice('sim_cov '.length).trim());
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);
  const truncated = parsed.truncated === true;
  const truncatedSets = strings(parsed.truncatedSets);
  return {
    accessedKeys: strings(parsed.accessedKeys),
    missingKeys: strings(parsed.missingKeys),
    unusedKeys: strings(parsed.unusedKeys),
    accessedTopics: strings(parsed.accessedTopics),
    missingTopics: strings(parsed.missingTopics),
    unusedTopics: strings(parsed.unusedTopics),
    ...(Array.isArray(parsed.emittedTopics) ? { emittedTopics: strings(parsed.emittedTopics) } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(truncated && truncatedSets.length > 0 ? { truncatedSets } : {}),
  };
}

// Parse the trailing `sim_emit {...}` line emitted by shot.exe in offline
// --sim-trace mode when the UI produced outbound events.
export function simEmitInfo(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim());
  const line = [...lines].reverse().find((value) => value.startsWith('sim_emit '));
  if (!line) return null;
  let parsed;
  try {
    parsed = JSON.parse(line.slice('sim_emit '.length).trim());
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const events = Array.isArray(parsed.events)
    ? parsed.events
        .filter((ev) => isPlainObject(ev) && typeof ev.topic === 'string')
        .map((ev) => ({
          t: Number.isSafeInteger(ev.t) && ev.t >= 0 ? ev.t : 0,
          topic: ev.topic,
          value: ev.value,
        }))
    : [];
  const emittedTotal = Number.isSafeInteger(parsed.emittedTotal) && parsed.emittedTotal >= 0
    ? parsed.emittedTotal
    : events.length;
  const emittedDropped = Number.isSafeInteger(parsed.emittedDropped) && parsed.emittedDropped >= 0
    ? parsed.emittedDropped
    : 0;
  return { events, emittedTotal, emittedDropped };
}

// Human-readable `[sim-missing]` / `[sim-unused]` / `[sim-truncated]` diagnostics
// for a coverage report. Kept separate from tree diagnostics so existing
// `warnings` arrays (and their tests) keep their exact shape.
export function simCoverageWarnings(coverage) {
  if (!coverage) return [];
  const warnings = [];
  if (coverage.truncated === true) {
    const detail = Array.isArray(coverage.truncatedSets) && coverage.truncatedSets.length > 0
      ? ` (truncated sets: ${coverage.truncatedSets.join(', ')})`
      : '';
    warnings.push(`[sim-truncated] coverage table reached capacity${detail}; results may be incomplete`);
  }
  if (coverage.missingKeys.length > 0 || coverage.missingTopics.length > 0) {
    const parts = [];
    if (coverage.missingKeys.length > 0) parts.push(`missing keys: ${coverage.missingKeys.join(', ')}`);
    if (coverage.missingTopics.length > 0) parts.push(`missing topics: ${coverage.missingTopics.join(', ')}`);
    warnings.push(`[sim-missing] ${parts.join('; ')}`);
  }
  if (coverage.unusedKeys.length > 0 || coverage.unusedTopics.length > 0) {
    const parts = [];
    if (coverage.unusedKeys.length > 0) parts.push(`unused keys: ${coverage.unusedKeys.join(', ')}`);
    if (coverage.unusedTopics.length > 0) parts.push(`unused topics: ${coverage.unusedTopics.join(', ')}`);
    warnings.push(`[sim-unused] ${parts.join('; ')}`);
  }
  return warnings;
}

// Evaluate --strict-sim against a parsed coverage report. When a definition
// table hit UI_MOCK_COV_CAP (`truncated: true`), do not fail strictly on
// potentially-evicted entries from that table; untruncated tables are still
// enforced strictly. Generic `truncated: true` without `truncatedSets` treats
// both definition tables as potentially incomplete.
export function evaluateStrictSim(simCoverage) {
  if (simCoverage === null) {
    return {
      ok: false,
      noCoverage: true,
      missingKeys: [],
      missingTopics: [],
    };
  }
  const hasTruncatedSets = Array.isArray(simCoverage.truncatedSets)
    && simCoverage.truncatedSets.length > 0;
  const keysDefTruncated = simCoverage.truncated === true
    && (!hasTruncatedSets || simCoverage.truncatedSets.includes('definedKeys'));
  const topicsDefTruncated = simCoverage.truncated === true
    && (!hasTruncatedSets || simCoverage.truncatedSets.includes('definedTopics'));
  const missingKeys = keysDefTruncated ? [] : simCoverage.missingKeys;
  const missingTopics = topicsDefTruncated ? [] : simCoverage.missingTopics;
  return {
    ok: missingKeys.length === 0 && missingTopics.length === 0,
    noCoverage: false,
    missingKeys,
    missingTopics,
  };
}

// Ask shot.exe for the page list (one name per line, render order). The names
// are runtime C strings, so this cannot come from a static scan.
function listPages(shotPath, buildDir) {
  const listPath = path.join(buildDir, '.pages.txt');
  try {
    fs.rmSync(listPath, { force: true });
  } catch (e) {
    return { error: `cannot clear stale page list: ${e.message}` };
  }
  const run = shotRun(shotPath, ['--list-pages', listPath]);
  if (run.error || run.status !== 0) {
    const reason = run.error ? run.error.message : `exit ${run.status}`;
    return { error: `shot.exe could not list pages (${reason}):\n${tail(`${run.stdout}\n${run.stderr}`)}` };
  }
  let text;
  try {
    text = fs.readFileSync(listPath, 'utf8');
  } catch (e) {
    return { error: `cannot read the page list ${listPath}: ${e.message}` };
  }
  const names = text.split(/\r?\n/);
  while (names.length > 0 && names[names.length - 1] === '') names.pop();
  if (names.length === 0) return { error: 'shot.exe listed zero pages' };
  return { names };
}

/**
 * Resolve `--page` for render. Numeric values are 0-based indexes into the
 * render order (the same number `--all-pages` passes to shot.exe); page names
 * win when they collide with a numeric string. Preview's window uses 1-based
 * numbers instead, because the title bar and the 1-9 keys count from 1.
 */
export function resolvePageIndex(requested, names) {
  if (Number.isInteger(requested)) {
    return requested >= 0 && requested < names.length ? requested : -1;
  }
  if (typeof requested === 'string') {
    const index = names.indexOf(requested);
    if (index >= 0) return index;
    if (/^\d+$/.test(requested)) {
      const numeric = Number(requested);
      return numeric < names.length ? numeric : -1;
    }
  }
  return -1;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requiredContext(ctx) {
  if (!isPlainObject(ctx)) return 'ctx must be an object';
  if (ctx.ok === false) {
    const problems = Array.isArray(ctx.problems) ? ctx.problems : [];
    return problems.length > 0 ? problems.join('; ') : 'project context is not ok';
  }
  for (const field of ['root', 'buildDir', 'uiDir', 'entry', 'lvConfPath']) {
    if (typeof ctx[field] !== 'string' || ctx[field] === '') {
      return `ctx.${field} is required`;
    }
  }
  if (!isPlainObject(ctx.lvgl) || typeof ctx.lvgl.dir !== 'string' || ctx.lvgl.dir === '') {
    return 'ctx.lvgl.dir is required';
  }
  if (!isPlainObject(ctx.display)
    || !Number.isInteger(ctx.display.width) || ctx.display.width <= 0
    || !Number.isInteger(ctx.display.height) || ctx.display.height <= 0) {
    return 'ctx.display.width and ctx.display.height must be positive integers';
  }
  return null;
}

function resolveToolchain(ctx) {
  const current = ctx.toolchain;
  if (isPlainObject(current)) {
    const hasBuildTools = typeof current.cmake === 'string' && current.cmake !== ''
      && typeof current.ninja === 'string' && current.ninja !== '';
    const kind = typeof current.kind === 'string' ? current.kind.toLowerCase() : '';
    if (hasBuildTools && (kind === 'gcc' || kind === 'clang' || kind === 'zig')) {
      if (typeof current.cc === 'string' && current.cc !== '') {
        return { ok: true, toolchain: current };
      }
    } else if (hasBuildTools && typeof current.vcvars === 'string' && current.vcvars !== '') {
      return { ok: true, toolchain: current };
    }
  }
  // Self-contained: the CLI is not required to pre-resolve the toolchain.
  const found = findToolchain({
    root: ctx.root,
    config: ctx.config,
    idf: ctx.idf,
    env: process.env,
  });
  if (!found.ok) {
    return {
      ok: false,
      message: `toolchain not found: ${found.problems.join('; ')}`,
    };
  }
  return {
    ok: true,
    toolchain: {
      kind: found.kind,
      cc: found.cc,
      ar: found.ar,
      vcvars: found.vcvars,
      cmake: found.cmake,
      ninja: found.ninja,
      version: found.version,
      target: found.target,
    },
  };
}

function errorLines(diagnostics, limit = 8) {
  const errors = diagnostics.errors.slice(0, limit).map((entry) => entry.message);
  return errors.length > 0 ? errors.join('; ') : null;
}

// CMake's generate step (and Ninja's own failures) produce no compiler-style
// diagnostic, so the first useful line has to be lifted out of the log by
// hand. Without it a build failure degrades to "exit 1" plus a 2000-line log.
export function firstBuildError(log, diagnostics) {
  const entry = diagnostics.errors?.[0];
  if (entry) {
    const where = entry.file ? `${entry.file}${entry.line ? `:${entry.line}` : ''}` : '';
    const code = entry.code ? ` ${entry.code}` : '';
    return `${where ? `${where}: ` : ''}${code}${entry.message}`.trim();
  }
  const line = String(log ?? '')
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => /^(CMake Error|ninja: error|error\b)/i.test(value)
      || /error [A-Z]+\d+/.test(value));
  return line ?? null;
}

/**
 * @param {object} ctx shared project context from `loadContext`
 * @param {{frames?: number, rebuild?: boolean, forceRebuild?: boolean, outDir?: string,
 *   taps?: {x: number, y: number, waitFrames?: number, waitMs?: number}[],
 *   gestures?: object[]}} [options]
 *   `taps` and `gestures` are mutually exclusive; a gesture step is one of the
 *   five typed steps from core/gestures.mjs. `rebuild:false` reuses an existing
 *   shot.exe; a missing shot.exe still builds. By default (or with
 *   `rebuild:true`) a conservative Fast Skip fingerprint is checked first and
 *   the build is skipped only when every tracked input is unchanged;
 *   `forceRebuild:true` always runs buildHost.
 * @returns {{ok: boolean, png: Buffer|null, pngPath: string|null,
 *   tree: object|null, treePath: string|null, meta: object|null,
 *   metaPath: string|null, diagnostics: object, names: string[],
 *   buildMs: number, shotMs: number, encodeMs: number,
 *   error: {stage: string, message: string}|null}}
 */
function prepareRenderPlan(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const isSimLive = opts._simLive === true;
  const warnings = [];

  const result = {
    ok: false,
    png: null,
    pngPath: null,
    tree: null,
    treePath: null,
    meta: null,
    metaPath: null,
    diagnostics: emptyDiagnostics(),
    names: [],
    pages: [],
    page: null,
    scroll: null,
    memory: null,
    budget: null,
    mock: null,
    buildMs: 0,
    shotMs: 0,
    encodeMs: 0,
    error: null,
  };

  // Set while a taps render holds a private stage directory; every early return
  // goes through fail(), so cleanup cannot be forgotten on a failure path.
  let stageCleanup = null;
  // Set while a mock render holds a private temp JSON file outside buildDir so
  // mock data changes never invalidate Fast Skip or dirty the project tree.
  let mockCleanup = null;
  const cleanupTemp = () => {
    if (stageCleanup) {
      try {
        stageCleanup();
      } catch {
        // Best effort: a leftover private stage directory is not a bundle file.
      }
      stageCleanup = null;
    }
    if (mockCleanup) {
      try {
        mockCleanup();
      } catch {
        // Best effort: OS temp cleanup removes any leftover mock file.
      }
      mockCleanup = null;
    }
  };
  const fail = (stage, message, diagnostics = result.diagnostics, extra = null) => {
    cleanupTemp();
    result.ok = false;
    result.diagnostics = diagnostics;
    result.error = { stage, message, ...(extra ?? {}) };
    return result;
  };

  const invalid = requiredContext(ctx);
  if (invalid) return fail('ctx', invalid);

  if (opts.shape !== undefined && opts.shape !== 'rect' && opts.shape !== 'round') {
    return fail('ctx', `--shape must be "rect" or "round", got ${JSON.stringify(opts.shape)}`);
  }
  const displayShape = opts.shape ?? ctx.display?.shape ?? 'rect';
  const effectiveDisplay = { ...ctx.display, shape: displayShape };

  let effectiveSeed = DEFAULT_SEED;
  try {
    effectiveSeed = validateSeed(opts.seed);
  } catch (e) {
    return fail('ctx', e.message);
  }

  const hasTaps = opts.taps !== undefined;
  const hasGestures = opts.gestures !== undefined;
  if (hasTaps && hasGestures) {
    return fail('taps', 'taps and gestures cannot be combined; pass only one');
  }
  let steps;
  try {
    steps = hasGestures
      ? normalizeTimelineSteps(opts.gestures, { baseDir: opts.mockBaseDir ?? ctx.root, display: ctx.display })
      : normalizeTaps(opts.taps, ctx.display).map((tap) => ({ type: 'tap', ...tap }));
  } catch (e) {
    return fail('taps', e.message);
  }
  if (steps.length > 0 && opts.allPages === true) {
    const what = hasGestures ? 'gestures' : 'taps';
    return fail('taps', `${what} cannot be combined with --all-pages; render one page at a time`);
  }

  const outDirOption = opts.outDir ?? ctx.outDir;
  if (typeof outDirOption !== 'string' || outDirOption === '') {
    return fail('output', 'ctx.outDir is required');
  }
  const outDir = path.resolve(outDirOption);
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (e) {
    return fail('output', `cannot create output directory ${outDir}: ${e.message}`);
  }

  // --scroll is a usage-level contract: reject bad combinations before any
  // build or shot.exe run, so a typo cannot cost a compile.
  const scrollSpec = opts.scroll === undefined || opts.scroll === null
    ? null
    : String(opts.scroll);
  if (scrollSpec !== null && scrollSpec === '') {
    return fail('scroll', '--scroll needs a value: <y>, <name>=<y> or <name>=bottom');
  }
  if (scrollSpec !== null && opts.allPages === true) {
    return fail(
      'scroll',
      '--scroll cannot be combined with --all-pages: pages scroll independently; '
        + 'render one page at a time, or pass the target name explicitly.',
    );
  }

  const budgetPct = opts.maxHeapPct === undefined || opts.maxHeapPct === null
    ? null
    : Number(opts.maxHeapPct);
  if (budgetPct !== null && (!Number.isInteger(budgetPct) || budgetPct < 1 || budgetPct > 100)) {
    return fail('budget', '--max-heap-pct must be an integer between 1 and 100');
  }
  if (budgetPct !== null && opts.allPages === true) {
    return fail(
      'budget',
      '--max-heap-pct cannot be combined with --all-pages: each page is measured in its '
        + 'own process; render pages one at a time.',
    );
  }

  let simTrace = null;
  let simMeta = isPlainObject(opts.simMeta) ? opts.simMeta : null;
  const hasSimCmd = opts.sim !== undefined && opts.sim !== null;
  const hasSimTrace = opts.simTrace !== undefined && opts.simTrace !== null;
  if (hasSimCmd && hasSimTrace) {
    return fail('sim', 'sim and simTrace cannot be combined; pass only one');
  }
  if (hasSimCmd && !isSimLive) {
    return fail('sim', 'renderProject() is synchronous; call await renderProjectAsync() when passing options.sim');
  }
  let effectiveTickMs = null;
  if (opts.tickMs !== undefined && opts.tickMs !== null) {
    if (!Number.isSafeInteger(opts.tickMs) || opts.tickMs < MIN_TICK_MS || opts.tickMs > MAX_TICK_MS) {
      return fail('sim', `tickMs must be an integer between ${MIN_TICK_MS} and ${MAX_TICK_MS}`);
    }
    effectiveTickMs = opts.tickMs;
  }
  let effectiveSimDurationMs = null;
  if (opts.simDurationMs !== undefined && opts.simDurationMs !== null) {
    if (!Number.isSafeInteger(opts.simDurationMs) || opts.simDurationMs < 0 || opts.simDurationMs > MAX_SIM_DURATION_MS) {
      return fail('sim', `simDurationMs must be an integer between 0 and ${MAX_SIM_DURATION_MS}`);
    }
    effectiveSimDurationMs = opts.simDurationMs;
  }
  if (hasSimTrace) {
    try {
      simTrace = validateSimTrace(opts.simTrace);
    } catch (e) {
      return fail('sim', e.message);
    }
    if (effectiveTickMs === null) effectiveTickMs = simTrace.tickMs;
    if (effectiveSimDurationMs === null) effectiveSimDurationMs = simTrace.durationMs;
  }
  let effectiveSimInitMs = null;
  if (opts.simInitMs !== undefined && opts.simInitMs !== null) {
    if (!Number.isSafeInteger(opts.simInitMs) || opts.simInitMs < 0 || opts.simInitMs > MAX_SIM_DURATION_MS) {
      return fail('sim', `simInitMs must be an integer between 0 and ${MAX_SIM_DURATION_MS}`);
    }
    effectiveSimInitMs = opts.simInitMs;
  }
  if ((simTrace !== null || effectiveSimDurationMs !== null) && opts.allPages === true) {
    return fail('sim', 'sim / simTrace cannot be combined with --all-pages; render one page at a time');
  }
  if (opts.strictSim !== undefined && typeof opts.strictSim !== 'boolean') {
    return fail('sim', 'strictSim must be a boolean');
  }
  const strictSim = opts.strictSim === true;
  if (strictSim && simTrace === null && !isSimLive) {
    return fail('sim', 'strictSim requires sim or simTrace');
  }
  // Expose sim context immediately so save-on-fail preserves it even when
  // shot or taps stages fail.
  result.simTrace = simTrace;
  result.simMeta = simMeta;
  result.tickMs = effectiveTickMs;
  result.simDurationMs = effectiveSimDurationMs;

  let mockData = null;
  try {
    mockData = resolveMockData({
      mock: opts.mock,
      mockFile: opts.mockFile,
      baseDir: opts.mockBaseDir ?? ctx.root,
    });
  } catch (e) {
    return fail('mock', e.message);
  }
  result.mock = mockData;

  // Font coverage belongs in the render result: a stale subset shows up as
  // boxes in the PNG with no other clue. Only the generated project font has a
  // known character set; mode=off is an explicit choice and stays quiet.
  let fontReport = null;
  if (ctx.config?.font?.mode === 'project') {
    const status = fontStatus(ctx);
    const missing = status.missing ?? [];
    fontReport = {
      mode: 'project',
      file: ctx.config.font.file ?? null,
      glyphs: status.glyphs ?? 0,
      missing,
    };
    if (!status.ok) {
      warnings.push(`工程字体不可用：${(status.problems ?? ['未知原因']).join('；')}`);
    } else if (missing.length > 0) {
      const shown = missing.slice(0, 16).map((cp) => `U+${cp.toString(16).toUpperCase()}`);
      warnings.push(
        `工程字体缺 ${missing.length} 个字符（${shown.join(' ')}${missing.length > shown.length ? ' …' : ''}）；`
          + `运行 lvglui font add --project ${ctx.root} 重新生成`,
      );
    }
  }

  const shotBin = shotExeName();
  const shotPath = path.join(ctx.buildDir, shotBin);
  const rawPath = path.join(ctx.buildDir, '.fb.bin');
  const pngPath = path.join(outDir, 'shot.png');
  const treePath = path.join(outDir, 'tree.json');
  const metaPath = path.join(outDir, 'meta.json');
  result.pngPath = pngPath;
  result.treePath = treePath;
  result.metaPath = metaPath;

  const hasExplicitFrames = opts.framesExplicit === false
    ? false
    : (Number.isInteger(opts.frames) && opts.frames > 0);
  const frameCount = Number.isInteger(opts.frames) && opts.frames > 0
    ? opts.frames
    : DEFAULT_FRAMES;
  result.framesExplicit = hasExplicitFrames;
  const rebuild = opts.rebuild !== false;
  const forceRebuild = opts.forceRebuild === true;
  // Resolve the toolchain only when a build is actually needed: a warm
  // rebuild:false run must succeed on a machine without MSVC/CMake/Ninja.
  const shotExisted = fs.existsSync(shotPath);
  const needsBuild = rebuild || !shotExisted;
  let builtBecauseMissing = false;
  let activeToolchainKind = ctx.toolchain?.kind ?? null;

  // One build attempt: records buildMs and turns a busy/failed result into the
  // structured render error used by CLI and MCP.
  const runBuild = (buildCtx) => {
    const build = buildHost(buildCtx, { targets: ['shot'] });
    result.buildMs = build.durationMs;
    if (!build.ok && build.busy) {
      const merged = mergeWarnings(emptyDiagnostics(), warnings);
      return fail(
        'build',
        String(build.stderr || '').trim() || 'another lvglui build is running',
        merged,
        {
          code: 'BUILD_BUSY',
          holder: build.busy.holder ?? null,
          hint: 'close the preview window (or call preview_ui with stop) and retry; '
            + 'nothing is wrong with the project or with file permissions',
        },
      );
    }
    if (!build.ok) {
      let log = build.stderr;
      try {
        // cmd.exe writes the log in the OEM code page (GBK on Chinese Windows);
        // readText falls back to GBK when the bytes are not valid UTF-8.
        const logged = build.logPath ? readText(build.logPath) : null;
        if (logged) log = logged;
      } catch {
        // fall back to captured stderr
      }
      const diagnostics = parseDiagnostics(log, { root: ctx.root, toolDir: ctx.toolDir });
      const merged = mergeWarnings(diagnostics, warnings);
      const summary = errorLines(merged);
      const buildLog = typeof build.logPath === 'string' && build.logPath !== ''
        ? build.logPath
        : tail(build.stderr);
      const firstError = firstBuildError(log, merged);
      return fail(
        'build',
        `build failed (exit ${build.exitCode ?? '?'})${summary ? `: ${summary}` : ''}`,
        merged,
        {
          code: 'BUILD_FAILED',
          diagnostics: merged,
          buildLog,
          firstError,
        },
      );
    }
    return null;
  };

  if (needsBuild) {
    if (rebuild && !forceRebuild) {
      // Smart default: prepare lv_conf.h (writeIfChanged, ~10ms) and skip the
      // whole build only when the conservative Fast Skip fingerprint matches.
      // Any missing/changed/newer input falls back to a normal build.
      try {
        ensureLvConf(ctx, warnings);
      } catch (e) {
        return fail('lvconf', `cannot create lv_conf.h: ${e.message}`);
      }
      const resolved = resolveToolchain(ctx);
      if (!resolved.ok) return fail('toolchain', resolved.message);
      activeToolchainKind = resolved.toolchain?.kind ?? activeToolchainKind;
      const buildCtx = { ...ctx, toolchain: resolved.toolchain };
      let fresh = false;
      try {
        const prebuiltLvgl = readConfiguredPrebuiltLvgl(ctx.buildDir);
        fresh = isBuildFresh(ctx, buildCtx, {
          cacheText: expectedCacheScript(buildCtx, { prebuiltLvgl }),
          cacheScriptPath: path.join(ctx.buildDir, 'lvglui.cmake'),
          prebuiltLvgl,
        });
      } catch {
        fresh = false;
      }
      if (!fresh) {
        const failure = runBuild(buildCtx);
        if (failure) return failure;
      }
    } else {
      const resolved = resolveToolchain(ctx);
      if (!resolved.ok) return fail('toolchain', resolved.message);
      activeToolchainKind = resolved.toolchain?.kind ?? activeToolchainKind;
      const buildCtx = { ...ctx, toolchain: resolved.toolchain };
      try {
        ensureLvConf(ctx, warnings);
      } catch (e) {
        return fail('lvconf', `cannot create lv_conf.h: ${e.message}`);
      }
      const failure = runBuild(buildCtx);
      if (failure) return failure;
      builtBecauseMissing = !rebuild;
    }
  } else if (!activeToolchainKind) {
    try {
      const stamp = JSON.parse(fs.readFileSync(buildStampPath(ctx.buildDir), 'utf8'));
      if (typeof stamp?.fingerprint?.toolchain?.kind === 'string' && stamp.fingerprint.toolchain.kind !== '') {
        activeToolchainKind = stamp.fingerprint.toolchain.kind;
      }
    } catch {
      // Optional metadata only.
    }
  }

  if (!fs.existsSync(shotPath)) {
    return fail('build', `${shotBin} not found after build: ${shotPath}`);
  }

  // Write resolved mock data, dynamic mid-timeline mock snapshots, and any
  // baked sim-trace JSON into a private OS temp dir so none of them ever enter
  // buildDir or invalidate Fast Skip.
  let mockFilePath = null;
  let simTraceFilePath = null;
  let timelineMockFiles = new Map();
  const hasDynamicMock = steps.some((step) => step.type === 'mock');
  if (mockData !== null || hasDynamicMock || simTrace !== null) {
    try {
      const mockScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-mock-'));
      mockCleanup = () => fs.rmSync(mockScratch, { recursive: true, force: true });
      if (mockData !== null) {
        mockFilePath = path.join(mockScratch, 'mock.json');
        fs.writeFileSync(mockFilePath, `${JSON.stringify(mockData)}\n`, 'utf8');
      }
      if (hasDynamicMock) {
        timelineMockFiles = materializeTimelineMockStepDeltas(steps, mockScratch);
      }
      if (simTrace !== null) {
        simTraceFilePath = path.join(mockScratch, 'sim-trace.json');
        fs.writeFileSync(simTraceFilePath, `${JSON.stringify(simTrace)}\n`, 'utf8');
      }
    } catch (e) {
      return fail('mock', `cannot prepare temporary mock/sim file: ${e.message}`);
    }
  }

  // A stale tree would let `--tree` silently failing pass on old state, so the
  // tree (and the raw framebuffer) must be produced fresh by this run. A
  // interaction render is excluded: its artifacts are staged privately and published
  // together, so clearing the previous successful bundle here would destroy it
  // before this run has produced anything.
  if (steps.length === 0) {
    try {
      fs.rmSync(treePath, { force: true });
      fs.rmSync(rawPath, { force: true });
    } catch (e) {
      return fail('shot', `cannot clear stale render artifacts: ${e.message}`);
    }
  }

  // ---- optional multi-page rendering -----------------------------------
  // Page names are runtime C strings, so the list comes from shot.exe. A
  // project without the contract keeps the exact single-shot path below:
  // same files, same pixels, same meta shape.
  const pagesInfo = isPlainObject(ctx.pages) ? ctx.pages : detectPages(ctx.sources ?? []);
  const wantsAll = opts.allPages === true;
  const requestedPage = opts.page === undefined || opts.page === null ? null : opts.page;
  if ((wantsAll || requestedPage !== null) && !pagesInfo.supported) {
    return fail(
      'pages',
      'this UI does not define the optional page contract '
        + '(int ui_page_count(void); const char *ui_page_name(int index); '
        + 'lv_obj_t *ui_page_show(int index, lv_obj_t *parent)). '
        + 'Drop --page/--all-pages, or add the three functions to the UI component.',
    );
  }

  let pageNames = null;
  if (wantsAll || requestedPage !== null) {
    const listed = listPages(shotPath, ctx.buildDir);
    if (listed.error) return fail('pages', listed.error, mergeWarnings(result.diagnostics, warnings));
    pageNames = listed.names;
  }

  let pageIndex = null;
  if (requestedPage !== null) {
    pageIndex = resolvePageIndex(requestedPage, pageNames);
    if (pageIndex < 0) {
      return fail(
        'pages',
        `unknown page ${JSON.stringify(requestedPage)}; pages: ${pageNames.join(', ')}`,
      );
    }
  }

  if (wantsAll) {
    const stems = pageFileStems(pageNames);
    const sheetFile = 'shot-sheet.png';
    const sheetPath = path.join(outDir, sheetFile);

    // Renamed/removed pages must not leave stale images behind.
    try {
      for (const entry of fs.readdirSync(outDir)) {
        // Superseded single-page outputs must not sit next to a fresh sheet
        // looking current.
        if (entry === 'shot.png' || entry === 'tree.json'
          || /^shot-.+\.png$/.test(entry) || /^tree-.+\.json$/.test(entry)) {
          fs.rmSync(path.join(outDir, entry), { force: true });
        }
      }
    } catch (e) {
      return fail('pages', `cannot clear stale page artifacts: ${e.message}`);
    }

    const records = [];
    const frames = [];
    for (let i = 0; i < pageNames.length; i++) {
      const name = pageNames[i];
      const stem = stems[i];
      const rawFile = path.join(ctx.buildDir, `.fb-page-${i}.bin`);
      const treeFile = path.join(outDir, `tree-${stem}.json`);
      const pngFile = path.join(outDir, `shot-${stem}.png`);
      try {
        fs.rmSync(rawFile, { force: true });
        fs.rmSync(treeFile, { force: true });
      } catch (e) {
        return fail('pages', `cannot clear stale artifacts for page ${JSON.stringify(name)}: ${e.message}`);
      }

      const pageArgs = [
        '--raw', rawFile,
        '--frames', String(frameCount),
        '--tree', treeFile,
        '--page', String(i),
      ];
      if (effectiveTickMs !== null) pageArgs.push('--tick-ms', String(effectiveTickMs));
      if (displayShape === 'round') pageArgs.push('--round');
      if (mockFilePath !== null) pageArgs.push('--mock-file', mockFilePath);
      pageArgs.push('--seed', String(effectiveSeed));
      const run = shotRun(shotPath, pageArgs);
      result.shotMs += run.elapsed;
      if (run.error || run.status !== 0) {
        const reason = run.error ? run.error.message : `exit ${run.status}`;
        return fail(
          'shot',
          `page ${JSON.stringify(name)} failed (${reason}):\n${tail(`${run.stdout}\n${run.stderr}`)}`,
          mergeWarnings(result.diagnostics, warnings),
        );
      }
      const geometry = lastResultLine(run.stdout);
      const pageMemory = memInfo(run.stdout);
      if (!geometry) {
        return fail(
          'shot',
          `page ${JSON.stringify(name)} did not report the framebuffer geometry. stdout: ${run.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-3)
            .join(' | ')}`,
          mergeWarnings(result.diagnostics, warnings),
        );
      }
      if (geometry.width !== ctx.display.width || geometry.height !== ctx.display.height) {
        warnings.push(
          `page ${JSON.stringify(name)} is ${geometry.width}x${geometry.height} but ctx.display is ${ctx.display.width}x${ctx.display.height}`,
        );
      }

      let fb;
      let png;
      const encodeStarted = Date.now();
      try {
        fb = fs.readFileSync(rawFile);
        png = encodeRgb565Png(fb, geometry.width, geometry.height);
      } catch (e) {
        return fail('encode', `page ${JSON.stringify(name)}: ${e.message}`, mergeWarnings(result.diagnostics, warnings));
      }
      try {
        const tmp = `${pngFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, png);
        fs.renameSync(tmp, pngFile);
      } catch (e) {
        return fail('encode', `cannot write PNG ${pngFile}: ${e.message}`, mergeWarnings(result.diagnostics, warnings));
      }
      result.encodeMs += Date.now() - encodeStarted;

      const rawTree = readTree(treeFile);
      if (!rawTree) {
        return fail('tree', `widget tree missing or unreadable: ${treeFile}`, mergeWarnings(result.diagnostics, warnings));
      }
      const compact = compactTree(rawTree);
      const truncated = compact.truncated === true || rawTree.truncated === true;
      if (truncated) compact.truncated = true;
      const totalNodes = Number.isInteger(rawTree.nodes) ? rawTree.nodes : compact.nodes;
      for (const warning of treeWarnings(rawTree, { w: geometry.width, h: geometry.height, shape: displayShape })) {
        warnings.push(`page ${JSON.stringify(name)}: ${warning}`);
      }

      let sha256;
      try {
        sha256 = sha256File(pngFile);
      } catch (e) {
        return fail('meta', `cannot hash ${pngFile}: ${e.message}`, mergeWarnings(result.diagnostics, warnings));
      }

      records.push({
        name,
        stem,
        png: `shot-${stem}.png`,
        tree: `tree-${stem}.json`,
        sha256,
        bytes: png.length,
        nodes: compact.nodes,
        totalNodes,
        truncated,
        width: geometry.width,
        height: geometry.height,
        repaints: geometry.repaints,
        ...(pageMemory ? { memory: pageMemory } : {}),
        compact,
        rawTree,
      });
      frames.push({ name, fb, width: geometry.width, height: geometry.height });
      try {
        fs.rmSync(rawFile, { force: true });
      } catch {
        // best effort: the next run overwrites it anyway
      }
    }

    let sheet;
    let sheetPng;
    const sheetStarted = Date.now();
    try {
      sheet = composeSheet(frames);
      if (!sheet) throw new Error('composeSheet returned null');
      sheetPng = encodeRgb565Png(sheet.fb, sheet.width, sheet.height);
      const tmp = `${sheetPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, sheetPng);
      fs.renameSync(tmp, sheetPath);
    } catch (e) {
      return fail('sheet', `cannot compose the contact sheet: ${e.message}`, mergeWarnings(result.diagnostics, warnings));
    }
    result.encodeMs += Date.now() - sheetStarted;

    let sheetSha256;
    try {
      sheetSha256 = sha256File(sheetPath);
    } catch (e) {
      return fail('meta', `cannot hash ${sheetPath}: ${e.message}`, mergeWarnings(result.diagnostics, warnings));
    }

    const diagnostics = mergeWarnings(result.diagnostics, warnings);
    const names = [...new Set(records.flatMap((record) => collectNames(record.rawTree)))].sort();
    const first = records[0];

    // Each page is its own process, so the heap is measured per page. The
    // top-level value is the worst page: that is the one to optimize.
    const memoryRows = records
      .filter((record) => record.memory)
      .map((record) => ({ page: record.name, ...record.memory }));
    const worstMemory = memoryRows.reduce(
      (best, row) => (best === null || (row.usedPct ?? 0) > (best.usedPct ?? 0) ? row : best),
      null,
    );
    const allPagesMemory = memoryRows.length > 0
      ? { lvgl: worstMemory, perPage: memoryRows }
      : null;

    result.ok = true;
    result.png = sheetPng;
    result.pngPath = sheetPath;
    result.tree = first.compact;
    result.treePath = path.join(outDir, first.tree);
    result.names = names;
    result.diagnostics = diagnostics;
    result.pages = records.map(({ compact, rawTree, ...record }) => record);
    result.memory = allPagesMemory;
    result.artifact = { png: sheetFile, bytes: sheetPng.length, sha256: sheetSha256 };

    const meta = {
      version: 1,
      project: ctx.root,
      uiDir: ctx.uiDir,
      entry: ctx.entry,
      display: effectiveDisplay,
      lvgl: ctx.lvgl.version ?? null,
      idf: ctx.idf?.version ?? null,
      frames: frameCount,
      seed: effectiveSeed,
      ...(effectiveTickMs !== null ? { tickMs: effectiveTickMs } : {}),
      allPages: true,
      ...(fontReport ? { font: fontReport } : {}),
      ...(allPagesMemory ? { memory: allPagesMemory } : {}),
      ...(mockData ? { mock: mockData } : {}),
      artifact: { png: sheetFile, bytes: sheetPng.length, sha256: sheetSha256 },
      buildMs: result.buildMs,
      shotMs: result.shotMs,
      encodeMs: result.encodeMs,
      png: { file: sheetFile, bytes: sheetPng.length, sha256: sheetSha256 },
      sheet: {
        cols: sheet.cols,
        rows: sheet.rows,
        gap: sheet.gap,
        scale: sheet.scale,
        width: sheet.width,
        height: sheet.height,
      },
      pages: result.pages,
      tree: {
        file: first.tree,
        nodes: first.nodes,
        totalNodes: first.totalNodes,
        truncated: first.truncated,
      },
      diagnostics: {
        errors: diagnostics.summary.errors,
        warnings: diagnostics.summary.warnings,
      },
      warnings: diagnostics.warnings,
      at: new Date().toISOString(),
    };
    if (builtBecauseMissing) meta.builtBecauseMissing = true;

    try {
      writeIfChanged(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (e) {
      return fail('meta', `cannot write meta ${metaPath}: ${e.message}`, diagnostics);
    }
    result.meta = meta;
    result.seed = effectiveSeed;
    result.toolchain = activeToolchainKind;
    cleanupTemp();
    return result;
  }

  // An interaction render prepares every managed file inside a private stage
  // directory and publishes them in one step, so a failure leaves the previous
  // successful bundle exactly as it was. Static renders keep writing straight
  // to outDir: their behaviour, files and meta shape are unchanged.
  let stageRoot = null;
  if (steps.length > 0) {
    try {
      // mkdtemp keeps the stage on the same volume as outDir (rename needs
      // that) and never collides with a concurrent or earlier run.
      stageRoot = fs.mkdtempSync(path.join(outDir, '.stage-'));
    } catch (e) {
      return fail('publish', `cannot create the staging directory in ${outDir}: ${e.message}`);
    }
  }
  // Raw framebuffer and host tree of this run; never a previously published file.
  const workRawPath = stageRoot === null ? rawPath : path.join(stageRoot, 'fb.bin');
  const workTreePath = stageRoot === null ? treePath : path.join(stageRoot, 'tree.json');
  const stagedOutDir = stageRoot === null ? outDir : stageRoot;
  // The PNG this run encodes; for taps it lives in the private stage.
  const stagedPngPath = stageRoot === null ? pngPath : path.join(stageRoot, 'shot.png');
  if (stageRoot !== null) {
    // Registered first so every failure path from here on cleans the stage up.
    stageCleanup = () => fs.rmSync(stageRoot, { recursive: true, force: true });
  }

  const shotArgs = ['--raw', workRawPath, '--tree', workTreePath];
  if ((simTrace === null && !isSimLive) || hasExplicitFrames) {
    shotArgs.push('--frames', String(frameCount));
  }
  if (effectiveTickMs !== null) shotArgs.push('--tick-ms', String(effectiveTickMs));
  if (isSimLive) shotArgs.push('--sim-live');
  else if (simTraceFilePath !== null) shotArgs.push('--sim-trace', simTraceFilePath);
  if (effectiveSimDurationMs !== null) shotArgs.push('--sim-duration', String(effectiveSimDurationMs));
  if (effectiveSimInitMs !== null) shotArgs.push('--sim-init-ms', String(effectiveSimInitMs));
  if (displayShape === 'round') shotArgs.push('--round');
  if (mockFilePath !== null) shotArgs.push('--mock-file', mockFilePath);
  shotArgs.push('--seed', String(effectiveSeed));
  if (pageIndex !== null) shotArgs.push('--page', String(pageIndex));
  if (scrollSpec !== null) shotArgs.push('--scroll', scrollSpec);
  let scratch = null;
  try {
    if (steps.length > 0) {
      scratch = fs.mkdtempSync(path.join(ctx.buildDir, '.tap-'));
      if (steps.every((step) => step.type === 'tap' && step.target === undefined)) {
        // Keep the original protocol for pixel tap-only sequences so an older
        // shot.exe that only knows --tap keeps working unchanged. Any @name
        // gesture must always use --gesture / --gesture-out.
        shotArgs.push('--tap-out', scratch);
        for (const { x, y, waitMs } of steps) shotArgs.push('--tap', `${x},${y},${waitMs}`);
      }
      else {
        shotArgs.push('--gesture-out', scratch);
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          if (step.type === 'mock') {
            const entry = timelineMockFiles.get(i);
            const prefix = entry.merge ? 'mock_merge' : 'mock';
            shotArgs.push('--gesture', `${prefix}:${entry.path}`);
          } else if (step.type === 'mock_clear') {
            shotArgs.push('--gesture', 'mock_clear');
          } else {
            shotArgs.push('--gesture', shotGestureArg(step));
          }
        }
      }
    }
  } catch (e) {
    if (scratch) {
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    const hint = rebuild ? '' : ' Rebuild shot.exe if it predates tap/gesture support.';
    return fail('taps', `${e.message}.${hint}`, mergeWarnings(result.diagnostics, warnings));
  }

  return {
    done: false,
    ctx,
    result,
    fail,
    cleanupTemp,
    warnings,
    displayShape,
    effectiveDisplay,
    effectiveSeed,
    effectiveTickMs,
    effectiveSimDurationMs,
    hasExplicitFrames,
    frameCount,
    rebuild,
    builtBecauseMissing,
    activeToolchainKind,
    strictSim,
    simTrace,
    simMeta,
    isSimLive,
    scrollSpec,
    budgetPct,
    fontReport,
    mockData,
    pageIndex,
    pageNames,
    steps,
    outDir,
    rawPath,
    pngPath,
    treePath,
    metaPath,
    stageRoot,
    workRawPath,
    workTreePath,
    stagedOutDir,
    stagedPngPath,
    shotPath,
    shotArgs,
    scratch,
    getStageCleanup: () => stageCleanup,
    clearStageCleanup: () => { stageCleanup = null; },
  };
}

function finalizeRenderPlan(plan, shot, { liveSim = null } = {}) {
  const {
    ctx,
    result,
    fail,
    cleanupTemp,
    warnings,
    displayShape,
    effectiveDisplay,
    effectiveSeed,
    effectiveTickMs,
    effectiveSimDurationMs,
    hasExplicitFrames,
    frameCount,
    rebuild,
    builtBecauseMissing,
    activeToolchainKind,
    strictSim,
    scrollSpec,
    budgetPct,
    fontReport,
    mockData,
    pageIndex,
    pageNames,
    steps,
    outDir,
    rawPath,
    pngPath,
    treePath,
    metaPath,
    stageRoot,
    workRawPath,
    workTreePath,
    stagedOutDir,
    stagedPngPath,
    scratch,
  } = plan;
  const simTrace = liveSim?.simTrace ?? plan.simTrace;
  const simMeta = liveSim?.simMeta ?? plan.simMeta;
  if (simTrace) result.simTrace = simTrace;
  if (simMeta) result.simMeta = simMeta;

  let geometry;
  let interaction = null;
  try {
    result.shotMs = shot.elapsed;
    const shotOutput = `${shot.stdout}\n${shot.stderr}`;
    if (shot.error || shot.status !== 0) {
      const reason = shot.error ? shot.error.message : `exit ${shot.status}`;
      if (shot.status === 2 && scrollSpec !== null && /scroll failed/i.test(shotOutput)) {
        return fail('scroll', `--scroll ${JSON.stringify(scrollSpec)} failed:\n${tail(shotOutput)}`,
          mergeWarnings(result.diagnostics, warnings));
      }
      return fail('shot', `shot.exe failed (${reason}):\n${tail(shotOutput)}`,
        mergeWarnings(result.diagnostics, warnings));
    }
    geometry = lastResultLine(shot.stdout);
    if (!geometry || !fs.existsSync(workRawPath)) {
      return fail('shot', `shot.exe did not report a framebuffer:\n${tail(shotOutput)}`,
        mergeWarnings(result.diagnostics, warnings));
    }
    if (scratch) {
      const started = Date.now();
      interaction = captureSteps(scratch, stagedOutDir, steps, geometry, frameCount, effectiveTickMs ?? FRAME_MS);
      result.encodeMs += Date.now() - started;
    }
  } catch (e) {
    const hint = rebuild ? '' : ' Rebuild shot.exe if it predates tap/gesture support.';
    return fail('taps', `${e.message}.${hint}`, mergeWarnings(result.diagnostics, warnings));
  } finally {
    if (scratch) {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch (e) {
        warnings.push(`cannot clean tap scratch directory ${scratch}: ${e.message}`);
      }
    }
  }
  const { width, height, repaints } = geometry;
  if (width !== ctx.display.width || height !== ctx.display.height) {
    warnings.push(
      `framebuffer is ${width}x${height} but ctx.display is ${ctx.display.width}x${ctx.display.height}`,
    );
  }

  let png;
  const encodeStarted = Date.now();
  try {
    const fb = fs.readFileSync(workRawPath);
    png = encodeRgb565Png(fb, width, height);
  } catch (e) {
    return fail(
      'encode',
      `PNG encoding failed: ${e.message}`,
      mergeWarnings(result.diagnostics, warnings),
    );
  }
  try {
    // Write through a temporary file so a failed encode never truncates an
    // existing PNG.
    writePng(stagedPngPath, png);
  } catch (e) {
    return fail(
      'encode',
      `cannot write PNG ${stagedPngPath}: ${e.message}`,
      mergeWarnings(result.diagnostics, warnings),
    );
  }
  result.encodeMs += Date.now() - encodeStarted;
  result.png = png;

  const rawTree = readTree(workTreePath);
  if (!rawTree) {
    return fail(
      'tree',
      `widget tree missing or unreadable: ${workTreePath}`,
      mergeWarnings(result.diagnostics, warnings),
    );
  }

  const compact = compactTree(rawTree);
  // compactTree only knows what it emitted; the host tree may already be
  // truncated (depth/node caps), and that fact must survive into the result.
  const treeTruncated = compact.truncated === true || rawTree.truncated === true;
  if (treeTruncated) compact.truncated = true;
  for (const warning of treeWarnings(rawTree, { w: width, h: height, shape: displayShape })) warnings.push(warning);
  const names = collectNames(rawTree);
  const diagnostics = mergeWarnings(result.diagnostics, warnings);
  const totalNodes = Number.isInteger(rawTree.nodes) ? rawTree.nodes : compact.nodes;

  let sha256;
  try {
    sha256 = sha256File(stagedPngPath);
  } catch (e) {
    return fail('meta', `cannot hash PNG: ${e.message}`, diagnostics);
  }

  // The PNG is always the visible viewport; `scroll` records which offset it
  // was sampled at, so two runs are comparable without guessing.
  const scroll = scrollSpec === null
    ? null
    : { spec: scrollSpec, ...(scrollInfo(shot.stdout) ?? { resolved: false }) };

  let artifact = null;
  if (pageIndex !== null) {
    const stem = pageFileStems(pageNames)[pageIndex];
    const namedPng = `shot-${stem}.png`;
    const namedTree = `tree-${stem}.json`;
    try {
      const tmp = path.join(stagedOutDir, `${namedPng}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, png);
      fs.renameSync(tmp, path.join(stagedOutDir, namedPng));
      fs.copyFileSync(workTreePath, path.join(stagedOutDir, namedTree));
    } catch (e) {
      return fail('pages', `cannot write the page-named artifacts: ${e.message}`, diagnostics);
    }
    artifact = { png: namedPng, tree: namedTree, bytes: png.length, sha256 };
  }

  const memory = memInfo(shot.stdout);
  const sim = simInfo(shot.stdout);
  const simCoverage = simCoverageInfo(shot.stdout);
  const simEmit = simEmitInfo(shot.stdout);
  const simWarnings = simCoverageWarnings(simCoverage);
  const isLiveMode = Boolean(liveSim);
  const emittedEvents = isLiveMode ? liveSim.emittedEvents : (simEmit?.events ?? []);
  const emittedCount = isLiveMode ? liveSim.emittedCount : (simEmit?.emittedTotal ?? 0);
  const emittedDropped = isLiveMode ? liveSim.emittedDropped : (simEmit?.emittedDropped ?? 0);
  const emittedTopics = isLiveMode
    ? liveSim.emittedTopics
    : (simCoverage?.emittedTopics ?? [...new Set(emittedEvents.map((e) => e.topic))].sort());
  const simReport = sim
    ? {
        mode: isLiveMode ? 'live' : 'trace',
        ...sim,
        emittedEvents,
        emittedCount,
        emittedDropped,
        emittedTopics,
        ...(simCoverage ? { coverage: simCoverage, warnings: simWarnings } : {}),
      }
    : null;
  const reportedSeed = parseLabeledUint(shot.stdout, 'seed') ?? effectiveSeed;
  const reportedVt = parseLabeledUint(shot.stdout, 'vt');
  const budget = budgetPct === null
    ? null
    : {
        heapPct: budgetPct,
        measured: memory !== null,
        exceeded: memory !== null && memory.usedPct !== null && memory.usedPct > budgetPct,
      };

  const meta = {
    version: 1,
    project: ctx.root,
    uiDir: ctx.uiDir,
    entry: ctx.entry,
    display: effectiveDisplay,
    lvgl: ctx.lvgl.version ?? null,
    idf: ctx.idf?.version ?? null,
    frames: frameCount,
    seed: reportedSeed,
    ...(effectiveTickMs !== null ? { tickMs: effectiveTickMs } : {}),
    ...(effectiveSimDurationMs !== null ? { simDurationMs: effectiveSimDurationMs } : {}),
    ...(simTrace !== null || effectiveSimDurationMs !== null ? { framesExplicit: hasExplicitFrames } : {}),
    ...(reportedVt !== null ? { virtualTimeMs: reportedVt } : {}),
    ...(simReport ? { sim: simReport } : {}),
    ...(pageIndex !== null ? { page: pageNames[pageIndex] } : {}),
    ...(scroll ? { scroll } : {}),
    ...(interaction ? { interaction } : {}),
    ...(memory ? { memory: { lvgl: memory } } : {}),
    ...(budget ? { budget } : {}),
    ...(fontReport ? { font: fontReport } : {}),
    ...(mockData ? { mock: mockData } : {}),
    ...(artifact ? { artifact } : {}),
    repaints,
    buildMs: result.buildMs,
    shotMs: result.shotMs,
    encodeMs: result.encodeMs,
    png: { file: 'shot.png', bytes: png.length, sha256 },
    tree: {
      file: 'tree.json',
      nodes: compact.nodes,
      totalNodes,
      truncated: treeTruncated,
    },
    diagnostics: {
      errors: diagnostics.summary.errors,
      warnings: diagnostics.summary.warnings,
    },
    warnings: diagnostics.warnings,
    at: new Date().toISOString(),
  };
  if (builtBecauseMissing) meta.builtBecauseMissing = true;

  if (stageRoot === null) {
    try {
      writeIfChanged(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (e) {
      return fail('meta', `cannot write meta ${metaPath}: ${e.message}`, diagnostics);
    }
  } else {
    // meta.json is staged too and published last, so a bundle is never visible
    // with a meta that describes artifacts which are not there yet.
    const stagedMetaPath = path.join(stageRoot, 'meta.json');
    try {
      fs.writeFileSync(stagedMetaPath, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (e) {
      return fail('publish', `cannot prepare meta.json: ${e.message}`, diagnostics);
    }

    const entries = [
      { from: stagedPngPath, to: pngPath },
      { from: workTreePath, to: treePath },
    ];
    if (artifact) {
      entries.push({ from: path.join(stageRoot, artifact.png), to: path.join(outDir, artifact.png) });
      entries.push({ from: path.join(stageRoot, artifact.tree), to: path.join(outDir, artifact.tree) });
    }
    for (const step of interaction.steps) {
      entries.push({ from: path.join(stageRoot, step.png), to: path.join(outDir, step.png) });
      entries.push({ from: path.join(stageRoot, step.tree), to: path.join(outDir, step.tree) });
    }

    const stepDir = path.join(outDir, 'taps');
    // Check the managed directory BEFORE reading it: if taps/ is a symlink or
    // junction, readdir would list another tree and a later rename would write
    // outside the output directory.
    const dirsOk = checkManagedDirs([outDir, stepDir]);
    if (!dirsOk.ok) {
      return fail('publish', `cannot publish the tap artifacts: ${dirsOk.error}`, diagnostics);
    }

    // Step files left over from a longer earlier sequence are superseded by
    // this run; only existing step-N files are removed, never other content.
    const removals = [];
    const currentCount = interaction.steps.length;
    let stale = [];
    try {
      stale = fs.readdirSync(stepDir).filter((name) => {
        const match = /^step-(\d+)\.(?:png|json)$/.exec(name);
        return match !== null && Number(match[1]) > currentCount;
      });
    } catch (e) {
      if (e.code !== 'ENOENT') {
        return fail('publish', `cannot inspect ${stepDir}: ${e.message}`, diagnostics);
      }
      // No taps directory yet: nothing to supersede.
    }
    for (const name of stale) removals.push({ to: path.join(stepDir, name) });

    const published = publishBundle(entries, removals, {
      backupDir: path.join(stageRoot, 'backup'),
      // meta.json is the file that declares the bundle complete, so it is the
      // genuinely last rename - after the stale step files are dealt with.
      final: { from: stagedMetaPath, to: metaPath },
    });
    if (!published.ok) {
      if (published.unrestored.length > 0) {
        // Backups are the only remaining copy of the previous bundle, so the
        // stage directory must survive this failure. Disarm cleanup first: the
        // failure path itself would otherwise delete them.
        plan.clearStageCleanup();
        return fail(
          'publish',
          'cannot publish the tap artifacts: '
            + `${published.error}. Partially restored (${published.restored.length}); `
            + `NOT restored: ${published.unrestored.join('; ')}. `
            + `Every untouched backup is kept in ${published.backupDir} - do not delete that directory.`,
          diagnostics,
        );
      }
      return fail(
        'publish',
        `cannot publish the tap artifacts: ${published.error}. The previous bundle was left as it was.`,
        diagnostics,
      );
    }
  }

  cleanupTemp();
  if (steps.length === 0) {
    try {
      fs.rmSync(rawPath, { force: true });
    } catch {
      // Best-effort cleanup; the raw file is disposable.
    }
  }

  const strictEval = strictSim ? evaluateStrictSim(simCoverage) : null;
  const strictSimOk = strictEval ? strictEval.ok : undefined;
  const finalResult = {
    ...result,
    ok: true,
    png,
    tree: compact,
    meta,
    diagnostics,
    names,
    page: pageIndex !== null ? pageNames[pageIndex] : null,
    scroll,
    ...(interaction ? { interaction } : {}),
    artifact,
    memory: memory ? { lvgl: memory } : null,
    budget,
    font: fontReport,
    mock: mockData,
    ...(simReport ? { sim: simReport } : {}),
    ...(simTrace ? { simTrace } : {}),
    ...(simMeta ? { simMeta } : {}),
    ...(simWarnings.length > 0 ? { simWarnings } : {}),
    ...(strictSim ? { strictSimOk } : {}),
    seed: reportedSeed,
    toolchain: activeToolchainKind,
    ...(reportedVt !== null ? { virtualTimeMs: reportedVt } : {}),
  };
  if (strictEval && !strictEval.ok) {
    const parts = [];
    if (strictEval.missingKeys.length > 0) {
      parts.push(`missing keys: [${strictEval.missingKeys.join(', ')}]`);
    }
    if (strictEval.missingTopics.length > 0) {
      parts.push(`missing topics: [${strictEval.missingTopics.join(', ')}]`);
    }
    const message = strictEval.noCoverage
      ? 'strict-sim failed: shot.exe did not report sim coverage (rebuild shot.exe)'
      : `strict-sim failed: ${parts.join('; ')}`;
    return {
      ...finalResult,
      ok: false,
      error: {
        stage: 'strict-sim',
        message,
        ...(simCoverage
          ? { missingKeys: strictEval.missingKeys, missingTopics: strictEval.missingTopics }
          : {}),
        ...(simCoverage?.truncated ? { truncated: true } : {}),
        ...(simWarnings.length > 0 ? { warnings: simWarnings } : {}),
      },
    };
  }
  return finalResult;
}

export function renderProject(ctx, options = {}) {
  const plan = prepareRenderPlan(ctx, options);
  if (plan.done !== false) return plan;
  const shot = shotRun(plan.shotPath, plan.shotArgs);
  return finalizeRenderPlan(plan, shot);
}

/**
 * Async wrapper around `renderProject` that supports `options.sim` via live
 * bidirectional lockstep bridging (`shot.exe --sim-live` <-> Node <-> external
 * simulator script). When `options.sim` is omitted, delegates directly to the
 * synchronous `renderProject` (preserving offline `--sim-trace` replay).
 */
export async function renderProjectAsync(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const hasSim = opts.sim !== undefined && opts.sim !== null;
  const hasSimTrace = opts.simTrace !== undefined && opts.simTrace !== null;
  if (hasSim && hasSimTrace) {
    return {
      ok: false,
      png: null,
      pngPath: null,
      tree: null,
      treePath: null,
      meta: null,
      metaPath: null,
      diagnostics: emptyDiagnostics(),
      names: [],
      pages: [],
      page: null,
      scroll: null,
      memory: null,
      budget: null,
      mock: null,
      buildMs: 0,
      shotMs: 0,
      encodeMs: 0,
      error: { stage: 'sim', message: 'sim and simTrace cannot be combined; pass only one' },
    };
  }
  if (!hasSim) {
    return renderProject(ctx, opts);
  }
  if (opts.allPages === true) {
    return {
      ok: false,
      png: null,
      pngPath: null,
      tree: null,
      treePath: null,
      meta: null,
      metaPath: null,
      diagnostics: emptyDiagnostics(),
      names: [],
      pages: [],
      page: null,
      scroll: null,
      memory: null,
      budget: null,
      mock: null,
      buildMs: 0,
      shotMs: 0,
      encodeMs: 0,
      error: { stage: 'sim', message: 'sim cannot be combined with --all-pages; render one page at a time' },
    };
  }

  let simDurationMs = opts.simDurationMs ?? DEFAULT_SIM_DURATION_MS;
  let tickMs = opts.tickMs ?? DEFAULT_SIM_TICK_MS;
  let timeoutMs = opts.simTimeoutMs ?? DEFAULT_SIM_TIMEOUT_MS;
  let seed = DEFAULT_SEED;
  try {
    seed = validateSeed(opts.seed);
    ({ durationMs: simDurationMs, tickMs, timeoutMs } = validateSimOptions({
      durationMs: simDurationMs,
      tickMs,
      timeoutMs,
      seed,
    }));
  } catch (e) {
    return {
      ok: false,
      png: null,
      pngPath: null,
      tree: null,
      treePath: null,
      meta: null,
      metaPath: null,
      diagnostics: emptyDiagnostics(),
      names: [],
      pages: [],
      page: null,
      scroll: null,
      memory: null,
      budget: null,
      mock: null,
      buildMs: 0,
      shotMs: 0,
      encodeMs: 0,
      error: { stage: 'sim', message: e.message },
    };
  }

  const plan = prepareRenderPlan(ctx, {
    ...opts,
    _simLive: true,
    simDurationMs,
    tickMs,
    seed,
  });
  if (plan.done !== false) return plan;

  let liveRes;
  try {
    liveRes = await runLiveBidirectionalSim({
      shotPath: plan.shotPath,
      shotArgs: plan.shotArgs,
      command: opts.sim,
      durationMs: simDurationMs,
      tickMs,
      timeoutMs,
      seed,
      cwd: opts.simCwd ?? opts.mockBaseDir ?? ctx?.root ?? process.cwd(),
    });
  } catch (e) {
    if (plan.scratch) {
      try { fs.rmSync(plan.scratch, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (e.partialSimTrace) plan.result.simTrace = e.partialSimTrace;
    if (e.partialSimMeta) plan.result.simMeta = e.partialSimMeta;
    let stage = 'sim';
    if (e.isShotFailure) {
      const combined = `${e.shotStdout ?? ''}\n${e.shotStderr ?? ''}\n${e.message ?? ''}`;
      if (e.shotExitCode === 2 && plan.scrollSpec !== null && /scroll failed/i.test(combined)) {
        stage = 'scroll';
      } else if (/step \d+|cannot inject|cannot write step|cannot write initial baseline/i.test(e.shotStderr ?? '')) {
        stage = 'taps';
      } else {
        stage = 'shot';
      }
    }
    return plan.fail(stage, e.message);
  }

  const simMeta = {
    command: Array.isArray(opts.sim) ? opts.sim : String(opts.sim),
    mode: liveRes.stats.mode,
    bridgeMode: 'live',
    eventCount: liveRes.stats.eventCount,
    setOps: liveRes.stats.setOps,
    pushOps: liveRes.stats.pushOps,
    emittedCount: liveRes.emittedCount,
    emittedDropped: liveRes.emittedDropped,
    emittedTopics: liveRes.emittedTopics,
  };
  return finalizeRenderPlan(plan, liveRes.shotResult, {
    liveSim: {
      simTrace: liveRes.simTrace,
      simMeta,
      emittedEvents: liveRes.emittedEvents,
      emittedCount: liveRes.emittedCount,
      emittedDropped: liveRes.emittedDropped,
      emittedTopics: liveRes.emittedTopics,
    },
  });
}