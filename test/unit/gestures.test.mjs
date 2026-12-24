import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

import { parseArgs, validationProblem, interactionSteps } from '../../cli/lvglui.mjs';
import {
  DEFAULT_DRAG_MS,
  DEFAULT_LONGPRESS_MS,
  DEFAULT_SWIPE_MS,
  DRAG_SETTLE_FRAMES,
  DRAG_SETTLE_MS,
  FRAME_MS,
  MAX_STEPS,
  MAX_TOTAL_MS,
  normalizeGestures,
  parseGesture,
  shotGestureArg,
  stepDurationMs,
} from '../../core/gestures.mjs';
import { renderProject } from '../../core/render.mjs';
import { compactTree } from '../../core/tree.mjs';

const display = { width: 240, height: 320 };

test('gesture constants match the renderer and taps contract', () => {
  assert.equal(FRAME_MS, 33);
  assert.equal(MAX_STEPS, 32);
  assert.equal(MAX_TOTAL_MS, 330000);
  assert.equal(DEFAULT_LONGPRESS_MS, 600);
  assert.equal(DEFAULT_SWIPE_MS, 200);
  assert.equal(DEFAULT_DRAG_MS, 330);
  assert.equal(DRAG_SETTLE_FRAMES, 4);
  assert.equal(DRAG_SETTLE_MS, 132);
});

test('parseGesture parses tap, longpress, swipe, drag and wait with defaults', () => {
  assert.deepEqual(parseGesture('tap:120,80'), { type: 'tap', x: 120, y: 80, waitMs: 0 });
  assert.deepEqual(parseGesture('tap:120,80,2f'), {
    type: 'tap', x: 120, y: 80, waitFrames: 2, waitMs: 66,
  });
  assert.deepEqual(parseGesture('tap:120,80,100ms'), { type: 'tap', x: 120, y: 80, waitMs: 100 });
  assert.deepEqual(parseGesture('tap:0,0,0ms'), { type: 'tap', x: 0, y: 0, waitMs: 0 });

  assert.deepEqual(parseGesture('longpress:120,80'), {
    type: 'longpress', x: 120, y: 80, holdMs: 600, waitMs: 0,
  });
  assert.deepEqual(parseGesture('longpress:120,80,400ms'), {
    type: 'longpress', x: 120, y: 80, holdMs: 400, waitMs: 0,
  });
  assert.deepEqual(parseGesture('longpress:120,80,12f,100ms'), {
    type: 'longpress', x: 120, y: 80, holdFrames: 12, holdMs: 396, waitMs: 100,
  });
  assert.deepEqual(parseGesture('longpress:120,80,600ms,0ms'), {
    type: 'longpress', x: 120, y: 80, holdMs: 600, waitMs: 0,
  });

  assert.deepEqual(parseGesture('swipe:10,20,100,200'), {
    type: 'swipe', x1: 10, y1: 20, x2: 100, y2: 200, durationMs: 200, waitMs: 0,
  });
  assert.deepEqual(parseGesture('swipe:10,20,100,200,6f,30ms'), {
    type: 'swipe', x1: 10, y1: 20, x2: 100, y2: 200, durationFrames: 6, durationMs: 198, waitMs: 30,
  });

  assert.deepEqual(parseGesture('drag:10,20,100,200'), {
    type: 'drag', x1: 10, y1: 20, x2: 100, y2: 200, durationMs: 330, settleMs: 132, waitMs: 0,
  });
  assert.deepEqual(parseGesture('drag:10,20,100,200,10f,30ms'), {
    type: 'drag',
    x1: 10, y1: 20, x2: 100, y2: 200,
    durationFrames: 10, durationMs: 330, settleMs: 132, waitMs: 30,
  });

  assert.deepEqual(parseGesture('wait:200ms'), { type: 'wait', waitMs: 200 });
  assert.deepEqual(parseGesture('wait:2f'), { type: 'wait', waitFrames: 2, waitMs: 66 });
});

