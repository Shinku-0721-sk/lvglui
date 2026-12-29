// Generic MCP / Skill decoupling guards: the top-level skill is the single
// source of truth, package/config files are client-agnostic, and the MCP
// server accepts startup flags without leaking non-JSON-RPC text to stdout.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';

import { callTool, parseServerArgs, resolveProjectDir } from '../../cli/lvglui-mcp.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SERVER = path.join(ROOT, 'cli', 'lvglui-mcp.mjs');
const SKILL = path.join(ROOT, 'skills', 'lvglui', 'SKILL.md');
const TOOL_NAMES = ['detect_project', 'doctor', 'init_ui', 'render_ui', 'replay_scene', 'build_ui', 'font', 'preview_ui'];

function samePath(actual, expected) {
  const a = path.resolve(actual);
  const b = path.resolve(expected);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('top-level skills/lvglui/SKILL.md is the generic single source of truth', () => {
  assert.ok(fs.existsSync(SKILL), `missing ${SKILL}`);
  assert.equal(fs.existsSync(path.join(ROOT, 'dsh', 'skills')), false, 'duplicate dsh/skills copy still exists');

  const raw = fs.readFileSync(SKILL, 'utf8');
  const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(frontmatter, 'SKILL.md must start with a YAML frontmatter block');
  assert.match(frontmatter[1], /^name:\s*lvglui\s*$/m);
  assert.match(frontmatter[1], /^description:\s*\S+/m);

  const body = raw.slice(frontmatter[0].length);
  assert.ok(!body.includes('mcp__lvglui__'), 'client-specific mcp__lvglui__ prefix must not be hard-coded');
  assert.ok(!body.includes('dsh install'), 'DSH-only install instructions must not be bound into the generic skill');

  for (const tool of TOOL_NAMES) {
    assert.ok(body.includes(tool), `generic tool name ${tool} is missing`);
  }
  for (const token of ['project', '--project', 'LVGLUI_PROJECT']) {
    assert.ok(body.includes(token), `cross-directory guidance token ${token} is missing`);
  }
  for (const phrase of ['手势', 'longpress', 'ui_port', '业务边界', 'AI 极速调试三步法', 'includeImage', 'treeMode', 'stepDiffs', 'expect']) {
    assert.ok(body.includes(phrase), `core guidance section ${phrase} is missing`);
  }
});

test('package.json exposes lvglui-mcp bin and ships the generic skill + wrapper', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.bin.lvglui, 'cli/lvglui.mjs');
  assert.ok(pkg.bin['lvglui-mcp'], 'package.json bin is missing lvglui-mcp');
  assert.equal(pkg.bin['lvglui-mcp'].replace(/^\.\//, ''), 'cli/lvglui-mcp.mjs');
  assert.ok(fs.existsSync(path.join(ROOT, 'cli', 'lvglui-mcp.mjs')));
  assert.match(pkg.description, /MCP/i);
  assert.match(pkg.description, /skill/i);
  assert.ok(!/DSH/.test(pkg.description), 'description should not be DSH-centric');

  for (const entry of ['skills', 'lvglui-mcp.cmd', 'dsh/lib', 'dsh/package.json', 'dsh/cordis.patch.template.yml']) {
    assert.ok(pkg.files.includes(entry), `package.json files is missing ${entry}`);
  }
  assert.ok(!pkg.files.includes('dsh/skills'), 'stale dsh/skills entry still in package.json files');

  const cmd = fs.readFileSync(path.join(ROOT, 'lvglui-mcp.cmd'), 'utf8');
  assert.match(cmd, /@echo off/);
  assert.match(cmd, /node "%~dp0cli\\lvglui-mcp\.mjs" %\*/);

  const dshPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'dsh', 'package.json'), 'utf8'));
  assert.ok(!dshPkg.files.includes('skills/'), 'dsh/package.json still ships the removed skills/ copy');
});

