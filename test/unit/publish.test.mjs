// publishBundle: a failure in the MIDDLE of publishing must put the previous
// files back, so a caller never ends up with a half-replaced bundle.
//
// The failure is injected through the injectable fs operations, so this is a
// real rollback test with no external concurrency or timing involved. It covers
// one call failing recoverably, not a crashed process.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkManagedDirs, publishBundle } from '../../core/publish.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'publish-test-'));
}

test('a mid-publish failure restores every previous file', () => {
  const root = tempDir();
  const out = path.join(root, 'out');
  const stage = path.join(root, 'stage');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });

  // Previous generation.
  const previous = new Map([
    ['shot.png', 'old-shot'],
    ['tree.json', 'old-tree'],
    ['taps/step-2.png', 'old-step2'],
  ]);
  for (const [relative, text] of previous) {
    const target = path.join(out, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }

  // This run's staging.
  fs.writeFileSync(path.join(stage, 'shot.png'), 'new-shot');
  fs.writeFileSync(path.join(stage, 'tree.json'), 'new-tree');
  fs.mkdirSync(path.join(stage, 'taps'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'taps', 'step-1.png'), 'new-step1');

  const entries = [
    { from: path.join(stage, 'shot.png'), to: path.join(out, 'shot.png') },
    { from: path.join(stage, 'tree.json'), to: path.join(out, 'tree.json') },
    { from: path.join(stage, 'taps', 'step-1.png'), to: path.join(out, 'taps', 'step-1.png') },
  ];

  // Fail when renaming the SECOND staged file into place: shot.png has already
  // been replaced at that point, so rollback has real work to do.
  let renames = 0;
  const result = publishBundle(entries, [{ to: path.join(out, 'taps', 'step-2.png') }], {
    backupDir: path.join(stage, 'backup'),
    ops: {
      rename: (from, to) => {
        const intoFinal = entries.some((entry) => entry.to === to);
        if (intoFinal) {
          renames += 1;
          if (renames === 2) throw new Error('injected rename failure');
        }
        return fs.renameSync(from, to);
      },
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /injected rename failure/);
  assert.deepEqual(result.unrestored, []);

  // Every previous file is back, byte for byte.
  for (const [relative, text] of previous) {
    assert.equal(fs.readFileSync(path.join(out, relative), 'utf8'), text, `${relative} was not restored`);
  }
  // The half-published step must not survive.
  assert.equal(fs.existsSync(path.join(out, 'taps', 'step-1.png')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a directory or symlink in the way is refused before anything is touched', () => {
  const root = tempDir();
  const out = path.join(root, 'out');
  const stage = path.join(root, 'stage');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });

  fs.writeFileSync(path.join(out, 'shot.png'), 'old-shot');
  fs.writeFileSync(path.join(stage, 'shot.png'), 'new-shot');
  // The path this run wants to publish to is a directory (the deterministic
  // blocker used by the integration regression).
  fs.mkdirSync(path.join(out, 'blocked.png'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'blocked.png'), 'new-blocked');

  const result = publishBundle([
    { from: path.join(stage, 'shot.png'), to: path.join(out, 'shot.png') },
    { from: path.join(stage, 'blocked.png'), to: path.join(out, 'blocked.png') },
  ], [], { backupDir: path.join(stage, 'backup') });

  assert.equal(result.ok, false);
  assert.match(result.error, /refusing to replace a directory/);
  // Preflight ran first: the healthy file was not touched either.
  assert.equal(fs.readFileSync(path.join(out, 'shot.png'), 'utf8'), 'old-shot');
  assert.equal(fs.existsSync(path.join(out, 'blocked.png')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a failing restore keeps the backup and names where it survives', () => {
  const root = tempDir();
  const out = path.join(root, 'out');
  const stage = path.join(root, 'stage');
  const backupDir = path.join(stage, 'backup');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });

  // Two previous files, so the rollback has two renames to perform.
  fs.writeFileSync(path.join(out, 'shot.png'), 'old-shot');
  fs.writeFileSync(path.join(out, 'tree.json'), 'old-tree');
  fs.writeFileSync(path.join(stage, 'shot.png'), 'new-shot');
  fs.writeFileSync(path.join(stage, 'tree.json'), 'new-tree');

  const entries = [
    { from: path.join(stage, 'shot.png'), to: path.join(out, 'shot.png') },
    { from: path.join(stage, 'tree.json'), to: path.join(out, 'tree.json') },
  ];

  // Publishing tree.json fails; after that point every rename into `out` is a
  // restore, and the SECOND of those is made to fail.
  let intoFinal = 0;
  let failing = false;
  let restores = 0;
  const result = publishBundle(entries, [], {
    backupDir,
    ops: {
      rename: (from, to) => {
        if (failing) {
          restores += 1;
          if (restores === 2) throw new Error('injected restore failure');
          return fs.renameSync(from, to);
        }
        const isPublish = entries.some((entry) => entry.to === to);
        if (isPublish) {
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

  assert.equal(result.ok, false);
  assert.equal(result.published, false);
  assert.ok(result.unrestored.length > 0, 'a failed restore must be reported, not hidden');

  // The backup that could not be restored still exists, and the message says where.
  const kept = result.unrestored.join('; ');
  assert.match(kept, /backup kept at /);
  const keptPath = /backup kept at (.+?): /.exec(kept)?.[1];
  assert.ok(keptPath, `no surviving backup path in: ${kept}`);
  assert.ok(fs.existsSync(keptPath), `the reported backup was deleted: ${keptPath}`);
  const survivor = fs.readFileSync(keptPath, 'utf8');
  assert.ok(['old-shot', 'old-tree'].includes(survivor), `unexpected backup content: ${survivor}`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a dangling leaf symlink is refused instead of being treated as absent', () => {
  const root = tempDir();
  const out = path.join(root, 'out');
  const stage = path.join(root, 'stage');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });

  fs.writeFileSync(path.join(stage, 'shot.png'), 'new-shot');
  // A leaf symlink whose target does not exist: `exists()` would say "absent"
  // and the publish would then write through the link.
  try {
    fs.symlinkSync(path.join(root, 'gone.png'), path.join(out, 'shot.png'));
  } catch (e) {
    // Windows without symlink privilege: skip rather than weaken the contract.
    const skip = e.code === 'EPERM' || e.code === 'EACCES';
    assert.ok(skip, `unexpected symlink failure: ${e.code}`);
    fs.rmSync(root, { recursive: true, force: true });
    return;
  }

  const result = publishBundle(
    [{ from: path.join(stage, 'shot.png'), to: path.join(out, 'shot.png') }],
    [],
    { backupDir: path.join(stage, 'backup') },
  );

  assert.equal(result.ok, false);
  assert.match(result.error, /refusing to replace a symlink/);
  // Still a link, and its target was never created.
  assert.equal(fs.lstatSync(path.join(out, 'shot.png')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(root, 'gone.png')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a linked managed directory is refused before it is read', () => {
  const root = tempDir();
  const out = path.join(root, 'out');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'step-2.png'), 'someone else data');

  try {
    // Junction works without admin on Windows; symlink may not be permitted.
    if (process.platform === 'win32') fs.symlinkSync(elsewhere, path.join(out, 'taps'), 'junction');
    else fs.symlinkSync(elsewhere, path.join(out, 'taps'));
  } catch (e) {
    const skip = e.code === 'EPERM' || e.code === 'EACCES';
    assert.ok(skip, `unexpected link failure: ${e.code}`);
    fs.rmSync(root, { recursive: true, force: true });
    return;
  }

  const checked = checkManagedDirs([out, path.join(out, 'taps')]);
  assert.equal(checked.ok, false);
  assert.match(checked.error, /refusing to use .*symlink\/junction/);

  // The publish path refuses too, so nothing is written through the link.
  const stage = path.join(root, 'stage');
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'step-1.png'), 'new-step1');
  const result = publishBundle(
    [{ from: path.join(stage, 'step-1.png'), to: path.join(out, 'taps', 'step-1.png') }],
    [],
    { backupDir: path.join(stage, 'backup') },
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /refusing to use/);
  assert.equal(fs.existsSync(path.join(elsewhere, 'step-1.png')), false);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'step-2.png'), 'utf8'), 'someone else data');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a non-ENOENT lstat error is a structural failure, not "missing"', () => {
  const root = tempDir();
  const out = path.join(root, 'out');
  const stage = path.join(root, 'stage');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'shot.png'), 'new-shot');

  const result = publishBundle(
    [{ from: path.join(stage, 'shot.png'), to: path.join(out, 'shot.png') }],
    [],
    {
      backupDir: path.join(stage, 'backup'),
      ops: {
        lstat: (target) => {
          if (target.endsWith('shot.png') && target.startsWith(out)) {
            const error = new Error('simulated EIO');
            error.code = 'EIO';
            throw error;
          }
          return fs.lstatSync(target);
        },
      },
    },
  );

  assert.equal(result.ok, false);
  assert.match(result.error, /cannot inspect .*shot\.png.*simulated EIO/);
  fs.rmSync(root, { recursive: true, force: true });
});
