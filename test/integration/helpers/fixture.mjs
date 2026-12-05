// Shared fixture helper for the integration tests. Pure ESM (no test framework
// imports): it prepares one committed fixture project, the LVGL source tree and
// a fake ESP-IDF install under test/.tmp, then hands the paths to the tests.
//
// The working copy is reused between test files on purpose: the second file
// gets a warm build. Only a change to test/fixtures/basic recreates it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const repoRoot = path.resolve(import.meta.dirname, '../../..');

const FIXTURE_SOURCE = path.join(repoRoot, 'test', 'fixtures', 'basic');
const TMP_DIR = path.join(repoRoot, 'test', '.tmp');
const LVGL_CACHE = path.join(TMP_DIR, 'lvgl');
const FIXTURE_WORK = path.join(TMP_DIR, 'fixture');
const PROJECT_STORE = path.join(FIXTURE_WORK, 'project');
const STAMP_FILE = path.join(FIXTURE_WORK, 'stamp');
const NO_DISPLAY_STORE = path.join(FIXTURE_WORK, 'no-display');
const IDF_DIR = path.join(TMP_DIR, 'idf');
const CLI = path.join(repoRoot, 'cli', 'lvglui.mjs');

// core/discover.mjs deliberately never treats the tool checkout (or anything
// below it) as a project root, so the in-repo working copy is not discoverable
// by path. A directory junction outside the checkout points at test/.tmp/
// fixture: files and build output stay in the repo, the tests get a path the
// tool will accept.
const ALIAS_ROOT = path.join(
  os.tmpdir(),
  `lvglui-fixture-${crypto.createHash('sha256').update(repoRoot.toLowerCase()).digest('hex').slice(0, 12)}`,
);

const DISPLAY = { width: 240, height: 320, colorDepth: 16 };
const SKIP_MESSAGE = 'no LVGL 9.6 source: run `npm run test:fixture:fetch` or set LVGLUI_TEST_LVGL';

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function hasLvglMarkers(dir) {
  return isDirectory(path.join(dir, 'src')) && isFile(path.join(dir, 'lv_conf_template.h'));
}

/**
 * Locate a usable LVGL 9.6 source tree.
 * @returns {{dir: string} | {skip: string}}
 */
export function resolveLvgl() {
  const fromEnv = process.env.LVGLUI_TEST_LVGL;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    const dir = path.resolve(fromEnv);
    if (hasLvglMarkers(dir)) return { dir };
  }
  if (hasLvglMarkers(LVGL_CACHE)) return { dir: LVGL_CACHE };
  return { skip: SKIP_MESSAGE };
}

// Sorted (relative path, file bytes) sequence, hashed with sha256.
function fixtureFingerprint() {
  const hash = crypto.createHash('sha256');
  const visit = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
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
  visit(FIXTURE_SOURCE, '');
  return hash.digest('hex');
}

// Created once: every test run can point at the same fake ESP-IDF 6.x checkout.
function ensureIdf() {
  const toolsDir = path.join(IDF_DIR, 'tools');
  const includeDir = path.join(IDF_DIR, 'components', 'esp_common', 'include');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(includeDir, { recursive: true });

  const marker = path.join(toolsDir, 'idf.py');
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, '');

  const version = path.join(includeDir, 'esp_idf_version.h');
  if (!fs.existsSync(version)) {
    fs.writeFileSync(
      version,
      '#define ESP_IDF_VERSION_MAJOR 6\n#define ESP_IDF_VERSION_MINOR 1\n#define ESP_IDF_VERSION_PATCH 0\n',
    );
  }
}

function writeConfig(projectDir, { withDisplay, lvglDir }) {
  const config = {
    schema: 1,
    idfPath: IDF_DIR,
    lvglDir,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
  };
  if (withDisplay) config.display = DISPLAY;
  config.build = { dir: '.lvglui/build' };
  fs.writeFileSync(path.join(projectDir, 'lvglui.json'), `${JSON.stringify(config, null, 2)}\n`);
}

// Create the out-of-checkout alias once and repair it when it points elsewhere.
function ensureAlias() {
  fs.mkdirSync(FIXTURE_WORK, { recursive: true });
  let current = null;
  try {
    current = fs.realpathSync(ALIAS_ROOT);
  } catch {
    // Not created yet.
  }
  if (current !== null && current.toLowerCase() === FIXTURE_WORK.toLowerCase()) return ALIAS_ROOT;

  try {
    fs.rmdirSync(ALIAS_ROOT);
  } catch (e) {
    if (e.code !== 'ENOENT') fs.rmSync(ALIAS_ROOT, { recursive: true, force: true });
  }
  fs.symlinkSync(FIXTURE_WORK, ALIAS_ROOT, 'junction');
  return ALIAS_ROOT;
}

/**
 * Prepare the shared working copy of the fixture project.
 * @returns {{skip: string} | {projectDir: string, buildDir: string,
 *   outDir: string, lvglDir: string, idfDir: string}}
 */
export function ensureFixture() {
  const lvgl = resolveLvgl();
  if (lvgl.skip) return { skip: lvgl.skip };

  const alias = ensureAlias();
  ensureIdf();

  const stamp = fixtureFingerprint();
  let current = null;
  try {
    current = fs.readFileSync(STAMP_FILE, 'utf8').trim();
  } catch {
    // No stamp yet: the copy is missing or unverified.
  }

  if (current !== stamp || !fs.existsSync(PROJECT_STORE)) {
    fs.rmSync(PROJECT_STORE, { recursive: true, force: true });
    fs.cpSync(FIXTURE_SOURCE, PROJECT_STORE, { recursive: true });
    fs.writeFileSync(STAMP_FILE, `${stamp}\n`);
  }

  writeConfig(PROJECT_STORE, { withDisplay: true, lvglDir: lvgl.dir });

  const projectDir = path.join(alias, 'project');
  return {
    projectDir,
    buildDir: path.join(projectDir, '.lvglui', 'build'),
    outDir: path.join(projectDir, '.lvglui', 'out'),
    lvglDir: lvgl.dir,
    idfDir: IDF_DIR,
  };
}

/**
 * A fresh copy of the shared project whose lvglui.json has no display key, so
 * `doctor` must fail instead of guessing 240x320.
 * @returns {{projectDir: string, lvglDir: string, idfDir: string}}
 */
export function projectWithoutDisplay() {
  const fx = ensureFixture();
  if (fx.skip) throw new Error(fx.skip);

  fs.rmSync(NO_DISPLAY_STORE, { recursive: true, force: true });
  // The generated .lvglui state is large and irrelevant to doctor; copying it
  // would only duplicate the build output.
  fs.cpSync(fx.projectDir, NO_DISPLAY_STORE, {
    recursive: true,
    filter: (source) => path.basename(source) !== '.lvglui',
  });
  writeConfig(NO_DISPLAY_STORE, { withDisplay: false, lvglDir: fx.lvglDir });

  return {
    projectDir: path.join(ALIAS_ROOT, 'no-display'),
    lvglDir: fx.lvglDir,
    idfDir: fx.idfDir,
  };
}

/**
 * Run the project CLI from the repo root and expose its JSON stdout.
 * @param {string[]} args
 * @param {{timeoutMs?: number}} [options]
 * @returns {import('node:child_process').SpawnSyncReturns<string> & {json: () => any}}
 */
export function runCli(args, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { ...result, json: () => JSON.parse(result.stdout) };
}