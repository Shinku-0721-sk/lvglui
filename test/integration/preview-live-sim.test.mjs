// Integration tests for M30a cross-DLL live bidirectional simulation helpers:
//   1. Pure C11 probe compiled and executed against host/ui_sim.c + ui_mock.c:
//      verifies ui_sim_apply_live_json (empty, set-only, push-only, combined,
//      NaN/invalid type errors, MAX_MOCK_ENTRIES limit) and
//      ui_mock_emit_drain_json (empty "[]", escaping, queue drain, truncation
//      safety with zero corrupt JSON).
//   2. Built preview.exe rejects mutually exclusive --sim-live --sim-trace
//      with non-zero exit code without opening any GUI window.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { buildHost } from '../../core/build.mjs';
import { loadContext } from '../../core/context.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const TOOL_DIR = path.resolve(import.meta.dirname, '../..');

const LIVE_PROBE_C = `#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ui_mock.h"
#include "ui_sim.h"

static uint32_t g_fake_t = 0u;
uint32_t ui_tick_get(void) { return g_fake_t; }
void ui_set_sim_hook(void (*h)(uint32_t)) { (void)h; }
void ui_advance_ms(uint32_t ms) { g_fake_t += ms; }
void ui_timers_run(void) {}
int ui_tick(uint32_t ms) { g_fake_t += ms; return 1; }
int ui_is_attached(void) { return 1; }

int main(void)
{
    ui_mock_clear();
    ui_mock_set_clock(ui_tick_get);

    /* 1. Empty drain -> "[]" */
    char buf[512];
    size_t count = 99u, dropped = 99u;
    if(ui_mock_emit_drain_json(buf, sizeof(buf), &count, &dropped) != 0) return 10;
    if(strcmp(buf, "[]") != 0 || count != 0u || dropped != 0u) return 11;

    /* 2. Bad buffer cap < 3 -> -1 */
    if(ui_mock_emit_drain_json(buf, 2u, &count, &dropped) != -1) return 12;

    /* 3. Escaping + types + queue drain */
    g_fake_t = 500u;
    if(ui_mock_emit_bool("auto_mode", 1) != 0) return 13;
    if(ui_mock_emit_int("cnt", -42) != 0) return 14;
    if(ui_mock_emit_double("gain", 1.25) != 0) return 15;
    if(ui_mock_emit_str("msg", "a\\"b\\\\c\\nd\\t\\x01") != 0) return 16;
    if(ui_mock_emit_drain_json(buf, sizeof(buf), &count, &dropped) != 0) return 17;
    if(count != 4u || dropped != 0u || ui_mock_emit_count() != 0u) return 18;
    const char *expect = "[{\\"t\\":500,\\"topic\\":\\"auto_mode\\",\\"value\\":true},"
                         "{\\"t\\":500,\\"topic\\":\\"cnt\\",\\"value\\":-42},"
                         "{\\"t\\":500,\\"topic\\":\\"gain\\",\\"value\\":1.25},"
                         "{\\"t\\":500,\\"topic\\":\\"msg\\",\\"value\\":\\"a\\\\\\"b\\\\\\\\c\\\\nd\\\\t\\\\u0001\\"}]";
    if(strcmp(buf, expect) != 0) {
        fprintf(stderr, "drain mismatch:\\n got: %s\\n exp: %s\\n", buf, expect);
        return 19;
    }

    /* 4. Small buffer truncation safety: valid JSON, remaining stays queued */
    g_fake_t = 600u;
    (void)ui_mock_emit_bool("k1", 1);
    (void)ui_mock_emit_bool("k2", 0);
    char small[40];
    int trc = ui_mock_emit_drain_json(small, sizeof(small), &count, &dropped);
    if(trc != -2 || count != 1u || ui_mock_emit_count() != 1u) {
        fprintf(stderr, "trunc fail rc=%d count=%zu rem=%zu buf=%s\\n", trc, count, ui_mock_emit_count(), small);
        return 20;
    }
    if(strcmp(small, "[{\\"t\\":600,\\"topic\\":\\"k1\\",\\"value\\":true}]") != 0) return 21;
    if(ui_mock_emit_drain_json(buf, sizeof(buf), &count, &dropped) != 0 || count != 1u) return 22;
    if(strcmp(buf, "[{\\"t\\":600,\\"topic\\":\\"k2\\",\\"value\\":false}]") != 0) return 23;

    /* 5. ui_sim_apply_live_json: empty, set-only, push-only, combined */
    if(ui_sim_apply_live_json("{}") != 0) return 30;
    if(ui_sim_apply_live_json("{\\"set\\":{\\"temp\\":23.5,\\"ok\\":true,\\"n\\":7,\\"s\\":\\"hi\\"}}") != 0) return 31;
    if(ui_mock_get_double("temp", 0.0) != 23.5) return 32;
    if(ui_mock_get_bool("ok", 0) != 1) return 33;
    if(ui_mock_get_int("n", 0) != 7) return 34;
    if(strcmp(ui_mock_get_str("s", ""), "hi") != 0) return 35;

    g_fake_t = 777u;
    if(ui_sim_apply_live_json("{\\"push\\":[{\\"topic\\":\\"alert\\",\\"value\\":\\"hot\\"}]}") != 0) return 36;
    ui_mock_msg_t msg;
    if(ui_mock_pop_msg(&msg) != 1 || msg.time_ms != 777u || strcmp(msg.topic, "alert") != 0 || strcmp(msg.s_val, "hot") != 0) return 37;

    if(ui_sim_apply_live_json("{\\"set\\":{\\"temp\\":19.0},\\"push\\":[{\\"topic\\":\\"p\\",\\"value\\":42}]}") != 0) return 38;
    if(ui_mock_get_double("temp", 0.0) != 19.0) return 39;

    /* 6. Invalid JSON / NaN / wrong types / unknown field -> negative error codes */
    if(ui_sim_apply_live_json(NULL) >= 0) return 40;
    if(ui_sim_apply_live_json("{\\"unknown\\":1}") >= 0) return 41;
    if(ui_sim_apply_live_json("{\\"set\\":{\\"x\\":NaN}}") >= 0) return 42;
    if(ui_sim_apply_live_json("{\\"set\\":{\\"x\\":null}}") >= 0) return 43;
    if(ui_sim_apply_live_json("{\\"set\\":{\\"x\\":[1]}}") >= 0) return 44;
    if(ui_sim_apply_live_json("{\\"push\\":{\\"topic\\":\\"a\\",\\"value\\":1}}") >= 0) return 45;
    if(ui_sim_apply_live_json("{\\"push\\":[{\\"topic\\":\\"a\\",\\"type\\":\\"int\\",\\"value\\":1.5}]}") >= 0) return 46;

    /* 7. MAX_MOCK_ENTRIES overflow returns -4 atomically (zero partial pollution) */
    ui_mock_clear();
    char big[4096];
    size_t pos = 0u;
    pos += (size_t)snprintf(big + pos, sizeof(big) - pos, "{\\"set\\":{");
    for(int i = 0; i < 129; i++) {
        pos += (size_t)snprintf(big + pos, sizeof(big) - pos, "%s\\"k%d\\":%d", i ? "," : "", i, i);
    }
    pos += (size_t)snprintf(big + pos, sizeof(big) - pos, "}}");
    int over_rc = ui_sim_apply_live_json(big);
    if(over_rc != -4) {
        fprintf(stderr, "expected -4 on 129 keys, got %d (%s)\\n", over_rc, ui_sim_last_error());
        return 47;
    }

    /* 7b. Table already at 127 keys -> inserting 2 new keys must fail -4 with ZERO pollution */
    ui_mock_clear();
    for(int i = 0; i < 127; i++) {
        char kn[16];
        snprintf(kn, sizeof(kn), "k%d", i);
        if(ui_mock_set_int(kn, i) != 0) return 48;
    }
    if(ui_sim_apply_live_json("{\\"set\\":{\\"k0\\":999,\\"new1\\":1,\\"new2\\":2}}") != -4) return 49;
    if(ui_mock_get_int("k0", -1) != 0 || ui_mock_has_key_silent("new1") || ui_mock_has_key_silent("new2")) {
        fprintf(stderr, "partial set pollution detected\\n");
        return 50;
    }

    /* 7c. Queue at 1023 -> push 2 msgs with a set must fail -4 with ZERO pollution */
    ui_mock_clear();
    for(int i = 0; i < 1023; i++) {
        if(ui_mock_push_int(0u, "q", i) != 0) return 51;
    }
    if(ui_sim_apply_live_json("{\\"set\\":{\\"temp\\":99.5},\\"push\\":[{\\"topic\\":\\"a\\",\\"value\\":1},{\\"topic\\":\\"b\\",\\"value\\":2}]}") != -4) return 52;
    if(ui_mock_has_key_silent("temp") || ui_mock_msg_count() != 1023 || ui_mock_msg_dropped() != 0u) {
        fprintf(stderr, "partial push pollution detected cnt=%d drop=%u\\n", ui_mock_msg_count(), (unsigned)ui_mock_msg_dropped());
        return 53;
    }

    /* 8. P2-2: reject duplicate top-level keys and duplicate push item fields */
    ui_mock_clear();
    if(ui_sim_apply_live_json("{\\"set\\":{\\"a\\":1},\\"set\\":{\\"b\\":2}}") >= 0) return 54;
    if(ui_sim_apply_live_json("{\\"push\\":[],\\"push\\":[]}") >= 0) return 55;
    if(ui_sim_apply_live_json("{\\"push\\":[{\\"topic\\":\\"t\\",\\"type\\":\\"int\\",\\"value\\":1,\\"value\\":\\"bad\\"}]}") >= 0) return 56;
    if(ui_sim_apply_live_json("{\\"push\\":[{\\"topic\\":\\"t\\",\\"topic\\":\\"u\\",\\"value\\":1}]}") >= 0) return 57;
    if(ui_sim_apply_live_json("{\\"push\\":[{\\"topic\\":\\"t\\",\\"type\\":\\"int\\",\\"type\\":\\"str\\",\\"value\\":1}]}") >= 0) return 58;

    puts("OK live-abi");
    return 0;
}
`;