test('parseGesture rejects malformed specs, zero durations and identical endpoints', () => {
  for (const spec of [
    '', 'tap', 'tap:', 'tap:120', 'tap:120,80,', 'tap:120,80,,100ms',
    'tap:-1,80', 'tap:1.5,80', 'tap:120,abc', 'tap:120,80,5', 'tap:120,80,5s',
    'tap:120,80,0.5f', 'tap:120,80,5f,5ms',
    'longpress:120', 'longpress:120,80,,100ms', 'longpress:120,80,0ms',
    'longpress:120,80,0f', 'longpress:120,80,400ms,1ms,2ms',
    'swipe:120,80,120,80', 'swipe:10,20,30', 'swipe:10,20,30,40,0ms',
    'swipe:10,20,30,40,0f', 'swipe:10,20,30,40,100ms,10ms,1ms',
    'drag:120,80,120,80', 'drag:10,20,30,40,0ms',
    'wait:', 'wait:0ms', 'wait:0f', 'wait:5', 'wait:200ms,1ms',
    'pinch:10,20', 'TAP:10,20', 'tap:120,80,999999ms',
  ]) {
    assert.throws(() => parseGesture(spec), /--gesture/, `expected rejection for ${JSON.stringify(spec)}`);
  }
});

test('parseGesture rejects unsafe numbers and durations beyond the total budget', () => {
  assert.throws(() => parseGesture('tap:99999999999999999999,0'), /--gesture/);
  assert.throws(() => parseGesture('wait:330001ms'), /--gesture/);
  assert.throws(() => parseGesture('tap:0,0,10001f'), /--gesture/);
});

test('CLI keeps --tap and --gesture in exact argv order', () => {
  const args = parseArgs([
    'render',
    '--gesture', 'tap:120,80,2f',
    '--tap', '40,200',
    '--gesture=longpress:120,80,400ms,100ms',
    '--gesture', 'wait:200ms',
  ]);
  assert.equal(validationProblem(args.command, args.flags, args.positionals), null);
  assert.equal(args.flags.tap.length, 1);
  assert.equal(args.flags.gesture.length, 3);
  assert.deepEqual(args.flags.interactions.map((entry) => entry.type), [
    'gesture', 'tap', 'gesture', 'gesture',
  ]);
  const steps = interactionSteps(args.flags);
  assert.deepEqual(steps.map((step) => step.type), ['tap', 'tap', 'longpress', 'wait']);
  assert.equal(steps[0].waitFrames, 2);
  assert.deepEqual([steps[1].x, steps[1].y, steps[1].waitMs], [40, 200, 0]);
  assert.equal(steps[2].holdMs, 400);
  assert.equal(steps[2].waitMs, 100);
  assert.equal(steps[3].waitMs, 200);
  assert.equal(parseArgs(['render', '--gesture=tap:1,2']).flags.gesture[0], 'tap:1,2');
});

test('CLI validation gates --gesture like --tap and enforces limits', () => {
  assert.match(validationProblem('preview', { project: 'D:/x', gesture: ['tap:1,2'] }, []), /只用于 render/);
  assert.match(
    validationProblem('render', { project: 'D:/x', gesture: ['tap:1,2'], allPages: true }, []),
    /--all-pages/,
  );
  for (const spec of ['bogus:1,2', 'swipe:1,2,1,2', 'wait:0ms', 'tap:1,2,5']) {
    assert.match(
      validationProblem('render', { project: 'D:/x', gesture: [spec] }, []),
      /--gesture/,
      spec,
    );
  }
  const taps = Array.from({ length: MAX_STEPS }, () => ['--tap', '1,2']).flat();
  assert.match(
    validationProblem('render', parseArgs(['render', ...taps, '--gesture', 'wait:1ms']).flags, []),
    /1\.\.32/,
  );
  const huge = Array.from({ length: MAX_STEPS }, () => ['--gesture', 'wait:10313ms']).flat();
  assert.match(
    validationProblem('render', parseArgs(['render', ...huge]).flags, []),
    /total duration/,
  );
});

test('CLI rejects malformed --tap when mixed with --gesture', () => {
  const args = parseArgs(['render', '--gesture', 'wait:10ms', '--tap', '1,2,3']);
  assert.match(validationProblem(args.command, args.flags, args.positionals), /--tap/);
});

