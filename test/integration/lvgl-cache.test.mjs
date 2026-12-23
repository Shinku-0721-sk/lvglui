// End-to-end integration test for the shared precompiled `lvgl.lib` cache:
//   1. Cold build Project A (cache miss) -> writes lvgl.lib + manifest.json
//      into an isolated LVGLUI_CACHE_DIR.
//   2. Cold build Project B (separate directory, empty .lvglui/build, same
//      LVGL and lv_conf.h) -> hits the cache via LVGLUI_PREBUILT_LVGL, skips
//      compiling LVGL sources, builds shot.exe + ui.dll + preview.exe cleanly,
//      renders shot.png + tree.json, and hits Fast Skip on zero-change re-render.
//   3. Mutate Project B's sdkconfig (changing lv_conf.h) -> cache key misses,
//      stale CMake cache is cleared, and LVGL rebuilds cleanly from source.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { loadContext } from '../../core/context.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { LVGL_CACHE_SCHEMA, LVGL_CACHE_SUBDIR } from '../../core/lvglcache.mjs';
import { ensureFixture, repoRoot } from './helpers/fixture.mjs';

const fx = ensureFixture();
const SKIP = fx.skip ?? false;
const CLI = path.join(repoRoot, 'cli', 'lvglui.mjs');
const DISPLAY = { width: 240, height: 320, colorDepth: 16 };

function runCliWithEnv(args, env, timeoutMs = 15 * 60 * 1000) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { ...result, json: () => JSON.parse(result.stdout) };
}

function writeConfig(projectDir, lvglDir = fx.lvglDir) {
  const config = {
    schema: 1,
    idfPath: fx.idfDir,
    lvglDir,
    uiDir: 'components/app_ui',
    entry: 'ui_start',
    display: DISPLAY,
    build: { dir: '.lvglui/build' },
  };
  fs.writeFileSync(path.join(projectDir, 'lvglui.json'), `${JSON.stringify(config, null, 2)}\n`);
}

function shiftTreeMtimes(dir, deltaMs) {
  let shifted = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      shifted += shiftTreeMtimes(full, deltaMs);
    } else if (entry.isFile()) {
      const st = fs.statSync(full);
      const next = new Date(st.mtimeMs + deltaMs);
      fs.utimesSync(full, next, next);
      shifted += 1;
    }
  }
  return shifted;
}

function copyLvglWithRewrittenMtimes(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const sub of ['src', 'include']) {
    const srcSub = path.join(srcDir, sub);
    if (fs.existsSync(srcSub)) {
      fs.cpSync(srcSub, path.join(dstDir, sub), { recursive: true });
    }
  }
  for (const file of ['lv_version.h', 'lvgl.h', 'lvgl_private.h', 'lv_conf_template.h']) {
    const srcFile = path.join(srcDir, file);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(dstDir, file));
    }
  }
  // Shift every file's mtime back by 24h so timestamps differ from srcDir
  // while staying strictly older than buildStartedAt (preserving Fast Skip).
  const count = shiftTreeMtimes(dstDir, -86_400_000);
  assert.ok(count > 100, `expected copied LVGL files, got ${count}`);
}

