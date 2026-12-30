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
import { spawnSync } from 'node:child_process';

import { loadScene } from '../../core/scene.mjs';
import { ensureFixture, repoRoot, runCli } from './helpers/fixture.mjs';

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
  assert.equal(r1.meta.sim.events, 3);
  assert.equal(r1.meta.sim.set, 7);
  assert.equal(r1.meta.sim.push, 9);
  assert.equal(r1.meta.sim.dropped, 0);
  assert.equal(r1.meta.sim.remaining, 0);
  assert.deepEqual(r1.meta.sim.coverage, {
    accessedKeys: ['seq', 'status', 'tag', 'temp'],
    missingKeys: [],
    unusedKeys: [],
    accessedTopics: ['pulse'],
    missingTopics: [],
    unusedTopics: [],
    emittedTopics: [],
  });
  assert.deepEqual(r1.meta.sim.warnings, []);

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

function findPythonCmd() {
  for (const cmd of ['python', 'python3']) {
    const probe = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    if (probe.status === 0 && probe.stdout.trim() === '3') return cmd;
  }
  return null;
}

test('M26a: sim coverage diagnostics, strictSim gate (missing vs unused), baked replay --strict-sim, and Python thin SDK', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-sim-cov-'));
  t.after(() => fs.rmSync(simDir, { recursive: true, force: true }));

  // Scenario 1 script: omits `tag` key and `pulse` topic, defines a typo key
  // `temprature`, and pushes an unconsumed `typo_topic` at the very end
  // (t=35, after the last 10ms timer drain at t=33).
  const missingScript = path.join(simDir, 'missing.mjs');
  fs.writeFileSync(missingScript, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const nextAck = () => new Promise((r) => rl.once('line', r));
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({
      set: { temp: 22.5, seq: 1, status: 'OK', temprature: 99 },
      wait: 35,
    });
    await nextAck();
    emit({
      push: [{ topic: 'typo_topic', value: 1 }],
      done: true,
    });
    rl.close();
  `, 'utf8');
  const missingCmd = `"${process.execPath}" "${missingScript}"`;

  // 1a. Default mode: succeeds with missing + unused diagnostics.
  const defaultRun = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'm26-missing-default'),
    '--sim', missingCmd,
    '--sim-duration', '36',
    '--tick-ms', '33',
    '--save', 'm26-missing-scene',
    '--json',
  ]);
  assert.equal(defaultRun.status, 0, `default sim run failed:\n${defaultRun.stdout}\n${defaultRun.stderr}`);
  const d = defaultRun.json();
  assert.equal(d.ok, true);
  const cov1 = d.meta.sim.coverage;
  assert.ok(cov1, 'meta.sim.coverage missing');
  assert.ok(cov1.missingKeys.includes('tag'), `expected missing tag: ${JSON.stringify(cov1)}`);
  assert.ok(cov1.missingTopics.includes('pulse'), `expected missing pulse: ${JSON.stringify(cov1)}`);
  assert.ok(cov1.unusedKeys.includes('temprature'), `expected unused temprature: ${JSON.stringify(cov1)}`);
  assert.ok(cov1.unusedTopics.includes('typo_topic'), `expected unused typo_topic: ${JSON.stringify(cov1)}`);
  assert.deepEqual(cov1, d.sim.coverage);
  assert.ok(d.sim.warnings.some((w) => w.startsWith('[sim-missing]') && w.includes('tag')));
  assert.ok(d.sim.warnings.some((w) => w.startsWith('[sim-unused]') && w.includes('temprature')));
  // Diagnostics stay out of the tree-warning channel.
  assert.ok(!(d.meta.warnings ?? []).some((w) => w.startsWith('[sim-')));
  // meta.json carries coverage too.
  assert.deepEqual(JSON.parse(fs.readFileSync(d.metaPath, 'utf8')).sim.coverage, cov1);
  assert.equal(d.meta.sim.remaining, 1, 'typo_topic should remain queued unconsumed');

  // 1b. --strict-sim fails with exit 1, stage strict-sim, and retained artifacts.
  const strictRun = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'm26-missing-strict'),
    '--sim', missingCmd,
    '--sim-duration', '36',
    '--tick-ms', '33',
    '--strict-sim',
    '--json',
  ]);
  assert.equal(strictRun.status, 1, `strict run exit: ${strictRun.stdout}\n${strictRun.stderr}`);
  const s = strictRun.json();
  assert.equal(s.ok, false);
  assert.equal(s.error.stage, 'strict-sim');
  assert.equal(s.strictSimOk, false);
  assert.ok(s.error.missingKeys.includes('tag'));
  assert.ok(s.error.missingTopics.includes('pulse'));
  assert.match(s.error.message, /tag/);
  assert.ok(fs.existsSync(s.metaPath), 'strict failure must still publish meta.json');
  assert.ok(fs.existsSync(s.pngPath), 'strict failure must still publish shot.png');
  assert.equal(s.meta.sim.coverage.missingKeys.includes('tag'), true);
  assert.ok(s.simTrace && s.simTrace.events.length === 2, 'strict failure must retain simTrace for save-on-fail');
  assert.ok(s.simMeta, 'strict failure must retain simMeta');

  // Scenario 2 script: supplies every accessed key/topic plus one unused key
  // and one unconsumed unused topic. --strict-sim must still pass.
  const fullScript = path.join(simDir, 'full-unused.mjs');
  fs.writeFileSync(fullScript, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const nextAck = () => new Promise((r) => rl.once('line', r));
    const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({
      set: { temp: 24.2, seq: 2, status: 'HOT', tag: 'SIM', extra_unused_key: 1 },
      push: [{ topic: 'pulse', value: 80 }],
      wait: 35,
    });
    await nextAck();
    emit({
      push: [{ topic: 'extra_unused_topic', value: 9 }],
      done: true,
    });
    rl.close();
  `, 'utf8');
  const fullCmd = `"${process.execPath}" "${fullScript}"`;
  const strictOkRun = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'm26-full-strict'),
    '--sim', fullCmd,
    '--sim-duration', '36',
    '--tick-ms', '33',
    '--strict-sim',
    '--save', 'm26-strict-ok-scene',
    '--json',
  ]);
  assert.equal(strictOkRun.status, 0, `strict ok run failed:\n${strictOkRun.stdout}\n${strictOkRun.stderr}`);
  const okRes = strictOkRun.json();
  assert.equal(okRes.ok, true);
  assert.equal(okRes.strictSimOk, true);
  const cov2 = okRes.meta.sim.coverage;
  assert.deepEqual(cov2.missingKeys, []);
  assert.deepEqual(cov2.missingTopics, []);
  assert.ok(cov2.unusedKeys.includes('extra_unused_key'), JSON.stringify(cov2));
  assert.ok(cov2.unusedTopics.includes('extra_unused_topic'), JSON.stringify(cov2));
  assert.ok(okRes.sim.warnings.some((w) => w.startsWith('[sim-unused]') && w.includes('extra_unused_key')));
  assert.ok(!okRes.sim.warnings.some((w) => w.startsWith('[sim-missing]')));
  const tree2 = readTree(okRes.treePath).root;
  assert.equal(findByName(tree2, 'lbl_tag')?.text, 'SIM');
  assert.equal(findByName(tree2, 'lbl_temp')?.text, '24.2C');

  // Baked scene records budgets.strictSim = true and replays inheriting it.
  const bakedOk = loadScene(okRes.savedScene.path);
  assert.equal(bakedOk.budgets.strictSim, true);
  const replayOk = runCli([
    'replay', 'm26-strict-ok-scene',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'm26-strict-ok-replay'),
    '--verify',
    '--json',
  ]);
  assert.equal(replayOk.status, 0, `strict ok replay failed:\n${replayOk.stdout}\n${replayOk.stderr}`);
  const rOk = replayOk.json();
  assert.equal(rOk.ok, true);
  assert.equal(rOk.verifyOk, true);
  assert.equal(rOk.strictSimOk, true);

  // 3. Offline replay --strict-sim of the baked missing scene still detects missing.
  const replayStrict = runCli([
    'replay', 'm26-missing-scene',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'm26-missing-replay-strict'),
    '--strict-sim',
    '--json',
  ]);
  assert.equal(replayStrict.status, 1, `replay strict missing exit: ${replayStrict.stdout}\n${replayStrict.stderr}`);
  const rs = replayStrict.json();
  assert.equal(rs.ok, false);
  assert.equal(rs.stage, 'strict-sim');
  assert.equal(rs.error.stage, 'strict-sim');
  assert.equal(rs.strictSimOk, false);
  assert.ok(rs.error.missingKeys.includes('tag'));
  assert.ok(rs.sim?.coverage?.missingKeys?.includes('tag'), JSON.stringify(rs.sim));

  // Replaying the same baked scene without --strict-sim stays ok with diagnostics.
  const replayDefault = runCli([
    'replay', 'm26-missing-scene',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'm26-missing-replay-default'),
    '--json',
  ]);
  assert.equal(replayDefault.status, 0, `replay default failed:\n${replayDefault.stdout}\n${replayDefault.stderr}`);
  const rd = replayDefault.json();
  assert.equal(rd.ok, true);
  assert.ok(rd.meta.sim.coverage.missingKeys.includes('tag'));
  assert.ok(rd.meta.sim.coverage.unusedKeys.includes('temprature'));

  // 4. Python thin SDK real run against examples/demo-sensor (no manual PYTHONPATH).
  const python = findPythonCmd();
  if (python) {
    const demoProject = path.join(simDir, 'demo-project');
    fs.cpSync(path.join(repoRoot, 'examples', 'demo-sensor', 'components'), path.join(demoProject, 'components'), { recursive: true });
    fs.mkdirSync(path.join(demoProject, 'main'), { recursive: true });
    fs.writeFileSync(path.join(demoProject, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(demo_sensor_fixture)\n', 'utf8');
    fs.writeFileSync(path.join(demoProject, 'main', 'app_main.c'), '#include "ui.h"\nvoid app_main(void) { ui_start(NULL); }\n', 'utf8');
    fs.copyFileSync(path.join(repoRoot, 'test', 'fixtures', 'sim-queue', 'sdkconfig'), path.join(demoProject, 'sdkconfig'));
    fs.writeFileSync(path.join(demoProject, 'lvglui.json'), `${JSON.stringify({
      schema: 1,
      idfPath: fx.idfDir,
      lvglDir: fx.lvglDir,
      uiDir: 'components/app_ui',
      entry: 'ui_start',
      display: { width: 240, height: 320, colorDepth: 16 },
      build: { dir: '.lvglui/build' },
      font: { mode: 'off' },
    }, null, 2)}\n`, 'utf8');

    const pyRun = runCli([
      'render',
      '--project', demoProject,
      '--out', path.join(simDir, 'demo-out'),
      '--sim', `${python} -u examples/demo-sensor/sim_sensor.py`,
      '--sim-duration', '1000',
      '--tick-ms', '20',
      '--strict-sim',
      '--json',
    ]);
    assert.equal(pyRun.status, 0, `demo-sensor python sim failed:\n${pyRun.stdout}\n${pyRun.stderr}`);
    const pyRes = pyRun.json();
    assert.equal(pyRes.ok, true);
    assert.equal(pyRes.strictSimOk, true);
    assert.deepEqual(pyRes.meta.sim.coverage.missingKeys, []);
    assert.deepEqual(pyRes.meta.sim.coverage.unusedKeys, []);
    assert.deepEqual(pyRes.meta.sim.coverage.missingTopics, []);
    assert.deepEqual(pyRes.meta.sim.coverage.unusedTopics, []);
    const pyTree = readTree(pyRes.treePath).root;
    assert.match(findByName(pyTree, 'lbl_temp')?.text ?? '', /^-?\d+\.\d °C$/);
    assert.notEqual(findByName(pyTree, 'lbl_temp')?.text, '23.8 °C');
    assert.match(findByName(pyTree, 'lbl_lux')?.text ?? '', /^\d+ lx$/);
    assert.notEqual(findByName(pyTree, 'lbl_lux')?.text, '420 lx');
    assert.ok(['OK', 'WARM'].includes(findByName(pyTree, 'lbl_status')?.text ?? ''));
    assert.match(findByName(pyTree, 'lbl_pulse')?.text ?? '', /^脉搏 \d+ · \d+$/);

    // Node example stays in sync with the ui_port keys under --strict-sim.
    const nodeRun = runCli([
      'render',
      '--project', demoProject,
      '--out', path.join(simDir, 'demo-node-out'),
      '--sim', `"${process.execPath}" "${path.join(repoRoot, 'examples', 'demo-sensor', 'sim_sensor.mjs')}"`,
      '--sim-duration', '1000',
      '--tick-ms', '20',
      '--strict-sim',
      '--json',
    ]);
    assert.equal(nodeRun.status, 0, `demo-sensor node sim failed:\n${nodeRun.stdout}\n${nodeRun.stderr}`);
    const nodeRes = nodeRun.json();
    assert.equal(nodeRes.ok, true);
    assert.deepEqual(nodeRes.meta.sim.coverage.missingKeys, []);
    assert.deepEqual(nodeRes.meta.sim.coverage.unusedKeys, []);
    assert.deepEqual(nodeRes.meta.sim.coverage.unusedTopics, []);
  } else {
    if (process.env.LVGLUI_TEST_REQUIRE === '1') {
      assert.fail('LVGLUI_TEST_REQUIRE=1 requires Python 3 (python/python3) to run demo-sensor Python thin SDK integration test');
    }
    t.diagnostic('python/python3 not available; skipping demo-sensor Python thin SDK run');
  }
});