test('normalizeGestures applies defaults and units on API objects', () => {
  assert.deepEqual(normalizeGestures(undefined, display), []);
  assert.deepEqual(normalizeGestures([{ type: 'tap', x: 1, y: 2 }], display), [
    { type: 'tap', x: 1, y: 2, waitMs: 0 },
  ]);
  assert.deepEqual(normalizeGestures([{ type: 'longpress', x: 1, y: 2 }], display), [
    { type: 'longpress', x: 1, y: 2, holdMs: 600, waitMs: 0 },
  ]);
  assert.deepEqual(normalizeGestures([{ type: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4 }], display), [
    { type: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 200, waitMs: 0 },
  ]);
  assert.deepEqual(normalizeGestures([{ type: 'drag', x1: 1, y1: 2, x2: 3, y2: 4 }], display), [
    { type: 'drag', x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 330, settleMs: 132, waitMs: 0 },
  ]);
  assert.deepEqual(normalizeGestures([
    { type: 'longpress', x: 1, y: 2, holdFrames: 10, waitMs: 50 },
    { type: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4, durationFrames: 2, waitFrames: 1 },
    { type: 'wait', waitFrames: 3 },
  ], display), [
    { type: 'longpress', x: 1, y: 2, holdFrames: 10, holdMs: 330, waitMs: 50 },
    { type: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4, durationFrames: 2, durationMs: 66, waitMs: 33, waitFrames: 1 },
    { type: 'wait', waitFrames: 3, waitMs: 99 },
  ]);
  for (const [step, expected] of [
    [{ type: 'tap', x: 0, y: 0, waitMs: 10 }, 10],
    [{ type: 'longpress', x: 0, y: 0, holdMs: 600, waitMs: 10 }, 610],
    [{ type: 'swipe', x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 200, waitMs: 10 }, 210],
    [{ type: 'drag', x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 330, settleMs: 132, waitMs: 10 }, 472],
    [{ type: 'wait', waitMs: 10 }, 10],
  ]) {
    assert.equal(stepDurationMs(step), expected);
  }
});

test('normalizeGestures rejects bad types, bounds, ambiguous units and extra properties', () => {
  for (const gestures of [null, [], Array(MAX_STEPS + 1).fill({ type: 'tap', x: 0, y: 0 })]) {
    assert.throws(() => normalizeGestures(gestures, display), /1\.\.32/);
  }
  assert.throws(() => normalizeGestures([{ type: 'pinch', x: 0, y: 0 }], display), /gesture 1:/);
  assert.throws(() => normalizeGestures([null], display), /gesture 1:/);
  for (const gestures of [
    [{ type: 'tap', x: 240, y: 0 }],
    [{ type: 'tap', x: 0, y: 320 }],
    [{ type: 'tap', x: -1, y: 0 }],
    [{ type: 'tap', x: 1.5, y: 0 }],
    [{ type: 'tap', x: '0', y: 0 }],
    [{ type: 'tap', x: 0, y: 0, waitMs: -1 }],
    [{ type: 'tap', x: 0, y: 0, waitMs: null }],
    [{ type: 'tap', x: 0, y: 0, waitFrames: 1, waitMs: 1 }],
    [{ type: 'tap', x: 0, y: 0, waitFrames: 0.5 }],
    [{ type: 'tap', x: 0, y: 0, waiMs: 10 }],
    [{ type: 'longpress', x: 0, y: 0, holdMs: 0 }],
    [{ type: 'longpress', x: 0, y: 0, holdMs: -5 }],
    [{ type: 'longpress', x: 0, y: 0, holdFrames: 1, holdMs: 33 }],
    [{ type: 'longpress', x: 0, y: 0, holdFrames: 0 }],
    [{ type: 'longpress', x: 0, y: 0, waitMs: -1 }],
    [{ type: 'swipe', x1: 0, y1: 0, x2: 0, y2: 0 }],
    [{ type: 'swipe', x1: 0, y1: 0, x2: 240, y2: 10 }],
    [{ type: 'swipe', x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 0 }],
    [{ type: 'swipe', x1: 0, y1: 0, x2: 10, y2: 10, durationFrames: 0 }],
    [{ type: 'swipe', x1: 0, y1: 0, x2: 10, y2: 10, durationFrames: 1, durationMs: 33 }],
    [{ type: 'drag', x1: 0, y1: 0, x2: 0, y2: 0 }],
    [{ type: 'drag', x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 0 }],
    [{ type: 'drag', x1: 0, y1: 0, x2: 10, y2: 10, settleMs: 131 }],
    [{ type: 'wait' }],
    [{ type: 'wait', waitMs: 0 }],
    [{ type: 'wait', waitFrames: 0 }],
    [{ type: 'wait', waitMs: 10, waitFrames: 1 }],
    [{ type: 'wait', waitMs: 10, x: 0 }],
  ]) {
    assert.throws(() => normalizeGestures(gestures, display), /1:|total duration/, JSON.stringify(gestures));
  }
});

