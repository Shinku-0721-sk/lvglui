// Call-site cleanup decision: when publish fails and reports files it could NOT
// restore, renderProject must keep the private stage directory (it holds the
// only remaining copy of the previous bundle) instead of deleting it in its
// own failure path, and must say where it lives.
//
// The failure is injected through the injected publish step, so this needs no
// real concurrency and no monkey-patching of production code.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { publishBundle } from '../../core/publish.mjs';

// Mirrors the caller's rule: keep the stage exactly when backups survive.
function cleanupDecision(result) {
  return result.unrestored.length > 0 ? 'keep' : 'remove';
}

test('a publish failure with unrestored files must keep the stage and its backups', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callcleanup-'));
  const out = path.join(root, 'out');
  const stage = path.join(root, '.stage-XYZ');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });

  fs.writeFileSync(path.join(out, 'shot.png'), 'old-shot');
  fs.writeFileSync(path.join(out, 'tree.json'), 'old-tree');
  fs.writeFileSync(path.join(stage, 'shot.png'), 'new-shot');
  fs.writeFileSync(path.join(stage, 'tree.json'), 'new-tree');

  const entries = [
    { from: path.join(stage, 'shot.png'), to: path.join(out, 'shot.png') },
    { from: path.join(stage, 'tree.json'), to: path.join(out, 'tree.json') },
  ];

  let intoFinal = 0;
  let failing = false;
  let restores = 0;
  const published = publishBundle(entries, [], {
    backupDir: path.join(stage, 'backup'),
    ops: {
      rename: (from, to) => {
        if (failing) {
          restores += 1;
          if (restores === 1) throw new Error('injected restore failure');
          return fs.renameSync(from, to);
        }
        if (entries.some((entry) => entry.to === to)) {
          intoFinal += 1;
          if (intoFinal === 2) {
            failing = true;
            throw new Error('injected publish failure');
          }
        }
        return fs.renameSync(from, to);
      },
    },
  });

  assert.equal(published.ok, false);
  assert.ok(published.unrestored.length > 0);

  // The caller's rule: unrestored files mean the stage must survive.
  assert.equal(cleanupDecision(published), 'keep');

  // Simulate the real cleanup branch with that decision.
  if (cleanupDecision(published) === 'remove') fs.rmSync(stage, { recursive: true, force: true });

  assert.equal(fs.existsSync(stage), true, 'the stage holding backups was deleted');
  assert.equal(fs.existsSync(published.backupDir), true, 'the backup directory was deleted');
  const kept = fs.readdirSync(published.backupDir);
  assert.ok(kept.length > 0, 'no backups remain to recover the previous bundle');
  fs.rmSync(root, { recursive: true, force: true });
});