test('mcp.example.json is valid and free of machine-specific paths', () => {
  const file = path.join(ROOT, 'mcp.example.json');
  const text = fs.readFileSync(file, 'utf8');
  const config = JSON.parse(text);
  const server = config.mcpServers?.lvglui;
  assert.ok(server, 'mcpServers.lvglui is missing');
  assert.equal(server.command, 'node');
  assert.ok(Array.isArray(server.args) && server.args.length >= 1);
  assert.match(server.args[0], /cli[\\/]lvglui-mcp\.mjs$/);
  assert.ok(!text.includes('D:/LVGL_preview'), 'hard-coded checkout path leaked into mcp.example.json');
  assert.ok(!text.includes('D:/my_project'), 'hard-coded project path leaked into mcp.example.json');
  assert.ok(
    text.includes('--project') || server.env?.LVGLUI_PROJECT,
    'example should show --project or env.LVGLUI_PROJECT',
  );
});

test('parseServerArgs accepts --project forms, help, and rejects unknown flags', () => {
  assert.deepEqual(parseServerArgs([]), { ok: true, help: false, project: undefined });
  assert.deepEqual(parseServerArgs(['--project', 'D:/proj']), { ok: true, help: false, project: 'D:/proj' });
  assert.deepEqual(parseServerArgs(['--project=D:/proj2']), { ok: true, help: false, project: 'D:/proj2' });
  assert.deepEqual(parseServerArgs(['--help']), { ok: true, help: true, project: undefined });
  assert.deepEqual(parseServerArgs(['-h']), { ok: true, help: true, project: undefined });

  for (const argv of [['--unknown'], ['--project'], ['--project='], ['--project', '--help']]) {
    const parsed = parseServerArgs(argv);
    assert.equal(parsed.ok, false, `expected rejection for ${argv.join(' ')}`);
    assert.ok(parsed.error, 'rejection must carry a message');
  }
  assert.match(parseServerArgs(['--unknown']).error, /未知选项/);
});

test('resolveProjectDir precedence: call project > --project > LVGLUI_PROJECT > cwd', () => {
  const cwd = path.resolve('/tmp/lvglui-cwd');
  const arg = path.resolve('/tmp/lvglui-call');
  const startup = path.resolve('/tmp/lvglui-startup');
  const envDir = path.resolve('/tmp/lvglui-env');
  const env = { LVGLUI_PROJECT: envDir };
  const server = { project: startup };

  assert.equal(resolveProjectDir({ project: arg }, server, env, cwd), arg);
  assert.equal(resolveProjectDir({}, server, env, cwd), startup);
  assert.equal(resolveProjectDir({}, {}, env, cwd), envDir);
  assert.equal(resolveProjectDir({}, {}, {}, cwd), cwd);
  assert.equal(resolveProjectDir({ project: 'relative' }, server, env, cwd), path.resolve(cwd, 'relative'));
});