test('gesture sequence limit is 32 steps and the total budget includes drag settle time', () => {
  const valid32 = Array.from({ length: MAX_STEPS }, () => ({ type: 'tap', x: 0, y: 0 }));
  assert.equal(normalizeGestures(valid32, display).length, MAX_STEPS);

  // One drag of 329868 ms + 132 ms settle = exactly 330000 ms.
  assert.equal(normalizeGestures([
    { type: 'drag', x1: 0, y1: 0, x2: 1, y2: 1, durationMs: MAX_TOTAL_MS - DRAG_SETTLE_MS },
  ], display).length, 1);
  assert.throws(() => normalizeGestures([
    { type: 'drag', x1: 0, y1: 0, x2: 1, y2: 1, durationMs: MAX_TOTAL_MS - DRAG_SETTLE_MS + 1 },
  ], display), /total duration/);

  // 32 drags: each costs durationMs + 132 ms settle + waitMs. With 10000 ms
  // duration, a 180 ms wait totals 329984 ms; 181 ms would be 330016 ms.
  const drags = (waitMs) => Array.from({ length: MAX_STEPS }, () => ({
    type: 'drag', x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 10000, waitMs,
  }));
  assert.equal(normalizeGestures(drags(180), display).length, MAX_STEPS);
  assert.throws(() => normalizeGestures(drags(181), display), /total duration/);

  assert.throws(() => normalizeGestures([
    { type: 'wait', waitMs: MAX_TOTAL_MS },
    { type: 'tap', x: 0, y: 0, waitMs: 1 },
  ], display), /total duration/);
});

test('parseGesture parses @name gestures with defaults and units', () => {
  assert.deepEqual(parseGesture('tap:@btn_ok'), {
    type: 'tap', target: '@btn_ok', waitMs: 0,
  });
  assert.deepEqual(parseGesture('tap:@panel.item-1,2f'), {
    type: 'tap', target: '@panel.item-1', waitFrames: 2, waitMs: 66,
  });
  assert.deepEqual(parseGesture('longpress:@btn_reset'), {
    type: 'longpress', target: '@btn_reset', holdMs: 600, waitMs: 0,
  });
  assert.deepEqual(parseGesture('longpress:@btn_reset,12f,50ms'), {
    type: 'longpress', target: '@btn_reset', holdFrames: 12, holdMs: 396, waitMs: 50,
  });
  assert.deepEqual(parseGesture('swipe:@list_items,up'), {
    type: 'swipe', target: '@list_items', dir: 'up', durationMs: 200, waitMs: 0,
  });
  assert.deepEqual(parseGesture('swipe:@list_items,left,6f,1f'), {
    type: 'swipe', target: '@list_items', dir: 'left', durationFrames: 6, durationMs: 198, waitFrames: 1, waitMs: 33,
  });
  assert.deepEqual(parseGesture('drag:@slider_val,20%'), {
    type: 'drag', target: '@slider_val', percent: 20, durationMs: 330, settleMs: 132, waitMs: 0,
  });
  assert.deepEqual(parseGesture('drag:@slider_val,0%,10f,30ms'), {
    type: 'drag', target: '@slider_val', percent: 0, durationFrames: 10, durationMs: 330, settleMs: 132, waitMs: 30,
  });
  assert.deepEqual(parseGesture('drag:@slider_val,100%'), {
    type: 'drag', target: '@slider_val', percent: 100, durationMs: 330, settleMs: 132, waitMs: 0,
  });
  assert.deepEqual(parseGesture('drag:@list_items,down'), {
    type: 'drag', target: '@list_items', dir: 'down', durationMs: 330, settleMs: 132, waitMs: 0,
  });
  assert.deepEqual(parseGesture('drag:@list_items,right,5f,0ms'), {
    type: 'drag', target: '@list_items', dir: 'right', durationFrames: 5, durationMs: 165, settleMs: 132, waitMs: 0,
  });
});

