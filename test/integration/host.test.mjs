// Host-build integration test on the committed fixture: compile the tool's host
// targets through core/, render a headless frame, dump the widget tree and check
// the raw framebuffer's pixels.
//
// This test runs a full MSVC/LVGL compile, so it is slow (minutes on a cold
// build). It is skipped only when the fixture or the C toolchain is absent; a
// compile failure is a test failure, never a skip.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { loadContext } from '../../core/context.mjs';
import { writeLvConf } from '../../core/kconfig.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { buildHost } from '../../core/build.mjs';
import { shotExeName } from '../../core/platform.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const fx = ensureFixture();

// The fixture's home page fills the screen with 0xCC2222. LVGL converts RGB888
// to RGB565 by dropping the low bits (lv_color_to_u16), so 0xCC keeps the top
// five bits and 0x22 the top six (green) or five (blue).
function rgb565(r8, g8, b8) {
  return ((r8 >> 3) << 11) | ((g8 >> 2) << 5) | (b8 >> 3);
}

const HOME_RGB565 = rgb565(0xcc, 0x22, 0x22);

function tail(text, limit = 4000) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `...\n${value.slice(value.length - limit)}`;
}

function findByName(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findByName(child, name);
    if (hit) return hit;
  }
  return null;
}

function countNodes(node) {
  if (!node || typeof node !== 'object') return 0;
  let n = 1;
  for (const child of Array.isArray(node.children) ? node.children : []) n += countNodes(child);
  return n;
}

test('host build renders the fixture and dumps a widget tree', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);
  assert.ok(ctx.sdkconfig, 'the fixture has no sdkconfig');
  assert.ok(ctx.lvgl.dir, 'LVGL directory was not found');

  // buildHost only builds; lv_conf.h must be generated first.
  writeLvConf({ sdkconfig: ctx.sdkconfig, lvglDir: ctx.lvgl.dir, out: ctx.lvConfPath });

  // loadContext never discovers the toolchain (doctor does that separately).
  const tc = findToolchain({ root: ctx.root, config: ctx.config, idf: ctx.idf, env: process.env });
  if (!tc.ok) {
    const message = `toolchain unavailable: ${tc.problems.join('; ')}`;
    // CI always has the toolchain; skipping there would hide a broken image.
    if (process.env.LVGLUI_TEST_REQUIRE === '1') assert.fail(message);
    t.skip(message);
    return;
  }

  const buildCtx = {
    ...ctx,
    toolchain: {
      kind: tc.kind,
      cc: tc.cc,
      ar: tc.ar,
      vcvars: tc.vcvars,
      cmake: tc.cmake,
      ninja: tc.ninja,
      version: tc.version,
      target: tc.target,
    },
  };
  const build = buildHost(buildCtx);
  if (!build.ok) {
    let log = build.stderr;
    try {
      log = fs.readFileSync(build.logPath, 'utf8');
    } catch {
      // fall back to captured stderr
    }
    assert.fail(
      `buildHost failed (exit ${build.exitCode}, ${build.durationMs} ms)\n${tail(log)}`,
    );
  }

  // ui_dump_tree does not create the directory.
  fs.mkdirSync(ctx.outDir, { recursive: true });
  const rawPath = path.join(ctx.buildDir, '.fb.bin');
  const treePath = path.join(ctx.outDir, 'tree.json');

  const shot = spawnSync(
    path.join(ctx.buildDir, shotExeName()),
    ['--raw', rawPath, '--frames', '12', '--tree', treePath],
    { encoding: 'utf8', timeout: 120_000 },
  );
  assert.equal(
    shot.status,
    0,
    `shot.exe failed (status ${shot.status}):\n${tail(`${shot.stdout ?? ''}\n${shot.stderr ?? ''}`)}`,
  );

  // stdout contract for the raw path: the last line is "w h repaints path"
  // (ui_attach's dump_names lines precede it).
  const resultLine = String(shot.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).at(-1);
  assert.match(
    resultLine,
    /^240 320 \d+ .*\.fb\.bin$/,
    `unexpected shot result line: ${JSON.stringify(resultLine)}`,
  );

  const tree = JSON.parse(fs.readFileSync(treePath, 'utf8'));
  assert.ok(tree.root && typeof tree.root === 'object', 'tree.root is missing');
  assert.ok(tree.nodes > 0, `tree.nodes must be > 0, got ${tree.nodes}`);
  assert.equal(countNodes(tree.root), tree.nodes, 'tree.nodes does not match the node count');
  assert.equal(tree.truncated, false, 'this tree fits the caps, so truncated must be false');

  const homeTitle = findByName(tree.root, 'home.title');
  assert.ok(homeTitle, 'no object named "home.title" in the tree');
  assert.equal(homeTitle.cls, 'lv_label', `home.title has class ${JSON.stringify(homeTitle.cls)}`);

  // Pixel proof from the raw frame: shot.exe writes the LVGL RGB565 buffer
  // little-endian, so a pixel is `lo | hi << 8`. The home background covers the
  // whole screen; only the centered label and its antialiasing differ.
  const frame = fs.readFileSync(rawPath);
  const pixels = 240 * 320;
  assert.equal(frame.length, pixels * 2, 'raw framebuffer has an unexpected size');
  let matches = 0;
  for (let i = 0; i < pixels; i++) {
    if ((frame[i * 2] | (frame[i * 2 + 1] << 8)) === HOME_RGB565) matches++;
  }
  const share = matches / pixels;
  assert.ok(
    share >= 0.8,
    `home background 0x${HOME_RGB565.toString(16)} covers only ${(share * 100).toFixed(1)}% of the frame`,
  );
});
