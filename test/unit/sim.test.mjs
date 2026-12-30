// Unit tests for core/sim.mjs: command parsing (zero-shell injection defense),
// active for-loop & passive tick lockstep protocols, env passthrough, guards
// (timeout, maxEvents, stderr, __proto__, lone surrogates, byte caps),
// validateSimTrace, and render.mjs simInfo reverse matching.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  LIVE_RES_PREFIX,
  MAX_SIM_FILE_BYTES,
  MAX_SIM_LINE_BYTES,
  SIM_PROTOCOL,
  SIM_SDK_DIR,
  SIM_SDK_NODE_FILE,
  SIM_SDK_NODE_URL,
  SIM_SDK_PYTHON_DIR,
  buildSimEnv,
  normalizeSimCommandArgv,
  parseSimCommand,
  runLiveBidirectionalSim,
  runSimulator,
  validateSimTrace,
} from '../../core/sim.mjs';
import {
  renderProject,
  renderProjectAsync,
  simCoverageInfo,
  simEmitInfo,
  simInfo,
} from '../../core/render.mjs';

function tempDir(t, prefix = 'lvglui-sim-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeScript(dir, name, code) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, code, 'utf8');
  return p;
}

test('parseSimCommand splits quoted args without shell interpolation and rejects malformed strings', () => {
  assert.deepEqual(parseSimCommand('node sim.mjs --flag "hello world"'), [
    'node', 'sim.mjs', '--flag', 'hello world',
  ]);
  assert.deepEqual(parseSimCommand("node 'path with spaces/a.mjs' \"a\\\"b\""), [
    'node', 'path with spaces/a.mjs', 'a"b',
  ]);
  // Shell metacharacters stay literal arguments (never executed by a shell).
  assert.deepEqual(parseSimCommand('node sim.mjs "a;rm -rf /" $(whoami) `id`'), [
    'node', 'sim.mjs', 'a;rm -rf /', '$(whoami)', '`id`',
  ]);

  for (const bad of ['', '   ', 'node "unterminated', "node 'unterminated", 'node a\0b', 123, null]) {
    assert.throws(() => parseSimCommand(bad), /sim 命令/);
  }
  assert.throws(() => parseSimCommand('node trail\\', { platform: 'linux' }), /sim 命令/);
  assert.throws(() => normalizeSimCommandArgv([]), /非空/);
  assert.throws(() => normalizeSimCommandArgv(['node', '']), /非空/);
  assert.throws(() => normalizeSimCommandArgv(['node', 'a\0b']), /\\0/);
});

test('M24c P1-4: parseSimCommand preserves unquoted Windows backslashes', () => {
  assert.deepEqual(
    parseSimCommand('node examples\\demo-sensor\\sim_sensor.mjs', { platform: 'win32' }),
    ['node', 'examples\\demo-sensor\\sim_sensor.mjs'],
  );
  assert.deepEqual(
    parseSimCommand('node .\\sim.mjs C:\\Users\\Alice\\sim.exe', { platform: 'win32' }),
    ['node', '.\\sim.mjs', 'C:\\Users\\Alice\\sim.exe'],
  );
  assert.deepEqual(
    parseSimCommand('"C:\\Program Files\\node.exe" "examples\\demo-sensor\\sim_sensor.mjs"', { platform: 'win32' }),
    ['C:\\Program Files\\node.exe', 'examples\\demo-sensor\\sim_sensor.mjs'],
  );
});

test('runSimulator active for-loop mode supports set, push (single/array), at, wait lockstep, env vars, and done', async (t) => {
  const dir = tempDir(t);
  const script = writeScript(dir, 'active.mjs', `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const nextAck = () => new Promise((r) => rl.once('line', r));

    const envInfo = {
      proto: process.env.LVGLUI_PROTOCOL,
      seed: process.env.LVGLUI_SEED,
      dur: process.env.LVGLUI_DURATION_MS,
      tick: process.env.LVGLUI_TICK_MS,
    };

    process.stdout.write(JSON.stringify({
      set: { temp: 20.5, online: true, env_proto: envInfo.proto, env_seed: Number(envInfo.seed), env_dur: Number(envInfo.dur), env_tick: Number(envInfo.tick) },
      push: { topic: 'boot', value: 'READY' },
      wait: 15,
    }) + '\\n');
    const ack1 = JSON.parse(await nextAck());

    process.stdout.write(JSON.stringify({
      at: ack1.t + 5,
      push: [
        { topic: 'pulse', value: 82 },
        { topic: 'ratio', value: 0.75 },
        { topic: 'ok', value: false },
        { topic: 'note', value: '中文消息' },
      ],
      wait: 50,
    }) + '\\n');
    const ack2 = JSON.parse(await nextAck());

    process.stdout.write(JSON.stringify({
      set: { temp: 25.0, last_ack: ack2.t },
      done: true,
    }) + '\\n');
    rl.close();
  `);

  const res = await runSimulator({
    command: [process.execPath, script],
    durationMs: 200,
    tickMs: 16,
    seed: 77,
    timeoutMs: 5000,
    cwd: dir,
  });

  assert.equal(res.stats.mode, 'active');
  assert.equal(res.stats.exitCode, 0);
  assert.equal(res.simTrace.protocol, SIM_PROTOCOL);
  assert.equal(res.simTrace.durationMs, 200);
  assert.equal(res.simTrace.tickMs, 16);
  assert.equal(res.simTrace.events.length, 3);

  assert.deepEqual(res.simTrace.events[0], {
    t: 0,
    set: { temp: 20.5, online: true, env_proto: SIM_PROTOCOL, env_seed: 77, env_dur: 200, env_tick: 16 },
    push: [{ topic: 'boot', type: 'str', value: 'READY' }],
  });
  assert.deepEqual(res.simTrace.events[1], {
    t: 20,
    push: [
      { topic: 'pulse', type: 'int', value: 82 },
      { topic: 'ratio', type: 'double', value: 0.75 },
      { topic: 'ok', type: 'bool', value: false },
      { topic: 'note', type: 'str', value: '中文消息' },
    ],
  });
  assert.deepEqual(res.simTrace.events[2], {
    t: 70,
    set: { temp: 25, last_ack: 70 },
  });

  // validateSimTrace accepts normalized output.
  assert.deepEqual(validateSimTrace(res.simTrace), res.simTrace);
});

test('runSimulator passive tick mode drives host-paced ticks and collects set/push/empty replies', async (t) => {
  const dir = tempDir(t);
  const script = writeScript(dir, 'tick.mjs', `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    process.stdout.write(JSON.stringify({ hello: 'tick', interval: 25 }) + '\\n');
    for await (const line of rl) {
      const msg = JSON.parse(line);
      if (msg.t === 0) {
        process.stdout.write(JSON.stringify({ set: { count: 0 } }) + '\\n');
      } else if (msg.t === 50) {
        process.stdout.write(JSON.stringify({ push: { topic: 'ev', value: 50 } }) + '\\n');
      } else {
        process.stdout.write('{}\\n');
      }
      if (msg.done) break;
    }
    rl.close();
  `);

  const res = await runSimulator({
    command: [process.execPath, script],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });

  assert.equal(res.stats.mode, 'tick');
  assert.deepEqual(res.simTrace.events, [
    { t: 0, set: { count: 0 } },
    { t: 50, push: [{ topic: 'ev', type: 'int', value: 50 }] },
  ]);
});

