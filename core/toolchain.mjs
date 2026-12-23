// Locate the Windows C toolchain used to build the host viewer/screenshot
// binaries: MinGW-w64 GCC, Windows-host Clang, `zig cc`, or MSVC vcvars64.bat,
// plus cmake.exe and ninja.exe.
//
// Per item the order is environment -> explicit config -> auto discovery.
// `LVGLUI_TOOLCHAIN` overrides `build.toolchain`, `LVGLUI_CC` overrides
// `build.cc`, and `LVGLUI_VCVARS`/`LVGLUI_CMAKE`/`LVGLUI_NINJA` override the
// matching `build.*` entries. Legacy configs that set `build.vcvars` or
// `LVGLUI_VCVARS` without an explicit toolchain mode default to `msvc`.
// An explicitly configured path that does not exist is reported as a problem
// and is never silently replaced by a fallback; auto candidates that do not
// exist or fail host-target validation are skipped. `exists` and `run` can be
// injected for tests.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { cacheDirectory, cacheDisabled } from './envcache.mjs';
import { defaultToolchainsDir, pathListSeparator } from './platform.mjs';

const TOOLCHAIN_CACHE_VERSION = 2;
const VALID_MODES = new Set(['auto', 'gcc', 'clang', 'zig', 'msvc']);
const VALID_KINDS = new Set(['gcc', 'clang', 'zig', 'msvc']);

// In-process reuse: a long-lived MCP server resolves the toolchain on every
// render/build/doctor call; a validated memory hit costs 0ms.
const memoryCache = new Map();

/** Drop the in-process toolchain cache (mainly for tests). */
export function clearToolchainCache() {
  memoryCache.clear();
}

const ENV_KEYS = {
  toolchain: 'LVGLUI_TOOLCHAIN',
  cc: 'LVGLUI_CC',
  vcvars: 'LVGLUI_VCVARS',
  cmake: 'LVGLUI_CMAKE',
  ninja: 'LVGLUI_NINJA',
};

const VSWHERE_ARGS = [
  '-latest',
  '-products',
  '*',
  '-requires',
  'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  '-property',
  'installationPath',
];

const HINTS = {
  compiler: 'recommended: download portable w64devkit (MinGW-w64 GCC) and extract to %LOCALAPPDATA%\\lvglui\\toolchains\\w64devkit; or install MSYS2 (ucrt64/mingw64), LLVM-MinGW/Clang, Zig, or Visual Studio Build Tools (build.vcvars / LVGLUI_VCVARS)',
  gcc: 'download portable w64devkit (MinGW-w64 GCC) and extract to %LOCALAPPDATA%\\lvglui\\toolchains\\w64devkit, install MSYS2 (ucrt64/mingw64), or set build.cc / LVGLUI_CC',
  clang: 'install LLVM-MinGW or MSYS2 clang64 (Windows host clang with usable sysroot), or set build.cc / LVGLUI_CC',
  zig: 'install Zig and put zig.exe on PATH (or under %LOCALAPPDATA%\\lvglui\\toolchains\\<dir>\\zig.exe), or set build.cc / LVGLUI_CC',
  vcvars: 'set build.vcvars or LVGLUI_VCVARS, or install the Visual Studio C++ build tools',
  cmake: 'set build.cmake or LVGLUI_CMAKE, put cmake.exe on PATH, or install the ESP-IDF tools',
  ninja: 'set build.ninja or LVGLUI_NINJA, put ninja.exe on PATH, or install the ESP-IDF tools',
};

const COMMON_GCC_DIRS = [
  'C:/msys64/ucrt64/bin',
  'C:/msys64/mingw64/bin',
  'C:/msys64/mingw32/bin',
  'C:/mingw64/bin',
  'C:/w64devkit/bin',
  'D:/w64devkit/bin',
];

const COMMON_CLANG_DIRS = [
  'C:/Program Files/LLVM/bin',
  'C:/msys64/clang64/bin',
  'C:/llvm-mingw/bin',
  'D:/llvm-mingw/bin',
];

const COMMON_ZIG_DIRS = [
  'C:/zig',
  'D:/zig',
  'C:/Program Files/zig',
];

const COMMON_POSIX_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
];

const WINDOWS_HOST_TRIPLE_RE = /^(?:x86_64|i[3-6]86|amd64)[-_][^\s]*(?:mingw|w64|windows)/i;
const CROSS_TRIPLE_RE = /(?:xtensa|riscv|arm|aarch64|mips|esp|avr|msp430|linux|darwin|android|wasm)/i;
const POSIX_CROSS_TRIPLE_RE = /(?:xtensa|riscv|esp|avr|msp430|mingw|w64|android|wasm|none-eabi)/i;
const POSIX_CROSS_PATH_RE = /(?:esp-clang|xtensa|riscv|avr-|msp430|arm-none-eabi|android|mingw|w64)/i;

function hintsFor(platform) {
  if (platform === 'darwin') {
    return {
      compiler: 'run `xcode-select --install` (Clang) or install GCC/Zig via Homebrew',
      gcc: 'install GCC via Homebrew (`brew install gcc`) or set build.cc / LVGLUI_CC',
      clang: 'run `xcode-select --install` or set build.cc / LVGLUI_CC',
      zig: 'install Zig (`brew install zig`) or set build.cc / LVGLUI_CC',
      vcvars: 'MSVC is only supported on Windows',
      cmake: 'install CMake (`brew install cmake`) or set build.cmake / LVGLUI_CMAKE',
      ninja: 'install Ninja (`brew install ninja`) or set build.ninja / LVGLUI_NINJA',
    };
  }
  if (platform !== 'win32') {
    return {
      compiler: 'install GCC or Clang (e.g. `sudo apt install build-essential cmake ninja-build`)',
      gcc: 'install GCC (`sudo apt install build-essential`) or set build.cc / LVGLUI_CC',
      clang: 'install Clang (`sudo apt install clang`) or set build.cc / LVGLUI_CC',
      zig: 'install Zig and put zig on PATH, or set build.cc / LVGLUI_CC',
      vcvars: 'MSVC is only supported on Windows',
      cmake: 'install CMake (`sudo apt install cmake`) or set build.cmake / LVGLUI_CMAKE',
      ninja: 'install Ninja (`sudo apt install ninja-build`) or set build.ninja / LVGLUI_NINJA',
    };
  }
  return HINTS;
}

