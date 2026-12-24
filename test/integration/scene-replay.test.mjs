// End-to-end real LVGL integration test for M19a scene recording, deterministic
// replay, truncation, branching, source-mutation detection, --save-on-fail, and
// MCP replay_scene stdio flow. Cross-platform (Windows / Linux / macOS).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

import { shotExeName } from '../../core/platform.mjs';
import { loadScene } from '../../core/scene.mjs';
import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture('scene-replay');
const SKIP = fx.skip ?? false;
const ROOT = path.resolve(import.meta.dirname, '../..');
const SERVER = path.join(ROOT, 'cli', 'lvglui-mcp.mjs');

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

function startMcpServer() {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  return {
    get stderr() { return stderr; },
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}; stderr=${stderr}`));
        }, 180_000);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

test('scene replay: save, deterministic Fast Skip replay, toStep, branch, source change, save-on-fail, and MCP', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, async (t) => {
  const out = path.join(fx.outDir, 'scene-main');
  const shotBin = path.join(fx.buildDir, shotExeName());

  // 1. Initial multi-step render with --seed, initial mock, @name tap, dynamic mock, wait, second tap, --save.
  const saveRun = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', out,
    '--frames', '2',
    '--seed', '42',
    '--mock', 'temp=25',
    '--mock', 'online=true',
    '--mock', 'status=OK',
    '--gesture', 'tap:@btn_mode',
    '--gesture', 'mock:{"temp":-12.5,"online":false,"status":"ALARM"}',
    '--gesture', 'wait:100ms',
    '--gesture', 'tap:@btn_mode',
    '--save', 'alarm-flow',
    '--json',
  ]);
  assert.equal(saveRun.status, 0, `save render failed:\n${saveRun.stdout}\n${saveRun.stderr}`);
  const savedRes = saveRun.json();
  assert.equal(savedRes.ok, true);
  assert.ok(fs.existsSync(shotBin), `missing built shot binary: ${shotBin}`);
  assert.equal(savedRes.meta.seed, 42);
  assert.equal(typeof savedRes.meta.virtualTimeMs, 'number');
  assert.ok(savedRes.savedScene && fs.existsSync(savedRes.savedScene.path));

  const savedTree = readTree(savedRes.treePath).root;
  assert.equal(findByName(savedTree, 'lbl_temp')?.text, '-12.5C');
  assert.equal(findByName(savedTree, 'lbl_online')?.text, 'OFFLINE');
  assert.equal(findByName(savedTree, 'lbl_status')?.text, 'ALARM');
  assert.equal(findByName(savedTree, 'lbl_mode')?.text, 'MODE:2');
  const randSeed42 = findByName(savedTree, 'lbl_rand')?.text;
  assert.match(randSeed42, /^R:\d+$/);

  const sceneDoc = loadScene(savedRes.savedScene.path);
  assert.equal(sceneDoc.schema, 'lvglui-scene-v1');
  assert.equal(sceneDoc.setup.seed, 42);
  assert.equal(sceneDoc.steps.length, 4);
  assert.equal(sceneDoc.baseline.steps.length, 5); // step 0..4

  // 2. Deterministic replay MUST hit Fast Skip (buildMs === 0) and match pixels + virtualTimeMs identically.
  const replayRun = runCli([
    'replay', 'alarm-flow',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'scene-replay-full'),
    '--verify',
    '--json',
  ]);
  assert.equal(replayRun.status, 0, `replay failed:\n${replayRun.stdout}\n${replayRun.stderr}`);
  const rep = replayRun.json();
  assert.equal(rep.ok, true);
  assert.equal(rep.verifyOk, true);
  assert.equal(rep.buildMs, 0, `expected Fast Skip buildMs===0, got ${rep.buildMs}`);
  assert.equal(rep.replay.fingerprintMatch, true);
  assert.equal(rep.replay.pixelMatch, true);
  assert.equal(rep.replay.virtualTimeMatch, true);
  assert.equal(rep.replay.determinismOk, true);
  assert.equal(rep.replay.actualSha256, savedRes.meta.png.sha256);
  assert.equal(findByName(readTree(rep.treePath).root, 'lbl_rand')?.text, randSeed42);

  // Confirm different seed produces a different deterministic rand() label.
  const seed99Run = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'scene-seed99'),
    '--frames', '2',
    '--seed', '99',
    '--json',
  ]);
  assert.equal(seed99Run.status, 0, seed99Run.stderr);
  assert.equal(seed99Run.json().buildMs, 0);
  const randSeed99 = findByName(readTree(seed99Run.json().treePath).root, 'lbl_rand')?.text;
  assert.notEqual(randSeed99, randSeed42, 'different --seed must alter rand() output');

  // 3. Time-travel truncation: --to-step 1 and --to-step 0 match baseline.steps[1] & [0] bit-for-bit.
  for (const stepIdx of [1, 0]) {
    const ttRun = runCli([
      'replay', 'alarm-flow',
      '--project', fx.projectDir,
      '--out', path.join(fx.outDir, `scene-step-${stepIdx}`),
      '--to-step', String(stepIdx),
      '--verify',
      '--json',
    ]);
    assert.equal(ttRun.status, 0, `to-step ${stepIdx} failed:\n${ttRun.stdout}\n${ttRun.stderr}`);
    const tt = ttRun.json();
    assert.equal(tt.buildMs, 0);
    assert.equal(tt.replay.replayedToStep, stepIdx);
    assert.equal(tt.replay.pixelMatch, true, `step ${stepIdx} pixel sha mismatch`);
    assert.equal(tt.replay.virtualTimeMatch, true, `step ${stepIdx} virtualTimeMs mismatch`);
    assert.equal(tt.replay.actualSha256, sceneDoc.baseline.steps[stepIdx].sha256);
    assert.equal(tt.replay.actualVirtualTimeMs, sceneDoc.baseline.steps[stepIdx].virtualTimeMs);
  }

  // 4. Branching from step 1 with --branch-mock + --branch-gesture + --save branched.
  const branchRun = runCli([
    'replay', 'alarm-flow',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'scene-branched'),
    '--to-step', '1',
    '--branch-mock', '{"temp":88.0,"status":"HOT"}',
    '--branch-gesture', 'tap:@btn_mode',
    '--save', 'branched-hot',
    '--json',
  ]);
  assert.equal(branchRun.status, 0, `branch failed:\n${branchRun.stdout}\n${branchRun.stderr}`);
  const br = branchRun.json();
  assert.equal(br.buildMs, 0);
  assert.equal(br.replay.branched, true);
  assert.equal(br.replay.branchStepCount, 2);
  assert.notEqual(br.meta.png.sha256, savedRes.meta.png.sha256);
  const brTree = readTree(br.treePath).root;
  assert.equal(findByName(brTree, 'lbl_temp')?.text, '88.0C');
  assert.equal(findByName(brTree, 'lbl_online')?.text, 'ONLINE'); // inherited from initial mock!
  assert.equal(findByName(brTree, 'lbl_status')?.text, 'HOT');
  assert.equal(findByName(brTree, 'lbl_mode')?.text, 'MODE:2');
  const branchedDoc = loadScene(br.savedAs.path);
  assert.equal(branchedDoc.parent.name, 'alarm-flow');
  assert.equal(branchedDoc.parent.fromStep, 1);

  // 5. List scenes via `lvglui scenes --json`.
  const scenesRun = runCli(['scenes', '--project', fx.projectDir, '--json']);
  assert.equal(scenesRun.status, 0, scenesRun.stderr);
  const sceneNames = scenesRun.json().scenes.map((s) => s.name);
  assert.ok(sceneNames.includes('alarm-flow'));
  assert.ok(sceneNames.includes('branched-hot'));

  // 6. Failure auto-save with --save-on-fail.
  const failRun = runCli([
    'render',
    '--project', fx.projectDir,
    '--out', path.join(fx.outDir, 'scene-fail'),
    '--frames', '2',
    '--seed', '42',
    '--mock', 'temp=25',
    '--expect', '{"target":"@lbl_temp","text":"999.0C"}',
    '--save-on-fail', 'failed-temp',
    '--json',
  ]);
  assert.equal(failRun.status, 0, failRun.stderr);
  const failRes = failRun.json();
  assert.equal(failRes.assertions.ok, false);
  assert.ok(failRes.savedScene, 'expected --save-on-fail to persist scene');
  const failDoc = loadScene(failRes.savedScene.path);
  assert.ok(Array.isArray(failDoc.failure?.expectFailed) && failDoc.failure.expectFailed.length === 1);

  // 7. Source mutation replay in a temp copy -> fingerprintMatch=false, fingerprintDiff includes sourceHash, pixelMatch=false.
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-scene-mutate-'));
  t.after(() => fs.rmSync(copyDir, { recursive: true, force: true }));
  fs.cpSync(fx.projectDir, copyDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '.lvglui',
  });
  const savedCopyScene = path.join(copyDir, '.lvglui', 'scenes', 'alarm-flow.json');
  fs.mkdirSync(path.dirname(savedCopyScene), { recursive: true });
  fs.copyFileSync(savedRes.savedScene.path, savedCopyScene);

  const uiC = path.join(copyDir, 'components', 'app_ui', 'src', 'ui.c');
  const mutatedSrc = fs.readFileSync(uiC, 'utf8').replace('"NEXT"', '"CHANGED"');
  assert.notEqual(mutatedSrc, fs.readFileSync(uiC, 'utf8'));
  fs.writeFileSync(uiC, mutatedSrc, 'utf8');

  const mutRun = runCli([
    'replay', 'alarm-flow',
    '--project', copyDir,
    '--out', path.join(copyDir, '.lvglui', 'out-mut'),
    '--json',
  ]);
  assert.equal(mutRun.status, 0, `mutated replay failed:\n${mutRun.stdout}\n${mutRun.stderr}`);
  const mut = mutRun.json();
  assert.equal(mut.replay.fingerprintMatch, false);
  assert.ok(mut.replay.fingerprintDiff.includes('sourceHash'));
  assert.equal(mut.replay.pixelMatch, false);
  assert.equal(mut.replay.sourceChanged, true);

  // 8. Real MCP stdio round-trip: render_ui(saveScene) + replay_scene(list, verify, branch).
  const srv = startMcpServer();
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });

    const toolsResp = await srv.request('tools/list', {});
    const toolNames = toolsResp.result.tools.map((tool) => tool.name);
    assert.ok(toolNames.includes('replay_scene'));
    assert.equal(toolNames.length, 8);

    const mcpSave = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        project: fx.projectDir,
        outDir: path.join(fx.outDir, 'scene-mcp'),
        frames: 2,
        seed: 7,
        mock: { temp: 20, online: true, status: 'OK' },
        gestures: [
          { type: 'tap', target: '@btn_mode' },
          { type: 'mock', mock: { temp: 45, status: 'WARN' }, merge: true },
        ],
        includeImage: false,
        treeMode: 'none',
        saveScene: 'mcp-flow',
      },
    });
    assert.equal(mcpSave.result.isError, false, JSON.stringify(mcpSave));
    const mcpSaveBody = JSON.parse(mcpSave.result.content[0].text);
    assert.equal(mcpSaveBody.meta.buildMs, 0);
    assert.equal(mcpSaveBody.savedScene.name, 'mcp-flow');

    const mcpList = await srv.request('tools/call', {
      name: 'replay_scene',
      arguments: { project: fx.projectDir, list: true },
    });
    assert.equal(mcpList.result.isError, false);
    const listBody = JSON.parse(mcpList.result.content[0].text);
    assert.ok(listBody.scenes.some((s) => s.name === 'mcp-flow'));

    const mcpReplay = await srv.request('tools/call', {
      name: 'replay_scene',
      arguments: {
        project: fx.projectDir,
        scene: 'mcp-flow',
        verify: true,
        includeImage: false,
        treeMode: 'compact',
      },
    });
    assert.equal(mcpReplay.result.isError, false, JSON.stringify(mcpReplay));
    assert.equal(mcpReplay.result.content.some((c) => c.type === 'image'), false);
    const mcpRepBody = JSON.parse(mcpReplay.result.content[0].text);
    assert.equal(mcpRepBody.meta.buildMs, 0);
    assert.equal(mcpRepBody.replay.fingerprintMatch, true);
    assert.equal(mcpRepBody.replay.pixelMatch, true);
    assert.equal(mcpRepBody.replay.virtualTimeMatch, true);
    assert.equal(mcpRepBody.verifyOk, true);
  } finally {
    await srv.close();
  }
  assert.equal(srv.stderr, '', `MCP server wrote to stderr:\n${srv.stderr}`);
});
