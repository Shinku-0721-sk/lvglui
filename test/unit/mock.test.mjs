// Unit tests for runtime ui_port mock data parsing, validation, merging,
// CLI flags, preview wiring, MCP schema gating, and host ABI exports.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_MOCK_ENTRIES,
  MAX_MOCK_VALUE_BYTES,
  loadMockFile,
  parseMockPairs,
  resolveMockData,
  validateMockObject,
} from '../../core/mock.mjs';
import { previewArgs, previewProject } from '../../core/preview.mjs';
import { LAUNCHER_SOURCES } from '../../core/hostsources.mjs';
import { parseArgs, validationProblem } from '../../cli/lvglui.mjs';
import { callTool, renderToolOptions } from '../../cli/lvglui-mcp.mjs';

function tempDir(t, prefix = 'lvglui-mock-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseMockPairs infers numbers, booleans, Chinese strings, and preserves "=" in values', () => {
  const parsed = parseMockPairs([
    'temp=25',
    'neg_temp=-40.5',
    'zero=0',
    'online=true',
    'alarm=false',
    'status=正常运行',
    'msg=a=b=c',
    'padded=01',
    'empty=',
    'sci=1e5',
    'key.with-dash_1=ok',
  ]);
  assert.deepEqual(parsed, {
    temp: 25,
    neg_temp: -40.5,
    zero: 0,
    online: true,
    alarm: false,
    status: '正常运行',
    msg: 'a=b=c',
    padded: '01',
    empty: '',
    sci: '1e5',
    'key.with-dash_1': 'ok',
  });
  assert.equal(typeof parsed.temp, 'number');
  assert.equal(typeof parsed.neg_temp, 'number');
  assert.equal(typeof parsed.online, 'boolean');
  assert.equal(typeof parsed.alarm, 'boolean');
  assert.equal(typeof parsed.padded, 'string');
  assert.equal(typeof parsed.sci, 'string');
});

test('loadMockFile and resolveMockData merge with inline mock taking precedence', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, '场景-假数据.json');
  fs.writeFileSync(file, `\uFEFF${JSON.stringify({
    temp: 18.5,
    online: false,
    status: 'INIT',
  })}\n`, 'utf8');

  assert.deepEqual(loadMockFile(file), { temp: 18.5, online: false, status: 'INIT' });

  const merged = resolveMockData({
    mockFile: '场景-假数据.json',
    baseDir: dir,
    mock: { temp: -40.5, status: 'ALARM', extra: true },
  });
  assert.deepEqual(merged, {
    temp: -40.5,
    online: false,
    status: 'ALARM',
    extra: true,
  });

  // Empty inputs return null so meta.mock is omitted.
  assert.equal(resolveMockData({}), null);
  assert.equal(resolveMockData({ mock: {} }), null);
  const emptyFile = path.join(dir, 'empty.json');
  fs.writeFileSync(emptyFile, '{}\n', 'utf8');
  assert.equal(resolveMockData({ mockFile: emptyFile }), null);
});

