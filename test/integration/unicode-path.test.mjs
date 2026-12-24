// Unicode paths end to end: build and shot.exe must work when the project and
// the output directory are not representable in the process ANSI code page.
// The project path mixes Chinese (项目) with Korean (한글) so it is outside
// both CP936 (a Chinese Windows cannot encode 한글) and CP1252 (an English
// Windows cannot encode either); the output path adds ß as well. Before the
// shot.exe wmain + _wfopen fix, the build ran but shot.exe could not open the
// PNG/tree paths, and before the build.cmd chcp 65001 fix the batch file itself
// mangled the project path. GCC's assembler/linker also take their output paths
// through the ANSI code page, so the build layer must hand CMake a path that
// survives that boundary.
//
// The copy is created under the shared fixture root (inside the OS temp dir) so
// a cold build really happens in the Unicode directory; it is removed in the
// finally block. The LVGL cache stays where the fixture helper found it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { loadContext } from '../../core/context.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { shotExeName } from '../../core/platform.mjs';
import { ensureFixture, repoRoot, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture();
const SKIP = fx.skip ?? false;
const DISPLAY = { width: 240, height: 320, colorDepth: 16 };

function writeConfig(projectDir) {
  const config = {
    schema: 1,
    idfPath: fx.idfDir,
    lvglDir: fx.lvglDir,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: DISPLAY,
    build: { dir: '.lvglui/build' },
  };
  fs.writeFileSync(path.join(projectDir, 'lvglui.json'), `${JSON.stringify(config, null, 2)}\n`);
}

function findNamed(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findNamed(child, name);
    if (hit) return hit;
  }
  return null;
}

// fs.cpSync() in Node 22 crashes (0xC0000005) when the destination mixes
// several non-ACP scripts, so the fixture copy is done one entry at a time.
function copyTree(src, dst) {
  const stat = fs.lstatSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) copyTree(path.join(src, entry), path.join(dst, entry));
  } else {
    fs.copyFileSync(src, dst);
  }
}

// A failed cold build is hard to diagnose from the JSON alone; include the end
// of build.log (compiler/CMake output) so any CI failure is self-explanatory.
function buildLogTail(projectDir) {
  const logPath = path.join(projectDir, '.lvglui', 'build', 'build.log');
  try {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    return `\n--- last 40 lines of ${logPath} ---\n${lines.slice(-40).join('\n')}`;
  } catch {
    return '';
  }
}

