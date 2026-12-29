import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initProject, integrationSnippet } from '../../core/init.mjs';
import { sha256File } from '../../core/fsutil.mjs';
import { doctor } from '../../core/doctor.mjs';
import { detectPages } from '../../core/pages.mjs';

const PORT_FILES = ['CMakeLists.txt', 'include/ui_port.h', 'ui_port_impl.c'];

const TEMPLATE_FILES = [
  'CMakeLists.txt',
  'include/ui.h',
  'include/ui_theme.h',
  'include/ui_pages.h',
  'include/pages/home.h',
  'src/ui.c',
  'src/ui_pages.c',
  'src/ui_theme.c',
  'src/ui_port_stub.c',
  'src/pages/home.c',
];

// One temporary container per test with a dedicated project directory, so a
// rejected `../x` target resolves to a known sibling we can assert was not
// created instead of a real path outside the temp tree.
function makeRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-init-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  return { base, root };
}

function fixtureCtx(root, overrides = {}) {
  return {
    root,
    config: {},
    uiDir: 'components/app_ui',
    idf: { path: path.join(root, 'esp-idf') },
    lvgl: { dir: path.join(root, 'managed_components', 'lvgl__lvgl') },
    display: { width: 240, height: 320, colorDepth: 16 },
    ...overrides,
  };
}

function cleanup(base) {
  fs.rmSync(base, { recursive: true, force: true });
}

function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');
}