test('parseGesture rejects invalid @name, direction, percent and malformed arg counts', () => {
  const over64 = `@${'a'.repeat(65)}`;
  for (const spec of [
    'tap:@', 'tap:@bad name', 'tap:@a;b', 'tap:@a\nb', `tap:${over64}`,
    'tap:@btn,10ms,20ms',
    'longpress:@', 'longpress:@btn,0ms', 'longpress:@btn,10ms,20ms,30ms',
    'swipe:@list', 'swipe:@list,diagonal', 'swipe:@list,UP', 'swipe:@list,up,0ms',
    'swipe:@list,up,100ms,10ms,1ms',
    'drag:@slider', 'drag:@slider,-1%', 'drag:@slider,101%', 'drag:@slider,abc%',
    'drag:@slider,50.5%', 'drag:@slider,%', 'drag:@slider,sideways', 'drag:@slider,20%,0ms',
    'drag:@slider,20%,100ms,10ms,1ms',
  ]) {
    assert.throws(() => parseGesture(spec), /--gesture/, `expected rejection for ${JSON.stringify(spec)}`);
  }
});

test('CLI allows mixing @name and pixel gestures and keeps --tap pixel-only', () => {
  const mixed = parseArgs([
    'render',
    '--gesture', 'tap:@btn_count',
    '--gesture', 'swipe:10,200,10,60,200ms',
    '--gesture', 'drag:@slider_val,20%',
    '--tap', '40,200',
  ]);
  assert.equal(validationProblem(mixed.command, mixed.flags, mixed.positionals), null);
  const steps = interactionSteps(mixed.flags);
  assert.deepEqual(steps.map((s) => s.type), ['tap', 'swipe', 'drag', 'tap']);
  assert.equal(steps[0].target, '@btn_count');
  assert.equal(steps[2].target, '@slider_val');
  assert.equal(steps[2].percent, 20);
  assert.equal(steps[3].x, 40);

  const badLegacyTap = parseArgs(['render', '--tap', '@btn_count']);
  assert.match(
    validationProblem(badLegacyTap.command, badLegacyTap.flags, badLegacyTap.positionals),
    /--tap/,
  );

  // Total duration budget includes @name gestures and drag settle time.
  const max64 = `@${'z'.repeat(64)}`;
  assert.equal(normalizeGestures([{ type: 'tap', target: max64 }], display).length, 1);
  assert.throws(() => normalizeGestures([
    { type: 'drag', target: '@slider', percent: 20, durationMs: MAX_TOTAL_MS - DRAG_SETTLE_MS + 1 },
  ], display), /total duration/);
  assert.throws(() => normalizeGestures([
    { type: 'wait', waitMs: MAX_TOTAL_MS },
    { type: 'tap', target: '@btn', waitMs: 1 },
  ], display), /total duration/);
});

