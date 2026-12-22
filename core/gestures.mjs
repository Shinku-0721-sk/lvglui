// High-level headless gestures shared by the CLI, MCP server and renderer.
//
// A gesture step is a plain object with `type`:
//   { type: 'tap', x, y, waitFrames?, waitMs }
//   { type: 'longpress', x, y, holdFrames?, holdMs, waitFrames?, waitMs }
//   { type: 'swipe', x1, y1, x2, y2, durationFrames?, durationMs, waitFrames?, waitMs }
//   { type: 'drag', x1, y1, x2, y2, durationFrames?, durationMs, settleMs, waitFrames?, waitMs }
//   { type: 'wait', waitFrames?, waitMs }
//
// The CLI accepts `--gesture <type>:<args>` where durations use `<N>f`
// (N frames of 33 ms) or `<N>ms`. Coordinates are absolute screen pixels.

import { FRAME_MS } from './taps.mjs';

export { FRAME_MS };

export const MAX_STEPS = 32;
export const MAX_TOTAL_MS = 10_000 * FRAME_MS;
export const DEFAULT_LONGPRESS_MS = 600;
export const DEFAULT_SWIPE_MS = 200;
export const DEFAULT_DRAG_MS = 330;
export const DRAG_SETTLE_FRAMES = 4;
export const DRAG_SETTLE_MS = DRAG_SETTLE_FRAMES * FRAME_MS;

const GESTURE_TYPES = ['tap', 'longpress', 'swipe', 'drag', 'wait'];

// Steps returned by parseGesture() are already canonical (they carry both
// `*Frames` and the derived `*Ms`). Marking them lets normalizeGestures accept
// its parser's own output while still rejecting an input that supplies both
// units itself.
const PARSED_GESTURES = new WeakSet();

const COMMON_KEYS = ['type', 'waitFrames', 'waitMs'];
const ALLOWED_KEYS = {
  tap: new Set([...COMMON_KEYS, 'x', 'y']),
  longpress: new Set([...COMMON_KEYS, 'x', 'y', 'holdFrames', 'holdMs']),
  swipe: new Set([...COMMON_KEYS, 'x1', 'y1', 'x2', 'y2', 'durationFrames', 'durationMs']),
  drag: new Set([...COMMON_KEYS, 'x1', 'y1', 'x2', 'y2', 'durationFrames', 'durationMs', 'settleMs']),
  wait: new Set(COMMON_KEYS),
};

/** Virtual time consumed by one normalized gesture step (ms). */
export function stepDurationMs(step) {
  switch (step.type) {
    case 'tap':
      return step.waitMs;
    case 'longpress':
      return step.holdMs + step.waitMs;
    case 'swipe':
      return step.durationMs + step.waitMs;
    case 'drag':
      return step.durationMs + DRAG_SETTLE_MS + step.waitMs;
    case 'wait':
      return step.waitMs;
    default:
      throw new Error(`unknown gesture type: ${step.type}`);
  }
}

/** Encode a normalized step for shot.exe's `--gesture` machine format. */
export function shotGestureArg(step) {
  switch (step.type) {
    case 'tap':
      return `tap,${step.x},${step.y},${step.waitMs}`;
    case 'longpress':
      return `longpress,${step.x},${step.y},${step.holdMs},${step.waitMs}`;
    case 'swipe':
      return `swipe,${step.x1},${step.y1},${step.x2},${step.y2},${step.durationMs},${step.waitMs}`;
    case 'drag':
      return `drag,${step.x1},${step.y1},${step.x2},${step.y2},${step.durationMs},${step.waitMs}`;
    case 'wait':
      return `wait,${step.waitMs}`;
    default:
      throw new Error(`unknown gesture type: ${step.type}`);
  }
}

function resolveDuration(step, framesKey, msKey, { positive, parsed = false }, invalid) {
  const frames = step[framesKey];
  const count = step[msKey];
  const kind = positive ? 'positive' : 'non-negative';
  if (frames !== undefined && count !== undefined) {
    if (!parsed || !Number.isSafeInteger(frames) || frames * FRAME_MS !== count) {
      throw invalid(`choose either ${framesKey} or ${msKey}`);
    }
  }
  if (frames !== undefined) {
    if (!Number.isSafeInteger(frames) || (positive ? frames <= 0 : frames < 0)) {
      throw invalid(`${framesKey} must be a ${kind} integer`);
    }
    const ms = frames * FRAME_MS;
    if (!Number.isSafeInteger(ms)) throw invalid(`${msKey} is too large`);
    if (ms > MAX_TOTAL_MS) throw invalid(`${msKey} must be at most ${MAX_TOTAL_MS} ms`);
    return { frames, ms };
  }
  if (count !== undefined) {
    if (!Number.isSafeInteger(count) || (positive ? count <= 0 : count < 0)) {
      throw invalid(`${msKey} must be a ${kind} integer`);
    }
    if (count > MAX_TOTAL_MS) throw invalid(`${msKey} must be at most ${MAX_TOTAL_MS} ms`);
    return { ms: count };
  }
  return null;
}