test('M28b host C11 regression: cov truncation (P1-6), dropped topic (P1-7), SIM_MAX_OPS (P1-8), ev.t > durationMs (P1-9)', {
  timeout: 60 * 1000,
}, (t) => {
  const gccCandidates = [
    'C:\\Users\\Shinku\\AppData\\Local\\lvglui\\toolchains\\w64devkit\\bin\\gcc.exe',
    'gcc',
    'cc',
  ];
  let cc = null;
  for (const cand of gccCandidates) {
    const probe = spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (probe.status === 0) {
      cc = cand;
      break;
    }
  }
  if (!cc) {
    if (process.env.LVGLUI_TEST_REQUIRE === '1') {
      assert.fail('LVGLUI_TEST_REQUIRE=1 requires a C11 compiler for host regression test');
    }
    t.diagnostic('no C11 compiler found; skipping host C11 regression test');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-m28b-c11-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const hostDir = path.join(repoRoot, 'host');
  const harnessPath = path.join(tmp, 'harness.c');
  const binPath = path.join(tmp, process.platform === 'win32' ? 'harness.exe' : 'harness');

  const harnessCode = `
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ui_host.h"
#include "ui_mock.h"
#include "ui_sim.h"

/* Minimal stubs for ui_host functions referenced by ui_sim.c */
static uint32_t s_fake_vt = 0u;
void ui_set_sim_hook(void (*hook)(uint32_t vt)) { (void)hook; }
uint32_t ui_tick_get(void) { return s_fake_vt; }
void ui_advance_ms(uint32_t ms) { s_fake_vt += ms; }
void ui_timers_run(void) {}
int ui_tick(uint32_t ms) { s_fake_vt += ms; return 0; }
int ui_is_attached(void) { return 1; }

static void write_file(const char * path, const char * content) {
    FILE * f = fopen(path, "wb");
    assert(f != NULL);
    fputs(content, f);
    fclose(f);
}

int main(int argc, char ** argv) {
    assert(argc == 4);
    const char * trace_ops = argv[1];
    const char * trace_over = argv[2];
    const char * cov_out = argv[3];

    /* P1-7: queue full drop still records topic in s_sim_defined_topics. */
    ui_mock_clear();
    for(int i = 0; i < UI_MOCK_QUEUE_CAP; i++) {
        int rc = ui_mock_push_int((uint32_t)i, "fill_topic", i);
        assert(rc == 0);
    }
    assert(ui_mock_push_int(9999u, "dropped_topic", 42) == -1);
    assert(ui_mock_msg_dropped() == 1u);
    ui_mock_msg_t msg;
    (void)ui_mock_pop_msg_by_topic("dropped_topic", &msg);

    FILE * fcov = fopen(cov_out, "wb");
    assert(fcov != NULL);
    ui_mock_dump_coverage_json(fcov);
    fclose(fcov);

    /* P1-6: overflowing UI_MOCK_COV_CAP sets truncated=true and lists truncatedSets. */
    ui_mock_clear();
    for(int i = 0; i < UI_MOCK_COV_CAP + 5; i++) {
        char key[32];
        snprintf(key, sizeof(key), "k_%03d", i);
        (void)ui_mock_get_double(key, 0.0);
    }
    FILE * fcov2 = fopen(cov_out, "ab");
    assert(fcov2 != NULL);
    ui_mock_dump_coverage_json(fcov2);
    fclose(fcov2);

    /* P1-8: trace exceeding SIM_MAX_OPS is rejected cleanly. */
    FILE * fops = fopen(trace_ops, "wb");
    assert(fops != NULL);
    fputs("{\\"protocol\\":\\"lvglui-sim-v1\\",\\"durationMs\\":100,\\"tickMs\\":16,\\"events\\":[{\\"t\\":0,\\"push\\":[", fops);
    for(uint32_t i = 0; i < SIM_MAX_OPS + 1u; i++) {
        if(i > 0u) fputc(',', fops);
        fputs("{\\"topic\\":\\"a\\",\\"value\\":1}", fops);
    }
    fputs("]}]}", fops);
    fclose(fops);
    int rc_ops = ui_sim_load_file(trace_ops);
    assert(rc_ops == -1);
    assert(strstr(ui_sim_last_error(), "op count exceeds") != NULL);

    /* P1-9: ev.t > durationMs rejected even when durationMs comes AFTER events. */
    write_file(trace_over, "{\\"protocol\\":\\"lvglui-sim-v1\\",\\"events\\":[{\\"t\\":200,\\"set\\":{\\"a\\":1}}],\\"durationMs\\":100}");
    int rc_over = ui_sim_load_file(trace_over);
    assert(rc_over == -1);
    assert(strstr(ui_sim_last_error(), "exceeds durationMs") != NULL);

    printf("C11_OK\\n");
    return 0;
}
`;
  fs.writeFileSync(harnessPath, harnessCode, 'utf8');

  const compile = spawnSync(
    cc,
    [
      '-std=c11', '-Wall', '-Wextra', '-Wpedantic',
      `-I${hostDir}`,
      harnessPath,
      path.join(hostDir, 'ui_mock.c'),
      path.join(hostDir, 'ui_sim.c'),
      path.join(hostDir, 'path_utf8.c'),
      '-o', binPath,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(compile.status, 0, `compile failed:\n${compile.stdout}\n${compile.stderr}`);

  const traceOps = path.join(tmp, 'ops.json');
  const traceOver = path.join(tmp, 'over.json');
  const covOut = path.join(tmp, 'cov.txt');
  const run = spawnSync(binPath, [traceOps, traceOver, covOut], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, `harness failed:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /C11_OK/);

  const covLines = fs.readFileSync(covOut, 'utf8').trim().split(/\r?\n/);
  assert.equal(covLines.length, 2);

  // P1-7 assertion: dropped_topic is NOT reported in missingTopics.
  const cov1 = JSON.parse(covLines[0].slice('sim_cov '.length));
  assert.deepEqual(cov1.missingTopics, []);
  assert.ok(cov1.accessedTopics.includes('dropped_topic'));
  assert.equal(cov1.truncated, undefined);

  // P1-6 assertion: overflow sets truncated:true and truncatedSets includes accessedKeys.
  const cov2 = JSON.parse(covLines[1].slice('sim_cov '.length));
  assert.equal(cov2.truncated, true);
  assert.ok(Array.isArray(cov2.truncatedSets) && cov2.truncatedSets.includes('accessedKeys'));
});
