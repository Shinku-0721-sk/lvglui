// End-to-end unit tests for core/preview-sim-bridge.mjs using a headless
// Node mock pretending to be `preview.exe --sim-live` (zero GUI windows).
// Covers:
//   - Python thin SDK active (while wait()) & passive (run_tick) closed-loop
//   - Node thin SDK active (while await wait()) & passive (runTick) closed-loop
//   - UI printf without trailing newline glued before \nLVGLUI_PREVIEW_REQ
//   - restart kills old simulator PID and spawns a fresh simulator from t=0
//   - script crash sends sim_error WITHOUT killing preview, restart recovers
//   - mock window exit tears down bridge and simulator with zero zombie PIDs
//   - stopPreview() cleans up both pid and bridgePid

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import { stopPreview, previewPidPath } from '../../core/preview.mjs';

const TOOL_DIR = path.resolve(import.meta.dirname, '../..');
const BRIDGE_SCRIPT = path.join(TOOL_DIR, 'core', 'preview-sim-bridge.mjs');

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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

async function waitForExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

// Writes a tiny mock preview.exe script that reads JSON lines from stdin and
// follows a scripted sequence driven by an IPC/result file.
function writeMockPreview(dir, filename, scenarioCode) {
  const file = path.join(dir, filename);
  const src = `
import fs from 'node:fs';
import readline from 'node:readline';

const resultPath = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const queue = [];
const waiters = [];
let closed = false;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const obj = JSON.parse(trimmed);
  const w = waiters.shift();
  if (w) w(obj);
  else queue.push(obj);
});
rl.on('close', () => {
  closed = true;
  while (waiters.length) waiters.shift()(null);
});

const nextCmd = () => {
  if (queue.length) return Promise.resolve(queue.shift());
  if (closed) return Promise.resolve(null);
  return new Promise((resolve) => waiters.push(resolve));
};

const sendReq = (obj, glue = '') => {
  if (glue) process.stdout.write(glue);
  process.stdout.write('\\nLVGLUI_PREVIEW_REQ ' + JSON.stringify(obj) + '\\n');
};

const finish = (data) => {
  fs.writeFileSync(resultPath, JSON.stringify(data), 'utf8');
  rl.close();
  process.exit(0);
};

${scenarioCode}
`;
  fs.writeFileSync(file, src, 'utf8');
  return file;
}

async function runBridgeScenario(t, { mockFile, simCommand, simDurationMs = 1000, tickMs = 33, simTimeoutMs = 5000 }) {
  const dir = path.dirname(mockFile);
  const resultPath = path.join(dir, `res-${Math.random().toString(16).slice(2)}.json`);
  const configPath = path.join(os.tmpdir(), `lvglui-preview-bridge-${process.pid}-${Math.random().toString(16).slice(2, 14)}.json`);
  const handshakePath = path.join(os.tmpdir(), `lvglui-preview-bridge-${process.pid}-${Math.random().toString(16).slice(2, 14)}.json`);
  t.after(() => {
    fs.rmSync(configPath, { force: true });
    fs.rmSync(handshakePath, { force: true });
  });

  const cfg = {
    previewExe: process.execPath,
    previewArgs: [mockFile, resultPath],
    previewCwd: dir,
    simCommand,
    simDurationMs,
    tickMs,
    simTimeoutMs,
    seed: 7,
    simCwd: dir,
    handshakePath,
    configPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg), 'utf8');

  const bridge = spawn(process.execPath, [BRIDGE_SCRIPT, '--config', configPath], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  bridge.stderr.setEncoding('utf8');
  bridge.stderr.on('data', (c) => { stderr += c; });

  const exitPromise = new Promise((resolve) => {
    bridge.on('close', (code, signal) => resolve({ code, signal }));
  });

  const exit = await exitPromise;
  assert.equal(exit.code, 0, `bridge exited ${exit.code} (signal=${exit.signal})\nstderr: ${stderr}`);
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  return { result, bridgePid: bridge.pid, configPath };
}

