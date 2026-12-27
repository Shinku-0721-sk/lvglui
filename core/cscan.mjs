// Zero-dependency lightweight lexical scanner for C and CMake sources.
//
// Core invariant: every comment/string stripper replaces stripped characters
// with ASCII spaces while preserving `\r` and `\n` verbatim, so:
//   stripped.length === src.length
// and every character offset and line number in the stripped view aligns 1:1
// with the original source. Callers can scan on the clean view and splice
// directly into the original text without shifting indices or losing comments.

const C_CONTROL_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'default',
  'return',
  'goto',
  'break',
  'continue',
  'sizeof',
  'typeof',
  'alignof',
  '_Alignof',
]);

const C_DISALLOWED_PREFIX_KEYWORDS = new Set([
  ...C_CONTROL_KEYWORDS,
  'typedef',
]);

const IDENT_RE = /^[A-Za-z_]\w*$/;

function isIdentChar(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 95 // _
  );
}

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 95 // _
  );
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
}

function blankChar(ch) {
  return ch === '\n' || ch === '\r' ? ch : ' ';
}

// Replace a leading UTF-8 BOM with an ASCII space so exact 1:1 character
// offsets and line numbers remain aligned with `src`.
function normalizeBom(input) {
  return input.charCodeAt(0) === 0xfeff ? ` ${input.slice(1)}` : input;
}

/**
 * Strip C comments (`//` and `/* ... *\/`) and optionally string/character
 * literal contents while preserving all `\r` and `\n` characters and exact
 * 1:1 character offsets.
 *
 * Handles escaped quotes (`\"`, `\'`), escaped backslashes (`\\`), and
 * backslash-newline line continuations inside line comments and strings.
 *
 * @param {string} src
 * @param {{keepStrings?: boolean}} [options]
 *   When `keepStrings` is true, `"..."` and `'...'` literals are preserved
 *   verbatim (comment-like sequences inside them are still NOT treated as
 *   comments). Defaults to false.
 * @returns {string}
 */
