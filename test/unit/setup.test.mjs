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
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import {
  DEFAULT_WINDOWS_TOOLCHAIN,
  scanExtractedTree,
  setupToolchain,
  validateArchiveListing,
} from '../../core/setup.mjs';
import { clearToolchainCache, findToolchain } from '../../core/toolchain.mjs';
import { parseArgs, validationProblem } from '../../cli/lvglui.mjs';

function makeTempDir(prefix = 'lvglui-setup-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function resolveTestTar() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const sysTar = path.win32.join(sysRoot, 'System32', 'tar.exe');
    if (fs.existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

// Pure Node ustar `.tar.gz` writer so Zip Slip entries (../, /abs, C:/) work
// identically on Windows bsdtar, macOS bsdtar, and Ubuntu GNU tar.
function buildTarGz(entries) {
  const blocks = [];
  for (const { name, content = '', typeflag = '0', linkname = '' } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
    header.write('0000755\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${(typeflag === '0' ? data.length : 0).toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header[156] = String(typeflag).charCodeAt(0);
    if (linkname) header.write(linkname, 157, Math.min(Buffer.byteLength(linkname), 100), 'utf8');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (typeflag === '0' && data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  const bytes = zlib.gzipSync(Buffer.concat(blocks));
  return { bytes, sha256: sha256Buffer(bytes) };
}

function buildTestArchive(tmpDir, innerRoot = 'mingw64', extraFiles = {}) {
  const srcDir = path.join(tmpDir, `arch-src-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const binDir = innerRoot ? path.join(srcDir, innerRoot, 'bin') : path.join(srcDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gcc.exe'), 'fake-gcc-binary-content');
  for (const [rel, body] of Object.entries(extraFiles)) {
    const dest = innerRoot ? path.join(srcDir, innerRoot, rel) : path.join(srcDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }
  const entries = innerRoot ? [innerRoot] : ['bin'];
  if (process.platform === 'win32') {
    const zipPath = path.join(tmpDir, 'fake-toolchain.zip');
    const res = spawnSync(resolveTestTar(), ['-a', '-cf', zipPath, '-C', srcDir, ...entries], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 0, `tar -a -cf failed: ${res.stderr}`);
    const bytes = fs.readFileSync(zipPath);
    return { archivePath: zipPath, fileName: 'fake-toolchain.zip', bytes, sha256: sha256Buffer(bytes) };
  }
  const tgzPath = path.join(tmpDir, 'fake-toolchain.tar.gz');
  const res = spawnSync(resolveTestTar(), ['-czf', tgzPath, '-C', srcDir, ...entries], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, `tar -czf failed: ${res.stderr}`);
  const bytes = fs.readFileSync(tgzPath);
  return { archivePath: tgzPath, fileName: 'fake-toolchain.tar.gz', bytes, sha256: sha256Buffer(bytes) };
}

async function startArchiveServer(bytes, fileName = 'fake-toolchain.zip') {
  let requests = 0;
  const contentType = fileName.endsWith('.tar.gz') ? 'application/gzip' : 'application/zip';
  const server = http.createServer((req, res) => {
    requests += 1;
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': bytes.length,
    });
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/${fileName}`,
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

test('setup downloads, verifies SHA-256, extracts with tar, and strips single wrapper dir', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const arch = buildTestArchive(tmpDir, 'mingw64');
  const srv = await startArchiveServer(arch.bytes, arch.fileName);
  t.after(() => srv.close());

  const installParent = path.join(tmpDir, 'install');
  const targetDir = path.join(installParent, 'winlibs-gcc-16.2.0');
  const res = await setupToolchain({
    platform: process.platform,
    force: true,
    yes: true,
    isTTY: false,
    url: srv.url,
    sha256: arch.sha256,
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
  });

  // On POSIX, force:true returns manual-install when detectToolchain fails;
  // exercise the Windows extraction flow with platform: 'win32'.
  if (process.platform !== 'win32') {
    const winRes = await setupToolchain({
      platform: 'win32',
      yes: true,
      isTTY: false,
      url: srv.url,
      sha256: arch.sha256,
      dir: targetDir,
      detectToolchain: () => ({ ok: false, problems: ['missing'] }),
    });
    assert.equal(winRes.ok, true, winRes.message);
    assert.equal(winRes.action, 'installed');
    assert.equal(srv.getRequests(), 1);
    assert.equal(winRes.sha256, arch.sha256);
    const installedGcc = path.join(targetDir, 'bin', 'gcc.exe');
    assert.equal(fs.existsSync(installedGcc), true);
    assert.equal(fs.readFileSync(installedGcc, 'utf8'), 'fake-gcc-binary-content');
    assert.deepEqual(fs.readdirSync(installParent), ['winlibs-gcc-16.2.0']);
    return;
  }

  assert.equal(res.ok, true, res.message);
  assert.equal(res.action, 'installed');
  assert.equal(srv.getRequests(), 1);
  assert.equal(res.sha256, arch.sha256);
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
  const arch = buildTestArchive(tmpDir, 'mingw64');
  const srv = await startArchiveServer(arch.bytes, arch.fileName);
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
  assert.equal(res.actualSha256, arch.sha256);
  assert.equal(res.expectedSha256, wrongSha);
  assert.equal(fs.existsSync(targetDir), false);
  assert.deepEqual(fs.readdirSync(installParent), []);
});

test('setup rejects Zip Slip escape entries (../, absolute, drive-letter) before extracting', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const evilArchive = buildTarGz([
    { name: 'mingw64/bin/gcc.exe', content: 'fake-gcc' },
    { name: '../evil.txt', content: 'pwned' },
  ]);
  const srv = await startArchiveServer(evilArchive.bytes, 'evil.tar.gz');
  t.after(() => srv.close());

  const installParent = path.join(tmpDir, 'install');
  const targetDir = path.join(installParent, 'winlibs');
  const escaped = path.join(installParent, 'evil.txt');
  const res = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    url: srv.url,
    sha256: evilArchive.sha256,
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'extract');
  assert.match(res.message, /路径逃逸/);
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(escaped), false);
  assert.deepEqual(fs.readdirSync(installParent), []);

  // Also verify absolute POSIX and Windows drive-letter entries are rejected.
  const goodArchive = buildTarGz([{ name: 'mingw64/bin/gcc.exe', content: 'fake-gcc' }]);
  const goodSrv = await startArchiveServer(goodArchive.bytes, 'good.tar.gz');
  t.after(() => goodSrv.close());
  for (const badListing of ['/etc/evil', 'C:\\Windows\\evil.exe']) {
    const r = await setupToolchain({
      platform: 'win32',
      yes: true,
      isTTY: false,
      url: goodSrv.url,
      sha256: goodArchive.sha256,
      dir: targetDir,
      detectToolchain: () => ({ ok: false, problems: ['missing'] }),
      run: () => ({ status: 0, stdout: `${badListing}\n`, stderr: '' }),
    });
    assert.equal(r.ok, false, badListing);
    assert.equal(r.stage, 'extract', badListing);
    assert.match(r.message, /路径逃逸/, badListing);
  }
});

test('setup download timeout aborts cleanly and removes temp staging dir', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const installParent = path.join(tmpDir, 'install');
  const targetDir = path.join(installParent, 'winlibs');

  const res = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    timeoutMs: 80,
    url: 'http://127.0.0.1:9/stalled.zip',
    sha256: 'e'.repeat(64),
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      // AbortSignal.timeout() is unref'd in Node; keep the event loop alive
      // like a real in-flight socket until the abort fires.
      const keepAlive = setTimeout(() => {}, 5000);
      if (init?.signal) {
        init.signal.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          const err = new Error('aborted');
          err.name = 'TimeoutError';
          reject(err);
        }, { once: true });
      }
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'download');
  assert.match(res.message, /超时/);
  assert.equal(fs.existsSync(targetDir), false);
  assert.deepEqual(fs.readdirSync(installParent), []);
});

