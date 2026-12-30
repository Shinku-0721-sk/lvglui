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
const { send, wait, durationMs } = await import(process.env.LVGLUI_SDK_NODE_URL);
let temp = 20.0;
let cool = false;
let t = 0;
const step = 100;
while (t < durationMs()) {
  temp = cool ? temp - 3.0 : temp + 2.0;
  send({ temp: Number(temp.toFixed(1)), status: cool ? 'COOLING' : 'HEATING' });
  const events = await wait(step);
  for (const ev of events) {
    if (ev.topic === 'cool_on') cool = Boolean(ev.value);
  }
  t += step;
}
`, 'utf8');

  // Node passive tick closed-loop simulator.
  const simNodeTick = path.join(tmp, 'physics_tick.mjs');
  fs.writeFileSync(simNodeTick, `
const { runTick } = await import(process.env.LVGLUI_SDK_NODE_URL);
let temp = 20.0;
let cool = false;
await runTick((t, events) => {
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
from lvglui_sim import send, wait, duration_ms
temp = 20.0
cool = False
t = 0
step = 100
while t < duration_ms():
    temp = temp - 3.0 if cool else temp + 2.0
    send(temp=round(temp, 1), status="COOLING" if cool else "HEATING")
    for ev in wait(step):
        if ev.get("topic") == "cool_on":
            cool = bool(ev.get("value"))
    t += step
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
