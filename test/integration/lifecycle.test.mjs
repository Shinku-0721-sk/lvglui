// Lifecycle acceptance: can a reader of CLI products ONLY tell a page timer
// that is cleaned up from one that is leaked?
//
// The fixture (test/fixtures/lifecycle) has two pages:
//   A  owns a periodic lv_timer from the moment it is created and shows its
//      tick counter in a label page A owns.
//   B  is created by clicking A; it renders the same counter in labels that
//      page B owns, plus an "a=alive"/"a=gone" flag set from A's
//      LV_EVENT_DELETE callback.
//
// Two isolated copies of the project are compiled with a single differing
// macro (LIFECYCLE_CLEANUP): variant "clean" deletes A's timer in
// LV_EVENT_DELETE, variant "defect" does not. Nothing else differs, so any
// difference in the observable ticks comes from the timer lifecycle alone.
//
// Everything asserted below is read from the CLI's own products: the JSON
// result, meta.json and the per-step widget-tree JSON. Tap coordinates are
// derived from the initial tree (absolute x/y/w/h), never from C source.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ensureLifecycleFixture, namedText, runCli, uniqueNamed } from './helpers/lifecycle.mjs';

const WAIT_MS = 200; // ~6 frames at 33 ms; A's timer period is 10 ms
const parseTicks = (text) => {
  const match = /^ticks=(\d+)$/.exec(text ?? '');
  assert.ok(match, `unexpected counter text: ${JSON.stringify(text)}`);
  return Number(match[1]);
};

function pageTree(outDir, file) {
  // `interaction.steps[].tree` is relative to the render --out directory, while
  // `result.treePath` is absolute: accept both.
  return JSON.parse(fs.readFileSync(path.isAbsolute(file) ? file : path.join(outDir, file), 'utf8'));
}

// Center of the single object carrying `name`. Coordinates come from the tree,
// and an ambiguous name is a hard error so a tap can never hit the wrong thing.
function centerOf(root, name) {
  const hits = uniqueNamed(root, name);
  assert.equal(hits.length, 1, `expected exactly one "${name}", found ${hits.length}`);
  const node = hits[0];
  return {
    x: node.absX + Math.floor(node.w / 2),
    y: node.absY + Math.floor(node.h / 2),
    node,
  };
}

