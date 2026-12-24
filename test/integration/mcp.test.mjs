// End-to-end MCP test: spawn the stdio server, negotiate a protocol, list the
// tools, and (when the fixture's LVGL source is available) detect the fixture
// project and read a warm render as an image.
//
// Every stdout line must be one JSON-RPC response; the server must not print
// logs there. Diagnostics belong in tool content or in build.log.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture();
const SERVER = path.resolve(import.meta.dirname, '../../cli/lvglui-mcp.mjs');
const ROOT = path.resolve(import.meta.dirname, '../..');
const FIXTURE_SOURCE = path.resolve(import.meta.dirname, '../fixtures/basic');

// A throwaway copy of the fixture with no .lvglui state at all: the cold-start
// test must not inherit the shared fixture's warm build directory.
function makeColdProject() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-cold-'));
  const projectDir = path.join(base, 'project');
  fs.cpSync(FIXTURE_SOURCE, projectDir, { recursive: true });
  const config = {
    schema: 1,
    idfPath: fx.idfDir,
    lvglDir: fx.lvglDir,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: { width: 240, height: 320, colorDepth: 16 },
    build: { dir: '.lvglui/build' },
  };
  fs.writeFileSync(path.join(projectDir, 'lvglui.json'), `${JSON.stringify(config, null, 2)}\n`);
  return { base, projectDir, buildDir: path.join(projectDir, '.lvglui', 'build') };
}

function startServer() {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const lines = [];
  let nextId = 1;
  let stderr = '';

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    lines.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  return {
    child,
    get stderr() {
      return stderr;
    },
    get lines() {
      return lines;
    },
    request(method, params, timeoutMs = 120_000) {
      const id = nextId++;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}; stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return promise;
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

test('MCP negotiates 2025-03-26, lists eight tools and answers ping', async () => {
  const srv = startServer();
  try {
    const init = await srv.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.error, undefined);
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'lvglui');
    assert.ok(init.result.capabilities.tools);

    const ping = await srv.request('ping', {});
    assert.deepEqual(ping.result, {});

    const list = await srv.request('tools/list', {});
    const names = list.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      'build_ui',
      'detect_project',
      'doctor',
      'font',
      'init_ui',
      'preview_ui',
      'render_ui',
      'replay_scene',
    ]);
    assert.ok(list.result.tools.every((tool) => tool.inputSchema?.type === 'object'));
  } finally {
    await srv.close();
    assert.equal(srv.stderr, '', `server wrote to stderr:\n${srv.stderr}`);
  }
});

