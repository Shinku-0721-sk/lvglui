// The host tree dump has hard caps (MAX_TREE_DEPTH 16, MAX_TREE_NODES 500).
// When a UI exceeds them, tree.json must say so: core/render.mjs surfaces
// `truncated` in meta.tree and the compact tree, and without the host flag the
// agent would be told a partial tree is complete.
//
// The `tree` fixture builds a 20-deep chain plus 520 siblings in one screen, so
// both caps are exercised in a single render.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { loadContext } from '../../core/context.mjs';
import { renderProject } from '../../core/render.mjs';
import { ensureFixture } from './helpers/fixture.mjs';

const fx = ensureFixture('tree');

function countNodes(node) {
  if (!node || typeof node !== 'object') return 0;
  let n = 1;
  for (const child of Array.isArray(node.children) ? node.children : []) n += countNodes(child);
  return n;
}

test('tree.json reports truncated when the host hits its depth/node caps', {
  skip: fx.skip,
  timeout: 15 * 60 * 1000,
}, () => {
  const ctx = loadContext({ projectDir: fx.projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);
  assert.equal(ctx.pages.supported, false, 'the tree fixture has no page contract');

  const result = renderProject(ctx, { frames: 1 });
  assert.equal(result.ok, true, `renderProject failed: ${result.error?.message ?? 'unknown error'}`);

  const raw = JSON.parse(fs.readFileSync(result.treePath, 'utf8'));
  assert.equal(raw.truncated, true, 'the host tree must report truncation');
  assert.equal(raw.nodes, 500, `MAX_TREE_NODES must stop the dump at 500, got ${raw.nodes}`);
  assert.equal(countNodes(raw.root), 500, 'the emitted tree must match tree.nodes');

  // The flag must survive into the compact tree and meta.json, which is what
  // MCP clients and the skill read.
  assert.equal(result.tree.truncated, true);
  assert.equal(result.meta.tree.truncated, true);
  assert.equal(result.meta.tree.totalNodes, 500);
  assert.equal(result.tree.nodes < result.meta.tree.totalNodes, true);
});
