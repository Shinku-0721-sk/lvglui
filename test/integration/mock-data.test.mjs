// Headless real LVGL integration test for M14 runtime ui_port mock data
// injection: verifies default render, TRUE zero-rebuild Fast Skip (buildMs===0)
// when switching scenario data, MCP render_ui inline assertions, UTF-8/Chinese
// mock file paths, ui.dll 17/17 exports + 0 external MinGW DLL dependencies,
// and ui_mock_load_file/ui_mock_clear lifecycle on ui.dll.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { loadContext } from '../../core/context.mjs';
import { renderProject } from '../../core/render.mjs';
import { buildHost } from '../../core/build.mjs';
import { writeLvConf } from '../../core/kconfig.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { callTool } from '../../cli/lvglui-mcp.mjs';
import { shotExeName } from '../../core/platform.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const EXPECTED_EXPORTS = [
  'ui_attach',
  'ui_tick',
  'ui_pixels',
  'ui_detach',
  'ui_page_total',
  'ui_page_name_at',
  'ui_set_page',
  'ui_page_index',
  'ui_goto_page',
  'ui_scroll',
  'ui_wheel',
  'ui_pointer_event',
  'ui_key_event',
  'ui_encoder_event',
  'ui_mem_info',
  'ui_mock_load_file',
  'ui_mock_clear',
  'ui_mock_emit_int',
  'ui_mock_emit_double',
  'ui_mock_emit_bool',
  'ui_mock_emit_str',
  'ui_sim_load_file',
  'ui_sim_clear',
  'ui_sim_reset',
  'ui_sim_step_to',
  'ui_sim_get_info',
  'ui_sim_set_tick_ms',
  'ui_sim_apply_live_json',
  'ui_mock_emit_drain_json',
];

function findByName(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findByName(child, name);
    if (hit) return hit;
  }
  return null;
}