function compileAndRunProbe(tc, tmpDir) {
  const probeC = path.join(tmpDir, 'live_probe.c');
  const probeExe = path.join(tmpDir, 'live_probe.exe');
  fs.writeFileSync(probeC, LIVE_PROBE_C, 'utf8');
  const sources = [
    probeC,
    path.join(TOOL_DIR, 'host', 'ui_mock.c'),
    path.join(TOOL_DIR, 'host', 'ui_sim.c'),
    path.join(TOOL_DIR, 'host', 'path_utf8.c'),
  ];
  const hostInc = path.join(TOOL_DIR, 'host');
  if (tc.kind === 'msvc') {
    const cmdFile = path.join(tmpDir, 'build-live-probe.cmd');
    fs.writeFileSync(cmdFile, [
      '@echo off',
      `call "${tc.vcvars}" >nul || exit /b 1`,
      `cl /nologo /utf-8 /std:c11 /O2 /I"${hostInc}" /Fe:"${probeExe}" ${sources.map((s) => `"${s}"`).join(' ')}`,
      '',
    ].join('\r\n'), 'ascii');
    const br = spawnSync('cmd.exe', ['/c', cmdFile], { cwd: tmpDir, encoding: 'utf8', timeout: 60000, windowsHide: true });
    assert.equal(br.status, 0, `MSVC probe compile failed:\n${br.stdout}\n${br.stderr}`);
  } else {
    const ccDir = path.dirname(tc.cc);
    const env = { ...process.env, PATH: `${ccDir}${path.delimiter}${process.env.PATH || ''}` };
    const br = spawnSync(tc.cc, ['-std=c11', '-O2', `-I${hostInc}`, '-o', probeExe, ...sources, '-lm'], {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    assert.equal(br.status, 0, `${tc.kind} probe compile failed:\n${br.stdout}\n${br.stderr}`);
  }
  const run = spawnSync(probeExe, [], { cwd: tmpDir, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(run.status, 0, `live probe failed (exit=${run.status}):\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  assert.equal(String(run.stdout).trim(), 'OK live-abi');
}

test('M30a integration: ui_sim_apply_live_json + ui_mock_emit_drain_json + preview.exe mutual exclusion', (t) => {
  const fx = ensureFixture();
  if (fx.skip) {
    t.skip(fx.skip);
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-live-abi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const tc = findToolchain({ root: fx.projectDir, env: process.env });
  assert.equal(tc.ok, true, `toolchain unavailable: ${(tc.problems ?? []).join('; ')}`);
  compileAndRunProbe(tc, tmpDir);

  if (process.platform !== 'win32') return;

  // Build preview.exe (never launched as a GUI window!) and assert mutually
  // exclusive flags exit non-zero cleanly in parse_args().
  const ctx = loadContext({ startDir: fx.projectDir, projectDir: fx.projectDir });
  assert.equal(ctx.ok, true, (ctx.problems ?? []).join('; '));
  const build = buildHost({ ...ctx, toolchain: tc }, { targets: ['ui', 'preview'], platform: 'win32' });
  assert.equal(build.ok, true, `preview build failed:\n${build.stderr}`);

  const previewExe = path.join(ctx.buildDir, 'preview.exe');
  const dummyDll = path.join(ctx.buildDir, 'ui.dll');
  const dummyCmd = path.join(ctx.buildDir, 'build.cmd');
  const conflict = spawnSync(previewExe, [
    '--dll', dummyDll,
    '--build-cmd', dummyCmd,
    '--sim-live',
    '--sim-trace', path.join(tmpDir, 'trace.json'),
  ], {
    cwd: tmpDir,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(conflict.status, 2, `expected exit 2 for --sim-live --sim-trace, got ${conflict.status}\nstderr: ${conflict.stderr}`);
  assert.match(conflict.stderr, /mutually exclusive/);

  const badDur = spawnSync(previewExe, [
    '--dll', dummyDll,
    '--build-cmd', dummyCmd,
    '--sim-live',
    '--sim-duration', '9999999',
  ], {
    cwd: tmpDir,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(badDur.status, 2, `expected exit 2 for bad --sim-duration, got ${badDur.status}`);
});