test('runSimulator enforces error handling, stderr capture, timeout kill, maxEvents, and security checks', async (t) => {
  const dir = tempDir(t);

  // 1. Non-monotonic `at` rejected.
  const nonMono = writeScript(dir, 'non-mono.mjs', `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    process.stdout.write('{"wait":50}\\n');
    await new Promise((r) => rl.once('line', r));
    process.stdout.write('{"at":10,"set":{"a":1}}\\n');
    rl.close();
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, nonMono], durationMs: 200 }),
    /at \(10\)/,
  );

  // 2. Invalid JSON rejected with line number.
  const badJson = writeScript(dir, 'bad-json.mjs', `process.stdout.write('{not json\\n');`);
  await assert.rejects(
    runSimulator({ command: [process.execPath, badJson], durationMs: 200 }),
    /第 1 行.*JSON/,
  );

  // 3. Non-zero exit includes stderr tail.
  const crash = writeScript(dir, 'crash.mjs', `
    process.stderr.write('boom-sensor-fail\\n');
    process.exit(7);
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, crash], durationMs: 200 }),
    /exit 7[\s\S]*boom-sensor-fail/,
  );

  // 4. Wall-clock timeout kills hung process tree.
  const hang = writeScript(dir, 'hang.mjs', `setTimeout(() => {}, 60000);`);
  const started = Date.now();
  await assert.rejects(
    runSimulator({ command: [process.execPath, hang], durationMs: 1000, timeoutMs: 250 }),
    /超时/,
  );
  assert.ok(Date.now() - started < 5000, 'timeout teardown must be fast');

  // 5. maxEvents cap enforced.
  const flood = writeScript(dir, 'flood.mjs', `
    for (let i = 0; i < 20; i++) {
      process.stdout.write(JSON.stringify({ set: { n: i } }) + '\\n');
    }
    process.stdout.write('{"done":true}\\n');
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, flood], durationMs: 500, maxEvents: 5 }),
    /超过上限 5/,
  );

  // 6. __proto__ rejected.
  const proto = writeScript(dir, 'proto.mjs', `process.stdout.write('{"set":{"__proto__":{"polluted":1}}}\\n');`);
  await assert.rejects(
    runSimulator({ command: [process.execPath, proto], durationMs: 200 }),
    /__proto__/,
  );
  assert.equal(({}).polluted, undefined);

  // 7. Lone UTF-16 surrogate rejected.
  const lone = writeScript(dir, 'lone.mjs', `
    process.stdout.write('{"push":{"topic":"t","value":"\\\\uD800"}}\\n');
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, lone], durationMs: 200 }),
    /代理项/,
  );

  // 8. Over-length topic (> 63 UTF-8 bytes) and str (> 255 UTF-8 bytes) rejected.
  const longTopic = writeScript(dir, 'long-topic.mjs', `
    process.stdout.write(JSON.stringify({ push: { topic: 'a'.repeat(64), value: 1 } }) + '\\n');
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, longTopic], durationMs: 200 }),
    /topic.*63/,
  );
  const longStr = writeScript(dir, 'long-str.mjs', `
    process.stdout.write(JSON.stringify({ push: { topic: 'ok', value: '中'.repeat(86) } }) + '\\n');
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, longStr], durationMs: 200 }),
    /value.*255/,
  );
});

test('validateSimTrace validates protocol, monotonicity, and push types', () => {
  assert.throws(() => validateSimTrace({ protocol: 'wrong', durationMs: 100, tickMs: 16, events: [] }), /protocol/);
  assert.throws(() => validateSimTrace({
    protocol: SIM_PROTOCOL,
    durationMs: 100,
    tickMs: 16,
    events: [{ t: 50 }, { t: 40 }],
  }), /单调非减/);
  assert.throws(() => validateSimTrace({
    protocol: SIM_PROTOCOL,
    durationMs: 100,
    tickMs: 16,
    events: [{ t: 0, push: [{ topic: 'x', type: 'int', value: 1.5 }] }],
  }), /int/);
  assert.throws(() => validateSimTrace({
    protocol: SIM_PROTOCOL,
    durationMs: 100,
    tickMs: 34,
    events: [],
  }), /tickMs/);
});

test('simInfo parses trailing line and ignores spoofed earlier UI printf lines', () => {
  const stdout = [
    'sim events=999 set=999 push=999 dropped=999 remaining=999',
    'seed 1',
    'vt 500',
    'sim events=4 set=2 push=5 dropped=0 remaining=1',
    '240 320 12 out.bin',
  ].join('\n');
  assert.deepEqual(simInfo(stdout), {
    events: 4,
    set: 2,
    push: 5,
    dropped: 0,
    remaining: 1,
  });
  assert.equal(simInfo('seed 1\nvt 100\n'), null);
});

test('renderProject / renderProjectAsync reject sim + simTrace together and sync sim', async () => {
  const trace = { protocol: SIM_PROTOCOL, durationMs: 100, tickMs: 16, events: [] };
  const fakeCtx = {
    ok: true,
    root: os.tmpdir(),
    buildDir: os.tmpdir(),
    outDir: os.tmpdir(),
    uiDir: os.tmpdir(),
    entry: 'ui_start',
    lvConfPath: path.join(os.tmpdir(), 'lv_conf.h'),
    lvgl: { dir: os.tmpdir() },
    display: { width: 240, height: 320 },
  };
  const syncRes = renderProject(fakeCtx, { sim: 'node a.mjs' });
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.error.stage, 'sim');
  assert.match(syncRes.error.message, /renderProjectAsync/);

  const conflictSync = renderProject(fakeCtx, { sim: 'node a.mjs', simTrace: trace });
  assert.equal(conflictSync.ok, false);
  assert.equal(conflictSync.error.stage, 'sim');
  assert.match(conflictSync.error.message, /cannot be combined/);

  const conflictAsync = await renderProjectAsync(fakeCtx, { sim: ['node', 'a.mjs'], simTrace: trace });
  assert.equal(conflictAsync.ok, false);
  assert.equal(conflictAsync.error.stage, 'sim');
  assert.match(conflictAsync.error.message, /cannot be combined/);
});

test('M24c P0-2: active mode allows final events and done:true after wait hits durationMs', async (t) => {
  const dir = tempDir(t);
  const closingScript = writeScript(dir, 'closing.mjs', `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    process.stdout.write(JSON.stringify({ set: { a: 1 }, wait: 100 }) + '\\n');
    const ack = JSON.parse(await new Promise((r) => rl.once('line', r)));
    if (ack.done) {
      process.stdout.write(JSON.stringify({ set: { a: 2 }, done: true }) + '\\n');
    }
    rl.close();
  `);
  const res = await runSimulator({
    command: [process.execPath, closingScript],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
  });
  assert.equal(res.stats.exitCode, 0);
  assert.deepEqual(res.simTrace.events, [
    { t: 0, set: { a: 1 } },
    { t: 100, set: { a: 2 } },
  ]);

  // Verify the shipped example simulator runs cleanly across durations.
  const exampleScript = path.resolve(import.meta.dirname, '../../examples/demo-sensor/sim_sensor.mjs');
  for (const dur of [2000, 1000, 300]) {
    const ex = await runSimulator({
      command: [process.execPath, exampleScript],
      durationMs: dur,
      tickMs: 16,
      seed: 1,
      timeoutMs: 5000,
    });
    assert.equal(ex.stats.exitCode, 0);
    assert.ok(ex.simTrace.events.length >= Math.ceil(dur / 250), `duration=${dur}: got ${ex.simTrace.events.length}`);
    assert.equal(ex.simTrace.protocol, SIM_PROTOCOL);
  }
});

