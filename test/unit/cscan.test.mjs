import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findCMakeKeyword,
  findFunctionBody,
  lineAtOffset,
  scanCFunctionDeclarations,
  scanCFunctionDefinitions,
  scanCIncludes,
  stripCComments,
  stripCCommentsAndStrings,
  stripCMakeComments,
} from '../../core/cscan.mjs';

function assertOffsetInvariant(src, cleaned) {
  assert.equal(cleaned.length, src.length, 'stripped length must match original length 1:1');
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\n' || src[i] === '\r') {
      assert.equal(cleaned[i], src[i], `newline mismatch at offset ${i}`);
    }
  }
}

test('stripCCommentsAndStrings preserves length and newlines across comments, strings and chars', () => {
  const src = [
    '// line comment with "quote" and /*',
    'const char *a = "hello // not comment /* nope */ \\"quoted\\" \\\\";',
    'const char *b = "line1 \\',
    'line2";',
    "char c = '\\''; char d = '\\\\'; char e = '\"'; /* block",
    'comment with "str" and // line */ int x = 1;',
    '// continued \\',
    'still comment',
    'int y = 2;',
    '',
  ].join('\r\n');

  const stripped = stripCCommentsAndStrings(src);
  assertOffsetInvariant(src, stripped);
  assert.doesNotMatch(stripped, /not comment|quoted|line1|line2|still comment|block/);
  assert.match(stripped, /const char \*a = /);
  assert.match(stripped, /int x = 1;/);
  assert.match(stripped, /int y = 2;/);
});

test('stripCComments keeps string literals verbatim and ignores comment markers inside them', () => {
  const src = 'const char *url = "http://example.com/*x*/"; // real comment\nint ok = 1;\n';
  const stripped = stripCComments(src);
  assertOffsetInvariant(src, stripped);
  assert.match(stripped, /"http:\/\/example\.com\/\*x\*\/"/);
  assert.doesNotMatch(stripped, /real comment/);
  assert.match(stripped, /int ok = 1;/);
});

