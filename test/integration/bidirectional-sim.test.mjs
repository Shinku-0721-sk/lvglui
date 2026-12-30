// End-to-end integration test for M29a bidirectional closed-loop headless simulation:
//   LVGL screen button click -> ui_mock_emit_bool("cool_on", 1)
//     -> shot.exe --sim-live -> Node lockstep bridge -> Python/Node physics script
//     -> dynamically changes temp & status -> pushed back to LVGL screen
// Plus offline M19 scene baking + replay --verify pixel SHA-256 & emittedEvents
// determinism with Fast Skip (buildMs === 0).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { ensureFixture } from './helpers/fixture.mjs';

const CLI = path.resolve(import.meta.dirname, '../../cli/lvglui.mjs');
const repoRoot = path.resolve(import.meta.dirname, '../..');

function findPython() {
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

function findNode(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findNode(child, name);
    if (hit) return hit;
  }
  return null;
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
}

function createBidirProject(baseDir, fx) {
  const proj = path.join(baseDir, 'bidir-app');
  const appUi = path.join(proj, 'components', 'app_ui');
  const uiPort = path.join(proj, 'components', 'ui_port');
  fs.mkdirSync(path.join(appUi, 'include'), { recursive: true });
  fs.mkdirSync(path.join(appUi, 'src'), { recursive: true });
  fs.mkdirSync(path.join(uiPort, 'include'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'main'), { recursive: true });

  fs.writeFileSync(path.join(proj, 'CMakeLists.txt'),
    'cmake_minimum_required(VERSION 3.16)\nproject(bidir_app)\n', 'utf8');
  fs.writeFileSync(path.join(proj, 'main', 'app_main.c'),
    '#include "ui.h"\nvoid app_main(void) { ui_start(NULL); }\n', 'utf8');
  fs.copyFileSync(path.join(repoRoot, 'test', 'fixtures', 'sim-queue', 'sdkconfig'),
    path.join(proj, 'sdkconfig'));
  fs.writeFileSync(path.join(proj, 'lvglui.json'), JSON.stringify({
    schema: 1,
    idfPath: fx.idfDir,
    lvglDir: fx.lvglDir,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: { width: 240, height: 320, colorDepth: 16 },
    build: { dir: '.lvglui/build' },
    font: { mode: 'off' },
  }, null, 2), 'utf8');

  fs.writeFileSync(path.join(uiPort, 'CMakeLists.txt'),
    'idf_component_register(SRCS "ui_port_impl.c" INCLUDE_DIRS "include")\n', 'utf8');
  fs.writeFileSync(path.join(uiPort, 'include', 'ui_port.h'), `#pragma once
#include <stdbool.h>
double ui_port_get_temp(void);
const char * ui_port_get_status(void);
void ui_port_set_cool(bool on);
`, 'utf8');
  fs.writeFileSync(path.join(uiPort, 'ui_port_impl.c'), `#include "ui_port.h"
double ui_port_get_temp(void) { return 20.0; }
const char * ui_port_get_status(void) { return "HEAT"; }
void ui_port_set_cool(bool on) { (void)on; }
`, 'utf8');

  fs.writeFileSync(path.join(appUi, 'CMakeLists.txt'),
    'idf_component_register(SRCS "src/ui.c" "src/ui_port_stub.c" INCLUDE_DIRS "include" REQUIRES lvgl ui_port)\n', 'utf8');
  fs.writeFileSync(path.join(appUi, 'include', 'ui.h'), `#pragma once
#include "lvgl.h"
lv_obj_t * ui_start(lv_obj_t * parent);
`, 'utf8');
  fs.writeFileSync(path.join(appUi, 'src', 'ui_port_stub.c'), `#include "ui_port.h"
#ifdef LVGLUI_HOST
#include "ui_mock.h"
double ui_port_get_temp(void) { return ui_mock_get_double("temp", 20.0); }
const char * ui_port_get_status(void) { return ui_mock_get_str("status", "INIT"); }
void ui_port_set_cool(bool on) {
    (void)ui_mock_emit_bool("cool_on", on ? 1 : 0);
}
#endif
`, 'utf8');
  fs.writeFileSync(path.join(appUi, 'src', 'ui.c'), `#include <stdio.h>
#include "ui.h"
#include "ui_port.h"

static lv_obj_t * s_lbl_temp = NULL;
static lv_obj_t * s_lbl_status = NULL;
static bool s_cool = false;

static void refresh_labels(void)
{
    char buf[32];
    snprintf(buf, sizeof(buf), "%.1f", ui_port_get_temp());
    if(s_lbl_temp) lv_label_set_text(s_lbl_temp, buf);
    if(s_lbl_status) lv_label_set_text(s_lbl_status, ui_port_get_status());
}

static void timer_cb(lv_timer_t * t)
{
    LV_UNUSED(t);
    refresh_labels();
}

static void on_cool_click(lv_event_t * e)
{
    LV_UNUSED(e);
    s_cool = !s_cool;
    ui_port_set_cool(s_cool);
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    lv_obj_t * root = lv_obj_create(parent);
    lv_obj_set_size(root, 240, 320);
    lv_obj_set_style_bg_color(root, lv_color_hex(0x101820), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);

    s_lbl_temp = lv_label_create(root);
    lv_obj_set_pos(s_lbl_temp, 20, 30);
    lv_obj_set_style_text_color(s_lbl_temp, lv_color_hex(0xFFFFFF), 0);
    lv_obj_set_name(s_lbl_temp, "lbl_temp");

    s_lbl_status = lv_label_create(root);
    lv_obj_set_pos(s_lbl_status, 20, 70);
    lv_obj_set_style_text_color(s_lbl_status, lv_color_hex(0x4FD1C5), 0);
    lv_obj_set_name(s_lbl_status, "lbl_status");

    lv_obj_t * btn = lv_button_create(root);
    lv_obj_set_size(btn, 120, 44);
    lv_obj_set_pos(btn, 60, 140);
    lv_obj_set_name(btn, "btn_cool");
    lv_obj_t * bl = lv_label_create(btn);
    lv_label_set_text(bl, "COOL");
    lv_obj_center(bl);
    lv_obj_add_event_cb(btn, on_cool_click, LV_EVENT_CLICKED, NULL);

    refresh_labels();
    lv_timer_create(timer_cb, 50, NULL);
    return root;
}
`, 'utf8');
  return proj;
}