test('normalizeGestures validates @name API objects and rejects mixed target/pixel fields', () => {
  assert.deepEqual(normalizeGestures([
    { type: 'tap', target: '@btn_ok' },
    { type: 'longpress', target: '@btn_reset', holdFrames: 10 },
    { type: 'swipe', target: '@list', dir: 'up' },
    { type: 'drag', target: '@slider', percent: 20 },
    { type: 'drag', target: '@list', dir: 'down' },
  ], display), [
    { type: 'tap', target: '@btn_ok', waitMs: 0 },
    { type: 'longpress', target: '@btn_reset', holdFrames: 10, holdMs: 330, waitMs: 0 },
    { type: 'swipe', target: '@list', dir: 'up', durationMs: 200, waitMs: 0 },
    { type: 'drag', target: '@slider', percent: 20, durationMs: 330, settleMs: 132, waitMs: 0 },
    { type: 'drag', target: '@list', dir: 'down', durationMs: 330, settleMs: 132, waitMs: 0 },
  ]);

  for (const gestures of [
    [{ type: 'tap', target: 'btn_no_at' }],
    [{ type: 'tap', target: '@btn', x: 1, y: 2 }],
    [{ type: 'longpress', target: '@btn', x: 1, y: 2 }],
    [{ type: 'swipe', target: '@list' }],
    [{ type: 'swipe', target: '@list', dir: 'diag' }],
    [{ type: 'swipe', target: '@list', dir: 'up', x1: 0, y1: 0, x2: 1, y2: 1 }],
    [{ type: 'drag', target: '@slider' }],
    [{ type: 'drag', target: '@slider', dir: 'up', percent: 20 }],
    [{ type: 'drag', target: '@slider', percent: -1 }],
    [{ type: 'drag', target: '@slider', percent: 101 }],
    [{ type: 'drag', target: '@slider', percent: 50.5 }],
    [{ type: 'drag', target: '@slider', percent: '20%' }],
    [{ type: 'drag', x1: 0, y1: 0, x2: 10, y2: 10, dir: 'up' }],
    [{ type: 'drag', x1: 0, y1: 0, x2: 10, y2: 10, percent: 20 }],
  ]) {
    assert.throws(() => normalizeGestures(gestures, display), /1:/, JSON.stringify(gestures));
  }
});

test('shotGestureArg encodes @name gestures for shot.exe', () => {
  assert.equal(shotGestureArg({ type: 'tap', target: '@btn_ok', waitMs: 66 }), 'tap,@btn_ok,66');
  assert.equal(
    shotGestureArg({ type: 'longpress', target: '@btn_reset', holdMs: 600, waitMs: 100 }),
    'longpress,@btn_reset,600,100',
  );
  assert.equal(
    shotGestureArg({ type: 'swipe', target: '@list', dir: 'up', durationMs: 200, waitMs: 0 }),
    'swipe,@list,up,200,0',
  );
  assert.equal(
    shotGestureArg({ type: 'drag', target: '@slider', percent: 20, durationMs: 330, settleMs: 132, waitMs: 50 }),
    'drag,@slider,20%,330,50',
  );
  assert.equal(
    shotGestureArg({ type: 'drag', target: '@list', dir: 'down', durationMs: 330, settleMs: 132, waitMs: 0 }),
    'drag,@list,down,330,0',
  );
});

test('shotGestureArg encodes the machine formats shot.exe expects', () => {
  assert.equal(shotGestureArg({ type: 'tap', x: 12, y: 34, waitMs: 66 }), 'tap,12,34,66');
  assert.equal(
    shotGestureArg({ type: 'longpress', x: 12, y: 34, holdMs: 600, waitMs: 100 }),
    'longpress,12,34,600,100',
  );
  assert.equal(
    shotGestureArg({ type: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 200, waitMs: 0 }),
    'swipe,1,2,3,4,200,0',
  );
  assert.equal(
    shotGestureArg({ type: 'drag', x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 330, settleMs: 132, waitMs: 50 }),
    'drag,1,2,3,4,330,50',
  );
  assert.equal(shotGestureArg({ type: 'wait', waitMs: 200 }), 'wait,200');
});