test('M30a bridge: Node active script (while await wait) bidirectional closed-loop + sticky printf + clean exit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-node-active-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const simFile = path.join(dir, 'sim_active.mjs');
  fs.writeFileSync(simFile, `
const { send, wait, lastEvents } = await import(process.env.LVGLUI_SDK_NODE_URL);
let temp = 25.0;
let cooling = false;
send({ temp, pid: process.pid, cooling });
while (await wait(200)) {
  for (const ev of lastEvents()) {
    if (ev.topic === 'cool_on' && ev.value === true) cooling = true;
  }
  temp += cooling ? -2.0 : 1.0;
  send({ temp, cooling, pid: process.pid });
}
`, 'utf8');

  const mockFile = writeMockPreview(dir, 'mock_preview.mjs', `
sendReq({ req: 'ready' }, 'ui_log_without_newline');
const init = await nextCmd();
sendReq({ req: 'step', t: 200, dt: 200, events: [] }, 'another_no_nl');
const s1 = await nextCmd();
sendReq({ req: 'step', t: 400, dt: 200, events: [{ t: 400, topic: 'cool_on', value: true }] });
const s2 = await nextCmd();
sendReq({ req: 'step', t: 600, dt: 200, events: [] });
const s3 = await nextCmd();
finish({ init, s1, s2, s3 });
`);

  const { result, bridgePid, configPath } = await runBridgeScenario(t, {
    mockFile,
    simCommand: [process.execPath, simFile],
    simDurationMs: 1000,
  });

  assert.equal(result.init.cmd, 'init');
  assert.equal(result.init.durationMs, 1000);
  assert.equal(result.init.set.temp, 25.0);
  assert.equal(result.init.set.cooling, false);
  const simPid = result.init.set.pid;
  assert.ok(Number.isInteger(simPid) && simPid > 0);

  assert.equal(result.s1.cmd, 'step');
  assert.equal(result.s1.set.temp, 26.0);
  assert.equal(result.s1.set.cooling, false);

  assert.equal(result.s2.cmd, 'step');
  assert.equal(result.s2.set.cooling, true);
  assert.equal(result.s2.set.temp, 24.0);

  assert.equal(result.s3.cmd, 'step');
  assert.equal(result.s3.set.temp, 22.0);

  assert.equal(await waitForExit(bridgePid), true, 'bridge must exit after preview exits');
  assert.equal(await waitForExit(simPid), true, 'sim child must exit with zero zombies after preview exits');
  assert.equal(fs.existsSync(configPath), false, 'bridge config file must be cleaned up');
});

test('M30a bridge: Node passive script (runTick) bidirectional closed-loop + intermediate frame buffering', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-node-tick-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const simFile = path.join(dir, 'sim_tick.mjs');
  fs.writeFileSync(simFile, `
const { runTick } = await import(process.env.LVGLUI_SDK_NODE_URL);
let temp = 20.0;
let cooling = false;
await runTick((t, dt, events) => {
  for (const ev of events) {
    if (ev.topic === 'cool_on' && ev.value === true) cooling = true;
  }
  if (t > 0) temp += cooling ? -1.5 : 1.0;
  return { set: { temp, cooling, pid: process.pid } };
}, { interval: 200 });
`, 'utf8');

  const mockFile = writeMockPreview(dir, 'mock_preview.mjs', `
sendReq({ req: 'ready' });
const init = await nextCmd();
// Intermediate step at t=100 buffers cool_on until interval=200 fires.
sendReq({ req: 'step', t: 100, dt: 100, events: [{ t: 100, topic: 'cool_on', value: true }] });
const sMid = await nextCmd();
sendReq({ req: 'step', t: 200, dt: 100, events: [] });
const s200 = await nextCmd();
sendReq({ req: 'step', t: 400, dt: 200, events: [] });
const s400 = await nextCmd();
finish({ init, sMid, s200, s400 });
`);

  const { result } = await runBridgeScenario(t, {
    mockFile,
    simCommand: [process.execPath, simFile],
    simDurationMs: 1000,
  });

  assert.equal(result.init.set.temp, 20.0);
  assert.equal(result.sMid.cmd, 'step');
  assert.equal(result.sMid.t, 100);
  assert.equal(result.sMid.set, undefined, 'must not wake script before interval=200');
  assert.equal(result.s200.set.cooling, true);
  assert.equal(result.s200.set.temp, 18.5);
  assert.equal(result.s400.set.temp, 17.0);
  assert.equal(await waitForExit(result.init.set.pid), true);
});

