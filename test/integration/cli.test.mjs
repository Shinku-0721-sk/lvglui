// End-to-end CLI test on the committed fixture: build once, then render with
// --no-build --json. The fixture's lvglui.json carries the display, because the
// tool never defaults to 240x320; a copy without that key must fail.
//
// The JSON contract matters to hosts: stdout must be exactly one parseable
// result object, and --no-build must not rebuild when shot.exe is already warm.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { ensureFixture, projectWithoutDisplay, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture();
const SKIP = fx.skip ?? false;

test('build once, then render --no-build --json', {
  skip: SKIP,
  timeout: 20 * 60 * 1000,
}, () => {
  const build = runCli([
    'build',
    '--project', fx.projectDir,
    '--width', '240',
    '--height', '320',
  ]);
  assert.equal(
    build.status,
    0,
    `build failed (exit ${build.status})\nstdout: ${build.stdout}\nstderr: ${build.stderr}`,
  );

  const render = runCli([
    'render',
    '--project', fx.projectDir,
    '--no-build',
    '--json',
  ]);
  assert.equal(
    render.status,
    0,
    `render failed (exit ${render.status})\nstdout: ${render.stdout}\nstderr: ${render.stderr}`,
  );

  let result;
  assert.doesNotThrow(() => {
    result = JSON.parse(render.stdout);
  }, `stdout is not pure JSON:\n${render.stdout}`);
  assert.equal(result.ok, true);
  assert.equal(result.buildMs, 0, '--no-build rebuilt instead of reusing shot.exe');
  assert.match(result.meta.png.sha256, /^[0-9a-f]{64}$/);
  assert.ok(fs.existsSync(result.pngPath), `missing ${result.pngPath}`);
  assert.equal(typeof result.metaPath, 'string');
  assert.ok(fs.existsSync(result.metaPath), `missing ${result.metaPath}`);
});

test('doctor without display exits 1 and keeps stdout pure JSON', { skip: SKIP }, () => {
  // No display key and no width/height: loadContext reports a problem and
  // doctor turns it into fail checks. stdout must still be one JSON object.
  const noDisplay = projectWithoutDisplay();
  const doctor = runCli(['doctor', '--project', noDisplay.projectDir, '--json']);
  assert.equal(doctor.status, 1, `expected exit 1, got ${doctor.status}`);

  let result;
  assert.doesNotThrow(() => {
    result = JSON.parse(doctor.stdout);
  }, `stdout is not pure JSON:\n${doctor.stdout}`);
  assert.equal(result.ok, false);
  assert.ok(Array.isArray(result.problems) && result.problems.length > 0);
  assert.match(doctor.stderr, /--width/);
});

test('usage errors exit 2 without touching a project', () => {
  const unknown = runCli(['no-such-command']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知命令/);

  const badWidth = runCli(['render', '--width', 'abc']);
  assert.equal(badWidth.status, 2);
  assert.match(badWidth.stderr, /--width/);
});