test('build + shot.exe render a project under a Unicode path', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const fixtureRoot = path.dirname(fx.projectDir);
  // The project path mixes Chinese and Korean: 项目 is outside CP1252 (English
  // Windows) while 한글 is outside both CP1252 and CP936 (Chinese Windows), so
  // the build layer must pass the compiler an ANSI-safe path on every Windows
  // locale, and shot.exe must go through the UTF-16 layer for both the raw/tree
  // input and the PNG output. The project name ends with ASCII digits on
  // purpose: CMake 4.0.3 fail-fasts on some path shapes that end in CJK, which
  // is a toolchain bug outside this project.
  const projectDir = path.join(fixtureRoot, `unicode-项目-한글-${process.pid}`);
  const outDir = path.join(projectDir, '输出-한글-ß');

  try {
    fs.rmSync(projectDir, { recursive: true, force: true });
    copyTree(path.join(repoRoot, 'test', 'fixtures', 'basic'), projectDir);
    writeConfig(projectDir);

    const ctx = loadContext({ projectDir });
    assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);

    const tc = findToolchain({ root: ctx.root, config: ctx.config, idf: ctx.idf, env: process.env });
    if (!tc.ok) {
      const message = `toolchain unavailable: ${tc.problems.join('; ')}`;
      if (process.env.LVGLUI_TEST_REQUIRE === '1') assert.fail(message);
      t.skip(message);
      return;
    }

    // A cold build in the Unicode directory: no --no-build, no copied state.
    const run = runCli([
      'render', '--project', projectDir, '--out', outDir, '--frames', '1', '--json',
    ], { timeoutMs: 15 * 60 * 1000 });
    assert.equal(
      run.status,
      0,
      `render under a Unicode path failed (exit ${run.status})\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}${buildLogTail(projectDir)}`,
    );
    const body = run.json();
    assert.equal(
      body.ok,
      true,
      `render failed: ${body.error?.message ?? 'unknown error'}${buildLogTail(projectDir)}`,
    );
    assert.ok(body.buildMs > 0, 'the render must have performed a real cold build');

    if (process.platform === 'win32') {
      // M6a's generated script switches cmd.exe to UTF-8 before touching paths;
      // CRLF is required because LF-only batch files lose their place once the
      // code page is 65001 and a line contains multi-byte characters.
      const scriptPath = path.join(projectDir, '.lvglui', 'build', 'build.cmd');
      const script = fs.readFileSync(scriptPath, 'utf8');
      assert.ok(
        script.startsWith('@echo off\r\nchcp 65001 >nul\r\n'),
        `build.cmd must switch to code page 65001 with CRLF: ${JSON.stringify(script.slice(0, 60))}`,
      );
      assert.equal(/(^|[^\r])\n/.test(script), false, 'build.cmd must not contain bare LF');
    } else {
      const scriptPath = path.join(projectDir, '.lvglui', 'build', 'build.sh');
      const script = fs.readFileSync(scriptPath, 'utf8');
      assert.ok(script.startsWith('#!/usr/bin/env sh\n'), 'build.sh must start with POSIX sh shebang');
      assert.equal(script.includes('\r'), false, 'build.sh must use LF line endings');
    }

    // shot.exe wrote both artifacts through the UTF-8 -> UTF-16 path.
    const png = fs.readFileSync(body.pngPath);
    assert.deepEqual(
      png.subarray(0, 8),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      `not a PNG: ${body.pngPath}`,
    );
    assert.equal(png.readUInt32BE(16), 240, 'PNG width must match the display');
    assert.equal(png.readUInt32BE(20), 320, 'PNG height must match the display');

    const tree = JSON.parse(fs.readFileSync(body.treePath, 'utf8'));
    assert.ok(tree.nodes > 0, `tree.nodes must be > 0, got ${tree.nodes}`);
    assert.equal(tree.truncated, false);
    assert.ok(findNamed(tree.root, 'home.title'), 'tree is missing the fixture home page title');

    const meta = JSON.parse(fs.readFileSync(body.metaPath, 'utf8'));
    assert.equal(meta.tree.truncated, false);
    assert.equal(meta.tree.nodes > 0, true);

    // Direct shot.exe calls cover the remaining writers with Unicode output
    // paths: the raw framebuffer + tree dump (ui_entry.c/write_raw) and the
    // stored-block PNG encoder (png_write.c), which the Node pipeline above
    // does not exercise.
    const shotExe = path.join(projectDir, '.lvglui', 'build', shotExeName());
    const runShot = (args) => spawnSync(shotExe, args, { encoding: 'utf8', timeout: 120_000 });

    const directRaw = path.join(outDir, 'shot-direct-输出.bin');
    const directTree = path.join(outDir, 'tree-direct-输出.json');
    const rawRun = runShot(['--raw', directRaw, '--tree', directTree, '--frames', '1']);
    assert.equal(
      rawRun.status,
      0,
      `shot.exe --raw/--tree under a Unicode path failed:\n${rawRun.stdout ?? ''}\n${rawRun.stderr ?? ''}`,
    );
    assert.equal(fs.statSync(directRaw).size, 240 * 320 * 2);
    assert.equal(JSON.parse(fs.readFileSync(directTree, 'utf8')).truncated, false);

    const directPng = path.join(outDir, 'shot-direct-输出.png');
    const pngRun = runShot(['--out', directPng, '--frames', '1']);
    assert.equal(
      pngRun.status,
      0,
      `shot.exe --out under a Unicode path failed:\n${pngRun.stdout ?? ''}\n${pngRun.stderr ?? ''}`,
    );
    const direct = fs.readFileSync(directPng);
    assert.deepEqual(direct.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(direct.readUInt32BE(16), 240);
    assert.equal(direct.readUInt32BE(20), 320);
    assert.ok(direct.length > 200_000, `stored-block PNG should be ~230 KB, got ${direct.length}`);
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