function resolvePoint(step, xKey, yKey, display, invalid) {
  const x = step[xKey];
  const y = step[yKey];
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) {
    throw invalid('coordinates must be non-negative integer pixels');
  }
  if (display && (x >= display.width || y >= display.height)) {
    throw invalid(`coordinates must be within ${display.width}x${display.height} (origin 0,0)`);
  }
  return { x, y };
}

/**
 * Validate and normalize a gesture step array. `display` enables the screen
 * bounds check; pass undefined when only syntax/limits are known (CLI parse).
 */
export function normalizeGestures(gestures, display) {
  if (gestures === undefined) return [];
  if (!Array.isArray(gestures) || gestures.length < 1 || gestures.length > MAX_STEPS) {
    throw new Error(`gestures must be an array of 1..${MAX_STEPS} steps`);
  }
  let totalMs = 0;
  return Array.from(gestures, (gesture, i) => {
    if (!gesture || typeof gesture !== 'object' || Array.isArray(gesture)) {
      throw new Error(`gesture ${i + 1}: expected a gesture object with type tap|longpress|swipe|drag|wait`);
    }
    const { type } = gesture;
    const parsed = PARSED_GESTURES.has(gesture);
    const known = typeof type === 'string' && Object.prototype.hasOwnProperty.call(ALLOWED_KEYS, type);
    const invalid = (message) => new Error(`${known ? `${type} ${i + 1}` : `gesture ${i + 1}`}: ${message}`);
    if (!known) {
      throw invalid('type must be tap, longpress, swipe, drag or wait');
    }
    for (const key of Object.keys(gesture)) {
      if (!ALLOWED_KEYS[type].has(key)) {
        throw invalid(`unexpected property ${JSON.stringify(key)}`);
      }
    }

    let step;
    if (type === 'tap') {
      const { x, y } = resolvePoint(gesture, 'x', 'y', display, invalid);
      const wait = resolveDuration(gesture, 'waitFrames', 'waitMs', { positive: false, parsed }, invalid) ?? { ms: 0 };
      step = {
        type: 'tap', x, y,
        ...(wait.frames !== undefined && { waitFrames: wait.frames }),
        waitMs: wait.ms,
      };
    } else if (type === 'longpress') {
      const { x, y } = resolvePoint(gesture, 'x', 'y', display, invalid);
      const hold = resolveDuration(gesture, 'holdFrames', 'holdMs', { positive: true, parsed }, invalid)
        ?? { ms: DEFAULT_LONGPRESS_MS };
      const wait = resolveDuration(gesture, 'waitFrames', 'waitMs', { positive: false, parsed }, invalid) ?? { ms: 0 };
      step = {
        type: 'longpress', x, y,
        ...(hold.frames !== undefined && { holdFrames: hold.frames }),
        holdMs: hold.ms,
        ...(wait.frames !== undefined && { waitFrames: wait.frames }),
        waitMs: wait.ms,
      };
    } else if (type === 'swipe' || type === 'drag') {
      const start = resolvePoint(gesture, 'x1', 'y1', display, invalid);
      const end = resolvePoint(gesture, 'x2', 'y2', display, invalid);
      if (start.x === end.x && start.y === end.y) {
        throw invalid('start and end must not be the same point');
      }
      const fallback = type === 'swipe' ? DEFAULT_SWIPE_MS : DEFAULT_DRAG_MS;
      const duration = resolveDuration(gesture, 'durationFrames', 'durationMs', { positive: true, parsed }, invalid)
        ?? { ms: fallback };
      const wait = resolveDuration(gesture, 'waitFrames', 'waitMs', { positive: false, parsed }, invalid) ?? { ms: 0 };
      if (type === 'drag' && gesture.settleMs !== undefined && gesture.settleMs !== DRAG_SETTLE_MS) {
        throw invalid(`settleMs must be ${DRAG_SETTLE_MS}`);
      }
      step = {
        type,
        x1: start.x, y1: start.y, x2: end.x, y2: end.y,
        ...(duration.frames !== undefined && { durationFrames: duration.frames }),
        durationMs: duration.ms,
        ...(type === 'drag' && { settleMs: DRAG_SETTLE_MS }),
        ...(wait.frames !== undefined && { waitFrames: wait.frames }),
        waitMs: wait.ms,
      };
    } else {
      const wait = resolveDuration(gesture, 'waitFrames', 'waitMs', { positive: true, parsed }, invalid);
      if (!wait) throw invalid('wait needs a duration greater than 0');
      step = {
        type: 'wait',
        ...(wait.frames !== undefined && { waitFrames: wait.frames }),
        waitMs: wait.ms,
      };
    }

    totalMs += stepDurationMs(step);
    if (totalMs > MAX_TOTAL_MS) {
      throw invalid(`total duration exceeds ${MAX_TOTAL_MS} ms`);
    }
    return step;
  });
}

