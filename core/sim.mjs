// Virtual-clock lockstep simulator engine for external sensor scripts
// (protocol: lvglui-sim-v1). Pure ESM, zero third-party dependencies.
//
// Security invariant: NEVER spawns via shell (`shell: false` always). Both
// active `for`-loop mode and passive `tick` callback mode share one stdio
// JSONL pipe with strict validation, event caps, wall-clock timeouts, and
// cross-platform process-tree teardown.

import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MAX_MOCK_ENTRIES, validateMockObject } from './mock.mjs';

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SIM_SDK_DIR = path.join(TOOL_ROOT, 'sdk');
export const SIM_SDK_PYTHON_DIR = path.join(SIM_SDK_DIR, 'python');
export const SIM_SDK_NODE_FILE = path.join(SIM_SDK_DIR, 'node', 'lvglui_sim.mjs');
export const SIM_SDK_NODE_URL = pathToFileURL(SIM_SDK_NODE_FILE).href;

export const SIM_PROTOCOL = 'lvglui-sim-v1';
export const LIVE_RES_PREFIX = 'LVGLUI_LIVE_RES ';
export const PREVIEW_REQ_PREFIX = 'LVGLUI_PREVIEW_REQ ';
export const DEFAULT_SIM_DURATION_MS = 5000;
export const DEFAULT_SIM_TICK_MS = 33;
export const DEFAULT_SIM_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_SIM_EVENTS = 50000;
export const DEFAULT_MAX_EMITTED_EVENTS = 50000;
export const MIN_TICK_MS = 1;
export const MAX_TICK_MS = 33;
export const MAX_SIM_DURATION_MS = 600000;
export const MIN_SIM_TIMEOUT_MS = 100;
export const MAX_SIM_TIMEOUT_MS = 120000;
export const MAX_SIM_TOPIC_BYTES = 63;
export const MAX_SIM_STR_BYTES = 255;
export const MAX_SIM_LINE_BYTES = 1024 * 1024;
export const MAX_SHOT_LIVE_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_SIM_FILE_BYTES = 16 * 1024 * 1024;

const MAX_STDERR_TAIL = 4096;
export const GRACEFUL_EXIT_MS = 500;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasLoneSurrogate(str) {
  return LONE_SURROGATE_RE.test(str);
}

function assertSafeString(str, label, maxBytes, { allowEmpty = true } = {}) {
  if (typeof str !== 'string') {
    throw new Error(`${label} 必须是字符串`);
  }
  if (!allowEmpty && str.length === 0) {
    throw new Error(`${label} 不能为空`);
  }
  if (str.includes('\0')) {
    throw new Error(`${label} 不能包含空字符 (\\0)`);
  }
  if (hasLoneSurrogate(str)) {
    throw new Error(`${label} 包含孤立的 UTF-16 代理项`);
  }
  const bytes = Buffer.byteLength(str, 'utf8');
  if (bytes > maxBytes) {
    throw new Error(`${label} UTF-8 长度 ${bytes} 超过上限 ${maxBytes} 字节`);
  }
  return str;
}

/**
 * Safely split a CLI command string into argv[] without using a shell.
 * Supports single quotes, double quotes, and backslash escapes outside single
 * quotes. Rejects empty commands, NUL bytes, unterminated quotes, and trailing
 * unescaped backslashes.
 *
 * @param {string} cmdStr
 * @param {{platform?: string}} [options]
 * @returns {string[]}
 */