test('MCP falls back to the latest version and stays silent for notifications', async () => {
  const srv = startServer();
  try {
    const init = await srv.request('initialize', {
      protocolVersion: '1999-01-01',
      capabilities: {},
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');

    const unknown = await srv.request('no/such/method', {});
    assert.equal(unknown.error.code, -32601);

    const bad = await srv.request('tools/call', {});
    assert.equal(bad.error.code, -32602);

    const before = srv.lines.length;
    srv.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(srv.lines.length, before, 'notification must not produce a response');
  } finally {
    await srv.close();
  }
});

test('MCP detect_project finds the fixture UI and entry', { skip: fx.skip }, async () => {
  const srv = startServer();
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    const res = await srv.request('tools/call', {
      name: 'detect_project',
      arguments: { project: fx.projectDir },
    });
    assert.equal(res.error, undefined);
    assert.equal(res.result.isError, false);
    const text = res.result.content.find((part) => part.type === 'text');
    assert.ok(text, 'missing text content');
    const body = JSON.parse(text.text);
    assert.equal(body.root, fx.projectDir);
    assert.equal(body.entry, 'ui_start');
    assert.equal(body.display.width, 240);
    assert.equal(body.display.height, 320);
    assert.equal(
      body.uiDir.replace(/\\/g, '/').endsWith('components/app_ui'),
      true,
      `uiDir: ${body.uiDir}`,
    );
  } finally {
    await srv.close();
  }
});

test('MCP render_ui returns an image plus tree metadata', {
  skip: fx.skip,
  timeout: 5 * 60 * 1000,
}, async () => {
  // Warm the fixture build first so the 5 minute test budget covers the MCP
  // round-trip, not a cold compile.
  const warm = runCli(['build', '--project', fx.projectDir, '--width', '240', '--height', '320']);
  assert.equal(
    warm.status,
    0,
    `warm build failed (exit ${warm.status})\nstdout: ${warm.stdout}\nstderr: ${warm.stderr}`,
  );

  const srv = startServer();
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    const res = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: { project: fx.projectDir, width: 240, height: 320, frames: 12, rebuild: false },
    });
    assert.equal(res.error, undefined, JSON.stringify(res));
    if (res.result.isError) {
      assert.fail(res.result.content.map((part) => part.text).join('\n'));
    }
    const image = res.result.content.find((part) => part.type === 'image');
    assert.ok(image, 'render result has no image content');
    assert.equal(image.mimeType, 'image/png');
    assert.ok(image.data.length > 1000, 'image data is too small');
    const text = res.result.content.find((part) => part.type === 'text');
    const body = JSON.parse(text.text);
    assert.equal(body.ok, true);
    assert.equal(body.width, 240);
    assert.equal(body.height, 320);
    assert.ok(body.names.includes('home.title'));
    assert.equal(body.tree.nodes, 2);

    const tapped = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        project: fx.projectDir, page: 'settings', rebuild: false,
        taps: [{ x: 120, y: 160, waitMs: 60 }],
      },
    });
    assert.equal(tapped.error, undefined, JSON.stringify(tapped));
    assert.equal(tapped.result.isError, false, JSON.stringify(tapped.result));
    const tapBody = JSON.parse(tapped.result.content.find((part) => part.type === 'text').text);
    assert.equal(tapBody.tree.root.children[0].text, 'applied');
    assert.equal(tapBody.interaction.steps[0].waitMs, 60);
    assert.equal(tapBody.interaction.steps[0].sha256, tapBody.meta.png.sha256);
    assert.equal(tapped.result.content[0].type, 'image');
  } finally {
    await srv.close();
  }
});

test('MCP build_ui works on a cold project: no .lvglui, no prior render', {
  skip: fx.skip,
  timeout: 20 * 60 * 1000,
}, async () => {
  const cold = makeColdProject();
  const srv = startServer();
  try {
    assert.equal(
      fs.existsSync(path.join(cold.projectDir, '.lvglui')),
      false,
      'the cold-start project must not carry any render/build state',
    );

    await srv.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    const res = await srv.request('tools/call', {
      name: 'build_ui',
      arguments: { project: cold.projectDir },
    }, 18 * 60 * 1000);

    assert.equal(res.error, undefined, JSON.stringify(res));
    const text = res.result.content.find((part) => part.type === 'text');
    assert.ok(text, 'missing text content');
    const body = JSON.parse(text.text);
    assert.equal(res.result.isError, false, JSON.stringify(body));
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.exitCode, 0);
    // A successful build must never surface vcvars/vswhere probe noise here.
    assert.deepEqual(body.errors, []);
    assert.ok(!JSON.stringify(body.errors).includes('vswhere'), 'probe noise leaked into errors');

    const lvConf = path.join(cold.buildDir, 'lv_conf.h');
    assert.ok(fs.existsSync(lvConf), 'build_ui did not generate lv_conf.h before configuring CMake');
    assert.match(fs.readFileSync(lvConf, 'utf8'), /LV_CONF_H/);
    const expectedArtifacts = process.platform === 'win32'
      ? ['ui.dll', 'preview.exe', 'shot.exe']
      : ['shot'];
    for (const name of expectedArtifacts) {
      assert.ok(fs.existsSync(path.join(cold.buildDir, name)), `missing build artifact ${name}`);
    }
  } finally {
    await srv.close();
    fs.rmSync(cold.base, { recursive: true, force: true });
  }
});
