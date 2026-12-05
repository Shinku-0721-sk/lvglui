// Acceptance: the committed fixture project end to end, plus the synthetic
// ESP-IDF 6.x project that `init` must accept. Run with
// `node --test --test-concurrency=1` so the fixture build directory is not
// shared with the other integration files.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { ensureFixture, projectWithoutDisplay, repoRoot, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture();
const SKIP = fx.skip ?? false;
const CLI = path.join(repoRoot, 'cli/lvglui.mjs');

test('fixture: doctor, render and warm no-build', { skip: SKIP, timeout: 15 * 60 * 1000 }, () => {
  const doctor = runCli(['doctor', '--project', fx.projectDir, '--json']);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(doctor.json().ok, true);

  const first = runCli(['render', '--project', fx.projectDir, '--json']);
  assert.equal(first.status, 0, first.stderr);
  const firstBody = first.json();
  assert.equal(firstBody.ok, true);

  const warm = runCli(['render', '--project', fx.projectDir, '--no-build', '--json']);
  assert.equal(warm.status, 0, warm.stderr);
  const warmBody = warm.json();
  assert.equal(warmBody.ok, true);
  assert.equal(warmBody.buildMs, 0);
  assert.equal(warmBody.meta.png.sha256, firstBody.meta.png.sha256);
});

test('fixture without display: doctor fails instead of defaulting to 240x320', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  const noDisplay = projectWithoutDisplay();
  const doctor = runCli(['doctor', '--project', noDisplay.projectDir, '--json']);
  assert.equal(doctor.status, 1, doctor.stderr);
  assert.equal(doctor.json().ok, false);
  assert.match(doctor.stderr, /--width/);
});

// `init` only needs an ESP-IDF-shaped checkout, not LVGL: keep this test on the
// synthetic project so it stays independent of the fixture and of any local
// machine setup.
test('synthetic IDF 6.x project: init creates only the UI component and config, then refuses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-accept-'));
  const idf = path.join(tmp, 'idf');
  const lvgl = path.join(tmp, 'managed_components/lvgl__lvgl');
  const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 180_000,
  });

  try {
    fs.writeFileSync(path.join(tmp, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.16)\nproject(demo C)\n');
    fs.mkdirSync(path.join(tmp, 'main'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'main/app_main.c'), 'void app_main(void) {}\n');
    fs.writeFileSync(path.join(tmp, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32s3"\nCONFIG_LV_COLOR_DEPTH=16\n');

    fs.mkdirSync(path.join(idf, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(idf, 'tools/idf.py'), '');
    fs.mkdirSync(path.join(idf, 'components/esp_common/include'), { recursive: true });
    fs.writeFileSync(
      path.join(idf, 'components/esp_common/include/esp_idf_version.h'),
      '#define ESP_IDF_VERSION_MAJOR 6\n#define ESP_IDF_VERSION_MINOR 1\n#define ESP_IDF_VERSION_PATCH 0\n',
    );

    fs.mkdirSync(path.join(lvgl, 'src'), { recursive: true });
    fs.writeFileSync(path.join(lvgl, 'lvgl.h'), '#pragma once\n');
    fs.writeFileSync(path.join(lvgl, 'src/lvgl.h'), '#pragma once\n');
    fs.writeFileSync(path.join(lvgl, 'lv_version.h'), '#pragma once\n#define LVGL_VERSION_MAJOR 9\n#define LVGL_VERSION_MINOR 6\n#define LVGL_VERSION_PATCH 0\n');

    const init = run(
      ['init', '--project', tmp, '--width', '240', '--height', '320', '--no-render'],
      { IDF_PATH: idf },
    );
    assert.equal(init.status, 0, init.stderr);
    assert.ok(fs.existsSync(path.join(tmp, 'lvglui.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'components/app_ui/include/ui.h')));
    assert.ok(fs.existsSync(path.join(tmp, 'components/app_ui/src/ui.c')));

    const second = run(
      ['init', '--project', tmp, '--width', '240', '--height', '320', '--no-render'],
      { IDF_PATH: idf },
    );
    assert.notEqual(second.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