test('initProject creates the template files and config, then refuses a second run', () => {
  const { base, root } = makeRoot();
  try {
    const result = initProject(fixtureCtx(root));

    assert.equal(result.ok, true, result.problems.join('; '));
    const uiDir = path.join(root, 'components', 'app_ui');
    for (const rel of TEMPLATE_FILES) {
      assert.ok(fs.existsSync(path.join(uiDir, rel)), `missing ${rel}`);
    }
    const portDir = path.join(root, 'components', 'ui_port');
    for (const rel of PORT_FILES) {
      assert.ok(fs.existsSync(path.join(portDir, rel)), `missing ui_port/${rel}`);
    }
    const expectedCreated = [
      ...TEMPLATE_FILES.map((rel) => `components/app_ui/${rel}`),
      ...PORT_FILES.map((rel) => `components/ui_port/${rel}`),
    ];
    assert.deepEqual([...result.created].sort(), expectedCreated.sort());
    assert.deepEqual(result.skipped, []);
    assert.equal(result.configFile, path.join(root, 'lvglui.json'));

    const config = JSON.parse(fs.readFileSync(result.configFile, 'utf8'));
    assert.equal(config.schema, 1);
    assert.equal(config.uiDir, 'components/app_ui');
    assert.equal(config.entry, 'ui_start');
    assert.deepEqual(config.display, { width: 240, height: 320, colorDepth: 16 });
    assert.deepEqual(config.build, { dir: '.lvglui/build' });
    assert.deepEqual(config.font, { mode: 'off', dynamic: 'labels', file: '', size: 16, name: '', cjk: false, fsPath: '', freetypeDir: '' });
    assert.equal(config.idfPath, 'esp-idf');
    assert.equal(config.lvglDir, 'managed_components/lvgl__lvgl');

    assert.match(result.snippet, /#include "ui\.h"/);
    assert.match(result.snippet, /ui_start\(NULL\);/);
    assert.equal(integrationSnippet(config), result.snippet);

    // The managed component directory name is the REQUIRES name; the template
    // token must never leak into the generated project.
    const cmake = fs.readFileSync(path.join(uiDir, 'CMakeLists.txt'), 'utf8');
    assert.match(cmake, /REQUIRES\s+lvgl__lvgl\s+ui_port/);
    const portCmake = fs.readFileSync(path.join(portDir, 'CMakeLists.txt'), 'utf8');
    assert.match(portCmake, /REQUIRES\s+lvgl__lvgl/);
    assert.doesNotMatch(portCmake, /__LVGL_COMPONENT__/);
    const portHeader = fs.readFileSync(path.join(portDir, 'include', 'ui_port.h'), 'utf8');
    const portImpl = fs.readFileSync(path.join(portDir, 'ui_port_impl.c'), 'utf8');
    assert.match(portHeader, /#include "lvgl\.h"/);
    assert.match(portImpl, /#include "ui_port\.h"/);
    for (const symbol of ['ui_port_get_temperature', 'ui_port_get_humidity', 'ui_port_get_pressure']) {
      assert.match(portHeader, new RegExp(symbol), `${symbol} example should stay documented in ui_port.h`);
      assert.match(portImpl, new RegExp(symbol), `${symbol} example should stay documented in ui_port_impl.c`);
      assert.doesNotMatch(stripComments(portHeader), new RegExp(symbol));
      assert.doesNotMatch(stripComments(portImpl), new RegExp(symbol));
    }
    assert.doesNotMatch(stripComments(portHeader), /\bui_port_[A-Za-z0-9_]+\s*\(/);
    assert.doesNotMatch(stripComments(portImpl), /\bui_port_[A-Za-z0-9_]+\s*\(/);
    assert.ok(!cmake.includes('__LVGL_COMPONENT__'));

    // Generated headers must be C++-safe.
    for (const rel of [
      'components/ui_port/include/ui_port.h',
      'components/app_ui/include/ui_theme.h',
      'components/app_ui/include/pages/home.h',
    ]) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.match(text, /#ifdef __cplusplus/, rel);
      assert.match(text, /extern "C" \{/, rel);
    }

    // The generated ui_port header has no active declarations, so doctor's
    // uiPort check is a clean ok instead of a drift warning.
    const report = doctor({
      ok: true,
      root,
      configFile: result.configFile,
      uiDir,
      portInclude: path.join(portDir, 'include'),
      entry: config.entry,
      sources: TEMPLATE_FILES.filter((rel) => rel.endsWith('.c')).map((rel) => path.join(uiDir, rel)),
      config,
    });
    const uiPortCheck = report.checks.find((check) => check.id === 'uiPort');
    assert.equal(uiPortCheck.status, 'ok', uiPortCheck.message);

    // The snippet reminds projects with explicit REQUIRES to depend on app_ui.
    assert.match(result.snippet, /\bREQUIRES\b/);
    assert.match(result.snippet, /PRIV_REQUIRES/);
    assert.match(result.snippet, /app_ui/);

    const second = initProject(fixtureCtx(root));
    assert.equal(second.ok, false);
    assert.ok(second.problems.some((p) => p.includes('lvglui.json 已存在')));
    assert.deepEqual(second.created, []);
  } finally {
    cleanup(base);
  }
});

test('initProject rejects a uiDir that escapes the project root', () => {
  const { base, root } = makeRoot();
  try {
    const escaped = path.join(base, 'x');
    const result = initProject(fixtureCtx(root, { uiDir: '../x' }));

    assert.equal(result.ok, false);
    assert.ok(result.problems.length > 0);
    assert.ok(!fs.existsSync(escaped), 'wrote outside the project root');
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
    assert.deepEqual(result.created, []);
  } finally {
    cleanup(base);
  }
});

test('initProject refuses to invent a display size', () => {
  const { base, root } = makeRoot();
  try {
    const noDisplay = initProject(fixtureCtx(root, { display: null }));
    assert.equal(noDisplay.ok, false);
    assert.ok(noDisplay.problems.some((p) => /width|height|display|分辨率/i.test(p)));
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
    assert.ok(!fs.existsSync(path.join(root, 'components', 'app_ui')));

    // Half a pair is not a display either.
    const half = initProject(fixtureCtx(root, { display: undefined }), { width: 240 });
    assert.equal(half.ok, false);
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
    assert.ok(!fs.existsSync(path.join(root, 'components', 'app_ui')));
  } finally {
    cleanup(base);
  }
});

test('initProject rejects an existing uiDir containing a .c file', () => {
  const { base, root } = makeRoot();
  try {
    const uiDir = path.join(root, 'components', 'app_ui');
    fs.mkdirSync(path.join(uiDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'src', 'legacy.c'), 'int legacy;\n');

    const result = initProject(fixtureCtx(root));

    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes('.c')));
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
    assert.ok(!fs.existsSync(path.join(uiDir, 'CMakeLists.txt')));
    assert.equal(fs.readFileSync(path.join(uiDir, 'src', 'legacy.c'), 'utf8'), 'int legacy;\n');
  } finally {
    cleanup(base);
  }
});

test('initProject preserves an existing ui_port and scaffolds the missing app_ui', () => {
  const { base, root } = makeRoot();
  try {
    // A real board project: hardware/business code already lives in
    // components/ui_port, while app_ui and lvglui.json are missing.
    const portDir = path.join(root, 'components', 'ui_port');
    const portFiles = {
      'CMakeLists.txt': 'idf_component_register(SRCS "ui_port_impl.c" INCLUDE_DIRS "include")\n',
      'include/ui_port.h': '#pragma once\nfloat ui_port_get_temperature(void);\n',
      'ui_port_impl.c': 'float ui_port_get_temperature(void) { return 42.0f; }\n',
    };
    const before = new Map();
    for (const [rel, text] of Object.entries(portFiles)) {
      const file = path.join(portDir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      before.set(rel, sha256File(file));
    }

    const result = initProject(fixtureCtx(root));

    assert.equal(result.ok, true, result.problems.join('; '));
    assert.deepEqual(result.skipped, ['components/ui_port']);

    // Zero-byte change: every existing ui_port file keeps its SHA-256.
    for (const [rel, hash] of before) {
      assert.equal(sha256File(path.join(portDir, rel)), hash, `ui_port/${rel} changed`);
    }

    // The missing pieces are still generated.
    assert.ok(fs.existsSync(path.join(root, 'lvglui.json')));
    const uiDir = path.join(root, 'components', 'app_ui');
    for (const rel of TEMPLATE_FILES) {
      assert.ok(fs.existsSync(path.join(uiDir, rel)), `missing app_ui/${rel}`);
    }
    const createdSet = new Set(result.created);
    assert.ok(createdSet.has('components/app_ui/src/ui.c'));
    assert.ok(!result.created.some((rel) => rel.startsWith('components/ui_port/')));

    // app_ui keeps depending on the preserved port component.
    const cmake = fs.readFileSync(path.join(uiDir, 'CMakeLists.txt'), 'utf8');
    assert.match(cmake, /REQUIRES\s+lvgl__lvgl\s+ui_port/);
    const config = JSON.parse(fs.readFileSync(result.configFile, 'utf8'));
    assert.equal(config.uiDir, 'components/app_ui');
  } finally {
    cleanup(base);
  }
});

test('initProject still rejects a conflicting app_ui when ui_port is preserved', () => {
  const { base, root } = makeRoot();
  try {
    const portDir = path.join(root, 'components', 'ui_port');
    fs.mkdirSync(path.join(portDir, 'include'), { recursive: true });
    fs.writeFileSync(path.join(portDir, 'ui_port_impl.c'), 'int port_impl;\n');
    fs.writeFileSync(path.join(portDir, 'include', 'ui_port.h'), '#pragma once\n');
    const portHash = sha256File(path.join(portDir, 'ui_port_impl.c'));

    const uiDir = path.join(root, 'components', 'app_ui');
    fs.mkdirSync(path.join(uiDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'src', 'legacy.c'), 'int legacy;\n');

    const result = initProject(fixtureCtx(root));

    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes('.c')), result.problems.join('; '));
    assert.deepEqual(result.skipped, ['components/ui_port']);
    assert.deepEqual(result.created, []);
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
    assert.ok(!fs.existsSync(path.join(uiDir, 'CMakeLists.txt')));
    assert.equal(fs.readFileSync(path.join(uiDir, 'src', 'legacy.c'), 'utf8'), 'int legacy;\n');
    assert.equal(sha256File(path.join(portDir, 'ui_port_impl.c')), portHash);
  } finally {
    cleanup(base);
  }
});

test('initProject accepts explicit width/height when ctx.display is absent', () => {
  const { base, root } = makeRoot();
  try {
    const result = initProject(fixtureCtx(root, { display: null }), { width: 240, height: 320 });

    assert.equal(result.ok, true, result.problems.join('; '));
    const config = JSON.parse(fs.readFileSync(result.configFile, 'utf8'));
    assert.deepEqual(config.display, { width: 240, height: 320, colorDepth: 16 });
  } finally {
    cleanup(base);
  }
});

test('initProject writes display.shape only for round and rejects invalid shape', () => {
  const r1 = makeRoot();
  const r2 = makeRoot();
  const r3 = makeRoot();
  try {
    const roundRes = initProject(fixtureCtx(r1.root, { display: null }), { width: 240, height: 240, shape: 'round' });
    assert.equal(roundRes.ok, true, roundRes.problems.join('; '));
    const roundCfg = JSON.parse(fs.readFileSync(roundRes.configFile, 'utf8'));
    assert.deepEqual(roundCfg.display, { width: 240, height: 240, colorDepth: 16, shape: 'round' });

    const rectRes = initProject(fixtureCtx(r2.root, { display: null }), { width: 240, height: 240, shape: 'rect' });
    assert.equal(rectRes.ok, true, rectRes.problems.join('; '));
    const rectCfg = JSON.parse(fs.readFileSync(rectRes.configFile, 'utf8'));
    assert.deepEqual(rectCfg.display, { width: 240, height: 240, colorDepth: 16 });
    assert.equal(Object.hasOwn(rectCfg.display, 'shape'), false);

    const badRes = initProject(fixtureCtx(r3.root, { display: null }), { width: 240, height: 240, shape: 'triangle' });
    assert.equal(badRes.ok, false);
    assert.match(badRes.problems.join(' '), /shape/);
    assert.equal(fs.existsSync(path.join(r3.root, 'lvglui.json')), false);
  } finally {
    cleanup(r1.base);
    cleanup(r2.base);
    cleanup(r3.base);
  }
});

test('initProject rejects display dimensions outside the config range', () => {
  const { base, root } = makeRoot();
  try {
    // core/config.mjs only accepts 16..2048; init must not write a config that
    // every later command would reject.
    const result = initProject(fixtureCtx(root, { display: null }), { width: 2560, height: 1440 });

    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes('16') && p.includes('2048')));
    assert.deepEqual(result.created, []);
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
    assert.ok(!fs.existsSync(path.join(root, 'components', 'app_ui')));
  } finally {
    cleanup(base);
  }
});

test('initProject rejects a junction on a target ancestor', (t) => {
  const { base, root } = makeRoot();
  try {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    const link = path.join(root, 'components');
    try {
      // A junction looks contained lexically but redirects every write.
      fs.symlinkSync(outside, link, 'junction');
    } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'UNKNOWN') {
        t.skip(`junction creation not permitted: ${e.code}`);
        return;
      }
      throw e;
    }

    const result = initProject(fixtureCtx(root));

    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => /符号链接|symlink|junction/i.test(p)));
    assert.deepEqual(result.created, []);
    assert.ok(!fs.existsSync(path.join(outside, 'app_ui')));
    assert.ok(!fs.existsSync(path.join(outside, 'lvglui.json')));
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
  } finally {
    cleanup(base);
  }
});

