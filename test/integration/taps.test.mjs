import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture();

test('headless taps drive LVGL click events and advance virtual time between snapshots', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, () => {
  const out = path.join(fx.outDir, 'tap-test');
  const args = ['render', '--project', fx.projectDir, '--page', 'settings', '--out', out, '--frames', '1', '--json'];
  const run = (extra) => {
    const run = runCli([...args, ...extra]);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    return run.json();
  };
  // Miss first, then click the centered label, then miss again while enough
  // time passes for the click handler's one-shot LVGL timer to fire.
  const sequence = ['--tap', '0,0', '--tap', '120,160,1f', '--tap', '239,319,27ms'];
  const first = run(sequence);
  const second = run([...sequence, '--no-build']);
  assert.deepEqual(first.interaction, second.interaction);
  assert.deepEqual(first.meta.interaction, first.interaction);
  const { steps } = first.interaction;
  assert.deepEqual(steps.map(({ atMs, captureMs }) => [atMs, captureMs]), [[33, 33], [33, 66], [66, 93]]);
  const labelText = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).root.children[0].text;
  assert.deepEqual(steps.map(({ tree }) => labelText(path.join(out, tree))), ['settings', 'clicked', 'applied']);
  assert.equal(labelText(first.treePath), 'applied');
  assert.equal(new Set(steps.map((step) => step.sha256)).size, 3);
  assert.deepEqual(fs.readFileSync(path.join(out, steps[2].png)), fs.readFileSync(first.pngPath));
  assert.equal(steps[2].sha256, first.meta.png.sha256);

  run(['--no-build', '--tap', '120,160,2f']);
  assert.equal(fs.existsSync(path.join(out, steps[1].png)), false);
  assert.equal(fs.existsSync(path.join(out, steps[2].tree)), false);

  const invalid = runCli([...args, '--tap', '240,0']);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(invalid.json().error.stage, 'taps');
});
