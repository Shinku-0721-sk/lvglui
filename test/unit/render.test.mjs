// A failed build must carry the parsed diagnostics and the build log path, so
// callers can show actionable output instead of only "build failed".

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  evaluateStrictSim,
  memInfo,
  renderProject,
  scrollInfo,
  simCoverageInfo,
  simCoverageWarnings,
} from '../../core/render.mjs';

const TOOL_DIR = path.resolve(import.meta.dirname, '../..');

test('build failure exposes diagnostics and the build log', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-render-fail-'));
  const buildDir = path.join(root, 'build');
  fs.mkdirSync(buildDir, { recursive: true });

  const ctx = {
    ok: true,
    toolDir: TOOL_DIR,
    root,
    buildDir,
    outDir: path.join(root, 'out'),
    lvConfPath: path.join(buildDir, 'lv_conf.h'),
    uiDir: path.join(root, 'ui'),
    entry: 'ui_start',
    sources: [],
    lvgl: { dir: path.join(root, 'lvgl'), version: '9.6.0' },
    idf: null,
    display: { width: 24, height: 32, colorDepth: 16 },
    config: {},
    sdkconfig: null,
    // Explicit, complete-looking paths: the build is attempted (and fails)
    // without invoking toolchain discovery.
    toolchain: {
      vcvars: 'Z:/no-such-toolchain/vcvars64.bat',
      cmake: 'Z:/no-such-toolchain/cmake.exe',
      ninja: 'Z:/no-such-toolchain/ninja.exe',
    },
  };

  try {
    const r = renderProject(ctx, { frames: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.error?.stage, 'build');
    assert.match(r.error.message, /build failed/);
    assert.equal(r.error.diagnostics, r.diagnostics);
    assert.ok(Array.isArray(r.diagnostics.errors));
    assert.equal(typeof r.error.buildLog, 'string');
    assert.ok(r.error.buildLog.length > 0, 'error.buildLog should name the log');
    assert.ok(fs.existsSync(r.error.buildLog), `missing build log ${r.error.buildLog}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
function scrollCtx() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-scroll-'));
  return {
    ctx: {
      ok: true,
      toolDir: TOOL_DIR,
      root,
      buildDir: path.join(root, 'build'),
      outDir: path.join(root, 'out'),
      lvConfPath: path.join(root, 'build', 'lv_conf.h'),
      uiDir: path.join(root, 'ui'),
      entry: 'ui_start',
      sources: [],
      lvgl: { dir: path.join(root, 'lvgl'), version: '9.6.0' },
      idf: null,
      display: { width: 240, height: 320, colorDepth: 16 },
      config: {},
      sdkconfig: null,
      // No toolchain: any attempt to build before validating --scroll would
      // fail with stage "toolchain" and expose the ordering mistake.
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('--scroll without a value fails before building', () => {
  const { ctx, cleanup } = scrollCtx();
  try {
    const r = renderProject(ctx, { scroll: '' });
    assert.equal(r.ok, false);
    assert.equal(r.error?.stage, 'scroll');
    assert.match(r.error.message, /needs a value/);
  } finally {
    cleanup();
  }
});

test('--scroll cannot be combined with --all-pages', () => {
  const { ctx, cleanup } = scrollCtx();
  try {
    const r = renderProject(ctx, { scroll: '120', allPages: true });
    assert.equal(r.ok, false);
    assert.equal(r.error?.stage, 'scroll');
    assert.match(r.error.message, /cannot be combined/);
  } finally {
    cleanup();
  }
});

test('--max-heap-pct rejects bad values before building', () => {
  for (const value of ['', '0', '101', 'abc']) {
    const { ctx, cleanup } = scrollCtx();
    try {
      const r = renderProject(ctx, { maxHeapPct: value });
      assert.equal(r.ok, false);
      assert.equal(r.error?.stage, 'budget');
      assert.match(r.error.message, /between 1 and 100/);
    } finally {
      cleanup();
    }
  }
});

test('--max-heap-pct cannot be combined with --all-pages', () => {
  const { ctx, cleanup } = scrollCtx();
  try {
    const r = renderProject(ctx, { maxHeapPct: 70, allPages: true });
    assert.equal(r.ok, false);
    assert.equal(r.error?.stage, 'budget');
    assert.match(r.error.message, /--all-pages/);
  } finally {
    cleanup();
  }
});

test('memInfo reads the line shot.exe prints after the frames', () => {
  const parsed = memInfo(
    'scroll - 0 120\nmem total=65536 free=41312 max_used=24224 used_cnt=42 used_pct=36 frag_pct=3\n',
  );
  assert.deepEqual(parsed, {
    total: 65536,
    free: 41312,
    maxUsed: 24224,
    usedCount: 42,
    usedPct: 36,
    fragPct: 3,
    summary: 'LVGL heap 64.0 KB: 36% used (23.7 KB), peak 23.7 KB, 40.3 KB free',
  });
  assert.equal(memInfo('scroll - 0 120\n'), null);
  assert.equal(memInfo('mem total=65536 free=1\n').maxUsed, null);
});

test('memInfo summary derives the percentage when used_pct is absent', () => {
  const parsed = memInfo('mem total=65536 free=32768\n');
  assert.equal(parsed.summary, 'LVGL heap 64.0 KB: 50% used (32.0 KB), 32.0 KB free');
});

test('P1-30: memInfo takes the last mem line so UI printf cannot spoof heap stats', () => {
  const parsed = memInfo([
    'mem total=100 free=1 used_pct=99',
    'mem total=65536 free=32768 max_used=40000 used_cnt=10 used_pct=50 frag_pct=2',
    '',
  ].join('\n'));
  assert.equal(parsed.total, 65536);
  assert.equal(parsed.free, 32768);
  assert.equal(parsed.maxUsed, 40000);
  assert.equal(parsed.usedPct, 50);
  assert.equal(parsed.fragPct, 2);
});

test('P1-30: scrollInfo takes the last scroll line so UI printf cannot spoof scroll state', () => {
  const parsed = scrollInfo([
    'scroll fake_target 9 99',
    'scroll list 0 120',
    '',
  ].join('\n'));
  assert.deepEqual(parsed, { target: 'list', x: 0, y: 120 });
  assert.deepEqual(scrollInfo('scroll - 12 34\n'), { target: null, x: 12, y: 34 });
  assert.equal(scrollInfo('mem total=1\n'), null);
});

test('P1-6: simCoverageInfo/Warnings and evaluateStrictSim handle truncated coverage tables', () => {
  // Non-truncated payload stays backward compatible (no truncated field).
  const normal = simCoverageInfo(
    'sim_cov {"accessedKeys":["a"],"missingKeys":[],"unusedKeys":[],"accessedTopics":[],"missingTopics":[],"unusedTopics":[]}\n',
  );
  assert.deepEqual(normal, {
    accessedKeys: ['a'],
    missingKeys: [],
    unusedKeys: [],
    accessedTopics: [],
    missingTopics: [],
    unusedTopics: [],
  });
  assert.deepEqual(simCoverageWarnings(normal), []);

  // definedKeys truncated: missingKeys must NOT fail strict-sim, but untruncated missingTopics STILL fails.
  const keysTrunc = simCoverageInfo(
    'sim_cov {"accessedKeys":["k"],"missingKeys":["k"],"unusedKeys":[],"accessedTopics":["t"],"missingTopics":["t"],"unusedTopics":[],"truncated":true,"truncatedSets":["definedKeys"]}\n',
  );
  assert.equal(keysTrunc.truncated, true);
  assert.deepEqual(keysTrunc.truncatedSets, ['definedKeys']);
  const keysTruncWarnings = simCoverageWarnings(keysTrunc);
  assert.ok(keysTruncWarnings.some((w) => w.startsWith('[sim-truncated]') && w.includes('definedKeys')));

  const evalPartial = evaluateStrictSim(keysTrunc);
  assert.equal(evalPartial.ok, false);
  assert.deepEqual(evalPartial.missingKeys, []);
  assert.deepEqual(evalPartial.missingTopics, ['t']);

  // Only definedKeys truncated with no missingTopics: strict-sim passes (no false failure).
  const keysOnlyTrunc = simCoverageInfo(
    'sim_cov {"accessedKeys":["k"],"missingKeys":["k"],"unusedKeys":[],"accessedTopics":[],"missingTopics":[],"unusedTopics":[],"truncated":true,"truncatedSets":["definedKeys"]}\n',
  );
  assert.equal(evaluateStrictSim(keysOnlyTrunc).ok, true);

  // Generic truncated:true without truncatedSets suppresses false failures from either table.
  const genericTrunc = simCoverageInfo(
    'sim_cov {"accessedKeys":["k"],"missingKeys":["k"],"unusedKeys":[],"accessedTopics":["t"],"missingTopics":["t"],"unusedTopics":[],"truncated":true}\n',
  );
  assert.equal(genericTrunc.truncated, true);
  assert.equal(evaluateStrictSim(genericTrunc).ok, true);
  assert.ok(simCoverageWarnings(genericTrunc).some((w) => w.startsWith('[sim-truncated]')));

  // Missing coverage always fails strict-sim.
  assert.equal(evaluateStrictSim(null).ok, false);
  assert.equal(evaluateStrictSim(null).noCoverage, true);
});