test('mock validation rejects invalid keys, non-flat values, NaN/Infinity, and over-limit tables/lengths', (t) => {
  // Missing '=' or empty key
  assert.throws(() => parseMockPairs(['novalue']), /"="/);
  assert.throws(() => parseMockPairs(['=123']), /"="/);

  // Invalid key characters or > 64 chars
  for (const badKey of ['', 'bad key', '中文', 'a/b', 'k'.repeat(65)]) {
    assert.throws(() => validateMockObject({ [badKey]: 1 }), /键名非法/);
  }

  // Non-flat / non-finite / null / undefined
  assert.throws(() => validateMockObject({ a: null }), /string \| number \| boolean/);
  assert.throws(() => validateMockObject({ a: [1, 2] }), /string \| number \| boolean/);
  assert.throws(() => validateMockObject({ a: { nested: 1 } }), /string \| number \| boolean/);
  assert.throws(() => validateMockObject({ a: Number.NaN }), /有限数/);
  assert.throws(() => validateMockObject({ a: Number.POSITIVE_INFINITY }), /有限数/);
  assert.throws(() => validateMockObject([]), /平面 JSON 对象/);

  // String UTF-8 byte length > 255 (ASCII and multibyte Chinese)
  assert.doesNotThrow(() => validateMockObject({ s: 'a'.repeat(MAX_MOCK_VALUE_BYTES) }));
  assert.throws(() => validateMockObject({ s: 'a'.repeat(MAX_MOCK_VALUE_BYTES + 1) }), /超过上限 255/);
  assert.doesNotThrow(() => validateMockObject({ zh: '中'.repeat(85) })); // 85 * 3 = 255 bytes
  assert.throws(() => validateMockObject({ zh: '中'.repeat(86) }), /超过上限 255/); // 258 bytes

  // > 128 entries (single and combined across mockFile + mock)
  const ok128 = Object.fromEntries(Array.from({ length: MAX_MOCK_ENTRIES }, (_, i) => [`k${i}`, i]));
  assert.doesNotThrow(() => validateMockObject(ok128));
  const over129 = { ...ok128, extra: 1 };
  assert.throws(() => validateMockObject(over129), /超过上限 128/);

  const dir = tempDir(t);
  const f128 = path.join(dir, 'full.json');
  fs.writeFileSync(f128, JSON.stringify(ok128), 'utf8');
  assert.throws(() => resolveMockData({ mockFile: f128, mock: { overflow: true } }), /超过上限 128/);
  assert.doesNotThrow(() => resolveMockData({ mockFile: f128, mock: { k0: 999 } }));

  // Malformed or nested JSON file
  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{"nested":{"x":1}}', 'utf8');
  assert.throws(() => loadMockFile(badJson), /string \| number \| boolean/);
});

test('CLI parseArgs and validationProblem handle repeatable --mock and --mock-file', () => {
  const parsed = parseArgs([
    'render',
    '--mock', 'temp=-40.5',
    '--mock=msg=a=b',
    '--mock-file', 'scenario.json',
  ]);
  assert.equal(parsed.command, 'render');
  assert.deepEqual(parsed.flags.mock, ['temp=-40.5', 'msg=a=b']);
  assert.equal(parsed.flags.mockFile, 'scenario.json');
  assert.equal(parsed.flags.interactions, undefined);

  assert.equal(validationProblem('render', parsed.flags, []), null);
  assert.equal(validationProblem('preview', { project: 'D:/p', mock: ['ok=true'], mockFile: 's.json' }, []), null);

  for (const cmd of ['build', 'doctor', 'watch', 'serve']) {
    assert.match(validationProblem(cmd, { project: 'D:/p', mock: ['a=1'] }, []), /--mock 只用于 render 或 preview/);
    assert.match(validationProblem(cmd, { project: 'D:/p', mockFile: 's.json' }, []), /--mock-file 只用于 render 或 preview/);
  }
  assert.match(validationProblem('render', { project: 'D:/p', mock: ['bad'] }, []), /"="/);
  assert.match(validationProblem('render', { project: 'D:/p', mockFile: true }, []), /JSON 文件路径/);
});

