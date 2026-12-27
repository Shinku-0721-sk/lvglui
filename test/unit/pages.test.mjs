import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectPages, pageFileStems, sanitizePageName } from '../../core/pages.mjs';

const COMPLETE = `
int ui_page_count(void) { return 2; }
const char *ui_page_name(int index) { return "a"; }
lv_obj_t *ui_page_show(int index, lv_obj_t *parent) { return NULL; }
`;

function writeSource(dir, name, text) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('no sources means no page contract and no problems', () => {
  const result = detectPages([]);
  assert.equal(result.supported, false);
  assert.deepEqual(result.found, []);
  assert.deepEqual(result.missing, ['count', 'name', 'show']);
  assert.deepEqual(result.problems, []);
});

test('all three functions define the contract', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui.c', COMPLETE);
  const result = detectPages([source]);
  assert.equal(result.supported, true);
  assert.deepEqual(result.found, ['count', 'name', 'show']);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.problems, []);
});

test('a partial contract reports the missing signature instead of failing at link time', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui.c', `
    int ui_page_count(void) { return 1; }
    const char *ui_page_name(int index) { return "a"; }
  `);
  const result = detectPages([source]);
  assert.equal(result.supported, false);
  assert.deepEqual(result.found, ['count', 'name']);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /incomplete page contract: found count, name/);
  assert.match(result.problems[0], /lv_obj_t \*ui_page_show\(int index, lv_obj_t \*parent\)/);
});

test('declarations without bodies do not satisfy the contract', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui_pages.h', `
    int ui_page_count(void);
    const char *ui_page_name(int index);
    lv_obj_t *ui_page_show(int index, lv_obj_t *parent);
  `);
  const result = detectPages([source]);
  assert.equal(result.supported, false);
  assert.deepEqual(result.problems, []);
});

test('unreadable sources are reported and skipped', (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, 'gone.c');
  const result = detectPages([missing]);
  assert.equal(result.supported, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /cannot read .*gone\.c/);
});

test('page names become file-name-safe stems', () => {
  assert.equal(sanitizePageName('home'), 'home');
  assert.equal(sanitizePageName('Home Page'), 'Home-Page');
  assert.equal(sanitizePageName('  '), 'page');
  assert.equal(sanitizePageName('??', 'fallback'), 'fallback');
  assert.equal(sanitizePageName('..'), 'page');
});

test('duplicate page names get distinct stems without reordering', () => {
  assert.deepEqual(pageFileStems(['home', 'home', 'Home', 'settings']),
    ['home', 'home-2', 'Home-3', 'settings']);
});

test('commented and string-literal ui_page_* definitions do not trigger the contract', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui.c', `
    /* int ui_page_count(void) { return 1; } */
    // const char *ui_page_name(int index) { return "x"; }
    const char *doc = "lv_obj_t *ui_page_show(int index, lv_obj_t *parent) { return NULL; }";
  `);
  const result = detectPages([source]);
  assert.equal(result.supported, false);
  assert.deepEqual(result.found, []);
  assert.deepEqual(result.problems, []);
});

test('page signatures with inline comments are still detected', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui.c', `
    int ui_page_count(/* none */ void) { return 2; }
    const char *ui_page_name(int idx) { return "home"; }
    lv_obj_t *ui_page_show(
      int idx,
      lv_obj_t *parent
    ) { return parent; }
  `);
  const result = detectPages([source]);
  assert.equal(result.supported, true);
  assert.deepEqual(result.problems, []);
});

test('page contract accepts int ui_page_count() without void, unnamed int, and excludes static', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui.c', `
    static int ui_page_count(void) { return 99; }
    int ui_page_count() { return 2; }
    const char *ui_page_name(int) { return "home"; }
    lv_obj_t *ui_page_show(int, lv_obj_t *) { return NULL; }
  `);
  const result = detectPages([source]);
  assert.equal(result.supported, true);
  assert.deepEqual(result.problems, []);

  const staticOnly = writeSource(dir, 'priv.c', `
    static int ui_page_count(void) { return 1; }
    static const char *ui_page_name(int i) { return "p"; }
    static lv_obj_t *ui_page_show(int i, lv_obj_t *p) { return p; }
  `);
  const privRes = detectPages([staticOnly]);
  assert.equal(privRes.supported, false);
  assert.deepEqual(privRes.found, []);
});

test('P1-20: #if 0 disabled ui_page_* definitions are ignored while #else branches stay active', (t) => {
  const dir = tempDir(t);
  const source = writeSource(dir, 'ui.c', `
    #if 0
    int ui_page_count(void) { return 1; }
    const char *ui_page_name(int index) { return "disabled"; }
    #endif
    #if 0
    lv_obj_t *ui_page_show(int index, lv_obj_t *parent) { return parent; }
    #else
    int ui_page_count(void) { return 2; }
    #endif
  `);
  const result = detectPages([source]);
  assert.equal(result.supported, false);
  assert.deepEqual(result.found, ['count']);
  assert.deepEqual(result.missing, ['name', 'show']);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /missing const char \*ui_page_name\(int index\)/);
  assert.match(result.problems[0], /lv_obj_t \*ui_page_show\(int index, lv_obj_t \*parent\)/);
});

test('P1-20: GBK-encoded sources decode correctly and do not let trail bytes break parsing', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'ui_gbk.c');
  // 0x81 0x5C is GBK '乗'. Decoded as UTF-8 the trail byte becomes a
  // backslash before the newline, which would extend the // comment and
  // swallow ui_page_name() without the GBK fallback.
  const gbkChar = Buffer.from([0x81, 0x5c]);
  const buf = Buffer.concat([
    Buffer.from('int ui_page_count(void) { return 1; }\n// ', 'ascii'),
    gbkChar,
    Buffer.from('\nconst char *ui_page_name(int index) { return "主页"; }\nlv_obj_t *ui_page_show(int index, lv_obj_t *parent) { return NULL; }\n', 'ascii'),
  ]);
  fs.writeFileSync(file, buf);
  const result = detectPages([file]);
  assert.equal(result.supported, true, result.problems.join('; '));
  assert.deepEqual(result.found, ['count', 'name', 'show']);
  assert.deepEqual(result.problems, []);
});