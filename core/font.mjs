// `font`: project-local Noto Sans SC subset generation.
//
// The tool ships one OFL font (assets/fonts/NotoSansSC-Regular.ttf). A project
// opts in with `font add`; only the characters used by its UI are converted to
// a C font, and the same C file is compiled into both preview and firmware.
// `font off` removes the generated artifacts and the theme hook.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { DEFAULT_OVERRIDES } from './kconfig.mjs';
import { writeConfig } from './config.mjs';
import {
  findCMakeKeyword,
  findFunctionBody,
  scanCIncludes,
  stripCComments,
  stripCMakeComments,
} from './cscan.mjs';

export const FONT_PRESET = 'noto-sans-sc';
export const BUNDLED_FONT = 'assets/fonts/NotoSansSC-Regular.ttf';
export const COMMON_FONT = 'assets/fonts/common-gb2312-level1.txt';
export const FONT_SIZE_MIN = 8;
export const FONT_SIZE_MAX = 64;
export const FONT_DYNAMICS = ['labels', 'common', 'freetype'];
const FONT_DIR = 'fonts';
const HEADER_NAME = 'ui_font.h';
const MAX_SYMBOLS = 20000;

const INCLUDE_BEGIN = '/* lvglui:font-include:begin */';
const INCLUDE_END = '/* lvglui:font-include:end */';
const BLOCK_BEGIN = '/* lvglui:font:begin */';
const BLOCK_END = '/* lvglui:font:end */';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function asciiChars() {
  const chars = [];
  for (let code = 0x20; code <= 0x7e; code++) chars.push(String.fromCharCode(code));
  return chars;
}

/**
 * Read the bundled GB2312 level-1 character set (3755 common Hanzi). The
 * file is plain text; whitespace is only layout. Keeping the list as data
 * makes the generated font deterministic and lets users inspect it.
 *
 * @param {string} toolDir tool checkout root
 * @returns {string[]}
 */
export function readCommonCharacters(toolDir) {
  const file = path.join(toolDir, COMMON_FONT);
  if (!fs.existsSync(file)) throw new Error(`常用字库不存在: ${file}`);
  const source = fs.readFileSync(file, 'utf8');
  const chars = [];
  const seen = new Set();
  for (const ch of source) {
    const cp = ch.codePointAt(0);
    if (cp < 0x4e00 || cp > 0x9fff || seen.has(ch)) continue;
    seen.add(ch);
    chars.push(ch);
  }
  return chars.sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
}

// Decode the handful of C escapes that matter for labels. Unknown escapes keep
// the escaped character, which is the closest readable approximation.
function decodeCString(value) {
  return value.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[0-7]{1,3}|.)/g, (_, esc) => {
    if (esc[0] === 'x' || esc[0] === 'u') {
      if (esc[0] === 'x' && esc.length === 3) return String.fromCharCode(parseInt(esc.slice(1), 16));
      if (esc[0] === 'u' && esc.length === 5) return String.fromCharCode(parseInt(esc.slice(1), 16));
    }
    if (/^[0-7]{1,3}$/.test(esc)) return String.fromCharCode(parseInt(esc, 8));
    switch (esc) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      default: return esc;
    }
  });
}

function walkCFiles(dir, out, depth = 0) {
  if (depth > 8 || !fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'build' || entry.name === '.git') continue;
      walkCFiles(full, out, depth + 1);
    } else if (entry.isFile() && /\.(c|h)$/i.test(entry.name)) {
      out.push(full);
    }
  }
}

// Extract the raw contents of double-quoted string literals from C source that
// already had comments stripped. Character literals ('a', '\'', '"', '\\') are
// skipped as a unit: a quote inside `'"'` must never pair with the next string.
function extractCStringLiterals(source) {
  const literals = [];
  const text = String(source ?? '');
  const len = text.length;
  let i = 0;
  while (i < len) {
    const ch = text[i];
    if (ch === "'") {
      i += 1;
      while (i < len) {
        const c = text[i];
        if (c === '\\' && i + 1 < len) {
          const next = text[i + 1];
          if (next === '\r' && text[i + 2] === '\n') i += 3;
          else i += 2;
          continue;
        }
        if (c === '\n' || c === '\r') {
          i += 1;
          break;
        }
        i += 1;
        if (c === "'") break;
      }
      continue;
    }
    if (ch === '"') {
      i += 1;
      let raw = '';
      while (i < len) {
        const c = text[i];
        if (c === '\\' && i + 1 < len) {
          const next = text[i + 1];
          if (next === '\r' && text[i + 2] === '\n') { i += 3; continue; }
          if (next === '\n' || next === '\r') { i += 2; continue; }
          raw += `\\${next}`;
          i += 2;
          continue;
        }
        if (c === '\n' || c === '\r') {
          i += 1;
          break;
        }
        i += 1;
        if (c === '"') break;
        raw += c;
      }
      literals.push(raw);
      continue;
    }
    i += 1;
  }
  return literals;
}

/**
 * Collect the characters that appear in C string literals under the UI dir.
 * C comments (`//` and `/* ... *\/`) are stripped first so stray quotes or
 * commented-out text cannot desynchronize string scanning.
 *
 * @param {string} uiDir absolute UI source directory
 * @returns {{chars:string[], files:string[], warnings:string[]}}
 */
