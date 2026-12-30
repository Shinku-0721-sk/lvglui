// Detached background bridge process connecting `preview.exe --sim-live`
// with an external sensor simulator script (protocol: lvglui-sim-v1).
//
// Reuses core/sim.mjs helpers verbatim (shell-free spawn, UTF-8/SDK env,
// validation, active & passive tick protocols, process-tree cleanup).
// Zero third-party dependencies.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MAX_MOCK_ENTRIES } from './mock.mjs';
import {
  DEFAULT_SIM_DURATION_MS,
  DEFAULT_SIM_TICK_MS,
  DEFAULT_SIM_TIMEOUT_MS,
  GRACEFUL_EXIT_MS,
  MAX_SHOT_LIVE_LINE_BYTES,
  MAX_SIM_LINE_BYTES,
  PREVIEW_REQ_PREFIX,
  SIM_PROTOCOL,
  appendStderrTail,
  attachLineReader,
  buildSimEnv,
  killProcessTree,
  normalizePushField,
  normalizeSimCommandArgv,
  validateSimOptions,
  validateSimSetObject,
  writeJsonLine,
} from './sim.mjs';

const MAX_BUFFERED_PREVIEW_EVENTS = 10000;
const MANAGED_BRIDGE_FILE_RE = /^lvglui-preview-bridge-\d+-[0-9a-f]+\.json$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameDir(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function removeManagedBridgeFile(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return false;
  try {
    const resolved = path.resolve(filePath);
    if (!sameDir(path.dirname(resolved), os.tmpdir())) return false;
    if (!MANAGED_BRIDGE_FILE_RE.test(path.basename(resolved))) return false;
    fs.rmSync(resolved, { force: true });
    return true;
  } catch {
    return false;
  }
}

function writeHandshakeAtomic(handshakePath, payload) {
  if (typeof handshakePath !== 'string' || handshakePath === '') return;
  const tmpPath = `${handshakePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tmpPath, handshakePath);
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    try { fs.writeFileSync(handshakePath, `${JSON.stringify(payload)}\n`, 'utf8'); } catch { /* ignore */ }
  }
}

function mergeSetObjects(base, next, label) {
  const merged = base ? { ...base, ...next } : { ...next };
  if (Object.keys(merged).length > MAX_MOCK_ENTRIES) {
    throw new Error(`${label} 累计键数超过上限 ${MAX_MOCK_ENTRIES}`);
  }
  return merged;
}

function buildPayloadFields(setObj, pushArr) {
  const out = {};
  if (setObj && Object.keys(setObj).length > 0) out.set = setObj;
  if (Array.isArray(pushArr) && pushArr.length > 0) out.push = pushArr;
  return out;
}

/**
 * Run a live preview bidirectional simulation bridge.
 *
 * @param {{
 *   previewExe: string,
 *   previewArgs?: string[],
 *   previewCwd?: string,
 *   simCommand: string | string[],
 *   simDurationMs?: number,
 *   tickMs?: number,
 *   simTimeoutMs?: number,
 *   seed?: number,
 *   simCwd?: string,
 *   handshakePath?: string,
 *   configPath?: string,
 * }} config
 * @returns {Promise<{exitCode: number}>}
 */
export async function runPreviewSimBridge(config = {}) {
  if (!isPlainObject(config)) throw new Error('bridge config must be an object');
  if (typeof config.previewExe !== 'string' || config.previewExe === '') {
    throw new Error('bridge config.previewExe is required');
  }
  const previewArgs = Array.isArray(config.previewArgs) ? config.previewArgs : [];
  const previewCwd = typeof config.previewCwd === 'string' && config.previewCwd !== ''
    ? config.previewCwd
    : process.cwd();
  const simArgv = normalizeSimCommandArgv(config.simCommand);
  const {
    durationMs,
    tickMs,
    timeoutMs,
    seed,
  } = validateSimOptions({
    durationMs: config.simDurationMs ?? DEFAULT_SIM_DURATION_MS,
    tickMs: config.tickMs ?? DEFAULT_SIM_TICK_MS,
    timeoutMs: config.simTimeoutMs ?? DEFAULT_SIM_TIMEOUT_MS,
    seed: config.seed ?? 1,
  });
  const simCwd = typeof config.simCwd === 'string' && config.simCwd !== ''
    ? config.simCwd
    : previewCwd;
  const handshakePath = typeof config.handshakePath === 'string' && config.handshakePath !== ''
    ? config.handshakePath
    : null;
  const configPath = typeof config.configPath === 'string' && config.configPath !== ''
    ? config.configPath
    : null;

  const simEnv = {
    ...buildSimEnv(process.env),
    LVGLUI_PROTOCOL: SIM_PROTOCOL,
    LVGLUI_SEED: String(seed),
    LVGLUI_DURATION_MS: String(durationMs),
    LVGLUI_TICK_MS: String(tickMs),
  };

  return await new Promise((resolve) => {
    let exiting = false;
    let previewChild = null;
    let previewReader = null;
    let simChild = null;
    let simReader = null;
    let simStderrTail = '';
    let stepTimer = null;
    let simGracefulTimer = null;
    let sessionGen = 0;

    // Active session state (reset on every ready / restart).
    let clientGen = null;
    let mode = 'active';
    let firstLineChecked = false;
    let tickInterval = tickMs;
    let lineNo = 0;
    let curT = 0;
    let lastAckT = 0;
    let wakeAtT = 0;
    let simInited = false;
    let simDone = false;
    let simErrored = false;
    let simClosed = false;
    let simBlockedOnHost = false;
    let hostDoneSent = false;
    let childDoneSent = false;
    let simEnding = false;
    let pendingSet = null;
    let pendingPush = [];
    let bufferedEvents = [];
    let batchWaiter = null;
    let atWaiter = null;
    let lineChain = Promise.resolve();
    let reqChain = Promise.resolve();

    const clearStepTimer = () => {
      if (stepTimer) {
        clearTimeout(stepTimer);
        stepTimer = null;
      }
    };

    const clearGracefulTimer = () => {
      if (simGracefulTimer) {
        clearTimeout(simGracefulTimer);
        simGracefulTimer = null;
      }
    };

    const teardownSim = () => {
      clearStepTimer();
      clearGracefulTimer();
      simReader?.stop();
      simReader = null;
      const child = simChild;
      simChild = null;
      if (atWaiter) {
        const aw = atWaiter;
        atWaiter = null;
        aw.reject(new Error('sim session reset'));
      }
      if (batchWaiter) {
        const w = batchWaiter;
        batchWaiter = null;
        w.reject(new Error('sim session reset'));
      }
      if (child) {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stdin?.destroy(); } catch { /* ignore */ }
        killProcessTree(child);
      }
    };

    const sendToPreview = (gen, obj) => {
      if (exiting || !previewChild || gen !== sessionGen) return false;
      const payload = clientGen !== null ? { ...obj, gen: clientGen } : obj;
      return writeJsonLine(previewChild.stdin, payload);
    };

    const reportSimError = (gen, message) => {
      if (exiting || gen !== sessionGen || simErrored) return;
      simErrored = true;
      clearStepTimer();
      const fullMsg = simStderrTail.trim()
        ? `${message} | ${simStderrTail.trim().slice(-400)}`
        : message;
      teardownSim();
      sendToPreview(gen, { cmd: 'sim_error', message: fullMsg });
    };

    const finishBridge = (exitCode, { killPreview = false } = {}) => {
      if (exiting) return;
      exiting = true;
      sessionGen++;
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('exit', onProcessExit);
      teardownSim();
      previewReader?.stop();
      previewReader = null;
      if (previewChild) {
        try { previewChild.stdout?.destroy(); } catch { /* ignore */ }
        try { previewChild.stdin?.destroy(); } catch { /* ignore */ }
        if (killPreview) killProcessTree(previewChild);
        previewChild = null;
      }
      if (configPath) removeManagedBridgeFile(configPath);
      resolve({ exitCode });
    };

    const onSignal = () => {
      finishBridge(0, { killPreview: true });
    };

    const onProcessExit = () => {
      try { if (simChild) killProcessTree(simChild); } catch { /* ignore */ }
      if (configPath) removeManagedBridgeFile(configPath);
    };

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('exit', onProcessExit);

    const beginSimGracefulEnd = (gen) => {
      if (exiting || gen !== sessionGen || simEnding || !simChild) return;
      simEnding = true;
      try { simChild.stdin?.end(); } catch { /* ignore */ }
      const childRef = simChild;
      clearGracefulTimer();
      simGracefulTimer = setTimeout(() => {
        if (!exiting && gen === sessionGen && simChild === childRef && !simClosed) {
          killProcessTree(childRef);
        }
      }, GRACEFUL_EXIT_MS);
    };

    const waitForBatch = (gen) => new Promise((res, rej) => {
      if (exiting || gen !== sessionGen) {
        rej(new Error('sim session superseded'));
        return;
      }
      clearStepTimer();
      stepTimer = setTimeout(() => {
        stepTimer = null;
        if (exiting || gen !== sessionGen) return;
        const w = batchWaiter;
        batchWaiter = null;
        const err = new Error(`模拟进程响应超时（${timeoutMs} ms）`);
        if (w) w.reject(err);
        else reportSimError(gen, err.message);
      }, timeoutMs);
      batchWaiter = {
        resolve: (val) => {
          clearStepTimer();
          res(val);
        },
        reject: (err) => {
          clearStepTimer();
          rej(err);
        },
      };
    });

    const resolveBatch = (gen, payload) => {
      if (exiting || gen !== sessionGen) return;
      if (batchWaiter) {
        const w = batchWaiter;
        batchWaiter = null;
        w.resolve(payload);
      }
    };

    const consumeBufferedEvents = () => {
      if (bufferedEvents.length === 0) return [];
      const evs = bufferedEvents;
      bufferedEvents = [];
      return evs;
    };

    const waitForCurT = (gen, targetT) => new Promise((res, rej) => {
      if (exiting || gen !== sessionGen || simErrored) {
        rej(new Error('sim session superseded'));
        return;
      }
      if (curT >= targetT) {
        res();
        return;
      }
      atWaiter = { targetT, resolve: res, reject: rej };
    });

    const wakeAtWaiterIfDue = (gen) => {
      if (exiting || gen !== sessionGen || !atWaiter) return false;
      if (curT >= atWaiter.targetT) {
        const aw = atWaiter;
        atWaiter = null;
        aw.resolve();
        return true;
      }
      return false;
    };

    const processActiveMessage = async (gen, msg) => {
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
          wakeAtT = msg.at;
          simBlockedOnHost = false;
          // Flush accumulated ops for current curT before applying async
          // backpressure on sim stdout until host advances curT >= msg.at.
          resolveBatch(gen, { set: s, push: p, done: false });
          try { simChild?.stdout?.pause(); } catch { /* ignore */ }
          try {
            await waitForCurT(gen, msg.at);
          } catch {
            return;
          }
          if (exiting || gen !== sessionGen || simErrored) return;
          try { simChild?.stdout?.resume(); } catch { /* ignore */ }
        }
      }
      if (msg.set !== undefined) {
        const setObj = validateSimSetObject(msg.set, `第 ${lineNo} 行 set`);
        pendingSet = mergeSetObjects(pendingSet, setObj, `第 ${lineNo} 行 set`);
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
        const s = pendingSet;
        const p = pendingPush.length > 0 ? pendingPush : null;
        pendingSet = null;
        pendingPush = [];
        const isDone = msg.done === true;
        if (isDone) {
          childDoneSent = true;
          simDone = true;
          beginSimGracefulEnd(gen);
        } else {
          simBlockedOnHost = true;
          wakeAtT = Math.min(durationMs, curT + msg.wait);
        }
        resolveBatch(gen, { set: s, push: p, done: isDone });
        return;
      }
      if (msg.done === true) {
        const s = pendingSet;
        const p = pendingPush.length > 0 ? pendingPush : null;
        pendingSet = null;
        pendingPush = [];
        childDoneSent = true;
        simDone = true;
        beginSimGracefulEnd(gen);
        resolveBatch(gen, { set: s, push: p, done: true });
      }
    };

    const handleSimLine = async (gen, rawLine) => {
      if (exiting || gen !== sessionGen || simErrored) return;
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
          lastAckT = 0;
          curT = 0;
          const initDone = durationMs === 0;
          hostDoneSent = initDone;
          writeJsonLine(simChild?.stdin, { t: 0, dt: 0, done: initDone, events: [] });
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
        const isDone = msg.done === true || hostDoneSent || curT >= durationMs;
        if (isDone) {
          if (msg.done === true) childDoneSent = true;
          simDone = true;
          beginSimGracefulEnd(gen);
        } else {
          simBlockedOnHost = true;
          wakeAtT = Math.min(durationMs, curT + tickInterval);
        }
        resolveBatch(gen, { set: setObj, push: pushArr, done: isDone });
        return;
      }

      await processActiveMessage(gen, msg);
    };

    const startSimSession = async (nextClientGen = null) => {
      teardownSim();
      const gen = ++sessionGen;
      clientGen = nextClientGen;
      mode = 'active';
      firstLineChecked = false;
      tickInterval = tickMs;
      lineNo = 0;
      curT = 0;
      lastAckT = 0;
      wakeAtT = 0;
      simInited = false;
      simDone = false;
      simErrored = false;
      simClosed = false;
      simBlockedOnHost = false;
      hostDoneSent = false;
      childDoneSent = false;
      simEnding = false;
      simStderrTail = '';
      pendingSet = null;
      pendingPush = [];
      bufferedEvents = [];
      lineChain = Promise.resolve();

      let child;
      try {
        child = spawn(simArgv[0], simArgv.slice(1), {
          cwd: simCwd,
          env: simEnv,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
      } catch (e) {
        reportSimError(gen, `无法启动模拟进程 ${JSON.stringify(simArgv[0])}: ${e.message}`);
        return;
      }

      simChild = child;
      child.stdin.on('error', () => { /* EPIPE handled by close/exit */ });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (gen !== sessionGen) return;
        simStderrTail = appendStderrTail(simStderrTail, chunk);
      });
      child.on('error', (err) => {
        if (gen !== sessionGen) return;
        reportSimError(gen, `模拟进程启动失败 (${simArgv[0]}): ${err.message}`);
      });
      child.on('close', (code, signal) => {
        if (gen !== sessionGen) return;
        simClosed = true;
        clearGracefulTimer();
        if (simErrored) return;
        if (code !== 0) {
          const why = code !== null ? `exit ${code}` : `signal ${signal}`;
          if (batchWaiter) {
            const w = batchWaiter;
            batchWaiter = null;
            w.reject(new Error(`模拟进程异常退出 (${why})`));
          } else {
            reportSimError(gen, `模拟进程异常退出 (${why})`);
          }
          return;
        }
        // Drain pending stdout line microtasks before consuming pendingSet/pendingPush.
        void lineChain.finally(() => {
          if (exiting || gen !== sessionGen || simErrored) return;
          if (atWaiter) return;
          const s = pendingSet;
          const p = pendingPush.length > 0 ? pendingPush : null;
          pendingSet = null;
          pendingPush = [];
          simDone = true;
          if (batchWaiter) {
            resolveBatch(gen, { set: s, push: p, done: true });
          }
        });
      });
      simReader = attachLineReader(child.stdout, {
        maxLineBytes: MAX_SIM_LINE_BYTES,
        onLine: (line) => {
          lineChain = lineChain.then(async () => {
            if (exiting || gen !== sessionGen || simErrored) return;
            try {
              await handleSimLine(gen, line);
            } catch (e) {
              reportSimError(gen, e.message);
            }
          });
        },
        onError: (msg) => reportSimError(gen, `模拟输出${msg}`),
      });

      let initBatch;
      try {
        initBatch = await waitForBatch(gen);
      } catch (e) {
        if (gen === sessionGen && !simErrored && !exiting) {
          reportSimError(gen, e.message);
        }
        return;
      }
      if (exiting || gen !== sessionGen || simErrored) return;
      simInited = true;
      if (initBatch.done) simDone = true;
      sendToPreview(gen, {
        cmd: 'init',
        durationMs,
        ...buildPayloadFields(initBatch.set, initBatch.push),
        ...(initBatch.done ? { done: true } : {}),
      });
    };

    const handleStepReq = async (gen, req) => {
      if (exiting || gen !== sessionGen || simErrored || !simInited) return;
      if (req.gen !== undefined && clientGen !== null && req.gen !== clientGen) return;
      const rawT = Number.isSafeInteger(req.t) && req.t >= 0 ? req.t : curT;
      const stepT = Math.min(durationMs, Math.max(curT, rawT));
      const hostDone = stepT >= durationMs;

      if (Array.isArray(req.events)) {
        for (const ev of req.events) {
          if (!isPlainObject(ev) || typeof ev.topic !== 'string') continue;
          if (bufferedEvents.length < MAX_BUFFERED_PREVIEW_EVENTS) {
            bufferedEvents.push({
              t: Number.isSafeInteger(ev.t) && ev.t >= 0 ? ev.t : stepT,
              topic: ev.topic,
              value: ev.value,
            });
          }
        }
      }

      if (simDone) {
        curT = stepT;
        sendToPreview(gen, { cmd: 'step', t: stepT, done: true });
        return;
      }

      // Hold between script wake-up intervals so preview stays smooth at 60fps
      // while honoring script `wait(ms)` / `at` / `runTick({ interval })`.
      if (stepT < wakeAtT && !hostDone) {
        curT = stepT;
        sendToPreview(gen, { cmd: 'step', t: stepT, done: false });
        return;
      }

      curT = stepT;
      const dt = stepT - lastAckT;
      lastAckT = stepT;
      if (hostDone) hostDoneSent = true;

      const batchPromise = waitForBatch(gen);
      if (mode === 'tick') {
        const evs = consumeBufferedEvents();
        simBlockedOnHost = false;
        if (!writeJsonLine(simChild?.stdin, { t: stepT, dt, done: hostDone, events: evs })) {
          clearStepTimer();
          batchWaiter = null;
          batchPromise.catch(() => {});
          if (simClosed && !simErrored && simDone) {
            sendToPreview(gen, { cmd: 'step', t: stepT, done: true });
          } else {
            reportSimError(gen, '无法向模拟进程发送 tick 指令（管道已关闭）');
          }
          return;
        }
      } else if (atWaiter) {
        wakeAtWaiterIfDue(gen);
      } else if (simBlockedOnHost) {
        const evs = consumeBufferedEvents();
        simBlockedOnHost = false;
        if (!writeJsonLine(simChild?.stdin, { ok: true, t: stepT, dt, done: hostDone, events: evs })) {
          clearStepTimer();
          batchWaiter = null;
          batchPromise.catch(() => {});
          if (simClosed && !simErrored && simDone) {
            sendToPreview(gen, { cmd: 'step', t: stepT, done: true });
          } else {
            reportSimError(gen, '无法向模拟进程发送 ack 指令（管道已关闭）');
          }
          return;
        }
      } else if (simClosed && !simErrored) {
        clearStepTimer();
        batchWaiter = null;
        batchPromise.catch(() => {});
        const s = pendingSet;
        const p = pendingPush.length > 0 ? pendingPush : null;
        pendingSet = null;
        pendingPush = [];
        simDone = true;
        sendToPreview(gen, { cmd: 'step', t: stepT, done: true, ...buildPayloadFields(s, p) });
        return;
      }

      let batch;
      try {
        batch = await batchPromise;
      } catch (e) {
        if (gen === sessionGen && !simErrored && !exiting) {
          reportSimError(gen, e.message);
        }
        return;
      }
      if (exiting || gen !== sessionGen || simErrored) return;
      const done = Boolean(batch.done || hostDone);
      if (done && !simEnding && !simClosed) {
        simDone = true;
        beginSimGracefulEnd(gen);
      }
      sendToPreview(gen, {
        cmd: 'step',
        t: stepT,
        done,
        ...buildPayloadFields(batch.set, batch.push),
      });
    };

    let handshakeWritten = false;
    const emitHandshakeOk = () => {
      if (handshakeWritten || !previewChild || !Number.isInteger(previewChild.pid) || previewChild.pid <= 0) return;
      handshakeWritten = true;
      writeHandshakeAtomic(handshakePath, {
        ok: true,
        previewPid: previewChild.pid,
        bridgePid: process.pid,
      });
    };
    const emitHandshakeFail = (message) => {
      if (handshakeWritten) return;
      handshakeWritten = true;
      writeHandshakeAtomic(handshakePath, {
        ok: false,
        stage: 'spawn',
        message,
      });
    };

    const handlePreviewLine = (line) => {
      if (exiting) return;
      if (!line.startsWith(PREVIEW_REQ_PREFIX)) return;
      let req;
      try {
        req = JSON.parse(line.slice(PREVIEW_REQ_PREFIX.length));
      } catch {
        return;
      }
      if (!isPlainObject(req) || typeof req.req !== 'string') return;
      if (req.req === 'ready' || req.req === 'restart') {
        if (req.req === 'ready') emitHandshakeOk();
        const nextClientGen = Number.isSafeInteger(req.gen) && req.gen >= 0 ? req.gen : null;
        // Preempt any stalled in-flight step immediately instead of queueing behind reqChain.
        teardownSim();
        const restartPromise = startSimSession(nextClientGen).catch((e) => {
          reportSimError(sessionGen, `桥接内部错误: ${e.message}`);
        });
        reqChain = restartPromise;
        return;
      }
      if (req.req === 'step') {
        const genSnap = sessionGen;
        reqChain = reqChain.then(async () => {
          if (exiting || genSnap !== sessionGen) return;
          await handleStepReq(genSnap, req);
        }).catch((e) => {
          if (genSnap === sessionGen) reportSimError(sessionGen, `桥接内部错误: ${e.message}`);
        });
      }
    };

    let spawned;
    try {
      spawned = spawn(config.previewExe, previewArgs, {
        cwd: previewCwd,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: false,
      });
    } catch (e) {
      emitHandshakeFail(`cannot start ${config.previewExe}: ${e.message}`);
      finishBridge(1, { killPreview: false });
      return;
    }

    previewChild = spawned;

    spawned.stdin.on('error', () => { /* preview exited */ });
    spawned.stdout.on('error', () => { /* preview exited */ });
    spawned.on('error', (err) => {
      emitHandshakeFail(`cannot start ${config.previewExe}: ${err.message}`);
      finishBridge(1, { killPreview: false });
    });
    spawned.on('close', (code, signal) => {
      if (!handshakeWritten) {
        emitHandshakeFail(`preview.exe exited before ready (code=${code}, signal=${signal})`);
        finishBridge(code === 0 ? 1 : (code ?? 1), { killPreview: false });
        return;
      }
      finishBridge(0, { killPreview: false });
    });
    spawned.stdout.on('end', () => {
      if (!handshakeWritten) return;
      finishBridge(0, { killPreview: false });
    });

    previewReader = attachLineReader(spawned.stdout, {
      maxLineBytes: MAX_SHOT_LIVE_LINE_BYTES,
      onLine: handlePreviewLine,
      onError: () => {
        reportSimError(sessionGen, 'preview.exe 请求行超过大小上限');
      },
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let configPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && i + 1 < argv.length) {
      configPath = argv[++i];
    }
  }
  if (!configPath) {
    process.stderr.write('[preview-sim-bridge] missing --config <path>\n');
    process.exit(2);
  }
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    process.stderr.write(`[preview-sim-bridge] failed to read config: ${e.message}\n`);
    removeManagedBridgeFile(configPath);
    process.exit(2);
  }
  // Remove one-shot config immediately after parsing so Windows taskkill /F
  // during `preview --stop` never leaks lvglui-preview-bridge-*.json files.
  removeManagedBridgeFile(configPath);
  const { exitCode } = await runPreviewSimBridge({ ...config, configPath });
  process.exit(exitCode);
}

const isEntrypoint = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((e) => {
    process.stderr.write(`[preview-sim-bridge] fatal: ${e?.message ?? String(e)}\n`);
    process.exit(1);
  });
}
