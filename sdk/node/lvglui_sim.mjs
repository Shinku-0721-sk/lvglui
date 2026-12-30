// Zero-install LVGLUI virtual-clock simulator helper (lvglui-sim-v1).
// Pure Node ESM with no third-party dependencies. `lvglui` exports
// LVGLUI_SDK_NODE_URL (a file:// URL) and LVGLUI_SDK_NODE (a plain path) so
// scripts can `await import(process.env.LVGLUI_SDK_NODE_URL)` directly.

const state = { done: false, crashed: false, tick: false, aborted: false };
let lastAckEvents = [];
let unreadAckEvents = [];

let stdinBuffer = '';
const pendingLines = [];
const lineWaiters = [];
let stdinEnded = false;

function deliverLine(line) {
  const waiter = lineWaiters.shift();
  if (waiter) waiter(line);
  else pendingLines.push(line);
}

function endStdin() {
  if (stdinEnded) return;
  stdinEnded = true;
  if (stdinBuffer.length > 0) {
    let tail = stdinBuffer;
    stdinBuffer = '';
    if (tail.endsWith('\r')) tail = tail.slice(0, -1);
    deliverLine(tail);
  }
  while (lineWaiters.length > 0) lineWaiters.shift()(null);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let nl;
  while ((nl = stdinBuffer.indexOf('\n')) !== -1) {
    let line = stdinBuffer.slice(0, nl);
    stdinBuffer = stdinBuffer.slice(nl + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    deliverLine(line);
  }
});
process.stdin.on('end', endStdin);
process.stdin.on('close', endStdin);
process.stdin.on('error', endStdin);
process.stdout.on('error', () => {
  state.aborted = true;
});
process.stdin.pause();

function readLine() {
  if (pendingLines.length > 0) return Promise.resolve(pendingLines.shift());
  if (stdinEnded) return Promise.resolve(null);
  return new Promise((resolve) => {
    lineWaiters.push((line) => {
      // Pause input in a microtask once nobody is waiting so a finished script
      // lets the event loop drain and `beforeExit` can flush the final done.
      queueMicrotask(() => {
        if (lineWaiters.length === 0 && !stdinEnded) process.stdin.pause();
        resolve(line);
      });
    });
    process.stdin.resume();
  });
}

function writeLine(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    state.aborted = true;
    return false;
  }
}

function cloneEvents(arr) {
  return Array.isArray(arr) ? structuredClone(arr) : [];
}

function recordEvents(raw) {
  const cloned = cloneEvents(raw);
  lastAckEvents = cloned;
  if (cloned.length > 0) unreadAckEvents.push(...cloneEvents(cloned));
  return cloned;
}

export function lastEvents() {
  return cloneEvents(lastAckEvents);
}

export function pollEvents() {
  const out = cloneEvents(unreadAckEvents);
  unreadAckEvents = [];
  return out;
}

async function awaitAck() {
  const line = await readLine();
  if (line === null) {
    state.aborted = true;
    lastAckEvents = [];
    return null;
  }
  let ack;
  try {
    ack = JSON.parse(line);
  } catch {
    state.aborted = true;
    lastAckEvents = [];
    return null;
  }
  if (ack === null || typeof ack !== 'object' || Array.isArray(ack)) {
    state.aborted = true;
    lastAckEvents = [];
    return null;
  }
  recordEvents(ack.events);
  return ack;
}

function requireNonNegSafeInt(value, name) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

function assertFiniteNumbers(value, label = 'value') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${label} must be a finite number, got ${String(value)}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertFiniteNumbers(value[i], `${label}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      assertFiniteNumbers(value[key], `${label}.${key}`);
    }
  }
}

export function send(values = {}) {
  const setObj = values !== null && typeof values === 'object' && !Array.isArray(values) ? values : {};
  assertFiniteNumbers(setObj, 'set');
  writeLine({ set: setObj });
}

export function setValues(values = {}) {
  send(values);
}

export function push(topic, value) {
  assertFiniteNumbers(value, 'push.value');
  writeLine({ push: { topic, value } });
}

export async function emit(message = {}) {
  const input = message !== null && typeof message === 'object' ? message : {};
  const msg = {};
  if (input.set !== undefined && input.set !== null) {
    assertFiniteNumbers(input.set, 'set');
    msg.set = input.set;
  }
  if (input.push !== undefined && input.push !== null) {
    assertFiniteNumbers(input.push, 'push');
    msg.push = input.push;
  }
  if (input.at !== undefined && input.at !== null) {
    msg.at = requireNonNegSafeInt(input.at, 'at');
  }
  const hasWait = input.wait !== undefined && input.wait !== null;
  if (hasWait) msg.wait = requireNonNegSafeInt(input.wait, 'wait');
  const ok = writeLine(msg);
  if (!ok) return false;
  if (!hasWait) return true;
  const ack = await awaitAck();
  if (ack === null) return false;
  return ack.done !== true;
}

export async function wait(ms) {
  const delay = requireNonNegSafeInt(ms, 'wait');
  if (!writeLine({ wait: delay })) {
    lastAckEvents = [];
    return false;
  }
  const ack = await awaitAck();
  if (ack === null) return false;
  return ack.done !== true;
}

export function done() {
  if (state.done) return;
  state.done = true;
  writeLine({ done: true });
}

export async function runTick(handler, options = {}) {
  state.tick = true;
  const opts = options !== null && typeof options === 'object' ? options : {};
  const hello = { hello: 'tick' };
  if (opts.interval !== undefined && opts.interval !== null) {
    hello.interval = requireNonNegSafeInt(opts.interval, 'interval');
  }
  if (!writeLine(hello)) return;
  for (;;) {
    const line = await readLine();
    if (line === null) break;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      state.aborted = true;
      break;
    }
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      state.aborted = true;
      break;
    }
    const t = typeof msg.t === 'number' ? msg.t : 0;
    const dt = typeof msg.dt === 'number' ? msg.dt : 0;
    const events = recordEvents(msg.events);
    const result = await handler(t, dt, cloneEvents(events));
    const payload = result !== null && typeof result === 'object' && !Array.isArray(result) ? result : {};
    assertFiniteNumbers(payload, 'tick result');
    if (!writeLine(payload)) break;
    if (msg.done === true) break;
  }
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export function seed() {
  return envInt('LVGLUI_SEED', 1);
}

export function durationMs() {
  return envInt('LVGLUI_DURATION_MS', 5000);
}

export function tickMs() {
  return envInt('LVGLUI_TICK_MS', 33);
}

process.on('uncaughtExceptionMonitor', () => {
  state.crashed = true;
});

process.on('beforeExit', (code) => {
  if (code === 0 && (process.exitCode ?? 0) === 0 && !state.done && !state.crashed && !state.tick && !state.aborted) done();
});