export function collectUiCharacters(uiDir) {
  const files = [];
  const chars = new Set();
  const warnings = [];
  walkCFiles(uiDir, files);
  for (const file of files) {
    let source;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch (e) {
      warnings.push(`cannot read ${file}: ${e.message}`);
      continue;
    }
    const stripped = stripCComments(source);
    for (const literal of extractCStringLiterals(stripped)) {
      for (const ch of decodeCString(literal)) {
        const cp = ch.codePointAt(0);
        if (cp === undefined || cp < 0x20 || cp === 0x7f) continue;
        chars.add(ch);
      }
    }
  }
  const ordered = [...chars].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  return { chars: ordered, files, warnings };
}

function parseCodepoints(file) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    return new Set();
  }
  const set = new Set();
  for (const match of source.matchAll(/\/\*\s*U\+([0-9A-Fa-f]{1,6})\b/g)) {
    set.add(parseInt(match[1], 16));
  }
  return set;
}

/**
 * Apply the tool's deterministic preview overrides, with the CJK built-in
 * fonts only when the project explicitly selects the legacy `cjk` mode.
 * This is deliberately shared by the sdkconfig path and the fallback copy so
 * both paths produce the same lv_conf.h semantics.
 *
 * @param {object|null} config normalized project config
 * @returns {Record<string,string>}
 */
export function previewOverrides(config) {
  const overrides = { ...DEFAULT_OVERRIDES };
  const mode = config?.font?.mode;
  if (mode !== 'cjk') {
    delete overrides.LV_FONT_SOURCE_HAN_SANS_SC_14_CJK;
    delete overrides.LV_FONT_SOURCE_HAN_SANS_SC_16_CJK;
  }
  if (mode === 'freetype') {
    overrides.LV_USE_FREETYPE = '1';
    overrides.LV_FREETYPE_USE_LVGL_PORT = '0';
  }
  return overrides;
}

function defaultRun(args, { cwd }) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? result.error.message : ''),
  };
}

function lvFontConvPath(toolDir) {
  return path.join(toolDir, 'node_modules', 'lv_font_conv', 'lv_font_conv.js');
}

function stripFontMarkers(source) {
  return source
    .replace(/\/\* lvglui:font-include:begin \*\/[\s\S]*?\/\* lvglui:font-include:end \*\/\n?/g, '')
    .replace(/\/\* lvglui:font:begin \*\/[\s\S]*?\/\* lvglui:font:end \*\/\n?/g, '');
}

function patchTheme(source, symbol) {
  let out = stripFontMarkers(source);
  const body = findFunctionBody(out, 'ui_theme_init');
  if (!body) return { ok: false, text: source, reason: '找不到 void ui_theme_init(lv_obj_t *root) 函数' };

  const call = symbol === '' ? 'lvglui_apply_font(root);' : `lv_obj_set_style_text_font(root, &${symbol}, 0);`;
  const block = `\n    ${BLOCK_BEGIN}\n    ${call}\n    ${BLOCK_END}\n`;
  out = `${out.slice(0, body.close)}${block}${out.slice(body.close)}`;

  const include = `${INCLUDE_BEGIN}\n#include "ui_font.h"\n${INCLUDE_END}\n`;
  const firstInclude = scanCIncludes(out)[0] ?? null;
  if (firstInclude) {
    const newline = out.indexOf('\n', firstInclude.index);
    const at = newline === -1 ? out.length : newline + 1;
    out = `${out.slice(0, at)}${include}${out.slice(at)}`;
  } else {
    out = `${include}${out}`;
  }
  return { ok: true, text: out, reason: '' };
}

// Keywords that end the SRCS argument segment of idf_component_register().
const CMAKE_SRCS_BOUNDARY = new Set([
  'INCLUDE_DIRS', 'PRIV_INCLUDE_DIRS', 'REQUIRES', 'PRIV_REQUIRES', 'EMBED_FILES',
]);

function lineIndentAt(source, index) {
  const start = source.lastIndexOf('\n', index - 1) + 1;
  const match = /^[ \t]*/.exec(source.slice(start, index));
  return match ? match[0] : '';
}

// Insert `relFile` into the SRCS segment of idf_component_register().
//
// The old fallback inserted before the last ')' of the whole file, which put
// the source after `REQUIRES lvgl` and made CMake treat it as a requirement
// name. Walk the SRCS segment on a comment-stripped view (1:1 offset aligned
// with `source`) instead: insert after the last quoted entry, and stop at the
// next keyword or the closing parenthesis. When no safe SRCS block exists,
// refuse to write rather than guess.
function patchCMake(source, relFile) {
  if (findCMakeKeyword(source, 'SRC_DIRS')) return { ok: true, changed: false, text: source, reason: 'SRC_DIRS' };
  const clean = stripCMakeComments(source, { keepStrings: true });
  if (clean.includes(`"${relFile}"`)) return { ok: true, changed: false, text: source, reason: 'present' };

  const keyword = findCMakeKeyword(source, 'SRCS');
  if (!keyword) {
    return {
      ok: false,
      changed: false,
      text: source,
      reason: 'no SRCS',
      problem: 'CMakeLists.txt 里没有 SRCS 参数段，无法安全加入字体源文件',
    };
  }

  let i = keyword.index + keyword[0].length;
  let last = null;
  while (i < clean.length) {
    const ch = clean[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ')') break;
    if (ch === '"') {
      let end = i + 1;
      while (end < clean.length && clean[end] !== '"') {
        if (clean[end] === '\\' && end + 1 < clean.length) end += 2;
        else end++;
      }
      end = Math.min(end + 1, clean.length);
      last = { end, indent: lineIndentAt(source, i) };
      i = end;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(clean.slice(i));
    if (word) {
      if (CMAKE_SRCS_BOUNDARY.has(word[0])) break;
      i += word[0].length;
      continue;
    }
    i++;
  }

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const indent = last ? last.indent : '    ';
  const line = `${eol}${indent}"${relFile}"`;
  let at;
  if (last) {
    const newline = source.indexOf('\n', last.end);
    at = newline === -1 ? source.length : newline;
    if (at > 0 && source[at - 1] === '\r') at--; // keep a CRLF file CRLF
  } else {
    // No entry in the SRCS segment yet: insert directly after the keyword, so
    // a same-line `SRCS INCLUDE_DIRS ...` still grows inside the parentheses.
    at = keyword.index + keyword[0].length;
  }
  return {
    ok: true,
    changed: true,
    text: `${source.slice(0, at)}${line}${source.slice(at)}`,
    reason: 'SRCS',
  };
}

function escapeRegExp(value) {
  const special = '.*+?^${}()|[]\\';
  let out = '';
  for (const ch of value) out += special.includes(ch) ? '\\' + ch : ch;
  return out;
}

function findCMakeCommentStart(line) {
  let inStr = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inStr) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '#') {
      return i;
    }
  }
  return -1;
}

