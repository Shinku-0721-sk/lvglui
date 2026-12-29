// One-command portable toolchain setup (`lvglui setup`).
//
// Windows:
//   Downloads a pinned official portable MinGW-w64 GCC `.zip` archive (WinLibs,
//   which also bundles CMake and Ninja), streams it to a temporary file while
//   verifying its SHA-256 checksum, extracts silently via Windows native
//   `tar -xf` (no GUI popup, zero extra dependencies), verifies `bin/gcc.exe`,
//   and atomically promotes it into `%LOCALAPPDATA%\lvglui\toolchains\<name>`.
//   Never downloads silently: requires `--yes` in non-TTY mode or interactive
//   `y/N` confirmation in a TTY. `--dry-run` performs zero network/disk writes.
//
// Linux / macOS:
//   Checks for host `gcc`/`clang` + `cmake` + `ninja`. Reports OK when ready or
//   prints clear package-manager commands when anything is missing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { defaultToolchainsDir } from './platform.mjs';
import { clearToolchainCache, findToolchain } from './toolchain.mjs';

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const ARCHIVE_LIST_MAX_BUFFER = 64 * 1024 * 1024;

// Pinned official release verified from GitHub Releases API digest and official
// `.sha256` sidecar asset:
//   https://github.com/brechtsanders/winlibs_mingw/releases/tag/16.2.0posix-23.1.3-14.0.0-ucrt-r3
// Bundles GCC 16.2.0 (MinGW-w64 UCRT, POSIX threads, SEH), CMake 4.4.4, Ninja 1.13.2.
export const DEFAULT_WINDOWS_TOOLCHAIN = Object.freeze({
  id: 'winlibs-gcc-16.2.0',
  version: '16.2.0posix-23.1.3-14.0.0-ucrt-r3',
  archiveName: 'winlibs-x86_64-posix-seh-gcc-16.2.0-mingw-w64ucrt-14.0.0-r3.zip',
  url: 'https://github.com/brechtsanders/winlibs_mingw/releases/download/16.2.0posix-23.1.3-14.0.0-ucrt-r3/winlibs-x86_64-posix-seh-gcc-16.2.0-mingw-w64ucrt-14.0.0-r3.zip',
  sha256: '3c69305081e4a647144339a936244fcf7d3d9e558319e1ad7be2cd2886d4b6a1',
  sizeBytes: 276414382,
  verifyBin: path.join('bin', 'gcc.exe'),
});

const SHA256_RE = /^[0-9a-f]{64}$/i;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function posixInstallHints(platform, missing = []) {
  if (platform === 'darwin') {
    const hints = [
      'xcode-select --install && brew install cmake ninja',
    ];
    if (missing.includes('compiler')) {
      hints.push('若未安装 Homebrew: https://brew.sh');
    }
    return hints;
  }
  return [
    'Ubuntu/Debian: sudo apt install build-essential cmake ninja-build',
    'Fedora/RHEL:   sudo dnf install gcc cmake ninja-build',
    'Arch Linux:    sudo pacman -S --needed base-devel cmake ninja',
  ];
}

function resolveDownloadSpec(options, env, platform) {
  const envUrl = nonEmpty(env?.LVGLUI_SETUP_URL);
  const envSha = nonEmpty(env?.LVGLUI_SETUP_SHA256);
  const optUrl = nonEmpty(options.url);
  const optSha = nonEmpty(options.sha256);

  const url = optUrl || envUrl || DEFAULT_WINDOWS_TOOLCHAIN.url;
  const sha256 = (optSha || envSha || DEFAULT_WINDOWS_TOOLCHAIN.sha256).toLowerCase();

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { ok: false, error: `无效的下载地址 URL: ${url}` };
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return { ok: false, error: `仅支持 http/https 下载地址，收到: ${parsedUrl.protocol}` };
  }
  if (!SHA256_RE.test(sha256)) {
    return {
      ok: false,
      error: `无效的 SHA-256 校验值（需要 64 位十六进制字符串）: ${sha256 || '(空)'}`,
    };
  }

  let archiveName = path.posix.basename(parsedUrl.pathname);
  if (!archiveName || archiveName === '/' || archiveName === '.') {
    archiveName = DEFAULT_WINDOWS_TOOLCHAIN.archiveName;
  }

  const optDir = nonEmpty(options.dir);
  let targetDir;
  if (optDir) {
    targetDir = path.resolve(optDir);
  } else {
    const base = defaultToolchainsDir(platform, env);
    if (!base) {
      return {
        ok: false,
        error: '无法确定默认工具链目录（LOCALAPPDATA 未设置），请通过 --dir <目录> 指定',
      };
    }
    targetDir = path.join(base, DEFAULT_WINDOWS_TOOLCHAIN.id);
  }

  const verifyBin = nonEmpty(options.verifyBin) || DEFAULT_WINDOWS_TOOLCHAIN.verifyBin;
  return {
    ok: true,
    spec: {
      id: DEFAULT_WINDOWS_TOOLCHAIN.id,
      version: optUrl || envUrl ? 'custom' : DEFAULT_WINDOWS_TOOLCHAIN.version,
      url,
      sha256,
      archiveName,
      targetDir,
      verifyBin,
      source: optUrl ? 'cli' : (envUrl ? 'env' : 'default'),
    },
  };
}

