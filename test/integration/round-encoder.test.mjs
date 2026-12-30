// Headless integration test for round-screen mask, round-clip diagnostics,
// keypad/encoder gestures (shot.exe) and exported ui_key_event/ui_encoder_event
// symbols (ui.dll, zero GUI windows).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

import { loadContext } from '../../core/context.mjs';
import { renderProject } from '../../core/render.mjs';
import { buildHost } from '../../core/build.mjs';
import { writeLvConf } from '../../core/kconfig.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { evaluateExpectations } from '../../core/stepdiff.mjs';
import { callTool } from '../../cli/lvglui-mcp.mjs';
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

// Minimal RGB8 PNG decoder for verifying masked corner/center pixels.
function decodeRgbPng(buf) {
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcStart + x];
      const a = x >= 3 ? pixels[dstStart + x - 3] : 0;
      const b = y > 0 ? pixels[dstStart - stride + x] : 0;
      const c = (x >= 3 && y > 0) ? pixels[dstStart - stride + x - 3] : 0;
      if (filter === 0) pixels[dstStart + x] = val;
      else if (filter === 1) pixels[dstStart + x] = (val + a) & 0xff;
      else if (filter === 2) pixels[dstStart + x] = (val + b) & 0xff;
      else if (filter === 3) pixels[dstStart + x] = (val + ((a + b) >> 1)) & 0xff;
      else pixels[dstStart + x] = (val + paeth(a, b, c)) & 0xff;
    }
  }
  return {
    width,
    height,
    at(x, y) {
      const i = (y * width + x) * 3;
      return [pixels[i], pixels[i + 1], pixels[i + 2]];
    },
  };
}

const PROBE_C = `#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>

typedef int (*fn_attach)(int, int);
typedef int (*fn_tick)(uint32_t);
typedef const void *(*fn_pixels)(int *, int *, uint32_t *);
typedef void (*fn_detach)(void);
typedef int (*fn_key)(uint32_t, int);
typedef int (*fn_enc)(int, int);

/* Returns 0=blue(idle), 1=red(one), 2=green(two), 3=yellow(one-long), -1=other */
static int read_swatch(fn_pixels pixels)
{
    int w = 0, h = 0;
    uint32_t ver = 0;
    const uint16_t *fb = (const uint16_t *)pixels(&w, &h, &ver);
    if(!fb) return -1;
    uint16_t p = fb[176 * w + 120];
    int r = (p >> 11) & 0x1F;
    int g = (p >> 5) & 0x3F;
    int b = p & 0x1F;
    if(r < 5 && g < 5 && b > 20) return 0;
    if(r > 20 && g < 5 && b < 5) return 1;
    if(r < 5 && g > 45 && b < 5) return 2;
    if(r > 20 && g > 45 && b < 5) return 3;
    return -1;
}

int wmain(int argc, wchar_t **argv)
{
    if(argc < 2) return 2;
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
    fn_key key_ev = (fn_key)GetProcAddress(dll, "ui_key_event");
    fn_enc enc_ev = (fn_enc)GetProcAddress(dll, "ui_encoder_event");

    if(key_ev(9, 1) >= 0 || enc_ev(1, 0) >= 0) return 5;
    if(attach(240, 240) != 0) return 6;
    for(int i = 0; i < 4; i++) tick(33);
    int s0 = read_swatch(pixels);

    /* Encoder +1 focuses btn_two, press clicks it -> green (2). */
    if(enc_ev(1, 0) != 1) return 7;
    tick(16);
    if(enc_ev(0, 1) != 1) return 8;
    tick(33);
    if(enc_ev(0, 0) != 1) return 9;
    tick(33);
    int s1 = read_swatch(pixels);

    /* Keypad NEXT wraps back to btn_one, ENTER clicks it -> red (1). */
    if(key_ev(9, 1) != 0 || key_ev(9, 0) != 0) return 10;
    tick(33);
    if(key_ev(10, 1) != 0) return 11;
    tick(33);
    if(key_ev(10, 0) != 0) return 12;
    tick(33);
    int s2 = read_swatch(pixels);

    /* Encoder long press on btn_one -> yellow (3). */
    if(enc_ev(0, 1) != 1) return 13;
    for(int elapsed = 0; elapsed < 660; elapsed += 33) tick(33);
    if(enc_ev(0, 0) != 1) return 14;
    tick(33);
    int s3 = read_swatch(pixels);

    detach();
    FreeLibrary(dll);
    printf("OK exports=29 s0=%d s1=%d s2=%d s3=%d\\n", s0, s1, s2, s3);
    return (s0 == 0 && s1 == 2 && s2 == 1 && s3 == 3) ? 0 : 15;
}
`;

