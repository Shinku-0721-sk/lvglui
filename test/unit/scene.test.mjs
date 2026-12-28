// Unit tests for core/scene.mjs, CLI replay/scenes flags, and MCP replay_scene
// validation. Fully cross-platform (Windows / Linux / macOS).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SCENE_SCHEMA,
  buildSceneFromRender,
  computeSceneFingerprint,
  diffSceneFingerprints,
  formatGestureSpec,
  listScenes,
  loadScene,
  materializeTimelineMockSteps,
  normalizeTimelineSteps,
  parseTimelineStep,
  replayScene,
  resolveScenePath,
  saveScene,
  toSceneStep,
  validateSeed,
} from '../../core/scene.mjs';
import { parseArgs, validationProblem } from '../../cli/lvglui.mjs';
import { callTool } from '../../cli/lvglui-mcp.mjs';

function tempDir(prefix = 'lvglui-scene-unit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeProject(base, files = {}) {
  const root = path.join(base, 'proj');
  const uiDir = path.join(root, 'components', 'app_ui');
  const portInclude = path.join(root, 'components', 'ui_port', 'include');
  fs.mkdirSync(path.join(uiDir, 'src'), { recursive: true });
  fs.mkdirSync(portInclude, { recursive: true });

  fs.writeFileSync(path.join(uiDir, 'src', 'ui.c'), files.uiC ?? 'int a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(uiDir, 'CMakeLists.txt'), files.uiCmake ?? 'idf_component_register(SRCS "src/ui.c")\n', 'utf8');
  fs.writeFileSync(path.join(portInclude, 'ui_port.h'), files.portH ?? 'int ui_port_get(void);\n', 'utf8');
  fs.writeFileSync(path.join(root, 'lvglui.json'), JSON.stringify({
    schema: 1,
    display: { width: 240, height: 320, colorDepth: 16 },
  }), 'utf8');
  fs.writeFileSync(path.join(root, 'sdkconfig'), files.sdkconfig ?? 'CONFIG_LV_COLOR_DEPTH=16\n', 'utf8');

  return {
    ok: true,
    root,
    uiDir,
    portInclude,
    configFile: path.join(root, 'lvglui.json'),
    sdkconfig: path.join(root, 'sdkconfig'),
    lvgl: { version: '9.6.0' },
    display: { width: 240, height: 320, shape: 'rect' },
    toolchain: { kind: 'gcc' },
  };
}

test('validateSeed accepts uint32 bounds and rejects invalid values', () => {
  assert.equal(validateSeed(undefined), 1);
  assert.equal(validateSeed(null), 1);
  assert.equal(validateSeed(0), 0);
  assert.equal(validateSeed(42), 42);
  assert.equal(validateSeed(0xFFFFFFFF), 4294967295);
  assert.equal(validateSeed('0'), 0);
  assert.equal(validateSeed('12345'), 12345);
  assert.equal(validateSeed('4294967295'), 4294967295);

  for (const bad of [-1, 1.5, 4294967296, '', ' ', '+1', '-5', '01', 'abc', true, {}]) {
    assert.throws(() => validateSeed(bad), /seed/);
  }
});

test('resolveScenePath enforces safe pure names and supports explicit paths', () => {
  const base = tempDir();
  try {
    const ctx = { root: path.join(base, 'proj') };
    const expected = path.join(ctx.root, '.lvglui', 'scenes', 'alarm-flow_1.json');
    assert.equal(resolveScenePath(ctx, 'alarm-flow_1'), expected);
    assert.equal(resolveScenePath(ctx, 'v1.2-demo'), path.join(ctx.root, '.lvglui', 'scenes', 'v1.2-demo.json'));

    // Explicit paths inside ctx.root resolve relative to baseDir or ctx.root.
    const insideBase = path.join(ctx.root, 'sub');
    assert.equal(
      resolveScenePath(ctx, 'nested/custom.json', { baseDir: insideBase }),
      path.resolve(insideBase, 'nested/custom.json'),
    );
    assert.equal(
      resolveScenePath(ctx, 'direct.json'),
      path.resolve(ctx.root, 'direct.json'),
    );
    assert.equal(
      resolveScenePath(ctx, 'outside.json', { baseDir: base, allowOutsideRoot: true }),
      path.resolve(base, 'outside.json'),
    );

    // Reject path traversal, NTFS ADS colons, illegal chars, non-.json explicit paths.
    for (const bad of [
      '../../evil.json',
      'a/../../package.json',
      path.join(base, 'outside.json'),
      'foo:bar',
      'foo:bar.json',
      'sub/bad*name.json',
      'sub/noext.txt',
    ]) {
      assert.throws(() => resolveScenePath(ctx, bad), /scene/, `expected rejection for ${bad}`);
    }

    // Reject empty, whitespace, NUL, leading dot, double dot, illegal chars in pure names.
    for (const bad of ['', '   ', 'bad\0name', '..', '.hidden', 'a..b', 'bad name', 'foo*bar', ' lead']) {
      assert.throws(() => resolveScenePath(ctx, bad), /scene/);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('saveScene / loadScene / listScenes round-trip atomically and validate schema', () => {
  const base = tempDir();
  try {
    const ctx = makeProject(base);
    const p1 = resolveScenePath(ctx, 'alpha');
    const p2 = resolveScenePath(ctx, 'beta');
    const fp = computeSceneFingerprint(ctx);

    const s1 = {
      schema: SCENE_SCHEMA,
      name: 'alpha',
      createdAt: '2026-12-24T10:00:00.000Z',
      lvgluiVersion: '1.4.1',
      fingerprint: fp,
      setup: { page: 0, frames: 4, seed: 7, mock: { temp: 25 } },
      steps: [
        { type: 'gesture', gesture: 'tap:@btn_ok' },
        { type: 'mock', mock: { temp: 80 }, merge: true },
      ],
      budgets: { maxHeapPct: 80 },
      baseline: { virtualTimeMs: 165, finalSha256: 'abc', warnings: [], heap: null, steps: [] },
      failure: null,
      parent: null,
    };
    const s2 = {
      ...s1,
      name: 'beta',
      createdAt: '2026-12-24T12:00:00.000Z',
      failure: { heapBudgetExceeded: true },
      parent: { name: 'alpha', path: p1, fromStep: 1 },
    };

    // Empty dir returns [].
    assert.deepEqual(listScenes(ctx), []);

    saveScene(p1, s1);
    saveScene(p2, s2);
    assert.deepEqual(loadScene(p1), s1);

    const listed = listScenes(ctx);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].name, 'beta');
    assert.equal(listed[0].hasFailure, true);
    assert.equal(listed[0].fingerprintMatch, true);
    assert.deepEqual(listed[0].parent, { name: 'alpha', path: p1, fromStep: 1 });
    assert.equal(listed[1].name, 'alpha');
    assert.equal(listed[1].stepCount, 2);
    assert.equal(listed[1].hasFailure, false);

    // Reject bad schema, missing setup/steps, invalid JSON.
    const badSchema = path.join(base, 'bad-schema.json');
    fs.writeFileSync(badSchema, JSON.stringify({ ...s1, schema: 'wrong-v99' }));
    assert.throws(() => loadScene(badSchema), /schema/);

    const badJson = path.join(base, 'bad-json.json');
    fs.writeFileSync(badJson, '{not json');
    assert.throws(() => loadScene(badJson), /JSON/);

    const missingSteps = path.join(base, 'missing-steps.json');
    fs.writeFileSync(missingSteps, JSON.stringify({ schema: SCENE_SCHEMA, setup: {} }));
    assert.throws(() => loadScene(missingSteps), /steps/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('computeSceneFingerprint is path-independent, sensitive to 1-byte edits, and ignores toolchain in match', () => {
  const base = tempDir();
  try {
    const dirA = path.join(base, 'clone-a');
    const dirB = path.join(base, 'clone-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const ctxA = makeProject(dirA);
    const ctxB = makeProject(dirB);

    const fpA = computeSceneFingerprint(ctxA, { toolchain: 'gcc' });
    const fpB = computeSceneFingerprint(ctxB, { toolchain: 'msvc' });

    assert.equal(fpA.sourceHash, fpB.sourceHash, 'identical content in different checkout paths must match');
    const crossTool = diffSceneFingerprints(fpA, fpB);
    assert.equal(crossTool.match, true, 'toolchain change must not break fingerprintMatch');
    assert.deepEqual(crossTool.diff, []);
    assert.equal(crossTool.toolchainChanged, true);

    // Single-byte edit invalidates sourceHash.
    fs.writeFileSync(path.join(ctxB.uiDir, 'src', 'ui.c'), 'int a = 2;\n', 'utf8');
    const fpEdited = computeSceneFingerprint(ctxB, { toolchain: 'gcc' });
    const editedDiff = diffSceneFingerprints(fpA, fpEdited);
    assert.equal(editedDiff.match, false);
    assert.deepEqual(editedDiff.diff, ['sourceHash']);

    // Geometry / shape change reported cleanly.
    const resizedDiff = diffSceneFingerprints(fpA, { ...fpA, width: 320, shape: 'round' });
    assert.equal(resizedDiff.match, false);
    assert.deepEqual(resizedDiff.diff, ['width', 'shape']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('dynamic mock timeline parsing, formatting, merge/replace/clear and materialization', () => {
  const base = tempDir();
  try {
    const mockFile = path.join(base, 'override.json');
    fs.writeFileSync(mockFile, JSON.stringify({ temp: -5, alarm: true }), 'utf8');

    const steps = normalizeTimelineSteps([
      'tap:@btn_mode,2f',
      'mock:{"lux":8500,"status":"HOT"}',
      'mock-replace:{"only":1}',
      `mock:@${mockFile}`,
      'mock_clear',
      'mock-clear',
      { type: 'mock', mock: { online: false }, merge: true },
      { type: 'gesture', gesture: 'wait:100ms' },
      { type: 'mock_clear' },
    ], { baseDir: base });

    assert.equal(steps.length, 9);
    assert.equal(steps[0].type, 'tap');
    assert.equal(steps[0].target, '@btn_mode');
    assert.deepEqual(steps[1], { type: 'mock', mock: { lux: 8500, status: 'HOT' }, merge: true });
    assert.deepEqual(steps[2], { type: 'mock', mock: { only: 1 }, merge: false });
    assert.deepEqual(steps[3], { type: 'mock', mock: { temp: -5, alarm: true }, merge: true });
    assert.deepEqual(steps[4], { type: 'mock_clear' });
    assert.deepEqual(steps[5], { type: 'mock_clear' });
    assert.deepEqual(steps[6], { type: 'mock', mock: { online: false }, merge: true });
    assert.equal(steps[7].type, 'wait');
    assert.equal(steps[7].waitMs, 100);
    assert.deepEqual(steps[8], { type: 'mock_clear' });

    // Round-trip formatGestureSpec <-> parseTimelineStep.
    assert.equal(formatGestureSpec(steps[0]), 'tap:@btn_mode,2f');
    assert.deepEqual(toSceneStep(steps[0]), { type: 'gesture', gesture: 'tap:@btn_mode,2f' });
    assert.deepEqual(toSceneStep(steps[1]), { type: 'mock', mock: { lux: 8500, status: 'HOT' }, merge: true });
    assert.deepEqual(toSceneStep(steps[8]), { type: 'mock_clear' });

    // Materialize accumulated snapshots into scratch dir.
    const scratch = path.join(base, 'scratch');
    fs.mkdirSync(scratch);
    const files = materializeTimelineMockSteps({ base: 10, temp: 25 }, [
      steps[1], // merge -> { base: 10, temp: 25, lux: 8500, status: 'HOT' }
      steps[2], // replace -> { only: 1 }
      steps[3], // merge file -> { only: 1, temp: -5, alarm: true }
      steps[4], // clear -> {}
      steps[6], // merge -> { online: false }
    ], scratch);

    assert.equal(files.size, 4);
    assert.deepEqual(JSON.parse(fs.readFileSync(files.get(0), 'utf8')), { base: 10, temp: 25, lux: 8500, status: 'HOT' });
    assert.deepEqual(JSON.parse(fs.readFileSync(files.get(1), 'utf8')), { only: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(files.get(2), 'utf8')), { only: 1, temp: -5, alarm: true });
    assert.equal(files.has(3), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(files.get(4), 'utf8')), { online: false });

    // Reject invalid mock step forms.
    assert.throws(() => parseTimelineStep('mock:'), /不能为空/);
    assert.throws(() => parseTimelineStep('mock:{bad}'), /JSON/);
    assert.throws(() => parseTimelineStep('mock:{"nested":{"a":1}}'), /string \| number \| boolean/);
    assert.throws(() => parseTimelineStep({ type: 'mock', mock: { a: 1 }, extra: 1 }), /未知字段/);
    assert.throws(() => parseTimelineStep({ type: 'mock_clear', extra: 1 }), /不接受额外字段/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('CLI parseArgs and validationProblem cover replay, scenes, --save, --save-on-fail and --seed', () => {
  const okRender = parseArgs(['render', '--seed', '42', '--save', 's1', '--gesture', 'mock:{"temp":12}']);
  assert.equal(validationProblem(okRender.command, okRender.flags, okRender.positionals), null);

  const conflictSave = parseArgs(['render', '--all-pages', '--save', 's1']);
  assert.match(validationProblem(conflictSave.command, conflictSave.flags, conflictSave.positionals), /--all-pages/);

  const conflictSaveFail = parseArgs(['render', '--all-pages', '--save-on-fail', 'f1']);
  assert.match(validationProblem(conflictSaveFail.command, conflictSaveFail.flags, conflictSaveFail.positionals), /--all-pages/);

  const badSeed = parseArgs(['render', '--seed', 'not-a-num']);
  assert.match(validationProblem(badSeed.command, badSeed.flags, badSeed.positionals), /seed/);

  const okReplay = parseArgs(['replay', 'my-scene', '--to-step', '1', '--branch-mock', '{"temp":99}', '--branch-gesture', 'tap:@btn', '--verify', '--save', 'branched']);
  assert.equal(validationProblem(okReplay.command, okReplay.flags, okReplay.positionals), null);

  const listReplay = parseArgs(['replay', '--list', '--json']);
  assert.equal(validationProblem(listReplay.command, listReplay.flags, listReplay.positionals), null);

  const missingReplay = parseArgs(['replay']);
  assert.match(validationProblem(missingReplay.command, missingReplay.flags, missingReplay.positionals), /剧本名称或路径/);

  const okScenes = parseArgs(['scenes', '--json']);
  assert.equal(validationProblem(okScenes.command, okScenes.flags, okScenes.positionals), null);
});

test('MCP replay_scene and render_ui scene parameters validate strictly', async () => {
  const badUnknown = await callTool('replay_scene', { scene: 's1', bogus: true });
  assert.equal(badUnknown.isError, true);
  assert.match(badUnknown.content[0].text, /未知参数/);

  const missingScene = await callTool('replay_scene', {});
  assert.equal(missingScene.isError, true);
  assert.match(missingScene.content[0].text, /scene/);

  const listConflict = await callTool('replay_scene', { list: true, scene: 's1' });
  assert.equal(listConflict.isError, true);
  assert.match(listConflict.content[0].text, /list: true/);

  const negStep = await callTool('replay_scene', { scene: 's1', toStep: -1 });
  assert.equal(negStep.isError, true);
  assert.match(negStep.content[0].text, /toStep/);

  const badSaveConflict = await callTool('render_ui', { allPages: true, saveScene: 's1' });
  assert.equal(badSaveConflict.isError, true);
  assert.match(badSaveConflict.content[0].text, /saveScene/);

  const badSaveFailConflict = await callTool('render_ui', { allPages: true, saveOnFail: 'f1' });
  assert.equal(badSaveFailConflict.isError, true);
  assert.match(badSaveFailConflict.content[0].text, /saveOnFail/);

  const badSeed = await callTool('render_ui', { seed: -5 });
  assert.equal(badSeed.isError, true);
  assert.match(badSeed.content[0].text, /seed/);

  for (const bad of [null, '42', true, 1.5, 4294967296]) {
    const r = await callTool('render_ui', { seed: bad });
    assert.equal(r.isError, true, `expected seed rejection for ${JSON.stringify(bad)}`);
    assert.match(r.content[0].text, /seed/);
  }

  for (const extra of [
    { expect: [{ target: '@lbl', exists: true }] },
    { maxHeapPct: 80 },
    { noBuild: true },
    { width: 240 },
    { height: 320 },
    { shape: 'round' },
    { includeImage: false },
    { treeMode: 'none' },
  ]) {
    const r = await callTool('replay_scene', { list: true, ...extra });
    assert.equal(r.isError, true, `expected list conflict for ${JSON.stringify(extra)}`);
    assert.match(r.content[0].text, /list: true/);
  }
});

test('M19c regressions: CRLF/LF sourceHash, setup.page/scroll, listScenes file guard, CLI list/expect', () => {
  const base = tempDir('lvglui-m19c-');
  try {
    // 1. CRLF vs LF must yield identical sourceHash.
    const dirLf = path.join(base, 'lf');
    const dirCr = path.join(base, 'crlf');
    fs.mkdirSync(dirLf);
    fs.mkdirSync(dirCr);
    const ctxLf = makeProject(dirLf, { uiC: 'int a = 1;\nint b = 2;\n', sdkconfig: 'CONFIG_LV_COLOR_DEPTH=16\n' });
    const ctxCr = makeProject(dirCr, { uiC: 'int a = 1;\r\nint b = 2;\r\n', sdkconfig: 'CONFIG_LV_COLOR_DEPTH=16\r\n' });
    assert.equal(
      computeSceneFingerprint(ctxLf).sourceHash,
      computeSceneFingerprint(ctxCr).sourceHash,
    );

    // 2. buildSceneFromRender stores page=null when omitted, scroll when given, baseline=null on failure.
    const failedScene = buildSceneFromRender(ctxLf, null, {
      name: 'fail-shot',
      scroll: 'list=120',
      steps: ['tap:@missing'],
      failure: { stage: 'shot', message: 'not found' },
    });
    assert.equal(failedScene.setup.page, null);
    assert.equal(failedScene.setup.scroll, 'list=120');
    assert.equal(failedScene.baseline, null);
    assert.deepEqual(failedScene.failure, { stage: 'shot', message: 'not found' });

    const sceneFile = resolveScenePath(ctxLf, 'fail-shot');
    saveScene(sceneFile, failedScene);
    assert.equal(loadScene(sceneFile).setup.scroll, 'list=120');

    // Invalid setup.scroll rejected by loadScene.
    const badScrollFile = path.join(ctxLf.root, 'bad-scroll.json');
    fs.writeFileSync(badScrollFile, JSON.stringify({
      ...failedScene,
      setup: { ...failedScene.setup, scroll: '   ' },
    }));
    assert.throws(() => loadScene(badScrollFile), /setup\.scroll/);

    // 3. replayScene fails loudly when saved scene requires a page but project has no ui_page_*.
    const pagedScene = { ...failedScene, setup: { ...failedScene.setup, page: 'home' } };
    const pagedFile = resolveScenePath(ctxLf, 'paged');
    saveScene(pagedFile, pagedScene);
    assert.throws(() => replayScene(ctxLf, { scene: 'paged' }), /ui_page_\*/);

    // 4. listScenes survives regular file named .lvglui/scenes (no ENOTDIR).
    const fileProj = makeProject(path.join(base, 'file-scenes'));
    fs.mkdirSync(path.join(fileProj.root, '.lvglui'), { recursive: true });
    fs.writeFileSync(path.join(fileProj.root, '.lvglui', 'scenes'), 'not a dir');
    assert.deepEqual(listScenes(fileProj), []);

    // 5. CLI validation: replay --list conflicts and render --expect stepCount check.
    for (const bad of [
      ['replay', '--list', '--expect', '{"target":"@a","exists":true}'],
      ['replay', '--list', '--max-heap-pct', '80'],
      ['replay', '--list', '--no-build'],
      ['replay', '--list', '--width', '240'],
      ['replay', '--list', '--out', 'out'],
    ]) {
      const parsed = parseArgs(bad);
      assert.match(validationProblem(parsed.command, parsed.flags, parsed.positionals) ?? '', /--list/);
    }
    const oobExpect = parseArgs(['render', '--gesture', 'tap:@btn', '--expect', '{"step":2,"target":"@lbl","text":"x"}']);
    assert.match(validationProblem(oobExpect.command, oobExpect.flags, oobExpect.positionals) ?? '', /step 2/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-4: resolveScenePath/saveScene/loadScene/listScenes block .lvglui/scenes junction escape', (t) => {
  const base = tempDir('lvglui-scene-junc-');
  try {
    const outside = path.join(base, 'outside-scenes');
    fs.mkdirSync(outside, { recursive: true });
    const ctx = makeProject(base);
    const dotDir = path.join(ctx.root, '.lvglui');
    fs.mkdirSync(dotDir, { recursive: true });
    const scenesLink = path.join(dotDir, 'scenes');
    try {
      fs.symlinkSync(outside, scenesLink, 'junction');
    } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'UNKNOWN') {
        t.skip(`junction creation not permitted: ${e.code}`);
        return;
      }
      throw e;
    }

    const validScene = {
      schema: SCENE_SCHEMA,
      name: 'ext',
      createdAt: '2026-12-27T00:00:00.000Z',
      lvgluiVersion: '1.4.1',
      fingerprint: computeSceneFingerprint(ctx),
      setup: { page: null, frames: 2, seed: 1, mock: null },
      steps: [],
      budgets: {},
      baseline: null,
      failure: null,
      parent: null,
    };
    const extFile = path.join(outside, 'ext.json');
    fs.writeFileSync(extFile, JSON.stringify(validScene, null, 2), 'utf8');
    const throughLink = path.join(scenesLink, 'ext.json');
    const newThroughLink = path.join(scenesLink, 'new-scene.json');

    assert.throws(() => resolveScenePath(ctx, 'ext'), /符号链接|目录联接|逃逸/);
    assert.throws(() => resolveScenePath(ctx, '.lvglui/scenes/ext.json'), /符号链接|目录联接|逃逸/);
    assert.throws(() => saveScene(newThroughLink, validScene, { root: ctx.root }), /符号链接|目录联接|逃逸/);
    assert.throws(() => saveScene(newThroughLink, validScene), /符号链接|目录联接|逃逸/);
    assert.throws(() => loadScene(throughLink, { root: ctx.root }), /符号链接|目录联接|逃逸/);
    assert.throws(() => loadScene(throughLink), /符号链接|目录联接|逃逸/);
    assert.deepEqual(listScenes(ctx), []);
    assert.equal(fs.existsSync(path.join(outside, 'new-scene.json')), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('M24a: scenes validate baked simTrace, tickMs, simDurationMs, and remain backwards compatible', () => {
  const base = tempDir('lvglui-scene-sim-');
  try {
    const ctx = makeProject(base);
    const trace = {
      protocol: 'lvglui-sim-v1',
      durationMs: 1000,
      tickMs: 10,
      events: [
        { t: 0, set: { temp: 20 } },
        { t: 100, push: [{ topic: 'pulse', type: 'int', value: 80 }] },
      ],
    };
    const sceneWithSim = buildSceneFromRender(ctx, {
      ok: true,
      meta: {
        frames: 2,
        seed: 1,
        tickMs: 10,
        simDurationMs: 1000,
        virtualTimeMs: 1000,
        png: { sha256: 'abc' },
        warnings: [],
      },
      simTrace: trace,
      simMeta: { command: ['node', 'sim.mjs'], mode: 'active', eventCount: 2, setOps: 1, pushOps: 1 },
    }, { name: 'sim-scene' });

    assert.equal(sceneWithSim.setup.tickMs, 10);
    assert.equal(sceneWithSim.setup.simDurationMs, 1000);
    assert.deepEqual(sceneWithSim.simTrace, trace);
    assert.equal(sceneWithSim.simMeta.eventCount, 2);

    const p = resolveScenePath(ctx, 'sim-scene');
    saveScene(p, sceneWithSim);
    assert.deepEqual(loadScene(p).simTrace, trace);

    // Invalid tickMs / simDurationMs / simTrace rejected.
    const badTickPath = path.join(base, 'bad-tick.json');
    fs.writeFileSync(badTickPath, JSON.stringify({
      ...sceneWithSim,
      setup: { ...sceneWithSim.setup, tickMs: 99 },
    }), 'utf8');
    assert.throws(() => loadScene(badTickPath), /setup\.tickMs/);

    const badSimPath = path.join(base, 'bad-sim.json');
    fs.writeFileSync(badSimPath, JSON.stringify({
      ...sceneWithSim,
      simTrace: { ...trace, protocol: 'bad' },
    }), 'utf8');
    assert.throws(() => loadScene(badSimPath), /protocol/);

    // Legacy v1 scene without simTrace / tickMs / simDurationMs still loads cleanly.
    const legacy = {
      schema: SCENE_SCHEMA,
      name: 'legacy',
      createdAt: '2026-12-24T00:00:00.000Z',
      lvgluiVersion: '1.4.0',
      fingerprint: computeSceneFingerprint(ctx),
      setup: { page: null, frames: 12, seed: 1, mock: null },
      steps: [],
      budgets: {},
      baseline: null,
      failure: null,
      parent: null,
    };
    const legacyPath = path.join(base, 'legacy.json');
    fs.writeFileSync(legacyPath, JSON.stringify(legacy), 'utf8');
    assert.equal(loadScene(legacyPath).simTrace, undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('M26a: budgets.strictSim is saved only when enabled, validated, and backwards compatible', () => {
  const base = tempDir('lvglui-scene-strict-');
  try {
    const ctx = makeProject(base);
    const render = {
      ok: true,
      meta: { frames: 2, seed: 1, png: { sha256: 'abc' }, warnings: [] },
    };
    const off = buildSceneFromRender(ctx, render, { name: 'strict-off' });
    assert.equal(Object.hasOwn(off.budgets, 'strictSim'), false);
    assert.deepEqual(off.budgets, {});

    const on = buildSceneFromRender(ctx, render, { name: 'strict-on', strictSim: true });
    assert.equal(on.budgets.strictSim, true);

    const p = resolveScenePath(ctx, 'strict-on');
    saveScene(p, on);
    const pOff = resolveScenePath(ctx, 'strict-off');
    saveScene(pOff, off);
    assert.equal(loadScene(p).budgets.strictSim, true);
    assert.deepEqual(loadScene(pOff).budgets, {});

    // Non-boolean strictSim / non-object budgets rejected by validateSceneObject.
    const badStrict = path.join(base, 'bad-strict.json');
    fs.writeFileSync(badStrict, JSON.stringify({ ...on, budgets: { ...on.budgets, strictSim: 'yes' } }), 'utf8');
    assert.throws(() => loadScene(badStrict), /budgets\.strictSim/);
    const badInt = path.join(base, 'bad-strict-int.json');
    fs.writeFileSync(badInt, JSON.stringify({ ...on, budgets: { strictSim: 1 } }), 'utf8');
    assert.throws(() => loadScene(badInt), /budgets\.strictSim/);
    const badBudgets = path.join(base, 'bad-budgets.json');
    fs.writeFileSync(badBudgets, JSON.stringify({ ...on, budgets: [] }), 'utf8');
    assert.throws(() => loadScene(badBudgets), /budgets/);

    // Legacy scene without budgets.strictSim still loads cleanly.
    const legacyPath = path.join(base, 'legacy-strict.json');
    fs.writeFileSync(legacyPath, JSON.stringify({ ...on, budgets: { maxHeapPct: 80 } }), 'utf8');
    assert.equal(loadScene(legacyPath).budgets.maxHeapPct, 80);
    assert.equal(loadScene(legacyPath).budgets.strictSim, undefined);

    // replayScene --strict-sim requires a baked simTrace and rejects non-boolean opts.
    const noTracePath = path.join(base, 'no-trace.json');
    fs.writeFileSync(noTracePath, JSON.stringify({ ...on, budgets: { strictSim: true } }), 'utf8');
    assert.throws(() => replayScene(ctx, { scene: noTracePath, allowOutsideRoot: true, baseDir: base }), /simTrace/);
    assert.throws(
      () => replayScene(ctx, { scene: legacyPath, allowOutsideRoot: true, baseDir: base, strictSim: 'yes' }),
      /boolean/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