function defaultConfirm(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(promptText, (answer) => {
      rl.close();
      const trimmed = String(answer ?? '').trim().toLowerCase();
      resolve(trimmed === 'y' || trimmed === 'yes');
    });
  });
}

function resolveTarCommand(platform, env) {
  if (platform === 'win32') {
    const sysRoot = nonEmpty(env?.SystemRoot) || 'C:\\Windows';
    const sysTar = path.win32.join(sysRoot, 'System32', 'tar.exe');
    try {
      if (fs.existsSync(sysTar)) return sysTar;
    } catch {
      // Fall back to tar on PATH.
    }
  }
  return 'tar';
}

function isTarGzArchive(filePath) {
  const lower = String(filePath ?? '').toLowerCase();
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
}

function validateSingleArchivePath(entry) {
  if (entry.startsWith('/') || entry.startsWith('\\')) {
    return { ok: false, reason: `不安全的绝对路径条目: ${entry}` };
  }
  if (/^[A-Za-z]:/.test(entry)) {
    return { ok: false, reason: `不安全的盘符路径条目: ${entry}` };
  }
  if (entry.split(/[\\/]+/).includes('..')) {
    return { ok: false, reason: `不安全的上级目录逃逸条目: ${entry}` };
  }
  return { ok: true };
}

export function validateArchiveEntries(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  const entries = [];
  for (const raw of lines) {
    const entry = raw.trim();
    if (!entry) continue;
    entries.push(entry);
    const check = validateSingleArchivePath(entry);
    if (!check.ok) return check;
  }
  if (entries.length === 0) {
    return { ok: false, reason: '归档内容为空或无法列出条目' };
  }
  return { ok: true, entries };
}

const VERBOSE_MODE_RE = /^([\-dlhcbps])([rwxstST\-]{9})[.+@,]?\s+/;
const MODE_LIKE_PREFIX_RE = /^[A-Za-z\-][rwxstST\-]{9}\S*\s+/;
const GNU_TIME_PATH_RE = /\s\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/;
const BSD_TIME_PATH_RE = /\s\S+\s+\d{1,2}\s+(?:\d{2}:\d{2}(?::\d{2})?|\d{4})\s+(.+)$/;

/**
 * Validate verbose `tar -tvf` / `tar -tzvf` output (supporting both BSD tar on
 * Windows/macOS and GNU tar on Linux, as well as plain path fallback). Rejects
 * symlinks, hardlinks, special device/fifo entries, and path-traversal entries.
 */
