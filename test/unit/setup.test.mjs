// Unit tests for `core/setup.mjs` and `lvglui setup` CLI parsing.
// Uses an isolated temporary directory and a local Node HTTP server serving a
// real temporary `.zip` archive so tests never hit the network or touch the
// host's installed toolchain directory.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { DEFAULT_WINDOWS_TOOLCHAIN, setupToolchain } from '../../core/setup.mjs';
import { parseArgs, validationProblem } from '../../cli/lvglui.mjs';

function makeTempDir(prefix = 'lvglui-setup-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildTestZip(tmpDir, innerRoot = 'mingw64') {
  const srcDir = path.join(tmpDir, 'zip-src');
  const binDir = innerRoot ? path.join(srcDir, innerRoot, 'bin') : path.join(srcDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gcc.exe'), 'fake-gcc-binary-content');
  const zipPath = path.join(tmpDir, 'fake-toolchain.zip');
  const entries = innerRoot ? [innerRoot] : ['bin'];
  const res = spawnSync('tar', ['-a', '-cf', zipPath, '-C', srcDir, ...entries], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, `tar -a -cf failed: ${res.stderr}`);
  const bytes = fs.readFileSync(zipPath);
  return { zipPath, bytes, sha256: sha256Buffer(bytes) };
}

async function startArchiveServer(bytes) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': bytes.length,
    });
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/fake-toolchain.zip`,
    getRequests: () => requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('DEFAULT_WINDOWS_TOOLCHAIN pins a valid official .zip URL and 64-hex SHA-256', () => {
  assert.match(DEFAULT_WINDOWS_TOOLCHAIN.url, /^https:\/\/github\.com\/.+\.zip$/);
  assert.match(DEFAULT_WINDOWS_TOOLCHAIN.sha256, /^[0-9a-f]{64}$/);
  assert.equal(DEFAULT_WINDOWS_TOOLCHAIN.verifyBin, path.join('bin', 'gcc.exe'));
});

test('setup --dry-run makes zero network requests and writes nothing to disk', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const targetDir = path.join(tmpDir, 'toolchains', 'gcc');
  let fetchCalled = false;

  const res = await setupToolchain({
    platform: 'win32',
    dryRun: true,
    isTTY: false,
    url: 'http://127.0.0.1:9/unused.zip',
    sha256: 'a'.repeat(64),
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
    fetch: async () => {
      fetchCalled = true;
      throw new Error('fetch must not be called in dry-run');
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.action, 'dry-run');
  assert.equal(fetchCalled, false);
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(res.plan.sha256, 'a'.repeat(64));
  assert.equal(res.plan.targetDir, targetDir);
});

test('setup refuses download in non-TTY without --yes', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const targetDir = path.join(tmpDir, 'toolchains', 'gcc');
  let fetchCalled = false;

  const res = await setupToolchain({
    platform: 'win32',
    yes: false,
    isTTY: false,
    url: 'http://127.0.0.1:9/unused.zip',
    sha256: 'b'.repeat(64),
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
    fetch: async () => {
      fetchCalled = true;
      throw new Error('fetch must not be called without --yes');
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.action, 'confirm-required');
  assert.equal(res.stage, 'confirm');
  assert.match(res.message, /--yes/);
  assert.equal(fetchCalled, false);
  assert.equal(fs.existsSync(targetDir), false);
});

test('setup downloads, verifies SHA-256, extracts with tar -xf, and strips single wrapper dir', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const zip = buildTestZip(tmpDir, 'mingw64');
  const srv = await startArchiveServer(zip.bytes);
  t.after(() => srv.close());

  const installParent = path.join(tmpDir, 'install');
  const targetDir = path.join(installParent, 'winlibs-gcc-16.2.0');
  const res = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    url: srv.url,
    sha256: zip.sha256,
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
  });

  assert.equal(res.ok, true, res.message);
  assert.equal(res.action, 'installed');
  assert.equal(srv.getRequests(), 1);
  assert.equal(res.sha256, zip.sha256);
  const installedGcc = path.join(targetDir, 'bin', 'gcc.exe');
  assert.equal(fs.existsSync(installedGcc), true);
  assert.equal(fs.readFileSync(installedGcc, 'utf8'), 'fake-gcc-binary-content');
  // No leftover temporary staging dirs in parent.
  const entries = fs.readdirSync(installParent);
  assert.deepEqual(entries, ['winlibs-gcc-16.2.0']);
});

test('setup rejects tampered SHA-256 and cleans up temporary files', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const zip = buildTestZip(tmpDir, 'mingw64');
  const srv = await startArchiveServer(zip.bytes);
  t.after(() => srv.close());

  const installParent = path.join(tmpDir, 'install');
  const targetDir = path.join(installParent, 'gcc');
  const wrongSha = '0'.repeat(64);
  const res = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    url: srv.url,
    sha256: wrongSha,
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.stage, 'sha256');
  assert.equal(res.actualSha256, zip.sha256);
  assert.equal(res.expectedSha256, wrongSha);
  assert.equal(fs.existsSync(targetDir), false);
  assert.deepEqual(fs.readdirSync(installParent), []);
});

test('setup skips download when toolchain is already ready, unless --force is passed', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const readyTc = {
    ok: true,
    kind: 'gcc',
    cc: 'C:/existing/bin/gcc.exe',
    cmake: 'C:/cmake/bin/cmake.exe',
    ninja: 'C:/ninja/ninja.exe',
    version: '14.2.0',
  };

  let fetchCalled = false;
  const skipped = await setupToolchain({
    platform: 'win32',
    yes: true,
    detectToolchain: () => readyTc,
    fetch: async () => {
      fetchCalled = true;
      throw new Error('should not fetch when already ready');
    },
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.action, 'already-ready');
  assert.equal(skipped.toolchain.cc, 'C:/existing/bin/gcc.exe');
  assert.equal(fetchCalled, false);

  const forced = await setupToolchain({
    platform: 'win32',
    yes: true,
    force: true,
    dryRun: true,
    url: 'http://127.0.0.1:9/override.zip',
    sha256: 'c'.repeat(64),
    dir: path.join(tmpDir, 'forced-gcc'),
    detectToolchain: () => readyTc,
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.action, 'dry-run');
  assert.equal(forced.plan.targetDir, path.join(tmpDir, 'forced-gcc'));
});

test('setup reports package-manager hints on Linux and macOS', async () => {
  const linux = await setupToolchain({
    platform: 'linux',
    detectToolchain: () => ({ ok: false, cc: null, cmake: null, ninja: null, problems: ['missing'] }),
  });
  assert.equal(linux.ok, false);
  assert.equal(linux.action, 'manual-install');
  assert.match(linux.message, /apt install build-essential cmake ninja-build/);

  const mac = await setupToolchain({
    platform: 'darwin',
    detectToolchain: () => ({ ok: false, cc: null, cmake: null, ninja: null, problems: ['missing'] }),
  });
  assert.equal(mac.ok, false);
  assert.equal(mac.action, 'manual-install');
  assert.match(mac.message, /xcode-select --install && brew install cmake ninja/);

  const ready = await setupToolchain({
    platform: 'linux',
    detectToolchain: () => ({
      ok: true,
      kind: 'gcc',
      cc: '/usr/bin/gcc',
      cmake: '/usr/bin/cmake',
      ninja: '/usr/bin/ninja',
      version: '13.2.0',
    }),
  });
  assert.equal(ready.ok, true);
  assert.equal(ready.action, 'already-ready');
});

test('CLI parseArgs and validationProblem accept setup flags and gate them to setup', () => {
  const parsed = parseArgs([
    'setup',
    '--yes',
    '--force',
    '--dry-run',
    '--url', 'https://mirror.example.com/gcc.zip',
    '--sha256', 'd'.repeat(64),
    '--dir', 'D:/custom/gcc',
    '--json',
  ]);
  assert.equal(parsed.command, 'setup');
  assert.equal(parsed.flags.yes, true);
  assert.equal(parsed.flags.force, true);
  assert.equal(parsed.flags.dryRun, true);
  assert.equal(parsed.flags.url, 'https://mirror.example.com/gcc.zip');
  assert.equal(parsed.flags.sha256, 'd'.repeat(64));
  assert.equal(parsed.flags.dir, 'D:/custom/gcc');
  assert.equal(parsed.flags.json, true);
  assert.equal(validationProblem('setup', parsed.flags, []), null);
  assert.match(validationProblem('render', { project: 'D:/p', yes: true }, []), /只用于 setup/);
});