const PROBE_C = `#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>

typedef int (*fn_attach)(int, int);
typedef int (*fn_tick)(uint32_t);
typedef const void *(*fn_pixels)(int *, int *, uint32_t *);
typedef void (*fn_detach)(void);
typedef int (*fn_enc)(int, int);
typedef int (*fn_mock_load)(const char *);
typedef void (*fn_mock_clear)(void);

/* Returns 1=red, 2=green, 3=blue, 4=yellow, 0=other */
static int swatch_class(fn_pixels pixels, int x, int y)
{
    int w = 0, h = 0;
    uint32_t ver = 0;
    const uint16_t *fb = (const uint16_t *)pixels(&w, &h, &ver);
    if(!fb || x < 0 || x >= w || y < 0 || y >= h) return 0;
    uint16_t p = fb[y * w + x];
    int r = (p >> 11) & 0x1F;
    int g = (p >> 5) & 0x3F;
    int b = p & 0x1F;
    if(r > 20 && g > 45 && b < 5) return 4;
    if(r > 20 && g < 10 && b < 10) return 1;
    if(r < 10 && g > 45 && b < 10) return 2;
    if(r < 10 && g < 10 && b > 20) return 3;
    return 0;
}

int wmain(int argc, wchar_t **argv)
{
    if(argc < 6) return 2;
    HMODULE dll = LoadLibraryW(argv[1]);
    if(!dll) return 3;

    static const char *const k_exports[] = {
        "ui_attach", "ui_tick", "ui_pixels", "ui_detach",
        "ui_page_total", "ui_page_name_at", "ui_set_page", "ui_page_index",
        "ui_goto_page", "ui_scroll", "ui_wheel", "ui_pointer_event",
        "ui_key_event", "ui_encoder_event", "ui_mem_info",
        "ui_mock_load_file", "ui_mock_clear",
        "ui_mock_emit_int", "ui_mock_emit_double",
        "ui_mock_emit_bool", "ui_mock_emit_str",
        "ui_sim_load_file", "ui_sim_clear", "ui_sim_reset",
        "ui_sim_step_to", "ui_sim_get_info", "ui_sim_set_tick_ms",
        "ui_sim_apply_live_json", "ui_mock_emit_drain_json"
    };
    for(size_t i = 0; i < sizeof(k_exports) / sizeof(k_exports[0]); i++) {
        if(!GetProcAddress(dll, k_exports[i])) {
            fprintf(stderr, "missing export %s\\n", k_exports[i]);
            FreeLibrary(dll);
            return 4;
        }
    }

    fn_attach attach = (fn_attach)GetProcAddress(dll, "ui_attach");
    fn_tick tick = (fn_tick)GetProcAddress(dll, "ui_tick");
    fn_pixels pixels = (fn_pixels)GetProcAddress(dll, "ui_pixels");
    fn_detach detach = (fn_detach)GetProcAddress(dll, "ui_detach");
    fn_enc enc_ev = (fn_enc)GetProcAddress(dll, "ui_encoder_event");
    fn_mock_load mock_load = (fn_mock_load)GetProcAddress(dll, "ui_mock_load_file");
    fn_mock_clear mock_clear = (fn_mock_clear)GetProcAddress(dll, "ui_mock_clear");

    char utf8_path[4096];
    char bad_path[4096];
    char exact_1m_path[4096];
    char over_1m_path[4096];
    if(WideCharToMultiByte(CP_UTF8, 0, argv[2], -1, utf8_path, sizeof(utf8_path), NULL, NULL) <= 0) return 5;
    if(WideCharToMultiByte(CP_UTF8, 0, argv[3], -1, bad_path, sizeof(bad_path), NULL, NULL) <= 0) return 5;
    if(WideCharToMultiByte(CP_UTF8, 0, argv[4], -1, exact_1m_path, sizeof(exact_1m_path), NULL, NULL) <= 0) return 5;
    if(WideCharToMultiByte(CP_UTF8, 0, argv[5], -1, over_1m_path, sizeof(over_1m_path), NULL, NULL) <= 0) return 5;

    /* 1. Load UTF-8/Chinese mock file before ui_attach -> ALARM, offline, -40.5C. */
    if(mock_load(utf8_path) != 0) {
        fprintf(stderr, "mock_load failed for %s\\n", utf8_path);
        return 6;
    }
    if(attach(240, 320) != 0) return 7;
    tick(33);
    int m_online = swatch_class(pixels, 24, 300);
    int m_temp = swatch_class(pixels, 48, 300);
    int m_status = swatch_class(pixels, 72, 300);
    /* No default group in mock-data UI -> encoder must return 0 (unconsumed). */
    int enc_nogrp = enc_ev(1, 0);
    detach();

    /* 2. Atomic rollback: broken JSON must fail AND preserve prior mock table. */
    if(mock_load(bad_path) == 0) return 10;
    if(attach(240, 320) != 0) return 11;
    tick(33);
    int r_online = swatch_class(pixels, 24, 300);
    int r_temp = swatch_class(pixels, 48, 300);
    int r_status = swatch_class(pixels, 72, 300);
    detach();

    /* 3. Exact 1 MiB valid JSON must succeed; 1 MiB + 1 byte must be rejected. */
    if(mock_load(exact_1m_path) != 0) return 12;
    if(mock_load(over_1m_path) == 0) return 13;

    /* 4. Clear mock -> re-attach reads defaults (online=green, temp=green, status=green). */
    mock_clear();
    if(attach(240, 320) != 0) return 8;
    tick(33);
    int d_online = swatch_class(pixels, 24, 300);
    int d_temp = swatch_class(pixels, 48, 300);
    int d_status = swatch_class(pixels, 72, 300);
    detach();

    FreeLibrary(dll);
    printf("OK exports=29 mock=%d,%d,%d rollback=%d,%d,%d enc0=%d default=%d,%d,%d\\n",
           m_online, m_temp, m_status, r_online, r_temp, r_status, enc_nogrp,
           d_online, d_temp, d_status);
    return (m_online == 1 && m_temp == 3 && m_status == 1
         && r_online == 1 && r_temp == 3 && r_status == 1
         && enc_nogrp == 0
         && d_online == 2 && d_temp == 2 && d_status == 2) ? 0 : 9;
}
`;

