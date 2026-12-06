export const FRAME_MS = 33;
export const MAX_TAPS = 32;
export const MAX_WAIT_MS = 10_000 * FRAME_MS;

// CLI shorthand. Objects in the public API use numeric coordinates and either
// waitFrames or waitMs, so the unit never depends on the caller's locale.
export function parseTap(spec) {
  const match = typeof spec === 'string' && /^(\d+),(\d+)(?:,(\d+)(f|ms))?$/.exec(spec);
  if (!match) throw new Error('--tap needs x,y[,Nf|Nms], for example --tap 120,80,5f');
  const [, x, y, wait, unit] = match;
  return { x: Number(x), y: Number(y), ...(unit && { [unit === 'f' ? 'waitFrames' : 'waitMs']: Number(wait) }) };
}

export function normalizeTaps(taps, display) {
  if (taps === undefined) return [];
  if (!Array.isArray(taps) || taps.length < 1 || taps.length > MAX_TAPS) {
    throw new Error(`taps must be an array of 1..${MAX_TAPS} steps`);
  }
  let totalWait = 0;
  return Array.from(taps, (tap, i) => {
    const invalid = (message) => new Error(`tap ${i + 1}: ${message}`);
    if (!tap || typeof tap !== 'object' || Array.isArray(tap)
      || Object.keys(tap).some((key) => !['x', 'y', 'waitFrames', 'waitMs'].includes(key))) {
      throw invalid('expected { x, y, waitFrames? | waitMs? }');
    }
    const { x, y, waitFrames, waitMs = 0 } = tap;
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) {
      throw invalid('coordinates must be non-negative integer pixels');
    }
    if (display && (x >= display.width || y >= display.height)) {
      throw invalid(`coordinates must be within ${display.width}x${display.height} (origin 0,0)`);
    }
    if (waitFrames !== undefined && tap.waitMs !== undefined) {
      throw invalid('choose either waitFrames or waitMs');
    }
    const ms = waitFrames === undefined ? waitMs : waitFrames * FRAME_MS;
    if ((waitFrames !== undefined && !Number.isSafeInteger(waitFrames))
      || !Number.isSafeInteger(ms) || ms < 0 || ms > MAX_WAIT_MS) {
      throw invalid(`wait must be a non-negative integer (at most ${MAX_WAIT_MS} ms)`);
    }
    totalWait += ms;
    if (totalWait > MAX_WAIT_MS) throw invalid(`total wait exceeds ${MAX_WAIT_MS} ms`);
    return { x, y, ...(waitFrames !== undefined && { waitFrames }), waitMs: ms };
  });
}