export function validateArchiveListing(stdout) {
  const nonEmptyLines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter(Boolean);
  if (nonEmptyLines.length === 0) {
    return { ok: false, reason: '归档内容为空或无法列出条目' };
  }

  const hasModeLines = nonEmptyLines.some(
    (line) => VERBOSE_MODE_RE.test(line) || MODE_LIKE_PREFIX_RE.test(line),
  );
  const entries = [];
  for (const line of nonEmptyLines) {
    if (hasModeLines) {
      const modeMatch = VERBOSE_MODE_RE.exec(line);
      if (!modeMatch) {
        return { ok: false, reason: `无法解析归档列表行（拒绝未知格式）: ${line}` };
      }
      const kind = modeMatch[1];
      if (kind === 'l') {
        return { ok: false, reason: `不安全的符号链接条目: ${line}` };
      }
      if (kind === 'h') {
        return { ok: false, reason: `不安全的硬链接条目: ${line}` };
      }
      if (kind !== '-' && kind !== 'd') {
        return { ok: false, reason: `不支持的特殊归档条目: ${line}` };
      }
      if (line.includes(' -> ') || line.includes(' link to ')) {
        return { ok: false, reason: `不安全的链接条目: ${line}` };
      }
      const gnuMatch = GNU_TIME_PATH_RE.exec(line);
      const bsdMatch = gnuMatch ? null : BSD_TIME_PATH_RE.exec(line);
      const entryPath = (gnuMatch ? gnuMatch[1] : (bsdMatch ? bsdMatch[1] : '')).trim();
      if (!entryPath) {
        return { ok: false, reason: `无法解析归档条目路径: ${line}` };
      }
      const pathCheck = validateSingleArchivePath(entryPath);
      if (!pathCheck.ok) return pathCheck;
      entries.push(entryPath);
      continue;
    }
    if (line.includes(' -> ') || line.includes(' link to ')) {
      return { ok: false, reason: `不安全的链接条目: ${line}` };
    }
    const pathCheck = validateSingleArchivePath(line);
    if (!pathCheck.ok) return pathCheck;
    entries.push(line);
  }
  return { ok: true, entries };
}

/**
 * Recursively inspect an extracted directory using `lstatSync` and
 * `realpathSync`. Rejects any symlink or any entry whose real path escapes
 * `extractDir`.
 */
export function scanExtractedTree(extractDir) {
  let realExtract;
  try {
    realExtract = fs.realpathSync(extractDir);
  } catch (e) {
    return { ok: false, reason: `无法解析解压根目录 (${extractDir}): ${e.message}` };
  }
  const cmpRoot = process.platform === 'win32' ? realExtract.toLowerCase() : realExtract;
  const stack = [extractDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let dirents;
    try {
      dirents = fs.readdirSync(current, { withFileTypes: true });
    } catch (e) {
      return { ok: false, reason: `无法扫描解压目录 (${current}): ${e.message}` };
    }
    for (const dirent of dirents) {
      const full = path.join(current, dirent.name);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch (e) {
        return { ok: false, reason: `无法检查解压条目 (${full}): ${e.message}` };
      }
      if (stat.isSymbolicLink()) {
        return { ok: false, reason: `解压结果包含符号链接，已拒绝安装: ${full}` };
      }
      let realFull;
      try {
        realFull = fs.realpathSync(full);
      } catch (e) {
        return { ok: false, reason: `无法校验解压条目真实路径 (${full}): ${e.message}` };
      }
      const cmpFull = process.platform === 'win32' ? realFull.toLowerCase() : realFull;
      const rel = path.relative(cmpRoot, cmpFull);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return { ok: false, reason: `解压条目真实路径越界，已拒绝安装: ${full}` };
      }
      if (stat.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return { ok: true };
}

async function downloadAndHash(url, destFile, fetchImpl, timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const signal = AbortSignal.timeout(ms);
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'follow', signal });
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') {
      throw new Error(`下载超时（${ms}ms）: ${url}`);
    }
    throw error;
  }
  if (!response || !response.ok) {
    const status = response ? `${response.status} ${response.statusText ?? ''}`.trim() : 'no response';
    throw new Error(`下载失败（HTTP ${status}）: ${url}`);
  }
  if (!response.body) {
    throw new Error(`下载响应体为空: ${url}`);
  }

  const hash = createHash('sha256');
  let bytes = 0;
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      bytes += buf.length;
      cb(null, buf);
    },
  });
  const body = typeof response.body.getReader === 'function'
    ? Readable.fromWeb(response.body)
    : response.body;
  const out = fs.createWriteStream(destFile);

  try {
    await pipeline(body, hasher, out, { signal });
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') {
      throw new Error(`下载超时（${ms}ms）: ${url}`);
    }
    throw error;
  }

  return { sha256: hash.digest('hex').toLowerCase(), bytes };
}

