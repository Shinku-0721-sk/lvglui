// Publish a prepared bundle into the output directory as one recoverable step.
//
// Guarantee, and its boundary: for a SINGLE call that finishes or fails with an
// ordinary (recoverable) error, the managed files of the previous successful
// bundle are either fully replaced or left untouched. This is NOT an atomic
// transaction against a crashed process, a power loss, or a concurrent writer
// reading/writing the same directory at the same instant.
//
// Everything is staged inside the output directory first, so the final renames
// stay on one volume. Nothing is ever followed through a link: existence is
// decided with lstat (only ENOENT means missing), and a managed destination
// that is a directory, symlink/junction or special file is refused instead of
// being replaced, removed or followed out of the output directory.
//
// fs operations are injectable so the rollback path can be unit-tested with a
// failure in the middle of the publish, without relying on real concurrency.

import fs from 'node:fs';
import path from 'node:path';

// `missing` is the only "nothing there" answer: any other lstat failure is a
// real error the caller must see, not a silent "absent".
function statOrNull(target, ops) {
  try {
    return { stat: ops.lstat(target) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { stat: null };
    return { error: e };
  }
}

function kindOf(stat) {
  if (stat.isSymbolicLink()) return 'symlink/junction';
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  return 'special file';
}

const DEFAULT_OPS = {
  lstat: (target) => fs.lstatSync(target),
  rename: (from, to) => fs.renameSync(from, to),
  remove: (target) => fs.rmSync(target, { force: true }),
  mkdir: (target) => fs.mkdirSync(target, { recursive: true }),
};

/**
 * Refuse a managed directory reached through a link or replaced by a file.
 *
 * Call this BEFORE listing a managed directory: if `taps/` is a symlink or a
 * junction, readdir would list someone else's files and a later rename would
 * write outside the output directory.
 *
 * @param {string[]} dirs managed directories (for example `<out>/taps`)
 * @param {object} [ops] injectable fs operations
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function checkManagedDirs(dirs, ops) {
  const o = { ...DEFAULT_OPS, ...(ops ?? {}) };
  for (const dir of dirs) {
    const found = statOrNull(dir, o);
    if (found.error) {
      return { ok: false, error: `cannot inspect ${dir}: ${found.error.message}` };
    }
    if (found.stat === null) continue;
    if (!found.stat.isDirectory() || found.stat.isSymbolicLink()) {
      return {
        ok: false,
        error: `refusing to use ${dir}: it is a ${kindOf(found.stat)}, not a plain directory`,
      };
    }
  }
  return { ok: true };
}

function preflight(entries, removals, final, ops) {
  // Managed parents first: a linked parent would redirect every rename below.
  const parents = new Set();
  for (const { to } of [...entries, ...removals, ...(final ? [final] : [])]) {
    parents.add(path.dirname(to));
  }
  const parentsOk = checkManagedDirs([...parents], ops);
  if (!parentsOk.ok) return parentsOk.error;

  for (const { from, to } of [...entries, ...(final ? [final] : [])]) {
    const staged = statOrNull(from, ops);
    if (staged.error) return `cannot inspect staged file ${from}: ${staged.error.message}`;
    if (staged.stat === null) return `staged file is missing: ${from}`;
    if (!staged.stat.isFile()) return `staged path is a ${kindOf(staged.stat)}, not a file: ${from}`;

    const target = statOrNull(to, ops);
    if (target.error) return `cannot inspect ${to}: ${target.error.message}`;
    if (target.stat === null) continue;
    if (!target.stat.isFile()) return `refusing to replace a ${kindOf(target.stat)}: ${to}`;
  }
  for (const { to } of removals) {
    const target = statOrNull(to, ops);
    if (target.error) return `cannot inspect ${to}: ${target.error.message}`;
    if (target.stat === null) continue;
    if (!target.stat.isFile()) return `refusing to remove a ${kindOf(target.stat)}: ${to}`;
  }
  return null;
}

/**
 * Publish staged files over the previous bundle.
 *
 * `entries` and `removals` are applied first, then `final` (meta.json), so the
 * file that declares the bundle complete is genuinely the last rename.
 *
 * @param {{from: string, to: string}[]} entries staged file -> final path
 * @param {{to: string}[]} removals managed files this run supersedes
 * @param {{backupDir: string, ops?: object, final?: {from: string, to: string} | null}} options
 * @returns {{ok: true} | {ok: false, error: string, restored: string[],
 *   unrestored: string[], backupDir: string, published: false}}
 */
export function publishBundle(entries, removals, { backupDir, ops, final = null } = {}) {
  const o = { ...DEFAULT_OPS, ...(ops ?? {}) };

  const conflict = preflight(entries, removals, final, o);
  if (conflict) {
    return { ok: false, error: conflict, restored: [], unrestored: [], backupDir, published: false };
  }

  // Every replaced or superseded file is renamed aside first; nothing is
  // deleted until the whole bundle is in place.
  const backups = [];
  const published = [];
  let index = 0;

  try {
    o.mkdir(backupDir);
    // A rename cannot create the parent of its target, so every destination
    // directory is created first (for example taps/ on a first taps render).
    for (const { to } of [...entries, ...removals, ...(final ? [final] : [])]) {
      o.mkdir(path.dirname(to));
    }
  } catch (e) {
    return {
      ok: false,
      error: `cannot prepare the destination directories: ${e.message}`,
      restored: [],
      unrestored: [],
      backupDir,
      published: false,
    };
  }

  const place = (from, to) => {
    const existing = statOrNull(to, o);
    if (existing.error) throw new Error(`cannot inspect ${to}: ${existing.error.message}`);
    if (existing.stat !== null) {
      const backup = path.join(backupDir, `backup-${index++}`);
      o.rename(to, backup);
      backups.push({ to, backup });
    }
    o.rename(from, to);
    published.push(to);
  };

  // Superseded step files are renamed aside the same way, so a rollback can
  // restore them too.
  const supersede = (to) => {
    const existing = statOrNull(to, o);
    if (existing.error) throw new Error(`cannot inspect ${to}: ${existing.error.message}`);
    if (existing.stat === null) return;
    const backup = path.join(backupDir, `backup-${index++}`);
    o.rename(to, backup);
    backups.push({ to, backup });
  };

  try {
    for (const { from, to } of entries) place(from, to);
    for (const { to } of removals) supersede(to);
    if (final) place(final.from, final.to);
  } catch (e) {
    // Roll back in reverse: remove what this run published, then put every
    // backup back. A failed rollback step is reported with its location and
    // its surviving backup, so the caller never claims the old bundle survived
    // when it did not - and never deletes the backups it just promised to keep.
    const restored = [];
    const unrestored = [];
    for (const target of [...published].reverse()) {
      try {
        o.remove(target);
        restored.push(target);
      } catch (err) {
        unrestored.push(`${target} (left in place: ${err.message})`);
      }
    }
    for (const { to, backup } of [...backups].reverse()) {
      const kept = statOrNull(backup, o);
      if (kept.error || kept.stat === null) {
        unrestored.push(`${to} (backup unavailable at ${backup})`);
        continue;
      }
      try {
        o.rename(backup, to);
        restored.push(to);
      } catch (err) {
        unrestored.push(`${to} (backup kept at ${backup}: ${err.message})`);
      }
    }
    return {
      ok: false,
      error: e.message,
      restored,
      unrestored,
      backupDir,
      published: false,
    };
  }

  // Only now is the previous generation discarded.
  for (const { backup } of backups) {
    try {
      o.remove(backup);
    } catch {
      // A leftover backup inside the private stage directory is harmless.
    }
  }
  return { ok: true, restored: [], unrestored: [], backupDir, published: true };
}
