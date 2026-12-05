// Shared fixture helper for the integration tests. Pure ESM (no test framework
// imports): it materializes the committed fixture project and a fake ESP-IDF
// install under the OS temp directory, locates the LVGL source tree under
// test/.tmp, and hands the paths to the tests.
//
// The working copy is reused between test files on purpose: the second file
// gets a warm build (an OS temp cleanup discards it). Only a change to
// test/fixtures/basic recreates it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const repoRoot = path.resolve(import.meta.dirname, '../../..');

const FIXTURE_SOURCE = path.join(repoRoot, 'test', 'fixtures', 'basic');
const TMP_DIR = path.join(repoRoot, 'test', '.tmp');
const LVGL_CACHE = path.join(TMP_DIR, 'lvgl');
const CLI = path.join(repoRoot, 'cli', 'lvglui.mjs');

// core/discover.mjs never treats a directory inside the tool checkout as a
// project root, so the throwaway copy lives in the OS temp directory; an OS
// temp cleanup also discards its warm build.
const WORK_DIR = path.join(
  os.tmpdir(),
  `lvglui-fixture-${crypto.createHash('sha256').update(repoRoot.toLowerCase()).digest('hex').slice(0, 12)}`,
);
const PROJECT_DIR = path.join(WORK_DIR, 'project');
const NO_DISPLAY_DIR = path.join(WORK_DIR, 'no-display');
const STAMP_FILE = path.join(WORK_DIR, 'stamp');
const IDF_DIR = path.join(WORK_DIR, 'idf');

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

// Rewritten on every call so a stale checkout (for example a 5.x version
// header) can never survive between runs.
function ensureIdf() {
  const toolsDir = path.join(IDF_DIR, 'tools');
  const includeDir = path.join(IDF_DIR, 'components', 'esp_common', 'include');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(includeDir, { recursive: true });

  fs.writeFileSync(path.join(toolsDir, 'idf.py'), '');
  fs.writeFileSync(
    path.join(includeDir, 'esp_idf_version.h'),
    '#define ESP_IDF_VERSION_MAJOR 6\n#define ESP_IDF_VERSION_MINOR 1\n#define ESP_IDF_VERSION_PATCH 0\n',
  );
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

// A machine that ran an earlier revision can still have the rejected junction
// at this path (now dangling), so clear it before creating a real directory.
function ensureWorkDir() {
  try {
    const stat = fs.lstatSync(WORK_DIR);
    if (stat.isSymbolicLink()) fs.unlinkSync(WORK_DIR);
    else if (!stat.isDirectory()) fs.rmSync(WORK_DIR, { recursive: true, force: true });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(WORK_DIR, { recursive: true });
}

/**
 * Prepare the shared working copy of the fixture project.
 * @returns {{skip: string} | {projectDir: string, buildDir: string,
 *   outDir: string, lvglDir: string, idfDir: string}}
 */
export function ensureFixture() {
  const lvgl = resolveLvgl();
  if (lvgl.skip) return { skip: lvgl.skip };

  ensureWorkDir();
  ensureIdf();

  const stamp = fixtureFingerprint();
  let current = null;
  try {
    current = fs.readFileSync(STAMP_FILE, 'utf8').trim();
  } catch {
    // No stamp yet: the copy is missing or unverified.
  }

  if (current !== stamp || !fs.existsSync(PROJECT_DIR)) {
    fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
    fs.cpSync(FIXTURE_SOURCE, PROJECT_DIR, { recursive: true });
    fs.writeFileSync(STAMP_FILE, `${stamp}\n`);
  }

  writeConfig(PROJECT_DIR, { withDisplay: true, lvglDir: lvgl.dir });

  return {
    projectDir: PROJECT_DIR,
    buildDir: path.join(PROJECT_DIR, '.lvglui', 'build'),
    outDir: path.join(PROJECT_DIR, '.lvglui', 'out'),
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

  fs.rmSync(NO_DISPLAY_DIR, { recursive: true, force: true });
  // The generated .lvglui state is large and irrelevant to doctor; copying it
  // would only duplicate the build output.
  fs.cpSync(fx.projectDir, NO_DISPLAY_DIR, {
    recursive: true,
    filter: (source) => path.basename(source) !== '.lvglui',
  });
  writeConfig(NO_DISPLAY_DIR, { withDisplay: false, lvglDir: fx.lvglDir });

  return {
    projectDir: NO_DISPLAY_DIR,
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