function removeCMakeLine(source, relFile) {
  const escaped = escapeRegExp(relFile);
  const standaloneRe = new RegExp(`^[ \\t]*(?:"${escaped}"|${escaped})[ \\t]*$`);
  const tokenRe = new RegExp(`(?<=^|[ \\t(])(?:"${escaped}"|${escaped})(?=$|[ \\t)])`, 'g');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = source.endsWith('\n');
  const lines = source.split(/\r?\n/);
  if (hasTrailingEol) lines.pop();
  const out = [];
  for (const line of lines) {
    if (standaloneRe.test(line)) continue;
    if (/^[ \t]*#/.test(line)) {
      out.push(line);
      continue;
    }
    const hashIdx = findCMakeCommentStart(line);
    const code = hashIdx === -1 ? line : line.slice(0, hashIdx);
    const comment = hashIdx === -1 ? '' : line.slice(hashIdx);
    const cleanedCode = code.replace(tokenRe, '');
    if (cleanedCode === code) {
      out.push(line);
      continue;
    }
    const indentMatch = /^[ \t]*/.exec(cleanedCode);
    const indent = indentMatch ? indentMatch[0] : '';
    const rest = cleanedCode.slice(indent.length)
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+\)/g, ')')
      .replace(/\([ \t]+/g, '(')
      .trimEnd();
    if (rest === '' && comment === '') continue;
    const sep = comment && rest && /[ \t]$/.test(cleanedCode) ? ' ' : '';
    out.push(`${indent}${rest}${sep}${comment}`);
  }
  return out.join(eol) + (hasTrailingEol ? eol : '');
}

function fontFailure(message, problems = [message]) {
  return { ok: false, mode: 'off', file: '', symbol: '', problems, warnings: [] };
}

// JSON string escaping is a valid C string literal for the characters we
// allow in a filesystem path (quotes/newlines are rejected by validation).
function cString(value) {
  return JSON.stringify(value);
}

function sameRealPath(a, b) {
  let ra;
  let rb;
  try { ra = fs.realpathSync(a); } catch { ra = path.resolve(a); }
  try { rb = fs.realpathSync(b); } catch { rb = path.resolve(b); }
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

function findLinkedSegment(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  let current = rootAbs;
  for (const part of rel.split(path.sep)) {
    if (part === '') continue;
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    }
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

function checkNoLinkedPath(rootAbs, targetAbs) {
  const normRootAbs = path.resolve(rootAbs);
  const normTargetAbs = path.resolve(targetAbs);
  const rel = path.relative(normRootAbs, normTargetAbs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, reason: `目标路径越界: ${normTargetAbs}` };
  }
  let linked;
  try {
    linked = findLinkedSegment(normRootAbs, normTargetAbs);
  } catch (e) {
    return { ok: false, reason: `无法校验路径 (${normTargetAbs}): ${e.message}` };
  }
  if (linked !== null) {
    return { ok: false, reason: `路径包含符号链接或目录联接，拒绝操作: ${toPosix(path.relative(normRootAbs, linked))}` };
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(normRootAbs);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { ok: true };
    return { ok: false, reason: `无法校验根目录真实路径 (${normRootAbs}): ${e.message}` };
  }
  const cmpRootAbs = process.platform === 'win32' ? normRootAbs.toLowerCase() : normRootAbs;
  let probe = normTargetAbs;
  while (true) {
    const cmpProbeAbs = process.platform === 'win32' ? probe.toLowerCase() : probe;
    if (cmpProbeAbs === cmpRootAbs) break;
    try {
      const realProbe = fs.realpathSync(probe);
      const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
      const cmpProbe = process.platform === 'win32' ? realProbe.toLowerCase() : realProbe;
      const realRel = path.relative(cmpRoot, cmpProbe);
      if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        return { ok: false, reason: `真实路径逃逸出工程目录: ${normTargetAbs}` };
      }
      break;
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      return { ok: false, reason: `无法校验真实路径 (${probe}): ${e.message}` };
    }
  }
  return { ok: true };
}