function findExtractedRoot(extractDir, verifyBin) {
  const direct = path.join(extractDir, verifyBin);
  if (fs.existsSync(direct)) return extractDir;

  let entries;
  try {
    entries = fs.readdirSync(extractDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const subdirs = entries.filter((entry) => entry.isDirectory());
  if (subdirs.length === 1) {
    const nested = path.join(extractDir, subdirs[0].name);
    if (fs.existsSync(path.join(nested, verifyBin))) return nested;
  }
  for (const entry of subdirs) {
    const nested = path.join(extractDir, entry.name);
    if (fs.existsSync(path.join(nested, verifyBin))) return nested;
  }
  return null;
}

function promoteDirectory(srcDir, targetDir) {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const backupDir = fs.existsSync(targetDir)
    ? path.join(parent, `.${path.basename(targetDir)}.bak-${process.pid}-${Date.now()}`)
    : null;

  if (backupDir) {
    fs.renameSync(targetDir, backupDir);
  }
  try {
    fs.renameSync(srcDir, targetDir);
  } catch (e) {
    if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
      try { fs.renameSync(backupDir, targetDir); } catch { /* ignore */ }
    }
    throw e;
  }
  if (backupDir && fs.existsSync(backupDir)) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function missingPosixItems(tc) {
  const missing = [];
  if (!tc?.cc) missing.push('compiler');
  if (!tc?.cmake) missing.push('cmake');
  if (!tc?.ninja) missing.push('ninja');
  return missing;
}

/**
 * Set up the host C toolchain for lvglui.
 *
 * @param {object} [options]
 * @param {boolean} [options.yes=false] skip interactive confirmation
 * @param {boolean} [options.force=false] install even if a toolchain is already detected
 * @param {boolean} [options.dryRun=false] print plan only; no network or disk writes
 * @param {string} [options.url] override archive URL
 * @param {string} [options.sha256] override expected SHA-256 hex digest
 * @param {string} [options.dir] override destination toolchain directory
 * @param {string} [options.verifyBin] relative binary path to check inside extracted root
 * @param {string} [options.platform=process.platform]
 * @param {object} [options.env=process.env]
 * @param {boolean} [options.isTTY=Boolean(process.stdin.isTTY)]
 * @param {Function} [options.confirm] async confirmation callback `(prompt) => boolean`
 * @param {Function} [options.fetch] fetch implementation override for tests
 * @param {Function} [options.detectToolchain] override `findToolchain` for tests
 * @param {Function} [options.run] spawnSync override for tests
 * @param {string} [options.projectRoot=process.cwd()]
 * @returns {Promise<object>}
 */
export async function setupToolchain(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  const yes = opts.yes === true;
  const force = opts.force === true;
  const dryRun = opts.dryRun === true;
  const isTTY = typeof opts.isTTY === 'boolean' ? opts.isTTY : Boolean(process.stdin.isTTY);
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  const run = typeof opts.run === 'function' ? opts.run : spawnSync;
  const confirm = typeof opts.confirm === 'function' ? opts.confirm : defaultConfirm;
  const detect = typeof opts.detectToolchain === 'function'
    ? opts.detectToolchain
    : (root) => findToolchain({ root, env, cache: false });
  const projectRoot = nonEmpty(opts.projectRoot) || process.cwd();

  // 1. Check whether a working toolchain already exists (unless --force).
  if (!force) {
    const existing = detect(projectRoot);
    if (existing && existing.ok) {
      return {
        ok: true,
        action: 'already-ready',
        platform,
        toolchain: {
          kind: existing.kind ?? null,
          cc: existing.cc ?? null,
          vcvars: existing.vcvars ?? null,
          cmake: existing.cmake ?? null,
          ninja: existing.ninja ?? null,
          version: existing.version ?? null,
          target: existing.target ?? null,
        },
        message: `工具链已就绪：${existing.kind}${existing.version ? ` ${existing.version}` : ''}`
          + ` (${existing.kind === 'msvc' ? existing.vcvars : existing.cc})`,
      };
    }

    // Non-Windows platforms: report missing tools with package-manager hints.
    if (platform !== 'win32') {
      const missing = missingPosixItems(existing);
      const hints = posixInstallHints(platform, missing);
      return {
        ok: false,
        action: 'manual-install',
        stage: 'toolchain',
        platform,
        missing,
        hints,
        problems: Array.isArray(existing?.problems) ? existing.problems : [],
        message: `当前平台 (${platform}) 缺少构建工具：${missing.join(', ') || 'toolchain'}。请使用包管理器安装：\n`
          + hints.map((h) => `  ${h}`).join('\n'),
      };
    }
  } else if (platform !== 'win32') {
    const existing = detect(projectRoot);
    if (existing && existing.ok) {
      return {
        ok: true,
        action: 'already-ready',
        platform,
        toolchain: {
          kind: existing.kind ?? null,
          cc: existing.cc ?? null,
          cmake: existing.cmake ?? null,
          ninja: existing.ninja ?? null,
          version: existing.version ?? null,
          target: existing.target ?? null,
        },
        message: `当前平台 (${platform}) 工具链已就绪：${existing.kind}${existing.version ? ` ${existing.version}` : ''} (${existing.cc})`,
      };
    }
    const missing = missingPosixItems(existing);
    const hints = posixInstallHints(platform, missing);
    return {
      ok: false,
      action: 'manual-install',
      stage: 'toolchain',
      platform,
      missing,
      hints,
      problems: Array.isArray(existing?.problems) ? existing.problems : [],
      message: `当前平台 (${platform}) 缺少构建工具：${missing.join(', ') || 'toolchain'}。请使用包管理器安装：\n`
        + hints.map((h) => `  ${h}`).join('\n'),
    };
  }

  // 2. Resolve pinned download spec & target directory.
  const resolved = resolveDownloadSpec(opts, env, platform);
  if (!resolved.ok) {
    return {
      ok: false,
      action: 'error',
      stage: 'args',
      platform,
      message: resolved.error,
    };
  }
  const { spec } = resolved;

  // 3. --dry-run: zero network requests, zero disk writes.
  if (dryRun) {
    return {
      ok: true,
      action: 'dry-run',
      platform,
      plan: spec,
      message: `dry-run: 计划下载 ${spec.url} (sha256=${spec.sha256}) 并解压到 ${spec.targetDir}`,
    };
  }

  // 4. Require explicit confirmation before any network call.
  if (!yes) {
    if (!isTTY) {
      return {
        ok: false,
        action: 'confirm-required',
        stage: 'confirm',
        platform,
        plan: spec,
        message: '非交互终端下拒绝自动联网下载工具链。请确认后加上 --yes 执行，或先用 --dry-run 查看计划。',
      };
    }
    const accepted = await confirm(
      `将下载 ${spec.url}\n预期 SHA-256: ${spec.sha256}\n安装目录: ${spec.targetDir}\n是否继续？[y/N] `,
    );
    if (!accepted) {
      return {
        ok: false,
        action: 'cancelled',
        stage: 'confirm',
        platform,
        plan: spec,
        message: '用户取消安装',
      };
    }
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      action: 'error',
      stage: 'download',
      platform,
      message: '当前 Node 运行时不支持 fetch',
    };
  }

  // 5. Download -> SHA-256 verify -> tar -xf -> verify binary -> atomic promote.
  // Stage inside the target parent directory when possible so rename stays on
  // the same volume and remains atomic.
  const parentDir = path.dirname(spec.targetDir);
  let workDir = null;
  try {
    fs.mkdirSync(parentDir, { recursive: true });
    workDir = fs.mkdtempSync(path.join(parentDir, '.lvglui-setup-'));
    const archiveFile = path.join(workDir, spec.archiveName);
    const extractDir = path.join(workDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });

    let downloaded;
    const downloadTimeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_DOWNLOAD_TIMEOUT_MS;
    try {
      downloaded = await downloadAndHash(spec.url, archiveFile, fetchImpl, downloadTimeoutMs);
    } catch (e) {
      return {
        ok: false,
        action: 'error',
        stage: 'download',
        platform,
        plan: spec,
        message: e.message,
      };
    }

    if (downloaded.sha256 !== spec.sha256) {
      try { fs.rmSync(archiveFile, { force: true }); } catch { /* ignore */ }
      return {
        ok: false,
        action: 'error',
        stage: 'sha256',
        platform,
        plan: spec,
        actualSha256: downloaded.sha256,
        expectedSha256: spec.sha256,
        message: `SHA-256 校验失败：预期 ${spec.sha256}，实际 ${downloaded.sha256}（已删除临时下载文件）`,
      };
    }

    const tarCmd = resolveTarCommand(platform, env);
    const isTgz = isTarGzArchive(archiveFile);
    const listArgs = isTgz ? ['-tzvf', archiveFile] : ['-tvf', archiveFile];
    const listRes = run(tarCmd, listArgs, {
      encoding: 'utf8',
      maxBuffer: ARCHIVE_LIST_MAX_BUFFER,
      windowsHide: true,
    });
    if (listRes?.error || listRes?.status !== 0) {
      const detail = listRes?.error
        ? listRes.error.message
        : (String(listRes?.stderr ?? '').trim() || `exit ${listRes?.status ?? '?'}`);
      return {
        ok: false,
        action: 'error',
        stage: 'extract',
        platform,
        plan: spec,
        message: `归档校验失败（${tarCmd} ${listArgs[0]}）：${detail}`,
      };
    }
    const validatedEntries = validateArchiveListing(listRes.stdout);
    if (!validatedEntries.ok) {
      return {
        ok: false,
        action: 'error',
        stage: 'extract',
        platform,
        plan: spec,
        message: `拒绝解压（检测到路径逃逸风险）：${validatedEntries.reason}`,
      };
    }

    const extractArgs = isTgz
      ? ['-xzf', archiveFile, '-C', extractDir]
      : ['-xf', archiveFile, '-C', extractDir];
    const tarRes = run(tarCmd, extractArgs, {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (tarRes?.error || tarRes?.status !== 0) {
      const detail = tarRes?.error
        ? tarRes.error.message
        : (String(tarRes?.stderr ?? '').trim() || `exit ${tarRes?.status ?? '?'}`);
      return {
        ok: false,
        action: 'error',
        stage: 'extract',
        platform,
        plan: spec,
        message: `解压失败（${tarCmd} ${extractArgs[0]}）：${detail}`,
      };
    }

    const treeScan = scanExtractedTree(extractDir);
    if (!treeScan.ok) {
      return {
        ok: false,
        action: 'error',
        stage: 'extract',
        platform,
        plan: spec,
        message: `解压安全扫描失败（检测到路径逃逸风险）：${treeScan.reason}`,
      };
    }

    const extractedRoot = findExtractedRoot(extractDir, spec.verifyBin);
    if (!extractedRoot) {
      return {
        ok: false,
        action: 'error',
        stage: 'verify',
        platform,
        plan: spec,
        message: `解压完成但未找到预期的编译器二进制：${spec.verifyBin}`,
      };
    }

    let realExtract;
    let realRoot;
    try {
      realExtract = fs.realpathSync(extractDir);
      realRoot = fs.realpathSync(extractedRoot);
    } catch (e) {
      return {
        ok: false,
        action: 'error',
        stage: 'verify',
        platform,
        plan: spec,
        message: `校验解压路径失败：${e.message}`,
      };
    }
    const relToExtract = path.relative(realExtract, realRoot);
    if (relToExtract.startsWith('..') || path.isAbsolute(relToExtract)) {
      return {
        ok: false,
        action: 'error',
        stage: 'verify',
        platform,
        plan: spec,
        message: `解压目录越界，已拒绝安装：${extractedRoot}`,
      };
    }

    try {
      promoteDirectory(extractedRoot, spec.targetDir);
    } catch (e) {
      return {
        ok: false,
        action: 'error',
        stage: 'install',
        platform,
        plan: spec,
        message: `移动到目标目录失败（${spec.targetDir}）：${e.message}`,
      };
    }

    const installedBin = path.join(spec.targetDir, spec.verifyBin);
    clearToolchainCache();

    return {
      ok: true,
      action: 'installed',
      platform,
      installDir: spec.targetDir,
      cc: installedBin,
      sha256: downloaded.sha256,
      bytes: downloaded.bytes,
      plan: spec,
      message: `已安装便携工具链到 ${spec.targetDir}（${installedBin}）`,
    };
  } catch (e) {
    return {
      ok: false,
      action: 'error',
      stage: 'io',
      platform,
      plan: spec,
      message: `工具链安装失败：${e.message}`,
    };
  } finally {
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}