function compileProbe(tc, probeC, probeExe, tmpDir) {
  if (tc.kind === 'msvc') {
    const cmdFile = path.join(tmpDir, 'build-round-probe.cmd');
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

const fx = ensureFixture('round-encoder');

test('round screen mask, round-clip diagnostics, keypad/encoder gestures and ui.dll ABI', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, async (t) => {
  // Override fixture display config to 240x240 (ensureFixture defaults to 240x320).
  const cfgPath = path.join(fx.projectDir, 'lvglui.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.display = { width: 240, height: 240, colorDepth: 16 };
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);
  assert.equal(ctx.display.width, 240);
  assert.equal(ctx.display.height, 240);
  assert.equal(ctx.display.shape, 'rect');

  // 1. Render with shape:'round' + gesture combo enc:+1 -> enc:press -> key:next -> key:enter -> enc:longpress.
  const outDir = path.join(fx.projectDir, '.lvglui', 'out-round');
  const rendered = renderProject(ctx, {
    outDir,
    frames: 4,
    shape: 'round',
    gestures: [
      { type: 'enc', action: 'turn', steps: 1, waitMs: 100 },
      { type: 'enc', action: 'press', waitMs: 150 },
      { type: 'key', key: 'next', waitMs: 100 },
      { type: 'key', key: 'enter', waitMs: 150 },
      { type: 'enc', action: 'longpress', holdMs: 600, waitMs: 150 },
    ],
  });
  assert.ok(rendered.ok, `renderProject failed: ${rendered.error?.stage}: ${rendered.error?.message}`);
  assert.equal(rendered.meta.display.shape, 'round');

  // Verify round-clip warning hits ONLY the corner label, never the centered buttons.
  const roundWarnings = rendered.diagnostics.warnings.filter((w) => w.startsWith('[round-clip]'));
  assert.equal(roundWarnings.length, 1, JSON.stringify(roundWarnings));
  assert.match(roundWarnings[0], /@lbl_corner/);
  assert.doesNotMatch(roundWarnings[0], /btn_one|btn_two|lbl_status/);

  // Verify circular bezel mask on shot.png: corners are pure #000000, center is non-black.
  const img = decodeRgbPng(fs.readFileSync(rendered.pngPath));
  assert.equal(img.width, 240);
  assert.equal(img.height, 240);
  for (const [cx, cy] of [[0, 0], [239, 0], [0, 239], [239, 239]]) {
    assert.deepEqual(img.at(cx, cy), [0, 0, 0], `corner (${cx},${cy}) must be masked pure black`);
  }
  const centerPx = img.at(120, 120);
  assert.ok(centerPx[0] + centerPx[1] + centerPx[2] > 0, `center pixel must be non-black, got ${centerPx}`);

  // Verify step-by-step expectations for enc:+1 -> enc:press, key:next -> key:enter, enc:longpress.
  const stepTrees = rendered.interaction.steps.map((s) => JSON.parse(fs.readFileSync(path.join(outDir, s.tree), 'utf8')));
  const finalTree = JSON.parse(fs.readFileSync(rendered.treePath, 'utf8'));
  const assertions = evaluateExpectations([
    { step: 2, target: '@lbl_status', text: 'two', shaChanged: true },
    { step: 4, target: '@lbl_status', text: 'one', shaChanged: true },
    { step: 5, target: '@lbl_status', text: 'one-long', shaChanged: true },
  ], {
    finalTree,
    stepTrees,
    stepDiffs: rendered.interaction.stepDiffs,
  });
  assert.equal(assertions.ok, true, JSON.stringify(assertions));

  // Verify MCP image-free/tree-free round render still emits round-clip warnings.
  const mcpRes = await callTool('render_ui', {
    project: fx.projectDir,
    shape: 'round',
    includeImage: false,
    treeMode: 'none',
    rebuild: false,
  });
  assert.equal(mcpRes.isError, false, JSON.stringify(mcpRes));
  const mcpBody = JSON.parse(mcpRes.content.find((c) => c.type === 'text').text);
  assert.equal(mcpBody.meta.display.shape, 'round');
  assert.ok(mcpBody.diagnostics.warnings.some((w) => w.startsWith('[round-clip]') && w.includes('@lbl_corner')));

  if (process.platform === 'win32') {
    // 2. Build ui.dll and exercise exported ui_key_event / ui_encoder_event headlessly.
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
    const shotExe = path.join(ctx.buildDir, 'shot.exe');
    checkNoMinGwDllDeps(tc, [dllPath, previewExe, shotExe]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-round-probe-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const probeC = path.join(tmpDir, 'probe.c');
    const probeExe = path.join(tmpDir, 'probe.exe');
    fs.writeFileSync(probeC, PROBE_C, 'ascii');
    compileProbe(tc, probeC, probeExe, tmpDir);

    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const cleanEnv = { ...process.env, PATH: `${path.join(sysRoot, 'System32')};${sysRoot}` };
    const probeRun = spawnSync(probeExe, [dllPath], {
      cwd: tmpDir,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    assert.equal(probeRun.status, 0, `round probe failed:\nstdout: ${probeRun.stdout}\nstderr: ${probeRun.stderr}`);
    const lastLine = String(probeRun.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).at(-1);
    assert.match(lastLine, /^OK exports=29 s0=0 s1=2 s2=1 s3=3$/);
  }

  const defExports = fs.readFileSync(path.resolve(import.meta.dirname, '../../host/ui.def'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('LIBRARY') && !line.startsWith('EXPORTS') && !line.startsWith(';'));
  assert.deepEqual(defExports, EXPECTED_EXPORTS);
});