function noToolchainCtx() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-gesture-ctx-'));
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    ctx: {
      ok: true,
      toolDir: path.resolve(import.meta.dirname, '../..'),
      root,
      buildDir: path.join(root, 'build'),
      outDir: path.join(root, 'out'),
      lvConfPath: path.join(root, 'build', 'lv_conf.h'),
      uiDir: path.join(root, 'ui'),
      entry: 'ui_start',
      sources: [],
      lvgl: { dir: path.join(root, 'lvgl'), version: '9.6.0' },
      idf: null,
      display,
      config: {},
      sdkconfig: null,
    },
  };
}

test('renderProject fails with stage taps before building on bad gesture input', () => {
  const { ctx, cleanup } = noToolchainCtx();
  try {
    const both = renderProject(ctx, {
      taps: [{ x: 0, y: 0 }],
      gestures: [{ type: 'wait', waitMs: 10 }],
    });
    assert.equal(both.ok, false);
    assert.equal(both.error?.stage, 'taps');
    assert.match(both.error.message, /cannot be combined/);

    const outOfBounds = renderProject(ctx, { gestures: [{ type: 'tap', x: 240, y: 0 }] });
    assert.equal(outOfBounds.ok, false);
    assert.equal(outOfBounds.error?.stage, 'taps');
    assert.match(outOfBounds.error.message, /within 240x320/);

    const pages = renderProject(ctx, {
      gestures: [{ type: 'wait', waitMs: 50 }],
      allPages: true,
    });
    assert.equal(pages.ok, false);
    assert.equal(pages.error?.stage, 'taps');
    assert.match(pages.error.message, /--all-pages/);
  } finally {
    cleanup();
  }
});

test('compactTree keeps scrollX and scrollY on scrollable nodes', () => {
  const compact = compactTree({
    root: {
      cls: 'lv_obj',
      name: 'scroll.box',
      scrollable: true,
      scrollX: 0,
      scrollY: 42,
      children: [{ cls: 'lv_label', name: 'row', children: [] }],
    },
  });
  assert.equal(compact.root.scrollX, 0);
  assert.equal(compact.root.scrollY, 42);
  assert.equal('scrollX' in compact.root.children[0], false);
});

