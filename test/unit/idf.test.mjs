import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findIdf, readIdfVersion } from '../../core/idf.mjs';

const HEADER = path.join('components', 'esp_common', 'include', 'esp_idf_version.h');

function makeIdfAt(dir, major = 6, minor = 1, patch = 0) {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(dir, HEADER)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'idf.py'), '');
  fs.writeFileSync(
    path.join(dir, HEADER),
    `#define ESP_IDF_VERSION_MAJOR ${major}\n#define ESP_IDF_VERSION_MINOR ${minor}\n#define ESP_IDF_VERSION_PATCH ${patch}\n`,
  );
  return dir;
}

function makeIdf(major = 6, minor = 1, patch = 0) {
  return makeIdfAt(fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-idf-')), major, minor, patch);
}

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-proj-'));
  fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'project(demo)\n');
  return root;
}

function headerPath(idf) {
  return path.join(idf, HEADER);
}

test('readIdfVersion reads 6.1.0 from a fixture header', () => {
  const idf = makeIdf(6, 1, 0);
  const r = readIdfVersion(idf);
  assert.equal(r.ok, true);
  assert.deepEqual(r.version, { major: 6, minor: 1, patch: 0 });
  assert.equal(r.problem, null);
  assert.equal(r.header, headerPath(idf));
});

test('findIdf accepts 5.0.0, 5.3.1, 5.5.0, 6.0.0 and 6.1.0 from config.idfPath', (t) => {
  const root = makeProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [major, minor, patch] of [
    [5, 0, 0],
    [5, 3, 1],
    [5, 5, 0],
    [6, 0, 0],
    [6, 1, 0],
  ]) {
    const idf = makeIdf(major, minor, patch);
    t.after(() => fs.rmSync(idf, { recursive: true, force: true }));
    const r = findIdf({ root, config: { idfPath: idf }, env: {} });
    assert.equal(r.ok, true, `expected ${major}.${minor}.${patch} to be accepted: ${r.problem}`);
    assert.equal(r.source, 'config');
    assert.equal(r.path, path.resolve(idf));
    assert.deepEqual(r.version, { major, minor, patch });
    assert.equal(r.problem, null);
  }
});

test('findIdf rejects 4.4.7 (< 5.0) and 7.0.0 (> 6.x) with clear messages', (t) => {
  const root = makeProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const oldIdf = makeIdf(4, 4, 7);
  t.after(() => fs.rmSync(oldIdf, { recursive: true, force: true }));
  const oldRes = findIdf({ root, config: { idfPath: oldIdf }, env: {} });
  assert.equal(oldRes.ok, false);
  assert.equal(oldRes.source, 'config');
  assert.equal(oldRes.path, path.resolve(oldIdf));
  assert.deepEqual(oldRes.version, { major: 4, minor: 4, patch: 7 });
  assert.match(oldRes.problem, /需要 ESP-IDF 5\.x \/ 6\.x/);
  assert.match(oldRes.problem, /最低 5\.0/);
  assert.match(oldRes.problem, /4\.4\.7/);

  const futureIdf = makeIdf(7, 0, 0);
  t.after(() => fs.rmSync(futureIdf, { recursive: true, force: true }));
  const futureRes = findIdf({ root, config: { idfPath: futureIdf }, env: {} });
  assert.equal(futureRes.ok, false);
  assert.equal(futureRes.source, 'config');
  assert.equal(futureRes.path, path.resolve(futureIdf));
  assert.deepEqual(futureRes.version, { major: 7, minor: 0, patch: 0 });
  assert.match(futureRes.problem, /需要 ESP-IDF 5\.x \/ 6\.x/);
  assert.match(futureRes.problem, /7\.0\.0/);
});

