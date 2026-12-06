// Lifecycle fixture helper: materializes two ISOLATED copies of
// test/fixtures/lifecycle, one per compile-time variant, so the "correct
// cleanup" binary and the "timer not deleted" binary can never be mixed up.
//
// It deliberately reuses the basic fixture's project shape (same fake IDF,
// same LVGL resolution, same temp-dir convention, same CLI runner) while
// giving every variant its own project directory and build directory.
//
// Nothing here touches production code: the variant is a single macro value
// in the fixture's own lifecycle_config.h.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureFixture, repoRoot, runCli } from './fixture.mjs';

const SOURCE = path.join(repoRoot, 'test', 'fixtures', 'lifecycle');
const WORK_ROOT = path.join(
  os.tmpdir(),
  `lvglui-lifecycle-${crypto.createHash('sha256').update(repoRoot.toLowerCase()).digest('hex').slice(0, 12)}`,
);

export const VARIANTS = {
  clean: { macro: 1, label: 'timer deleted on page delete (correct)' },
  defect: { macro: 0, label: 'timer left running after page delete (defect)' },
};

// Sorted (relative path, file bytes) sequence hashed with sha256: the same
// scheme the basic fixture uses for its own stamp. Because the relative path is
// part of the hash, an edited, renamed or deleted source file always changes
// the fingerprint, while an unchanged tree keeps its warm build.
function sourceFingerprint(dir) {
  const hash = crypto.createHash('sha256');
  const visit = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) visit(full, relative);
      else if (entry.isFile()) {
        hash.update(relative);
        hash.update('\0');
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  visit(dir, '');
  return hash.digest('hex');
}

function writeConfig(projectDir, { idfDir, lvglDir }) {
  const config = {
    schema: 1,
    idfPath: idfDir,
    lvglDir,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: { width: 240, height: 320, colorDepth: 16 },
    build: { dir: '.lvglui/build' },
  };
  fs.writeFileSync(path.join(projectDir, 'lvglui.json'), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * Prepare one isolated lifecycle project for a variant.
 *
 * Follows ensureFixture()'s skip contract: when LVGL is missing this returns
 * `{skip}` instead of throwing, so a plain `npm run test:integration` skips the
 * test (with a runnable hint) while LVGLUI_TEST_REQUIRE=1 still fails hard.
 *
 * @param {'clean'|'defect'} variant
 * @returns {{skip: string} | {projectDir: string, buildDir: string,
 *   outDir: string, lvglDir: string, idfDir: string, variant: string}}
 */
export function ensureLifecycleFixture(variant) {
  const spec = VARIANTS[variant];
  if (!spec) throw new Error(`unknown lifecycle variant: ${variant}`);

  // The basic fixture owns the shared LVGL/fake-IDF plumbing in temp; reuse it
  // instead of duplicating the version checks and IDF stub.
  const base = ensureFixture();
  if (base.skip) return { skip: base.skip };

  const variantRoot = path.join(WORK_ROOT, variant);
  const projectDir = path.join(variantRoot, 'project');
  const stampFile = path.join(variantRoot, 'stamp');

  fs.mkdirSync(variantRoot, { recursive: true });

  // Re-copy only when the committed fixture changed; dropping the copy also
  // drops its warm build, so edited, renamed and deleted sources can never be
  // verified against a stale binary, and unchanged sources never rebuild.
  const stamp = sourceFingerprint(SOURCE);
  let current = null;
  try {
    current = fs.readFileSync(stampFile, 'utf8').trim();
  } catch {
    // No stamp yet: the copy is missing or unverified.
  }
  if (current !== stamp || !fs.existsSync(projectDir)) {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.cpSync(SOURCE, projectDir, { recursive: true });
    fs.writeFileSync(stampFile, `${stamp}\n`);
  }

  // Rewrite the macro on every call so a stale checkout of the other variant
  // can never survive between runs. This is the only intentional difference
  // between the two copies.
  const configFile = path.join(projectDir, 'components', 'app_ui', 'include', 'lifecycle_config.h');
  const currentConfig = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
  const nextConfig = currentConfig.replace(
    /^#define LIFECYCLE_CLEANUP \d+$/m,
    `#define LIFECYCLE_CLEANUP ${spec.macro}`,
  );
  if (!/^#define LIFECYCLE_CLEANUP \d+$/m.test(nextConfig)) {
    throw new Error(`cannot set LIFECYCLE_CLEANUP in ${configFile}`);
  }
  if (nextConfig !== currentConfig) fs.writeFileSync(configFile, nextConfig);

  writeConfig(projectDir, { idfDir: base.idfDir, lvglDir: base.lvglDir });

  return {
    projectDir,
    buildDir: path.join(projectDir, '.lvglui', 'build'),
    outDir: path.join(projectDir, '.lvglui', 'out'),
    lvglDir: base.lvglDir,
    idfDir: base.idfDir,
    variant,
  };
}

// Depth-first lookup of the single object carrying `name`. A duplicate is a
// fixture bug, not a test curiosity: the caller needs one unambiguous target.
export function uniqueNamed(root, name) {
  const hits = [];
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (node.name === name) hits.push(node);
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child);
  };
  visit(root);
  return hits;
}

export function namedText(root, name) {
  const hits = uniqueNamed(root, name);
  if (hits.length !== 1) throw new Error(`expected exactly one "${name}", found ${hits.length}`);
  return hits[0].text ?? null;
}

export { runCli };
