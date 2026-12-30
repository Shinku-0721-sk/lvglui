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

import { stopPreview, previewPidPath, waitForHandshake } from '../../core/preview.mjs';
import { parseArgs, validationProblem } from '../../cli/lvglui.mjs';
import { callTool } from '../../cli/lvglui-mcp.mjs';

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

test('M30b P0-2: restart preempts stalled in-flight step immediately and echoes gen cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-preempt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stallFlag = path.join(dir, 'stall.flag');
  fs.writeFileSync(stallFlag, 'stall', 'utf8');
  const simFile = path.join(dir, 'sim_stall.mjs');
  fs.writeFileSync(simFile, `
import fs from 'node:fs';
const { send, wait } = await import(process.env.LVGLUI_SDK_NODE_URL);
send({ temp: 25, pid: process.pid });
while (await wait(200)) {
  if (fs.existsSync(${JSON.stringify(stallFlag)})) {
    // Deliberately stall longer than any fast preemption check.
    await new Promise((r) => setTimeout(r, 10000));
  }
  send({ temp: 99, pid: process.pid });
}
`, 'utf8');

  const mockFile = writeMockPreview(dir, 'mock_preempt.mjs', `
import fs from 'node:fs';
`.replace("import fs from 'node:fs';", '') + `
const t0 = Date.now();
sendReq({ req: 'ready', gen: 1 });
const init1 = await nextCmd();
sendReq({ req: 'step', gen: 1, t: 200, dt: 200, events: [] });
await new Promise((r) => setTimeout(r, 80));
fs.rmSync(${JSON.stringify(stallFlag)}, { force: true });
const restartAt = Date.now() - t0;
sendReq({ req: 'restart', gen: 2 });
const afterRestart = await nextCmd();
const replyAt = Date.now() - t0;
sendReq({ req: 'step', gen: 2, t: 200, dt: 200, events: [] });
const s2 = await nextCmd();
finish({ init1, afterRestart, s2, waitMs: replyAt - restartAt });
`);

  const { result } = await runBridgeScenario(t, {
    mockFile,
    simCommand: [process.execPath, simFile],
    simDurationMs: 1000,
    simTimeoutMs: 5000,
  });

  assert.equal(result.init1.cmd, 'init');
  assert.equal(result.init1.gen, 1);
  assert.equal(result.afterRestart.cmd, 'init', 'must preempt stalled step without emitting stale sim_error');
  assert.equal(result.afterRestart.gen, 2);
  assert.ok(result.waitMs < 2000, `restart preemption took too long: ${result.waitMs}ms (timeout is 5000ms)`);
  assert.notEqual(result.init1.set.pid, result.afterRestart.set.pid);
  assert.equal(result.s2.cmd, 'step');
  assert.equal(result.s2.gen, 2);
  assert.equal(result.s2.set.temp, 99);
  assert.equal(await waitForExit(result.init1.set.pid), true);
  assert.equal(await waitForExit(result.afterRestart.set.pid), true);
});

test('M30b P0-3: active mode multi-at + done and at + wait deliver every event without loss or timeout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-at-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case A: t=0, at:200, at:400, done
  const simMultiAt = path.join(dir, 'sim_multi_at.mjs');
  fs.writeFileSync(simMultiAt, `
process.stdout.write(JSON.stringify({ set: { temp: 20 } }) + '\\n');
process.stdout.write(JSON.stringify({ at: 200, set: { temp: 30 } }) + '\\n');
process.stdout.write(JSON.stringify({ at: 400, set: { temp: 35 } }) + '\\n');
process.stdout.write(JSON.stringify({ done: true }) + '\\n');
`, 'utf8');

  const mockMultiAt = writeMockPreview(dir, 'mock_multi_at.mjs', `
sendReq({ req: 'ready', gen: 1 });
const init = await nextCmd();
sendReq({ req: 'step', gen: 1, t: 100, dt: 100, events: [] });
const s100 = await nextCmd();
sendReq({ req: 'step', gen: 1, t: 200, dt: 100, events: [] });
const s200 = await nextCmd();
sendReq({ req: 'step', gen: 1, t: 400, dt: 200, events: [] });
const s400 = await nextCmd();
finish({ init, s100, s200, s400 });
`);

  const rA = await runBridgeScenario(t, {
    mockFile: mockMultiAt,
    simCommand: [process.execPath, simMultiAt],
    simDurationMs: 1000,
    simTimeoutMs: 2000,
  });

  assert.equal(rA.result.init.set.temp, 20);
  assert.equal(rA.result.s100.set, undefined);
  assert.equal(rA.result.s100.done, false);
  assert.equal(rA.result.s200.set.temp, 30);
  assert.equal(rA.result.s200.done, false);
  assert.equal(rA.result.s400.set.temp, 35);
  assert.equal(rA.result.s400.done, true);

  // Case B: at:200 followed immediately by wait:200
  const simAtWait = path.join(dir, 'sim_at_wait.mjs');
  fs.writeFileSync(simAtWait, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
process.stdout.write(JSON.stringify({ at: 200, set: { temp: 30 } }) + '\\n');
process.stdout.write(JSON.stringify({ wait: 200 }) + '\\n');
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ set: { temp: 44 }, done: true }) + '\\n');
  rl.close();
});
`, 'utf8');

  const mockAtWait = writeMockPreview(dir, 'mock_at_wait.mjs', `