test('previewArgs and previewProject wire --mock-file and inline mock correctly', (t) => {
  const dir = tempDir(t);
  const buildDir = path.join(dir, 'build');
  const uiDir = path.join(dir, 'ui');
  fs.mkdirSync(path.join(buildDir, 'preview.exe'), { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'ui.dll'), 'dll');
  fs.mkdirSync(uiDir, { recursive: true });
  const mockJson = path.join(dir, 'scenario.json');
  fs.writeFileSync(mockJson, '{"temp":12}\n', 'utf8');

  const ctx = {
    toolDir: dir,
    root: dir,
    buildDir,
    uiDir,
    entry: 'ui_start',
    display: { width: 240, height: 320 },
    lvgl: { dir: path.join(dir, 'lvgl') },
  };

  // Pure args helper
  const args = previewArgs(ctx, { mockFile: mockJson });
  const idx = args.indexOf('--mock-file');
  assert.notEqual(idx, -1);
  assert.equal(args[idx + 1], mockJson);

  // Only mockFile: passes original path straight through (no preview-mock.json created)
  const fileOnly = previewProject(ctx, { mockFile: 'scenario.json', platform: 'win32' });
  assert.equal(fileOnly.error?.stage, 'spawn');
  assert.equal(fileOnly.args[fileOnly.args.indexOf('--mock-file') + 1], path.resolve(dir, 'scenario.json'));
  assert.equal(fs.existsSync(path.join(buildDir, 'preview-mock.json')), false);

  // Inline mock overriding mockFile: writes merged preview-mock.json
  const merged = previewProject(ctx, { mockFile: 'scenario.json', mock: { temp: 99, online: true }, platform: 'win32' });
  assert.equal(merged.error?.stage, 'spawn');
  const outMock = path.join(buildDir, 'preview-mock.json');
  assert.equal(merged.args[merged.args.indexOf('--mock-file') + 1], outMock);
  assert.deepEqual(JSON.parse(fs.readFileSync(outMock, 'utf8')), { temp: 99, online: true });

  // Invalid mock fails with stage: 'mock'
  const bad = previewProject(ctx, { mock: { bad: { nested: true } }, platform: 'win32' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.stage, 'mock');
});

test('MCP render_ui and preview_ui validate mock and mockFile options', async () => {
  const mapped = renderToolOptions({ project: 'D:/p', mock: { temp: 1 }, mockFile: 's.json' });
  assert.deepEqual(mapped.mock, { temp: 1 });
  assert.equal(mapped.mockFile, 's.json');

  for (const toolName of ['render_ui', 'preview_ui']) {
    const rNested = await callTool(toolName, { mock: { a: { b: 1 } } });
    assert.equal(rNested.isError, true, `${toolName} must reject nested mock`);
    const body1 = JSON.parse(rNested.content[0].text);
    assert.match(body1.message, /string \| number \| boolean/);

    const rEmptyFile = await callTool(toolName, { mockFile: '   ' });
    assert.equal(rEmptyFile.isError, true, `${toolName} must reject blank mockFile`);
    const body2 = JSON.parse(rEmptyFile.content[0].text);
    assert.match(body2.message, /mockFile/);
  }
});

test('LAUNCHER_SOURCES and host/ui.def include ui_mock and ui_sim (29 exports)', () => {
  const toolDir = path.resolve(import.meta.dirname, '../..');
  assert.ok(LAUNCHER_SOURCES.includes('host/ui_mock.h'));
  assert.ok(LAUNCHER_SOURCES.includes('host/ui_mock.c'));
  assert.ok(LAUNCHER_SOURCES.includes('host/ui_sim.h'));
  assert.ok(LAUNCHER_SOURCES.includes('host/ui_sim.c'));

  const def = fs.readFileSync(path.join(toolDir, 'host/ui.def'), 'utf8');
  const exports = def
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('LIBRARY') && !line.startsWith('EXPORTS') && !line.startsWith(';'));
  assert.equal(exports.length, 29);
  assert.ok(exports.includes('ui_mock_load_file'));
  assert.ok(exports.includes('ui_mock_clear'));
  assert.ok(exports.includes('ui_mock_emit_int'));
  assert.ok(exports.includes('ui_mock_emit_double'));
  assert.ok(exports.includes('ui_mock_emit_bool'));
  assert.ok(exports.includes('ui_mock_emit_str'));
  assert.ok(exports.includes('ui_mock_emit_drain_json'));
  assert.ok(exports.includes('ui_sim_load_file'));
  assert.ok(exports.includes('ui_sim_clear'));
  assert.ok(exports.includes('ui_sim_reset'));
  assert.ok(exports.includes('ui_sim_step_to'));
  assert.ok(exports.includes('ui_sim_get_info'));
  assert.ok(exports.includes('ui_sim_set_tick_ms'));
  assert.ok(exports.includes('ui_sim_apply_live_json'));
});