function listCacheEntries(cacheRoot) {
  if (!fs.existsSync(cacheRoot)) return [];
  return fs.readdirSync(cacheRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
    .map((entry) => entry.name);
}

function readPrebuiltFromCmakeCache(buildDir) {
  const text = fs.readFileSync(path.join(buildDir, 'CMakeCache.txt'), 'utf8');
  const match = text.match(/^LVGLUI_PREBUILT_LVGL:[^=]+=(.*)$/m);
  return match ? match[1].trim() : null;
}

function countLvglCompileLines(logText) {
  return String(logText ?? '')
    .split(/\r?\n/)
    .filter((line) => /Building C object CMakeFiles[\\/]+lvgl\.dir[\\/]+/i.test(line))
    .length;
}

test('shared precompiled lvgl.lib cache speeds up Project B and invalidates on sdkconfig change', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-cache-e2e-'));
  const cacheDir = path.join(base, 'cache');
  const lvglCacheRoot = path.join(cacheDir, LVGL_CACHE_SUBDIR);
  const projectA = path.join(base, 'project-a');
  const projectB = path.join(base, 'project-b');
  const env = { ...process.env, LVGLUI_CACHE_DIR: cacheDir };

  try {
    fs.cpSync(path.join(repoRoot, 'test', 'fixtures', 'basic'), projectA, { recursive: true });
    fs.cpSync(path.join(repoRoot, 'test', 'fixtures', 'basic'), projectB, { recursive: true });
    const lvglB = path.join(projectB, 'managed_components', 'lvgl__lvgl');
    copyLvglWithRewrittenMtimes(fx.lvglDir, lvglB);
    assert.notEqual(path.resolve(lvglB), path.resolve(fx.lvglDir));
    assert.notEqual(
      fs.statSync(path.join(lvglB, 'lv_conf_template.h')).mtimeMs,
      fs.statSync(path.join(fx.lvglDir, 'lv_conf_template.h')).mtimeMs,
    );
    writeConfig(projectA, fx.lvglDir);
    writeConfig(projectB, lvglB);

    const ctxA = loadContext({ projectDir: projectA });
    assert.ok(ctxA.ok, `loadContext failed:\n${ctxA.problems.join('\n')}`);
    const tc = findToolchain({ root: ctxA.root, config: ctxA.config, idf: ctxA.idf, env });
    if (!tc.ok) {
      const message = `toolchain unavailable: ${tc.problems.join('; ')}`;
      if (process.env.LVGLUI_TEST_REQUIRE === '1') assert.fail(message);
      t.skip(message);
      return;
    }

    // 1. Project A cold build (cache miss -> builds LVGL from source and publishes).
    const runA = runCliWithEnv(['render', '--project', projectA, '--frames', '1', '--json'], env);
    assert.equal(runA.status, 0, `Project A failed:\nstdout:\n${runA.stdout}\nstderr:\n${runA.stderr}`);
    const bodyA = runA.json();
    assert.equal(bodyA.ok, true, bodyA.error?.message ?? 'Project A render failed');
    assert.equal(readPrebuiltFromCmakeCache(path.join(projectA, '.lvglui', 'build')), '');

    const logA = fs.readFileSync(path.join(projectA, '.lvglui', 'build', 'build.log'), 'utf8');
    assert.ok(countLvglCompileLines(logA) > 100, 'Project A must compile LVGL sources on cache miss');

    const entriesAfterA = listCacheEntries(lvglCacheRoot);
    assert.equal(entriesAfterA.length, 1, `expected 1 cache entry, got ${entriesAfterA.length}`);
    const keyA = entriesAfterA[0];
    const manifestA = JSON.parse(fs.readFileSync(path.join(lvglCacheRoot, keyA, 'manifest.json'), 'utf8'));
    assert.equal(manifestA.schema, LVGL_CACHE_SCHEMA);
    assert.equal(manifestA.key, keyA);
    assert.match(manifestA.lvglVersion, /^\d+\.\d+\.\d+$/);
    assert.match(manifestA.sha256, /^[0-9a-f]{64}$/);
    const expectedLibName = manifestA.libName ?? (tc.kind === 'msvc' ? 'lvgl.lib' : 'liblvgl.a');
    const libAPath = path.join(lvglCacheRoot, keyA, expectedLibName);
    assert.equal(fs.statSync(libAPath).size, manifestA.size);

    // 2. Project B cold build (cache hit -> uses localized LVGLUI_PREBUILT_LVGL).
    const runB = runCliWithEnv(['render', '--project', projectB, '--frames', '1', '--json'], env);
    assert.equal(runB.status, 0, `Project B failed:\nstdout:\n${runB.stdout}\nstderr:\n${runB.stderr}`);
    const bodyB = runB.json();
    assert.equal(bodyB.ok, true, bodyB.error?.message ?? 'Project B render failed');
    const prebuiltB = readPrebuiltFromCmakeCache(path.join(projectB, '.lvglui', 'build'));
    const expectedLocalExt = tc.kind === 'msvc' ? '.lib' : '.a';
    const expectedLocalPath = path.join(projectB, '.lvglui', 'build', `.lvgl-prebuilt${expectedLocalExt}`);
    assert.ok(prebuiltB, 'expected non-empty LVGLUI_PREBUILT_LVGL on cache hit');
    assert.equal(path.resolve(prebuiltB), path.resolve(expectedLocalPath));
    assert.equal(fs.existsSync(expectedLocalPath), true);

    const logB = fs.readFileSync(path.join(projectB, '.lvglui', 'build', 'build.log'), 'utf8');
    assert.equal(countLvglCompileLines(logB), 0, 'Project B must not recompile LVGL sources on cache hit');

    const pngB = fs.readFileSync(bodyB.pngPath);
    assert.deepEqual(pngB.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const treeB = JSON.parse(fs.readFileSync(bodyB.treePath, 'utf8'));
    assert.ok(treeB.nodes > 0 && treeB.truncated === false);

    // Also verify full targets link cleanly in IMPORTED mode.
    const buildB = runCliWithEnv(['build', '--project', projectB, '--json'], env);
    assert.equal(buildB.status, 0, `Project B build failed:\n${buildB.stdout}\n${buildB.stderr}`);
    if (process.platform === 'win32') {
      assert.equal(fs.existsSync(path.join(projectB, '.lvglui', 'build', 'ui.dll')), true);
      assert.equal(fs.existsSync(path.join(projectB, '.lvglui', 'build', 'preview.exe')), true);
      assert.equal(fs.existsSync(path.join(projectB, '.lvglui', 'build', 'shot.exe')), true);
    } else {
      assert.equal(fs.existsSync(path.join(projectB, '.lvglui', 'build', 'shot')), true);
    }

    // Zero-change re-render on Project B still hits Fast Skip.
    const skipB = runCliWithEnv(['render', '--project', projectB, '--frames', '1', '--json'], env);
    assert.equal(skipB.status, 0, `Project B zero-change render failed:\n${skipB.stderr}`);
    assert.equal(skipB.json().buildMs, 0, 'zero-change re-render must hit Fast Skip with prebuilt lvgl.lib');

    // Simulating LRU eviction of keyA from the global cache must NOT break Project B's
    // localized prebuilt reference or its existing build.ninja rebuild path.
    fs.rmSync(path.join(lvglCacheRoot, keyA), { recursive: true, force: true });
    assert.equal(fs.existsSync(path.join(lvglCacheRoot, keyA)), false);
    assert.equal(fs.existsSync(expectedLocalPath), true);
    const rebuildTarget = process.platform === 'win32' ? 'ui' : 'shot';
    const uiNinja = spawnSync(tc.ninja, ['-C', path.join(projectB, '.lvglui', 'build'), rebuildTarget], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    assert.equal(uiNinja.status, 0, `ninja ${rebuildTarget} failed after global cache eviction:\n${uiNinja.stdout}\n${uiNinja.stderr}`);

    // 3. Modify Project B's sdkconfig to change lv_conf.h -> miss, stale cache cleared, source rebuild.
    const sdkPath = path.join(projectB, 'sdkconfig');
    const sdkText = fs.readFileSync(sdkPath, 'utf8');
    const updatedSdk = sdkText.includes('CONFIG_LV_USE_LOG=y')
      ? sdkText.replace('CONFIG_LV_USE_LOG=y', 'CONFIG_LV_USE_LOG=n')
      : `${sdkText.trimEnd()}\nCONFIG_LV_USE_LOG=y\n`;
    fs.writeFileSync(sdkPath, updatedSdk);

    const runB2 = runCliWithEnv(['render', '--project', projectB, '--frames', '1', '--json'], env);
    assert.equal(runB2.status, 0, `Project B sdkconfig rebuild failed:\nstdout:\n${runB2.stdout}\nstderr:\n${runB2.stderr}`);
    const bodyB2 = runB2.json();
    assert.equal(bodyB2.ok, true, bodyB2.error?.message ?? 'Project B rebuild failed');
    assert.equal(readPrebuiltFromCmakeCache(path.join(projectB, '.lvglui', 'build')), '');

    const logB2 = fs.readFileSync(path.join(projectB, '.lvglui', 'build', 'build.log'), 'utf8');
    assert.ok(countLvglCompileLines(logB2) > 100, 'Project B must recompile LVGL sources after lv_conf.h change');

    const entriesAfterB2 = listCacheEntries(lvglCacheRoot);
    assert.equal(entriesAfterB2.length, 1, `expected 1 new cache entry after evicting keyA and changing sdkconfig, got ${entriesAfterB2.length}`);
    assert.notEqual(entriesAfterB2[0], keyA);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