function compileProbe(tc, probeC, probeExe, tmpDir) {
  if (tc.kind === 'msvc') {
    const cmdFile = path.join(tmpDir, 'build-mock-probe.cmd');
    fs.writeFileSync(cmdFile, [
      '@echo off',
      `call "${tc.vcvars}" >nul || exit /b 1`,
      `cl /nologo /O2 /Fe:"${probeExe}" "${probeC}"`,
      '',
    ].join('\r\n'), 'ascii');
    const res = spawnSync('cmd.exe', ['/c', cmdFile], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `MSVC probe compile failed:\n${res.stdout}\n${res.stderr}`);
    return;
  }
  const args = ['-O2', '-municode', '-o', probeExe, probeC];
  if (tc.kind === 'gcc') args.push('-static-libgcc', '-static');
  const res = spawnSync(tc.cc, args, {
    cwd: tmpDir,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, `${tc.kind} probe compile failed:\n${res.stdout}\n${res.stderr}`);
}

function checkNoMinGwDllDeps(tc, binaries) {
  if (tc.kind !== 'gcc') return;
  const objdump = path.join(path.dirname(tc.cc), 'objdump.exe');
  if (!fs.existsSync(objdump)) return;
  for (const bin of binaries) {
    const res = spawnSync(objdump, ['-p', bin], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    assert.equal(res.status, 0, `objdump failed on ${bin}: ${res.stderr}`);
    const dlls = [...res.stdout.matchAll(/DLL Name:\s*(\S+)/gi)].map((m) => m[1]);
    const external = dlls.filter((name) => /libgcc|libwinpthread|libstdc\+\+|mingw/i.test(name));
    assert.deepEqual(external, [], `${path.basename(bin)} has external MinGW DLL deps: ${external.join(', ')}`);
  }
}

const fx = ensureFixture('mock-data');

test('runtime mock data switches UI states with zero rebuild (buildMs === 0) and exports 17 symbols', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, async (t) => {
  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);

  const outDir = path.join(fx.projectDir, '.lvglui', 'out-mock');

  // 1. Default render (no mock): defaults visible and meta.mock absent.
  const r1 = renderProject(ctx, { outDir, frames: 2 });
  assert.ok(r1.ok, `render 1 failed: ${r1.error?.stage}: ${r1.error?.message}`);
  const tree1 = JSON.parse(fs.readFileSync(r1.treePath, 'utf8'));
  assert.equal(findByName(tree1.root, 'lbl_temp')?.text, '25.0C');
  assert.equal(findByName(tree1.root, 'lbl_online')?.text, 'ONLINE');
  assert.equal(findByName(tree1.root, 'lbl_status')?.text, 'OK');
  assert.equal(Object.hasOwn(r1.meta, 'mock'), false, 'meta.mock must be omitted when no mock passed');
  const sha1 = r1.meta.png.sha256;

  // 2. Extreme boundary state via mock: MUST hit Fast Skip (buildMs === 0).
  const alarmMock = { temp: -40.5, online: false, status: 'ALARM' };
  const r2 = renderProject(ctx, { outDir, frames: 2, mock: alarmMock });
  assert.ok(r2.ok, `render 2 failed: ${r2.error?.stage}: ${r2.error?.message}`);
  assert.equal(r2.buildMs, 0, `expected Fast Skip buildMs===0, got ${r2.buildMs}`);
  const tree2 = JSON.parse(fs.readFileSync(r2.treePath, 'utf8'));
  assert.equal(findByName(tree2.root, 'lbl_temp')?.text, '-40.5C');
  assert.equal(findByName(tree2.root, 'lbl_online')?.text, 'OFFLINE');
  assert.equal(findByName(tree2.root, 'lbl_status')?.text, 'ALARM');
  assert.notEqual(r2.meta.png.sha256, sha1, 'mock data change must alter rendered PNG sha256');
  assert.deepEqual(r2.meta.mock, alarmMock);

  // 3. MCP render_ui with inline mock + expect + image-free / tree-free mode.
  const hotMock = { temp: 99.9, online: true, status: 'HOT' };
  const mcpRes = await callTool('render_ui', {
    project: fx.projectDir,
    outDir,
    frames: 2,
    mock: hotMock,
    includeImage: false,
    treeMode: 'none',
    expect: [
      { target: '@lbl_temp', text: '99.9C' },
      { target: '@lbl_online', text: 'ONLINE' },
      { target: '@lbl_status', text: 'HOT' },
    ],
  });
  assert.equal(mcpRes.isError, false, JSON.stringify(mcpRes));
  assert.equal(mcpRes.content.some((c) => c.type === 'image'), false, 'includeImage:false must omit image block');
  const mcpBody = JSON.parse(mcpRes.content.find((c) => c.type === 'text').text);
  assert.equal(Object.hasOwn(mcpBody, 'tree'), false, 'treeMode:none must omit tree field');
  assert.equal(mcpBody.meta.buildMs, 0, `expected MCP Fast Skip buildMs===0, got ${mcpBody.meta.buildMs}`);
  assert.deepEqual(mcpBody.meta.mock, hotMock);
  assert.equal(mcpBody.assertions.ok, true, JSON.stringify(mcpBody.assertions));
  assert.equal(mcpBody.assertions.passed, 3);
  assert.equal(mcpBody.assertions.failed, 0);

  // 4. Build ui.dll and exercise ui_mock_load_file (Chinese UTF-8 path) + ui_mock_clear headlessly.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-mock-probe-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const chineseMockPath = path.join(tmpDir, '场景-极端低温.json');
  fs.writeFileSync(chineseMockPath, `${JSON.stringify(alarmMock)}\n`, 'utf8');

  // Verify shot handles UTF-8 Chinese --mock-file path directly and rejects corrupt JSON.
  const shotExe = path.join(ctx.buildDir, shotExeName());
  const shotTree = path.join(tmpDir, 'shot-zh-tree.json');
  const shotRaw = path.join(tmpDir, 'shot-zh.bin');
  const cleanEnv = process.platform === 'win32'
    ? (() => {
        const sysRoot = process.env.SystemRoot || 'C:\\Windows';
        return { ...process.env, PATH: `${path.join(sysRoot, 'System32')};${sysRoot}` };
      })()
    : process.env;
  const shotOk = spawnSync(shotExe, ['--raw', shotRaw, '--frames', '2', '--tree', shotTree, '--mock-file', chineseMockPath], {
    cwd: tmpDir,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(shotOk.status, 0, `shot.exe Chinese mock-file failed:\n${shotOk.stdout}\n${shotOk.stderr}`);
  const zhTree = JSON.parse(fs.readFileSync(shotTree, 'utf8'));
  assert.equal(findByName(zhTree.root, 'lbl_temp')?.text, '-40.5C');
  assert.equal(findByName(zhTree.root, 'lbl_status')?.text, 'ALARM');

  const badMockPath = path.join(tmpDir, 'bad.json');
  fs.writeFileSync(badMockPath, '{"nested":{"x":1}}\n', 'utf8');
  const shotBad = spawnSync(shotExe, ['--raw', shotRaw, '--frames', '1', '--mock-file', badMockPath], {
    cwd: tmpDir,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.notEqual(shotBad.status, 0, 'shot.exe must exit non-zero for invalid mock JSON');
  assert.match(shotBad.stderr, /cannot load mock file/);

  if (process.platform === 'win32') {
    // Build ui.dll + preview.exe + shot.exe and check exports & MinGW deps.
    writeLvConf({ sdkconfig: ctx.sdkconfig, lvglDir: ctx.lvgl.dir, out: ctx.lvConfPath });
    const tc = findToolchain({ root: ctx.root, config: ctx.config, idf: ctx.idf, env: process.env });
    assert.ok(tc.ok, `toolchain unavailable: ${tc.problems?.join('; ')}`);
    const build = buildHost({
      ...ctx,
      toolchain: {
        kind: tc.kind, cc: tc.cc, ar: tc.ar, vcvars: tc.vcvars,
        cmake: tc.cmake, ninja: tc.ninja, version: tc.version, target: tc.target,
      },
    }, { targets: ['ui', 'preview', 'shot'] });
    assert.ok(build.ok, `buildHost failed:\n${build.stderr}`);

    const dllPath = path.join(ctx.buildDir, 'ui.dll');
    const previewExe = path.join(ctx.buildDir, 'preview.exe');
    checkNoMinGwDllDeps(tc, [dllPath, previewExe, shotExe]);

    const exact1mPath = path.join(tmpDir, 'exact-1m.json');
    const over1mPath = path.join(tmpDir, 'over-1m.json');
    const baseJson = '{"temp":10}';
    fs.writeFileSync(exact1mPath, `${baseJson}${' '.repeat(1048576 - baseJson.length)}`, 'ascii');
    fs.writeFileSync(over1mPath, `${baseJson}${' '.repeat(1048577 - baseJson.length)}`, 'ascii');

    const probeC = path.join(tmpDir, 'probe.c');
    const probeExe = path.join(tmpDir, 'probe.exe');
    fs.writeFileSync(probeC, PROBE_C, 'ascii');
    compileProbe(tc, probeC, probeExe, tmpDir);

    const probeRun = spawnSync(probeExe, [dllPath, chineseMockPath, badMockPath, exact1mPath, over1mPath], {
      cwd: tmpDir,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    assert.equal(probeRun.status, 0, `mock probe failed:\nstdout: ${probeRun.stdout}\nstderr: ${probeRun.stderr}`);
    const lastLine = String(probeRun.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).at(-1);
    assert.equal(lastLine, 'OK exports=29 mock=1,3,1 rollback=1,3,1 enc0=0 default=2,2,2');
  }

  const defExports = fs.readFileSync(path.resolve(import.meta.dirname, '../../host/ui.def'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('LIBRARY') && !line.startsWith('EXPORTS') && !line.startsWith(';'));
  assert.deepEqual(defExports, EXPECTED_EXPORTS);
});
