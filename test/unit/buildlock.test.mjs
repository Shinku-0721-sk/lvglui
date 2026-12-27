// The build lock serialises CMake/Ninja runs across processes. These tests pin
// the contract the preview watcher relies on: one holder at a time, a busy
// answer that names the holder, and reclaiming a lock whose owner died.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { acquireBuildLock, lockDirFor } from '../../core/buildlock.mjs';

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-lock-'));
}

test('a second build reports the current holder and waits for release', () => {
  const dir = makeDir();
  const first = acquireBuildLock(dir, { timeoutMs: 0 });
  assert.equal(first.ok, true);
  assert.equal(fs.existsSync(lockDirFor(dir)), true);

  const second = acquireBuildLock(dir, { timeoutMs: 150, pollMs: 20 });
  assert.equal(second.ok, false);
  assert.equal(second.holder.pid, process.pid);
  assert.match(second.holder.purpose, /build/);

  first.release();
  const third = acquireBuildLock(dir, { timeoutMs: 0 });
  assert.equal(third.ok, true);
  third.release();
  assert.equal(fs.existsSync(lockDirFor(dir)), false);
});

test('reclaims a lock left behind by a dead process', () => {
  const dir = makeDir();
  const lock = lockDirFor(dir);
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: 2147483646, purpose: 'build', startedAt: Date.now() }),
  );

  const acquired = acquireBuildLock(dir, { timeoutMs: 500, pollMs: 20 });
  assert.equal(acquired.ok, true);
  acquired.release();
});

test('release is safe to call twice', () => {
  const dir = makeDir();
  const lock = acquireBuildLock(dir, { timeoutMs: 0 });
  lock.release();
  assert.doesNotThrow(() => lock.release());
});

test('P1-11: release does not remove a lock whose owner token no longer matches', (t) => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = lockDirFor(dir);

  const first = acquireBuildLock(dir, { timeoutMs: 0, purpose: 'first' });
  assert.equal(first.ok, true);
  const firstOwner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
  assert.equal(typeof firstOwner.token, 'string');
  assert.ok(firstOwner.token.length >= 16);

  // Simulate another holder replacing owner.json with its own token.
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, purpose: 'second', startedAt: new Date().toISOString(), token: 'other-holder-token' }),
  );
  first.release();
  assert.equal(fs.existsSync(lock), true, 'stale release must not remove another token holder');
  const after = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
  assert.equal(after.token, 'other-holder-token');

  // Simulate a token-less preview_main.c owner.json (backwards compatibility).
  const compat = acquireBuildLock(dir, { timeoutMs: 0, purpose: 'compat' });
  assert.equal(compat.ok, false);
  assert.equal(compat.holder.purpose, 'second');

  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, purpose: 'preview', startedAt: '12345' }),
  );
  assert.equal(acquireBuildLock(dir, { timeoutMs: 0 }).ok, false, 'live preview_main.c lock must be respected');

  // Clean up dead preview_main.c format lock atomically with timeoutMs: 0.
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: 2147483646, purpose: 'preview', startedAt: '12345' }),
  );
  const reclaimed = acquireBuildLock(dir, { timeoutMs: 0, purpose: 'reclaim' });
  assert.equal(reclaimed.ok, true, 'dead token-less preview_main.c lock must be reclaimed');
  reclaimed.release();
  assert.equal(fs.existsSync(lock), false);
});

test('P1-11: empty orphan lock directory is reclaimed after orphanGraceMs', async (t) => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = lockDirFor(dir);
  fs.mkdirSync(lock, { recursive: true });

  // Inside the grace window, the empty dir is respected as a mid-creation lock.
  const tooEarly = acquireBuildLock(dir, { timeoutMs: 0, orphanGraceMs: 5000 });
  assert.equal(tooEarly.ok, false);
  assert.equal(tooEarly.holder, null);
  assert.equal(fs.existsSync(lock), true);

  // Wait past a short grace period and confirm atomic reclamation.
  await new Promise((resolve) => setTimeout(resolve, 60));
  const reclaimed = acquireBuildLock(dir, { timeoutMs: 200, pollMs: 10, orphanGraceMs: 40 });
  assert.equal(reclaimed.ok, true);
  reclaimed.release();
  assert.equal(fs.existsSync(lock), false);
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.stale.'));
  assert.deepEqual(leftovers, []);
});

test('P1-11: concurrent dead-PID reclamation is mutually exclusive across processes', async (t) => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = lockDirFor(dir);
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: 2147483646, purpose: 'crashed', startedAt: new Date().toISOString() }),
  );

  const traceFile = path.join(dir, 'trace.log');
  const modUrl = pathToFileURL(path.resolve(import.meta.dirname, '../../core/buildlock.mjs')).href;
  const workerScript = `
    import fs from 'node:fs';
    import { acquireBuildLock } from ${JSON.stringify(modUrl)};
    const [dir, trace, id] = process.argv.slice(1);
    const lock = acquireBuildLock(dir, { timeoutMs: 5000, pollMs: 15, purpose: 'w' + id });
    if (!lock.ok) {
      console.error('failed to acquire: ' + id);
      process.exit(1);
    }
    fs.appendFileSync(trace, 'enter ' + id + '\\n');
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, 35);
    fs.appendFileSync(trace, 'exit ' + id + '\\n');
    lock.release();
  `;

  const workers = Array.from({ length: 4 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, dir, traceFile, String(i)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`worker ${i} exited ${code}: ${stderr}`));
    });
  }));
  await Promise.all(workers);

  const lines = fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 8);
  let active = null;
  const seen = new Set();
  for (const line of lines) {
    const [op, id] = line.split(' ');
    if (op === 'enter') {
      assert.equal(active, null, `overlap detected: ${id} entered while ${active} held lock`);
      active = id;
      seen.add(id);
    } else {
      assert.equal(op, 'exit');
      assert.equal(active, id);
      active = null;
    }
  }
  assert.equal(seen.size, 4);
  assert.equal(fs.existsSync(lock), false);
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.stale.'));
  assert.deepEqual(leftovers, []);
});