function runVariant(variant) {
  const fx = ensureLifecycleFixture(variant);
  const outDir = path.join(fx.outDir, 'lifecycle');
  const run = (extra) => {
    const result = runCli(['render', '--project', fx.projectDir, '--out', outDir, '--json', ...extra]);
    assert.equal(result.status, 0, `${variant} CLI failed (exit ${result.status})\n${result.stdout}\n${result.stderr}`);
    return result.json();
  };

  // ---- 1. Initial CLI product: page A, timer already running ---------------
  const initial = run(['--page', 'a', '--frames', '4']);
  assert.equal(initial.ok, true);

  const tree0 = pageTree(outDir, initial.treePath);
  const button = centerOf(tree0.root, 'a.goto');
  const count0 = parseTicks(namedText(tree0.root, 'a.count'));

  // The chosen blank point must be empty: no named object covers it, so the
  // "wait" tap cannot trigger anything.
  const display = initial.meta.display;
  const blank = { x: 6, y: 6 };
  const covers = (node) => blank.x >= node.absX && blank.x < node.absX + node.w
    && blank.y >= node.absY && blank.y < node.absY + node.h;
  const overBlank = [];
  const walk = (node) => {
    if (node && node.name && covers(node)) overBlank.push(node.name);
    for (const child of node?.children ?? []) walk(child);
  };
  walk(tree0.root);
  assert.deepEqual(overBlank, [], `blank point ${JSON.stringify(blank)} is covered by ${overBlank.join(',')}`);

  // Coordinates must be inside the panel; the CLI rejects out-of-range taps.
  for (const point of [button, blank]) {
    assert.ok(point.x >= 0 && point.x < display.width, `tap x ${point.x} outside 0..${display.width - 1}`);
    assert.ok(point.y >= 0 && point.y < display.height, `tap y ${point.y} outside 0..${display.height - 1}`);
  }

  // ---- 2. The timer really is running before the tap ----------------------
  // A counter that only ever reads the same number could be a timer that was
  // never created; more frames must produce more ticks.
  const warm = run(['--page', 'a', '--frames', '20']);
  const warmTicks = parseTicks(namedText(pageTree(outDir, warm.treePath).root, 'a.count'));
  assert.ok(warmTicks > count0, `timer not running before the tap: ${count0} ticks at 4 frames, ${warmTicks} at 20`);
  assert.ok(warmTicks > 0);

  // ---- 3. Enter B, snapshot immediately, then wait on a blank spot --------
  const sequence = ['--page', 'a', '--frames', '4', '--tap', `${button.x},${button.y},0ms`, '--tap', `${blank.x},${blank.y},${WAIT_MS}ms`];
  const tapped = run(sequence);
  const steps = tapped.interaction?.steps ?? [];
  assert.equal(steps.length, 2, 'expected two captured tap steps');

  const arrive = pageTree(outDir, steps[0].tree);
  const settled = pageTree(outDir, steps[1].tree);

  // B is on screen: its own labels are present and A's are not.
  assert.equal(uniqueNamed(arrive.root, 'b.ticks').length, 1);
  assert.equal(uniqueNamed(arrive.root, 'a.title').length, 0, 'page A still on screen after the tap');
  assert.equal(uniqueNamed(arrive.root, 'a.goto').length, 0, 'page A button still on screen after the tap');

  // A was destroyed for real, not merely hidden: its LV_EVENT_DELETE callback
  // ran (that is the only writer of this flag) and it is not a page switch
  // that kept the old screen cached.
  assert.equal(namedText(arrive.root, 'b.owner'), 'a=gone', 'page A was not deleted (only switched away)');

  const arriveTicks = parseTicks(namedText(arrive.root, 'b.ticks'));
  const settledTicks = parseTicks(namedText(settled.root, 'b.ticks'));
  assert.equal(namedText(settled.root, 'b.owner'), 'a=gone');
  assert.equal(uniqueNamed(settled.root, 'a.count').length, 0);

  // ---- 4. Negative control: a tap that misses must NOT count as reaching B -
  const miss = run(['--page', 'a', '--frames', '4', '--tap', `${blank.x},${blank.y},${WAIT_MS}ms`]);
  const missTree = pageTree(outDir, miss.interaction.steps[0].tree);
  const missNames = (missTree.root.children ?? []).map((child) => child.name);
  assert.ok(
    missNames.includes('a.title') && !missNames.includes('b.title'),
    `a tap on ${JSON.stringify(blank)} was reported as reaching B: ${JSON.stringify(missNames)}`,
  );
  assert.equal(uniqueNamed(missTree.root, 'b.ticks').length, 0, 'missed tap produced page B');

  return { count0, warmTicks, arriveTicks, settledTicks, button, blank, display, outDir };
}

const fx = ensureLifecycleFixture('clean');
const SKIP = fx.skip ?? false;

test('page timer lifecycle: CLI products separate cleaned-up from leaked timers', {
  skip: SKIP,
  timeout: 25 * 60 * 1000,
}, () => {
  const clean = runVariant('clean');
  const defect = runVariant('defect');

  // Same starting point and the same pre-tap dynamic in both variants, so the
  // only difference left is what happens to A's timer when A is deleted.
  assert.equal(clean.count0, defect.count0, 'variants start from a different tick count');
  assert.equal(clean.arriveTicks, defect.arriveTicks, 'variants differ at the moment B appears');

  // Correct page: the timer stopped with page A, so B's counter is frozen.
  assert.equal(
    clean.settledTicks,
    clean.arriveTicks,
    `cleaned-up timer kept ticking after page A was deleted (${clean.arriveTicks} -> ${clean.settledTicks})`,
  );

  // Defect page: the leaked timer keeps incrementing an object page B owns.
  assert.ok(
    defect.settledTicks > defect.arriveTicks,
    `leaked timer did not advance (${defect.arriveTicks} -> ${defect.settledTicks})`,
  );

  // The two CLI products must be distinguishable on their own.
  assert.notEqual(clean.settledTicks, defect.settledTicks, 'CLI products cannot tell the variants apart');
});
