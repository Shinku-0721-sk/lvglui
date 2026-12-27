// Multi-page support: detect the optional `ui_page_*` contract in the UI
// sources and turn runtime page names into safe file names.
//
// The contract is three functions (no shared struct, so the host never needs
// the UI's headers):
//
//   int         ui_page_count(void);
//   const char *ui_page_name(int index);
//   lv_obj_t   *ui_page_show(int index, lv_obj_t *parent);
//
// All three must be defined for multi-page rendering. A project that defines
// none of them keeps the single-entry behaviour unchanged; a project that
// defines only some of them gets a precise problem list instead of a link
// error at build time.

import { readText } from './fsutil.mjs';
import { scanCFunctionDefinitions, stripCCommentsAndStrings } from './cscan.mjs';

function normalizeType(text) {
  return text.replace(/\s+/g, ' ').replace(/\s*\*\s*/g, '*').trim();
}

function normalizeParams(text) {
  return stripCCommentsAndStrings(text).replace(/\s+/g, ' ').trim();
}

const DEFINITIONS = [
  {
    key: 'count',
    symbol: 'ui_page_count',
    signature: 'int ui_page_count(void)',
    matches: (def) =>
      def.name === 'ui_page_count' &&
      !/\bstatic\b/.test(def.returnType) &&
      normalizeType(def.returnType) === 'int' &&
      /^(?:void)?$/.test(normalizeParams(def.params)),
  },
  {
    key: 'name',
    symbol: 'ui_page_name',
    signature: 'const char *ui_page_name(int index)',
    matches: (def) =>
      def.name === 'ui_page_name' &&
      !/\bstatic\b/.test(def.returnType) &&
      normalizeType(def.returnType) === 'const char*' &&
      /^int(?:\s+[A-Za-z_]\w*)?$/.test(normalizeParams(def.params)),
  },
  {
    key: 'show',
    symbol: 'ui_page_show',
    signature: 'lv_obj_t *ui_page_show(int index, lv_obj_t *parent)',
    matches: (def) =>
      def.name === 'ui_page_show' &&
      !/\bstatic\b/.test(def.returnType) &&
      normalizeType(def.returnType) === 'lv_obj_t*' &&
      /^int(?:\s+[A-Za-z_]\w*)?\s*,\s*lv_obj_t\s*\*(?:\s*[A-Za-z_]\w*)?$/.test(normalizeParams(def.params)),
  },
];

/**
 * Scan UI source files for the page contract.
 * @param {string[]} sources absolute paths of the UI component's .c files
 * @returns {{supported: boolean, found: string[], missing: string[],
 *   problems: string[]}}
 */
export function detectPages(sources) {
  const files = Array.isArray(sources) ? sources.filter((s) => typeof s === 'string' && s !== '') : [];
  const defs = [];
  const problems = [];

  for (const file of files) {
    try {
      // readText decodes UTF-8 and falls back to GBK, so Chinese comments in
      // GBK sources cannot corrupt string/comment scanning.
      const source = readText(file);
      if (source === null) {
        problems.push(`cannot read ${file}: file not found`);
        continue;
      }
      for (const def of scanCFunctionDefinitions(source, { namePattern: /^ui_page_(?:count|name|show)$/ })) {
        defs.push(def);
      }
    } catch (e) {
      problems.push(`cannot read ${file}: ${e.message}`);
    }
  }

  const found = [];
  const missing = [];
  for (const def of DEFINITIONS) {
    if (defs.some((item) => def.matches(item))) found.push(def.key);
    else missing.push(def.key);
  }

  if (found.length > 0 && found.length < DEFINITIONS.length) {
    const absent = DEFINITIONS.filter((def) => missing.includes(def.key));
    problems.push(
      `incomplete page contract: found ${found.join(', ')} but missing ${absent
        .map((def) => def.signature)
        .join(', ')}`,
    );
  }

  return { supported: found.length === DEFINITIONS.length, found, missing, problems };
}

/**
 * Turn a page name into a file-name-safe stem. Page names are free-form C
 * strings, so anything outside [A-Za-z0-9._-] becomes '-'.
 */
export function sanitizePageName(name, fallback = 'page') {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (raw === '') return fallback;
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned === '' ? fallback : cleaned;
}

/**
 * Assign unique, file-name-safe stems to page names, preserving order.
 * Duplicates get `-2`, `-3`, ... suffixes so no page silently overwrites
 * another page's PNG.
 * @param {string[]} names
 * @returns {string[]}
 */
export function pageFileStems(names) {
  const used = new Set();
  return names.map((name, index) => {
    const base = sanitizePageName(name, `page-${index}`);
    let stem = base;
    let n = 1;
    while (used.has(stem.toLowerCase())) {
      n += 1;
      stem = `${base}-${n}`;
    }
    used.add(stem.toLowerCase());
    return stem;
  });
}