/** Parse one CLI `--gesture <spec>` string into a normalized step. */
export function parseGesture(spec) {
  const fail = (message) => {
    throw new Error(`--gesture ${message}`);
  };
  const finish = (step) => {
    PARSED_GESTURES.add(step);
    return step;
  };
  if (typeof spec !== 'string' || spec === '') {
    fail('needs <tap|longpress|swipe|drag|wait>:<args>, for example --gesture tap:120,80,2f');
  }
  const colon = spec.indexOf(':');
  if (colon <= 0) {
    fail('needs <tap|longpress|swipe|drag|wait>:<args>, for example --gesture tap:120,80,2f');
  }
  const type = spec.slice(0, colon);
  if (!GESTURE_TYPES.includes(type)) {
    fail(`unknown gesture type ${JSON.stringify(type)}; expected tap, longpress, swipe, drag or wait`);
  }
  const body = spec.slice(colon + 1);
  if (body === '') fail(`${type} needs arguments after ":"`);
  const parts = body.split(',');
  if (parts.some((part) => part === '')) fail(`empty field in ${JSON.stringify(spec)}`);

  const coord = (text, name) => {
    if (!/^\d+$/.test(text)) fail(`${type} ${name} must be a non-negative integer pixel`);
    const value = Number(text);
    if (!Number.isSafeInteger(value)) fail(`${type} ${name} is too large`);
    return value;
  };
  const duration = (text, name, { positive }) => {
    const match = /^(\d+)(f|ms)$/.exec(text);
    if (!match) fail(`${type} ${name} needs <N>f or <N>ms`);
    const n = Number(match[1]);
    if (!Number.isSafeInteger(n)) fail(`${type} ${name} is too large`);
    let frames;
    let ms = n;
    if (match[2] === 'f') {
      frames = n;
      ms = n * FRAME_MS;
      if (!Number.isSafeInteger(ms)) fail(`${type} ${name} is too large`);
    }
    if (positive ? ms <= 0 : ms < 0) {
      fail(`${type} ${name} must be ${positive ? 'greater than 0' : 'non-negative'} (<N>f or <N>ms)`);
    }
    if (ms > MAX_TOTAL_MS) fail(`${type} ${name} must be at most ${MAX_TOTAL_MS} ms`);
    return { ...(frames !== undefined && { frames }), ms };
  };

  if (type === 'tap') {
    if (parts.length < 2 || parts.length > 3) {
      fail('tap needs x,y[,wait], for example --gesture tap:120,80,2f');
    }
    const x = coord(parts[0], 'x');
    const y = coord(parts[1], 'y');
    const wait = parts.length === 3 ? duration(parts[2], 'wait', { positive: false }) : { ms: 0 };
    return finish({
      type: 'tap', x, y,
      ...(wait.frames !== undefined && { waitFrames: wait.frames }),
      waitMs: wait.ms,
    });
  }

  if (type === 'longpress') {
    if (parts.length < 2 || parts.length > 4) {
      fail('longpress needs x,y[,hold][,wait], for example --gesture longpress:120,80,600ms');
    }
    const x = coord(parts[0], 'x');
    const y = coord(parts[1], 'y');
    const hold = parts.length >= 3
      ? duration(parts[2], 'hold', { positive: true })
      : { ms: DEFAULT_LONGPRESS_MS };
    const wait = parts.length === 4
      ? duration(parts[3], 'wait', { positive: false })
      : { ms: 0 };
    return finish({
      type: 'longpress', x, y,
      ...(hold.frames !== undefined && { holdFrames: hold.frames }),
      holdMs: hold.ms,
      ...(wait.frames !== undefined && { waitFrames: wait.frames }),
      waitMs: wait.ms,
    });
  }

  if (type === 'swipe' || type === 'drag') {
    if (parts.length < 4 || parts.length > 6) {
      fail(`${type} needs x1,y1,x2,y2[,duration][,wait], for example --gesture ${type}:10,200,10,60,200ms`);
    }
    const x1 = coord(parts[0], 'x1');
    const y1 = coord(parts[1], 'y1');
    const x2 = coord(parts[2], 'x2');
    const y2 = coord(parts[3], 'y2');
    if (x1 === x2 && y1 === y2) {
      fail(`${type} start and end must not be the same point`);
    }
    const fallback = type === 'swipe' ? DEFAULT_SWIPE_MS : DEFAULT_DRAG_MS;
    const dur = parts.length >= 5
      ? duration(parts[4], 'duration', { positive: true })
      : { ms: fallback };
    const wait = parts.length === 6
      ? duration(parts[5], 'wait', { positive: false })
      : { ms: 0 };
    return finish({
      type,
      x1, y1, x2, y2,
      ...(dur.frames !== undefined && { durationFrames: dur.frames }),
      durationMs: dur.ms,
      ...(type === 'drag' && { settleMs: DRAG_SETTLE_MS }),
      ...(wait.frames !== undefined && { waitFrames: wait.frames }),
      waitMs: wait.ms,
    });
  }

  // wait
  if (parts.length !== 1) {
    fail('wait needs exactly one duration (<N>f or <N>ms), for example --gesture wait:200ms');
  }
  const wait = duration(parts[0], 'duration', { positive: true });
  return finish({
    type: 'wait',
    ...(wait.frames !== undefined && { waitFrames: wait.frames }),
    waitMs: wait.ms,
  });
}