test('P0-3: initProject rejects a junction at <uiDir>/src with zero outside writes', (t) => {
  const { base, root } = makeRoot();
  try {
    const outside = path.join(base, 'outside-src');
    fs.mkdirSync(outside, { recursive: true });
    const uiDir = path.join(root, 'components', 'app_ui');
    fs.mkdirSync(uiDir, { recursive: true });
    const srcLink = path.join(uiDir, 'src');
    try {
      fs.symlinkSync(outside, srcLink, 'junction');
    } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'UNKNOWN') {
        t.skip(`junction creation not permitted: ${e.code}`);
        return;
      }
      throw e;
    }

    const result = initProject(fixtureCtx(root));
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => /符号链接|symlink|junction/i.test(p)));
    assert.deepEqual(result.created, []);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.existsSync(path.join(root, 'lvglui.json')), false);
  } finally {
    cleanup(base);
  }
});

test('initProject always writes ui_port to components/ui_port, even when uiDir is under main', () => {
  const { base, root } = makeRoot();
  try {
    const result = initProject(fixtureCtx(root, { uiDir: 'main/ui' }));

    assert.equal(result.ok, true, result.problems.join('; '));
    const uiDir = path.join(root, 'main', 'ui');
    for (const rel of TEMPLATE_FILES) {
      assert.ok(fs.existsSync(path.join(uiDir, rel)), `missing main/ui/${rel}`);
    }
    const portDir = path.join(root, 'components', 'ui_port');
    for (const rel of PORT_FILES) {
      assert.ok(fs.existsSync(path.join(portDir, rel)), `missing components/ui_port/${rel}`);
    }
    assert.ok(!fs.existsSync(path.join(root, 'main', 'ui_port')));
    const createdSet = new Set(result.created);
    for (const rel of PORT_FILES) {
      assert.ok(createdSet.has(`components/ui_port/${rel}`), `created should list components/ui_port/${rel}`);
    }
    assert.ok(!result.created.some((rel) => rel.startsWith('main/ui_port/')));
    const config = JSON.parse(fs.readFileSync(result.configFile, 'utf8'));
    assert.equal(config.uiDir, 'main/ui');
  } finally {
    cleanup(base);
  }
});