function joinForPlatform(platform, ...parts) {
  return platform === 'win32' ? path.join(...parts) : path.posix.join(...parts);
}

function dirnameForPlatform(platform, value) {
  return platform === 'win32' ? path.dirname(value) : path.posix.dirname(value);
}

function basenameForPlatform(platform, value) {
  return platform === 'win32' ? path.basename(value) : path.posix.basename(value);
}

function defaultRun(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAbsolutePath(value) {
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value);
}

// Explicit relative paths are relative to the project root; absolute paths are
// kept byte-for-byte so callers can pass forward-slash Windows paths.
function resolveAgainst(root, value) {
  return isAbsolutePath(value) ? value : path.resolve(root, value);
}

function safeExists(exists, target) {
  try {
    return Boolean(exists(target));
  } catch {
    return false;
  }
}

function safeRun(run, cmd, args) {
  try {
    return run(cmd, args) || null;
  } catch (e) {
    return { status: null, stdout: '', stderr: '', error: e };
  }
}

function runSucceeded(result) {
  if (!result || result.error) return false;
  return result.status === 0 || result.status === undefined;
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
}

function extractVersion(text) {
  const line = firstLine(text);
  const match = line.match(/(\d+\.\d+(?:\.\d+)?)/);
  return match ? match[1] : (line || null);
}

function compareVersionsDesc(a, b) {
  const left = String(a).split(/[._-]/);
  const right = String(b).split(/[._-]/);
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i += 1) {
    const l = left[i] ?? '0';
    const r = right[i] ?? '0';
    const ln = Number(l);
    const rn = Number(r);
    if (Number.isFinite(ln) && Number.isFinite(rn)) {
      if (ln !== rn) return rn - ln;
    } else {
      const order = r.localeCompare(l);
      if (order !== 0) return order;
    }
  }
  return 0;
}

function localToolchainsRoot(env, platform = process.platform) {
  return defaultToolchainsDir(platform, env);
}