test('M30a bridge: Python thin SDK active & passive scripts + restart + crash sim_error recovery', async (t) => {
  const py = findPython();
  assert.ok(py, 'Python 3 is required for Python thin SDK bridge test');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-py-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Python active script with restart and crash recovery controlled by flag file.
  const crashFlag = path.join(dir, 'crash.flag');
  fs.writeFileSync(crashFlag, 'crash', 'utf8');
  const pyActive = path.join(dir, 'sim_active.py');
  fs.writeFileSync(pyActive, `
import os, sys
from lvglui_sim import send, wait, last_events

temp = 30.0
cooling = False
send({"temp": temp, "cooling": cooling, "pid": os.getpid()})
while wait(200):
    for ev in last_events():
        if ev.get("topic") == "cool_on" and ev.get("value") is True:
            cooling = True
    if os.path.exists(${JSON.stringify(crashFlag)}):
        sys.stderr.write("boom-test\\n")
        sys.exit(1)
    temp += -3.0 if cooling else 1.0
    send({"temp": temp, "cooling": cooling, "pid": os.getpid()})
`, 'utf8');

  const mockActive = writeMockPreview(dir, 'mock_py_active.mjs', `
import fs from 'node:fs';
// Keep outer fs import scoped cleanly — use dynamic helper below.
`.replace("import fs from 'node:fs';", '') + `
sendReq({ req: 'ready' });
const init1 = await nextCmd();
sendReq({ req: 'step', t: 200, dt: 200, events: [] });
const err1 = await nextCmd();
// Simulate user fixing the script and pressing Ctrl+R -> restart.
fs.rmSync(${JSON.stringify(crashFlag)}, { force: true });
sendReq({ req: 'restart' });
const init2 = await nextCmd();
sendReq({ req: 'step', t: 200, dt: 200, events: [{ t: 200, topic: 'cool_on', value: true }] });
const s1 = await nextCmd();
sendReq({ req: 'restart' });
const init3 = await nextCmd();
finish({ init1, err1, init2, s1, init3 });
`);

  const rActive = await runBridgeScenario(t, {
    mockFile: mockActive,
    simCommand: [py, '-u', pyActive],
    simDurationMs: 1000,
  });

  const pid1 = rActive.result.init1.set.pid;
  const pid2 = rActive.result.init2.set.pid;
  const pid3 = rActive.result.init3.set.pid;
  assert.equal(rActive.result.init1.set.temp, 30.0);
  assert.equal(rActive.result.err1.cmd, 'sim_error');
  assert.match(rActive.result.err1.message, /exit 1|boom-test/);
  assert.equal(rActive.result.init2.cmd, 'init');
  assert.equal(rActive.result.init2.set.temp, 30.0);
  assert.equal(rActive.result.s1.set.cooling, true);
  assert.equal(rActive.result.s1.set.temp, 27.0);
  assert.equal(rActive.result.init3.cmd, 'init');
  assert.equal(rActive.result.init3.set.temp, 30.0);
  assert.notEqual(pid2, pid3, 'restart must spawn a brand new simulator process');
  assert.equal(await waitForExit(pid1), true);
  assert.equal(await waitForExit(pid2), true);
  assert.equal(await waitForExit(pid3), true);

  // 2. Python passive run_tick script.
  const pyTick = path.join(dir, 'sim_tick.py');
  fs.writeFileSync(pyTick, `
import os
from lvglui_sim import run_tick

state = {"temp": 10.0, "cooling": False}
def on_tick(t, dt, events):
    for ev in events:
        if ev.get("topic") == "cool_on" and ev.get("value") is True:
            state["cooling"] = True
    if t > 0:
        state["temp"] += -2.0 if state["cooling"] else 1.0
    return {"set": {"temp": state["temp"], "cooling": state["cooling"], "pid": os.getpid()}}

run_tick(on_tick, interval=200)
`, 'utf8');

  const mockTick = writeMockPreview(dir, 'mock_py_tick.mjs', `
sendReq({ req: 'ready' });
const init = await nextCmd();
sendReq({ req: 'step', t: 200, dt: 200, events: [{ t: 200, topic: 'cool_on', value: true }] });
const s1 = await nextCmd();
finish({ init, s1 });
`);

  const rTick = await runBridgeScenario(t, {
    mockFile: mockTick,
    simCommand: [py, '-u', pyTick],
    simDurationMs: 600,
  });
  assert.equal(rTick.result.init.set.temp, 10.0);
  assert.equal(rTick.result.s1.set.cooling, true);
  assert.equal(rTick.result.s1.set.temp, 8.0);
  assert.equal(await waitForExit(rTick.result.init.set.pid), true);
});

test('M30a stopPreview cleanly stops both pid and bridgePid (and keeps invalid-pid guard)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-stop-'));
  const buildDir = path.join(dir, 'build');
  fs.mkdirSync(buildDir, { recursive: true });
  const ctx = { root: dir, buildDir, uiDir: dir, display: { width: 240, height: 320 } };
  const pidFile = previewPidPath(ctx);

  const origKill = process.kill;
  const killed = [];
  process.kill = (pid, sig) => {
    if (sig === 0) {
      if (pid === 11111 || pid === 22222) return true;
      const e = new Error('ESRCH');
      e.code = 'ESRCH';
      throw e;
    }
    killed.push({ pid, sig });
    return true;
  };
  try {
    fs.writeFileSync(pidFile, JSON.stringify({ pid: 11111, bridgePid: 22222, simMode: 'live' }), 'utf8');
    const res = stopPreview(ctx, { platform: 'linux' });
    assert.equal(res.ok, true);
    assert.equal(res.stopped, true);
    assert.equal(res.pid, 11111);
    assert.deepEqual(killed, [
      { pid: 22222, sig: 'SIGTERM' },
      { pid: 11111, sig: 'SIGTERM' },
    ]);
    assert.equal(fs.existsSync(pidFile), false);

    // Malformed / negative pids must never call process.kill(p, 'SIGTERM').
    killed.length = 0;
    fs.writeFileSync(pidFile, JSON.stringify({ pid: -5, bridgePid: 0 }), 'utf8');
    const bad = stopPreview(ctx, { platform: 'linux' });
    assert.equal(bad.ok, true);
    assert.equal(bad.stopped, false);
    assert.equal(bad.pid, null);
    assert.deepEqual(killed, []);
  } finally {
    process.kill = origKill;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