test('initProject rejects a uiDir that overlaps the fixed ui_port path', () => {
  const { base, root } = makeRoot();
  try {
    for (const uiDir of ['components/ui_port', 'components/ui_port/nested', 'components']) {
      const result = initProject(fixtureCtx(root, { uiDir }));

      assert.equal(result.ok, false, `expected ${uiDir} to be rejected`);
      assert.ok(result.problems.some((p) => p.includes('冲突')), result.problems.join('; '));
      assert.deepEqual(result.created, []);
      assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));
      assert.ok(!fs.existsSync(path.join(root, 'components')));
    }
  } finally {
    cleanup(base);
  }
});

test('generated ui_pages documents screen ownership and stays detectable', () => {
  const { base, root } = makeRoot();
  try {
    const result = initProject(fixtureCtx(root));
    assert.equal(result.ok, true, result.problems.join('; '));

    const uiDir = path.join(root, 'components', 'app_ui');
    const header = fs.readFileSync(path.join(uiDir, 'include', 'ui_pages.h'), 'utf8');
    const source = fs.readFileSync(path.join(uiDir, 'src', 'ui_pages.c'), 'utf8');
    for (const [label, text] of [['ui_pages.h', header], ['ui_pages.c', source]]) {
      assert.match(text, /不会自动销毁/, `${label} should warn that old screens are not destroyed`);
      assert.match(text, /OOM/, `${label} should mention the OOM risk`);
      assert.match(text, /lv_screen_load_anim/, label);
      assert.match(text, /lv_obj_delete/, label);
    }

    const pages = detectPages([path.join(uiDir, 'src', 'ui_pages.c')]);
    assert.equal(pages.supported, true);
    assert.deepEqual(pages.found, ['count', 'name', 'show']);
    assert.deepEqual(pages.missing, []);
    assert.deepEqual(pages.problems, []);
  } finally {
    cleanup(base);
  }
});