function listLocalToolchainDirs(env, platform = process.platform) {
  const base = localToolchainsRoot(env, platform);
  if (!base) return [];
  try {
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, dir: joinForPlatform(platform, base, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function localToolchainsFingerprint(env, platform = process.platform) {
  const base = localToolchainsRoot(env, platform);
  if (!base) return '';
  const dirs = listLocalToolchainDirs(env, platform);
  if (dirs.length === 0) return '';
  return dirs.map(({ name, dir }) => {
    let mtime = 0;
    try { mtime = fs.statSync(dir).mtimeMs; } catch { /* ignore */ }
    return `${name}:${mtime}`;
  }).join('|');
}

function idfToolsRoots(root, env) {
  const roots = [];
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    const resolved = resolveAgainst(root, value.trim());
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  if (typeof env?.IDF_TOOLS_PATH === 'string' && env.IDF_TOOLS_PATH.trim() !== '') {
    // ESP-IDF's IDF_TOOLS_PATH is the parent of the tools directory
    // (e.g. E:/Espressif). Accept both shapes.
    const base = resolveAgainst(root, env.IDF_TOOLS_PATH.trim());
    push(base);
    push(path.join(base, 'tools'));
  }
  push('E:/Espressif/tools');
  const home = env?.USERPROFILE || env?.HOME || os.homedir();
  if (home) push(path.join(home, '.espressif', 'tools'));
  return roots;
}

function findAllOnPath(name, exists, run, env = {}, platform = process.platform) {
  if (platform !== 'win32') {
    const pathValue = typeof env?.PATH === 'string' ? env.PATH : '';
    const sep = pathListSeparator(platform);
    const found = [];
    for (const rawDir of pathValue.split(sep)) {
      const dir = rawDir.trim();
      if (!dir) continue;
      const candidate = path.posix.join(dir, name);
      if (safeExists(exists, candidate) && !found.includes(candidate)) {
        found.push(candidate);
      }
    }
    return found;
  }
  const result = safeRun(run, 'where.exe', [name]);
  if (!runSucceeded(result)) return [];
  const found = [];
  for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate && safeExists(exists, candidate) && !found.includes(candidate)) {
      found.push(candidate);
    }
  }
  return found;
}

function findOnPath(name, exists, run, env = {}, platform = process.platform) {
  return findAllOnPath(name, exists, run, env, platform)[0] ?? null;
}

function isWindowsHostTriple(triple) {
  const value = String(triple ?? '').trim();
  if (!value) return false;
  if (CROSS_TRIPLE_RE.test(value)) return false;
  return WINDOWS_HOST_TRIPLE_RE.test(value);
}

function isPosixHostTriple(triple, platform) {
  const value = String(triple ?? '').trim();
  if (!value) return false;
  if (POSIX_CROSS_TRIPLE_RE.test(value)) return false;
  if (platform === 'linux') return /linux/i.test(value);
  if (platform === 'darwin') return /darwin|apple/i.test(value);
  return true;
}

function detectCompilerKindFromPath(ccPath) {
  const base = path.basename(String(ccPath)).toLowerCase();
  if (/^zig(?:\.exe)?$/.test(base)) return 'zig';
  if (base.includes('clang')) return 'clang';
  if (base.includes('gcc') || /^cc(?:\.exe)?$/.test(base)) return 'gcc';
  return null;
}

function findSiblingAr(ccPath, kind, exists, platform = process.platform) {
  const dir = dirnameForPlatform(platform, ccPath);
  const candidates = platform === 'win32'
    ? (kind === 'clang'
      ? ['llvm-ar.exe', 'ar.exe', 'gcc-ar.exe']
      : ['ar.exe', 'gcc-ar.exe', 'x86_64-w64-mingw32-ar.exe', 'llvm-ar.exe'])
    : (kind === 'clang'
      ? ['llvm-ar', 'ar', 'gcc-ar']
      : ['ar', 'gcc-ar', 'llvm-ar']);
  for (const name of candidates) {
    const full = joinForPlatform(platform, dir, name);
    if (safeExists(exists, full)) return full;
  }
  return null;
}

function hasClangHostSysroot(ccPath, target, env, exists, injected) {
  // Only MinGW/GNU ABI Windows clang builds match our CMake flags and linker
  // model. Standalone official LLVM targeting MSVC (`x86_64-pc-windows-msvc`)
  // must be rejected so auto discovery falls back cleanly to MSVC.
  if (!/mingw|gnu/i.test(String(target ?? ''))) return false;

  const dir = path.dirname(ccPath);
  const prefix = path.dirname(dir);
  // Check common LLVM-MinGW / MSYS2 clang64 / bundled MinGW header locations.
  const headerCandidates = [
    path.join(prefix, 'include', 'stdio.h'),
    path.join(prefix, 'x86_64-w64-mingw32', 'include', 'stdio.h'),
    path.join(prefix, 'i686-w64-mingw32', 'include', 'stdio.h'),
  ];
  for (const header of headerCandidates) {
    if (safeExists(exists, header)) return true;
  }

  // Real runs can probe compilation of <windows.h> + <stdio.h> directly to catch
  // partial installs or stripped cross toolchains that have no host sysroot.
  if (!injected) {
    const probe = spawnSync(
      ccPath,
      ['-x', 'c', '-fsyntax-only', '-'],
      {
        input: '#include <windows.h>\n#include <stdio.h>\nint lvglui_probe(void){return 0;}\n',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      },
    );
    return !probe.error && probe.status === 0;
  }

  return false;
}

function validateGccCandidate(candidate, source, exists, run, platform = process.platform) {
  if (platform !== 'win32') {
    if (POSIX_CROSS_PATH_RE.test(candidate)) {
      return { ok: false, reason: `cross-compiler path rejected: ${candidate}` };
    }
    const machineRes = safeRun(run, candidate, ['-dumpmachine']);
    if (!runSucceeded(machineRes)) {
      return { ok: false, reason: `gcc -dumpmachine failed for ${candidate}` };
    }
    const target = firstLine(machineRes.stdout);
    if (!isPosixHostTriple(target, platform)) {
      return { ok: false, reason: `target ${JSON.stringify(target)} is not a ${platform} host (rejected cross-compiler)` };
    }
    const verRes = safeRun(run, candidate, ['--version']);
    const verText = String(verRes?.stdout ?? '');
    const kind = basenameForPlatform(platform, candidate) === 'cc' && /clang/i.test(verText)
      ? 'clang'
      : 'gcc';
    const version = runSucceeded(verRes) ? extractVersion(verText) : null;
    return {
      ok: true,
      kind,
      cc: candidate,
      ar: findSiblingAr(candidate, kind, exists, platform),
      version,
      target,
      source,
    };
  }
  if (/esp-clang|xtensa|riscv/i.test(candidate)) {
    return { ok: false, reason: `cross-compiler path rejected: ${candidate}` };
  }
  const machineRes = safeRun(run, candidate, ['-dumpmachine']);
  if (!runSucceeded(machineRes)) {
    return { ok: false, reason: `gcc -dumpmachine failed for ${candidate}` };
  }
  const target = firstLine(machineRes.stdout);
  if (!isWindowsHostTriple(target)) {
    return { ok: false, reason: `target ${JSON.stringify(target)} is not a Windows x86/x64 host (rejected cross-compiler)` };
  }
  const verRes = safeRun(run, candidate, ['--version']);
  const version = runSucceeded(verRes) ? extractVersion(verRes.stdout) : null;
  return {
    ok: true,
    kind: 'gcc',
    cc: candidate,
    ar: findSiblingAr(candidate, 'gcc', exists, platform),
    version,
    target,
    source,
  };
}

function validateClangCandidate(candidate, source, env, exists, run, injected, platform = process.platform) {
  if (platform !== 'win32') {
    if (POSIX_CROSS_PATH_RE.test(candidate)) {
      return { ok: false, reason: `cross-compiler path rejected: ${candidate}` };
    }
    const machineRes = safeRun(run, candidate, ['-dumpmachine']);
    if (!runSucceeded(machineRes)) {
      return { ok: false, reason: `clang -dumpmachine failed for ${candidate}` };
    }
    const target = firstLine(machineRes.stdout);
    if (!isPosixHostTriple(target, platform)) {
      return { ok: false, reason: `target ${JSON.stringify(target)} is not a ${platform} host (rejected cross-compiler)` };
    }
    const verRes = safeRun(run, candidate, ['--version']);
    const version = runSucceeded(verRes) ? extractVersion(verRes.stdout) : null;
    return {
      ok: true,
      kind: 'clang',
      cc: candidate,
      ar: findSiblingAr(candidate, 'clang', exists, platform),
      version,
      target,
      source,
    };
  }
  if (/esp-clang/i.test(candidate)) {
    return { ok: false, reason: `ESP-IDF esp-clang has no Windows host sysroot: ${candidate}` };
  }
  if (/xtensa|riscv/i.test(candidate)) {
    return { ok: false, reason: `cross-compiler path rejected: ${candidate}` };
  }
  const machineRes = safeRun(run, candidate, ['-dumpmachine']);
  if (!runSucceeded(machineRes)) {
    return { ok: false, reason: `clang -dumpmachine failed for ${candidate}` };
  }
  const target = firstLine(machineRes.stdout);
  if (!isWindowsHostTriple(target)) {
    return { ok: false, reason: `target ${JSON.stringify(target)} is not a Windows x86/x64 host` };
  }
  if (!/mingw|gnu/i.test(target)) {
    return { ok: false, reason: `target ${JSON.stringify(target)} is not a MinGW/GNU ABI Windows host (MSVC-target clang excluded)` };
  }
  if (!hasClangHostSysroot(candidate, target, env, exists, injected)) {
    return { ok: false, reason: `clang has no usable Windows host sysroot: ${candidate}` };
  }
  const verRes = safeRun(run, candidate, ['--version']);
  const version = runSucceeded(verRes) ? extractVersion(verRes.stdout) : null;
  return {
    ok: true,
    kind: 'clang',
    cc: candidate,
    ar: findSiblingAr(candidate, 'clang', exists, platform),
    version,
    target,
    source,
  };
}

function validateZigCandidate(candidate, source, run) {
  const verRes = safeRun(run, candidate, ['version']);
  if (!runSucceeded(verRes)) {
    return { ok: false, reason: `zig version failed for ${candidate}` };
  }
  const version = extractVersion(verRes.stdout);
  if (!version) {
    return { ok: false, reason: `zig version returned empty output for ${candidate}` };
  }
  return {
    ok: true,
    kind: 'zig',
    cc: candidate,
    ar: null,
    version,
    target: 'native',
    source,
  };
}

function validateExplicitCc(candidate, origin, requestedMode, env, exists, run, injected, platform = process.platform) {
  const detected = detectCompilerKindFromPath(candidate);
  const tryOrder = [];
  if (detected) tryOrder.push(detected);
  if (VALID_KINDS.has(requestedMode) && requestedMode !== 'msvc' && !tryOrder.includes(requestedMode)) {
    tryOrder.push(requestedMode);
  }
  if (tryOrder.length === 0) {
    // Unknown executable name: probe gcc/clang via -dumpmachine, then zig.
    const verRes = safeRun(run, candidate, ['--version']);
    const verText = firstLine(verRes?.stdout ?? '').toLowerCase();
    if (verText.includes('clang')) tryOrder.push('clang');
    else if (verText.includes('gcc') || verText.includes('mingw')) tryOrder.push('gcc');
    else tryOrder.push('gcc', 'clang', 'zig');
  }

  let lastReason = `cannot identify compiler ${candidate}`;
  for (const kind of tryOrder) {
    let check;
    if (kind === 'gcc') check = validateGccCandidate(candidate, origin, exists, run, platform);
    else if (kind === 'clang') check = validateClangCandidate(candidate, origin, env, exists, run, injected, platform);
    else check = validateZigCandidate(candidate, origin, run);
    if (check.ok) {
      if (VALID_KINDS.has(requestedMode) && requestedMode !== 'msvc' && check.kind !== requestedMode) {
        return {
          ok: false,
          reason: `configured compiler ${JSON.stringify(candidate)} is ${check.kind}, which conflicts with toolchain=${requestedMode}`,
        };
      }
      return check;
    }
    lastReason = check.reason;
  }
  return { ok: false, reason: lastReason };
}

function findGccAuto(env, exists, run, platform = process.platform) {
  const seen = new Set();
  const tryCandidate = (candidate, source) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key) || !safeExists(exists, candidate)) return null;
    seen.add(key);
    const check = validateGccCandidate(candidate, source, exists, run, platform);
    return check.ok ? check : null;
  };

  // 1. local toolchains dir
  for (const { dir } of listLocalToolchainDirs(env, platform)) {
    const exes = platform === 'win32' ? ['gcc.exe', 'x86_64-w64-mingw32-gcc.exe'] : ['gcc'];
    for (const exe of exes) {
      const hit = tryCandidate(joinForPlatform(platform, dir, 'bin', exe), 'local-toolchain');
      if (hit) return hit;
    }
  }

  // 2. PATH
  const pathNames = platform === 'win32' ? ['gcc', 'x86_64-w64-mingw32-gcc'] : ['gcc', 'cc'];
  for (const exe of pathNames) {
    for (const candidate of findAllOnPath(exe, exists, run, env, platform)) {
      const hit = tryCandidate(candidate, 'path');
      if (hit) return hit;
    }
  }

  // 3. Common install directories
  if (platform === 'win32') {
    for (const dir of COMMON_GCC_DIRS) {
      for (const exe of ['gcc.exe', 'x86_64-w64-mingw32-gcc.exe']) {
        const hit = tryCandidate(path.join(dir, exe), 'common');
        if (hit) return hit;
      }
    }
  } else {
    for (const dir of COMMON_POSIX_DIRS) {
      for (const exe of ['gcc', 'cc']) {
        const hit = tryCandidate(path.posix.join(dir, exe), 'common');
        if (hit) return hit;
      }
    }
  }
  return null;
}

