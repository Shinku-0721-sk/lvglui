// Unit tests for core/sim.mjs: command parsing (zero-shell injection defense),
// active for-loop & passive tick lockstep protocols, env passthrough, guards
// (timeout, maxEvents, stderr, __proto__, lone surrogates, byte caps),
// validateSimTrace, and render.mjs simInfo reverse matching.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SIM_PROTOCOL,
  normalizeSimCommandArgv,
  parseSimCommand,
  runSimulator,
  validateSimTrace,
} from '../../core/sim.mjs';
import { renderProject, renderProjectAsync, simInfo } from '../../core/render.mjs';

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