test('initProject rolls back files and newly created dirs when a mid-write step fails', () => {
  const { base, root } = makeRoot();
  try {
    // A pre-existing regular file where the template needs a directory makes a
    // later write fail after some app_ui files were already created.
    const uiDir = path.join(root, 'components', 'app_ui');
    fs.mkdirSync(uiDir, { recursive: true });
    const blockerPath = path.join(uiDir, 'src');
    fs.writeFileSync(blockerPath, 'not a directory\n');

    const result = initProject(fixtureCtx(root));

    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes('init 失败')));
    assert.deepEqual(result.created, []);
    assert.ok(!fs.existsSync(path.join(root, 'lvglui.json')));

    for (const rel of TEMPLATE_FILES) {
      assert.ok(!fs.existsSync(path.join(uiDir, rel)), `left behind app_ui/${rel}`);
    }
    const portDir = path.join(root, 'components', 'ui_port');
    assert.ok(!fs.existsSync(path.join(portDir, 'CMakeLists.txt')));
    assert.ok(!fs.existsSync(path.join(portDir, 'ui_port_impl.c')));
    assert.ok(!fs.existsSync(path.join(portDir, 'include', 'ui_port.h')));

    // Pre-existing paths survive the rollback byte for byte.
    assert.ok(fs.statSync(uiDir).isDirectory());
    assert.ok(fs.statSync(blockerPath).isFile());
    assert.equal(fs.readFileSync(blockerPath, 'utf8'), 'not a directory\n');
  } finally {
    cleanup(base);
  }
});

test('P1-2: initProject preserves existing lvglui.json when write fails with EPERM or EACCES', () => {
  for (const code of ['EPERM', 'EACCES']) {
    const { base, root } = makeRoot();
    const origLstatSync = fs.lstatSync;
    const origOpenSync = fs.openSync;
    const configPath = path.join(root, 'lvglui.json');
    const sentinel = '{"keep":true,"case":"' + code + '"}\n';
    try {
      fs.writeFileSync(configPath, sentinel, 'utf8');
      let hidOnce = false;
      fs.lstatSync = (target, ...rest) => {
        if (!hidOnce && path.resolve(String(target)) === path.resolve(configPath)) {
          hidOnce = true;
          const err = new Error(`ENOENT: ${target}`);
          err.code = 'ENOENT';
          throw err;
        }
        return origLstatSync.call(fs, target, ...rest);
      };
      fs.openSync = (target, flags, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(configPath) && flags === 'wx') {
          const err = new Error(`${code}: permission denied, open '${target}'`);
          err.code = code;
          throw err;
        }
        return origOpenSync.call(fs, target, flags, ...rest);
      };

      const result = initProject(fixtureCtx(root));
      assert.equal(result.ok, false);
      assert.ok(result.problems.some((p) => p.includes(code)), result.problems.join('; '));
      assert.equal(fs.existsSync(configPath), true, `lvglui.json must survive ${code}`);
      assert.equal(fs.readFileSync(configPath, 'utf8'), sentinel);
    } finally {
      fs.lstatSync = origLstatSync;
      fs.openSync = origOpenSync;
      cleanup(base);
    }
  }
});
