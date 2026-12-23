import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiagnostics } from '../../core/diagnostics.mjs';

test('parses MSVC error with file/line/col', () => {
  const text = 'D:\\proj\\components\\app_ui\\ui.c(12,5): error C2065: lv_label_set_text: undeclared identifier\n';
  const r = parseDiagnostics(text, { root: 'D:/proj', toolDir: 'D:/LVGL_preview' });
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 12);
  assert.equal(r.errors[0].col, 5);
  assert.equal(r.errors[0].code, 'C2065');
  assert.match(r.errors[0].file, /app_ui[\\/]ui\.c$/);
});

test('caps at max and keeps raw lines', () => {
  const text = Array.from({ length: 60 }, (_, i) =>
    `D:\\proj\\ui.c(${i + 1},1): error C2065: bad\n`).join('');
  const r = parseDiagnostics(text, { root: 'D:/proj', toolDir: 'D:/LVGL_preview', max: 3 });
  assert.equal(r.errors.length, 3);
  assert.equal(r.summary.total, 60);
  assert.ok(r.errors[0].raw.includes('C2065'));
});
test('parses MSVC linker errors that have no line/column', () => {
  const text = [
    'home.c.obj : error LNK2019: 无法解析的外部符号 snprintf，函数 ui_page_home_create 中引用了该符号',
    'ui.dll : fatal error LNK1120: 1 个无法解析的外部命令',
  ].join('\r\n');
  const r = parseDiagnostics(text, { root: 'D:/proj', toolDir: 'D:/LVGL_preview' });
  assert.equal(r.errors.length, 2);
  assert.equal(r.errors[0].code, 'LNK2019');
  assert.equal(r.errors[0].line, 0);
  assert.equal(r.errors[0].file, 'home.c.obj');
  assert.match(r.errors[0].message, /snprintf/);
  assert.equal(r.errors[1].code, 'LNK1120');
  assert.equal(r.errors[1].severity, 'error');
  assert.equal(r.summary.errors, 2);
  assert.ok(r.hints.some((h) => h.includes('LNK error')));
});

test('explains C99 libc symbols missing under MSVC', () => {
  const r = parseDiagnostics(
    'a.c.obj : error LNK2019: unresolved external symbol snprintf referenced in function f\n');
  assert.ok(r.hints.some((h) => h.includes('lv_snprintf')));
});

test('parses GCC undefined references with their source position', () => {
  const r = parseDiagnostics("D:/proj/src/ui.c:12: undefined reference to `snprintf'\n", {
    root: 'D:/proj',
    toolDir: 'D:/LVGL_preview',
  });
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 12);
  assert.equal(r.errors[0].file, 'src/ui.c');
  assert.match(r.errors[0].message, /undefined reference to snprintf/);
});

test('does not turn ordinary build prose into a link error', () => {
  const r = parseDiagnostics('ninja: error: loading build.ninja: no such file\n');
  assert.equal(r.errors.length, 0);
});

test('parses GCC/Clang compile errors, fatal errors, and ld undefined references', () => {
  const text = [
    'D:/proj/src/ui.c:12:5: error: undeclared identifier',
    'D:/proj/src/ui.c:2:10: fatal error: driver/gpio.h: No such file or directory',
    'D:/proj/src/ui.c:30: warning: unused variable',
    "D:/ld.exe: ui.c.obj:(.text+0x12): undefined reference to `ui_port_get_temp'",
  ].join('\n');
  const r = parseDiagnostics(text, { root: 'D:/proj', toolDir: 'D:/LVGL_preview' });
  assert.equal(r.summary.errors, 3);
  assert.equal(r.summary.warnings, 1);
  assert.equal(r.errors[0].file, 'src/ui.c');
  assert.equal(r.errors[0].line, 12);
  assert.equal(r.errors[0].col, 5);
  assert.equal(r.errors[1].line, 2);
  assert.match(r.errors[1].message, /driver\/gpio\.h/);
  assert.equal(r.errors[2].file, 'ui.c.obj');
  assert.match(r.errors[2].message, /ui_port_get_temp/);
  assert.ok(r.hints.some((h) => h.includes('平台头文件')));
  assert.ok(r.hints.some((h) => h.includes('ui_port')));
});

test('parses MinGW ld.exe :file.c:, lld-link/ld.lld, multiple definition, and undeclared lv_ diagnostics', () => {
  const text = [
    "D:/w64/bin/ld.exe: CMakeFiles/ui.dir/ui.c.obj:ui.c:(.text+0x12): undefined reference to `foo_helper'",
    'lld-link: error: undefined symbol: ui_port_read_bat',
    'ld.lld: error: undefined symbol: bar_sym',
    "D:/w64/bin/ld.exe: b.c.obj:b.c:(.text+0x0): multiple definition of `dup_fn'; a.c.obj:a.c:(.text+0x0): first defined here",
    'ld.lld: error: duplicate symbol: dup_sym',
    "D:/proj/src/ui.c:18:5: error: 'lv_font_custom_16' undeclared (first use in this function)",
    "D:/proj/src/ui.c:22:5: error: use of undeclared identifier 'lv_chart_create'",
  ].join('\n');
  const r = parseDiagnostics(text, { root: 'D:/proj', toolDir: 'D:/LVGL_preview' });
  assert.equal(r.summary.errors, 7);
  assert.equal(r.errors[0].file, 'ui.c.obj');
  assert.match(r.errors[0].message, /undefined reference to foo_helper/);
  assert.equal(r.errors[1].file, 'lld-link');
  assert.match(r.errors[1].message, /undefined symbol: ui_port_read_bat/);
  assert.equal(r.errors[2].file, 'ld.lld');
  assert.match(r.errors[2].message, /undefined symbol: bar_sym/);
  assert.equal(r.errors[3].file, 'b.c.obj');
  assert.match(r.errors[3].message, /multiple definition of/);
  assert.equal(r.errors[4].file, 'ld.lld');
  assert.match(r.errors[4].message, /duplicate symbol: dup_sym/);
  assert.equal(r.errors[5].line, 18);
  assert.equal(r.errors[6].line, 22);
  assert.ok(r.hints.some((h) => h.includes('ui_port')));
  assert.ok(r.hints.some((h) => h.includes('undefined symbol')));
  assert.ok(r.hints.some((h) => h.includes('重复定义')));
  assert.ok(r.hints.some((h) => h.includes('CONFIG_LV_USE_')));
});