function findClangAuto(env, exists, run, injected, platform = process.platform) {
  const seen = new Set();
  const tryCandidate = (candidate, source) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key) || !safeExists(exists, candidate)) return null;
    seen.add(key);
    const check = validateClangCandidate(candidate, source, env, exists, run, injected, platform);
    return check.ok ? check : null;
  };

  // 1. local toolchains dir
  for (const { dir } of listLocalToolchainDirs(env, platform)) {
    const exe = platform === 'win32' ? 'clang.exe' : 'clang';
    const hit = tryCandidate(joinForPlatform(platform, dir, 'bin', exe), 'local-toolchain');
    if (hit) return hit;
  }

  // 2. PATH
  for (const candidate of findAllOnPath('clang', exists, run, env, platform)) {
    const hit = tryCandidate(candidate, 'path');
    if (hit) return hit;
  }

  // 3. Common host Clang directories
  const dirs = platform === 'win32' ? COMMON_CLANG_DIRS : COMMON_POSIX_DIRS;
  const exe = platform === 'win32' ? 'clang.exe' : 'clang';
  for (const dir of dirs) {
    const hit = tryCandidate(joinForPlatform(platform, dir, exe), 'common');
    if (hit) return hit;
  }
  return null;
}

function findZigAuto(env, exists, run, platform = process.platform) {
  const seen = new Set();
  const tryCandidate = (candidate, source) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key) || !safeExists(exists, candidate)) return null;
    seen.add(key);
    const check = validateZigCandidate(candidate, source, run);
    return check.ok ? check : null;
  };

  // 1. local toolchains dir
  const exe = platform === 'win32' ? 'zig.exe' : 'zig';
  for (const { dir } of listLocalToolchainDirs(env, platform)) {
    for (const rel of [[exe], ['bin', exe]]) {
      const hit = tryCandidate(joinForPlatform(platform, dir, ...rel), 'local-toolchain');
      if (hit) return hit;
    }
  }

  // 2. PATH
  for (const candidate of findAllOnPath('zig', exists, run, env, platform)) {
    const hit = tryCandidate(candidate, 'path');
    if (hit) return hit;
  }

  // 3. Common Zig install directories
  const dirs = platform === 'win32' ? COMMON_ZIG_DIRS : COMMON_POSIX_DIRS;
  for (const dir of dirs) {
    const hit = tryCandidate(joinForPlatform(platform, dir, exe), 'common');
    if (hit) return hit;
  }
  return null;
}