test('readIdfVersion falls back to tools/cmake/version.cmake and version.txt', (t) => {
  const cmakeOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-idf-cmake-'));
  t.after(() => fs.rmSync(cmakeOnly, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cmakeOnly, 'tools', 'cmake'), { recursive: true });
  fs.writeFileSync(path.join(cmakeOnly, 'tools', 'idf.py'), '');
  fs.writeFileSync(
    path.join(cmakeOnly, 'tools', 'cmake', 'version.cmake'),
    'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 3)\nset(IDF_VERSION_PATCH 1)\n',
  );
  const cmakeRes = readIdfVersion(cmakeOnly);
  assert.equal(cmakeRes.ok, true);
  assert.deepEqual(cmakeRes.version, { major: 5, minor: 3, patch: 1 });
  assert.equal(cmakeRes.header, path.join(cmakeOnly, 'tools', 'cmake', 'version.cmake'));
  assert.equal(cmakeRes.problem, null);

  const txtOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-idf-txt-'));
  t.after(() => fs.rmSync(txtOnly, { recursive: true, force: true }));
  fs.mkdirSync(path.join(txtOnly, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(txtOnly, 'tools', 'idf.py'), '');
  fs.writeFileSync(path.join(txtOnly, 'version.txt'), 'v5.5.0-dirty\n');
  const txtRes = readIdfVersion(txtOnly);
  assert.equal(txtRes.ok, true);
  assert.deepEqual(txtRes.version, { major: 5, minor: 5, patch: 0 });
  assert.equal(txtRes.header, path.join(txtOnly, 'version.txt'));
  assert.equal(txtRes.problem, null);

  const shortTxt = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-idf-short-txt-'));
  t.after(() => fs.rmSync(shortTxt, { recursive: true, force: true }));
  fs.writeFileSync(path.join(shortTxt, 'version.txt'), 'v5.3\n');
  const shortRes = readIdfVersion(shortTxt);
  assert.equal(shortRes.ok, true);
  assert.deepEqual(shortRes.version, { major: 5, minor: 3, patch: 0 });
});

test('findIdf resolves common Espressif/frameworks layouts including nested esp-idf/', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-frameworks-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = makeProject();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Layout 1: Espressif/frameworks/esp-idf-v5.3.1
  const named = makeIdfAt(path.join(base, 'Espressif', 'frameworks', 'esp-idf-v5.3.1'), 5, 3, 1);
  const r1 = findIdf({ root, config: {}, env: { IDF_PATH: named } });
  assert.equal(r1.ok, true);
  assert.equal(r1.source, 'env');
  assert.equal(r1.path, path.resolve(named));
  assert.deepEqual(r1.version, { major: 5, minor: 3, patch: 1 });

  // Layout 2: Espressif/frameworks/v5.3.1/esp-idf (pointed at parent dir)
  const parent = path.join(base, 'Espressif', 'frameworks', 'v5.3.1');
  const nested = makeIdfAt(path.join(parent, 'esp-idf'), 5, 3, 1);
  const r2 = findIdf({ root, config: { idfPath: parent }, env: {} });
  assert.equal(r2.ok, true);
  assert.equal(r2.source, 'config');
  assert.equal(r2.path, path.resolve(nested));
  assert.deepEqual(r2.version, { major: 5, minor: 3, patch: 1 });

  // Layout 3: .vscode/settings.json using idf.espIdfPathWin fallback
  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.vscode', 'settings.json'),
    JSON.stringify({ 'idf.espIdfPathWin': nested }),
  );
  const r3 = findIdf({ root, config: {}, env: {} });
  assert.equal(r3.ok, true);
  assert.equal(r3.source, 'vscode');
  assert.equal(r3.path, path.resolve(nested));
  assert.deepEqual(r3.version, { major: 5, minor: 3, patch: 1 });
});

test('project_description beats a stale env IDF_PATH', () => {
  const root = makeProject();
  fs.mkdirSync(path.join(root, 'build'), { recursive: true });
  const good = makeIdf(6, 1, 0);
  const stale = makeIdf(4, 4, 7);
  fs.writeFileSync(
    path.join(root, 'build', 'project_description.json'),
    JSON.stringify({ idf_path: good, project_name: 'demo' }),
  );
  const r = findIdf({ root, config: {}, env: { IDF_PATH: stale } });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'project-description');
  assert.equal(r.path, path.resolve(good));
  assert.equal(r.version.major, 6);
  assert.equal(r.problem, null);
});

test('findIdf parses JSONC .vscode/settings.json without corrupting Windows paths', () => {
  const root = makeProject();
  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  const idf = makeIdf(6, 2, 1);
  const settings = `{
  // The ESP-IDF extension stores the selected toolchain here.
  "idf.currentSetup": ${JSON.stringify(idf)},
  /* Strings that contain comment-like text must survive stripping. */
  "idf.customExtraVars": {
    "MY_PATH": "D://esp//tools;D:/other",
    "DOC_URL": "http://example.com/*keep*/"
  }
}
`;
  fs.writeFileSync(path.join(root, '.vscode', 'settings.json'), settings);
  const r = findIdf({ root, config: {}, env: {} });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'vscode');
  assert.equal(r.path, path.resolve(idf));
  assert.equal(r.version.major, 6);
  assert.equal(r.version.minor, 2);
});

