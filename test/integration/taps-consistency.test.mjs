// Regression: a taps render that reuses the same --out directory must not
// leave the PREVIOUS successful bundle damaged when this run fails.
//
// The failure is deterministic and does not touch permissions or timing: a
// directory is pre-created at the path the second round alone would create
// (taps/step-2.png). Round 1 has a single step, so it never needs that path;
// round 2 has two steps and must fail on it.
//
// Contract asserted here:
//   - round 2 fails, and the first-round bundle (meta.json, shot.png,
//     tree.json, taps/step-1.*) is byte-for-byte unchanged;
//   - no half-published step-2 file is left claiming success;
//   - once the blocker is removed, the same --out retries to success and its
//     own paths/hashes are self-consistent.
//
// Scope: this covers one call finishing or failing recoverably. It is NOT a
// claim of atomicity against a crashed process or a concurrent second writer.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture();

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Every managed file of a successful taps bundle, keyed by output-relative path.
const MANAGED = ['meta.json', 'shot.png', 'tree.json'];

function bundleSnapshot(outDir, files) {
  const snapshot = new Map();
  for (const relative of files) {
    const full = path.join(outDir, relative);
    snapshot.set(relative, fs.existsSync(full) ? sha(full) : null);
  }
  return snapshot;
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

test('taps failure in a reused --out keeps the previous successful bundle intact', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, () => {
  const out = path.join(fx.outDir, 'taps-atomic');
  fs.rmSync(out, { recursive: true, force: true });

  const args = ['render', '--project', fx.projectDir, '--page', 'settings', '--out', out, '--frames', '1', '--json'];

  // ---- round 1: one step, succeeds -------------------------------------
  const first = runCli([...args, '--tap', '120,160,1f']);
  assert.equal(first.status, 0, `round 1 should succeed:\n${first.stdout}\n${first.stderr}`);
  const firstBody = first.json();
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.interaction.steps.length, 1);

  const stepFiles = ['taps/step-1.png', 'taps/step-1.json'];
  const managed = [...MANAGED, ...stepFiles];
  for (const relative of managed) {
    assert.ok(fs.existsSync(path.join(out, relative)), `round 1 did not produce ${relative}`);
  }
  const before = bundleSnapshot(out, managed);
  const tapsBefore = listDir(path.join(out, 'taps'));

  // ---- blocker: the second round alone needs taps/step-2.png -----------
  const blocker = path.join(out, 'taps', 'step-2.png');
  fs.mkdirSync(blocker, { recursive: true });

  // ---- round 2: two steps, must fail -----------------------------------
  const second = runCli([...args, '--tap', '120,160,1f', '--tap', '0,0,1f']);
  assert.notEqual(second.status, 0, 'round 2 should fail on the blocked path');

  // The old bundle must survive untouched.
  const after = bundleSnapshot(out, managed);
  for (const relative of managed) {
    assert.equal(
      after.get(relative),
      before.get(relative),
      `round 2 modified the previously published ${relative}`,
    );
  }

  // No half-published extra step may appear, and the blocker is not a bundle file.
  const tapsAfter = listDir(path.join(out, 'taps')).filter((name) => !name.startsWith('.'));
  assert.deepEqual(
    tapsAfter,
    [...tapsBefore, 'step-2.png'].sort(),
    `round 2 left unexpected files in taps/: ${JSON.stringify(tapsAfter)}`,
  );

  // ---- unblock and retry: same --out must succeed and self-agree --------
  fs.rmdirSync(blocker);
  const retry = runCli([...args, '--tap', '120,160,1f', '--tap', '0,0,1f']);
  assert.equal(retry.status, 0, `retry should succeed:\n${retry.stdout}\n${retry.stderr}`);
  const retryBody = retry.json();
  assert.equal(retryBody.ok, true);
  assert.equal(retryBody.interaction.steps.length, 2);

  const meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8'));
  assert.equal(meta.interaction.steps.length, 2);
  assert.equal(meta.png.sha256, sha(path.join(out, 'shot.png')));
  assert.equal(meta.interaction.steps[1].sha256, sha(path.join(out, 'taps', 'step-2.png')));
  assert.equal(meta.interaction.steps[0].sha256, sha(path.join(out, 'taps', 'step-1.png')));
  assert.ok(fs.existsSync(path.join(out, 'taps', 'step-2.json')));

  // A shorter round on the same --out must drop the now-stale step files.
  const shorter = runCli([...args, '--tap', '120,160,1f']);
  assert.equal(shorter.status, 0, shorter.stderr);
  assert.equal(fs.existsSync(path.join(out, 'taps', 'step-2.png')), false);
  assert.equal(fs.existsSync(path.join(out, 'taps', 'step-2.json')), false);
  assert.equal(fs.existsSync(path.join(out, 'taps', 'step-1.png')), true);
});