function findVcvarsAuto(env, exists, run) {
  const vcInstall = typeof env?.VCINSTALLDIR === 'string' ? env.VCINSTALLDIR.trim() : '';
  if (vcInstall) {
    const candidate = path.join(vcInstall, 'Auxiliary', 'Build', 'vcvars64.bat');
    if (safeExists(exists, candidate)) return { path: candidate, source: 'vcinstall' };
  }

  // Prefer the x86 Program Files view, but fall back to ProgramFiles when that
  // view exists yet has no vswhere.exe installed.
  const programFilesCandidates = [];
  for (const value of [env?.['ProgramFiles(x86)'], env?.ProgramFiles]) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    const resolved = value.trim();
    if (!programFilesCandidates.includes(resolved)) programFilesCandidates.push(resolved);
  }

  for (const programFiles of programFilesCandidates) {
    const vswhere = path.join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    if (!safeExists(exists, vswhere)) continue;

    const result = safeRun(run, vswhere, VSWHERE_ARGS);
    if (!runSucceeded(result)) continue;
    const installation = firstLine(result.stdout);
    if (!installation) continue;

    const candidate = path.join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
    if (safeExists(exists, candidate)) return { path: candidate, source: 'vswhere' };
  }
  return null;
}

// `<toolsRoot>/cmake/<version>/bin/cmake[.exe]` or `<toolsRoot>/ninja/<version>/ninja[.exe]`,
// newest version first. Unreadable roots are skipped.
function findInIdfTools(name, roots, exists, platform = process.platform) {
  const tail = platform === 'win32'
    ? (name === 'cmake' ? ['bin', 'cmake.exe'] : ['ninja.exe'])
    : (name === 'cmake' ? ['bin', 'cmake'] : ['ninja']);
  for (const toolsRoot of roots) {
    const base = joinForPlatform(platform, toolsRoot, name);
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    const versions = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareVersionsDesc);
    for (const version of versions) {
      const candidate = joinForPlatform(platform, base, version, ...tail);
      if (safeExists(exists, candidate)) return candidate;
    }
  }
  return null;
}

function findBuildToolInDir(dir, name, exists, platform = process.platform) {
  if (typeof dir !== 'string' || dir.trim() === '') return null;
  const exe = platform === 'win32' ? `${name}.exe` : name;
  for (const rel of [['bin', exe], [exe]]) {
    const candidate = joinForPlatform(platform, dir, ...rel);
    if (safeExists(exists, candidate)) return candidate;
  }
  return null;
}

function findBuildToolAuto(item, { root, env, exists, run, preferIdf, platform = process.platform, compilerPath = null }) {
  const roots = idfToolsRoots(root, env);
  const tryCompilerAndLocalDirs = () => {
    if (typeof compilerPath === 'string' && compilerPath.trim() !== '') {
      const exe = platform === 'win32' ? `${item}.exe` : item;
      const sibling = joinForPlatform(platform, dirnameForPlatform(platform, compilerPath), exe);
      if (safeExists(exists, sibling)) return { path: sibling, source: 'local-toolchain' };
    }
    for (const { dir } of listLocalToolchainDirs(env, platform)) {
      const hit = findBuildToolInDir(dir, item, exists, platform);
      if (hit) return { path: hit, source: 'local-toolchain' };
    }
    return null;
  };
  if (platform !== 'win32') {
    const onPath = findOnPath(item, exists, run, env, platform);
    if (onPath) return { path: onPath, source: 'path' };
    for (const dir of COMMON_POSIX_DIRS) {
      const candidate = path.posix.join(dir, item);
      if (safeExists(exists, candidate)) return { path: candidate, source: 'common' };
    }
    const fromIdf = findInIdfTools(item, roots, exists, platform);
    if (fromIdf) return { path: fromIdf, source: 'idf-tools' };
    return tryCompilerAndLocalDirs();
  }
  const idfFirst = preferIdf === true
    || (typeof env?.IDF_TOOLS_PATH === 'string' && env.IDF_TOOLS_PATH.trim() !== '');
  let fromIdf = idfFirst ? findInIdfTools(item, roots, exists, platform) : null;
  if (fromIdf) return { path: fromIdf, source: 'idf-tools' };
  const onPath = findOnPath(item, exists, run, env, platform);
  if (onPath) return { path: onPath, source: 'path' };
  if (!idfFirst) fromIdf = findInIdfTools(item, roots, exists, platform);
  if (fromIdf) return { path: fromIdf, source: 'idf-tools' };
  return tryCompilerAndLocalDirs();
}