test('stripCMakeComments preserves # inside double-quoted strings and exact offsets', () => {
  const src = [
    '# SRC_DIRS "ignored.c"',
    'set(LABEL "color #ff0000 \\"ok\\"") # trailing comment',
    'idf_component_register(SRCS "ui.c" # "commented.c"',
    '    INCLUDE_DIRS ".")',
    '',
  ].join('\n');

  const keep = stripCMakeComments(src, { keepStrings: true });
  assertOffsetInvariant(src, keep);
  assert.doesNotMatch(keep, /SRC_DIRS|ignored\.c|trailing comment|commented\.c/);
  assert.match(keep, /"color #ff0000 \\"ok\\""/);
  assert.match(keep, /SRCS "ui\.c"/);

  const blank = stripCMakeComments(src, { keepStrings: false });
  assertOffsetInvariant(src, blank);
  assert.doesNotMatch(blank, /color|#ff0000|ui\.c|SRC_DIRS/);
  assert.match(blank, /SRCS/);
  assert.match(blank, /INCLUDE_DIRS/);
});

test('scanCIncludes ignores commented and string-embedded includes with exact line numbers', () => {
  const src = [
    '/* #include "driver/spi.h" */',
    '// #include "esp_log.h"',
    'const char *s = "\\n#include \\"driver/i2c.h\\"";',
    'const char *m = "hello',
    '#include \\"driver/uart.h\\"";',
    '/* lead */ #include "driver/gpio.h"',
    '  #include <lvgl.h>',
    '',
  ].join('\n');

  const includes = scanCIncludes(src);
  assert.deepEqual(
    includes.map((h) => ({ target: h.target, line: h.line })),
    [
      { target: 'driver/gpio.h', line: 6 },
      { target: 'lvgl.h', line: 7 },
    ],
  );
  assert.equal(lineAtOffset(src, includes[0].index), 6);
});

test('scanCFunctionDefinitions excludes control-flow calls and handles multiline/static headers', () => {
  const src = [
    '/* void ui_port_commented(void) {} */',
    '// int ui_port_line_comment(void) { return 0; }',
    'const char *fake = "int ui_port_in_string(void) { return 0; }";',
    'float ui_port_declared_only(void);',
    '#include "ui_port.h"',
    'static inline const char *',
    'ui_port_get_label(',
    '    int index /* item index */',
    ')',
    '{',
    '    if (ui_port_is_ready()) {',
    '        return "ok";',
    '    }',
    '    while (ui_port_poll()) {',
    '        break;',
    '    }',
    '    switch (ui_port_mode()) {',
    '        default: break;',
    '    }',
    '    MACRO(ui_port_macro_arg()) {',
    '        return "nope";',
    '    }',
    '    return "fallback";',
    '}',
    'LV_FONT_DECLARE(my_font)',
    'int ui_port_get_value(void) { return 42; }',
    '',
  ].join('\n');

  const defs = scanCFunctionDefinitions(src, { namePattern: /^ui_port_/ });
  assert.deepEqual(defs.map((d) => d.name), ['ui_port_get_label', 'ui_port_get_value']);
  assert.equal(defs[0].line, 7);
  assert.equal(defs[1].line, 26);

  const decls = scanCFunctionDeclarations(src, { namePattern: /^ui_port_/ });
  assert.deepEqual(decls.map((d) => d.name), ['ui_port_declared_only']);
  assert.equal(decls[0].line, 4);
});

test('findFunctionBody skips commented decoy definitions and aligns offsets 1:1', () => {
  const src = [
    '/* void ui_theme_init(lv_obj_t *root) { old(); } */',
    'void ui_theme_init(lv_obj_t *root)',
    '{',
    '    const char *s = "} not the end";',
    '    /* } also not the end */',
    '    (void)root;',
    '}',
    '',
  ].join('\n');

  const body = findFunctionBody(src, 'ui_theme_init');
  assert.ok(body);
  assert.equal(body.line, 2);
  assert.equal(src[body.open], '{');
  assert.equal(src[body.close], '}');
  assert.equal(src.slice(body.open, body.close + 1), [
    '{',
    '    const char *s = "} not the end";',
    '    /* } also not the end */',
    '    (void)root;',
    '}',
  ].join('\n'));
});

test('findCMakeKeyword ignores comments and quoted strings with 1:1 offset alignment', () => {
  const src = [
    '# SRC_DIRS should be ignored',
    'message(STATUS "SRCS is mentioned here")',
    'idf_component_register(',
    '    SRCS "ui.c"',
    ')',
    '',
  ].join('\n');

  assert.equal(findCMakeKeyword(src, 'SRC_DIRS'), null);
  const match = findCMakeKeyword(src, 'SRCS');
  assert.ok(match);
  assert.equal(src.slice(match.index, match.index + 4), 'SRCS');
  assert.equal(lineAtOffset(src, match.index), 4);
});

test('cscan handles leading UTF-8 BOM with 1:1 offset alignment for C and CMake', () => {
  const cSrc = '\uFEFF#include "driver/gpio.h"\nvoid ui_start(void) { return; }\n';
  const stripped = stripCComments(cSrc);
  assertOffsetInvariant(cSrc, stripped);
  const includes = scanCIncludes(cSrc);
  assert.deepEqual(includes.map((h) => ({ target: h.target, line: h.line, index: h.index })), [
    { target: 'driver/gpio.h', line: 1, index: 1 },
  ]);
  const defs = scanCFunctionDefinitions(cSrc, { name: 'ui_start' });
  assert.equal(defs.length, 1);
  assert.equal(defs[0].line, 2);
  assert.equal(cSrc[defs[0].open], '{');
  assert.equal(cSrc[defs[0].close], '}');

  const cmakeSrc = '\uFEFFidf_component_register(SRCS "ui.c")\n';
  const kw = findCMakeKeyword(cmakeSrc, 'SRCS');
  assert.ok(kw);
  assert.equal(cmakeSrc.slice(kw.index, kw.index + 4), 'SRCS');
  assert.equal(lineAtOffset(cmakeSrc, kw.index), 1);
});
