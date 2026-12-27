import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doctor } from '../../core/doctor.mjs';

// The plan fixture pointed lvgl.dir at E:/lvgl, which does not exist, so the
// lvgl check could never pass. Build a real <root>/lvgl/src instead; idf is
// version-checked only (a fake path is fine, the directory is created so the
// project check sees a plausible root).
function ctx(t, uiSource, { cmake = null, sdkconfig = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-doc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const uiDir = path.join(root, 'components', 'app_ui');
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'ui.c'), uiSource);
  if (cmake !== null) fs.writeFileSync(path.join(uiDir, 'CMakeLists.txt'), cmake);

  const idfDir = path.join(root, 'idf');
  fs.mkdirSync(idfDir, { recursive: true });

  const lvglDir = path.join(root, 'lvgl');
  fs.mkdirSync(path.join(lvglDir, 'src'), { recursive: true });

  return {
    ok: true,
    root,
    uiDir,
    entry: 'ui_start',
    sources: [path.join(uiDir, 'ui.c')],
    idf: { path: idfDir, version: { major: 6, minor: 1 } },
    lvgl: { dir: lvglDir, version: { major: 9, minor: 6 } },
    display: { width: 240, height: 320, colorDepth: 16, source: 'config' },
    sdkconfig,
    config: { font: { cjk: true } },
  };
}

const CLEAN_UI = '#include "lvgl.h"\nvoid ui_start(void){}\n';

test('doctor before init warns on uiDir/entry instead of failing', (t) => {
  const project = ctx(t, CLEAN_UI);
  // Nothing injected yet: no config file, no entry, no UI directory at all.
  project.configFile = null;
  project.uiDir = '';
  project.entry = '';
  project.sources = [];

  const r = doctor(project, { toolchain: { ok: true } });

  assert.equal(r.ok, true);
  const byId = new Map(r.checks.map((c) => [c.id, c]));
  assert.equal(byId.get('uiDir').status, 'warn');
  assert.match(byId.get('uiDir').message, /lvglui init/);
  assert.equal(byId.get('entry').status, 'warn');
  assert.equal(byId.get('writable').status, 'warn');
  assert.match(byId.get('writable').message, /未生成写入边界/);
});

test('a config that points at a missing uiDir is a fail', (t) => {
  const project = ctx(t, CLEAN_UI);
  project.configFile = path.join(project.root, 'lvglui.json');
  project.uiDir = path.join(project.root, 'components', 'gone');

  const r = doctor(project, { toolchain: { ok: true } });

  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.id === 'uiDir'));
});

test('platform header include is a fail', (t) => {
  const project = ctx(t, '#include "driver/gpio.h"\nvoid ui_start(void){}\n');
  const r = doctor(project, { toolchain: { ok: true } });

  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /平台头文件/.test(p.message)));
  assert.equal(r.checks.find((c) => c.id === 'platformHeaders').status, 'fail');
});

test('clean ui is ok with warnings only', (t) => {
  const r = doctor(ctx(t, CLEAN_UI), { toolchain: { ok: true } });

  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.checks.find((c) => c.id === 'lvgl').status, 'ok');
  assert.equal(r.checks.find((c) => c.id === 'srces').status, 'warn');
});

test('srces without CMakeLists only warns', (t) => {
  const r = doctor(ctx(t, CLEAN_UI), { toolchain: { ok: true } });
  assert.equal(r.checks.find((c) => c.id === 'srces').status, 'warn');
});

test('srces fails when a UI source is missing from SRCS', (t) => {
  const project = ctx(t, CLEAN_UI, { cmake: 'idf_component_register(SRCS "ui.c")\n' });
  fs.writeFileSync(path.join(project.uiDir, 'extra.c'), 'void extra(void){}\n');
  const r = doctor(project, { toolchain: { ok: true } });

  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'srces').status, 'fail');
  assert.ok(r.problems.some((p) => p.message.includes('extra.c')));
});

test('missing toolchain warns instead of failing', (t) => {
  const r = doctor(ctx(t, CLEAN_UI));

  assert.equal(r.ok, true);
  assert.equal(r.checks.find((c) => c.id === 'toolchain').status, 'warn');
  assert.equal(r.warnings.some((w) => w.id === 'toolchain'), true);
});