export function stripCCommentsAndStrings(src, options = {}) {
  const input = normalizeBom(String(src ?? ''));
  const keepStrings = options?.keepStrings === true;
  const len = input.length;
  let out = '';

  let i = 0;
  while (i < len) {
    const ch = input[i];
    const next = input[i + 1];

    // Line comment: // ... (supports backslash-newline continuation)
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < len) {
        const c = input[i];
        if (c === '\\') {
          if (input[i + 1] === '\n') {
            out += ' \n';
            i += 2;
            continue;
          }
          if (input[i + 1] === '\r' && input[i + 2] === '\n') {
            out += ' \r\n';
            i += 3;
            continue;
          }
          if (input[i + 1] === '\r') {
            out += ' \r';
            i += 2;
            continue;
          }
          out += ' ';
          i += 1;
          continue;
        }
        if (c === '\n' || c === '\r') break;
        out += ' ';
        i += 1;
      }
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len) {
        const c = input[i];
        if (c === '*' && input[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += blankChar(c);
        i += 1;
      }
      continue;
    }

    // Double-quoted string literal: "..."
    if (ch === '"') {
      out += keepStrings ? '"' : ' ';
      i += 1;
      while (i < len) {
        const c = input[i];
        if (c === '\\' && i + 1 < len) {
          const n = input[i + 1];
          if (n === '\r' && input[i + 2] === '\n') {
            out += keepStrings ? '\\\r\n' : ' \r\n';
            i += 3;
            continue;
          }
          out += keepStrings ? `\\${n}` : ` ${blankChar(n)}`;
          i += 2;
          continue;
        }
        if (c === '"') {
          out += keepStrings ? '"' : ' ';
          i += 1;
          break;
        }
        out += keepStrings ? c : blankChar(c);
        i += 1;
      }
      continue;
    }

    // Character literal: '...'
    if (ch === "'") {
      out += keepStrings ? "'" : ' ';
      i += 1;
      while (i < len) {
        const c = input[i];
        if (c === '\\' && i + 1 < len) {
          const n = input[i + 1];
          if (n === '\r' && input[i + 2] === '\n') {
            out += keepStrings ? '\\\r\n' : ' \r\n';
            i += 3;
            continue;
          }
          out += keepStrings ? `\\${n}` : ` ${blankChar(n)}`;
          i += 2;
          continue;
        }
        if (c === "'") {
          out += keepStrings ? "'" : ' ';
          i += 1;
          break;
        }
        out += keepStrings ? c : blankChar(c);
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Strip C comments while preserving string and character literals verbatim
 * (1:1 offset aligned with `src`).
 *
 * @param {string} src
 * @returns {string}
 */
export function stripCComments(src) {
  return stripCCommentsAndStrings(src, { keepStrings: true });
}

const PREPROCESSOR_LINE_RE = /^[ \t]*#[ \t]*([A-Za-z_][A-Za-z0-9_]*)(.*)$/;

/**
 * Blank lines inside definitely-inactive `#if 0` branches of a comment and
 * string stripped C source. Nested `#if`/`#ifdef`/`#ifndef` frames are tracked
 * with `#else`/`#elif`/`#endif`; only the `#if 0` branch is removed, while an
 * `#else` or non-zero `#elif` branch stays intact. Every stripped character is
 * replaced with an ASCII space and `\r`/`\n` are preserved, so offsets and line
 * numbers remain 1:1 with the original source.
 *
 * @param {string} clean output of `stripCCommentsAndStrings`
 * @returns {string}
 */
export function stripDisabledConditionalBlocks(clean) {
  const src = String(clean ?? '');
  const stack = [];
  const isDisabled = () => stack.length > 0 && stack[stack.length - 1].disabled;
  let out = '';
  let pos = 0;
  const len = src.length;

  while (pos < len) {
    let end = src.indexOf('\n', pos);
    const hasNewline = end !== -1;
    if (end === -1) end = len;
    const rawLine = src.slice(pos, end);
    const directive = PREPROCESSOR_LINE_RE.exec(rawLine);
    let blank = false;

    if (directive) {
      const keyword = directive[1];
      const rest = directive[2].trim();
      const parentDisabled = isDisabled();
      if (keyword === 'if' || keyword === 'ifdef' || keyword === 'ifndef') {
        const zeroBranch = keyword === 'if' && rest === '0';
        stack.push({
          kind: zeroBranch ? 'if0' : 'other',
          parentDisabled,
          disabled: parentDisabled || zeroBranch,
          sawActive: false,
        });
      } else if (keyword === 'elif') {
        const top = stack[stack.length - 1];
        if (top && !top.parentDisabled) {
          if (top.kind === 'if0' && !top.sawActive) {
            if (rest === '0') {
              top.disabled = true;
            } else {
              top.disabled = false;
              top.sawActive = true;
            }
          } else {
            top.disabled = false;
            top.sawActive = true;
          }
        }
      } else if (keyword === 'else') {
        const top = stack[stack.length - 1];
        if (top && !top.parentDisabled) {
          top.disabled = false;
          top.sawActive = true;
        }
      } else if (keyword === 'endif') {
        stack.pop();
      }
      // Structural directive lines stay in place; only branch content is blanked.
    } else {
      blank = isDisabled();
    }

    out += blank ? rawLine.replace(/[^\r\n]/g, ' ') : rawLine;
    if (hasNewline) out += '\n';
    pos = hasNewline ? end + 1 : len;
  }

  return out;
}

/**
 * Strip CMake `#` line comments without touching `#` inside double-quoted
 * strings. Optionally blank double-quoted string contents as well.
 * Exact 1:1 character offsets and newlines are preserved.
 *
 * @param {string} src
 * @param {{keepStrings?: boolean}} [options]
 * @returns {string}
 */
export function stripCMakeComments(src, options = {}) {
  const input = normalizeBom(String(src ?? ''));
  const keepStrings = options?.keepStrings !== false;
  const len = input.length;
  let out = '';

  let i = 0;
  while (i < len) {
    const ch = input[i];

    // CMake double-quoted string (supports \" and \\ escapes)
    if (ch === '"') {
      out += keepStrings ? '"' : ' ';
      i += 1;
      while (i < len) {
        const c = input[i];
        if (c === '\\' && i + 1 < len) {
          const n = input[i + 1];
          if (n === '\r' && input[i + 2] === '\n') {
            out += keepStrings ? '\\\r\n' : ' \r\n';
            i += 3;
            continue;
          }
          out += keepStrings ? `\\${n}` : ` ${blankChar(n)}`;
          i += 2;
          continue;
        }
        if (c === '"') {
          out += keepStrings ? '"' : ' ';
          i += 1;
          break;
        }
        out += keepStrings ? c : blankChar(c);
        i += 1;
      }
      continue;
    }

    // CMake line comment: # ...
    if (ch === '#') {
      while (i < len && input[i] !== '\n' && input[i] !== '\r') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Return the 1-based line number for a 0-based character offset.
 * @param {string} src
 * @param {number} index
 * @returns {number}
 */
export function lineAtOffset(src, index) {
  let line = 1;
  const limit = Math.min(Math.max(index, 0), src.length);
  for (let i = 0; i < limit; i += 1) {
    if (src[i] === '\n') line += 1;
  }
  return line;
}

/**
 * Find the matching closing brace index for an opening `{` at `openIndex` in
 * a comment/string-stripped view (`clean`).
 *
 * @param {string} clean output of `stripCCommentsAndStrings`
 * @param {number} openIndex
 * @returns {number} index of matching `}`, or -1 if unmatched
 */
export function findMatchingBrace(clean, openIndex) {
  if (clean[openIndex] !== '{') return -1;
  let depth = 0;
  for (let i = openIndex; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Scan `#include` directives in C source, ignoring directives inside comments
 * and string literals.
 *
 * @param {string} src
 * @returns {Array<{target: string, line: number, index: number, raw: string}>}
 */
export function scanCIncludes(src) {
  const input = String(src ?? '');
  const withStrings = stripCComments(input);
  const mask = stripCCommentsAndStrings(input, { keepStrings: false });
  const hits = [];
  const re = /^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gm;
  for (const match of withStrings.matchAll(re)) {
    const hashPos = match.index + match[0].indexOf('#');
    // Skip any `#include` that occurred inside a multi-line string literal.
    if (mask[hashPos] !== '#') continue;
    hits.push({
      target: match[1].trim().replace(/\\/g, '/'),
      line: lineAtOffset(input, hashPos),
      index: hashPos,
      raw: match[0],
    });
  }
  return hits;
}

// Check whether the line containing `pos` is part of a C preprocessor
// directive (starts with optional whitespace then `#`, respecting trailing `\`
// continuations from preceding lines).
function isPreprocessorLineStart(clean, pos) {
  let lineStart = clean.lastIndexOf('\n', pos - 1) + 1;
  // Walk up past any continued lines ending in `\`.
  while (lineStart > 0) {
    let prevEnd = lineStart - 1;
    if (prevEnd > 0 && clean[prevEnd - 1] === '\r') prevEnd -= 1;
    if (prevEnd > 0 && clean[prevEnd - 1] === '\\') {
      lineStart = clean.lastIndexOf('\n', lineStart - 2) + 1;
      continue;
    }
    break;
  }
  let p = lineStart;
  while (p < clean.length && (clean[p] === ' ' || clean[p] === '\t')) p += 1;
  return clean[p] === '#';
}

// Walk backward from a candidate function name to inspect its return-type and
// qualifier prefix. Returns `{ valid, headerStart, returnType }` or
// `{ valid: false }`.
function inspectFunctionPrefix(clean, nameStart) {
  const tokens = [];
  let headerStart = nameStart;
  let i = nameStart - 1;

  while (i >= 0) {
    // Skip whitespace
    while (i >= 0 && isSpace(clean[i])) i -= 1;
    if (i < 0) break;

    const ch = clean[i];
    // Statement / block boundaries end the header cleanly.
    if (ch === ';' || ch === '{' || ch === '}') break;

    // A preprocessor directive line above the function header terminates it.
    if (isPreprocessorLineStart(clean, i)) break;

    // An unmatched '(' right before the name means this is a call/condition
    // such as `if (ui_port_foo()) {` or `MACRO(ui_port_foo()) {`.
    if (ch === '(') return { valid: false };

    // A ')' earlier in the file (e.g. `LV_FONT_DECLARE(f)\nvoid ui_start(void) {`)
    // ends the header once we already have at least one return-type token;
    // with no tokens yet it is something like `if (a)\n    foo() {`.
    if (ch === ')') {
      if (tokens.length > 0) break;
      return { valid: false };
    }

    if (ch === '*') {
      tokens.push('*');
      headerStart = i;
      i -= 1;
      continue;
    }

    if (isIdentChar(ch)) {
      const end = i + 1;
      while (i >= 0 && isIdentChar(clean[i])) i -= 1;
      const start = i + 1;
      const word = clean.slice(start, end);
      if (!IDENT_RE.test(word)) return { valid: false };
      if (C_DISALLOWED_PREFIX_KEYWORDS.has(word)) return { valid: false };
      tokens.push(word);
      headerStart = start;
      continue;
    }

    // Any other punctuation/operator (`=`, `,`, `+`, `:`, `>`, etc.) means
    // this is not a C function header.
    return { valid: false };
  }

  // Must contain at least one identifier token as the return type.
  if (tokens.length === 0 || !tokens.some((tok) => tok !== '*')) {
    return { valid: false };
  }
  tokens.reverse();
  return {
    valid: true,
    headerStart,
    returnType: tokens.join(' ').replace(/ \*+/g, (m) => m.trimStart()).replace(/\* (?=\*)/g, '*'),
  };
}

// Match the closing `)` for an opening `(` at `openParen`, rejecting `;`, `{`,
// or `}` inside the parameter list.
function findParamClose(clean, openParen) {
  let depth = 0;
  for (let i = openParen; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === ';' || ch === '{' || ch === '}') return -1;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function scanCFunctions(src, kind, options = {}) {
  const input = String(src ?? '');
  // Strip comments/strings first so `#if 0` text inside literals is ignored,
  // then blank inactive conditional branches before scanning signatures.
  const clean = stripDisabledConditionalBlocks(
    stripCCommentsAndStrings(input, { keepStrings: false }),
  );
  const terminator = kind === 'definition' ? '{' : ';';
  const namePattern = options?.namePattern instanceof RegExp
    ? options.namePattern
    : (typeof options?.name === 'string' ? new RegExp(`^${options.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : null);

  const results = [];
  const len = clean.length;
  let i = 0;

  while (i < len) {
    const ch = clean[i];
    if (!isIdentStart(ch)) {
      i += 1;
      continue;
    }
    const nameStart = i;
    i += 1;
    while (i < len && isIdentChar(clean[i])) i += 1;
    const nameEnd = i;
    const name = clean.slice(nameStart, nameEnd);

    if (C_CONTROL_KEYWORDS.has(name)) continue;
    if (namePattern && !namePattern.test(name)) continue;

    // Skip whitespace between function name and `(`.
    let p = nameEnd;
    while (p < len && isSpace(clean[p])) p += 1;
    if (clean[p] !== '(') continue;

    const closeParen = findParamClose(clean, p);
    if (closeParen === -1) continue;

    // Skip whitespace between `)` and `{` (definition) or `;` (declaration).
    let after = closeParen + 1;
    while (after < len && isSpace(clean[after])) after += 1;
    if (clean[after] !== terminator) continue;

    const prefix = inspectFunctionPrefix(clean, nameStart);
    if (!prefix.valid) continue;

    const entry = {
      name,
      returnType: prefix.returnType,
      params: input.slice(p + 1, closeParen).trim(),
      headerStart: prefix.headerStart,
      nameStart,
      line: lineAtOffset(input, nameStart),
    };
    if (kind === 'definition') {
      entry.open = after;
      entry.close = findMatchingBrace(clean, after);
    } else {
      entry.end = after;
    }
    results.push(entry);

    // Advance past the opening paren so we don't re-scan the same name.
    i = p + 1;
  }

  return results;
}

/**
 * Scan C function definitions (headers followed by `{ ... }`), excluding
 * control-flow keywords (`if`, `while`, `for`, `switch`, `else`, `return`,
 * etc.) and ignoring comments, string literals, and `#if 0` disabled blocks.
 *
 * @param {string} src
 * @param {{name?: string, namePattern?: RegExp}} [options]
 * @returns {Array<{name: string, returnType: string, params: string,
 *   headerStart: number, nameStart: number, line: number, open: number, close: number}>}
 */
export function scanCFunctionDefinitions(src, options = {}) {
  return scanCFunctions(src, 'definition', options);
}

/**
 * Scan C function declarations (headers followed by `;`), ignoring comments
 * and string literals.
 *
 * @param {string} src
 * @param {{name?: string, namePattern?: RegExp}} [options]
 * @returns {Array<{name: string, returnType: string, params: string,
 *   headerStart: number, nameStart: number, line: number, end: number}>}
 */
export function scanCFunctionDeclarations(src, options = {}) {
  return scanCFunctions(src, 'declaration', options);
}

/**
 * Locate the opening `{` and matching closing `}` offsets of a C function
 * definition in the original source. Indices are exact in `src`.
 *
 * @param {string} src
 * @param {string} name
 * @returns {{open: number, close: number, headerStart: number, nameStart: number,
 *   returnType: string, params: string, line: number} | null}
 */
export function findFunctionBody(src, name) {
  const defs = scanCFunctionDefinitions(src, { name });
  for (const def of defs) {
    if (def.close !== -1) {
      return {
        open: def.open,
        close: def.close,
        headerStart: def.headerStart,
        nameStart: def.nameStart,
        returnType: def.returnType,
        params: def.params,
        line: def.line,
      };
    }
  }
  return null;
}

/**
 * Find the first occurrence of a CMake keyword outside `#` comments and
 * double-quoted strings. Returns a RegExpExecArray-like match whose index is
 * aligned 1:1 with `src`, or `null`.
 *
 * @param {string} src
 * @param {string} keyword
 * @returns {RegExpExecArray | null}
 */
export function findCMakeKeyword(src, keyword) {
  const clean = stripCMakeComments(src, { keepStrings: false });
  const escaped = String(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`).exec(clean);
}