test('MCP invalid startup flags exit 2 with a clean stdout', () => {
  const bad = spawnSync(process.execPath, [SERVER, '--bogus'], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(bad.status, 2, `stderr: ${bad.stderr}`);
  assert.equal(bad.stdout, '', 'stdout must not carry non-JSON-RPC text');
  assert.match(bad.stderr, /--bogus/);

  const missing = spawnSync(process.execPath, [SERVER, '--project'], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');

  const help = spawnSync(process.execPath, [SERVER, '--help'], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--project/);
});

function startServer(args, { cwd, env }) {
  const child = spawn(process.execPath, [SERVER, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  return {
    get stderr() {
      return stderr;
    },
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}; stderr=${stderr}`));
        }, 30_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

test('MCP server --project startup default beats env/cwd and call project beats --project', async () => {
  const base = tempDir('lvglui-mcp-generic-');
  const cwd = path.join(base, 'cwd');
  const envDir = path.join(base, 'env');
  const startupDir = path.join(base, 'startup');
  const callDir = path.join(base, 'call');
  for (const dir of [cwd, envDir, startupDir, callDir]) fs.mkdirSync(dir, { recursive: true });

  const srv = startServer(['--project', startupDir], {
    cwd,
    env: { ...process.env, LVGLUI_PROJECT: envDir },
  });
  try {
    const init = await srv.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
    });
    assert.equal(init.result.protocolVersion, '2025-03-26');

    const viaStartup = await srv.request('tools/call', { name: 'detect_project', arguments: {} });
    assert.equal(viaStartup.error, undefined, JSON.stringify(viaStartup));
    assert.equal(viaStartup.result.isError, false);
    const startupBody = JSON.parse(viaStartup.result.content.find((part) => part.type === 'text').text);
    assert.ok(samePath(startupBody.root, startupDir), `expected ${startupDir}, got ${startupBody.root}`);

    const viaCall = await srv.request('tools/call', {
      name: 'detect_project',
      arguments: { project: callDir },
    });
    assert.equal(viaCall.error, undefined, JSON.stringify(viaCall));
    assert.equal(viaCall.result.isError, false);
    const callBody = JSON.parse(viaCall.result.content.find((part) => part.type === 'text').text);
    assert.ok(samePath(callBody.root, callDir), `expected ${callDir}, got ${callBody.root}`);
  } finally {
    await srv.close();
    assert.equal(srv.stderr, '', `server wrote to stderr:\n${srv.stderr}`);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('parseServerArgs rejects whitespace-only --project values', () => {
  for (const argv of [['--project', '   '], ['--project=\t'], ['--project=   '], ['--project=']]) {
    const parsed = parseServerArgs(argv);
    assert.equal(parsed.ok, false, `expected rejection for ${JSON.stringify(argv)}`);
    assert.match(parsed.error, /--project/);
  }
});

test('resolveProjectDir rejects unusable explicit project values instead of falling back', () => {
  const cwd = path.resolve('/tmp/lvglui-cwd');

  for (const value of ['', '   ', 123, null]) {
    assert.throws(
      () => resolveProjectDir({ project: value }, {}, {}, cwd),
      /project 参数/,
      `project=${JSON.stringify(value)} must be rejected`,
    );
  }
  assert.throws(() => resolveProjectDir({}, { project: '   ' }, {}, cwd), /--project/);

  // A whitespace-only env var is unset, not a project named "   ".
  assert.equal(resolveProjectDir({}, {}, { LVGLUI_PROJECT: '   ' }, cwd), cwd);
});

function toolBody(result) {
  return JSON.parse(result.content.find((part) => part.type === 'text').text);
}

test('callTool turns an invalid project argument into a validation error', async () => {
  for (const value of ['   ', 123, null]) {
    const r = await callTool('detect_project', { project: value });
    assert.equal(r.isError, true, `project=${JSON.stringify(value)}`);
    assert.match(toolBody(r).message, /project 参数/);
    assert.equal(toolBody(r).ok, false);
  }
});

test('render_ui rejects out-of-range frames and maxHeapPct values', async () => {
  for (const frames of [0, -1, 1.5, '12', true, 10001, Number.POSITIVE_INFINITY]) {
    const r = await callTool('render_ui', { frames });
    assert.equal(r.isError, true, `frames=${String(frames)} must be rejected`);
    assert.match(toolBody(r).message, /frames/);
  }
  for (const maxHeapPct of [0, 101, 50.5, '50', true, Number.NaN]) {
    const r = await callTool('render_ui', { maxHeapPct });
    assert.equal(r.isError, true, `maxHeapPct=${String(maxHeapPct)} must be rejected`);
    assert.match(toolBody(r).message, /maxHeapPct/);
  }

  // Valid scalars pass validation; the failure must come from the project
  // context instead of these options.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-mcp-valid-'));
  try {
    const r = await callTool('render_ui', { project, frames: 12, maxHeapPct: 70 });
    assert.equal(r.isError, true);
    assert.doesNotMatch(toolBody(r).message, /frames|maxHeapPct/);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('render_ui rebuild mapping: omitted = smart skip, true = force, false = no build', async () => {
  const { renderToolOptions } = await import('../../cli/lvglui-mcp.mjs');
  const smart = renderToolOptions({ project: 'D:/p', frames: 12 });
  assert.equal(smart.rebuild, undefined);
  assert.equal(smart.forceRebuild, false);

  const forced = renderToolOptions({ project: 'D:/p', rebuild: true });
  assert.equal(forced.rebuild, undefined);
  assert.equal(forced.forceRebuild, true);

  const skipped = renderToolOptions({ project: 'D:/p', rebuild: false });
  assert.equal(skipped.rebuild, false);
  assert.equal(skipped.forceRebuild, false);
});

test('render_ui validates includeImage, treeMode and expect options', async () => {
  for (const includeImage of ['false', 0, null]) {
    const r = await callTool('render_ui', { includeImage });
    assert.equal(r.isError, true, `includeImage=${JSON.stringify(includeImage)}`);
    assert.match(toolBody(r).message, /includeImage/);
  }
  for (const treeMode of ['full', '', 123, null]) {
    const r = await callTool('render_ui', { treeMode });
    assert.equal(r.isError, true, `treeMode=${JSON.stringify(treeMode)}`);
    assert.match(toolBody(r).message, /treeMode/);
  }

  // Empty expect array, empty condition, oversized list, step without gestures, out-of-range step.
  const badCases = [
    { expect: [] },
    { expect: [{ target: '@btn_count' }] },
    { expect: Array.from({ length: 65 }, () => ({ target: '@a', exists: true })) },
    { expect: [{ step: 1, target: '@btn_count', exists: true }] },
    {
      gestures: [{ type: 'tap', target: '@btn_count' }],
      expect: [{ step: 2, target: '@lbl_count', text: '1' }],
    },
  ];
  for (const args of badCases) {
    const r = await callTool('render_ui', args);
    assert.equal(r.isError, true, `expected rejection for ${JSON.stringify(args)}`);
    assert.match(toolBody(r).message, /expect/);
  }
});

test('MCP callTool rejects unknown parameters, invalid width/height, and allPages+expect', async () => {
  const unknown = await callTool('render_ui', { includeImages: false, tree_mode: 'compact' });
  assert.equal(unknown.isError, true);
  assert.match(toolBody(unknown).message, /未知参数/);
  assert.match(toolBody(unknown).message, /includeImages/);
  assert.match(toolBody(unknown).message, /tree_mode/);

  for (const bad of [-1, 0, 1.5, 4096, '240', null]) {
    const rw = await callTool('init_ui', { width: bad, height: 320 });
    assert.equal(rw.isError, true, `width=${JSON.stringify(bad)}`);
    assert.match(toolBody(rw).message, /width/);

    const rh = await callTool('render_ui', { width: 240, height: bad });
    assert.equal(rh.isError, true, `height=${JSON.stringify(bad)}`);
    assert.match(toolBody(rh).message, /height/);
  }

  for (const toolName of ['init_ui', 'render_ui', 'preview_ui']) {
    const rs = await callTool(toolName, { shape: 'diamond' });
    assert.equal(rs.isError, true, `${toolName} invalid shape`);
    assert.match(toolBody(rs).message, /shape/);
  }

  const conflict = await callTool('render_ui', {
    allPages: true,
    expect: [{ target: '@lbl', exists: true }],
  });
  assert.equal(conflict.isError, true);
  assert.match(toolBody(conflict).message, /allPages/);
  assert.match(toolBody(conflict).message, /expect/);
});

test('MCP doctor returns full check table before init and reports ok:false when toolchain fails', async () => {
  const project = tempDir('lvglui-mcp-doctor-');
  const prevToolchain = process.env.LVGLUI_TOOLCHAIN;
  const prevCc = process.env.LVGLUI_CC;
  process.env.LVGLUI_TOOLCHAIN = 'gcc';
  process.env.LVGLUI_CC = path.join(project, 'missing-gcc.exe');
  try {
    const r = await callTool('doctor', { project });
    assert.equal(r.isError, true);
    const body = toolBody(r);
    assert.equal(body.ok, false);
    assert.ok(Array.isArray(body.checks), 'doctor must return full checks array instead of short-circuiting');
    assert.doesNotMatch(body.message ?? '', /工程探测失败/);

    const ids = new Set(body.checks.map((c) => c.id));
    for (const id of ['tool', 'project', 'idf', 'lvgl', 'display', 'uiDir', 'entry', 'toolchain', 'uiPort', 'writable', 'appendOnly', 'readonly']) {
      assert.ok(ids.has(id), `doctor check ${id} missing from uninitialized project result`);
    }
    const tcCheck = body.checks.find((c) => c.id === 'toolchain');
    assert.equal(tcCheck.status, 'fail');
    assert.ok(Array.isArray(tcCheck.detail) && tcCheck.detail.length > 0, 'toolchain fail must expose tc.problems');
    assert.ok(tcCheck.detail.some((line) => String(line).includes('missing-gcc.exe')));
  } finally {
    if (prevToolchain === undefined) delete process.env.LVGLUI_TOOLCHAIN;
    else process.env.LVGLUI_TOOLCHAIN = prevToolchain;
    if (prevCc === undefined) delete process.env.LVGLUI_CC;
    else process.env.LVGLUI_CC = prevCc;
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('package.json files ships README.en.md and excludes docs/superpowers', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.5.1');
  assert.equal(pkg.private, true);
  assert.ok(pkg.files.includes('README.en.md'));
  assert.ok(pkg.files.includes('!docs/superpowers') || pkg.files.includes('!docs/superpowers/**'));
});

test('P1-37: render_ui rejects allPages+page and boolean parameters must be real booleans', async () => {
  const conflict = await callTool('render_ui', { allPages: true, page: 'home' });
  assert.equal(conflict.isError, true);
  assert.match(toolBody(conflict).message, /allPages/);
  assert.match(toolBody(conflict).message, /page/);

  const boolCases = [
    ['preview_ui', { stop: 'true' }, /stop/],
    ['preview_ui', { topmost: 'true' }, /topmost/],
    ['preview_ui', { stop: 1 }, /stop/],
    ['init_ui', { force: 'yes' }, /force/],
    ['render_ui', { allPages: 'true' }, /allPages/],
    ['render_ui', { rebuild: 1 }, /rebuild/],
    ['render_ui', { includeImage: 'false' }, /includeImage/],
    ['replay_scene', { list: 'true' }, /list/],
    ['replay_scene', { verify: 'true' }, /verify/],
    ['replay_scene', { noBuild: 0 }, /noBuild/],
  ];
  for (const [toolName, args, pattern] of boolCases) {
    const r = await callTool(toolName, args);
    assert.equal(r.isError, true, `${toolName} ${JSON.stringify(args)} must be rejected`);
    assert.match(toolBody(r).message, pattern);
    assert.match(toolBody(r).message, /boolean/);
  }

  // A real boolean still reaches normal argument handling: stop:true with a
  // directory that is not a project fails during context loading, not on the
  // type check (and never launches a preview window).
  const empty = tempDir('lvglui-mcp-bool-');
  try {
    const stopped = await callTool('preview_ui', { project: empty, stop: true });
    assert.equal(stopped.isError, true);
    assert.doesNotMatch(toolBody(stopped).message ?? '', /boolean/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('P1-37: tools/list schemas use integer bounds and disallow runtime-rejected zeros', async () => {
  const srv = startServer([], { cwd: ROOT, env: process.env });
  try {
    const list = await srv.request('tools/list', {});
    const tools = new Map(list.result.tools.map((tool) => [tool.name, tool]));
    const render = tools.get('render_ui').inputSchema.properties;
    const replay = tools.get('replay_scene').inputSchema.properties;
    const font = tools.get('font').inputSchema.properties;

    assert.deepEqual(
      { type: render.frames.type, minimum: render.frames.minimum, maximum: render.frames.maximum },
      { type: 'integer', minimum: 1, maximum: 10000 },
    );
    assert.deepEqual(
      { type: render.maxHeapPct.type, minimum: render.maxHeapPct.minimum, maximum: render.maxHeapPct.maximum },
      { type: 'integer', minimum: 1, maximum: 100 },
    );
    assert.deepEqual(
      { type: replay.maxHeapPct.type, minimum: replay.maxHeapPct.minimum, maximum: replay.maxHeapPct.maximum },
      { type: 'integer', minimum: 1, maximum: 100 },
    );
    assert.deepEqual(
      { type: font.size.type, minimum: font.size.minimum, maximum: font.size.maximum },
      { type: 'integer', minimum: 8, maximum: 64 },
    );
    assert.equal(render.seed.type, 'integer');
    assert.equal(render.seed.minimum, 0);
    assert.equal(render.seed.maximum, 4294967295);

    const gestureBranches = render.gestures.items.oneOf
      .filter((branch) => branch.type === 'object' && branch.properties?.type?.enum?.includes('wait'));
    assert.equal(gestureBranches.length, 1);
    const gestureProps = gestureBranches[0].properties;
    assert.deepEqual(gestureProps.steps.not, { const: 0 });
    const waitRule = gestureBranches[0].allOf.find(
      (rule) => rule.if?.properties?.type?.const === 'wait',
    );
    assert.equal(waitRule.then.properties.waitMs.minimum, 1);
    assert.equal(waitRule.then.properties.waitFrames.minimum, 1);

    assert.equal(render.simCommand.type, 'array');
    assert.equal(render.simCommand.minItems, 1);
    assert.deepEqual(
      { type: render.simDurationMs.type, minimum: render.simDurationMs.minimum, maximum: render.simDurationMs.maximum },
      { type: 'integer', minimum: 1, maximum: 600000 },
    );
    assert.deepEqual(
      { type: render.simTimeoutMs.type, minimum: render.simTimeoutMs.minimum, maximum: render.simTimeoutMs.maximum },
      { type: 'integer', minimum: 100, maximum: 120000 },
    );
    assert.deepEqual(
      { type: render.tickMs.type, minimum: render.tickMs.minimum, maximum: render.tickMs.maximum },
      { type: 'integer', minimum: 1, maximum: 33 },
    );

    const preview = tools.get('preview_ui').inputSchema.properties;
    assert.equal(preview.simCommand.type, 'array');
    assert.equal(preview.simCommand.minItems, 1);
    assert.deepEqual(
      { type: preview.simDurationMs.type, minimum: preview.simDurationMs.minimum, maximum: preview.simDurationMs.maximum },
      { type: 'integer', minimum: 1, maximum: 600000 },
    );
    assert.deepEqual(
      { type: preview.simTimeoutMs.type, minimum: preview.simTimeoutMs.minimum, maximum: preview.simTimeoutMs.maximum },
      { type: 'integer', minimum: 100, maximum: 120000 },
    );
    assert.deepEqual(
      { type: preview.tickMs.type, minimum: preview.tickMs.minimum, maximum: preview.tickMs.maximum },
      { type: 'integer', minimum: 1, maximum: 33 },
    );
    assert.deepEqual(
      { type: preview.simSpeed.type, minimum: preview.simSpeed.minimum, maximum: preview.simSpeed.maximum },
      { type: 'number', minimum: 0.25, maximum: 10 },
    );
    assert.equal(preview.simLoop.type, 'boolean');
  } finally {
    await srv.close();
  }
});

test('M24a: render_ui validates simCommand, simDurationMs, simTimeoutMs and tickMs', async () => {
  const { renderToolOptions } = await import('../../cli/lvglui-mcp.mjs');
  const mapped = renderToolOptions({
    project: 'D:/p',
    simCommand: ['node', 'sim.mjs'],
    simDurationMs: 1200,
    simTimeoutMs: 4000,
    tickMs: 10,
  });
  assert.deepEqual(mapped.sim, ['node', 'sim.mjs']);
  assert.equal(mapped.simDurationMs, 1200);
  assert.equal(mapped.simTimeoutMs, 4000);
  assert.equal(mapped.tickMs, 10);

  for (const args of [
    { simCommand: 'node sim.mjs' },
    { simCommand: [] },
    { simCommand: ['node', ''] },
    { simCommand: ['node', 'sim.mjs'], allPages: true },
    { simDurationMs: 500 },
    { simTimeoutMs: 1000 },
    { simCommand: ['node', 'sim.mjs'], simDurationMs: 0 },
    { simCommand: ['node', 'sim.mjs'], simDurationMs: 600001 },
    { simCommand: ['node', 'sim.mjs'], simTimeoutMs: 99 },
    { simCommand: ['node', 'sim.mjs'], tickMs: 0 },
    { simCommand: ['node', 'sim.mjs'], tickMs: 34 },
  ]) {
    const r = await callTool('render_ui', args);
    assert.equal(r.isError, true, `expected rejection for ${JSON.stringify(args)}`);
  }
});

test('M24c P0-1: MCP stdio server drains async requests on immediate EOF and preserves strict FIFO order', async () => {
  const base = tempDir('lvglui-mcp-serial-');
  const delayScript = path.join(base, 'delay.mjs');
  fs.writeFileSync(delayScript, 'setTimeout(() => { process.stdout.write(JSON.stringify({ done: true }) + "\\n"); }, 180);\n', 'utf8');
  const runChild = (lines) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: base,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const received = [];
    let stderr = '';
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      try { received.push(JSON.parse(line)); } catch { /* ignore */ }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, received, stderr }));
    for (const msg of lines) child.stdin.write(`${JSON.stringify(msg)}\n`);
    child.stdin.end();
  });

  try {
    // 1. initialize + async render_ui with delayed simCommand followed immediately by EOF.
    const eofRes = await runChild([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'render_ui',
          arguments: {
            project: base,
            simCommand: [process.execPath, delayScript],
            simDurationMs: 100,
          },
        },
      },
    ]);
    assert.equal(eofRes.code, 0, eofRes.stderr);
    assert.deepEqual(eofRes.received.map((m) => m.id), [1, 2]);

    // 2. Slow async request followed by fast ping must reply strictly in [slowId, pingId] order.
    const orderRes = await runChild([
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'render_ui',
          arguments: {
            project: base,
            simCommand: [process.execPath, delayScript],
            simDurationMs: 100,
          },
        },
      },
      { jsonrpc: '2.0', id: 11, method: 'ping', params: {} },
    ]);
    assert.equal(orderRes.code, 0, orderRes.stderr);
    assert.deepEqual(orderRes.received.map((m) => m.id), [10, 11]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('M25a: preview_ui validates simCommand, stop mutual exclusion, simSpeed and simLoop', async () => {
  for (const args of [
    { stop: true, simCommand: ['node', 'sim.mjs'] },
    { stop: true, simLoop: true },
    { stop: true, tickMs: 16 },
    { simCommand: 'node sim.mjs' },
    { simCommand: [] },
    { simCommand: ['node', 'sim.mjs'], simSpeed: 99 },
    { simCommand: ['node', 'sim.mjs'], simSpeed: 0.1 },
    { simCommand: ['node', 'sim.mjs'], simSpeed: '2' },
    { simCommand: ['node', 'sim.mjs'], simLoop: 'true' },
    { simLoop: true },
    { simSpeed: 1.5 },
    { simDurationMs: 500 },
    { simTimeoutMs: 1000 },
    { tickMs: 16 },
    { tickMs: 0 },
    { tickMs: 34 },
  ]) {
    const r = await callTool('preview_ui', args);
    assert.equal(r.isError, true, `expected rejection for preview_ui ${JSON.stringify(args)}`);
  }
});

test('M26a: render_ui and replay_scene expose boolean strictSim and validate it', async () => {
  const { renderToolOptions } = await import('../../cli/lvglui-mcp.mjs');
  assert.equal(renderToolOptions({ strictSim: true }).strictSim, true);
  assert.equal(renderToolOptions({}).strictSim, undefined);

  const srv = startServer([], { cwd: ROOT, env: process.env });
  try {
    const list = await srv.request('tools/list', {});
    const tools = new Map(list.result.tools.map((tool) => [tool.name, tool]));
    const render = tools.get('render_ui').inputSchema.properties;
    const replay = tools.get('replay_scene').inputSchema.properties;
    const preview = tools.get('preview_ui').inputSchema.properties;
    assert.equal(render.strictSim.type, 'boolean');
    assert.equal(replay.strictSim.type, 'boolean');
    assert.equal(preview.strictSim, undefined);
  } finally {
    await srv.close();
  }

  for (const args of [
    { strictSim: 'true', simCommand: ['node', 'sim.mjs'] },
    { strictSim: 1, simCommand: ['node', 'sim.mjs'] },
  ]) {
    const r = await callTool('render_ui', args);
    assert.equal(r.isError, true, `expected rejection for ${JSON.stringify(args)}`);
    assert.match(r.content[0].text, /strictSim.*boolean/);
  }
  const noSim = await callTool('render_ui', { strictSim: true });
  assert.equal(noSim.isError, true);
  assert.match(noSim.content[0].text, /strictSim.*simCommand/);

  for (const args of [
    { scene: 's1', strictSim: 'true' },
    { scene: 's1', strictSim: 0 },
  ]) {
    const r = await callTool('replay_scene', args);
    assert.equal(r.isError, true, `expected rejection for ${JSON.stringify(args)}`);
    assert.match(r.content[0].text, /strictSim.*boolean/);
  }
  const listConflict = await callTool('replay_scene', { list: true, strictSim: true });
  assert.equal(listConflict.isError, true);
  assert.match(listConflict.content[0].text, /list: true/);
});

test('P1-16: MCP stdio server exits cleanly on broken stdout pipe and flushes large responses before exit', async () => {
  const base = tempDir('lvglui-mcp-pipe-');
  try {
    // (a) Early stdout destruction must not crash with an unhandled EPIPE stack.
    const epipeRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVER], {
        cwd: base,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
      child.stdout.destroy();
      for (let i = 1; i <= 5; i += 1) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list', params: {} })}\n`);
      }
      child.stdin.end();
    });
    assert.equal(epipeRes.code, 0, epipeRes.stderr);
    assert.doesNotMatch(epipeRes.stderr, /EPIPE|Error:/);

    // (b) Burst of large responses followed immediately by stdin EOF must arrive intact.
    const count = 20;
    const flushRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVER], {
        cwd: base,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      for (let i = 1; i <= count; i += 1) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list', params: {} })}\n`);
      }
      child.stdin.end();
    });
    assert.equal(flushRes.code, 0, flushRes.stderr);
    assert.equal(flushRes.stderr, '');
    assert.ok(Buffer.byteLength(flushRes.stdout, 'utf8') > 128 * 1024, 'expected > 128 KiB total output');
    const lines = flushRes.stdout.trim().split('\n');
    assert.equal(lines.length, count);
    const parsed = lines.map((line) => JSON.parse(line));
    assert.deepEqual(parsed.map((m) => m.id), Array.from({ length: count }, (_, idx) => idx + 1));
    assert.ok(parsed.every((m) => Array.isArray(m.result?.tools) && m.result.tools.length === TOOL_NAMES.length));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P1-17: callTool rejects non-string and empty/whitespace string parameters at entry', async () => {
  const project = tempDir('lvglui-mcp-str-');
  try {
    const cases = [
      ['render_ui', { project, page: 0 }, /page.*string/],
      ['render_ui', { project, scroll: 123 }, /scroll.*string/],
      ['render_ui', { project, outDir: '' }, /outDir.*空/],
      ['render_ui', { project, outDir: '   ' }, /outDir.*空/],
      ['render_ui', { project, page: '   ' }, /page.*空/],
      ['render_ui', { project, scroll: '' }, /scroll.*空/],
      ['preview_ui', { project, page: 123 }, /page.*string/],
      ['preview_ui', { project, page: '' }, /page.*空/],
    ];
    for (const [toolName, args, pattern] of cases) {
      const r = await callTool(toolName, args);
      assert.equal(r.isError, true, `${toolName} ${JSON.stringify(args)} must be rejected`);
      assert.match(toolBody(r).message, pattern);
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});
