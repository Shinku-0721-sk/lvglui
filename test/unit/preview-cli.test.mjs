// `preview --json` must emit one JSON document on stdout for both the launch
// and the failure path, and the launch must ask the window to watch ui_port.h.

import test from 'node:test';
import assert from 'node:assert/strict';

import { runPreview } from '../../cli/lvglui.mjs';

function previewCtx(overrides = {}) {
  return {
    ok: true,
    root: 'D:/proj',
    buildDir: 'D:/proj/.lvglui/build',
    uiDir: 'D:/proj/components/app_ui',
    portInclude: 'D:/proj/components/ui_port/include',
    display: { width: 240, height: 320 },
    pages: { supported: true },
    ...overrides,
  };
}

// Capture stdout synchronously; the exit flush callback is invoked inline so
// runPreview does not need a real process exit.
async function capture(run) {
  const chunks = [];
  const originalWrite = process.stdout.write;
  const originalError = console.error;
  process.stdout.write = (chunk, encoding, callback) => {
    if (typeof chunk === 'string') chunks.push(chunk);
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') done();
    return true;
  };
  console.error = () => {};
  try {
    const code = await run();
    return { code, output: chunks.join('') };
  } finally {
    process.stdout.write = originalWrite;
    console.error = originalError;
  }
}

test('preview --json prints the launch result and watches the ui_port include dir', async () => {
  const calls = [];
  const exits = [];
  const { code, output } = await capture(() => runPreview(
    { json: true, topmost: true, page: 'home' },
    {
      ctx: previewCtx(),
      preview: (ctx, options) => {
        calls.push({ ctx, options });
        return { ok: true, pid: 4242, args: ['--width', '240'], error: null };
      },
      exit: (value) => exits.push(value),
    },
  ));

  assert.equal(code, 0);
  assert.deepEqual(exits, [0]);
  const value = JSON.parse(output);
  assert.equal(value.ok, true);
  assert.equal(value.pid, 4242);
  assert.deepEqual(calls[0].options.extraWatch, [previewCtx().portInclude]);
  assert.equal(calls[0].options.topmost, true);
  assert.equal(calls[0].options.page, 'home');
});

test('preview --json omits extraWatch when the project has no ui_port include dir', async () => {
  let seen;
  const { code } = await capture(() => runPreview(
    { json: true },
    {
      ctx: previewCtx({ portInclude: null }),
      preview: (_ctx, options) => {
        seen = options;
        return { ok: true, pid: 1, args: [], error: null };
      },
      exit: () => {},
    },
  ));

  assert.equal(code, 0);
  assert.deepEqual(seen.extraWatch, []);
});

test('preview --json still emits a structured failure document', async () => {
  const exits = [];
  const { code, output } = await capture(() => runPreview(
    { json: true },
    {
      ctx: previewCtx(),
      preview: () => ({
        ok: false,
        pid: null,
        args: [],
        error: { stage: 'build', message: 'preview.exe build failed' },
      }),
      exit: (value) => exits.push(value),
    },
  ));

  assert.equal(code, 1);
  assert.deepEqual(exits, [], 'a failed preview must not exit the process');
  const value = JSON.parse(output);
  assert.equal(value.ok, false);
  assert.equal(value.error.stage, 'build');
});