test('M26a: buildSimEnv appends sdk/python to PYTHONPATH and injects SDK env vars', () => {
  assert.equal(fs.existsSync(path.join(SIM_SDK_DIR, 'python', 'lvglui_sim.py')), true);
  assert.equal(fs.existsSync(path.join(SIM_SDK_DIR, 'node', 'lvglui_sim.mjs')), true);
  assert.equal(SIM_SDK_PYTHON_DIR, path.join(SIM_SDK_DIR, 'python'));
  assert.equal(SIM_SDK_NODE_FILE, path.join(SIM_SDK_DIR, 'node', 'lvglui_sim.mjs'));
  assert.equal(SIM_SDK_NODE_URL, pathToFileURL(SIM_SDK_NODE_FILE).href);

  // No PYTHONPATH yet: injected fresh, plus SDK env vars.
  const fresh = buildSimEnv({ Path: 'C:\\Windows' });
  assert.equal(fresh.PYTHONPATH, SIM_SDK_PYTHON_DIR);
  assert.equal(fresh.LVGLUI_SDK_DIR, SIM_SDK_DIR);
  assert.equal(fresh.LVGLUI_SDK_NODE, SIM_SDK_NODE_FILE);
  assert.equal(fresh.LVGLUI_SDK_NODE_URL, SIM_SDK_NODE_URL);
  assert.equal(fresh.PYTHONDONTWRITEBYTECODE, '1');

  // Explicit user PYTHONDONTWRITEBYTECODE is respected (case-insensitive key).
  const userNoPyc = buildSimEnv({ PYTHONDONTWRITEBYTECODE: '0' });
  assert.equal(userNoPyc.PYTHONDONTWRITEBYTECODE, '0');
  const userNoPycLower = buildSimEnv({ pythondontwritebytecode: '0' });
  const pycKeys = Object.keys(userNoPycLower).filter((k) => k.toLowerCase() === 'pythondontwritebytecode');
  assert.equal(pycKeys.length, 1);
  assert.equal(userNoPycLower[pycKeys[0]], '0');

  // Existing user path stays first; sdk/python appended at the end.
  const custom = path.join(os.tmpdir(), 'custom-py-libs');
  const withExisting = buildSimEnv({ PYTHONPATH: custom });
  assert.equal(withExisting.PYTHONPATH, `${custom}${path.delimiter}${SIM_SDK_PYTHON_DIR}`);
  assert.ok(withExisting.PYTHONPATH.startsWith(custom));

  // Case-insensitive Windows key (`PythonPath`) is found and preserved.
  const withWinKey = buildSimEnv({ PythonPath: custom });
  const ppKeys = Object.keys(withWinKey).filter((k) => k.toLowerCase() === 'pythonpath');
  assert.equal(ppKeys.length, 1);
  assert.equal(withWinKey[ppKeys[0]], `${custom}${path.delimiter}${SIM_SDK_PYTHON_DIR}`);

  // Trailing delimiter is not doubled.
  const withTrailing = buildSimEnv({ PYTHONPATH: `${custom}${path.delimiter}` });
  assert.equal(withTrailing.PYTHONPATH, `${custom}${path.delimiter}${SIM_SDK_PYTHON_DIR}`);

  // Already contains sdk/python: never duplicated (case-insensitive on Windows).
  const already = buildSimEnv({ PYTHONPATH: `${custom}${path.delimiter}${SIM_SDK_PYTHON_DIR}` });
  assert.equal(already.PYTHONPATH, `${custom}${path.delimiter}${SIM_SDK_PYTHON_DIR}`);
  const upper = process.platform === 'win32' ? SIM_SDK_PYTHON_DIR.toUpperCase() : SIM_SDK_PYTHON_DIR;
  const alreadyUpper = buildSimEnv({ PYTHONPATH: upper });
  assert.equal(alreadyUpper.PYTHONPATH, upper);
});

