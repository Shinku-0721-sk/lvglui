// Render the committed fixture through core/context + core/render directly: the
// same code path the CLI drives, without spawning a process. Determinism is
// checked between two runs of the same build, not against a golden hash, so the
// test does not depend on a particular LVGL commit's pixels.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { loadContext } from '../../core/context.mjs';
import { renderProject } from '../../core/render.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const fx = ensureFixture();
const SKIP = fx.skip ?? false;

function hasName(node, name) {
  if (node === null || typeof node !== 'object') return false;
  if (node.name === name) return true;
  const children = Array.isArray(node.children) ? node.children : [];
  return children.some((child) => hasName(child, name));
}

test('fixture renders a deterministic PNG and the named tree', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);

  const first = renderProject(ctx);
  assert.equal(first.ok, true, `renderProject failed: ${first.error?.message ?? 'unknown error'}`);

  const second = renderProject(ctx, { rebuild: false });
  assert.equal(second.ok, true, `warm renderProject failed: ${second.error?.message ?? 'unknown error'}`);

  assert.equal(second.meta.png.sha256, first.meta.png.sha256);
  assert.equal(second.buildMs, 0);

  assert.equal(hasName(first.tree?.root, 'home.title'), true);
  assert.ok(first.tree.nodes > 0, `nodes: ${first.tree.nodes}`);
  assert.equal(first.tree.truncated, false);
  assert.equal(first.meta.tree.truncated, false);
  assert.equal(JSON.parse(fs.readFileSync(first.treePath, 'utf8')).truncated, false);
  assert.equal(first.diagnostics.summary.errors, 0);
  assert.equal(first.diagnostics.summary.warnings, 0);
  assert.equal(first.meta.display.width, 240);
  assert.equal(first.meta.display.height, 320);
  assert.equal(first.meta.display.colorDepth, 16);
  assert.ok(fs.existsSync(first.pngPath));
  assert.ok(fs.existsSync(first.treePath));
  assert.ok(fs.existsSync(first.metaPath));

  // A warm rebuild must not need the toolchain: only an actual build resolves
  // one. Broken explicit build paths make findToolchain fail deterministically,
  // so a warm render that still succeeds proves they were never consulted. The
  // fixture copy is shared between test files, so the config is restored after.
  const configFile = path.join(fx.projectDir, 'lvglui.json');
  const savedConfig = fs.readFileSync(configFile);
  try {
    const config = JSON.parse(savedConfig.toString('utf8'));
    config.build = {
      dir: typeof config.build?.dir === 'string' ? config.build.dir : '.lvglui/build',
      vcvars: 'Z:/no-such-toolchain/vcvars64.bat',
      cmake: 'Z:/no-such-toolchain/cmake.exe',
      ninja: 'Z:/no-such-toolchain/ninja.exe',
    };
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);

    const brokenCtx = loadContext({ projectDir: fx.projectDir });
    assert.ok(brokenCtx.ok, `loadContext failed:\n${brokenCtx.problems.join('\n')}`);

    const warm = renderProject(brokenCtx, { rebuild: false });
    assert.equal(
      warm.ok,
      true,
      `warm render should not need a toolchain: ${warm.error?.message ?? 'unknown error'}`,
    );
    assert.equal(warm.buildMs, 0);
    assert.equal(warm.meta.png.sha256, first.meta.png.sha256);
  } finally {
    fs.writeFileSync(configFile, savedConfig);
  }
});