export function parseSimCommand(cmdStr, { platform = process.platform } = {}) {
  if (typeof cmdStr !== 'string') {
    throw new Error('sim 命令必须是非空字符串');
  }
  if (cmdStr.includes('\0')) {
    throw new Error('sim 命令不能包含空字符 (\\0)');
  }
  const isWin = platform === 'win32';
  const argv = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < cmdStr.length; i++) {
    const ch = cmdStr[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\') {
        if (isWin) {
          // On Windows preserve path backslashes inside quotes; only treat a
          // backslash run immediately before `"` as an escape.
          let runEnd = i;
          while (runEnd < cmdStr.length && cmdStr[runEnd] === '\\') runEnd++;
          const count = runEnd - i;
          if (runEnd < cmdStr.length && cmdStr[runEnd] === '"') {
            current += '\\'.repeat(Math.floor(count / 2));
            if (count % 2 === 1) {
              current += '"';
              i = runEnd;
            } else {
              i = runEnd - 1;
            }
          } else {
            current += '\\'.repeat(count);
            i = runEnd - 1;
          }
        } else {
          if (i + 1 >= cmdStr.length) {
            throw new Error('sim 命令末尾存在悬空反斜杠');
          }
          const next = cmdStr[i + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            current += next;
            i++;
          } else {
            current += ch;
          }
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      if (isWin) {
        // On Windows keep unquoted backslashes literal (e.g. examples\demo-sensor\sim_sensor.mjs,
        // .\sim.mjs, C:\Users\Alice\sim.exe), only escaping immediately before quotes.
        let runEnd = i;
        while (runEnd < cmdStr.length && cmdStr[runEnd] === '\\') runEnd++;
        const count = runEnd - i;
        if (runEnd < cmdStr.length && (cmdStr[runEnd] === '"' || cmdStr[runEnd] === "'")) {
          current += '\\'.repeat(Math.floor(count / 2));
          if (count % 2 === 1) {
            current += cmdStr[runEnd];
            i = runEnd;
          } else {
            i = runEnd - 1;
          }
        } else {
          current += '\\'.repeat(count);
          i = runEnd - 1;
        }
        inToken = true;
        continue;
      }
      if (i + 1 >= cmdStr.length) {
        throw new Error('sim 命令末尾存在悬空反斜杠');
      }
      current += cmdStr[++i];
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (inToken) {
        argv.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new Error(`sim 命令存在未闭合的引号 (${quote})`);
  }
  if (inToken) argv.push(current);
  if (argv.length === 0 || argv[0] === '') {
    throw new Error('sim 命令不能为空');
  }
  return argv;
}

export function normalizeSimCommandArgv(command) {
  if (Array.isArray(command)) {
    if (command.length === 0) {
      throw new Error('simCommand 必须是非空字符串数组');
    }
    return command.map((item, idx) => {
      if (typeof item !== 'string' || item.length === 0 || item.includes('\0')) {
        throw new Error(`simCommand[${idx}] 必须是非空且不含 \\0 的字符串`);
      }
      return item;
    });
  }
  return parseSimCommand(command);
}

export function validateSimSetObject(obj, label = 'sim set') {
  if (!isPlainObject(obj)) {
    throw new Error(`${label} 必须是平面 JSON 对象`);
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${label} 禁止使用保留键名: ${JSON.stringify(key)}`);
    }
  }
  const validated = validateMockObject(obj, label);
  const out = {};
  for (const [k, v] of Object.entries(validated)) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new Error(`${label} 禁止使用保留键名: ${JSON.stringify(k)}`);
    }
    if (typeof v === 'string') {
      assertSafeString(v, `${label} "${k}"`, MAX_SIM_STR_BYTES, { allowEmpty: true });
    }
    out[k] = v;
  }
  if (Object.keys(out).length > MAX_MOCK_ENTRIES) {
    throw new Error(`${label} 项数超过上限 ${MAX_MOCK_ENTRIES}`);
  }
  return out;
}

function normalizePushItem(item, label) {
  if (!isPlainObject(item)) {
    throw new Error(`${label} 必须是对象 { topic, value }`);
  }
  for (const k of Object.keys(item)) {
    if (k !== 'topic' && k !== 'value' && k !== 'type') {
      throw new Error(`${label} 包含未知字段: ${JSON.stringify(k)}`);
    }
  }
  if (Object.hasOwn(item, '__proto__')) {
    throw new Error(`${label} 禁止包含 __proto__`);
  }
  const topic = assertSafeString(item.topic, `${label}.topic`, MAX_SIM_TOPIC_BYTES, { allowEmpty: false });
  if (!Object.prototype.hasOwnProperty.call(item, 'value')) {
    throw new Error(`${label} 缺少 value 字段`);
  }
  const val = item.value;
  let type = item.type;

  if (type === undefined) {
    if (typeof val === 'boolean') {
      type = 'bool';
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error(`${label}.value 必须是有限数`);
      }
      type = Number.isSafeInteger(val) ? 'int' : 'double';
    } else if (typeof val === 'string') {
      assertSafeString(val, `${label}.value`, MAX_SIM_STR_BYTES, { allowEmpty: true });
      type = 'str';
    } else {
      throw new Error(`${label}.value 仅支持 int / double / bool / string`);
    }
  } else if (type === 'int') {
    if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
      throw new Error(`${label}.value 与 type="int" 不匹配`);
    }
  } else if (type === 'double') {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new Error(`${label}.value 与 type="double" 不匹配`);
    }
  } else if (type === 'bool') {
    if (typeof val !== 'boolean') {
      throw new Error(`${label}.value 与 type="bool" 不匹配`);
    }
  } else if (type === 'str') {
    assertSafeString(val, `${label}.value`, MAX_SIM_STR_BYTES, { allowEmpty: true });
  } else {
    throw new Error(`${label}.type 非法: ${JSON.stringify(type)}（仅允许 int | double | bool | str）`);
  }

  return { topic, type, value: val === 0 && type === 'double' ? 0 : val };
}

export function normalizePushField(push, label) {
  if (Array.isArray(push)) {
    return push.map((item, i) => normalizePushItem(item, `${label}[${i}]`));
  }
  return [normalizePushItem(push, label)];
}

/**
 * Strictly validate and normalize a `lvglui-sim-v1` trace object.
 * @param {unknown} trace
 * @param {{maxEvents?: number}} [opts]
 * @returns {{protocol: string, durationMs: number, tickMs: number, events: object[]}}
 */
export function validateSimTrace(trace, { maxEvents = DEFAULT_MAX_SIM_EVENTS } = {}) {
  if (!isPlainObject(trace)) {
    throw new Error('simTrace 必须是 JSON 对象');
  }
  for (const k of Object.keys(trace)) {
    if (k !== 'protocol' && k !== 'durationMs' && k !== 'tickMs' && k !== 'events') {
      throw new Error(`simTrace 包含未知顶层字段: ${JSON.stringify(k)}`);
    }
  }
  if (trace.protocol !== SIM_PROTOCOL) {
    throw new Error(`simTrace.protocol 必须是 ${JSON.stringify(SIM_PROTOCOL)}，收到 ${JSON.stringify(trace.protocol)}`);
  }
  if (!Number.isSafeInteger(trace.durationMs) || trace.durationMs < 0 || trace.durationMs > MAX_SIM_DURATION_MS) {
    throw new Error(`simTrace.durationMs 必须是 0..${MAX_SIM_DURATION_MS} 的整数`);
  }
  if (!Number.isSafeInteger(trace.tickMs) || trace.tickMs < MIN_TICK_MS || trace.tickMs > MAX_TICK_MS) {
    throw new Error(`simTrace.tickMs 必须是 ${MIN_TICK_MS}..${MAX_TICK_MS} 的整数`);
  }
  if (!Array.isArray(trace.events)) {
    throw new Error('simTrace.events 必须是数组');
  }
  if (trace.events.length > maxEvents) {
    throw new Error(`simTrace.events 数量 ${trace.events.length} 超过上限 ${maxEvents}`);
  }

  let prevT = -1;
  const events = trace.events.map((ev, i) => {
    const label = `simTrace.events[${i}]`;
    if (!isPlainObject(ev)) {
      throw new Error(`${label} 必须是对象`);
    }
    for (const k of Object.keys(ev)) {
      if (k !== 't' && k !== 'set' && k !== 'push') {
        throw new Error(`${label} 包含未知字段: ${JSON.stringify(k)}`);
      }
    }
    if (!Number.isSafeInteger(ev.t) || ev.t < 0 || ev.t > MAX_SIM_DURATION_MS) {
      throw new Error(`${label}.t 必须是 0..${MAX_SIM_DURATION_MS} 的整数`);
    }
    if (ev.t > trace.durationMs) {
      throw new Error(`${label}.t (${ev.t}) 超过 durationMs (${trace.durationMs})`);
    }
    if (ev.t < prevT) {
      throw new Error(`${label}.t (${ev.t}) 小于上一事件时间 (${prevT})，必须单调非减`);
    }
    prevT = ev.t;

    const out = { t: ev.t };
    if (ev.set !== undefined) {
      out.set = validateSimSetObject(ev.set, `${label}.set`);
    }
    if (ev.push !== undefined) {
      out.push = normalizePushField(ev.push, `${label}.push`);
    }
    return out;
  });

  return {
    protocol: SIM_PROTOCOL,
    durationMs: trace.durationMs,
    tickMs: trace.tickMs,
    events,
  };
}

export function killProcessTree(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already dead */ }
  }
}

export function appendStderrTail(prev, chunk) {
  const combined = prev + chunk;
  return combined.length <= MAX_STDERR_TAIL ? combined : combined.slice(combined.length - MAX_STDERR_TAIL);
}

/**
 * Validate simulator scalar options shared by CLI, MCP, render, and engine.
 */
export function validateSimOptions({
  durationMs = DEFAULT_SIM_DURATION_MS,
  tickMs = DEFAULT_SIM_TICK_MS,
  timeoutMs = DEFAULT_SIM_TIMEOUT_MS,
  seed = 1,
  maxEvents = DEFAULT_MAX_SIM_EVENTS,
} = {}) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_SIM_DURATION_MS) {
    throw new Error(`simDurationMs 必须是 1..${MAX_SIM_DURATION_MS} 的整数，收到 ${String(durationMs)}`);
  }
  if (!Number.isSafeInteger(tickMs) || tickMs < MIN_TICK_MS || tickMs > MAX_TICK_MS) {
    throw new Error(`tickMs 必须是 ${MIN_TICK_MS}..${MAX_TICK_MS} 的整数，收到 ${String(tickMs)}`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_SIM_TIMEOUT_MS || timeoutMs > MAX_SIM_TIMEOUT_MS) {
    throw new Error(`simTimeoutMs 必须是 ${MIN_SIM_TIMEOUT_MS}..${MAX_SIM_TIMEOUT_MS} 的整数，收到 ${String(timeoutMs)}`);
  }
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xFFFFFFFF) {
    throw new Error(`seed 必须是 0..4294967295 的无符号整数，收到 ${String(seed)}`);
  }
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > 500000) {
    throw new Error(`maxEvents 必须是 1..500000 的整数，收到 ${String(maxEvents)}`);
  }
  return { durationMs, tickMs, timeoutMs, seed, maxEvents };
}

function sameResolvedPath(a, b, platform) {
  try {
    const pa = path.resolve(a);
    const pb = path.resolve(b);
    return platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
  } catch {
    return a === b;
  }
}

/**
 * Build the child-process environment for a simulator process. Appends
 * `<toolRoot>/sdk/python` to the end of any existing PYTHONPATH (matched
 * case-insensitively so Windows `PythonPath` works too) without overriding
 * user entries; suppresses Python bytecode writes unless the caller already
 * configured PYTHONDONTWRITEBYTECODE; and exposes LVGLUI_SDK_DIR,
 * LVGLUI_SDK_NODE (plain path), LVGLUI_SDK_NODE_URL (file:// URL for
 * `await import(process.env.LVGLUI_SDK_NODE_URL)`).
 */
export function buildSimEnv(baseEnv = process.env, { platform = process.platform } = {}) {
  const env = { ...baseEnv };
  const existingKey = Object.keys(env).find((key) => key.toLowerCase() === 'pythonpath');
  const existing = existingKey ? env[existingKey] : undefined;
  const entries = typeof existing === 'string' && existing !== ''
    ? existing.split(path.delimiter)
    : [];
  const hasSdk = entries.some((entry) => entry !== ''
    && sameResolvedPath(entry, SIM_SDK_PYTHON_DIR, platform));
  if (!hasSdk) {
    const next = entries.length === 0
      ? SIM_SDK_PYTHON_DIR
      : `${existing}${existing.endsWith(path.delimiter) ? '' : path.delimiter}${SIM_SDK_PYTHON_DIR}`;
    if (existingKey && existingKey !== 'PYTHONPATH') delete env[existingKey];
    env.PYTHONPATH = next;
  }
  const hasEnvKey = (name) => Object.keys(env).some((key) => key.toLowerCase() === name.toLowerCase());
  if (!hasEnvKey('PYTHONDONTWRITEBYTECODE')) {
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  if (!hasEnvKey('PYTHONUTF8')) {
    env.PYTHONUTF8 = '1';
  }
  if (!hasEnvKey('PYTHONIOENCODING')) {
    env.PYTHONIOENCODING = 'utf-8';
  }
  env.LVGLUI_SDK_DIR = SIM_SDK_DIR;
  env.LVGLUI_SDK_NODE = SIM_SDK_NODE_FILE;
  env.LVGLUI_SDK_NODE_URL = SIM_SDK_NODE_URL;
  return env;
}

/**
 * Run an external sensor simulator process under a strict virtual-clock
 * lockstep JSONL protocol (`lvglui-sim-v1`).
 *
 * @param {{
 *   command: string | string[],
 *   durationMs?: number,
 *   tickMs?: number,
 *   timeoutMs?: number,
 *   seed?: number,
 *   cwd?: string,
 *   maxEvents?: number,
 * }} options
 * @returns {Promise<{simTrace: object, stats: object}>}
 */
export async function runSimulator(options = {}) {
  const argv = normalizeSimCommandArgv(options.command);
  const {
    durationMs,
    tickMs,
    timeoutMs,
    seed,
    maxEvents,
  } = validateSimOptions(options);
  const cwd = options.cwd ?? process.cwd();

  const startedAt = Date.now();
  const env = {
    ...buildSimEnv(process.env),
    LVGLUI_PROTOCOL: SIM_PROTOCOL,
    LVGLUI_SEED: String(seed),
    LVGLUI_DURATION_MS: String(durationMs),
    LVGLUI_TICK_MS: String(tickMs),
  };

  return await new Promise((resolve, reject) => {
    let settled = false;
    let failedError = null;
    let stderrTail = '';
    let lineNo = 0;
    let mode = 'active'; // 'active' | 'tick'
    let firstLineChecked = false;
    let tickInterval = tickMs;
    let curT = 0;
    let lastTickSent = null;
    let hostDoneSent = false;
    let childDoneSent = false;
    let ending = false;
    let gracefulTimer = null;
    let events = [];
    let setOps = 0;
    let pushOps = 0;
    let stdoutChunks = [];
    let stdoutPendingBytes = 0;
    let traceBytes = Buffer.byteLength(
      JSON.stringify({ protocol: SIM_PROTOCOL, durationMs, tickMs, events: [] }),
      'utf8',
    );

    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      reject(new Error(`无法启动模拟进程 ${JSON.stringify(argv[0])}: ${e.message}`));
      return;
    }

    const clearTimers = () => {
      clearTimeout(wallTimer);
      if (gracefulTimer) {
        clearTimeout(gracefulTimer);
        gracefulTimer = null;
      }
    };

    const failNow = (message) => {
      if (settled) return;
      settled = true;
      failedError = new Error(stderrTail ? `${message}\n[sim stderr]\n${stderrTail.trim()}` : message);
      clearTimers();
      stdoutChunks = [];
      stdoutPendingBytes = 0;
      try { child.stdout.destroy(); } catch { /* ignore */ }
      killProcessTree(child);
      reject(failedError);
    };

    const finishOk = (exitCode = 0) => {
      if (settled) return;
      settled = true;
      clearTimers();
      stdoutChunks = [];
      stdoutPendingBytes = 0;
      const simTrace = {
        protocol: SIM_PROTOCOL,
        durationMs,
        tickMs,
        events,
      };
      resolve({
        simTrace,
        stats: {
          mode,
          durationMs,
          tickMs,
          eventCount: events.length,
          setOps,
          pushOps,
          exitCode,
          elapsedMs: Date.now() - startedAt,
        },
      });
    };

    const wallTimer = setTimeout(() => {
      failNow(`模拟进程超时（墙钟上限 ${timeoutMs} ms）`);
    }, timeoutMs);

    const writeToChild = (obj) => {
      if (settled || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        // Ignore EPIPE when child already exited.
      }
    };

    const beginGracefulEnd = () => {
      if (ending) return;
      ending = true;
      try { child.stdin.end(); } catch { /* ignore */ }
      gracefulTimer = setTimeout(() => {
        if (!settled) killProcessTree(child);
      }, GRACEFUL_EXIT_MS);
    };

    const recordEvent = (t, setObj, pushArr) => {
      if (!setObj && !pushArr) return;
      if (events.length >= maxEvents) {
        throw new Error(`模拟事件数超过上限 ${maxEvents}`);
      }
      const ev = { t };
      let addSetOps = 0;
      let addPushOps = 0;
      if (setObj) {
        ev.set = setObj;
        addSetOps = Object.keys(setObj).length;
      }
      if (pushArr) {
        ev.push = pushArr;
        addPushOps = pushArr.length;
      }
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + (events.length > 0 ? 1 : 0);
      if (traceBytes + evBytes > MAX_SIM_FILE_BYTES) {
        throw new Error(`模拟 trace 累积体积超过上限 ${MAX_SIM_FILE_BYTES} 字节`);
      }
      traceBytes += evBytes;
      setOps += addSetOps;
      pushOps += addPushOps;
      events.push(ev);
    };

    child.stdin.on('error', () => {
      // Child closed stdin early; exit handler or line handler reports status.
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = appendStderrTail(stderrTail, chunk);
    });

    child.on('error', (err) => {
      failNow(`模拟进程启动失败 (${argv[0]}): ${err.message}`);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const why = code !== null ? `exit ${code}` : `signal ${signal}`;
        failNow(`模拟进程异常退出 (${why})`);
        return;
      }
      finishOk(0);
    });

    const sendNextTick = () => {
      const t = lastTickSent === null ? 0 : lastTickSent + tickInterval;
      if (t > durationMs) {
        beginGracefulEnd();
        return;
      }
      const dt = lastTickSent === null ? 0 : (t - lastTickSent);
      lastTickSent = t;
      curT = t;
      const done = (t + tickInterval > durationMs) || t >= durationMs;
      writeToChild({ t, dt, done, events: [] });
    };

    const handleStdoutLine = (lineBuf) => {
      if (settled) return;
      const trimmedBuf = (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0D)
        ? lineBuf.subarray(0, lineBuf.length - 1)
        : lineBuf;
      const rawLine = trimmedBuf.toString('utf8');
      lineNo++;
      const trimmed = rawLine.trim();
      if (trimmed === '') return;

      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (e) {
        failNow(`模拟输出第 ${lineNo} 行不是合法 JSON: ${e.message}`);
        return;
      }
      if (!isPlainObject(msg)) {
        failNow(`模拟输出第 ${lineNo} 行必须是 JSON 对象`);
        return;
      }

      if (!firstLineChecked) {
        firstLineChecked = true;
        if (msg.hello === 'tick') {
          for (const k of Object.keys(msg)) {
            if (k !== 'hello' && k !== 'interval') {
              failNow(`模拟输出第 ${lineNo} 行 hello 握手包含未知字段: ${JSON.stringify(k)}`);
              return;
            }
          }
          if (msg.interval !== undefined) {
            if (!Number.isSafeInteger(msg.interval) || msg.interval < 1 || msg.interval > 60000) {
              failNow(`模拟输出第 ${lineNo} 行 interval 必须是 1..60000 的整数`);
              return;
            }
            tickInterval = msg.interval;
          }
          mode = 'tick';
          sendNextTick();
          return;
        }
      }

      if (childDoneSent || (mode === 'tick' && ending)) {
        failNow(`模拟输出第 ${lineNo} 行在 done 之后继续发送数据`);
        return;
      }

      try {
        if (mode === 'tick') {
          for (const k of Object.keys(msg)) {
            if (k !== 'set' && k !== 'push' && k !== 'done') {
              throw new Error(`tick 模式未知字段: ${JSON.stringify(k)}`);
            }
          }
          const setObj = msg.set !== undefined ? validateSimSetObject(msg.set, `第 ${lineNo} 行 set`) : null;
          const pushArr = msg.push !== undefined ? normalizePushField(msg.push, `第 ${lineNo} 行 push`) : null;
          if (msg.done !== undefined && typeof msg.done !== 'boolean') {
            throw new Error('done 必须是 boolean');
          }
          recordEvent(curT, setObj, pushArr);
          if (msg.done === true) {
            childDoneSent = true;
            beginGracefulEnd();
          } else if (curT >= durationMs || (lastTickSent !== null && lastTickSent + tickInterval > durationMs)) {
            beginGracefulEnd();
          } else {
            sendNextTick();
          }
          return;
        }

        // Active `for`-loop mode.
        for (const k of Object.keys(msg)) {
          if (k !== 'at' && k !== 'set' && k !== 'push' && k !== 'wait' && k !== 'done') {
            throw new Error(`未知字段: ${JSON.stringify(k)}`);
          }
        }
        if (hostDoneSent && msg.wait !== undefined) {
          throw new Error('已达到 durationMs，不能在收到 done 之后继续 wait');
        }
        if (msg.at !== undefined) {
          if (!Number.isSafeInteger(msg.at) || msg.at < curT || msg.at > durationMs) {
            throw new Error(`at (${String(msg.at)}) 必须是 ${curT}..${durationMs} 之间的整数`);
          }
          curT = msg.at;
        }
        const setObj = msg.set !== undefined ? validateSimSetObject(msg.set, `第 ${lineNo} 行 set`) : null;
        const pushArr = msg.push !== undefined ? normalizePushField(msg.push, `第 ${lineNo} 行 push`) : null;
        if (msg.done !== undefined && typeof msg.done !== 'boolean') {
          throw new Error('done 必须是 boolean');
        }
        recordEvent(curT, setObj, pushArr);

        if (msg.wait !== undefined) {
          if (!Number.isSafeInteger(msg.wait) || msg.wait < 1) {
            throw new Error(`wait 必须是正整数 ms，收到 ${String(msg.wait)}`);
          }
          const nextT = Math.min(durationMs, curT + msg.wait);
          const dt = nextT - curT;
          curT = nextT;
          const done = msg.done === true || curT >= durationMs;
          writeToChild({ t: curT, dt, done, events: [] });
          if (msg.done === true) {
            childDoneSent = true;
            beginGracefulEnd();
          } else if (done) {
            // Host notified durationMs reached; allow the script to emit final
            // events at t == durationMs and its closing { done: true }.
            hostDoneSent = true;
            if (!gracefulTimer) {
              gracefulTimer = setTimeout(() => {
                if (!settled) killProcessTree(child);
              }, GRACEFUL_EXIT_MS);
            }
          }
        } else if (msg.done === true) {
          childDoneSent = true;
          beginGracefulEnd();
        }
      } catch (e) {
        failNow(`模拟输出第 ${lineNo} 行协议错误: ${e.message}`);
      }
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < buf.length && !settled) {
        const nl = buf.indexOf(0x0A, offset);
        if (nl === -1) {
          const restLen = buf.length - offset;
          if (stdoutPendingBytes + restLen > MAX_SIM_LINE_BYTES) {
            stdoutChunks = [];
            stdoutPendingBytes = 0;
            failNow(`模拟输出单行超过上限 ${MAX_SIM_LINE_BYTES} 字节`);
            return;
          }
          stdoutChunks.push(buf.subarray(offset));
          stdoutPendingBytes += restLen;
          return;
        }
        const segLen = nl - offset;
        if (stdoutPendingBytes + segLen > MAX_SIM_LINE_BYTES) {
          stdoutChunks = [];
          stdoutPendingBytes = 0;
          failNow(`模拟输出单行超过上限 ${MAX_SIM_LINE_BYTES} 字节`);
          return;
        }
        const seg = buf.subarray(offset, nl);
        let lineBuf;
        if (stdoutChunks.length === 0) {
          lineBuf = seg;
        } else {
          stdoutChunks.push(seg);
          lineBuf = Buffer.concat(stdoutChunks, stdoutPendingBytes + segLen);
          stdoutChunks = [];
          stdoutPendingBytes = 0;
        }
        offset = nl + 1;
        handleStdoutLine(lineBuf);
      }
    });

    child.stdout.on('end', () => {
      if (settled || stdoutPendingBytes === 0) return;
      const lineBuf = stdoutChunks.length === 1
        ? stdoutChunks[0]
        : Buffer.concat(stdoutChunks, stdoutPendingBytes);
      stdoutChunks = [];
      stdoutPendingBytes = 0;
      handleStdoutLine(lineBuf);
    });
  });
}

export function attachLineReader(stream, { maxLineBytes, onLine, onError }) {
  let chunks = [];
  let pendingBytes = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    chunks = [];
    pendingBytes = 0;
  };

  stream.on('data', (chunk) => {
    if (stopped) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < buf.length && !stopped) {
      const nl = buf.indexOf(0x0A, offset);
      if (nl === -1) {
        const restLen = buf.length - offset;
        if (pendingBytes + restLen > maxLineBytes) {
          stop();
          onError(`单行输出超过上限 ${maxLineBytes} 字节`);
          return;
        }
        chunks.push(buf.subarray(offset));
        pendingBytes += restLen;
        return;
      }
      const segLen = nl - offset;
      if (pendingBytes + segLen > maxLineBytes) {
        stop();
        onError(`单行输出超过上限 ${maxLineBytes} 字节`);
        return;
      }
      const seg = buf.subarray(offset, nl);
      let lineBuf;
      if (chunks.length === 0) {
        lineBuf = seg;
      } else {
        chunks.push(seg);
        lineBuf = Buffer.concat(chunks, pendingBytes + segLen);
        chunks = [];
        pendingBytes = 0;
      }
      offset = nl + 1;
      const trimmedBuf = (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0D)
        ? lineBuf.subarray(0, lineBuf.length - 1)
        : lineBuf;
      onLine(trimmedBuf.toString('utf8'));
    }
  });

  stream.on('end', () => {
    if (stopped || pendingBytes === 0) return;
    const lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, pendingBytes);
    chunks = [];
    pendingBytes = 0;
    const trimmedBuf = (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0D)
      ? lineBuf.subarray(0, lineBuf.length - 1)
      : lineBuf;
    onLine(trimmedBuf.toString('utf8'));
  });

  return { stop };
}

export function writeJsonLine(stream, obj) {
  if (!stream || stream.destroyed || !stream.writable) return false;
  try {
    stream.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a live bidirectional lockstep simulation bridging `shot.exe --sim-live`
 * and an external simulator script over pure stdio JSONL pipes (zero OS spawn
 * logic in C). Supports both active (`send`/`push`/`wait`/`at`/`done`) and
 * passive (`runTick`) scripts, and remains 100% compatible with legacy one-way
 * scripts that emit data and exit without reading ack events.
 *
 * @param {{
 *   shotPath: string,
 *   shotArgs: string[],
 *   command: string | string[],
 *   durationMs?: number,
 *   tickMs?: number,
 *   timeoutMs?: number,
 *   seed?: number,
 *   cwd?: string,
 *   maxEvents?: number,
 *   maxEmittedEvents?: number,
 * }} options
 * @returns {Promise<{
 *   shotResult: { elapsed: number, status: number, error: null, stdout: string, stderr: string },
 *   simTrace: object,
 *   emittedEvents: Array<{t: number, topic: string, value: any}>,
 *   emittedCount: number,
 *   emittedDropped: number,
 *   emittedTopics: string[],
 *   stats: object,
 * }>}
 */
export async function runLiveBidirectionalSim(options = {}) {
  if (typeof options.shotPath !== 'string' || options.shotPath === '') {
    throw new Error('shotPath 必须是非空字符串');
  }
  const shotArgs = Array.isArray(options.shotArgs) ? options.shotArgs : [];
  const argv = normalizeSimCommandArgv(options.command);
  const {
    durationMs,
    tickMs,
    timeoutMs,
    seed,
    maxEvents,
  } = validateSimOptions(options);
  const maxEmittedEvents = Number.isSafeInteger(options.maxEmittedEvents) && options.maxEmittedEvents > 0
    ? options.maxEmittedEvents
    : DEFAULT_MAX_EMITTED_EVENTS;
  const cwd = options.cwd ?? process.cwd();

  const startedAt = Date.now();
  const simEnv = {
    ...buildSimEnv(process.env),
    LVGLUI_PROTOCOL: SIM_PROTOCOL,
    LVGLUI_SEED: String(seed),
    LVGLUI_DURATION_MS: String(durationMs),
    LVGLUI_TICK_MS: String(tickMs),
  };

  return await new Promise((resolve, reject) => {
    let settled = false;
    let wallTimer = null;
    let simGracefulTimer = null;
    let shotChild = null;
    let simChild = null;
    let shotReader = null;
    let simReader = null;
    let shotStderrTail = '';
    let simStderrTail = '';
    const shotStdoutLines = [];
    let shotStdoutBytes = 0;
    const MAX_CAPTURED_SHOT_STDOUT = 2 * 1024 * 1024;
    let shotClosed = false;
    let shotExitCode = null;
    let shotExitSignal = null;
    let shotCloseWaiter = null;
    let simClosed = false;
    let simExitCode = null;
    let simExitSignal = null;
    let simExitWaiter = null;
    let shotResWaiter = null;
    let finishing = false;

    // Simulation state
    let lineNo = 0;
    let mode = 'active';
    let firstLineChecked = false;
    let tickInterval = tickMs;
    let curT = 0;
    let lastTickSent = null;
    let hostDoneSent = false;
    let childDoneSent = false;
    let simEnding = false;
    let pendingSet = null;
    let pendingPush = [];
    let pendingTickEvents = [];
    let pendingInitEvents = [];
    let shotInited = false;
    const events = [];
    let setOps = 0;
    let pushOps = 0;
    let traceBytes = Buffer.byteLength(
      JSON.stringify({ protocol: SIM_PROTOCOL, durationMs, tickMs, events: [] }),
      'utf8',
    );
    const emittedEvents = [];
    let emittedCount = 0;
    let emittedLocalDropped = 0;
    let emittedShotDropped = 0;
    const emittedTopicsSet = new Set();

    const clearTimers = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      if (simGracefulTimer) {
        clearTimeout(simGracefulTimer);
        simGracefulTimer = null;
      }
    };

    const buildPartialSimMeta = () => ({
      command: Array.isArray(options.command) ? options.command : String(options.command),
      mode,
      bridgeMode: 'live',
      eventCount: events.length,
      setOps,
      pushOps,
      emittedCount,
      emittedDropped: emittedShotDropped + emittedLocalDropped,
      emittedTopics: [...emittedTopicsSet].sort(),
    });

    const buildFinalSimTrace = () => {
      const maxEvT = events.reduce((m, ev) => (ev.t > m ? ev.t : m), 0);
      return {
        protocol: SIM_PROTOCOL,
        durationMs: Math.max(durationMs, maxEvT),
        tickMs,
        events,
      };
    };

    const failNow = (message, { isShotFailure = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimers();
      shotReader?.stop();
      simReader?.stop();
      const parts = [message];
      if (simStderrTail.trim()) parts.push(`[sim stderr]\n${simStderrTail.trim()}`);
      if (shotStderrTail.trim()) parts.push(`[shot stderr]\n${shotStderrTail.trim()}`);
      const err = new Error(parts.join('\n'));
      err.isShotFailure = Boolean(isShotFailure || (shotClosed && shotExitCode !== null && shotExitCode !== 0));
      err.shotExitCode = shotExitCode;
      err.shotStdout = shotStdoutLines.join('\n');
      err.shotStderr = shotStderrTail;
      err.partialSimTrace = buildFinalSimTrace();
      err.partialSimMeta = buildPartialSimMeta();
      if (shotResWaiter) {
        const w = shotResWaiter;
        shotResWaiter = null;
        w.reject(err);
      }
      if (shotCloseWaiter) {
        const w = shotCloseWaiter;
        shotCloseWaiter = null;
        w.reject(err);
      }
      if (simExitWaiter) {
        const w = simExitWaiter;
        simExitWaiter = null;
        w.reject(err);
      }
      try { shotChild?.stdout?.destroy(); } catch { /* ignore */ }
      try { simChild?.stdout?.destroy(); } catch { /* ignore */ }
      try { shotChild?.stdin?.destroy(); } catch { /* ignore */ }
      try { simChild?.stdin?.destroy(); } catch { /* ignore */ }
      killProcessTree(simChild);
      killProcessTree(shotChild);
      reject(err);
    };

    const recordInboundEvent = (t, setObj, pushArr) => {
      if (!setObj && (!pushArr || pushArr.length === 0)) return;
      if (events.length >= maxEvents) {
        throw new Error(`模拟事件数超过上限 ${maxEvents}`);
      }
      const ev = { t };
      let addSetOps = 0;
      let addPushOps = 0;
      if (setObj) {
        ev.set = setObj;
        addSetOps = Object.keys(setObj).length;
      }
      if (pushArr && pushArr.length > 0) {
        ev.push = pushArr;
        addPushOps = pushArr.length;
      }
      const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + (events.length > 0 ? 1 : 0);
      if (traceBytes + evBytes > MAX_SIM_FILE_BYTES) {
        throw new Error(`模拟 trace 累积体积超过上限 ${MAX_SIM_FILE_BYTES} 字节`);
      }
      traceBytes += evBytes;
      setOps += addSetOps;
      pushOps += addPushOps;
      events.push(ev);
    };

    const recordEmittedBatch = (arr) => {
      if (!Array.isArray(arr)) return [];
      const clean = [];
      for (const item of arr) {
        if (!isPlainObject(item) || typeof item.topic !== 'string') continue;
        const ev = {
          t: Number.isSafeInteger(item.t) && item.t >= 0 ? item.t : curT,
          topic: item.topic,
          value: item.value,
        };
        emittedCount++;
        emittedTopicsSet.add(ev.topic);
        if (emittedEvents.length < maxEmittedEvents) {
          emittedEvents.push(ev);
        } else {
          emittedLocalDropped++;
        }
        clean.push(ev);
      }
      return clean;
    };

    const waitShotResponse = () => new Promise((res, rej) => {
      if (settled) {
        rej(new Error('live session already closed'));
        return;
      }
      if (shotClosed) {
        rej(new Error(`shot.exe 提前退出 (code=${shotExitCode}, signal=${shotExitSignal})`));
        return;
      }
      shotResWaiter = { resolve: res, reject: rej };
    });

    const waitShotClose = () => {
      if (shotClosed) return Promise.resolve();
      return new Promise((res, rej) => {
        shotCloseWaiter = { resolve: res, reject: rej };
      });
    };

    const ensureShotInit = async (setObj, pushArr) => {
      if (shotInited) return [];
      if (settled) throw new Error('live session already closed');
      const hasSet = setObj && Object.keys(setObj).length > 0;
      const hasPush = Array.isArray(pushArr) && pushArr.length > 0;
      if (hasSet || hasPush) {
        recordInboundEvent(0, hasSet ? setObj : null, hasPush ? pushArr : null);
      }
      const cmd = { cmd: 'init' };
      if (hasSet) cmd.set = setObj;
      if (hasPush) cmd.push = pushArr;
      const waitPromise = waitShotResponse();
      if (!writeJsonLine(shotChild.stdin, cmd)) {
        throw new Error('向 shot.exe 发送 init 指令失败（管道已关闭）');
      }
      const res = await waitPromise;
      if (!isPlainObject(res) || res.ok !== true || !Number.isSafeInteger(res.t) || res.t < 0) {
        throw new Error(`shot.exe 返回无效 init 响应: ${JSON.stringify(res)}`);
      }
      shotInited = true;
      curT = res.t;
      return recordEmittedBatch(res.events);
    };

    const shotStep = async (targetT, setObj, pushArr) => {
      if (settled) throw new Error('live session already closed');
      const hasSet = setObj && Object.keys(setObj).length > 0;
      const hasPush = Array.isArray(pushArr) && pushArr.length > 0;
      if (hasSet || hasPush) {
        recordInboundEvent(curT, hasSet ? setObj : null, hasPush ? pushArr : null);
      }
      const cmd = { cmd: 'step', t: Math.max(curT, targetT) };
      if (hasSet) cmd.set = setObj;
      if (hasPush) cmd.push = pushArr;
      const waitPromise = waitShotResponse();
      if (!writeJsonLine(shotChild.stdin, cmd)) {
        throw new Error('向 shot.exe 发送 step 指令失败（管道已关闭）');
      }
      const res = await waitPromise;
      if (!isPlainObject(res) || res.ok !== true || !Number.isSafeInteger(res.t) || res.t < 0) {
        throw new Error(`shot.exe 返回无效 step 响应: ${JSON.stringify(res)}`);
      }
      curT = res.t;
      const evs = recordEmittedBatch(res.events);
      return { t: curT, events: evs };
    };

    const shotFinish = async () => {
      if (settled) return;
      finishing = true;
      const waitPromise = waitShotResponse();
      if (!writeJsonLine(shotChild.stdin, { cmd: 'finish' })) {
        throw new Error('向 shot.exe 发送 finish 指令失败（管道已关闭）');
      }
      const res = await waitPromise;
      if (!isPlainObject(res) || res.done !== true || !Number.isSafeInteger(res.t) || res.t < 0) {
        throw new Error(`shot.exe 返回无效 finish 响应: ${JSON.stringify(res)}`);
      }
      curT = res.t;
      recordEmittedBatch(res.events);
      if (Number.isSafeInteger(res.emittedTotal) && res.emittedTotal > emittedCount) {
        emittedCount = res.emittedTotal;
      }
      if (Number.isSafeInteger(res.emittedDropped) && res.emittedDropped > 0) {
        emittedShotDropped = res.emittedDropped;
      }
      try { shotChild.stdin.end(); } catch { /* ignore */ }
      await waitShotClose();
    };

    const beginSimGracefulEnd = () => {
      if (simEnding) return;
      simEnding = true;
      try { simChild?.stdin?.end(); } catch { /* ignore */ }
      if (!simGracefulTimer) {
        simGracefulTimer = setTimeout(() => {
          if (!settled && !simClosed) killProcessTree(simChild);
        }, GRACEFUL_EXIT_MS);
      }
    };

    const sendNextTick = () => {
      const t = lastTickSent === null ? curT : Math.max(curT, lastTickSent + tickInterval);
      if (t > durationMs) {
        beginSimGracefulEnd();
        return;
      }
      const dt = lastTickSent === null ? 0 : (t - lastTickSent);
      lastTickSent = t;
      const done = (t + tickInterval > durationMs) || t >= durationMs;
      const evs = pendingTickEvents;
      pendingTickEvents = [];
      writeJsonLine(simChild.stdin, { t, dt, done, events: evs });
    };

    let lineChain = Promise.resolve();

    const processSimLine = async (rawLine) => {
      if (settled) return;
      lineNo++;
      const trimmed = rawLine.trim();
      if (trimmed === '') return;

      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (e) {
        throw new Error(`模拟输出第 ${lineNo} 行不是合法 JSON: ${e.message}`);
      }
      if (!isPlainObject(msg)) {
        throw new Error(`模拟输出第 ${lineNo} 行必须是 JSON 对象`);
      }

      if (!firstLineChecked) {
        firstLineChecked = true;
        if (msg.hello === 'tick') {
          for (const k of Object.keys(msg)) {
            if (k !== 'hello' && k !== 'interval') {
              throw new Error(`模拟输出第 ${lineNo} 行 hello 握手包含未知字段: ${JSON.stringify(k)}`);
            }
          }
          if (msg.interval !== undefined) {
            if (!Number.isSafeInteger(msg.interval) || msg.interval < 1 || msg.interval > 60000) {
              throw new Error(`模拟输出第 ${lineNo} 行 interval 必须是 1..60000 的整数`);
            }
            tickInterval = msg.interval;
          }
          mode = 'tick';
          sendNextTick();
          return;
        }
      }

      if (childDoneSent || (mode === 'tick' && simEnding)) {
        throw new Error(`模拟输出第 ${lineNo} 行在 done 之后继续发送数据`);
      }

      if (mode === 'tick') {
        for (const k of Object.keys(msg)) {
          if (k !== 'set' && k !== 'push' && k !== 'done') {
            throw new Error(`tick 模式未知字段: ${JSON.stringify(k)}`);
          }
        }
        const setObj = msg.set !== undefined ? validateSimSetObject(msg.set, `第 ${lineNo} 行 set`) : null;
        const pushArr = msg.push !== undefined ? normalizePushField(msg.push, `第 ${lineNo} 行 push`) : null;
        if (msg.done !== undefined && typeof msg.done !== 'boolean') {
          throw new Error('done 必须是 boolean');
        }
        const hasOps = Boolean((setObj && Object.keys(setObj).length > 0) || (pushArr && pushArr.length > 0));
        if (!shotInited) {
          const initEvs = await ensureShotInit(setObj, pushArr);
          if (msg.done === true) {
            childDoneSent = true;
            beginSimGracefulEnd();
          } else if (curT >= durationMs || (lastTickSent !== null && lastTickSent + tickInterval > durationMs)) {
            beginSimGracefulEnd();
          } else {
            const nextTarget = Math.min(durationMs, curT + tickInterval);
            const stepRes = await shotStep(nextTarget, null, null);
            pendingTickEvents = [...initEvs, ...stepRes.events];
            sendNextTick();
          }
          return;
        }
        if (msg.done === true) {
          if (hasOps) await shotStep(curT, setObj, pushArr);
          childDoneSent = true;
          beginSimGracefulEnd();
        } else if (curT >= durationMs || (lastTickSent !== null && lastTickSent + tickInterval > durationMs)) {
          if (hasOps || curT < durationMs) {
            await shotStep(durationMs, setObj, pushArr);
          }
          beginSimGracefulEnd();
        } else {
          const nextTarget = Math.min(durationMs, curT + tickInterval);
          const stepRes = await shotStep(nextTarget, setObj, pushArr);
          pendingTickEvents = stepRes.events;
          sendNextTick();
        }
        return;
      }

      // Active mode: buffer consecutive set/push at current curT until wait/at/done.
      for (const k of Object.keys(msg)) {
        if (k !== 'at' && k !== 'set' && k !== 'push' && k !== 'wait' && k !== 'done') {
          throw new Error(`未知字段: ${JSON.stringify(k)}`);
        }
      }
      if (hostDoneSent && msg.wait !== undefined) {
        throw new Error('已达到 durationMs，不能在收到 done 之后继续 wait');
      }
      if (msg.at !== undefined) {
        if (!Number.isSafeInteger(msg.at) || msg.at < curT || msg.at > durationMs) {
          throw new Error(`at (${String(msg.at)}) 必须是 ${curT}..${durationMs} 之间的整数`);
        }
        if (msg.at > curT) {
          const s = pendingSet;
          const p = pendingPush.length > 0 ? pendingPush : null;
          pendingSet = null;
          pendingPush = [];
          if (!shotInited) {
            const initEvs = await ensureShotInit(s, p);
            pendingInitEvents.push(...initEvs);
            await shotStep(msg.at, null, null);
          } else {
            await shotStep(msg.at, s, p);
          }
        }
      }
      if (msg.set !== undefined) {
        const setObj = validateSimSetObject(msg.set, `第 ${lineNo} 行 set`);
        const merged = pendingSet ? { ...pendingSet, ...setObj } : { ...setObj };
        if (Object.keys(merged).length > MAX_MOCK_ENTRIES) {
          throw new Error(`第 ${lineNo} 行 set 累计键数超过上限 ${MAX_MOCK_ENTRIES}`);
        }
        pendingSet = merged;
      }
      if (msg.push !== undefined) {
        const pushArr = normalizePushField(msg.push, `第 ${lineNo} 行 push`);
        pendingPush.push(...pushArr);
      }
      if (msg.done !== undefined && typeof msg.done !== 'boolean') {
        throw new Error('done 必须是 boolean');
      }

      if (msg.wait !== undefined) {
        if (!Number.isSafeInteger(msg.wait) || msg.wait < 1) {
          throw new Error(`wait 必须是正整数 ms，收到 ${String(msg.wait)}`);
        }
        const prevT = curT;
        const nextT = Math.min(durationMs, curT + msg.wait);
        const s = pendingSet;
        const p = pendingPush.length > 0 ? pendingPush : null;
        pendingSet = null;
        pendingPush = [];
        let allEvs;
        let finalStepT;
        if (!shotInited) {
          const initEvs = await ensureShotInit(s, p);
          const stepRes = await shotStep(nextT, null, null);
          allEvs = [...pendingInitEvents, ...initEvs, ...stepRes.events];
          pendingInitEvents = [];
          finalStepT = stepRes.t;
        } else {
          const stepRes = await shotStep(nextT, s, p);
          allEvs = [...pendingInitEvents, ...stepRes.events];
          pendingInitEvents = [];
          finalStepT = stepRes.t;
        }
        const dt = finalStepT - prevT;
        const done = msg.done === true || finalStepT >= durationMs;
        writeJsonLine(simChild.stdin, {
          ok: true,
          t: finalStepT,
          dt,
          done,
          events: allEvs,
        });
        if (msg.done === true) {
          childDoneSent = true;
          beginSimGracefulEnd();
        } else if (done) {
          hostDoneSent = true;
          if (!simGracefulTimer) {
            simGracefulTimer = setTimeout(() => {
              if (!settled && !simClosed) killProcessTree(simChild);
            }, GRACEFUL_EXIT_MS);
          }
        }
      } else if (msg.done === true) {
        childDoneSent = true;
        beginSimGracefulEnd();
      }
    };

    const enqueueSimLine = (rawLine) => {
      lineChain = lineChain.then(
        () => processSimLine(rawLine),
        () => undefined,
      ).catch((e) => {
        failNow(`模拟输出第 ${lineNo} 行协议错误: ${e.message}`, { isShotFailure: Boolean(e?.isShotFailure) });
      });
    };

    const finishAll = async () => {
      try {
        await lineChain;
        if (settled) return;
        const s = pendingSet;
        const p = pendingPush.length > 0 ? pendingPush : null;
        pendingSet = null;
        pendingPush = [];
        if (!shotInited) {
          await ensureShotInit(s, p);
        } else if (s || p) {
          await shotStep(curT, s, p);
        }
        if (settled) return;
        await shotFinish();
        if (settled) return;
        if (shotExitCode !== 0) {
          const why = shotExitCode !== null ? `exit ${shotExitCode}` : `signal ${shotExitSignal}`;
          failNow(`shot.exe 异常退出 (${why})`, { isShotFailure: true });
          return;
        }
        settled = true;
        clearTimers();
        shotReader?.stop();
        simReader?.stop();
        const emittedTopics = [...emittedTopicsSet].sort();
        const emittedDropped = emittedShotDropped + emittedLocalDropped;
        const finalSimTrace = buildFinalSimTrace();
        resolve({
          shotResult: {
            elapsed: Date.now() - startedAt,
            status: shotExitCode,
            error: null,
            stdout: shotStdoutLines.join('\n'),
            stderr: shotStderrTail,
          },
          simTrace: finalSimTrace,
          emittedEvents,
          emittedCount,
          emittedDropped,
          emittedTopics,
          stats: {
            mode,
            bridgeMode: 'live',
            durationMs: finalSimTrace.durationMs,
            tickMs,
            eventCount: events.length,
            setOps,
            pushOps,
            emittedCount,
            emittedDropped,
            emittedTopics,
            exitCode: 0,
            elapsedMs: Date.now() - startedAt,
          },
        });
      } catch (e) {
        failNow(e.message, { isShotFailure: Boolean(e?.isShotFailure) });
      }
    };

    const startSimProcess = () => {
      if (settled) return;
      try {
        simChild = spawn(argv[0], argv.slice(1), {
          cwd,
          env: simEnv,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
      } catch (e) {
        failNow(`无法启动模拟进程 ${JSON.stringify(argv[0])}: ${e.message}`);
        return;
      }
      simChild.stdin.on('error', () => { /* EPIPE handled by close/exit */ });
      simChild.stderr.setEncoding('utf8');
      simChild.stderr.on('data', (chunk) => {
        simStderrTail = appendStderrTail(simStderrTail, chunk);
      });
      simChild.on('error', (err) => {
        failNow(`模拟进程启动失败 (${argv[0]}): ${err.message}`);
      });
      simChild.on('close', (code, signal) => {
        simClosed = true;
        simExitCode = code;
        simExitSignal = signal;
        if (simExitWaiter) {
          const w = simExitWaiter;
          simExitWaiter = null;
          w.resolve();
        }
        if (settled) return;
        if (code !== 0) {
          const why = code !== null ? `exit ${code}` : `signal ${signal}`;
          failNow(`模拟进程异常退出 (${why})`);
          return;
        }
        void finishAll();
      });
      simReader = attachLineReader(simChild.stdout, {
        maxLineBytes: MAX_SIM_LINE_BYTES,
        onLine: enqueueSimLine,
        onError: (msg) => failNow(`模拟输出${msg}`),
      });
    };

    wallTimer = setTimeout(() => {
      failNow(`双向仿真会话超时（墙钟上限 ${timeoutMs} ms）`);
    }, timeoutMs);

    try {
      shotChild = spawn(options.shotPath, shotArgs, {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      failNow(`无法启动 shot.exe (${options.shotPath}): ${e.message}`);
      return;
    }

    shotChild.stdin.on('error', () => { /* EPIPE handled by close/waiter */ });
    shotChild.stderr.setEncoding('utf8');
    shotChild.stderr.on('data', (chunk) => {
      shotStderrTail = appendStderrTail(shotStderrTail, chunk);
    });
    shotChild.on('error', (err) => {
      failNow(`shot.exe 启动失败: ${err.message}`);
    });
    shotChild.on('close', (code, signal) => {
      shotClosed = true;
      shotExitCode = code;
      shotExitSignal = signal;
      if (shotCloseWaiter) {
        const w = shotCloseWaiter;
        shotCloseWaiter = null;
        w.resolve();
      }
      if (settled) return;
      if (shotResWaiter) {
        const w = shotResWaiter;
        shotResWaiter = null;
        const exitErr = new Error(`shot.exe 提前退出 (code=${code}, signal=${signal})`);
        exitErr.isShotFailure = true;
        w.reject(exitErr);
        return;
      }
      if (!finishing) {
        const why = code !== null ? `exit ${code}` : `signal ${signal}`;
        failNow(`shot.exe 非预期退出 (${why})`, { isShotFailure: true });
      }
    });

    const handleShotLine = (line) => {
      if (settled) return;
      if (!line.startsWith(LIVE_RES_PREFIX)) {
        if (shotStdoutBytes + line.length + 1 <= MAX_CAPTURED_SHOT_STDOUT) {
          shotStdoutLines.push(line);
          shotStdoutBytes += line.length + 1;
        }
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(line.slice(LIVE_RES_PREFIX.length));
      } catch (e) {
        failNow(`shot.exe live 响应不是合法 JSON: ${e.message}`);
        return;
      }
      if (shotResWaiter) {
        const w = shotResWaiter;
        shotResWaiter = null;
        w.resolve(parsed);
      }
    };

    shotReader = attachLineReader(shotChild.stdout, {
      maxLineBytes: MAX_SHOT_LIVE_LINE_BYTES,
      onLine: handleShotLine,
      onError: (msg) => failNow(`shot.exe ${msg}`),
    });

    // Wait for initial handshake before launching the external simulator.
    waitShotResponse()
      .then((readyMsg) => {
        if (settled) return;
        if (!isPlainObject(readyMsg) || readyMsg.ready !== true) {
          failNow(`shot.exe live 握手失败: ${JSON.stringify(readyMsg)}`);
          return;
        }
        curT = Number.isSafeInteger(readyMsg.t) && readyMsg.t >= 0 ? readyMsg.t : 0;
        startSimProcess();
      })
      .catch((err) => {
        if (!settled) failNow(`shot.exe live 握手失败: ${err.message}`, { isShotFailure: Boolean(err?.isShotFailure) });
      });
  });
}
