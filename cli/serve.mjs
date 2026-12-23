// HTTP + Server-Sent Events preview server (`lvglui serve`).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import { loadContext } from '../core/context.mjs';
import { createProjectWatchers, WATCH_DEBOUNCE_MS } from './watch.mjs';

const CLI_ENTRY = path.resolve(import.meta.dirname, 'lvglui.mjs');
const DEFAULT_SERVE_PORT = 8765;
// serve tries 8765-8774, matching the documented "port busy -> +1" behaviour.
const SERVE_PORT_ATTEMPTS = 10;

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>lvglui preview</title>
<style>
  html, body { margin: 0; height: 100%; background: #12151c; color: #e6e9f0;
    font: 13px/1.4 ui-monospace, Consolas, monospace; }
  main { display: flex; flex-direction: column; align-items: center; gap: 12px;
    padding: 16px; box-sizing: border-box; min-height: 100%; }
  img { max-width: 100%; height: auto; image-rendering: pixelated;
    box-shadow: 0 0 0 1px #2a2f3a; background: #000; }
  pre { margin: 0; color: #9aa4b2; white-space: pre-wrap; }
</style>
</head>
<body>
<main>
  <img id="shot" src="/shot.png" alt="LVGL 渲染结果">
  <pre id="status">waiting for first render…</pre>
</main>
<script>
const img = document.getElementById('shot');
const status = document.getElementById('status');
const events = new EventSource('/events');
events.onmessage = (event) => {
  let data;
  try { data = JSON.parse(event.data); } catch { return; }
  if (data.ok && data.bust) {
    img.src = '/shot.png?t=' + data.bust;
    const t = data.timings || {};
    status.textContent = 'ok  ' + new Date(data.t).toLocaleTimeString()
      + '  frames=' + (data.frames ?? '?')
      + '  shot=' + (t.shotMs ?? '?') + 'ms  encode=' + (t.encodeMs ?? '?') + 'ms';
  } else {
    status.textContent = 'render failed: ' + (data.error && data.error.message || 'unknown error');
  }
};
events.onerror = () => { status.textContent = 'event stream disconnected; retrying…'; };
</script>
</body>
</html>`;

function reportContextFailure(ctx) {
  const problems = ctx.problems?.length > 0 ? ctx.problems : ['工程上下文无效'];
  for (const problem of problems) console.error(`[lvglui] ${problem}`);
  return 2;
}

function listenAttempt(server, port) {
  return new Promise((resolve) => {
    const onError = (e) => {
      server.removeListener('listening', onListening);
      resolve({ ok: false, code: e.code ?? null, message: e.message });
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const address = server.address();
      const actual = typeof address === 'object' && address ? address.port : port;
      resolve({ ok: true, port: actual });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, '127.0.0.1');
    } catch (e) {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      resolve({ ok: false, code: e.code ?? null, message: e.message });
    }
  });
}

/**
 * Serve the render output over HTTP with Server-Sent Events updates.
 *
 * `options` is the test seam for this long-running command: `ctx` injects a
 * loaded context, `port`/`portAttempts` pin the listen range, `renderOnce`
 * replaces the render subprocess, `onListening` receives a handle with
 * `close()`, and `installSignalHandlers: false` keeps process-level handlers
 * out of unit tests.
 *
 * @param {object} flags parsed CLI flags
 * @param {{ctx?: object, port?: number, portAttempts?: number,
 *   renderOnce?: Function, onListening?: Function,
 *   installSignalHandlers?: boolean}} [options]
 * @returns {Promise<number>} 0 once listening, 3 when no port can be bound
 */
export function terminateChild(child, platform = process.platform, killSync = spawnSync) {
  if (!child) return false;
  try {
    if (platform === 'win32' && typeof child.pid === 'number') {
      // The render child spawns cmd -> cmake -> ninja. taskkill /T reaches
      // the whole tree; a bare kill would leave builders holding the lock.
      // Spawn it synchronously: the CLI exits right after close().
      killSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      return true;
    }
    if (typeof child.kill === 'function') {
      child.kill('SIGTERM');
      return true;
    }
    return false;
  } catch {
    // best effort: the process already exited
    return false;
  }
}

export async function runServe(flags = {}, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const ctx = opts.ctx ?? loadContext({
    startDir: process.cwd(),
    projectDir: flags.project,
    cliWidth: flags.width,
    cliHeight: flags.height,
    requireUi: true,
  });
  if (!ctx.ok) return reportContextFailure(ctx);

  const clients = new Set();
  const shotDir = flags.out !== undefined
    ? path.resolve(flags.out)
    : (typeof ctx.outDir === 'string' && ctx.outDir !== '' ? ctx.outDir : path.join(ctx.root, '.lvglui', 'out'));
  let last = null;
  let busy = false;
  let queued = false;
  let renderChild = null;
  let shuttingDown = false;

  const broadcast = (result) => {
    const payload = {
      t: Date.now(),
      ok: result.ok === true,
      bust: Date.now(),
      frames: result.meta?.frames ?? null,
      timings: result.meta
        ? {
            buildMs: result.meta.buildMs,
            shotMs: result.meta.shotMs,
            encodeMs: result.meta.encodeMs,
          }
        : null,
      error: result.error ?? null,
      diagnostics: result.diagnostics
        ? {
            summary: result.diagnostics.summary,
            errors: result.diagnostics.errors.slice(0, 5),
            hints: result.diagnostics.hints,
          }
        : null,
    };
    last = payload;
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) {
      try {
        client.write(data);
      } catch {
        clients.delete(client);
      }
    }
  };

  // Never call renderProject() from an HTTP callback: it uses spawnSync and
  // would freeze the event loop. One child CLI render at a time instead.
  const finishRender = (result) => {
    busy = false;
    if (shuttingDown) return;
    broadcast(result);
    if (queued) {
      queued = false;
      queueRender();
    }
  };

  const renderArgs = () => {
    const args = [CLI_ENTRY, 'render', '--project', ctx.root, '--json'];
    if (flags.width !== undefined) args.push('--width', String(flags.width));
    if (flags.height !== undefined) args.push('--height', String(flags.height));
    if (flags.frames !== undefined) args.push('--frames', String(flags.frames));
    if (flags.out !== undefined) args.push('--out', flags.out);
    if (flags.noBuild === true) args.push('--no-build');
    return args;
  };

  // Keep the running render child reachable so shutdown can kill the whole
  // tree; otherwise a build keeps .build-lock after the server exits.
  const spawnRender = (done) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(process.execPath, renderArgs(), {
      // Keep the child's cwd equal to this process so a relative --out
      // resolves to the same directory that /shot.png serves.
      cwd: process.cwd(),
      windowsHide: true,
      env: process.env,
    });
    renderChild = child;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (renderChild === child) renderChild = null;
      done(result);
    };

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', (e) => {
      finish({ ok: false, error: { stage: 'spawn', message: e.message } });
    });
    child.on('close', (code) => {
      let result;
      try {
        result = JSON.parse(stdout.trim());
      } catch {
        result = {
          ok: false,
          error: {
            stage: 'json',
            message: `render child exited ${code} without JSON${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`,
          },
        };
      }
      finish(result);
    });
  };

  const renderOnce = typeof opts.renderOnce === 'function' ? opts.renderOnce : null;
  const queueRender = () => {
    if (shuttingDown) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;

    if (renderOnce) {
      Promise.resolve()
        .then(() => renderOnce())
        .then(
          (result) => finishRender(result && typeof result === 'object'
            ? result
            : { ok: false, error: { stage: 'render', message: 'render produced no result' } }),
          (e) => finishRender({ ok: false, error: { stage: 'render', message: e?.message ?? String(e) } }),
        );
      return;
    }
    try {
      spawnRender(finishRender);
    } catch (e) {
      finishRender({ ok: false, error: { stage: 'spawn', message: e.message } });
    }
  };

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      // A malformed request target must not throw out of the connection
      // handler: that would be an uncaught exception and kill the server.
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : PAGE);
      return;
    }

    if (url.pathname === '/shot.png') {
      let stream;
      try {
        stream = fs.createReadStream(path.join(shotDir, 'shot.png'));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`cannot read shot.png: ${e.message}`);
        return;
      }
      stream.once('error', () => {
        if (!res.headersSent) res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('shot.png not ready');
      });
      stream.once('open', () => {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        if (req.method === 'HEAD') {
          stream.destroy();
          res.end();
          return;
        }
        stream.pipe(res);
      });
      return;
    }

    if (url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('retry: 1000\n\n');
      clients.add(res);
      if (last) res.write(`data: ${JSON.stringify(last)}\n\n`);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (url.pathname === '/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(last ?? { ok: null, pending: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  const basePort = Number.isInteger(opts.port)
    ? opts.port
    : (Number.isInteger(flags.port) ? flags.port : DEFAULT_SERVE_PORT);
  const attempts = Number.isInteger(opts.portAttempts) && opts.portAttempts > 0
    ? opts.portAttempts
    : SERVE_PORT_ATTEMPTS;

  // Await every listen attempt. Returning 0 before the ports are exhausted
  // used to let main() stamp a stale success code over the failure.
  let listening = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const port = basePort + attempt;
    const result = await listenAttempt(server, port);
    if (result.ok) {
      listening = result;
      break;
    }
    if (result.code === 'EADDRINUSE' && attempt < attempts - 1) {
      console.error(`[lvglui] port ${port} busy, trying ${port + 1}`);
      continue;
    }
    console.error(`[lvglui] cannot listen on 127.0.0.1:${port}: ${result.message}`);
    try {
      server.close();
    } catch {
      // never listened
    }
    return 3;
  }
  if (!listening) return 3;

  console.error(`[lvglui] serve http://127.0.0.1:${listening.port}`);
  console.error(`[lvglui] project=${ctx.root} out=${shotDir}`);

  // Re-render when the UI sources or the project config/port header change.
  let timer = null;
  const watchers = createProjectWatchers(ctx, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(queueRender, WATCH_DEBOUNCE_MS);
  });
  for (const failure of watchers.failures) console.error(`[lvglui] warning: ${failure}`);

  const killRenderChild = () => {
    const child = renderChild;
    renderChild = null;
    terminateChild(child);
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    shuttingDown = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    watchers.close();
    killRenderChild();
    try {
      server.close();
    } catch {
      // already closed
    }
  };

  const stop = () => {
    close();
    process.exit(0);
  };
  if (opts.installSignalHandlers !== false) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }

  queueRender();
  if (typeof opts.onListening === 'function') {
    opts.onListening({ server, port: listening.port, close });
  }
  return 0;
}