function checkUiPathSafe(rootAbs, uiDirAbs, targetAbs) {
  const uiRel = path.relative(rootAbs, uiDirAbs);
  if (uiRel !== '' && uiRel !== '..' && !uiRel.startsWith(`..${path.sep}`) && !path.isAbsolute(uiRel)) {
    const uiCheck = checkNoLinkedPath(rootAbs, uiDirAbs);
    if (!uiCheck.ok) return uiCheck;
  }
  return checkNoLinkedPath(uiDirAbs, targetAbs);
}

function removeConfiguredFontFile(uiDir, root, font) {
  if (!font || font.mode !== 'freetype' || text(font.file) === '') return null;
  const abs = path.resolve(root, font.file);
  const rel = path.relative(uiDir, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  if (!/\.(ttf|otf)$/i.test(abs)) return null;
  if (!checkUiPathSafe(root, uiDir, abs).ok) return null;
  let stat;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  fs.rmSync(abs, { force: true });
  return abs;
}

// Remove every file this feature generates, including files from an older
// `font add` (the configured symbol can change), and their CMake SRCS lines.
function removeGeneratedArtifacts(uiDir) {
  const removed = new Set();
  const cmakePath = path.join(uiDir, 'CMakeLists.txt');
  let cmake = fs.existsSync(cmakePath) && checkNoLinkedPath(uiDir, cmakePath).ok
    ? fs.readFileSync(cmakePath, 'utf8')
    : null;
  const drop = (abs) => {
    if (cmake !== null) cmake = removeCMakeLine(cmake, toPosix(path.relative(uiDir, abs)));
    removed.add(abs);
  };

  const fontsDir = path.join(uiDir, FONT_DIR);
  if (fs.existsSync(fontsDir) && checkNoLinkedPath(uiDir, fontsDir).ok) {
    for (const entry of fs.readdirSync(fontsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^ui_font_[A-Za-z0-9_]+\.c$/.test(entry.name)) continue;
      const abs = path.join(fontsDir, entry.name);
      if (!checkNoLinkedPath(uiDir, abs).ok) continue;
      drop(abs);
      fs.rmSync(abs, { force: true });
    }
    try {
      if (fs.readdirSync(fontsDir).length === 0) fs.rmdirSync(fontsDir);
    } catch {
      // A user may have put a non-generated file here; keep the directory.
    }
  }

  const applyPath = path.join(uiDir, 'src', 'ui_font_apply.c');
  if (fs.existsSync(applyPath) && checkNoLinkedPath(uiDir, applyPath).ok
    && fs.readFileSync(applyPath, 'utf8').includes('Generated by lvglui font add')) {
    drop(applyPath);
    fs.rmSync(applyPath, { force: true });
  }

  const header = path.join(uiDir, 'include', HEADER_NAME);
  if (fs.existsSync(header) && checkNoLinkedPath(uiDir, header).ok
    && fs.readFileSync(header, 'utf8').includes('Generated by lvglui font add')) {
    fs.rmSync(header, { force: true });
    removed.add(header);
  }

  const themePath = path.join(uiDir, 'src', 'ui_theme.c');
  if (fs.existsSync(themePath) && checkNoLinkedPath(uiDir, themePath).ok) {
    const original = fs.readFileSync(themePath, 'utf8');
    const stripped = stripFontMarkers(original).replace(/[ \t]+$/gm, '');
    if (stripped !== original) {
      fs.writeFileSync(themePath, stripped, 'utf8');
      removed.add(themePath);
    }
  }

  if (cmake !== null) {
    const current = fs.readFileSync(cmakePath, 'utf8');
    if (cmake !== current) fs.writeFileSync(cmakePath, cmake, 'utf8');
  }
  return [...removed];
}

/**
 * Generate a project-local font subset from the bundled Noto Sans SC or a
 * user-provided TTF/OTF.
 *
 * @param {object} ctx `loadContext` result
 * @param {{fontPath?:string,preset?:string,size?:number,chars?:string,name?:string,run?:Function}} [options]
 */
function configForWrite(ctx) {
  const root = path.resolve(ctx.root);
  const config = { ...ctx.config };
  if (!config.uiDir && ctx.uiDir) config.uiDir = toPosix(path.relative(root, path.resolve(ctx.uiDir)));
  if (!config.entry && ctx.entry) config.entry = ctx.entry;
  if (!config.display && ctx.display) {
    config.display = {
      width: ctx.display.width,
      height: ctx.display.height,
      colorDepth: ctx.display.colorDepth,
    };
  }
  if (config.idfPath === undefined || config.idfPath === '') {
    if (ctx.idf?.path) config.idfPath = toPosix(ctx.idf.path);
  }
  if (config.lvglDir === undefined || config.lvglDir === '') {
    if (ctx.lvgl?.dir) {
      const rel = path.relative(root, path.resolve(ctx.lvgl.dir));
      config.lvglDir = rel.startsWith('..') || path.isAbsolute(rel) ? toPosix(ctx.lvgl.dir) : toPosix(rel);
    }
  }
  return config;
}

export function fontAdd(ctx, options = {}) {
  if (!isPlainObject(ctx) || ctx.ok === false) {
    return fontFailure('工程上下文无效', ctx?.problems ?? ['工程上下文无效']);
  }
  if (text(ctx.root) === '' || text(ctx.uiDir) === '') {
    return fontFailure('工程缺少 root/uiDir');
  }

  const size = options.size ?? ctx.config?.font?.size ?? 16;
  if (!Number.isInteger(size) || size < FONT_SIZE_MIN || size > FONT_SIZE_MAX) {
    return fontFailure(`字体大小必须是 ${FONT_SIZE_MIN}..${FONT_SIZE_MAX} 的整数`);
  }

  const dynamic = text(options.dynamic) === '' ? 'labels' : options.dynamic;
  if (!FONT_DYNAMICS.includes(dynamic)) {
    return fontFailure(`不支持的字体模式: ${dynamic}`);
  }

  // Relative font paths resolve against `baseDir`. The MCP server passes the
  // project root, so `fontPath: "assets/x.ttf"` means the same file no matter
  // which directory the server was started from.
  const baseDir = text(options.baseDir) === '' ? process.cwd() : path.resolve(String(options.baseDir));
  const preset = options.preset ?? '';
  let sourceFont;
  if (text(options.fontPath) !== '') {
    if (preset !== '') return fontFailure('不能同时指定字体文件和 --preset');
    sourceFont = path.resolve(baseDir, options.fontPath);
  } else {
    const name = preset === '' ? FONT_PRESET : preset;
    if (name !== FONT_PRESET) return fontFailure(`不支持的字体预设: ${name}`);
    sourceFont = path.join(ctx.toolDir, BUNDLED_FONT);
  }
  if (!fs.existsSync(sourceFont)) return fontFailure(`字体文件不存在: ${sourceFont}`);

  const root = path.resolve(ctx.root);
  const uiDir = path.resolve(root, ctx.uiDir);
  const themePath = path.join(uiDir, 'src', 'ui_theme.c');
  const fontsDir = path.join(uiDir, FONT_DIR);
  const header = path.join(uiDir, 'include', HEADER_NAME);
  const applyPath = path.join(uiDir, 'src', 'ui_font_apply.c');
  const cmakePath = path.join(uiDir, 'CMakeLists.txt');
  const cmakeSource = fs.existsSync(cmakePath) ? fs.readFileSync(cmakePath, 'utf8') : null;

  // ---- Read-only preflight -------------------------------------------
  // Every check that can fail runs before removeGeneratedArtifacts() deletes or
  // rewrites anything: a validation error must leave the existing font files,
  // theme hook, CMakeLists.txt and lvglui.json exactly as they were.
  const hasTheme = fs.existsSync(themePath);
  if (hasTheme && !patchTheme(fs.readFileSync(themePath, 'utf8'), '').ok) {
    return fontFailure('无法自动接入字体：ui_theme.c 中没有 void ui_theme_init(lv_obj_t *root)');
  }
  // Probe the final SRCS edits on the current file. Removal only deletes lines,
  // so a plan that works now still works after removeGeneratedArtifacts().
  const cmakeProblem = (relFiles) => {
    if (cmakeSource === null) return null;
    let probe = cmakeSource;
    for (const relFile of relFiles) {
      const plan = patchCMake(probe, relFile);
      if (!plan.ok) return plan.problem;
      probe = plan.text;
    }
    return null;
  };

  // Reject symlink/NTFS junction escapes on target paths before touching disk.
  for (const target of [fontsDir, header, applyPath, ...(hasTheme ? [themePath] : []), ...(cmakeSource !== null ? [cmakePath] : [])]) {
    const check = checkUiPathSafe(root, uiDir, target);
    if (!check.ok) return fontFailure(check.reason);
  }

  if (dynamic === 'freetype') {
    const base = path.basename(sourceFont);
    if (!/\.(ttf|otf)$/i.test(base)) return fontFailure(`FreeType 需要 .ttf/.otf 字体文件: ${sourceFont}`);
    if (/[%"\r\n]/.test(base)) return fontFailure(`FreeType 字体文件名不能包含 %、引号或换行: ${base}`);
    const fsPath = text(options.fsPath) || text(ctx.config?.font?.fsPath) || `A:/fonts/${base}`;
    if (fsPath === '' || /[\r\n"]/.test(fsPath)) return fontFailure('font.fsPath 不能为空或包含引号/换行');
    const cmakeIssue = cmakeProblem([toPosix(path.relative(uiDir, applyPath))]);
    if (cmakeIssue) return fontFailure(cmakeIssue);

    const dest = path.join(fontsDir, base);
    const destCheck = checkUiPathSafe(root, uiDir, dest);
    if (!destCheck.ok) return fontFailure(destCheck.reason);

    const oldFontAbs = (ctx.config?.font?.mode === 'freetype' && text(ctx.config?.font?.file) !== '')
      ? path.resolve(root, ctx.config.font.file)
      : null;
    const sameAsOld = oldFontAbs !== null && sameRealPath(sourceFont, oldFontAbs);
    const sameAsDest = fs.existsSync(dest) && sameRealPath(sourceFont, dest);

    // Stage the new font safely BEFORE removing any existing font/artifacts so
    // a copy failure never destroys the previous font configuration.
    if (!sameAsDest) {
      const fontsDirExisted = fs.existsSync(fontsDir);
      let tmpFont = null;
      try {
        fs.mkdirSync(fontsDir, { recursive: true });
        tmpFont = path.join(fontsDir, `.${base}.tmp-${process.pid}-${Date.now()}`);
        fs.copyFileSync(sourceFont, tmpFont);
        fs.renameSync(tmpFont, dest);
        tmpFont = null;
      } catch (e) {
        if (tmpFont) {
          try { fs.rmSync(tmpFont, { force: true }); } catch { /* best effort */ }
        }
        if (!fontsDirExisted) {
          try {
            if (fs.existsSync(fontsDir) && fs.readdirSync(fontsDir).length === 0) fs.rmdirSync(fontsDir);
          } catch { /* best effort */ }
        }
        return fontFailure(`拷贝字体文件失败: ${e.message}`);
      }
    }

    removeGeneratedArtifacts(uiDir);
    if (oldFontAbs !== null && !sameAsOld && !sameRealPath(oldFontAbs, dest)) {
      removeConfiguredFontFile(uiDir, root, ctx.config?.font);
    }

    fs.mkdirSync(path.dirname(header), { recursive: true });
    fs.writeFileSync(header, `/* Generated by lvglui font add. Do not edit. */\n#pragma once\n#include "lvgl.h"\n\nvoid lvglui_apply_font(lv_obj_t *root);\n`, 'utf8');

    fs.mkdirSync(path.dirname(applyPath), { recursive: true });
    fs.writeFileSync(applyPath, `/* Generated by lvglui font add. Do not edit. */\n#include "ui_font.h"\n\n#ifndef LVGLUI_FONT_PATH\n#define LVGLUI_FONT_PATH ${cString(fsPath)}\n#endif\n\n#if LV_USE_FREETYPE\nstatic lv_font_t * s_lvglui_font;\n\nvoid lvglui_apply_font(lv_obj_t *root)\n{\n    if(root == NULL) return;\n    if(s_lvglui_font == NULL) {\n        s_lvglui_font = lv_freetype_font_create(LVGLUI_FONT_PATH,\n            LV_FREETYPE_FONT_RENDER_MODE_BITMAP, ${size}, LV_FREETYPE_FONT_STYLE_NORMAL);\n    }\n    if(s_lvglui_font) lv_obj_set_style_text_font(root, s_lvglui_font, 0);\n}\n#else\nvoid lvglui_apply_font(lv_obj_t *root)\n{\n    (void)root;\n}\n#endif\n`, 'utf8');

    const warnings = [];
    if (hasTheme) {
      const originalTheme = fs.readFileSync(themePath, 'utf8');
      const patched = patchTheme(originalTheme, '');
      if (!patched.ok) return fontFailure(patched.reason);
      fs.writeFileSync(themePath, patched.text, 'utf8');
    } else {
      warnings.push('未找到 src/ui_theme.c；已生成 src/ui_font_apply.c，预览会自动应用，固件需在 ui_start 后调用 lvglui_apply_font(lv_screen_active())');
    }

    if (cmakeSource !== null) {
      const cmake = fs.readFileSync(cmakePath, 'utf8');
      const plan = patchCMake(cmake, toPosix(path.relative(uiDir, applyPath)));
      if (!plan.ok) return fontFailure(plan.problem);
      if (plan.text !== cmake) fs.writeFileSync(cmakePath, plan.text, 'utf8');
    } else {
      warnings.push(`未找到 ${cmakePath}；请把 src/ui_font_apply.c 加入 UI 组件 SRCS`);
    }

    const relFile = toPosix(path.relative(root, dest));
    const nextConfig = {
      ...configForWrite(ctx),
      font: {
        mode: 'freetype',
        dynamic: 'freetype',
        file: relFile,
        size,
        name: '',
        cjk: false,
        fsPath,
        freetypeDir: text(options.freetypeDir) || text(ctx.config?.font?.freetypeDir),
      },
    };
    writeConfig(root, nextConfig);
    return {
      ok: true, mode: 'freetype', dynamic: 'freetype', file: relFile, symbol: '', size,
      chars: 0, glyphs: 0, missing: [], warnings, problems: [], config: nextConfig,
    };
  }
  // ---- Project-font preflight (still read-only) -----------------------
  const ui = collectUiCharacters(uiDir);
  const symbols = new Set([...asciiChars(), ...ui.chars]);
  if (dynamic === 'common') {
    try {
      for (const ch of readCommonCharacters(ctx.toolDir)) symbols.add(ch);
    } catch (e) {
      return fontFailure(e.message);
    }
  }
  for (const ch of text(options.chars)) symbols.add(ch);
  const clean = [...symbols].filter((ch) => {
    const cp = ch.codePointAt(0);
    return cp !== undefined && cp >= 0x20 && cp !== 0x7f;
  }).sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  if (clean.length === 0) return fontFailure('没有可生成的字符');
  if (clean.length > MAX_SYMBOLS) {
    return fontFailure(`需要生成的字符太多（${clean.length} > ${MAX_SYMBOLS}），请用 --chars 缩小范围`);
  }

  const suggested = text(options.name) !== ''
    ? options.name
    : `ui_font_${text(options.fontPath) === '' ? 'noto_sc' : 'custom'}_${size}${dynamic === 'common' ? '_common' : ''}`;
  if (!/^[A-Za-z_]\w*$/.test(suggested)) return fontFailure(`字体符号名不合法: ${suggested}`);

  const cfile = path.join(fontsDir, `${suggested}.c`);
  const conv = lvFontConvPath(ctx.toolDir);
  if (!fs.existsSync(conv)) {
    return fontFailure('缺少 lv_font_conv，请先在工具目录运行 npm install');
  }
  const cmakeIssue = cmakeProblem([
    toPosix(path.relative(uiDir, cfile)),
    toPosix(path.relative(uiDir, applyPath)),
  ]);
  if (cmakeIssue) return fontFailure(cmakeIssue);

  // ---- Convert into a temporary directory first -----------------------
  // Keep old font artifacts, ui_theme.c, CMakeLists.txt and lvglui.json
  // untouched if lv_font_conv fails or emits an empty file.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-font-'));
  const tmpOut = path.join(tmpDir, `${suggested}.c`);
  const args = [
    conv,
    '--size', String(size),
    '--bpp', '4',
    '--format', 'lvgl',
    '--no-compress',
    '--font', sourceFont,
    '--symbols', clean.join(''),
    '--lv-font-name', suggested,
    '--output', tmpOut,
  ];
  const run = typeof options.run === 'function' ? options.run : defaultRun;
  let fontText;
  try {
    let result;
    try {
      result = run(args, { cwd: ctx.toolDir });
    } catch (e) {
      return fontFailure(`字体转换失败: ${e.message}`);
    }
    if (!result || result.status !== 0 || !fs.existsSync(tmpOut)) {
      const detail = text(result?.stderr).trim() || text(result?.stdout).trim();
      return fontFailure(`字体转换失败${detail ? `: ${detail}` : ''}`);
    }
    if (fs.statSync(tmpOut).size === 0) {
      return fontFailure('字体转换失败: 生成的字体文件为空');
    }
    fontText = fs.readFileSync(tmpOut, 'utf8');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }

  // ---- Write phase ----------------------------------------------------
  // Preflight and conversion both succeeded; now replace old artifacts.
  removeGeneratedArtifacts(uiDir);
  fs.mkdirSync(fontsDir, { recursive: true });
  fs.mkdirSync(path.dirname(header), { recursive: true });

  fontText = fontText.replace(/#include "lvgl\/lvgl\.h"/, '#include "lvgl.h"');
  fs.writeFileSync(cfile, fontText, 'utf8');
  const glyphs = parseCodepoints(cfile);
  const requested = new Set(clean.map((ch) => ch.codePointAt(0)));
  const missing = [...requested].filter((cp) => !glyphs.has(cp)).sort((a, b) => a - b);

  const headerText = `/* Generated by lvglui font add. Do not edit. */\n#pragma once\n#include "lvgl.h"\n\nLV_FONT_DECLARE(${suggested});\n#define LVGLUI_FONT_NAME ${suggested}\n\nvoid lvglui_apply_font(lv_obj_t *root);\n`;
  fs.writeFileSync(header, headerText, 'utf8');

  // Preview compiles ui_entry.c with -DLVGLUI_FONT_NAME and calls this hook
  // after the entry function creates the screen. Firmware can either use
  // ui_theme.c (when present) or call lvglui_apply_font() itself.
  fs.mkdirSync(path.dirname(applyPath), { recursive: true });
  fs.writeFileSync(applyPath, `/* Generated by lvglui font add. Do not edit. */\n#include "ui_font.h"\n\nvoid lvglui_apply_font(lv_obj_t *root)\n{\n    if (root != NULL) lv_obj_set_style_text_font(root, &${suggested}, 0);\n}\n`, 'utf8');

  const warnings = [...ui.warnings];
  if (hasTheme) {
    // Re-read after removeGeneratedArtifacts(): it strips the old font block
    // before we insert the new one.
    const patched = patchTheme(fs.readFileSync(themePath, 'utf8'), suggested);
    if (!patched.ok) {
      return fontFailure(patched.reason);
    }
    fs.writeFileSync(themePath, patched.text, 'utf8');
  } else {
    warnings.push('未找到 src/ui_theme.c；已生成 src/ui_font_apply.c，预览会自动应用，固件需在 ui_start 后调用 lvglui_apply_font(lv_screen_active())');
  }

  if (missing.length > 0) warnings.push(`字体缺字: ${missing.map((cp) => `U+${cp.toString(16).toUpperCase()}`).join(', ')}`);
  if (cmakeSource !== null) {
    const cmake = fs.readFileSync(cmakePath, 'utf8');
    let nextCmake = cmake;
    for (const abs of [cfile, applyPath]) {
      const plan = patchCMake(nextCmake, toPosix(path.relative(uiDir, abs)));
      if (!plan.ok) return fontFailure(plan.problem);
      nextCmake = plan.text;
    }
    if (nextCmake !== cmake) fs.writeFileSync(cmakePath, nextCmake, 'utf8');
  } else {
    warnings.push(`未找到 ${cmakePath}；请把字体源文件加入 UI 组件 SRCS`);
  }

  const relFile = toPosix(path.relative(root, cfile));
  const nextConfig = {
    ...configForWrite(ctx),
    font: { mode: 'project', dynamic, file: relFile, size, name: suggested, cjk: false },
  };
  writeConfig(root, nextConfig);

  return {
    ok: true,
    mode: 'project',
    dynamic,
    file: relFile,
    symbol: suggested,
    size,
    chars: clean.length,
    glyphs: glyphs.size,
    missing,
    warnings,
    problems: [],
    config: nextConfig,
  };
}

/**
 * Remove the generated font and its theme hook, then mark the project as
 * "no font". Files are only deleted when they live under the UI component.
 */

// `font add` rewrites several files; return the actual delta so callers can
// tell the user what changed instead of a single summary line. The snapshot
// only covers font-owned files plus the config, so it stays cheap.
function hashFile(abs) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch {
    return null;
  }
}

function fontFileSet(root, uiDir) {
  const set = new Set([
    path.join(root, 'lvglui.json'),
    path.join(uiDir, 'CMakeLists.txt'),
    path.join(uiDir, 'include', HEADER_NAME),
    path.join(uiDir, 'src', 'ui_font_apply.c'),
    path.join(uiDir, 'src', 'ui_theme.c'),
  ]);
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, depth + 1);
      else set.add(abs);
    }
  };
  walk(path.join(uiDir, 'fonts'), 0);
  return [...set];
}

/** fontAdd plus the files it created, updated and removed (relative to root). */
export function fontAddWithChanges(ctx, options = {}) {
  const root = path.resolve(ctx?.root ?? '.');
  const uiDir = path.resolve(root, ctx?.uiDir ?? '');
  const before = new Map(fontFileSet(root, uiDir).map((abs) => [abs, hashFile(abs)]));
  const result = fontAdd(ctx, options);
  if (!result.ok) return result;
  const after = new Map(fontFileSet(root, uiDir).map((abs) => [abs, hashFile(abs)]));
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const created = [];
  const updated = [];
  const removed = [];
  for (const [abs, hash] of after) {
    const previous = before.get(abs) ?? null;
    if (previous === null) created.push(rel(abs));
    else if (previous !== hash) updated.push(rel(abs));
  }
  for (const [abs, hash] of before) {
    if (hash !== null && !after.has(abs)) removed.push(rel(abs));
  }
  return {
    ...result,
    created: created.sort(),
    updated: updated.sort(),
    removed: removed.sort(),
  };
}

export function fontOff(ctx) {
  if (!isPlainObject(ctx) || ctx.ok === false) {
    return { ok: false, removed: [], problems: ctx?.problems ?? ['工程上下文无效'] };
  }
  const root = path.resolve(ctx.root);
  const uiDir = path.resolve(root, ctx.uiDir);
  const removed = removeGeneratedArtifacts(uiDir);
  const copiedFont = removeConfiguredFontFile(uiDir, root, ctx.config?.font);
  if (copiedFont) removed.push(copiedFont);
  const problems = [];

  const nextConfig = {
    ...configForWrite(ctx),
    font: { mode: 'off', dynamic: 'labels', file: '', size: ctx.config?.font?.size ?? 16, name: '', cjk: false, fsPath: '', freetypeDir: '' },
  };
  writeConfig(root, nextConfig);
  return { ok: true, removed: removed.map((abs) => toPosix(path.relative(root, abs))), problems, config: nextConfig };
}

/**
 * Report the current font policy plus the missing glyphs for the current UI
 * strings. `font mode off` is not a failure; it is an explicit choice.
 */
export function fontStatus(ctx) {
  if (!isPlainObject(ctx) || ctx.ok === false) {
    return { ok: false, mode: 'off', missing: [], problems: ctx?.problems ?? ['工程上下文无效'] };
  }
  const root = path.resolve(ctx.root);
  const uiDir = path.resolve(root, ctx.uiDir);
  const ui = collectUiCharacters(uiDir);
  const requested = new Set([...asciiChars(), ...ui.chars]);
  const font = ctx.config?.font ?? {};
  const mode = font.mode ?? 'off';
  const result = {
    ok: true,
    mode,
    dynamic: font.dynamic ?? 'labels',
    size: font.size ?? 16,
    file: text(font.file),
    symbol: text(font.name),
    fsPath: text(font.fsPath),
    freetypeDir: text(font.freetypeDir),
    chars: requested.size,
    glyphs: 0,
    missing: [],
    warnings: [...ui.warnings],
    problems: [],
  };

  if (mode === 'off') {
    result.missing = [...requested].filter((ch) => ch.codePointAt(0) > 0x7e);
    if (result.missing.length > 0) {
      result.warnings.push('字体未启用；UI 里的非 ASCII 字符不会显示');
    }
    return result;
  }

  if (mode === 'cjk') {
    result.warnings.push('使用 LVGL 自带 CJK 子集，覆盖不完整；建议用 font add 生成工程字体');
    return result;
  }

  if (mode === 'freetype') {
    const abs = path.resolve(root, text(font.file));
    if (text(font.file) === '' || !fs.existsSync(abs)) {
      result.ok = false;
      result.problems.push(`字体文件不存在: ${font.file || '(empty)'}`);
      return result;
    }
    if (text(font.fsPath) === '') result.warnings.push('font.fsPath 为空；固件端 FreeType 无法定位字体');
    result.warnings.push('FreeType 模式：固件需启用 LV_USE_FREETYPE，并把 TTF 放到 font.fsPath');
    return result;
  }

  if (mode !== 'project') {
    result.ok = false;
    result.problems.push(`未知字体模式: ${mode}`);
    return result;
  }

  const abs = path.resolve(root, text(font.file));
  if (text(font.file) === '' || !fs.existsSync(abs)) {
    result.ok = false;
    result.problems.push(`字体文件不存在: ${font.file || '(empty)'}`);
    return result;
  }
  const glyphs = parseCodepoints(abs);
  result.glyphs = glyphs.size;
  result.missing = [...requested]
    .filter((ch) => !glyphs.has(ch.codePointAt(0)))
    .sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  if (result.missing.length > 0) {
    result.warnings.push(`字体缺 ${result.missing.length} 个字符；重新运行 font add 生成`);
  }
  return result;
}