sendReq({ req: 'ready', gen: 1 });
const init = await nextCmd();
sendReq({ req: 'step', gen: 1, t: 200, dt: 200, events: [] });
const s200 = await nextCmd();
sendReq({ req: 'step', gen: 1, t: 400, dt: 200, events: [] });
const s400 = await nextCmd();
finish({ init, s200, s400 });
`);

  const rB = await runBridgeScenario(t, {
    mockFile: mockAtWait,
    simCommand: [process.execPath, simAtWait],
    simDurationMs: 1000,
    simTimeoutMs: 2000,
  });

  assert.equal(rB.result.init.cmd, 'init');
  assert.equal(rB.result.s200.cmd, 'step');
  assert.equal(rB.result.s200.set.temp, 30);
  assert.equal(rB.result.s200.done, false);
  assert.equal(rB.result.s400.cmd, 'step');
  assert.equal(rB.result.s400.set.temp, 44);
  assert.equal(rB.result.s400.done, true);
});

test('M30b P1-3/P1-4: instant preview exit reports ok:false, config deleted immediately, waitForHandshake fails fast on dead bridge', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-bridge-hs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const exitMock = path.join(dir, 'exit_fast.mjs');
  fs.writeFileSync(exitMock, 'process.exit(2);\n', 'utf8');

  const configPath = path.join(os.tmpdir(), `lvglui-preview-bridge-${process.pid}-${Math.random().toString(16).slice(2, 14)}.json`);
  const handshakePath = path.join(os.tmpdir(), `lvglui-preview-bridge-${process.pid}-${Math.random().toString(16).slice(2, 14)}.json`);
  t.after(() => {
    fs.rmSync(configPath, { force: true });
    fs.rmSync(handshakePath, { force: true });
  });

  fs.writeFileSync(configPath, JSON.stringify({
    previewExe: process.execPath,
    previewArgs: [exitMock],
    previewCwd: dir,
    simCommand: [process.execPath, '-e', 'process.exit(0)'],
    simDurationMs: 500,
    tickMs: 33,
    simTimeoutMs: 2000,
    handshakePath,
    configPath,
  }), 'utf8');

  const bridge = spawn(process.execPath, [BRIDGE_SCRIPT, '--config', configPath], {
    cwd: dir,
    stdio: 'ignore',
    windowsHide: true,
  });

  const code = await new Promise((resolve) => bridge.on('close', (c) => resolve(c)));
  assert.equal(code, 2);
  const hs = JSON.parse(fs.readFileSync(handshakePath, 'utf8'));
  assert.equal(hs.ok, false);
  assert.equal(hs.stage, 'spawn');
  assert.match(hs.message, /exited before ready/);
  assert.equal(fs.existsSync(configPath), false, 'one-shot config file must be removed immediately after parse');

  // Verify waitForHandshake fails immediately when bridgePid is dead (does not wait 10s).
  const missingHs = path.join(os.tmpdir(), `lvglui-preview-bridge-${process.pid}-missing-${Date.now()}.json`);
  const tStart = Date.now();
  const deadRes = await waitForHandshake(missingHs, { bridgePid: bridge.pid, timeoutMs: 10000 });
  const elapsed = Date.now() - tStart;
  assert.equal(deadRes?.ok, false);
  assert.ok(elapsed < 1000, `waitForHandshake took ${elapsed}ms instead of failing fast`);
});

test('M30b P1-6: CLI and MCP preview --seed / stop / simCommand gating', async () => {
  const pStopSeed = parseArgs(['preview', '--stop', '--seed', '42']);
  assert.match(validationProblem(pStopSeed.command, pStopSeed.flags, pStopSeed.positionals), /--stop.*--seed/);

  const pNoSimSeed = parseArgs(['preview', '--seed', '42']);
  assert.match(validationProblem(pNoSimSeed.command, pNoSimSeed.flags, pNoSimSeed.positionals), /--sim/);

  const pOkSeed = parseArgs(['preview', '--sim', 'node sim.mjs', '--seed', '42']);
  assert.equal(validationProblem(pOkSeed.command, pOkSeed.flags, pOkSeed.positionals), null);

  const rStopSeed = await callTool('preview_ui', { stop: true, seed: 42 });
  assert.equal(rStopSeed.isError, true);
  assert.match(rStopSeed.content[0].text, /seed/);

  const rNoSimSeed = await callTool('preview_ui', { seed: 42 });
  assert.equal(rNoSimSeed.isError, true);
  assert.match(rNoSimSeed.content[0].text, /simCommand/);

  const rBadSeed = await callTool('preview_ui', { simCommand: ['node', 'sim.mjs'], seed: -1 });
  assert.equal(rBadSeed.isError, true);
  assert.match(rBadSeed.content[0].text, /seed/);
});