function normalizedCachePath(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function configuredPath(root, build, item, env, envKey) {
  const fromEnv = typeof env[envKey] === 'string' ? env[envKey].trim() : '';
  if (fromEnv !== '') return normalizedCachePath(resolveAgainst(root, fromEnv));
  const configured = typeof build[item] === 'string' ? build[item].trim() : '';
  if (configured !== '') return normalizedCachePath(resolveAgainst(root, configured));
  return '';
}

function toolchainCacheKey({ root, build, env, platform = process.platform }) {
  const envToolchain = typeof env[ENV_KEYS.toolchain] === 'string' ? env[ENV_KEYS.toolchain].trim().toLowerCase() : '';
  const cfgToolchain = typeof build.toolchain === 'string' ? build.toolchain.trim().toLowerCase() : '';
  const normalizeOptional = (val) => (typeof val === 'string' && val.trim() !== ''
    ? normalizedCachePath(resolveAgainst(root, val.trim()))
    : '');

  const inputs = {
    version: TOOLCHAIN_CACHE_VERSION,
    config: {
      toolchain: cfgToolchain,
      cc: normalizeOptional(build.cc),
      vcvars: normalizeOptional(build.vcvars),
      cmake: normalizeOptional(build.cmake),
      ninja: normalizeOptional(build.ninja),
    },
    env: {
      LVGLUI_TOOLCHAIN: envToolchain,
      LVGLUI_CC: normalizeOptional(env[ENV_KEYS.cc]),
      LVGLUI_VCVARS: configuredPath(root, build, 'vcvars', env, ENV_KEYS.vcvars),
      LVGLUI_CMAKE: configuredPath(root, build, 'cmake', env, ENV_KEYS.cmake),
      LVGLUI_NINJA: configuredPath(root, build, 'ninja', env, ENV_KEYS.ninja),
      IDF_TOOLS_PATH: typeof env.IDF_TOOLS_PATH === 'string' ? env.IDF_TOOLS_PATH : '',
      VSINSTALLDIR: typeof env.VSINSTALLDIR === 'string' ? env.VSINSTALLDIR : '',
      VCINSTALLDIR: typeof env.VCINSTALLDIR === 'string' ? env.VCINSTALLDIR : '',
      'ProgramFiles(x86)': typeof env['ProgramFiles(x86)'] === 'string' ? env['ProgramFiles(x86)'] : '',
      ProgramFiles: typeof env.ProgramFiles === 'string' ? env.ProgramFiles : '',
      LOCALAPPDATA: typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA : '',
      localToolchains: localToolchainsFingerprint(env, platform),
      USERPROFILE: typeof env.USERPROFILE === 'string' ? env.USERPROFILE : '',
      HOME: typeof env.HOME === 'string' ? env.HOME : '',
      PATH: createHash('sha256').update(typeof env.PATH === 'string' ? env.PATH : '').digest('hex'),
    },
    arch: process.arch,
    platform,
  };
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

function cachePathsValid(entry) {
  if (!isPlainObject(entry) || !VALID_KINDS.has(entry.kind)) return false;
  const required = entry.kind === 'msvc'
    ? [entry.vcvars, entry.cmake, entry.ninja]
    : [entry.cc, entry.cmake, entry.ninja];
  for (const value of required) {
    if (typeof value !== 'string' || value === '') return false;
    try {
      if (!fs.existsSync(value)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function normalizeCachedResult(data) {
  if (!isPlainObject(data) || data.version !== TOOLCHAIN_CACHE_VERSION) return null;
  if (data.ok !== true || !cachePathsValid(data)) return null;
  return {
    ok: true,
    kind: data.kind,
    cc: typeof data.cc === 'string' ? data.cc : null,
    ar: typeof data.ar === 'string' ? data.ar : null,
    vcvars: data.kind === 'msvc' ? data.vcvars : '',
    cmake: data.cmake,
    ninja: data.ninja,
    version: typeof data.versionText === 'string' ? data.versionText : null,
    target: typeof data.target === 'string' ? data.target : null,
    source: typeof data.source === 'string' ? data.source : 'mixed',
    problems: Array.isArray(data.problems) ? data.problems.filter((p) => typeof p === 'string') : [],
  };
}

function cloneResult(result) {
  return {
    ok: result.ok === true,
    kind: result.kind ?? null,
    cc: result.cc ?? null,
    ar: result.ar ?? null,
    vcvars: result.vcvars ?? null,
    cmake: result.cmake ?? null,
    ninja: result.ninja ?? null,
    version: result.version ?? null,
    target: result.target ?? null,
    source: result.source,
    problems: Array.isArray(result.problems) ? [...result.problems] : [],
  };
}

function toolchainCacheFile(cacheDir, key) {
  return path.join(cacheDir, `toolchain-${key}.json`);
}

function readToolchainCache(cacheDir, key) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(toolchainCacheFile(cacheDir, key), 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(data) || data.key !== key) return null;
  return normalizeCachedResult(data);
}

function writeToolchainCache(cacheDir, key, result) {
  const file = toolchainCacheFile(cacheDir, key);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({
      version: TOOLCHAIN_CACHE_VERSION,
      key,
      ok: true,
      kind: result.kind,
      cc: result.cc,
      ar: result.ar,
      vcvars: result.vcvars,
      cmake: result.cmake,
      ninja: result.ninja,
      versionText: result.version,
      target: result.target,
      source: result.source,
      problems: [],
      savedAt: new Date().toISOString(),
    })}\n`);
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
  }
}

function resolveMode(build, env) {
  const envRaw = typeof env[ENV_KEYS.toolchain] === 'string' ? env[ENV_KEYS.toolchain].trim() : '';
  const cfgRaw = typeof build.toolchain === 'string' ? build.toolchain.trim() : '';
  const hasExplicitVcvars = (typeof build.vcvars === 'string' && build.vcvars.trim() !== '')
    || (typeof env[ENV_KEYS.vcvars] === 'string' && env[ENV_KEYS.vcvars].trim() !== '');

  if (envRaw !== '') {
    return { mode: envRaw.toLowerCase(), explicit: true };
  }
  if (cfgRaw !== '' && cfgRaw.toLowerCase() !== 'auto') {
    return { mode: cfgRaw.toLowerCase(), explicit: true };
  }
  // Legacy compatibility: projects specifying vcvars without an explicit
  // toolchain mode continue to resolve as MSVC.
  if (hasExplicitVcvars) {
    return { mode: 'msvc', explicit: false };
  }
  return { mode: 'auto', explicit: false };
}

function resolveExplicitPath(root, build, env, item, envKey) {
  const envVal = typeof env[envKey] === 'string' ? env[envKey].trim() : '';
  if (envVal !== '') return { value: resolveAgainst(root, envVal), origin: 'env' };
  const cfgVal = typeof build[item] === 'string' ? build[item].trim() : '';
  if (cfgVal !== '') return { value: resolveAgainst(root, cfgVal), origin: 'config' };
  return null;
}

/**
 * Discover a Windows C compiler (MinGW-w64 GCC, Clang, `zig cc`, or MSVC
 * vcvars64.bat), plus cmake.exe and ninja.exe.
 *
 * @param {object} options
 * @param {string} options.root project root used for relative paths
 * @param {object} [options.config] normalized lvglui.json (uses `config.build`)
 * @param {object} [options.idf] accepted for call-site symmetry
 * @param {object} [options.env] usually `process.env`
 * @param {(file: string) => boolean} [options.exists]
 * @param {(cmd: string, args: string[]) => object} [options.run] spawnSync-shaped
 * @returns {{ok: boolean, kind: 'gcc'|'clang'|'zig'|'msvc'|null,
 *   cc: string|null, ar: string|null, vcvars: string|null,
 *   cmake: string|null, ninja: string|null, version: string|null,
 *   target: string|null, source: string, problems: string[]}}
 */
export function findToolchain(options = {}) {
  const root = path.resolve(options.root ?? '.');
  const config = isPlainObject(options.config) ? options.config : {};
  const build = isPlainObject(config.build) ? config.build : {};
  const env = isPlainObject(options.env) ? options.env : {};
  const exists = typeof options.exists === 'function' ? options.exists : fs.existsSync;
  const run = typeof options.run === 'function' ? options.run : defaultRun;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const hints = hintsFor(platform);

  // Test doubles (injected exists/run) bypass the cache so mocked lookups stay
  // deterministic. LVGLUI_NO_CACHE=1 disables memory and disk caches entirely.
  const injected = typeof options.exists === 'function' || typeof options.run === 'function';
  const useCache = !injected && options.cache !== false && !cacheDisabled(env);
  const cacheDir = typeof options.cacheDir === 'string' && options.cacheDir !== ''
    ? path.resolve(options.cacheDir)
    : cacheDirectory(env);
  let cacheKey = null;
  if (useCache) {
    cacheKey = toolchainCacheKey({ root, build, env, platform });
    const fromMemory = memoryCache.get(cacheKey);
    if (fromMemory) {
      if (cachePathsValid(fromMemory)) return cloneResult(fromMemory);
      memoryCache.delete(cacheKey);
    }
    const fromDisk = readToolchainCache(cacheDir, cacheKey);
    if (fromDisk) {
      memoryCache.set(cacheKey, fromDisk);
      return cloneResult(fromDisk);
    }
  }

  const found = { cmake: null, ninja: null };
  const origins = { compiler: null, cmake: null, ninja: null };
  const problems = [];
  let kind = null;
  let cc = null;
  let ar = null;
  let vcvars = null;
  let version = null;
  let target = null;

  try {
    const { mode } = resolveMode(build, env);
    if (!VALID_MODES.has(mode)) {
      problems.push(`toolchain: unsupported mode ${JSON.stringify(mode)} (expected auto, gcc, clang, zig, or msvc)`);
    } else {
      // 1. Resolve compiler backend.
      const envCcRaw = typeof env[ENV_KEYS.cc] === 'string' ? env[ENV_KEYS.cc].trim() : '';
      const cfgCcRaw = typeof build.cc === 'string' ? build.cc.trim() : '';
      const explicitCc = envCcRaw !== ''
        ? { value: resolveAgainst(root, envCcRaw), origin: 'env' }
        : (cfgCcRaw !== '' ? { value: resolveAgainst(root, cfgCcRaw), origin: 'config' } : null);
      const explicitVcvars = resolveExplicitPath(root, build, env, 'vcvars', ENV_KEYS.vcvars);

      if (mode === 'msvc') {
        if (platform !== 'win32') {
          problems.push(`vcvars: ${hints.vcvars}`);
        } else if (explicitVcvars) {
          if (safeExists(exists, explicitVcvars.value)) {
            kind = 'msvc';
            vcvars = explicitVcvars.value;
            origins.compiler = explicitVcvars.origin;
          } else {
            const label = explicitVcvars.origin === 'config'
              ? `configured path ${JSON.stringify(explicitVcvars.value)} does not exist (explicit paths are never replaced by discovery)`
              : `${ENV_KEYS.vcvars} points to ${JSON.stringify(explicitVcvars.value)}, which does not exist`;
            problems.push(`vcvars: ${label}`);
          }
        } else {
          const auto = findVcvarsAuto(env, exists, run);
          if (auto) {
            kind = 'msvc';
            vcvars = auto.path;
            origins.compiler = auto.source;
          } else {
            problems.push(`vcvars: not found (${hints.vcvars})`);
          }
        }
      } else if (explicitCc) {
        if (!safeExists(exists, explicitCc.value)) {
          const envOrCfg = explicitCc.origin === 'env'
            ? `${ENV_KEYS.cc} points to ${JSON.stringify(explicitCc.value)}, which does not exist`
            : `configured path ${JSON.stringify(explicitCc.value)} does not exist (explicit paths are never replaced by discovery)`;
          problems.push(`cc: ${envOrCfg}`);
        } else {
          const checked = validateExplicitCc(explicitCc.value, explicitCc.origin, mode, env, exists, run, injected, platform);
          if (checked.ok) {
            kind = checked.kind;
            cc = checked.cc;
            ar = checked.ar;
            vcvars = '';
            version = checked.version;
            target = checked.target;
            origins.compiler = checked.source;
          } else {
            problems.push(`cc: ${checked.reason}`);
          }
        }
      } else if (mode === 'gcc') {
        const hit = findGccAuto(env, exists, run, platform);
        if (hit) {
          kind = hit.kind;
          cc = hit.cc;
          ar = hit.ar;
          vcvars = '';
          version = hit.version;
          target = hit.target;
          origins.compiler = hit.source;
        } else {
          problems.push(`gcc: not found (${hints.gcc})`);
        }
      } else if (mode === 'clang') {
        const hit = findClangAuto(env, exists, run, injected, platform);
        if (hit) {
          kind = 'clang';
          cc = hit.cc;
          ar = hit.ar;
          vcvars = '';
          version = hit.version;
          target = hit.target;
          origins.compiler = hit.source;
        } else {
          problems.push(`clang: not found (${hints.clang})`);
        }
      } else if (mode === 'zig') {
        const hit = findZigAuto(env, exists, run, platform);
        if (hit) {
          kind = 'zig';
          cc = hit.cc;
          ar = hit.ar;
          vcvars = '';
          version = hit.version;
          target = hit.target;
          origins.compiler = hit.source;
        } else {
          problems.push(`zig: not found (${hints.zig})`);
        }
      } else {
        // mode === 'auto': gcc -> clang -> zig (-> msvc on Windows only)
        const hit = findGccAuto(env, exists, run, platform)
          || findClangAuto(env, exists, run, injected, platform)
          || findZigAuto(env, exists, run, platform);
        if (hit) {
          kind = hit.kind;
          cc = hit.cc;
          ar = hit.ar;
          vcvars = '';
          version = hit.version;
          target = hit.target;
          origins.compiler = hit.source;
        } else if (platform === 'win32') {
          const msvc = findVcvarsAuto(env, exists, run);
          if (msvc) {
            kind = 'msvc';
            vcvars = msvc.path;
            origins.compiler = msvc.source;
          } else {
            problems.push(`compiler: not found (${hints.compiler})`);
          }
        } else {
          problems.push(`compiler: not found (${hints.compiler})`);
        }
      }
    }

    // 2. Resolve cmake and ninja: explicit config -> env -> auto discovery.
    const preferIdf = !injected;
    for (const item of ['cmake', 'ninja']) {
      const explicit = resolveExplicitPath(root, build, env, item, ENV_KEYS[item]);
      if (explicit) {
        if (safeExists(exists, explicit.value)) {
          found[item] = explicit.value;
          origins[item] = explicit.origin;
        } else {
          const label = explicit.origin === 'config'
            ? `configured path ${JSON.stringify(explicit.value)} does not exist (explicit paths are never replaced by discovery)`
            : `${ENV_KEYS[item]} points to ${JSON.stringify(explicit.value)}, which does not exist`;
          problems.push(`${item}: ${label}`);
        }
        continue;
      }
      const auto = findBuildToolAuto(item, { root, env, exists, run, preferIdf, platform, compilerPath: cc });
      if (auto) {
        found[item] = auto.path;
        origins[item] = auto.source;
      } else {
        problems.push(`${item}: not found (${hints[item]})`);
      }
    }
  } catch (e) {
    problems.push(`toolchain discovery failed: ${e.message}`);
  }

  const compilerOk = kind !== null && (kind === 'msvc' ? vcvars !== null : cc !== null);
  const allFound = compilerOk && found.cmake !== null && found.ninja !== null;
  const distinct = new Set([origins.compiler, origins.cmake, origins.ninja]);
  const source = allFound && distinct.size === 1 ? origins.compiler : 'mixed';

  const result = {
    ok: problems.length === 0 && allFound,
    kind,
    cc,
    ar,
    vcvars,
    cmake: found.cmake,
    ninja: found.ninja,
    version,
    target,
    source,
    problems,
  };
  if (useCache && result.ok && cacheKey !== null) {
    const cached = cloneResult(result);
    memoryCache.set(cacheKey, cached);
    writeToolchainCache(cacheDir, cacheKey, cached);
  }
  return result;
}
