// End-to-end integration test for M12 static visual & layout diagnostics:
// renders real RGB565 pixels through shot.exe and verifies that
//   1. dark-on-dark label triggers [low-contrast] from sampled framebuffer bg,
//   2. blue+white button and dark+white label produce zero contrast warnings,
//   3. overlapping buttons trigger [overlap],
//   4. 12x12 clickable button triggers [tiny-target],
//   5. duplicate @dup_btn triggers [duplicate-name],
//   6. hidden label exports no textColor/bgColor and triggers no warning,
//   7. compact/interactive trees omit textColor/bgColor while meta.warnings and
//      MCP render_ui(includeImage: false, treeMode: "none") preserve warnings.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { callTool } from '../../cli/lvglui-mcp.mjs';
import { loadContext } from '../../core/context.mjs';
import { renderProject } from '../../core/render.mjs';
import { buildInteractiveTree } from '../../core/tree.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const fx = ensureFixture('diagnostics');

function findNode(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findNode(child, name);
    if (hit) return hit;
  }
  return null;
}

test('shot.exe RGB565 color sampling and M12 diagnostics hit all 4 rules without false positives', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, async () => {
  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);

  const result = renderProject(ctx, { frames: 4 });
  assert.equal(result.ok, true, `renderProject failed: ${result.error?.message ?? 'unknown error'}`);

  const raw = JSON.parse(fs.readFileSync(result.treePath, 'utf8'));
  const lblLow = findNode(raw.root, 'lbl_low');
  const lblBlue = findNode(raw.root, 'lbl_blue_ok');
  const lblWhite = findNode(raw.root, 'lbl_white_ok');
  const lblHidden = findNode(raw.root, 'lbl_hidden');

  assert.equal(lblLow?.textColor, '#222222');
  assert.match(lblLow?.bgColor ?? '', /^#[0-9a-f]{6}$/);
  assert.equal(lblBlue?.textColor, '#ffffff');
  assert.match(lblBlue?.bgColor ?? '', /^#[0-9a-f]{6}$/);
  assert.equal(lblWhite?.textColor, '#ffffff');
  assert.match(lblWhite?.bgColor ?? '', /^#[0-9a-f]{6}$/);
  assert.equal(lblHidden?.textColor, undefined);
  assert.equal(lblHidden?.bgColor, undefined);

  // Compact & interactive trees must not leak sampling colors.
  const compactLow = findNode(result.tree.root, 'lbl_low');
  assert.equal(compactLow?.textColor, undefined);
  assert.equal(compactLow?.bgColor, undefined);
  const interactive = buildInteractiveTree(raw);
  const interactiveLow = interactive.nodes.find((n) => n.name === 'lbl_low');
  assert.equal(interactiveLow?.textColor, undefined);
  assert.equal(interactiveLow?.bgColor, undefined);

  const warnings = result.diagnostics.warnings;
  assert.ok(Array.isArray(warnings) && warnings.length >= 4, `unexpected warnings: ${JSON.stringify(warnings)}`);
  assert.deepEqual(result.meta.warnings, warnings);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.metaPath, 'utf8')).warnings, warnings);

  // Exactly the expected rules fire, and healthy labels stay clean.
  assert.ok(
    warnings.some((w) => w.startsWith('[low-contrast]') && w.includes('@lbl_low')),
    `missing low-contrast for @lbl_low: ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    !warnings.some((w) => w.startsWith('[low-contrast]') && w.includes('@lbl_blue_ok')),
    `false positive low-contrast for @lbl_blue_ok: ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    !warnings.some((w) => w.startsWith('[low-contrast]') && w.includes('@lbl_white_ok')),
    `false positive low-contrast for @lbl_white_ok: ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    !warnings.some((w) => w.includes('@lbl_hidden')),
    `hidden label must not trigger warnings: ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    warnings.some((w) => w.startsWith('[overlap]') && w.includes('@ov_a') && w.includes('@ov_b')),
    `missing overlap warning for @ov_a/@ov_b: ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    warnings.some((w) => w.startsWith('[tiny-target]') && w.includes('@btn_tiny') && w.includes('12x12px')),
    `missing tiny-target warning for @btn_tiny: ${JSON.stringify(warnings)}`,
  );
  assert.ok(
    warnings.some((w) => w.startsWith('[duplicate-name]') && w.includes('"@dup_btn"') && w.includes('2 times')),
    `missing duplicate-name warning for @dup_btn: ${JSON.stringify(warnings)}`,
  );

  // MCP render_ui with includeImage: false + treeMode: "none" must still emit all warnings.
  const mcp = await callTool('render_ui', {
    project: fx.projectDir,
    frames: 4,
    rebuild: false,
    includeImage: false,
    treeMode: 'none',
  });
  assert.equal(mcp.isError, false, JSON.stringify(mcp));
  assert.equal(mcp.content.some((part) => part.type === 'image'), false);
  const body = JSON.parse(mcp.content.find((part) => part.type === 'text').text);
  assert.equal(body.tree, undefined);
  assert.deepEqual(body.diagnostics.warnings, warnings);
  assert.deepEqual(body.meta.warnings, warnings);
});
