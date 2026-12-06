import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, validationProblem } from '../../cli/lvglui.mjs';
import { MAX_TAPS, MAX_WAIT_MS, normalizeTaps, parseTap } from '../../core/taps.mjs';

const display = { width: 240, height: 320 };

test('CLI reads repeated taps in order and supports both wait units', () => {
  const args = parseArgs(['render', '--tap', '0,0', '--tap=239,319,2f', '--tap', '1,2,40ms']);
  assert.equal(validationProblem(args.command, args.flags, args.positionals), null);
  assert.deepEqual(normalizeTaps(args.flags.tap.map(parseTap), display), [
    { x: 0, y: 0, waitMs: 0 },
    { x: 239, y: 319, waitFrames: 2, waitMs: 66 },
    { x: 1, y: 2, waitMs: 40 },
  ]);
});

test('CLI rejects missing or malformed taps and unsupported combinations', () => {
  for (const tokens of [
    ['render', '--tap'], ['render', '--tap', '1,2,3'], ['render', '--tap', '1,2,-3ms'],
    ['render', '--all-pages', '--tap', '1,2'], ['preview', '--tap', '1,2'],
  ]) {
    const args = parseArgs(tokens);
    assert.match(validationProblem(args.command, args.flags, args.positionals), /--tap/);
  }
});

test('tap validation rejects unsafe bounds, ambiguous waits and oversized sequences', () => {
  assert.deepEqual(normalizeTaps(undefined, display), []);
  for (const taps of [null, [], Array(MAX_TAPS + 1).fill({ x: 0, y: 0 })]) {
    assert.throws(() => normalizeTaps(taps, display), /1\.\.32/);
  }
  for (const tap of [
    { x: 240, y: 0 }, { x: 0, y: 320 }, { x: 1.5, y: 0 }, { x: -1, y: 0 },
    { x: '0', y: 0 }, { x: 0, y: 0, waitMs: 0, waitFrames: 0 },
    { x: 0, y: 0, waitMs: -1 }, { x: 0, y: 0, waitMs: null },
    { x: 0, y: 0, waitFrames: 0.5 }, { x: 0, y: 0, waitMs: MAX_WAIT_MS + 1 },
    { x: 0, y: 0, waiMs: 100 },
  ]) {
    assert.throws(() => normalizeTaps([tap], display), /tap 1:/);
  }
  assert.throws(() => normalizeTaps([
    { x: 0, y: 0, waitMs: MAX_WAIT_MS }, { x: 0, y: 0, waitMs: 1 },
  ], display), /tap 2: total wait/);
});