test('M26a: runSimulator injects SDK dir and PYTHONPATH into child env', async (t) => {
  const dir = tempDir(t);
  const delim = path.delimiter;
  const script = writeScript(dir, 'env.mjs', `
    process.stdout.write(JSON.stringify({
      set: {
        sdkNode: String(process.env.LVGLUI_SDK_NODE || ''),
        sdkNodeUrl: String(process.env.LVGLUI_SDK_NODE_URL || ''),
        sdkDir: String(process.env.LVGLUI_SDK_DIR || ''),
        pyNoPyc: String(process.env.PYTHONDONTWRITEBYTECODE || ''),
        pyTail: String(process.env.PYTHONPATH || '').split(${JSON.stringify(delim)}).pop(),
      },
    }) + '\\n');
    process.stdout.write('{"done":true}\\n');
  `);
  const res = await runSimulator({
    command: [process.execPath, script],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  const set = res.simTrace.events[0].set;
  assert.equal(set.sdkNode, SIM_SDK_NODE_FILE);
  assert.equal(set.sdkNodeUrl, SIM_SDK_NODE_URL);
  assert.equal(set.sdkDir, SIM_SDK_DIR);
  assert.equal(set.pyNoPyc, '1');
  assert.equal(set.pyTail, SIM_SDK_PYTHON_DIR);
});

test('M26a: Node thin SDK supports active send/push/wait/emit/done and idle beforeExit auto-done', async (t) => {
  const dir = tempDir(t);
  const sdkUrl = pathToFileURL(SIM_SDK_NODE_FILE).href;
  const active = writeScript(dir, 'active-sdk.mjs', `
    import { send, setValues, push, emit, wait, done, seed, durationMs, tickMs } from ${JSON.stringify(sdkUrl)};
    await emit({
      set: { seed: seed(), dur: durationMs(), tick: tickMs(), x: 1 },
      push: [{ topic: 'boot', value: 'READY' }],
      wait: 20,
    });
    send({ y: 2.5 });
    push('pulse', 77);
    if (await wait(30)) setValues({ z: true });
    done();
    done();
  `);
  const res = await runSimulator({
    command: [process.execPath, active],
    durationMs: 100,
    tickMs: 16,
    seed: 7,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(res.stats.exitCode, 0);
  assert.deepEqual(res.simTrace.events, [
    { t: 0, set: { seed: 7, dur: 100, tick: 16, x: 1 }, push: [{ topic: 'boot', type: 'str', value: 'READY' }] },
    { t: 20, set: { y: 2.5 } },
    { t: 20, push: [{ topic: 'pulse', type: 'int', value: 77 }] },
    { t: 50, set: { z: true } },
  ]);

  const auto = writeScript(dir, 'auto-done.mjs', `
    import { send } from ${JSON.stringify(sdkUrl)};
    send({ auto: 1 });
  `);
  const resAuto = await runSimulator({
    command: [process.execPath, auto],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(resAuto.stats.exitCode, 0);
  assert.deepEqual(resAuto.simTrace.events, [{ t: 0, set: { auto: 1 } }]);
});

test('M26a: Node thin SDK runTick drives passive host-paced tick mode', async (t) => {
  const dir = tempDir(t);
  const sdkUrl = pathToFileURL(SIM_SDK_NODE_FILE).href;
  const tickScript = writeScript(dir, 'tick-sdk.mjs', `
    import { runTick } from ${JSON.stringify(sdkUrl)};
    await runTick((t, dt, events) => {
      if (t === 0) return { set: { count: 0, dt0: dt, evCount: events.length } };
      if (t === 32) return { push: [{ topic: 'ev', value: 32 }] };
      return {};
    }, { interval: 16 });
  `);
  const res = await runSimulator({
    command: [process.execPath, tickScript],
    durationMs: 64,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(res.stats.mode, 'tick');
  assert.equal(res.stats.exitCode, 0);
  assert.deepEqual(res.simTrace.events, [
    { t: 0, set: { count: 0, dt0: 0, evCount: 0 } },
    { t: 32, push: [{ topic: 'ev', type: 'int', value: 32 }] },
  ]);
});

test('M26a: Node thin SDK does not emit done when the script crashes', (t) => {
  const dir = tempDir(t);
  const sdkUrl = pathToFileURL(SIM_SDK_NODE_FILE).href;
  const crash = writeScript(dir, 'crash-sdk.mjs', `
    import { send } from ${JSON.stringify(sdkUrl)};
    send({ a: 1 });
    throw new Error('boom-node-sdk');
  `);
  const run = spawnSync(process.execPath, [crash], {
    encoding: 'utf8',
    input: '',
    timeout: 10000,
    windowsHide: true,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /boom-node-sdk/);
  assert.ok(!run.stdout.includes('"done"'), `unexpected done line: ${run.stdout}`);
});

test('M26c: Node thin SDK imports via LVGLUI_SDK_NODE_URL in a real child process', async (t) => {
  const dir = tempDir(t);
  const script = writeScript(dir, 'url-import.mjs', `
    const { send, wait } = await import(process.env.LVGLUI_SDK_NODE_URL);
    send({ imported: true });
    if (await wait(20)) send({ afterWait: true });
    else process.exitCode = 2;
  `);
  const res = await runSimulator({
    command: [process.execPath, script],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(res.stats.exitCode, 0);
  assert.deepEqual(res.simTrace.events, [
    { t: 0, set: { imported: true } },
    { t: 20, set: { afterWait: true } },
  ]);
});

test('M26c: Node thin SDK suppresses done on non-zero process.exitCode', (t) => {
  const dir = tempDir(t);
  const script = writeScript(dir, 'exitcode-sdk.mjs', `
    const { send } = await import(process.env.LVGLUI_SDK_NODE_URL);
    send({ a: 1 });
    process.exitCode = 1;
  `);
  const run = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(run.status, 1, `stderr=${run.stderr}`);
  assert.ok(!run.stdout.includes('"done"'), `unexpected done line: ${run.stdout}`);
});

test('M26c: Node thin SDK emit returns false when stdout write fails', (t) => {
  const dir = tempDir(t);
  const script = writeScript(dir, 'emit-fail.mjs', `
    const { emit } = await import(process.env.LVGLUI_SDK_NODE_URL);
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => { throw new Error('broken-pipe-sim'); };
    const ok = await emit({ set: { a: 1 } });
    original(JSON.stringify({ ok }) + '\\n');
    process.exit(0);
  `);
  const run = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /"ok":false/);
});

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

test('M26a: Python thin SDK works from injected PYTHONPATH, run_tick, and suppresses done on crash', async (t) => {
  const python = findPython();
  if (!python) {
    if (process.env.LVGLUI_TEST_REQUIRE === '1') {
      assert.fail('LVGLUI_TEST_REQUIRE=1 requires Python 3 (python/python3) to run Python thin SDK tests');
    }
    t.diagnostic('python/python3 not available; skipping Python thin SDK execution checks');
    return;
  }
  const dir = tempDir(t);

  const active = writeScript(dir, 'active_sdk.py', `
import os
from lvglui_sim import send, push, emit, wait, done, seed, duration_ms, tick_ms

assert os.environ.get("LVGLUI_SDK_DIR"), "LVGLUI_SDK_DIR missing"
send(temp=21.5, seq=1)
push("pulse", 80)
if wait(50):
    emit(set={"ok": True, "seed": seed(), "dur": duration_ms(), "tick": tick_ms()}, wait=25)
done()
`);
  const res = await runSimulator({
    command: [python, '-u', active],
    durationMs: 100,
    tickMs: 16,
    seed: 3,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(res.stats.exitCode, 0);
  assert.deepEqual(res.simTrace.events, [
    { t: 0, set: { temp: 21.5, seq: 1 } },
    { t: 0, push: [{ topic: 'pulse', type: 'int', value: 80 }] },
    { t: 50, set: { ok: true, seed: 3, dur: 100, tick: 16 } },
  ]);

  const crash = writeScript(dir, 'crash_sdk.py', `
from lvglui_sim import send
send(a=1)
raise RuntimeError("boom-py-sdk")
`);
  const crashRun = spawnSync(python, ['-u', crash], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.notEqual(crashRun.status, 0);
  assert.match(crashRun.stderr, /boom-py-sdk/);
  assert.ok(!crashRun.stdout.includes('"done"'), `unexpected done line: ${crashRun.stdout}`);

  const exitPy = writeScript(dir, 'exit_sdk.py', `
import sys
from lvglui_sim import send
send(a=1)
sys.exit(1)
`);
  const exitRun = spawnSync(python, ['-u', exitPy], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(exitRun.status, 1, `stderr=${exitRun.stderr}`);
  assert.ok(!exitRun.stdout.includes('"done"'), `unexpected done line: ${exitRun.stdout}`);

  const exitStrPy = writeScript(dir, 'exit_str_sdk.py', `
import sys
from lvglui_sim import send
send(a=1)
sys.exit("fatal-py-sdk")
`);
  const exitStrRun = spawnSync(python, ['-u', exitStrPy], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(exitStrRun.status, 1, `stderr=${exitStrRun.stderr}`);
  assert.match(exitStrRun.stderr, /fatal-py-sdk/);
  assert.ok(!exitStrRun.stdout.includes('"done"'), `unexpected done line: ${exitStrRun.stdout}`);

  // sys.exit(0) is a normal exit and still flushes the closing done frame.
  const exitZeroPy = writeScript(dir, 'exit_zero_sdk.py', `
import sys
from lvglui_sim import send
send(a=1)
sys.exit(0)
`);
  const exitZeroRun = spawnSync(python, ['-u', exitZeroPy], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(exitZeroRun.status, 0, `stderr=${exitZeroRun.stderr}`);
  assert.ok(exitZeroRun.stdout.includes('"done"'), `missing done line: ${exitZeroRun.stdout}`);

  const emitFailPy = writeScript(dir, 'emit_fail_sdk.py', `
import json
import sys
from lvglui_sim import emit

class Boom:
    def write(self, s):
        raise OSError("broken")
    def flush(self):
        pass

real = sys.stdout
sys.stdout = Boom()
ok = emit(set={"a": 1})
sys.stdout = real
sys.stdout.write(json.dumps({"ok": ok}) + "\\n")
sys.exit(0)
`);
  const emitFailRun = spawnSync(python, ['-u', emitFailPy], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(emitFailRun.status, 0, `stderr=${emitFailRun.stderr}`);
  assert.match(emitFailRun.stdout, /"ok": false/);

  const tickPy = writeScript(dir, 'tick_sdk.py', `
from lvglui_sim import run_tick

def handler(t, dt, events):
    if t == 0:
        return {"set": {"count": 0}}
    if t == 32:
        return {"push": [{"topic": "ev", "value": 5}]}
    return {}

run_tick(handler, 16)
`);
  const tickRes = await runSimulator({
    command: [python, '-u', tickPy],
    durationMs: 64,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(tickRes.stats.mode, 'tick');
  assert.equal(tickRes.stats.exitCode, 0);
  assert.deepEqual(tickRes.simTrace.events, [
    { t: 0, set: { count: 0 } },
    { t: 32, push: [{ topic: 'ev', type: 'int', value: 5 }] },
  ]);

  // The shipped example script imports lvglui_sim with no manual PYTHONPATH.
  const examplePy = path.resolve(import.meta.dirname, '../../examples/demo-sensor/sim_sensor.py');
  const ex = await runSimulator({
    command: [python, '-u', examplePy],
    durationMs: 1000,
    tickMs: 16,
    seed: 1,
    timeoutMs: 5000,
  });
  assert.equal(ex.stats.exitCode, 0);
  assert.equal(ex.simTrace.protocol, SIM_PROTOCOL);
  const setEvents = ex.simTrace.events.filter((ev) => ev.set);
  const pushEvents = ex.simTrace.events.filter((ev) => ev.push);
  assert.ok(setEvents.length >= 4, `got ${setEvents.length}`);
  assert.ok(setEvents.every((ev) => typeof ev.set.temp === 'number'
    && typeof ev.set.lux === 'number'
    && typeof ev.set.status === 'string'));
  assert.ok(pushEvents.some((ev) => ev.push.some((p) => p.topic === 'pulse')));
  assert.equal(fs.existsSync(path.join(SIM_SDK_PYTHON_DIR, '__pycache__')), false,
    'running sim_sensor.py must not write sdk/python/__pycache__');
});

test('P1-9: validateSimTrace rejects unknown top-level keys and ev.t > durationMs', () => {
  assert.throws(
    () => validateSimTrace({
      protocol: SIM_PROTOCOL,
      durationMs: 100,
      tickMs: 16,
      extraUnknown: 123,
      events: [],
    }),
    /未知顶层字段.*extraUnknown/,
  );
  assert.throws(
    () => validateSimTrace({
      protocol: SIM_PROTOCOL,
      durationMs: 100,
      tickMs: 16,
      events: [{ t: 101, set: { a: 1 } }],
    }),
    /超过 durationMs/,
  );
  // Boundary ev.t === durationMs stays valid.
  const ok = validateSimTrace({
    protocol: SIM_PROTOCOL,
    durationMs: 100,
    tickMs: 16,
    events: [{ t: 100, set: { a: 1 } }],
  });
  assert.equal(ok.events[0].t, 100);
});

test('P1-12: runSimulator rejects oversized single line (>1 MiB) and oversized accumulated trace (>16 MiB)', async (t) => {
  const dir = tempDir(t);

  // 1. Single line > MAX_SIM_LINE_BYTES (without needing huge memory).
  const hugeLine = writeScript(dir, 'huge-line.mjs', `
    process.stdout.write(' '.repeat(${MAX_SIM_LINE_BYTES + 16}) + '{"done":true}\\n');
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, hugeLine], durationMs: 100, timeoutMs: 5000 }),
    /单行超过上限/,
  );

  // 2. Multi-event trace exceeding MAX_SIM_FILE_BYTES (16 MiB).
  const hugeTrace = writeScript(dir, 'huge-trace.mjs', `
    const obj = {};
    for (let k = 0; k < 120; k++) {
      obj['k' + String(k).padStart(3, '0')] = 'x'.repeat(240);
    }
    const line = JSON.stringify({ set: obj }) + '\\n';
    for (let i = 0; i < 650; i++) {
      if (!process.stdout.write(line)) {
        await new Promise((r) => process.stdout.once('drain', r));
      }
    }
    process.stdout.write('{"done":true}\\n');
  `);
  await assert.rejects(
    runSimulator({ command: [process.execPath, hugeTrace], durationMs: 1000, timeoutMs: 10000 }),
    new RegExp(`累积体积超过上限 ${MAX_SIM_FILE_BYTES}`),
  );
  assert.equal(MAX_SIM_LINE_BYTES, 1024 * 1024);
  assert.equal(MAX_SIM_FILE_BYTES, 16 * 1024 * 1024);
});

test('P1-13: buildSimEnv injects UTF-8 Python defaults (respecting user overrides) and decodes Chinese ensure_ascii=False', async (t) => {
  const fresh = buildSimEnv({ Path: 'C:\\Windows' });
  assert.equal(fresh.PYTHONUTF8, '1');
  assert.equal(fresh.PYTHONIOENCODING, 'utf-8');

  const overridden = buildSimEnv({ pythonutf8: '0', PythonIoEncoding: 'latin-1' });
  const utf8Keys = Object.keys(overridden).filter((k) => k.toLowerCase() === 'pythonutf8');
  const ioKeys = Object.keys(overridden).filter((k) => k.toLowerCase() === 'pythonioencoding');
  assert.equal(utf8Keys.length, 1);
  assert.equal(overridden[utf8Keys[0]], '0');
  assert.equal(ioKeys.length, 1);
  assert.equal(overridden[ioKeys[0]], 'latin-1');

  const python = findPython();
  if (!python) {
    if (process.env.LVGLUI_TEST_REQUIRE === '1') {
      assert.fail('LVGLUI_TEST_REQUIRE=1 requires Python 3 for UTF-8 sim test');
    }
    t.diagnostic('python/python3 not available; skipping Python UTF-8 pipe check');
    return;
  }

  const dir = tempDir(t);
  const utf8Py = writeScript(dir, 'utf8_cn.py', `
import json
import sys
from lvglui_sim import done

sys.stdout.write(json.dumps({"set": {"label": "温度"}}, ensure_ascii=False) + "\\n")
sys.stdout.flush()
done()
`);
  const res = await runSimulator({
    command: [python, '-u', utf8Py],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(res.simTrace.events[0].set.label, '温度');
});

test('P1-14/P1-15: Node thin SDK rejects NaN/Infinity/float/bool and short-circuits on write failure', async (t) => {
  const dir = tempDir(t);
  const sdkUrl = pathToFileURL(SIM_SDK_NODE_FILE).href;
  const check = writeScript(dir, 'node-sdk-validation.mjs', `
    import assert from 'node:assert/strict';
    import { send, push, emit, wait, runTick } from ${JSON.stringify(sdkUrl)};

    // Non-finite numbers rejected in send, push, emit.
    assert.throws(() => send({ a: Number.NaN }), RangeError);
    assert.throws(() => send({ a: Number.POSITIVE_INFINITY }), RangeError);
    assert.throws(() => push('t', Number.NEGATIVE_INFINITY), RangeError);
    await assert.rejects(() => emit({ set: { x: Number.NaN } }), RangeError);
    await assert.rejects(() => emit({ push: [{ topic: 't', value: Number.POSITIVE_INFINITY }] }), RangeError);

    // Non-integer / bool / negative / NaN / Infinity rejected in wait, emit.at, emit.wait, runTick.interval.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0.5, -1, true, false, '10']) {
      await assert.rejects(() => wait(bad), RangeError);
      await assert.rejects(() => emit({ at: bad }), RangeError);
      await assert.rejects(() => emit({ wait: bad }), RangeError);
      await assert.rejects(() => runTick(() => ({}), { interval: bad }), RangeError);
    }

    // Write failure short-circuits wait() and runTick() immediately without blocking on stdin.
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => { throw new Error('broken-pipe'); };
    const waitOk = await wait(10);
    assert.equal(waitOk, false);
    await runTick(() => { throw new Error('handler must not run after failed hello write'); }, { interval: 16 });
    original('OK\\n');
    process.exit(0);
  `);
  const run = spawnSync(process.execPath, [check], {
    encoding: 'utf8',
    input: '',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /^OK$/m);
});

test('P1-14/P1-15: Python thin SDK rejects NaN/Infinity/float/bool and short-circuits on write failure', (t) => {
  const python = findPython();
  if (!python) {
    if (process.env.LVGLUI_TEST_REQUIRE === '1') {
      assert.fail('LVGLUI_TEST_REQUIRE=1 requires Python 3 for SDK validation test');
    }
    t.diagnostic('python/python3 not available; skipping Python SDK validation checks');
    return;
  }
  const dir = tempDir(t);
  const checkPy = writeScript(dir, 'py_sdk_validation.py', `
import math
import sys
from lvglui_sim import send, push, emit, wait, run_tick

def expect_raises(exc_types, fn, label):
    try:
        fn()
    except exc_types:
        return
    raise AssertionError(f"{label} did not raise {exc_types}")

# Non-finite floats must raise ValueError (not emit invalid JSON NaN/Infinity).
expect_raises(ValueError, lambda: send(a=math.nan), "send(nan)")
expect_raises(ValueError, lambda: send(a=math.inf), "send(inf)")
expect_raises(ValueError, lambda: push("p", -math.inf), "push(-inf)")
expect_raises(ValueError, lambda: emit(set={"a": math.nan}), "emit(nan)")

# wait / emit(at/wait) / run_tick(interval) reject bool, float, NaN, Infinity, negative.
for bad in (True, False, 0.5, math.nan, math.inf, -1, "10"):
    expect_raises((TypeError, ValueError), lambda b=bad: wait(b), f"wait({bad!r})")
    expect_raises((TypeError, ValueError), lambda b=bad: emit(at=b), f"emit(at={bad!r})")
    expect_raises((TypeError, ValueError), lambda b=bad: emit(wait=b), f"emit(wait={bad!r})")
    expect_raises((TypeError, ValueError), lambda b=bad: run_tick(lambda *_: {}, interval=b), f"run_tick(interval={bad!r})")

# Write failure short-circuits wait() and run_tick() without blocking on stdin.
class Boom:
    def write(self, _):
        raise BrokenPipeError("broken")
    def flush(self):
        pass

real = sys.stdout
sys.stdout = Boom()
assert wait(10) is False
def must_not_run(*_):
    raise AssertionError("handler should not run after hello write failure")
run_tick(must_not_run, interval=16)
sys.stdout = real
sys.stdout.write("OK\\n")
sys.stdout.flush()
sys.exit(0)
`);
  const run = spawnSync(python, ['-u', checkPy], {
    encoding: 'utf8',
    input: '',
    env: buildSimEnv(process.env),
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /^OK$/m);
});

test('M29a: runLiveBidirectionalSim active, passive tick, legacy one-way, and fault guards', async (t) => {
  const dir = tempDir(t);
  const sdkUrl = pathToFileURL(SIM_SDK_NODE_FILE).href;

  // Fake shot.exe speaking the exact LVGLUI_LIVE_RES JSONL protocol.
  const fakeShot = writeScript(dir, 'fake-shot.mjs', `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const mode = process.env.FAKE_SHOT_MODE || 'normal';
    let curT = 0;
    let fired = false;
    let evs = 0;
    let sets = 0;
    let pushes = 0;
    let emittedTotal = 0;
    const emittedTopics = new Set();

    function res(obj) {
      process.stdout.write(${JSON.stringify(LIVE_RES_PREFIX)} + JSON.stringify(obj) + '\\n');
    }

    if (mode === 'crash-before-ready') {
      process.stderr.write('boom-before-ready\\n');
      process.exit(3);
    }

    res({ ready: true, t: 0 });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      if (mode === 'crash-on-step') {
        process.stderr.write('boom-on-step\\n');
        process.exit(4);
      }
      if (mode === 'hang-on-step') {
        return; // deliberately never reply to test timeout cleanup
      }
      const msg = JSON.parse(line);
      if (msg.cmd === 'init') {
        const hasSet = msg.set && Object.keys(msg.set).length > 0;
        const hasPush = Array.isArray(msg.push) && msg.push.length > 0;
        if (hasSet || hasPush) evs++;
        if (hasSet) sets += Object.keys(msg.set).length;
        if (hasPush) pushes += msg.push.length;
        const initEvs = mode === 'init-emit' ? [{ t: 0, topic: 'boot_emit', value: 1 }] : [];
        if (initEvs.length > 0) {
          emittedTotal += initEvs.length;
          emittedTopics.add('boot_emit');
        }
        res({ ok: true, t: 0, events: initEvs });
        return;
      }
      if (msg.cmd === 'finish') {
        res({ done: true, t: curT, events: [], emittedTotal, emittedDropped: 0 });
        process.stdout.write('seed 1\\n');
        process.stdout.write('vt ' + curT + '\\n');
        process.stdout.write('sim events=' + evs + ' set=' + sets + ' push=' + pushes + ' dropped=0 remaining=0\\n');
        process.stdout.write('sim_cov ' + JSON.stringify({
          accessedKeys: ['temp'], missingKeys: [], unusedKeys: [],
          accessedTopics: [], missingTopics: [], unusedTopics: [],
          emittedTopics: [...emittedTopics].sort(),
        }) + '\\n');
        process.stdout.write('10 10 1 .fb.bin\\n');
        rl.close();
        process.exit(0);
        return;
      }
      const hasSet = msg.set && Object.keys(msg.set).length > 0;
      const hasPush = Array.isArray(msg.push) && msg.push.length > 0;
      if (hasSet || hasPush) evs++;
      if (hasSet) sets += Object.keys(msg.set).length;
      if (hasPush) pushes += msg.push.length;
      curT = Number(msg.t);
      const out = [];
      if (mode === 'normal' && !fired && curT >= 50) {
        fired = true;
        out.push({ t: 50, topic: 'cool_on', value: true });
        emittedTotal++;
        emittedTopics.add('cool_on');
      } else if (mode === 'huge-emit' && !fired && curT >= 50) {
        fired = true;
        const val = '\\u0001'.repeat(255);
        for (let i = 0; i < 1024; i++) {
          out.push({ t: 50, topic: 't' + i, value: val });
          emittedTotal++;
          emittedTopics.add('t' + i);
        }
      }
      // Noise line from UI printf must be ignored by protocol parser.
      process.stdout.write('[ui] printf noise at t=' + curT + '\\n');
      res({ ok: true, t: curT, events: out });
    });
  `);

  // 1. Active mode round-trip via Node thin SDK wait() bool & lastEvents()/pollEvents().
  const activeSim = writeScript(dir, 'live-active.mjs', `
    import assert from 'node:assert/strict';
    import { send, wait, lastEvents, pollEvents, emit, done } from ${JSON.stringify(sdkUrl)};
    let cool = false;
    send({ temp: 30, cool });
    const cont1 = await wait(50);
    assert.equal(cont1, true);
    const ev1 = lastEvents();
    assert.deepEqual(ev1, [{ t: 50, topic: 'cool_on', value: true }]);
    // Deep-copy isolation check.
    ev1[0].value = 'MUTATED';
    assert.equal(lastEvents()[0].value, true);
    assert.deepEqual(pollEvents(), [{ t: 50, topic: 'cool_on', value: true }]);
    assert.deepEqual(pollEvents(), []);
    cool = lastEvents()[0].value === true;
    const emitOk = await emit({ set: { temp: cool ? 18 : 32, cool }, wait: 50 });
    assert.equal(typeof emitOk, 'boolean');
    assert.deepEqual(lastEvents(), []);
    done();
  `);
  const activeRes = await runLiveBidirectionalSim({
    shotPath: process.execPath,
    shotArgs: [fakeShot],
    command: [process.execPath, activeSim],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(activeRes.stats.bridgeMode, 'live');
  assert.equal(activeRes.stats.mode, 'active');
  assert.equal(activeRes.emittedCount, 1);
  assert.deepEqual(activeRes.emittedEvents, [{ t: 50, topic: 'cool_on', value: true }]);
  assert.deepEqual(activeRes.emittedTopics, ['cool_on']);
  assert.equal(activeRes.simTrace.events.length, 2);
  assert.equal(activeRes.simTrace.events[1].set.temp, 18);
  assert.equal(activeRes.simTrace.events[1].set.cool, true);

  // Verify noise printf stays in stdout without corrupting sim/sim_cov parsing.
  assert.equal(simInfo(activeRes.shotResult.stdout).events, 2);
  assert.deepEqual(simCoverageInfo(activeRes.shotResult.stdout).emittedTopics, ['cool_on']);

  // 2. Passive tick mode round-trip (3-arg (t, dt, events) unified contract).
  const tickSim = writeScript(dir, 'live-tick.mjs', `
    import assert from 'node:assert/strict';
    import { runTick } from ${JSON.stringify(sdkUrl)};
    let cool = false;
    await runTick((t, dt, events) => {
      assert.equal(typeof dt, 'number');
      for (const ev of events) {
        if (ev.topic === 'cool_on') cool = Boolean(ev.value);
      }
      return { set: { temp: cool ? 19 : 29, tick: t } };
    }, { interval: 50 });
  `);
  const tickRes = await runLiveBidirectionalSim({
    shotPath: process.execPath,
    shotArgs: [fakeShot],
    command: [process.execPath, tickSim],
    durationMs: 150,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(tickRes.stats.mode, 'tick');
  assert.equal(tickRes.emittedCount, 1);
  const temps = tickRes.simTrace.events.map((ev) => ev.set.temp);
  assert.equal(temps[0], 29);
  assert.ok(temps.includes(19), `expected cooling temp 19 in ${JSON.stringify(temps)}`);

  // 3. Legacy one-way script: sends set and exits without wait() or reading acks.
  const oneWay = writeScript(dir, 'one-way.mjs', `
    import { send } from ${JSON.stringify(sdkUrl)};
    send({ temp: 42 });
  `);
  const oneWayRes = await runLiveBidirectionalSim({
    shotPath: process.execPath,
    shotArgs: [fakeShot],
    command: [process.execPath, oneWay],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.equal(oneWayRes.simTrace.events.length, 1);
  assert.equal(oneWayRes.simTrace.events[0].set.temp, 42);

  // 4. Fault guards: shot crash before ready, shot crash on step, sim crash, timeout.
  const origMode = process.env.FAKE_SHOT_MODE;
  try {
    process.env.FAKE_SHOT_MODE = 'crash-before-ready';
    await assert.rejects(
      runLiveBidirectionalSim({
        shotPath: process.execPath,
        shotArgs: [fakeShot],
        command: [process.execPath, oneWay],
        durationMs: 100,
        timeoutMs: 3000,
      }),
      /shot\.exe/,
    );

    process.env.FAKE_SHOT_MODE = 'crash-on-step';
    await assert.rejects(
      runLiveBidirectionalSim({
        shotPath: process.execPath,
        shotArgs: [fakeShot],
        command: [process.execPath, oneWay],
        durationMs: 100,
        timeoutMs: 3000,
      }),
      /shot\.exe|boom-on-step/,
    );

    process.env.FAKE_SHOT_MODE = 'hang-on-step';
    await assert.rejects(
      runLiveBidirectionalSim({
        shotPath: process.execPath,
        shotArgs: [fakeShot],
        command: [process.execPath, activeSim],
        durationMs: 100,
        timeoutMs: 300,
      }),
      /超时/,
    );

    process.env.FAKE_SHOT_MODE = 'normal';
    const crashSim = writeScript(dir, 'crash-sim.mjs', `process.exit(7);`);
    await assert.rejects(
      runLiveBidirectionalSim({
        shotPath: process.execPath,
        shotArgs: [fakeShot],
        command: [process.execPath, crashSim],
        durationMs: 100,
        timeoutMs: 3000,
      }),
      /exit 7/,
    );
  } finally {
    if (origMode === undefined) delete process.env.FAKE_SHOT_MODE;
    else process.env.FAKE_SHOT_MODE = origMode;
  }

  // 5. Python SDK wait() bool / last_events() / poll_events() / run_tick 1-, 2-, 3-arg and *args compat.
  const python = findPython();
  if (python) {
    const pyActive = writeScript(dir, 'live_active.py', `
from lvglui_sim import send, wait, last_events, poll_events, emit, done
send(temp=30.0)
cont = wait(50)
assert cont is True, cont
evs = last_events()
assert evs == [{"t": 50, "topic": "cool_on", "value": True}], evs
evs[0]["value"] = "MUTATED"
assert last_events()[0]["value"] is True
assert poll_events() == [{"t": 50, "topic": "cool_on", "value": True}]
assert poll_events() == []
assert emit(set={"temp": 17.5}, wait=50) in (True, False)
assert last_events() == []
done()
`);
    const pyActiveRes = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [python, '-u', pyActive],
      durationMs: 100,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.equal(pyActiveRes.emittedCount, 1);
    assert.equal(pyActiveRes.simTrace.events[1].set.temp, 17.5);

    const pyTick1 = writeScript(dir, 'live_tick1.py', `
from lvglui_sim import run_tick
run_tick(lambda t: {"set": {"t": t}}, interval=50)
`);
    const pyTick1Res = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [python, '-u', pyTick1],
      durationMs: 100,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.equal(pyTick1Res.stats.mode, 'tick');

    const pyTick2 = writeScript(dir, 'live_tick2.py', `
from lvglui_sim import run_tick, last_events
seen = []
def step(t, dt):
    assert isinstance(dt, int), dt
    seen.extend(last_events())
    return {"set": {"cool": len(seen) > 0, "t": t, "dt": dt}}
run_tick(step, interval=50)
`);
    const pyTick2Res = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [python, '-u', pyTick2],
      durationMs: 150,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.ok(pyTick2Res.simTrace.events.some((ev) => ev.set.cool === true && ev.set.dt === 50));

    const pyTick3 = writeScript(dir, 'live_tick3.py', `
from lvglui_sim import run_tick
seen = []
def step(t, dt, events):
    assert isinstance(dt, int), dt
    seen.extend(events)
    if events:
        events[0]["value"] = "MUTATED"
    return {"set": {"cool": len(seen) > 0, "t": t, "dt": dt}}
run_tick(step, interval=50)
`);
    const pyTick3Res = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [python, '-u', pyTick3],
      durationMs: 150,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.ok(pyTick3Res.simTrace.events.some((ev) => ev.set.cool === true && ev.set.dt === 50));

    const pyTickVar = writeScript(dir, 'live_tick_var.py', `
from lvglui_sim import run_tick
def step(*args):
    t, dt, events = args[0], args[1], args[2]
    return {"set": {"argc": len(args), "dt": dt, "evn": len(events), "t": t}}
run_tick(step, interval=50)
`);
    const pyTickVarRes = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [python, '-u', pyTickVar],
      durationMs: 150,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.ok(pyTickVarRes.simTrace.events.some((ev) => ev.set.argc === 3 && ev.set.dt === 50 && ev.set.evn === 1));

    const pyTick2Var = writeScript(dir, 'live_tick_2var.py', `
from lvglui_sim import run_tick
def step(t, dt, *args):
    events = args[0]
    return {"set": {"dt": dt, "evn": len(events), "t": t}}
run_tick(step, interval=50)
`);
    const pyTick2VarRes = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [python, '-u', pyTick2Var],
      durationMs: 150,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.ok(pyTick2VarRes.simTrace.events.some((ev) => ev.set.dt === 50 && ev.set.evn === 1));
  }

  // 6. simEmitInfo parser helper & P1-3 trailing authoritative empty line beats spoofed UI printf.
  const parsedEmit = simEmitInfo(
    'noise\nsim_emit {"events":[{"t":200,"topic":"ac_on","value":true}],"emittedTotal":3,"emittedDropped":2}\n',
  );
  assert.deepEqual(parsedEmit, {
    events: [{ t: 200, topic: 'ac_on', value: true }],
    emittedTotal: 3,
    emittedDropped: 2,
  });
  const unspoofedEmit = simEmitInfo(
    'sim_emit {"events":[{"t":7,"topic":"spoofed","value":true}],"emittedTotal":1,"emittedDropped":0}\n'
    + 'sim_emit {"events":[],"emittedTotal":0,"emittedDropped":0}\n',
  );
  assert.deepEqual(unspoofedEmit, {
    events: [],
    emittedTotal: 0,
    emittedDropped: 0,
  });

  // 7. M29c P1-1: Node runTick (t), (t, dt), (t, dt, events = []), (...args) & while wait() bool compat.
  const nodeTickDefault = writeScript(dir, 'live-tick-default.mjs', `
    import assert from 'node:assert/strict';
    import { runTick } from ${JSON.stringify(sdkUrl)};
    let sawEvent = false;
    await runTick((t, dt, events = []) => {
      assert.equal(typeof dt, 'number');
      if (events.length > 0) {
        events[0].value = 'MUTATED';
        sawEvent = true;
      }
      return { set: { t, dt, sawEvent } };
    }, { interval: 50 });
  `);
  const nodeTickDefaultRes = await runLiveBidirectionalSim({
    shotPath: process.execPath,
    shotArgs: [fakeShot],
    command: [process.execPath, nodeTickDefault],
    durationMs: 150,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.ok(nodeTickDefaultRes.simTrace.events.some((ev) => ev.set.sawEvent === true && ev.set.dt === 50));

  const nodeTickSpread = writeScript(dir, 'live-tick-spread.mjs', `
    import assert from 'node:assert/strict';
    import { runTick } from ${JSON.stringify(sdkUrl)};
    await runTick((...args) => {
      const [t, dt, events] = args;
      assert.equal(args.length, 3);
      assert.equal(typeof dt, 'number');
      return { set: { t, dt, evn: events.length } };
    }, { interval: 50 });
  `);
  const nodeTickSpreadRes = await runLiveBidirectionalSim({
    shotPath: process.execPath,
    shotArgs: [fakeShot],
    command: [process.execPath, nodeTickSpread],
    durationMs: 150,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.ok(nodeTickSpreadRes.simTrace.events.some((ev) => ev.set.dt === 50 && ev.set.evn === 1));

  // 8. M29c P1-1: Legacy Node do { ... } while (await wait(50)) stops cleanly at durationMs.
  const nodeWhileWait = writeScript(dir, 'live-while-wait.mjs', `
    import { send, wait } from ${JSON.stringify(sdkUrl)};
    let count = 0;
    do {
      send({ count });
      count++;
    } while (await wait(50));
  `);
  const nodeWhileWaitRes = await runLiveBidirectionalSim({
    shotPath: process.execPath,
    shotArgs: [fakeShot],
    command: [process.execPath, nodeWhileWait],
    durationMs: 100,
    tickMs: 16,
    timeoutMs: 5000,
    cwd: dir,
  });
  assert.deepEqual(nodeWhileWaitRes.simTrace.events.map((ev) => ev.t), [0, 50]);

  // 9. M29c P1-4: shotReader accepts >1 MiB (<4 MiB) single line with 1024 escaped string events.
  const origModeHuge = process.env.FAKE_SHOT_MODE;
  try {
    process.env.FAKE_SHOT_MODE = 'huge-emit';
    const hugeSim = writeScript(dir, 'live-huge.mjs', `
      import assert from 'node:assert/strict';
      import { wait, lastEvents, done } from ${JSON.stringify(sdkUrl)};
      assert.equal(await wait(50), true);
      assert.equal(lastEvents().length, 1024);
      done();
    `);
    const hugeRes = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [process.execPath, hugeSim],
      durationMs: 100,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.equal(hugeRes.emittedCount, 1024);
    assert.equal(hugeRes.emittedEvents.length, 1024);
  } finally {
    if (origModeHuge === undefined) delete process.env.FAKE_SHOT_MODE;
    else process.env.FAKE_SHOT_MODE = origModeHuge;
  }

  // 10. M29c P1-5: active mode merging >128 distinct keys into pendingSet fails cleanly.
  const overflowSet = writeScript(dir, 'live-overflow-set.mjs', `
    import { send, wait, done } from ${JSON.stringify(sdkUrl)};
    const batch1 = {};
    for (let i = 0; i < 80; i++) batch1['k' + i] = i;
    send(batch1);
    const batch2 = {};
    for (let i = 80; i < 130; i++) batch2['k' + i] = i;
    send(batch2);
    await wait(50);
    done();
  `);
  await assert.rejects(
    runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [process.execPath, overflowSet],
      durationMs: 100,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    }),
    /128/,
  );

  // 11. M29c P0-1: init-time emitted events from ui_attach() are forwarded on first wait().
  const origModeInit = process.env.FAKE_SHOT_MODE;
  try {
    process.env.FAKE_SHOT_MODE = 'init-emit';
    const initEmitSim = writeScript(dir, 'live-init-emit.mjs', `
      import assert from 'node:assert/strict';
      import { wait, lastEvents, done } from ${JSON.stringify(sdkUrl)};
      assert.equal(await wait(50), true);
      assert.deepEqual(lastEvents(), [{ t: 0, topic: 'boot_emit', value: 1 }]);
      done();
    `);
    const initEmitRes = await runLiveBidirectionalSim({
      shotPath: process.execPath,
      shotArgs: [fakeShot],
      command: [process.execPath, initEmitSim],
      durationMs: 100,
      tickMs: 16,
      timeoutMs: 5000,
      cwd: dir,
    });
    assert.deepEqual(initEmitRes.emittedTopics, ['boot_emit']);
    assert.equal(initEmitRes.emittedCount, 1);
  } finally {
    if (origModeInit === undefined) delete process.env.FAKE_SHOT_MODE;
    else process.env.FAKE_SHOT_MODE = origModeInit;
  }
});
