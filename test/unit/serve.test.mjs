// `serve` is long-running, so these tests drive the real HTTP server through
// the documented injection seam: an explicit context (no project discovery),
// an ephemeral port and an in-process render callback (no child process).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { extraWatchPaths, runServe } from '../../cli/lvglui.mjs';

function tempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-serve-'));
  const uiDir = path.join(root, 'components', 'app_ui');
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'ui.c'), '/* ui */\n', 'utf8');
  const portInclude = path.join(root, 'components', 'ui_port', 'include');
  fs.mkdirSync(portInclude, { recursive: true });
  fs.writeFileSync(path.join(portInclude, 'ui_port.h'), '/* port */\n', 'utf8');
  return {
    root,
    uiDir,
    portInclude,
    ctx: {
      ok: true,
      root,
      uiDir,
      portInclude,
      configFile: path.join(root, 'lvglui.json'),
      outDir: path.join(root, '.lvglui', 'out'),
      display: { width: 240, height: 320 },
    },
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function startServe(ctx, options = {}) {
  return new Promise((resolve, reject) => {
    runServe({}, {
      ctx,
      installSignalHandlers: false,
      ...options,
      onListening: (handle) => resolve(handle),
    }).then((code) => {
      if (code !== 0) reject(new Error(`runServe returned ${code}`));
    }, reject);
  });
}

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath, timeout: 5000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

async function waitFor(predicate, timeout = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('extraWatchPaths picks up ui_port include, lvglui.json and sdkconfig when present', (t) => {
  const { root, ctx } = tempProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(extraWatchPaths(ctx), [ctx.portInclude]);

  fs.writeFileSync(path.join(root, 'lvglui.json'), '{}\n', 'utf8');
  fs.writeFileSync(path.join(root, 'sdkconfig'), 'CONFIG_LV_USE_FLEX=y\n', 'utf8');
  assert.deepEqual(extraWatchPaths(ctx), [
    ctx.portInclude,
    path.join(root, 'lvglui.json'),
    path.join(root, 'sdkconfig'),
  ]);
});

test('serve answers 400 to a malformed request target and keeps running', async (t) => {
  const { root, ctx } = tempProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const port = await freePort();
  const handle = await startServe(ctx, {
    port,
    portAttempts: 1,
    renderOnce: () => ({ ok: true, meta: { frames: 12 } }),
  });
  t.after(() => handle.close());

  const response = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      // `http://[` is a legal HTTP request target token but an invalid URL.
      socket.write('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', reject);
    socket.on('close', () => resolve(data));
  });

  assert.match(response, /^HTTP\/1\.1 400 Bad Request/);
  assert.match(response, /bad request/);

  // The handler caught the URL error; the server still serves the page.
  const page = await httpGet(port, '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /lvglui preview/);
});

test('serve skips a busy port and reports the next one', async (t) => {
  const { root, ctx } = tempProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Find a busy port whose successor is free, so the retry path is deterministic.
  let blocker;
  let port;
  for (;;) {
    const candidate = net.createServer();
    await new Promise((resolve, reject) => {
      candidate.once('error', reject);
      candidate.listen(0, '127.0.0.1', resolve);
    });
    port = candidate.address().port;
    if (port >= 65535) {
      await new Promise((resolve) => candidate.close(resolve));
      continue;
    }
    const neighbour = net.createServer();
    const free = await new Promise((resolve) => {
      neighbour.once('error', () => resolve(false));
      neighbour.listen(port + 1, '127.0.0.1', () => resolve(true));
    });
    if (free) {
      await new Promise((resolve) => neighbour.close(resolve));
      blocker = candidate;
      break;
    }
    await new Promise((resolve) => candidate.close(resolve));
  }
  t.after(() => new Promise((resolve) => blocker.close(resolve)));

  const handle = await startServe(ctx, {
    port,
    portAttempts: 2,
    renderOnce: () => ({ ok: true }),
  });
  t.after(() => handle.close());

  assert.equal(handle.port, port + 1);
});

test('serve returns exit code 3 when the candidate port is already busy', async (t) => {
  const { root, ctx } = tempProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const { port } = blocker.address();

  try {
    const code = await runServe({}, {
      ctx,
      port,
      portAttempts: 1,
      installSignalHandlers: false,
      renderOnce: () => ({ ok: true }),
    });
    assert.equal(code, 3);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('serve re-renders after UI sources or ui_port.h change', async (t) => {
  const { root, ctx } = tempProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let renders = 0;
  const port = await freePort();
  const handle = await startServe(ctx, {
    port,
    portAttempts: 1,
    renderOnce: () => {
      renders += 1;
      return { ok: true, meta: { frames: 12 } };
    },
  });
  t.after(() => handle.close());

  // The initial render is queued as soon as the server is listening.
  await waitFor(() => renders >= 1);

  fs.writeFileSync(path.join(ctx.uiDir, 'ui.c'), '/* changed */\n', 'utf8');
  await waitFor(() => renders >= 2);

  fs.writeFileSync(path.join(ctx.portInclude, 'ui_port.h'), '/* port changed */\n', 'utf8');
  await waitFor(() => renders >= 3);

  // close() must stop the watchers, not just the HTTP server.
  handle.close();
  const afterClose = renders;
  fs.writeFileSync(path.join(ctx.uiDir, 'ui.c'), '/* after close */\n', 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(renders, afterClose, 'watchers must be closed on shutdown');
});
