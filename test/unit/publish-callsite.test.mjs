// The REAL decision lives in core/render.mjs, so assert against its text
// rather than a copy: the stage directory may only survive when the publish
// reported files it could not restore, and the disarm must precede fail().
//
// This is a structural test on purpose - driving the true branch end-to-end
// needs the filesystem to fail during a live publish, which the unit tests
// already cover at the publishBundle level.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { repoRoot } from '../integration/helpers/fixture.mjs';

const source = fs.readFileSync(path.join(repoRoot, 'core', 'render.mjs'), 'utf8');

test('render keeps the stage when publish could not restore, and disarms cleanup first', () => {
  const branch = /if \(published\.unrestored\.length > 0\) \{([\s\S]*?)\n      \}/.exec(source);
  assert.ok(branch, 'the unrestored branch is gone; the recovery contract changed');

  const body = branch[1];
  const disarmAt = Math.max(body.indexOf('stageCleanup = null;'), body.indexOf('plan.clearStageCleanup();'));
  const failAt = body.indexOf('fail(');
  assert.ok(disarmAt >= 0, 'the unrestored branch no longer disarms stage cleanup');
  assert.ok(failAt >= 0, 'the unrestored branch no longer returns a failure');
  assert.ok(
    disarmAt < failAt,
    'stageCleanup must be disarmed BEFORE fail(), otherwise fail() deletes the backups',
  );
  assert.match(body, /backup|备份|kept in/i, 'the message must name where the backups survive');
});

test('the success path still cleans the stage up', () => {
  // Recovery disarm (`plan.clearStageCleanup();` inside finalizeRenderPlan)
  // plus the post-cleanup reset (`stageCleanup = null;` inside cleanupTemp).
  const resets = source.match(/^\s*stageCleanup = null;/gm) ?? [];
  const clears = source.match(/^\s*plan\.clearStageCleanup\(\);/gm) ?? [];
  assert.equal(resets.length, 1, 'expected the post-cleanup reset inside cleanupTemp');
  assert.equal(clears.length, 1, 'expected the recovery disarm before fail()');
  assert.match(source, /clearStageCleanup:\s*\(\)\s*=>\s*\{\s*stageCleanup = null;\s*\}/);
  assert.match(source, /^\s*let stageCleanup = null;$/m);
  // The cleanup call itself must still exist after the publish branch.
  assert.match(source, /if \(stageCleanup\) \{\n\s*try \{\n\s*stageCleanup\(\);/);
});