test('M29a: bidirectional closed-loop render (Python + Node + M19 offline replay --verify)', async (t) => {
  const fixture = ensureFixture('mock-data');
  if (fixture.skip) {
    t.skip(fixture.skip);
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bidir-int-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const proj = createBidirProject(tmp, fixture);

  // Node active closed-loop physics simulator.
  const simNode = path.join(tmp, 'physics.mjs');
  fs.writeFileSync(simNode, `
const { send, wait, lastEvents, durationMs } = await import(process.env.LVGLUI_SDK_NODE_URL);
let temp = 20.0;
let cool = false;
let t = 0;
const step = 100;
while (t < durationMs()) {
  temp = cool ? temp - 3.0 : temp + 2.0;
  send({ temp: Number(temp.toFixed(1)), status: cool ? 'COOLING' : 'HEATING' });
  const cont = await wait(step);
  for (const ev of lastEvents()) {
    if (ev.topic === 'cool_on') cool = Boolean(ev.value);
  }
  t += step;
  if (!cont) break;
}
`, 'utf8');

  // Node passive tick closed-loop simulator.
  const simNodeTick = path.join(tmp, 'physics_tick.mjs');
  fs.writeFileSync(simNodeTick, `
const { runTick } = await import(process.env.LVGLUI_SDK_NODE_URL);
let temp = 20.0;
let cool = false;
await runTick((t, dt, events) => {
  for (const ev of events) {
    if (ev.topic === 'cool_on') cool = Boolean(ev.value);
  }
  temp = cool ? temp - 3.0 : temp + 2.0;
  return { set: { temp: Number(temp.toFixed(1)), status: cool ? 'COOLING' : 'HEATING' } };
}, { interval: 100 });
`, 'utf8');

  // 1. Baseline without clicking cooling button: temperature rises.
  const baseOut = path.join(tmp, 'out-base');
  const baseRun = runCli([
    'render', '--project', proj, '--out', baseOut,
    '--sim', `"${process.execPath}" "${simNode}"`,
    '--sim-duration', '1000', '--tick-ms', '16', '--strict-sim', '--json',
  ], repoRoot);
  assert.equal(baseRun.status, 0, `base failed:\n${baseRun.stdout}\n${baseRun.stderr}`);
  const baseJson = JSON.parse(baseRun.stdout);
  assert.equal(baseJson.ok, true);
  assert.equal(baseJson.sim.mode, 'live');
  assert.equal(baseJson.sim.emittedCount, 0);
  const baseMeta = JSON.parse(fs.readFileSync(path.join(baseOut, 'meta.json'), 'utf8'));
  const baseTree = JSON.parse(fs.readFileSync(path.join(baseOut, 'tree.json'), 'utf8'));
  const baseTemp = Number(findNode(baseTree.root, 'lbl_temp').text);
  const baseStatus = findNode(baseTree.root, 'lbl_status').text;
  assert.equal(baseStatus, 'HEATING');
  assert.ok(baseTemp > 35, `expected rising baseline temp > 35, got ${baseTemp}`);
  assert.equal(baseMeta.sim.mode, 'live');

  // 2. Closed-loop click with Node active script + save scene for M19 replay.
  const nodeOut = path.join(tmp, 'out-node');
  const nodeRun = runCli([
    'render', '--project', proj, '--out', nodeOut,
    '--sim', `"${process.execPath}" "${simNode}"`,
    '--sim-duration', '1000', '--tick-ms', '16', '--strict-sim',
    '--gesture', 'wait:200ms',
    '--gesture', 'tap:@btn_cool',
    '--gesture', 'wait:400ms',
    '--save', 'bidir-golden',
    '--json',
  ], repoRoot);
  assert.equal(nodeRun.status, 0, `node bidir failed:\n${nodeRun.stdout}\n${nodeRun.stderr}`);
  const nodeJson = JSON.parse(nodeRun.stdout);
  assert.equal(nodeJson.ok, true);
  assert.equal(nodeJson.sim.mode, 'live');
  assert.ok(nodeJson.sim.emittedCount >= 1, 'expected emitted cool_on event');
  assert.equal(nodeJson.sim.emittedDropped, 0);
  assert.deepEqual(nodeJson.sim.emittedTopics, ['cool_on']);
  assert.deepEqual(nodeJson.sim.coverage.emittedTopics, ['cool_on']);
  assert.equal(nodeJson.sim.emittedEvents[0].topic, 'cool_on');
  assert.equal(nodeJson.sim.emittedEvents[0].value, true);
  assert.ok(Number.isSafeInteger(nodeJson.sim.emittedEvents[0].t) && nodeJson.sim.emittedEvents[0].t > 0);
  assert.equal(nodeJson.buildMs, 0, 'Fast Skip must hit after initial build');

  const nodeTree = JSON.parse(fs.readFileSync(path.join(nodeOut, 'tree.json'), 'utf8'));
  const nodeTemp = Number(findNode(nodeTree.root, 'lbl_temp').text);
  const nodeStatus = findNode(nodeTree.root, 'lbl_status').text;
  assert.equal(nodeStatus, 'COOLING');
  assert.ok(nodeTemp < baseTemp - 10, `expected cooled temp << ${baseTemp}, got ${nodeTemp}`);

  // 3. Offline M19 replay --verify reproduces exact pixels, tree, and emittedEvents with Fast Skip!
  const replayOut = path.join(tmp, 'out-replay');
  const replayRun = runCli([
    'replay', 'bidir-golden', '--project', proj, '--out', replayOut, '--verify', '--json',
  ], repoRoot);
  assert.equal(replayRun.status, 0, `replay failed:\n${replayRun.stdout}\n${replayRun.stderr}`);
  const replayJson = JSON.parse(replayRun.stdout);
  assert.equal(replayJson.ok, true);
  assert.equal(replayJson.verifyOk, true);
  assert.equal(replayJson.replay.pixelMatch, true);
  assert.equal(replayJson.replay.virtualTimeMatch, true);
  assert.equal(replayJson.buildMs, 0, 'offline replay must hit Fast Skip (buildMs === 0)');
  const replayMeta = JSON.parse(fs.readFileSync(path.join(replayOut, 'meta.json'), 'utf8'));
  assert.equal(replayMeta.sim.mode, 'trace');
  assert.equal(replayMeta.sim.emittedCount, nodeJson.sim.emittedCount);
  assert.deepEqual(replayMeta.sim.emittedTopics, ['cool_on']);
  assert.deepEqual(replayMeta.sim.emittedEvents, nodeJson.sim.emittedEvents);

  // 4. Node passive runTick closed-loop click + CLI text mode [sim-emit] summary.
  const tickOut = path.join(tmp, 'out-tick');
  const tickRun = runCli([
    'render', '--project', proj, '--out', tickOut,
    '--sim', `"${process.execPath}" "${simNodeTick}"`,
    '--sim-duration', '1000', '--tick-ms', '16',
    '--gesture', 'wait:200ms',
    '--gesture', 'tap:@btn_cool',
    '--gesture', 'wait:400ms',
  ], repoRoot);
  assert.equal(tickRun.status, 0, `tick bidir failed:\n${tickRun.stdout}\n${tickRun.stderr}`);
  assert.match(tickRun.stdout, /mode=live/);
  assert.match(tickRun.stdout, /\[sim-emit\] 1 event: cool_on@\d+ms/);
  const tickTree = JSON.parse(fs.readFileSync(path.join(tickOut, 'tree.json'), 'utf8'));
  assert.equal(findNode(tickTree.root, 'lbl_status').text, 'COOLING');

  // 5. Python closed-loop physics simulator.
  const python = findPython();
  if (python) {
    const simPy = path.join(tmp, 'physics.py');
    fs.writeFileSync(simPy, `
from lvglui_sim import send, wait, last_events, duration_ms
temp = 20.0
cool = False
t = 0
step = 100
while t < duration_ms():
    temp = temp - 3.0 if cool else temp + 2.0
    send(temp=round(temp, 1), status="COOLING" if cool else "HEATING")
    cont = wait(step)
    for ev in last_events():
        if ev.get("topic") == "cool_on":
            cool = bool(ev.get("value"))
    t += step
    if not cont:
        break
`, 'utf8');
    const pyOut = path.join(tmp, 'out-py');
    const pyRun = runCli([
      'render', '--project', proj, '--out', pyOut,
      '--sim', `${python} -u "${simPy}"`,
      '--sim-duration', '1000', '--tick-ms', '16', '--strict-sim',
      '--gesture', 'wait:200ms',
      '--gesture', 'tap:@btn_cool',
      '--gesture', 'wait:400ms',
      '--json',
    ], repoRoot);
    assert.equal(pyRun.status, 0, `python bidir failed:\n${pyRun.stdout}\n${pyRun.stderr}`);
    const pyJson = JSON.parse(pyRun.stdout);
    assert.equal(pyJson.ok, true);
    assert.equal(pyJson.sim.mode, 'live');
    assert.equal(pyJson.sim.emittedCount, 1);
    assert.deepEqual(pyJson.sim.emittedTopics, ['cool_on']);
    assert.equal(pyJson.buildMs, 0);
    const pyTree = JSON.parse(fs.readFileSync(path.join(pyOut, 'tree.json'), 'utf8'));
    assert.equal(findNode(pyTree.root, 'lbl_status').text, 'COOLING');
    assert.ok(Number(findNode(pyTree.root, 'lbl_temp').text) < baseTemp - 10);
  } else if (process.env.LVGLUI_TEST_REQUIRE === '1') {
    assert.fail('LVGLUI_TEST_REQUIRE=1 requires Python 3 for bidirectional sim integration test');
  }
});

test('M29c regressions: P0-1/P0-2/P0-3/P1-2/P2-1 live vs offline determinism and failure handling', async (t) => {
  const fixture = ensureFixture('mock-data');
  if (fixture.skip) {
    t.skip(fixture.skip);
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-m29c-int-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const proj = createBidirProject(tmp, fixture);

  // P0-1a: passive runTick(interval=100, durationMs=500) + --save + offline replay --verify.
  const tick500 = path.join(tmp, 'tick500.mjs');
  fs.writeFileSync(tick500, `
const { runTick } = await import(process.env.LVGLUI_SDK_NODE_URL);
await runTick((t) => ({
  set: { temp: Number((20 + t / 100).toFixed(1)), status: 'T' + t },
}), { interval: 100 });
`, 'utf8');
  const p01aOut = path.join(tmp, 'p01a-live');
  const p01aLive = runCli([
    'render', '--project', proj, '--out', p01aOut,
    '--sim', `"${process.execPath}" "${tick500}"`,
    '--sim-duration', '500', '--tick-ms', '16',
    '--save', 'tick500-golden', '--json',
  ], repoRoot);
  assert.equal(p01aLive.status, 0, `p01a live failed:\n${p01aLive.stdout}\n${p01aLive.stderr}`);
  const p01aTree = JSON.parse(fs.readFileSync(path.join(p01aOut, 'tree.json'), 'utf8'));
  assert.equal(findNode(p01aTree.root, 'lbl_status').text, 'T500');
  const p01aReplayOut = path.join(tmp, 'p01a-replay');
  const p01aReplay = runCli([
    'replay', 'tick500-golden', '--project', proj, '--out', p01aReplayOut, '--verify', '--json',
  ], repoRoot);
  assert.equal(p01aReplay.status, 0, `p01a replay failed:\n${p01aReplay.stdout}\n${p01aReplay.stderr}`);
  const p01aReplayJson = JSON.parse(p01aReplay.stdout);
  assert.equal(p01aReplayJson.verifyOk, true);
  assert.equal(p01aReplayJson.replay.pixelMatch, true);
  assert.equal(p01aReplayJson.replay.virtualTimeMatch, true);

  // P0-2: longpress 500ms + wait(100) + tap + --save does not skip lockstep, crash --save, or break replay.
  const lpSim = path.join(tmp, 'lp-sim.mjs');
  fs.writeFileSync(lpSim, `
const { send, wait, durationMs } = await import(process.env.LVGLUI_SDK_NODE_URL);
let t = 0;
while (t <= durationMs()) {
  send({ temp: Number((20 + t / 100).toFixed(1)), status: 'S' + t });
  const cont = await wait(100);
  if (!cont) break;
  t += 100;
}
`, 'utf8');
  const p02Out = path.join(tmp, 'p02-live');
  const p02Live = runCli([
    'render', '--project', proj, '--out', p02Out,
    '--sim', `"${process.execPath}" "${lpSim}"`,
    '--sim-duration', '500', '--tick-ms', '16',
    '--gesture', 'longpress:@btn_cool,500ms,0ms',
    '--gesture', 'tap:@btn_cool,0ms',
    '--save', 'overshoot-golden', '--json',
  ], repoRoot);
  assert.equal(p02Live.status, 0, `p02 live failed:\n${p02Live.stdout}\n${p02Live.stderr}`);
  const p02Json = JSON.parse(p02Live.stdout);
  assert.equal(p02Json.ok, true);
  assert.ok(p02Json.savedAs || p02Json.savedScene, 'expected --save to succeed');
  const p02ReplayOut = path.join(tmp, 'p02-replay');
  const p02Replay = runCli([
    'replay', 'overshoot-golden', '--project', proj, '--out', p02ReplayOut, '--verify', '--json',
  ], repoRoot);
  assert.equal(p02Replay.status, 0, `p02 replay failed:\n${p02Replay.stdout}\n${p02Replay.stderr}`);
  const p02ReplayJson = JSON.parse(p02Replay.stdout);
  assert.equal(p02ReplayJson.verifyOk, true);
  assert.equal(p02ReplayJson.replay.pixelMatch, true);
  assert.equal(p02ReplayJson.replay.virtualTimeMatch, true);

  // P2-1: replay text mode prints [sim-emit] summary line.
  const p21Text = runCli([
    'replay', 'overshoot-golden', '--project', proj, '--out', path.join(tmp, 'p21-replay'),
  ], repoRoot);
  assert.equal(p21Text.status, 0, `p21 replay text failed:\n${p21Text.stdout}\n${p21Text.stderr}`);
  assert.match(p21Text.stdout, /\[sim-emit\] \d+ event/);

  // P1-2: --sim + missing tap + --save-on-fail writes failure scene; --scroll reports stage 'scroll'.
  const p12Tap = runCli([
    'render', '--project', proj, '--out', path.join(tmp, 'p12-tap'),
    '--sim', `"${process.execPath}" "${lpSim}"`,
    '--sim-duration', '500', '--tick-ms', '16',
    '--gesture', 'tap:@does_not_exist',
    '--save-on-fail', 'fail-capture', '--json',
  ], repoRoot);
  assert.notEqual(p12Tap.status, 0);
  const p12TapJson = JSON.parse(p12Tap.stdout);
  assert.equal(p12TapJson.ok, false);
  assert.ok(p12TapJson.savedScene || p12TapJson.savedAs, `expected savedScene on fail: ${p12Tap.stdout}`);

  const p12Scroll = runCli([
    'render', '--project', proj, '--out', path.join(tmp, 'p12-scroll'),
    '--sim', `"${process.execPath}" "${lpSim}"`,
    '--sim-duration', '500', '--tick-ms', '16',
    '--scroll', 'nonexistent=100', '--json',
  ], repoRoot);
  assert.notEqual(p12Scroll.status, 0);
  const p12ScrollJson = JSON.parse(p12Scroll.stdout);
  assert.equal(p12ScrollJson.ok, false);
  assert.equal(p12ScrollJson.error?.stage, 'scroll');

  // P0-1b / P0-1c / P0-3: ui_start() reads t=0 once, no-newline printf, and t==400 boundary click emit.
  const edgeProj = createBidirProject(path.join(tmp, 'edge'), fixture);
  fs.writeFileSync(path.join(edgeProj, 'components', 'app_ui', 'src', 'ui_port_stub.c'), `#include "ui_port.h"
#ifdef LVGLUI_HOST
#include "ui_mock.h"
double ui_port_get_temp(void) { return ui_mock_get_double("temp", 20.0); }
const char * ui_port_get_status(void) { return ui_mock_get_str("status", "FALLBACK"); }
void ui_port_set_cool(bool on) {
    (void)on;
    (void)ui_mock_emit_str("clicked_with", ui_mock_get_str("status", "FALLBACK"));
}
#endif
`, 'utf8');
  fs.writeFileSync(path.join(edgeProj, 'components', 'app_ui', 'src', 'ui.c'), `#include <stdio.h>
#include "ui.h"
#include "ui_port.h"

static void on_btn_click(lv_event_t * e)
{
    LV_UNUSED(e);
    ui_port_set_cool(true);
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    /* P0-3: no trailing newline must not glue onto LVGLUI_LIVE_RES prefix. */
    printf("ui_init_no_newline");
    lv_obj_t * root = lv_obj_create(parent);
    lv_obj_set_size(root, 240, 320);
    lv_obj_t * lbl = lv_label_create(root);
    lv_obj_set_name(lbl, "lbl_status");
    lv_label_set_text(lbl, ui_port_get_status());
    lv_obj_t * btn = lv_button_create(root);
    lv_obj_set_size(btn, 120, 44);
    lv_obj_set_pos(btn, 60, 140);
    lv_obj_set_name(btn, "btn_cool");
    lv_obj_add_event_cb(btn, on_btn_click, LV_EVENT_CLICKED, NULL);
    return root;
}
`, 'utf8');

  const edgeSim = path.join(tmp, 'edge-sim.mjs');
  fs.writeFileSync(edgeSim, `
const { send, wait, durationMs } = await import(process.env.LVGLUI_SDK_NODE_URL);
let t = 0;
while (t <= durationMs()) {
  send({ status: 'T' + t });
  const cont = await wait(100);
  if (!cont) break;
  t += 100;
}
`, 'utf8');
  const edgeOut = path.join(tmp, 'edge-live');
  const edgeLive = runCli([
    'render', '--project', edgeProj, '--out', edgeOut,
    '--sim', `"${process.execPath}" "${edgeSim}"`,
    '--sim-duration', '500', '--tick-ms', '16', '--frames', '12',
    '--gesture', 'wait:208ms',
    '--gesture', 'tap:@btn_cool,0ms',
    '--save', 'edge-golden', '--json',
  ], repoRoot);
  assert.equal(edgeLive.status, 0, `edge live failed:\n${edgeLive.stdout}\n${edgeLive.stderr}`);
  const edgeJson = JSON.parse(edgeLive.stdout);
  assert.equal(edgeJson.ok, true);
  const edgeTree = JSON.parse(fs.readFileSync(path.join(edgeOut, 'tree.json'), 'utf8'));
  assert.equal(findNode(edgeTree.root, 'lbl_status').text, 'T0');
  assert.deepEqual(edgeJson.sim.emittedEvents, [{ t: 400, topic: 'clicked_with', value: 'T400' }]);

  const edgeReplayOut = path.join(tmp, 'edge-replay');
  const edgeReplay = runCli([
    'replay', 'edge-golden', '--project', edgeProj, '--out', edgeReplayOut, '--verify', '--json',
  ], repoRoot);
  assert.equal(edgeReplay.status, 0, `edge replay failed:\n${edgeReplay.stdout}\n${edgeReplay.stderr}`);
  const edgeReplayJson = JSON.parse(edgeReplay.stdout);
  assert.equal(edgeReplayJson.verifyOk, true);
  assert.equal(edgeReplayJson.replay.pixelMatch, true);
  const edgeReplayMeta = JSON.parse(fs.readFileSync(path.join(edgeReplayOut, 'meta.json'), 'utf8'));
  assert.deepEqual(edgeReplayMeta.sim.emittedEvents, [{ t: 400, topic: 'clicked_with', value: 'T400' }]);
});
