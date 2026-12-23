// End-to-end ESP-IDF 5.3.1 compatibility test: init -> doctor -> render.
// Uses the real local ESP-IDF 5.3.1 checkout (read-only) when present, or a
// temporary version.cmake fixture on CI so the test stays self-contained.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { repoRoot, resolveLvgl } from './helpers/fixture.mjs';

const CLI = path.join(repoRoot, 'cli', 'lvglui.mjs');
const REAL_IDF_531_CANDIDATES = [
  'E:\\Espressif\\frameworks\\v5.3.1',
  'E:\\Espressif\\frameworks\\esp-idf-v5.3.1',
];

function findLocalIdf531() {
  for (const candidate of REAL_IDF_531_CANDIDATES) {
    if (fs.existsSync(path.join(candidate, 'tools', 'idf.py'))) return candidate;
  }
  return null;
}

function makeFixtureIdf531(dir) {
  fs.mkdirSync(path.join(dir, 'tools', 'cmake'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'idf.py'), '');
  fs.writeFileSync(
    path.join(dir, 'tools', 'cmake', 'version.cmake'),
    'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 3)\nset(IDF_VERSION_PATCH 1)\n',
  );
  return dir;
}

function runCliWithEnv(args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { ...result, json: () => JSON.parse(result.stdout) };
}

const lvgl = resolveLvgl();
const SKIP = lvgl.skip ?? false;

test('ESP-IDF 5.3.1 project: init -> doctor (0 problems, 0 warnings) -> render', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-idf531-'));
  const projectDir = path.join(tmp, 'project');
  const managedDir = path.join(projectDir, 'managed_components');
  const lvglLink = path.join(managedDir, 'lvgl__lvgl');

  t.after(() => {
    try {
      if (fs.lstatSync(lvglLink).isSymbolicLink()) fs.unlinkSync(lvglLink);
    } catch {
      // Already removed or never created.
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(projectDir, 'main'), { recursive: true });
  fs.mkdirSync(managedDir, { recursive: true });
  fs.symlinkSync(lvgl.dir, lvglLink, 'junction');
  fs.writeFileSync(
    path.join(projectDir, 'CMakeLists.txt'),
    'cmake_minimum_required(VERSION 3.16)\nproject(idf531_demo C)\n',
  );
  fs.writeFileSync(path.join(projectDir, 'main', 'app_main.c'), 'void app_main(void) {}\n');
  fs.writeFileSync(
    path.join(projectDir, 'sdkconfig'),
    [
      '#',
      '# Automatically generated file. DO NOT EDIT.',
      '# Espressif IoT Development Framework (ESP-IDF) 5.3.1 Project Configuration',
      '#',
      'CONFIG_IDF_TARGET="esp32s3"',
      'CONFIG_LV_COLOR_DEPTH=16',
      'CONFIG_LV_USE_OBJ_NAME=y',
      '',
    ].join('\n'),
  );

  const realIdf = findLocalIdf531();
  const idfDir = realIdf ?? makeFixtureIdf531(path.join(tmp, 'idf-v5.3.1'));

  const init = runCliWithEnv(
    [
      'init',
      '--project', projectDir,
      '--width', '240',
      '--height', '320',
      '--no-render',
    ],
    { IDF_PATH: idfDir },
  );
  assert.equal(init.status, 0, `init failed:\nstdout: ${init.stdout}\nstderr: ${init.stderr}`);
  assert.ok(fs.existsSync(path.join(projectDir, 'lvglui.json')));
  assert.ok(fs.existsSync(path.join(projectDir, 'components', 'app_ui', 'CMakeLists.txt')));
  assert.ok(fs.existsSync(path.join(projectDir, 'components', 'ui_port', 'CMakeLists.txt')));

  const doc = runCliWithEnv(['doctor', '--project', projectDir, '--json']);
  assert.equal(doc.status, 0, `doctor failed:\nstdout: ${doc.stdout}\nstderr: ${doc.stderr}`);
  const docBody = doc.json();
  assert.equal(docBody.ok, true);
  assert.deepEqual(docBody.problems, []);
  assert.deepEqual(docBody.warnings, []);
  const idfCheck = docBody.checks.find((c) => c.id === 'idf');
  assert.equal(idfCheck.status, 'ok');
  assert.match(idfCheck.message, /ESP-IDF 5\.3/);

  const render = runCliWithEnv(['render', '--project', projectDir, '--json']);
  assert.equal(render.status, 0, `render failed:\nstdout: ${render.stdout}\nstderr: ${render.stderr}`);
  const renderBody = render.json();
  assert.equal(renderBody.ok, true);
  assert.ok(fs.existsSync(renderBody.pngPath), `missing ${renderBody.pngPath}`);
  assert.ok(fs.existsSync(renderBody.treePath), `missing ${renderBody.treePath}`);
  assert.match(renderBody.meta.png.sha256, /^[0-9a-f]{64}$/);
});