test('closed-loop: setup installs WinLibs (gcc+cmake+ninja) and findToolchain auto-discovers all three with empty PATH', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const arch = buildTestArchive(tmpDir, 'mingw64', {
    'bin/cmake.exe': 'fake-cmake-binary',
    'bin/ninja.exe': 'fake-ninja-binary',
  });
  const srv = await startArchiveServer(arch.bytes, arch.fileName);
  t.after(() => srv.close());

  const fakeLocalAppData = path.join(tmpDir, 'localappdata');
  const env = {
    LOCALAPPDATA: fakeLocalAppData,
    PATH: '',
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
  };
  clearToolchainCache();
  const installed = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    env,
    url: srv.url,
    sha256: arch.sha256,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
  });
  assert.equal(installed.ok, true, installed.message);
  assert.equal(installed.action, 'installed');

  const expectedBin = path.join(fakeLocalAppData, 'lvglui', 'toolchains', DEFAULT_WINDOWS_TOOLCHAIN.id, 'bin');
  const expectedGcc = path.join(expectedBin, 'gcc.exe');
  const expectedCmake = path.join(expectedBin, 'cmake.exe');
  const expectedNinja = path.join(expectedBin, 'ninja.exe');

  // Simulate a clean Windows machine (empty PATH, no ESP-IDF, no VS2022) while
  // verifying the real files written by setupToolchain exist on disk.
  const discovered = findToolchain({
    root: tmpDir,
    config: {},
    env: { LOCALAPPDATA: fakeLocalAppData, USERPROFILE: path.join(tmpDir, 'no-profile'), PATH: '' },
    platform: 'win32',
    exists: (p) => {
      if (/^e:[\\/]+espressif/i.test(String(p))) return false;
      return fs.existsSync(p);
    },
    run: (cmd, args) => {
      if (cmd === expectedGcc && args[0] === '-dumpmachine') {
        return { status: 0, stdout: 'x86_64-w64-mingw32\n', stderr: '' };
      }
      if (cmd === expectedGcc && args[0] === '--version') {
        return { status: 0, stdout: 'gcc.exe (GCC) 16.2.0\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(discovered.ok, true, discovered.problems.join('; '));
  assert.equal(discovered.kind, 'gcc');
  assert.equal(discovered.cc, expectedGcc);
  assert.equal(discovered.cmake, expectedCmake);
  assert.equal(discovered.ninja, expectedNinja);
  assert.equal(discovered.source, 'local-toolchain');
});

test('fetch-lvgl uses .tar.gz archive with -xzf for cross-platform extraction', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../fixtures/fetch-lvgl.mjs'), 'utf8');
  assert.match(src, /v9\.6\.0\.tar\.gz/);
  assert.match(src, /'-xzf'/);
  assert.match(src, /System32/);
  assert.match(src, /unzip/);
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

test('P0-6: validateArchiveListing rejects symlinks/hardlinks/specials and accepts BSD/GNU tar output', () => {
  const okBsd = validateArchiveListing([
    'drwxrwxrwx  0 0      0           0 12月 27 15:41 mingw64/',
    '-rwxrwxrwx  0 0      0           3 12月 27 15:41 mingw64/bin/gcc.exe',
  ].join('\n'));
  assert.equal(okBsd.ok, true);
  assert.deepEqual(okBsd.entries, ['mingw64/', 'mingw64/bin/gcc.exe']);

  const okGnu = validateArchiveListing([
    'drwxr-xr-x root/root         0 2026-12-27 15:41 mingw64/',
    '-rwxr-xr-x root/root       123 2026-12-27 15:41 mingw64/bin/gcc.exe',
  ].join('\n'));
  assert.equal(okGnu.ok, true);

  for (const bad of [
    'lrwxrwxrwx  0 0 0 0 12月 27 15:41 mingw64/evil -> /etc/passwd',
    'lrwxrwxrwx root/root 0 2026-12-27 15:41 mingw64/evil -> ../../etc/passwd',
    'hrwxrwxrwx  0 0 0 0 12月 27 15:41 mingw64/hard link to /etc/passwd',
    'hrw-r--r-- root/root 0 2026-12-27 15:41 mingw64/hard link to ../../secret',
    'prw-r--r-- root/root 0 2026-12-27 15:41 mingw64/fifo',
    'crw-r--r-- root/root 0 2026-12-27 15:41 mingw64/dev',
    'mingw64/link -> ../outside',
    '-rwxrwxrwx  0 0 0 0 Dec 27 15:41 ../escape.exe',
  ]) {
    assert.equal(validateArchiveListing(bad).ok, false, `expected rejection: ${bad}`);
  }
});

test('P0-6: setup rejects real .tar.gz containing a symlink entry and scanExtractedTree blocks nested symlinks', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const symlinkArchive = buildTarGz([
    { name: 'mingw64/bin/gcc.exe', content: 'fake-gcc' },
    { name: 'mingw64/evil', typeflag: '2', linkname: '../../outside.txt' },
  ]);
  const srv = await startArchiveServer(symlinkArchive.bytes, 'symlink.tar.gz');
  t.after(() => srv.close());

  const installParent = path.join(tmpDir, 'install');
  const targetDir = path.join(installParent, 'winlibs');
  const res = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    url: srv.url,
    sha256: symlinkArchive.sha256,
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'extract');
  assert.match(res.message, /符号链接|链接|路径逃逸/);
  assert.equal(fs.existsSync(targetDir), false);
  assert.deepEqual(fs.readdirSync(installParent), []);

  // Post-extraction recursive lstat scan detects nested junction/symlink.
  const extractDir = path.join(tmpDir, 'extract');
  const nested = path.join(extractDir, 'mingw64');
  const outside = path.join(tmpDir, 'outside');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const nestedLink = path.join(nested, 'bad-link');
  try {
    fs.symlinkSync(outside, nestedLink, 'junction');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'UNKNOWN') {
      t.skip(`junction creation not permitted: ${e.code}`);
      return;
    }
    throw e;
  }
  const scan = scanExtractedTree(extractDir);
  assert.equal(scan.ok, false);
  assert.match(scan.reason, /符号链接/);
});

test('P0-1: setup passes >= 64 MiB maxBuffer to tar listing and handles 15,000+ entries', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const arch = buildTarGz([{ name: 'mingw64/bin/gcc.exe', content: 'fake-gcc' }]);
  const srv = await startArchiveServer(arch.bytes, 'large.tar.gz');
  t.after(() => srv.close());

  const bigLines = ['drwxr-xr-x 0 0 0 0 Dec 29 12:00 mingw64/'];
  for (let i = 0; i < 15_000; i += 1) {
    bigLines.push(`-rw-r--r-- 0 0 0 100 Dec 29 12:00 mingw64/include/header_${String(i).padStart(5, '0')}_padding_name.h`);
  }
  const bigListing = bigLines.join('\n');
  assert.ok(Buffer.byteLength(bigListing, 'utf8') > 1024 * 1024, 'listing must exceed default 1 MiB maxBuffer');

  let listOptions = null;
  const targetDir = path.join(tmpDir, 'install', 'winlibs');
  const res = await setupToolchain({
    platform: 'win32',
    yes: true,
    isTTY: false,
    url: srv.url,
    sha256: arch.sha256,
    dir: targetDir,
    detectToolchain: () => ({ ok: false, problems: ['missing'] }),
    run: (_cmd, args, opts) => {
      if (args[0] === '-tzvf' || args[0] === '-tvf') {
        listOptions = opts;
        return { status: 0, stdout: bigListing, stderr: '' };
      }
      const extractDir = args[args.indexOf('-C') + 1];
      const gccPath = path.join(extractDir, 'mingw64', 'bin', 'gcc.exe');
      fs.mkdirSync(path.dirname(gccPath), { recursive: true });
      fs.writeFileSync(gccPath, 'fake-gcc');
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.ok, true, res.message);
  assert.ok(listOptions && listOptions.maxBuffer >= 64 * 1024 * 1024, `expected maxBuffer >= 64 MiB, got ${listOptions?.maxBuffer}`);
});

test('P1-1: validateArchiveListing supports @/, suffixes and fails closed on malformed or injected mode lines', () => {
  const okXattr = validateArchiveListing([
    'drwxr-xr-x@ 0 0 0 0 Dec 29 12:00 mingw64/',
    '-rw-r--r--, 0 0 0 100 Dec 29 12:00 mingw64/bin/gcc.exe',
  ].join('\n'));
  assert.equal(okXattr.ok, true);
  assert.deepEqual(okXattr.entries, ['mingw64/', 'mingw64/bin/gcc.exe']);

  for (const bad of [
    '-rw-r--r--@ 0 0 0 100 Dec 29 12:00 /etc/passwd',
    'C:/Windows/evil.exe',
    'crw-r--r--@ 0 0 0 0 Dec 29 12:00 dev/null',
    'lrwxrwxrwx@ 0 0 0 0 Dec 29 12:00 evil',
    '-rw-r--r--? 0 0 0 100 Dec 29 12:00 mingw64/safe.txt',
    'Xrw-r--r-- 0 0 0 100 Dec 29 12:00 mingw64/weird.txt',
    'drwxr-xr-x 0 0 0 0 Dec 29 12:00 mingw64/\n-rw-r--r--? 0 0 0 100 Dec 29 12:00 /etc/passwd',
    'mingw64/bin/gcc.exe\n-rw-r--r--@ 0 0 0 100 Dec 29 12:00 /etc/passwd',
  ]) {
    assert.equal(validateArchiveListing(bad).ok, false, `expected rejection: ${JSON.stringify(bad)}`);
  }
});
