// End-to-end real LVGL 9 integration test for M24a:
//   - Independent Node sensor simulator process (lvglui-sim-v1 active for-loop)
//   - Fixed-capacity FIFO ring buffer queue (zero dropped messages vs KV overwrite)
//   - Incremental KV updates preserving untouched --mock keys
//   - Exact 1 ms virtual-clock alignment (--tick-ms 1 and default 33)
//   - Fast Skip (buildMs === 0) when switching simulator script
//   - Offline scene replay --verify after DELETING the external simulator script
//   - Branch truncation preventing post-fork simTrace events from overwriting state

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadScene } from '../../core/scene.mjs';
import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture('sim-queue');

function findByName(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findByName(child, name);
    if (hit) return hit;
  }
  return null;
}

const readTree = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('M24a sim-queue: lossless FIFO queue, Fast Skip, baked offline replay, and 1ms tick', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-sim-ext-'));
  t.after(() => fs.rmSync(simDir, { recursive: true, force: true }));

  const simScript = path.join(simDir, 'sensor.mjs');
  const fullSensorCode = `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const nextAck = () => new Promise((r) => rl.once('line', r));
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

    // Burst at t=0: multiple pulse messages in the SAME tick + initial KV set.
    emit({
      set: { temp: 21.5, seq: 1, status: 'RUN' },
      push: [
        { topic: 'pulse', value: 10 },
        { topic: 'pulse', value: 20 },
        { topic: 'log', value: 'BOOT' },
      ],
      wait: 15,
    });
    await nextAck();

    // Fine 1ms-aligned burst at t=15 (partial set leaves 'tag' & 'status' intact).
    emit({
      set: { seq: 2 },
      push: [
        { topic: 'pulse', value: 30 },
        { topic: 'extra', value: 3.14 },
        { topic: 'log', value: 'MID' },
      ],
      wait: 35,
    });
    await nextAck();

    // Final event at t=50: updates temp/status and pushes final messages.
    emit({
      set: { temp: 36.5, seq: 3, status: 'HOT' },
      push: [
        { topic: 'pulse', value: 40 },
        { topic: 'flag', value: true },
        { topic: 'log', value: 'DONE' },
      ],
      done: true,
    });
    rl.close();
  `;
  fs.writeFileSync(simScript, fullSensorCode, 'utf8');

  const simCmd = `"${process.execPath}" "${simScript}"`;

  // 1. Cold build + run with --tick-ms 1, --mock tag=INIT, --save sim-baked.
  const out1 = path.join(fx.outDir, 'sim-run-1');
  const run1 = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', out1,
    '--frames', '2',
    '--mock', 'tag=INIT',
    '--sim', simCmd,
    '--sim-duration', '100',
    '--tick-ms', '1',
    '--save', 'sim-baked',
    '--json',
  ]);
  assert.equal(run1.status, 0, `sim render 1 failed:\n${run1.stdout}\n${run1.stderr}`);
  const r1 = run1.json();
  assert.equal(r1.ok, true);
  assert.equal(r1.meta.virtualTimeMs, 100);
  assert.deepEqual(r1.meta.sim, {
    events: 3,
    set: 7,
    push: 9,
    dropped: 0,
    remaining: 0,
  });

  const tree1 = readTree(r1.treePath).root;
  assert.equal(findByName(tree1, 'lbl_temp')?.text, '36.5C');
  assert.equal(findByName(tree1, 'lbl_seq')?.text, 'SEQ:3');
  assert.equal(findByName(tree1, 'lbl_status')?.text, 'HOT');
  assert.equal(findByName(tree1, 'lbl_tag')?.text, 'INIT'); // untouched by partial set!
  assert.equal(findByName(tree1, 'lbl_pulse')?.text, 'PULSE:4/100'); // 10+20+30+40, ZERO lost!
  assert.equal(findByName(tree1, 'lbl_log')?.text, 'LOG:3:DONE');
  assert.equal(findByName(tree1, 'lbl_other')?.text, 'OTHER:2'); // extra + flag
  assert.equal(findByName(tree1, 'lbl_dropped')?.text, 'DROP:0');

  const bakedPath = r1.savedScene.path;
  const bakedDoc = loadScene(bakedPath);
  assert.equal(bakedDoc.setup.tickMs, 1);
  assert.equal(bakedDoc.setup.simDurationMs, 100);
  assert.equal(bakedDoc.simTrace.events.length, 3);
  assert.ok(bakedDoc.simMeta, 'expected read-only simMeta in baked scene');

  // 2. Edit external script -> MUST hit Fast Skip (buildMs === 0) and default --tick-ms 33 works.
  fs.writeFileSync(simScript, `
    process.stdout.write(JSON.stringify({
      set: { temp: -5.5, seq: 9, status: 'COLD' },
      push: [{ topic: 'pulse', value: 7 }, { topic: 'pulse', value: 8 }],
      done: true,
    }) + '\\n');
  `, 'utf8');
  const out2 = path.join(fx.outDir, 'sim-run-2');
  const run2 = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', out2,
    '--mock', 'tag=KEEP',
    '--sim', simCmd,
    '--sim-duration', '100',
    '--json',
  ]);
  assert.equal(run2.status, 0, `sim render 2 failed:\n${run2.stdout}\n${run2.stderr}`);
  const r2 = run2.json();
  assert.equal(r2.buildMs, 0, `expected Fast Skip buildMs===0, got ${r2.buildMs}`);
  assert.equal(r2.meta.sim.dropped, 0);
  const tree2 = readTree(r2.treePath).root;
  assert.equal(findByName(tree2, 'lbl_temp')?.text, '-5.5C');
  assert.equal(findByName(tree2, 'lbl_seq')?.text, 'SEQ:9');
  assert.equal(findByName(tree2, 'lbl_status')?.text, 'COLD');
  assert.equal(findByName(tree2, 'lbl_tag')?.text, 'KEEP');
  assert.equal(findByName(tree2, 'lbl_pulse')?.text, 'PULSE:2/15');

  // 3. Restore the full 3-event script and save a scene WITH a gesture step
  //    (so step 0 baseline is warmup at t=2ms), then DELETE the external
  //    simulator script completely and replay both offline!
  fs.writeFileSync(simScript, fullSensorCode, 'utf8');
  const runTimeline = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'sim-timeline'),
    '--frames', '2',
    '--mock', 'tag=INIT',
    '--sim', simCmd,
    '--sim-duration', '100',
    '--tick-ms', '1',
    '--gesture', 'wait:60ms',
    '--save', 'sim-timeline',
    '--json',
  ]);
  assert.equal(runTimeline.status, 0, `sim timeline failed:\n${runTimeline.stdout}\n${runTimeline.stderr}`);
  const rTl = runTimeline.json();
  assert.equal(rTl.buildMs, 0, 'expected Fast Skip on timeline render');
  assert.equal(rTl.meta.virtualTimeMs, 100);
  const tlDoc = loadScene(rTl.savedScene.path);
  assert.equal(tlDoc.baseline.steps[0].virtualTimeMs, 2);

  fs.rmSync(simScript, { force: true });
  assert.equal(fs.existsSync(simScript), false);

  const outReplay = path.join(fx.outDir, 'sim-replay-offline');
  const replayRun = runCli([
    'replay', 'sim-baked',
    '--project', fx.projectDir,
    '--out', outReplay,
    '--verify',
    '--json',
  ]);
  assert.equal(replayRun.status, 0, `offline replay failed:\n${replayRun.stdout}\n${replayRun.stderr}`);
  const rep = replayRun.json();
  assert.equal(rep.ok, true);
  assert.equal(rep.verifyOk, true);
  assert.equal(rep.buildMs, 0, `expected Fast Skip buildMs===0 on replay, got ${rep.buildMs}`);
  assert.equal(rep.replay.pixelMatch, true);
  assert.equal(rep.replay.virtualTimeMatch, true);
  assert.equal(rep.replay.determinismOk, true);
  assert.equal(rep.replay.actualSha256, r1.meta.png.sha256);

  // 4. Branch truncation from step 0 (t=2ms): post-fork t=15 and t=50 events must NOT overwrite branch!
  //    AND P1-8: partial --branch-mock must preserve t=0 simTrace key `seq=1` (not revert to 0)!
  const branchRun = runCli([
    'replay', 'sim-timeline',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'sim-branch'),
    '--to-step', '0',
    '--branch-mock', '{"temp":88.0,"status":"BRANCH"}',
    '--save', 'sim-timeline-branched',
    '--json',
  ]);
  assert.equal(branchRun.status, 0, `branch replay failed:\n${branchRun.stdout}\n${branchRun.stderr}`);
  const br = branchRun.json();
  assert.equal(br.buildMs, 0);
  const brTree = readTree(br.treePath).root;
  assert.equal(findByName(brTree, 'lbl_temp')?.text, '88.0C');
  assert.equal(findByName(brTree, 'lbl_status')?.text, 'BRANCH');
  assert.equal(findByName(brTree, 'lbl_seq')?.text, 'SEQ:1'); // preserved from t=0 simTrace set!
  assert.equal(findByName(brTree, 'lbl_pulse')?.text, 'PULSE:2/30'); // only t=0 burst (10+20), NOT t=15/50!
  const brSaved = loadScene(br.savedScene.path);
  assert.equal(brSaved.simTrace.durationMs, 2); // P2-1: matches branchVt

  // 5. P1-3 + P1-8: 0-step baked sim scene branching advances to branchVt=100 first,
  //    then merges branchMock preserving seq=3 without reverting to 0 or getting overwritten by t=50!
  const zeroBranchRun = runCli([
    'replay', 'sim-baked',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'sim-zero-branch'),
    '--branch-mock', '{"temp":88.0,"status":"BRANCH"}',
    '--json',
  ]);
  assert.equal(zeroBranchRun.status, 0, `0-step branch replay failed:\n${zeroBranchRun.stdout}\n${zeroBranchRun.stderr}`);
  const zb = zeroBranchRun.json();
  assert.equal(zb.buildMs, 0);
  const zbTree = readTree(zb.treePath).root;
  assert.equal(findByName(zbTree, 'lbl_temp')?.text, '88.0C');
  assert.equal(findByName(zbTree, 'lbl_status')?.text, 'BRANCH');
  assert.equal(findByName(zbTree, 'lbl_seq')?.text, 'SEQ:3');
  assert.equal(findByName(zbTree, 'lbl_pulse')?.text, 'PULSE:4/100');

  // 6. P1-2: omit --frames with --sim-duration 200 (default tickMs=33), save scene, replay --verify.
  const implScript = path.join(simDir, 'implicit.mjs');
  fs.writeFileSync(implScript, `
    process.stdout.write(JSON.stringify({
      set: { temp: 28.0, seq: 5, status: 'IMP' },
      push: [{ topic: 'pulse', value: 12 }],
      done: true,
    }) + '\\n');
  `, 'utf8');
  const implSave = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'sim-implicit'),
    '--sim', `"${process.execPath}" "${implScript}"`,
    '--sim-duration', '200',
    '--save', 'sim-implicit',
    '--json',
  ]);
  assert.equal(implSave.status, 0, `implicit frames sim render failed:\n${implSave.stdout}\n${implSave.stderr}`);
  const implRes = implSave.json();
  assert.equal(implRes.meta.virtualTimeMs, 200);
  assert.equal(loadScene(implRes.savedScene.path).setup.framesExplicit, false);
  fs.rmSync(implScript, { force: true });

  const implReplay = runCli([
    'replay', 'sim-implicit',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'sim-implicit-replay'),
    '--verify',
    '--json',
  ]);
  assert.equal(implReplay.status, 0, `implicit frames replay failed:\n${implReplay.stdout}\n${implReplay.stderr}`);
  const ir = implReplay.json();
  assert.equal(ir.verifyOk, true);
  assert.equal(ir.replay.virtualTimeMatch, true);
  assert.equal(ir.replay.pixelMatch, true);
  assert.equal(ir.meta.virtualTimeMs, 200);

  // 7. P1-9: --all-pages --tick-ms 10 passes tickMs into each page render.
  const basicFx = ensureFixture('basic');
  if (!basicFx.skip) {
    const allPagesTick = runCli([
      'render',
      '--project', basicFx.projectDir,
      '--out', path.join(basicFx.outDir, 'm24c-all-pages-tick'),
      '--all-pages',
      '--frames', '2',
      '--tick-ms', '10',
      '--json',
    ]);
    assert.equal(allPagesTick.status, 0, `all-pages tick-ms failed:\n${allPagesTick.stdout}\n${allPagesTick.stderr}`);
    assert.equal(allPagesTick.json().meta.tickMs, 10);
  }
});