test('findIdf parses JSONC .vscode/settings.json with trailing commas without altering strings', () => {
  const root = makeProject();
  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  const idf = makeIdf(5, 4, 0);
  const settings = `{
  "idf.currentSetup": ${JSON.stringify(idf)},
  "idf.customExtraVars": {
    "KEEP_ME": "a,}",
    "ARR": [1, 2,],
  },
}
`;
  fs.writeFileSync(path.join(root, '.vscode', 'settings.json'), settings);
  const r = findIdf({ root, config: {}, env: {} });
  assert.equal(r.ok, true, r.problem ?? '');
  assert.equal(r.source, 'vscode');
  assert.equal(r.path, path.resolve(idf));
  assert.deepEqual(r.version, { major: 5, minor: 4, patch: 0 });
});

test('findIdf lists every tried candidate path and reason when all are missing', () => {
  const root = makeProject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-missing-'));
  const configPath = path.join(base, 'configured-idf');
  const envPath = path.join(base, 'env-idf');
  const r = findIdf({ root, config: { idfPath: configPath }, env: { IDF_PATH: envPath } });
  assert.equal(r.ok, false);
  assert.equal(r.path, null);
  assert.equal(r.source, null);
  assert.equal(r.version, null);
  assert.match(r.problem, /config\.idfPath/);
  assert.match(r.problem, /project_description\.json/);
  assert.match(r.problem, /\.vscode[/\\]settings\.json/);
  assert.match(r.problem, /IDF_PATH/);
  assert.ok(r.problem.includes(configPath), 'problem should name the configured path');
  assert.ok(r.problem.includes(envPath), 'problem should name the env path');
  assert.ok(r.problem.split('\n').length >= 4, 'problem should list one line per candidate');
});

test('findIdf fails with the header path when the marker exists but the header is missing', () => {
  const root = makeProject();
  const idf = makeIdf(6, 1, 0);
  fs.rmSync(headerPath(idf));
  const r = findIdf({ root, config: { idfPath: idf }, env: {} });
  assert.equal(r.ok, false);
  assert.equal(r.source, 'config');
  assert.equal(r.path, path.resolve(idf));
  assert.equal(r.version, null);
  assert.match(r.problem, /esp_idf_version\.h/);
  assert.ok(r.problem.includes(headerPath(idf)), 'problem should name the missing header');
});

test('readIdfVersion reports a malformed header without throwing', () => {
  const idf = makeIdf(6, 1, 0);
  fs.writeFileSync(headerPath(idf), '#define ESP_IDF_VERSION_MAJOR 6\n');
  const r = readIdfVersion(idf);
  assert.equal(r.ok, false);
  assert.equal(r.version, null);
  assert.equal(r.header, headerPath(idf));
  assert.match(r.problem, /ESP_IDF_VERSION_(MINOR|PATCH)/);
  assert.ok(r.problem.includes(headerPath(idf)));
});

test('readIdfVersion on a nonexistent path returns a problem instead of throwing', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-none-')), 'nope');
  const r = readIdfVersion(missing);
  assert.equal(r.ok, false);
  assert.equal(r.version, null);
  assert.equal(r.header, null);
  assert.equal(typeof r.problem, 'string');
  assert.ok(r.problem.includes(missing));
});

test('findIdf resolves a relative config.idfPath against the project root', () => {
  const root = makeProject();
  const idf = makeIdfAt(path.join(root, 'esp-idf'), 6, 0, 0);
  const r = findIdf({ root, config: { idfPath: 'esp-idf' }, env: {} });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'config');
  assert.equal(r.path, path.resolve(idf));
  assert.equal(r.version.major, 6);
});

test('findIdf falls back to env.IDF_PATH when the project has no metadata', () => {
  const root = makeProject();
  const idf = makeIdf(6, 1, 0);
  const r = findIdf({ root, config: {}, env: { IDF_PATH: idf } });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'env');
  assert.equal(r.path, path.resolve(idf));
  assert.equal(r.version.major, 6);
});