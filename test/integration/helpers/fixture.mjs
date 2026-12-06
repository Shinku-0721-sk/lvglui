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
// Exported for test/fixtures/clean.mjs so the removal path cannot drift from
// the path the tests actually use.
export const workDir = WORK_DIR;
const PROJECT_DIR = path.join(WORK_DIR, 'project');
const NO_DISPLAY_DIR = path.join(WORK_DIR, 'no-display');
const STAMP_FILE = path.join(WORK_DIR, 'stamp');
const IDF_DIR = path.join(WORK_DIR, 'idf');

const DISPLAY = { width: 240, height: 320, colorDepth: 16 };
const SKIP_MESSAGE = 'no LVGL 9.6 source: run `npm run test:fixture:fetch` or set LVGLUI_TEST_LVGL';
const REQUIRED_MAJOR = 9;
const REQUIRED_MINOR = 6;
const VERSION_HEADERS = [
  path.join('lv_version.h'),
  path.join('src', 'lv_version.h'),
  path.join('include', 'lvgl', 'lv_version.h'),
];
const VERSION_DEFINE = /^\s*#define\s+LVGL_VERSION_(MAJOR|MINOR|PATCH)\s+(\d+)\b/gm;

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

// Same order as core/lvgl.mjs: the first header with all three defines wins.
// The deprecated root lv_version.h shim carries no defines and is skipped.
function readVersion(dir) {
  for (const rel of VERSION_HEADERS) {
    const header = path.join(dir, rel);
    if (!isFile(header)) continue;
    let text;
    try {
      text = fs.readFileSync(header, 'utf8');
    } catch {
      continue;
    }
    const found = {};
    VERSION_DEFINE.lastIndex = 0;
    for (const match of text.matchAll(VERSION_DEFINE)) {
      found[match[1]] = Number.parseInt(match[2], 10);
    }
    if (Number.isInteger(found.MAJOR) && Number.isInteger(found.MINOR) && Number.isInteger(found.PATCH)) {
      return { major: found.MAJOR, minor: found.MINOR, patch: found.PATCH };
    }
  }
  return null;
}

function formatVersion(version) {
  return `${version.major}.${version.minor}.${version.patch}`;
}

// Null when the tree is usable, otherwise an actionable skip message. A tree
// with only src/ and lv_conf_template.h is not enough: a stale 9.2/9.5 cache
// must not silently satisfy "LVGL 9.6".
function versionProblem(dir) {
  if (!hasLvglMarkers(dir)) {
    return `no LVGL source at ${dir}: run npm run test:fixture:fetch or set LVGLUI_TEST_LVGL`;
  }
  const version = readVersion(dir);
  if (version === null) {
    return `LVGL at ${dir} has no header with LVGL_VERSION_MAJOR/MINOR/PATCH; need ${REQUIRED_MAJOR}.${REQUIRED_MINOR}: run npm run test:fixture:fetch`;
  }
  if (version.major !== REQUIRED_MAJOR) {
    return `LVGL ${formatVersion(version)} at ${dir} is not ${REQUIRED_MAJOR}.x; need ${REQUIRED_MAJOR}.${REQUIRED_MINOR}: run npm run test:fixture:fetch`;
  }
  if (version.minor < REQUIRED_MINOR) {
    return `LVGL ${formatVersion(version)} at ${dir} is too old; need ${REQUIRED_MAJOR}.${REQUIRED_MINOR}: run npm run test:fixture:fetch`;
  }
  return null;
}

// CI sets LVGLUI_TEST_REQUIRE=1: a missing prerequisite must fail the job
// instead of letting every fixture test skip while node --test exits 0.
function missing(message) {
  if (process.env.LVGLUI_TEST_REQUIRE === '1') throw new Error(message);
  return { skip: message };
}

/**
 * Locate a usable LVGL 9.6 source tree.
 * @returns {{dir: string} | {skip: string}}
 * @throws when LVGLUI_TEST_REQUIRE=1 and no usable tree is available
 */
export function resolveLvgl() {
  const fromEnv = process.env.LVGLUI_TEST_LVGL;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    // An explicit path is authoritative: report its problem instead of
    // silently falling back to the cache.
    const dir = path.resolve(fromEnv);
    const problem = versionProblem(dir);
    return problem === null ? { dir } : missing(problem);
  }
  if (isDirectory(LVGL_CACHE)) {
    const problem = versionProblem(LVGL_CACHE);
    return problem === null ? { dir: LVGL_CACHE } : missing(problem);
  }
  return missing(SKIP_MESSAGE);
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
 * @throws when LVGLUI_TEST_REQUIRE=1 and LVGL is unavailable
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