test('sdkconfig as a path string is parsed for the font check', (t) => {
  const project = ctx(t, CLEAN_UI, { sdkconfig: null });
  const file = path.join(project.root, 'sdkconfig');
  fs.writeFileSync(file, 'CONFIG_LV_FONT_SOURCE_HAN_SANS_SC_16_CJK=y\n');
  project.sdkconfig = file;
  project.config = { font: { cjk: false } };

  const r = doctor(project, { toolchain: { ok: true } });
  assert.equal(r.checks.find((c) => c.id === 'font').status, 'ok');
});
test('reports its own version and CLI path', (t) => {
  const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-tool-'));
  t.after(() => fs.rmSync(toolDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(toolDir, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  const project = ctx(t, CLEAN_UI);
  project.toolDir = toolDir;
  const r = doctor(project);
  const check = r.checks.find((c) => c.id === 'tool');
  assert.equal(check.status, 'ok');
  assert.match(check.message, /lvglui 9\.9\.9/);
  assert.match(check.message, /cli\/lvglui\.mjs/);
});

test('uiPort warns when a declared accessor has no definition', (t) => {
  const project = ctx(t, CLEAN_UI);
  const port = path.join(project.root, 'components', 'ui_port');
  fs.mkdirSync(path.join(port, 'include'), { recursive: true });
  fs.writeFileSync(
    path.join(port, 'include', 'ui_port.h'),
    '#pragma once\nfloat ui_port_get_lux(void);\n',
  );
  fs.writeFileSync(
    path.join(port, 'ui_port_impl.c'),
    'float ui_port_get_temperature(void) { return 0; }\n',
  );
  project.portInclude = path.join(port, 'include');
  project.configFile = 'lvglui.json';
  const r = doctor(project);
  const check = r.checks.find((c) => c.id === 'uiPort');
  assert.equal(check.status, 'warn');
  assert.match(check.message, /ui_port_get_lux/);
  assert.match(check.message, /undefined reference/);
});

test('boundary lists writable, append-only and read-only paths', (t) => {
  const project = ctx(t, CLEAN_UI);
  const port = path.join(project.root, 'components', 'ui_port');
  fs.mkdirSync(path.join(port, 'include'), { recursive: true });
  fs.writeFileSync(path.join(port, 'include', 'ui_port.h'), '#pragma once\n');
  fs.writeFileSync(path.join(port, 'ui_port_impl.c'), '');
  project.portInclude = path.join(port, 'include');

  const r = doctor(project, { toolchain: { ok: true } });
  const byId = new Map(r.checks.map((check) => [check.id, check]));

  assert.equal(byId.get('writable').status, 'ok');
  assert.deepEqual(byId.get('writable').detail.paths, ['components/app_ui/**']);
  assert.deepEqual(byId.get('appendOnly').detail.paths, [
    'components/ui_port/include/ui_port.h',
    'components/app_ui/src/ui_port_stub.c',
  ]);
  assert.match(byId.get('appendOnly').message, /仅追加声明/);
  assert.match(byId.get('appendOnly').message, /LVGLUI_HOST/);
  assert.deepEqual(byId.get('readonly').detail.paths, [
    'components/ui_port/ui_port_impl.c',
    'sdkconfig*',
    'main/**',
    'CMakeLists.txt',
    'managed_components/**',
  ]);
});

test('objName warns when firmware disables names but the UI uses them', (t) => {
  const project = ctx(
    t,
    '#include "lvgl.h"\nvoid ui_start(lv_obj_t *p){ lv_obj_set_name(p, "x"); }\n',
  );
  const r = doctor(project);
  const check = r.checks.find((c) => c.id === 'objName');
  assert.equal(check.status, 'warn');
  assert.match(check.message, /lv_obj_set_name/);
});

test('uiPort does not treat if (ui_port_foo()) { as an implementation', (t) => {
  const project = ctx(t, CLEAN_UI);
  const port = path.join(project.root, 'components', 'ui_port');
  fs.mkdirSync(path.join(port, 'include'), { recursive: true });
  fs.writeFileSync(
    path.join(port, 'include', 'ui_port.h'),
    '#pragma once\n/* int ui_port_ignored(void); */\nint ui_port_is_ready(void);\nstatic const char *\nui_port_label(int i);\n',
  );
  fs.writeFileSync(
    path.join(port, 'ui_port_impl.c'),
    [
      'void helper(void) {',
      '    if (ui_port_is_ready()) {',
      '        return;',
      '    }',
      '}',
      '/* int ui_port_is_ready(void) { return 1; } */',
      'static const char *',
      'ui_port_label(int i) { (void)i; return "ok"; }',
      '',
    ].join('\n'),
  );
  project.portInclude = path.join(port, 'include');
  project.configFile = 'lvglui.json';
  const r = doctor(project);
  const check = r.checks.find((c) => c.id === 'uiPort');
  assert.equal(check.status, 'warn');
  assert.deepEqual(check.detail.missing, ['ui_port_is_ready']);
});

test('srces ignores commented SRC_DIRS and commented source entries in CMakeLists', (t) => {
  const cmake = [
    '# SRC_DIRS "src"',
    'idf_component_register(',
    '    SRCS',
    '        "ui.c"',
    '        # "extra.c"',
    '    INCLUDE_DIRS "."',
    ')',
    '',
  ].join('\n');
  const project = ctx(t, CLEAN_UI, { cmake });
  fs.writeFileSync(path.join(project.uiDir, 'extra.c'), 'void extra(void){}\n');
  const r = doctor(project, { toolchain: { ok: true } });

  assert.equal(r.ok, false);
  const check = r.checks.find((c) => c.id === 'srces');
  assert.equal(check.status, 'fail');
  assert.deepEqual(check.detail.missing, ['extra.c']);
});

test('platformHeaders ignores commented and string-embedded includes', (t) => {
  const source = [
    '/* #include "driver/gpio.h" */',
    '// #include "esp_system.h"',
    'const char *doc = "#include \\"freertos/FreeRTOS.h\\"";',
    '#include "lvgl.h"',
    'void ui_start(void){}',
    '',
  ].join('\n');
  const r = doctor(ctx(t, source), { toolchain: { ok: true } });
  assert.equal(r.checks.find((c) => c.id === 'platformHeaders').status, 'ok');
});

test('P2-22: platformHeaders rejects nvs.h and nvs_flash.h but allows unrelated names', (t) => {
  for (const header of ['nvs.h', 'nvs_flash.h']) {
    const project = ctx(t, `#include "${header}"\nvoid ui_start(void){}\n`);
    const r = doctor(project, { toolchain: { ok: true } });
    assert.equal(r.ok, false, `${header} must fail doctor`);
    const check = r.checks.find((c) => c.id === 'platformHeaders');
    assert.equal(check.status, 'fail', `${header} must fail platformHeaders`);
    assert.ok(check.message.includes(header), `expected ${header} in message: ${check.message}`);
  }

  const allowed = ctx(t, '#include "my_nvs_helper.h"\n#include "lvgl.h"\nvoid ui_start(void){}\n');
  const okRes = doctor(allowed, { toolchain: { ok: true } });
  assert.equal(okRes.checks.find((c) => c.id === 'platformHeaders').status, 'ok');
});

test('doctor accepts ESP-IDF 5.0, 5.3 and 5.5 and rejects < 5.0 and 7.x', (t) => {
  for (const version of [
    { major: 5, minor: 0 },
    { major: 5, minor: 3 },
    { major: 5, minor: 5 },
    { major: 6, minor: 0 },
    { major: 6, minor: 1 },
  ]) {
    const project = ctx(t, CLEAN_UI);
    project.idf.version = version;
    const r = doctor(project, { toolchain: { ok: true } });
    const check = r.checks.find((c) => c.id === 'idf');
    assert.equal(check.status, 'ok', `expected IDF ${version.major}.${version.minor} ok`);
    assert.match(check.message, new RegExp(`ESP-IDF ${version.major}\\.${version.minor}`));
  }

  const tooOld = ctx(t, CLEAN_UI);
  tooOld.idf.version = { major: 4, minor: 4 };
  const oldRes = doctor(tooOld, { toolchain: { ok: true } });
  assert.equal(oldRes.ok, false);
  const oldCheck = oldRes.checks.find((c) => c.id === 'idf');
  assert.equal(oldCheck.status, 'fail');
  assert.match(oldCheck.message, /版本过低/);
  assert.match(oldCheck.message, /5\.x \/ 6\.x/);

  const future = ctx(t, CLEAN_UI);
  future.idf.version = { major: 7, minor: 0 };
  const futureRes = doctor(future, { toolchain: { ok: true } });
  assert.equal(futureRes.ok, false);
  const futureCheck = futureRes.checks.find((c) => c.id === 'idf');
  assert.equal(futureCheck.status, 'fail');
  assert.match(futureCheck.message, /5\.x \/ 6\.x/);
});

test('doctor reports gcc, clang, zig and msvc toolchains clearly', (t) => {
  const project = ctx(t, CLEAN_UI);
  const binDir = path.join(project.root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const touch = (name) => {
    const full = path.join(binDir, name);
    fs.writeFileSync(full, '');
    return full;
  };
  const cmake = touch('cmake.exe');
  const ninja = touch('ninja.exe');
  const gcc = touch('gcc.exe');
  const clang = touch('clang.exe');
  const zig = touch('zig.exe');
  const vcvars = touch('vcvars64.bat');

  const checkGcc = doctor(project, {
    toolchain: { ok: true, kind: 'gcc', cc: gcc, vcvars: '', cmake, ninja, version: '16.2.0' },
  }).checks.find((c) => c.id === 'toolchain');
  assert.equal(checkGcc.status, 'ok');
  assert.match(
    checkGcc.message,
    process.platform === 'win32' ? /gcc \(MinGW-w64\) 16\.2\.0/ : /gcc 16\.2\.0/,
  );

  const checkClang = doctor(project, {
    toolchain: { ok: true, kind: 'clang', cc: clang, vcvars: '', cmake, ninja, version: '19.1.0' },
  }).checks.find((c) => c.id === 'toolchain');
  assert.equal(checkClang.status, 'ok');
  assert.match(checkClang.message, /clang 19\.1\.0/);

  const checkZig = doctor(project, {
    toolchain: { ok: true, kind: 'zig', cc: zig, vcvars: '', cmake, ninja, version: '0.14.0' },
  }).checks.find((c) => c.id === 'toolchain');
  assert.equal(checkZig.status, 'ok');
  assert.match(checkZig.message, /zig cc 0\.14\.0/);

  const checkMsvc = doctor(project, {
    toolchain: { ok: true, kind: 'msvc', vcvars, cmake, ninja },
  }).checks.find((c) => c.id === 'toolchain');
  assert.equal(checkMsvc.status, 'ok');
  assert.match(checkMsvc.message, /msvc/);
});

test('uiPort scans all .c files recursively under components/ui_port/', (t) => {
  const project = ctx(t, CLEAN_UI);
  const port = path.join(project.root, 'components', 'ui_port');
  fs.mkdirSync(path.join(port, 'include'), { recursive: true });
  fs.mkdirSync(path.join(port, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(port, 'include', 'ui_port.h'),
    '#pragma once\nfloat ui_port_get_temp(void);\nint ui_port_get_rssi(void);\n',
  );
  fs.writeFileSync(
    path.join(port, 'src', 'sensor.c'),
    'float ui_port_get_temp(void) { return 25.0f; }\n',
  );
  fs.writeFileSync(
    path.join(port, 'src', 'wifi.c'),
    'int ui_port_get_rssi(void) { return -55; }\n',
  );
  project.portInclude = path.join(port, 'include');
  project.configFile = 'lvglui.json';

  const r = doctor(project, { toolchain: { ok: true } });
  const check = r.checks.find((c) => c.id === 'uiPort');
  assert.equal(check.status, 'ok', check.message);
  assert.match(check.message, /sensor\.c/);
  assert.match(check.message, /wifi\.c/);
});
