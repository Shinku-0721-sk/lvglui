// Cross-process build mutex.
//
// CMake and Ninja write a shared set of files (CMakeCache.txt, build.ninja,
// .ninja_deps, build.log). Two builds touching the same directory at once
// corrupt that state: Ninja fails with "failed recompaction: Permission
// denied" and CMake reports it as a generate error, which looks like a file
// permission problem rather than a concurrency problem.
//
// The lock is a directory, because mkdir is atomic on every platform. The
// owner file inside carries the pid, purpose, and a unique token so release()
// only removes a lock this holder still owns, and stale reclamation uses an
// atomic rename into a graveyard directory to eliminate TOCTOU races.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BUILD_LOCK_NAME = '.build-lock';
const STALE_MS = 10 * 60 * 1000;
const ORPHAN_GRACE_MS = 5 * 1000;

function sleepSync(ms) {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}

function readOwner(lockDir) {
  try {
    const raw = fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8');
    const owner = JSON.parse(raw);
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

function writeOwnerAtomic(lockDir, owner) {
  const ownerPath = path.join(lockDir, 'owner.json');
  const tmpPath = path.join(lockDir, `owner.${process.pid}.${owner.token}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(owner));
  try {
    fs.renameSync(tmpPath, ownerPath);
  } catch (e) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw e;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// A lock dir left behind by a crashed build would otherwise block everyone
// until the stale timeout; a dead pid is enough evidence to reclaim it.
// An empty lock dir (creator crashed between mkdir and writing owner.json)
// gets a short orphan grace period instead of blocking for STALE_MS.
function lockState(lockDir, owner, orphanGraceMs) {
  let ageMs;
  try {
    const stat = fs.statSync(lockDir);
    ageMs = Date.now() - stat.mtimeMs;
  } catch (e) {
    return e?.code === 'ENOENT' ? 'gone' : 'busy';
  }
  if (ageMs > STALE_MS) return 'stale';
  if (!owner) return ageMs >= orphanGraceMs ? 'stale' : 'busy';
  return processAlive(owner.pid) ? 'busy' : 'stale';
}

// Atomically claim ownership of a stale lock directory by renaming it to a
// unique graveyard path before deleting it. If another process already moved
// or replaced it, rename fails and we simply retry on the next iteration.
function tryReclaimAtomic(lockDir) {
  const graveyard = `${lockDir}.stale.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(lockDir, graveyard);
  } catch (e) {
    if (e?.code === 'ENOENT') return 'gone';
    return 'busy';
  }
  try {
    fs.rmSync(graveyard, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup after atomic unlink of the active lock path.
  }
  return 'reclaimed';
}

export function lockDirFor(buildDir) {
  return path.join(path.resolve(buildDir), BUILD_LOCK_NAME);
}

/**
 * Acquire the build lock for `buildDir`, waiting up to `timeoutMs`.
 *
 * @returns {{ok:true, dir:string, release:()=>void}
 *   | {ok:false, holder:object|null, dir:string}}
 */
export function acquireBuildLock(buildDir, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10_000;
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 150;
  const orphanGraceMs = Number.isFinite(options.orphanGraceMs) && options.orphanGraceMs >= 0
    ? options.orphanGraceMs
    : ORPHAN_GRACE_MS;
  const purpose = typeof options.purpose === 'string' ? options.purpose : 'build';
  const dir = lockDirFor(buildDir);
  const started = Date.now();
  let reclaimedOnce = false;

  fs.mkdirSync(path.resolve(buildDir), { recursive: true });

  for (;;) {
    try {
      fs.mkdirSync(dir);
      const token = crypto.randomBytes(8).toString('hex');
      const owner = {
        pid: process.pid,
        purpose,
        startedAt: new Date().toISOString(),
        token,
      };
      try {
        writeOwnerAtomic(dir, owner);
      } catch (e) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup when initial owner write fails.
        }
        throw e;
      }
      let released = false;
      return {
        ok: true,
        dir,
        release() {
          if (released) return;
          released = true;
          const current = readOwner(dir);
          if (!current || current.token !== token) return;
          tryReclaimAtomic(dir);
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }

    const owner = readOwner(dir);
    const state = lockState(dir, owner, orphanGraceMs);
    if (state === 'gone') {
      continue;
    }
    if (state === 'stale') {
      const reclaimed = tryReclaimAtomic(dir);
      if (reclaimed === 'reclaimed' || reclaimed === 'gone') {
        if (!reclaimedOnce || Date.now() - started < timeoutMs) {
          reclaimedOnce = true;
          continue;
        }
      }
    }

    if (Date.now() - started >= timeoutMs) {
      return { ok: false, holder: owner, dir };
    }
    sleepSync(pollMs);
  }
}

// Human-readable "who holds it" for error payloads.
export function describeHolder(holder) {
  if (!holder) return 'another lvglui build (no owner recorded)';
  const pid = Number.isInteger(holder.pid) ? `pid ${holder.pid}` : 'unknown pid';
  const purpose = typeof holder.purpose === 'string' && holder.purpose ? holder.purpose : 'build';
  const started = typeof holder.startedAt === 'string' ? ` since ${holder.startedAt}` : '';
  return `${purpose} ${pid}${started}`;
}