function startMcpServer() {
  const server = path.resolve(import.meta.dirname, '../../cli/lvglui-mcp.mjs');
  const root = path.resolve(import.meta.dirname, '../..');
  const child = spawn(process.execPath, [server], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  return {
    child,
    get stderr() {
      return stderr;
    },
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}; stderr=${stderr}`));
        }, 30_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

test('MCP render_ui exposes the gestures schema and rejects taps+gestures together', async () => {
  const srv = startMcpServer();
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    const list = await srv.request('tools/list', {});
    const renderUi = list.result.tools.find((tool) => tool.name === 'render_ui');
    assert.ok(renderUi, 'render_ui tool is missing');
    assert.match(renderUi.description, /scrollX/);
    assert.match(renderUi.description, /scrollY/);
    const gestures = renderUi.inputSchema.properties.gestures;
    assert.ok(gestures, 'render_ui has no gestures property');
    assert.equal(gestures.type, 'array');
    assert.equal(gestures.minItems, 1);
    assert.equal(gestures.maxItems, MAX_STEPS);
    const gestureBranch = gestures.items.oneOf.find((branch) => branch?.properties?.type?.enum);
    assert.ok(gestureBranch, 'gestures.items.oneOf is missing the 7-gesture object schema');
    assert.deepEqual(gestureBranch.properties.type.enum, ['tap', 'longpress', 'swipe', 'drag', 'wait', 'key', 'enc']);
    for (const key of [
      'target', 'dir', 'percent', 'key', 'action', 'steps',
      'x', 'y', 'x1', 'y1', 'x2', 'y2',
      'holdFrames', 'holdMs', 'durationFrames', 'durationMs', 'waitFrames', 'waitMs',
    ]) {
      assert.ok(gestureBranch.properties[key], `gestures schema is missing ${key}`);
    }
    const exclusive = JSON.stringify(gestureBranch.allOf);
    assert.match(exclusive, /holdFrames/);
    assert.match(exclusive, /durationFrames/);
    assert.match(exclusive, /waitFrames/);

    const both = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        taps: [{ x: 1, y: 2 }],
        gestures: [{ type: 'wait', waitMs: 100 }],
      },
    });
    assert.equal(both.error, undefined);
    assert.equal(both.result.isError, true);
    const body = JSON.parse(both.result.content.find((part) => part.type === 'text').text);
    assert.equal(body.ok, false);
    assert.equal(body.stage, 'taps');
    assert.match(body.message, /cannot be combined/);
  } finally {
    await srv.close();
  }
  assert.equal(srv.stderr, '');
});

test('parseGesture and normalizeGestures support key and enc with strict validation and mixing', () => {
  assert.deepEqual(parseGesture('key:NEXT'), { type: 'key', key: 'next', waitMs: 100 });
  assert.deepEqual(parseGesture('key:Enter,2f'), { type: 'key', key: 'enter', waitFrames: 2, waitMs: 66 });
  assert.deepEqual(parseGesture('enc:+1'), { type: 'enc', action: 'turn', steps: 1, waitMs: 100 });
  assert.deepEqual(parseGesture('enc:-3,50ms'), { type: 'enc', action: 'turn', steps: -3, waitMs: 50 });
  assert.deepEqual(parseGesture('enc:press'), { type: 'enc', action: 'press', holdMs: 60, waitMs: 150 });
  assert.deepEqual(parseGesture('enc:press,200ms'), { type: 'enc', action: 'press', holdMs: 60, waitMs: 200 });
  assert.deepEqual(parseGesture('enc:longpress'), { type: 'enc', action: 'longpress', holdMs: 600, waitMs: 150 });
  assert.deepEqual(parseGesture('enc:longpress,800ms,50ms'), {
    type: 'enc', action: 'longpress', holdMs: 800, waitMs: 50,
  });

  // Invalid key names and out-of-range encoder steps must be rejected.
  for (const bad of [
    'key:', 'key:space', 'key:enter,10ms,20ms', 'key:enter,-1ms',
    'enc:', 'enc:0', 'enc:+0', 'enc:-0', 'enc:5', 'enc:+101', 'enc:-101',
    'enc:press,10ms,20ms', 'enc:longpress,0ms', 'enc:+1,10ms,20ms', 'enc:spin',
  ]) {
    assert.throws(() => parseGesture(bad), /--gesture/, `expected rejection for ${bad}`);
  }

  // Encoding for shot.exe + duration budget calculation.
  assert.equal(shotGestureArg({ type: 'key', key: 'next', waitMs: 100 }), 'key,next,100');
  assert.equal(shotGestureArg({ type: 'enc', action: 'turn', steps: 2, waitMs: 80 }), 'enc,+2,80');
  assert.equal(shotGestureArg({ type: 'enc', action: 'turn', steps: -1, waitMs: 100 }), 'enc,-1,100');
  assert.equal(shotGestureArg({ type: 'enc', action: 'press', holdMs: 60, waitMs: 150 }), 'enc,press,60,150');
  assert.equal(shotGestureArg({ type: 'enc', action: 'longpress', holdMs: 700, waitMs: 150 }), 'enc,longpress,700,150');
  assert.equal(stepDurationMs({ type: 'key', key: 'next', waitMs: 100 }), 133);
  assert.equal(stepDurationMs({ type: 'enc', action: 'turn', steps: -3, waitMs: 100 }), 148);
  assert.equal(stepDurationMs({ type: 'enc', action: 'press', holdMs: 60, waitMs: 150 }), 210);

  // Interleaving key/enc with touch gestures in CLI argv order.
  const parsed = parseArgs([
    'render',
    '--shape', 'round',
    '--gesture', 'enc:+1',
    '--gesture', 'enc:press',
    '--gesture', 'key:next',
    '--gesture', 'key:enter',
    '--tap', '120,120',
  ]);
  assert.equal(validationProblem(parsed.command, parsed.flags, parsed.positionals), null);
  const steps = interactionSteps(parsed.flags);
  assert.deepEqual(steps.map((s) => s.type), ['enc', 'enc', 'key', 'key', 'tap']);
  assert.equal(normalizeGestures(steps, { width: 240, height: 240 }).length, 5);
});
