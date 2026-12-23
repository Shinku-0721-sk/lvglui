// End-to-end gesture integration on the committed `gestures` fixture: a real
// MSVC + LVGL 9.6 build driven through the CLI (--gesture, --tap) and the MCP
// server (render_ui gestures). The fixture exposes named widgets whose visible
// state is asserted from the per-step widget trees:
//   scroll.box      vertical scroll container (scrollX/scrollY offsets)
//   ctrl.slider     horizontal slider dragged by `drag`
//   ctrl.hold       button writing ctrl.hold_status "long"/"short"
//   ctrl.swipe_area non-scrollable area writing ctrl.gesture_status direction
//   ctrl.timer_btn  button arming a 150 ms timer on ctrl.timer_status

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

import { shotExeName } from '../../core/platform.mjs';
import { ensureFixture, runCli } from './helpers/fixture.mjs';

const fx = ensureFixture('gestures');
const SKIP = fx.skip ?? false;
const SERVER = path.resolve(import.meta.dirname, '../../cli/lvglui-mcp.mjs');
const ROOT = path.resolve(import.meta.dirname, '../..');

const HOLD = { x: 185, y: 80 };
const TIMER_BTN = { x: 70, y: 302 };
const SLIDER_DRAG = 'drag:145,28,225,28';
const SCROLL_DRAG = 'drag:70,200,70,60,10f,1f';
const SCROLL_SWIPE = 'swipe:70,190,70,50';

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function findNamed(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.name === name) return node;
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const hit = findNamed(child, name);
    if (hit) return hit;
  }
  return null;
}

function requireNamed(node, name) {
  const hit = findNamed(node, name);
  assert.ok(hit, `missing named widget ${JSON.stringify(name)}`);
  return hit;
}

function readTree(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function stepTree(outDir, step) {
  return readTree(path.join(outDir, step.tree));
}

function render(outDir, extra, { build = false } = {}) {
  const args = ['render', '--project', fx.projectDir, '--out', outDir, '--frames', '1', '--json', ...extra];
  if (!build) args.splice(args.length - extra.length, 0, '--no-build');
  const run = runCli(args);
  assert.equal(run.status, 0, `CLI failed (exit ${run.status})\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  return run.json();
}

function ensureBuilt() {
  if (fs.existsSync(path.join(fx.buildDir, shotExeName()))) return;
  const built = runCli(['build', '--project', fx.projectDir, '--width', '240', '--height', '320']);
  assert.equal(built.status, 0, `warm build failed\nexit ${built.status}\n${built.stdout}\n${built.stderr}`);
}

function startServer() {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pending = new Map();
  const lines = [];
  let nextId = 1;
  let stderr = '';
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    lines.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  return {
    child,
    get stderr() {
      return stderr;
    },
    get lines() {
      return lines;
    },
    request(method, params) {
      const id = nextId++;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}; stderr=${stderr}`));
        }, 180_000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return promise;
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

test('gestures CLI: longpress, tap, swipe directions and wait advance LVGL state', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  const out = path.join(fx.outDir, 'gestures-cli');

  // First run builds the fixture (and proves the default rebuild path with a
  // new gesture); every later call reuses that binary.
  const hold = render(out, ['--gesture', `longpress:${HOLD.x},${HOLD.y},600ms`], { build: true });
  assert.deepEqual(hold.interaction.steps.map((step) => step.type), ['longpress']);
  assert.deepEqual(hold.meta.interaction, hold.interaction);
  const holdStep = hold.interaction.steps[0];
  assert.deepEqual(
    {
      step: holdStep.step,
      type: holdStep.type,
      x: holdStep.x,
      y: holdStep.y,
      holdMs: holdStep.holdMs,
      waitMs: holdStep.waitMs,
      atMs: holdStep.atMs,
      releaseMs: holdStep.releaseMs,
      captureMs: holdStep.captureMs,
      png: holdStep.png,
      tree: holdStep.tree,
    },
    {
      step: 1,
      type: 'longpress',
      x: HOLD.x,
      y: HOLD.y,
      holdMs: 600,
      waitMs: 0,
      atMs: 33,
      releaseMs: 633,
      captureMs: 633,
      png: 'taps/step-1.png',
      tree: 'taps/step-1.json',
    },
  );
  assert.equal('holdFrames' in holdStep, false);
  assert.equal(requireNamed(readTree(hold.treePath).root, 'ctrl.hold_status').text, 'long');
  assert.equal(holdStep.sha256, sha256(path.join(out, holdStep.png)));
  assert.equal(hold.meta.png.sha256, holdStep.sha256);

  // Frames conversion plus a wait: 15f = 495 ms (still a long press) + 1f wait.
  const holdFrames = render(out, [
    '--no-build', '--gesture', `longpress:${HOLD.x},${HOLD.y},15f,1f`,
  ]);
  const holdFramesStep = holdFrames.interaction.steps[0];
  assert.equal(holdFramesStep.holdFrames, 15);
  assert.equal(holdFramesStep.holdMs, 495);
  assert.equal(holdFramesStep.waitFrames, 1);
  assert.equal(holdFramesStep.waitMs, 33);
  assert.equal(holdFramesStep.releaseMs, 33 + 495);
  assert.equal(holdFramesStep.captureMs, 33 + 495 + 33);
  assert.equal(requireNamed(readTree(holdFrames.treePath).root, 'ctrl.hold_status').text, 'long');

  // A short tap (gesture channel and legacy --tap channel) writes "short".
  const tapGesture = render(out, ['--no-build', '--gesture', `tap:${HOLD.x},${HOLD.y}`]);
  const tapStep = tapGesture.interaction.steps[0];
  assert.equal(tapStep.type, 'tap');
  assert.equal(tapStep.waitMs, 0);
  assert.equal(tapStep.atMs, 33);
  assert.equal(tapStep.captureMs, 33);
  assert.equal(requireNamed(readTree(tapGesture.treePath).root, 'ctrl.hold_status').text, 'short');

  const legacyTap = render(out, ['--no-build', '--tap', `${HOLD.x},${HOLD.y}`]);
  assert.equal(legacyTap.interaction.steps[0].type, 'tap');
  assert.equal(requireNamed(readTree(legacyTap.treePath).root, 'ctrl.hold_status').text, 'short');

  // Four fast swipes inside the non-scrollable area fire LVGL's direction
  // gesture; the first also checks durationFrames + waitFrames metadata.
  const swipes = render(out, [
    '--no-build',
    '--gesture', 'swipe:212,180,150,180,6f,1f',
    '--gesture', 'swipe:185,215,185,145,200ms',
    '--gesture', 'swipe:150,160,212,160,200ms',
    '--gesture', 'swipe:185,145,185,215,200ms',
  ]);
  assert.deepEqual(swipes.interaction.steps.map((step) => step.type), ['swipe', 'swipe', 'swipe', 'swipe']);
  const firstSwipe = swipes.interaction.steps[0];
  assert.equal(firstSwipe.durationFrames, 6);
  assert.equal(firstSwipe.durationMs, 198);
  assert.equal(firstSwipe.waitFrames, 1);
  assert.equal(firstSwipe.waitMs, 33);
  assert.equal(firstSwipe.releaseMs, 33 + 198);
  assert.equal(firstSwipe.captureMs, 33 + 198 + 33);
  assert.equal(swipes.interaction.steps[1].atMs, firstSwipe.captureMs);
  assert.deepEqual(
    swipes.interaction.steps.map((step) => requireNamed(stepTree(out, step).root, 'ctrl.gesture_status').text),
    ['left', 'up', 'right', 'down'],
  );
  assert.deepEqual(
    swipes.interaction.steps.map(({ x1, y1, x2, y2 }) => [x1, y1, x2, y2]),
    [[212, 180, 150, 180], [185, 215, 185, 145], [150, 160, 212, 160], [185, 145, 185, 215]],
  );
  for (const step of swipes.interaction.steps) {
    assert.equal(step.sha256, sha256(path.join(out, step.png)));
  }
  assert.equal(swipes.meta.png.sha256, sha256(path.join(out, 'shot.png')));

  // Tap + wait: the 150 ms one-shot timer fires only after the wait advances
  // the virtual clock. The exact argv interleaving is kept in both orders.
  const timer = render(out, [
    '--no-build', '--tap', `${TIMER_BTN.x},${TIMER_BTN.y}`, '--gesture', 'wait:200ms',
  ]);
  assert.deepEqual(timer.interaction.steps.map((step) => step.type), ['tap', 'wait']);
  const tapTimerStep = timer.interaction.steps[0];
  const waitTimerStep = timer.interaction.steps[1];
  assert.equal(tapTimerStep.atMs, 33);
  assert.equal(tapTimerStep.captureMs, 33);
  assert.equal(waitTimerStep.atMs, 33);
  assert.equal(waitTimerStep.waitMs, 200);
  assert.equal(waitTimerStep.captureMs, 233);
  assert.equal(requireNamed(stepTree(out, tapTimerStep).root, 'ctrl.timer_status').text, 'pending');
  assert.equal(requireNamed(stepTree(out, waitTimerStep).root, 'ctrl.timer_status').text, 'done');
  assert.equal(requireNamed(readTree(timer.treePath).root, 'ctrl.timer_status').text, 'done');

  const waitFirst = render(out, [
    '--no-build', '--gesture', 'wait:3f', '--tap', `${TIMER_BTN.x},${TIMER_BTN.y},50ms`,
  ]);
  assert.deepEqual(waitFirst.interaction.steps.map((step) => step.type), ['wait', 'tap']);
  assert.equal(waitFirst.interaction.steps[0].waitFrames, 3);
  assert.equal(waitFirst.interaction.steps[0].waitMs, 99);
  assert.equal(waitFirst.interaction.steps[0].atMs, 33);
  assert.equal(waitFirst.interaction.steps[0].captureMs, 132);
  assert.equal(waitFirst.interaction.steps[1].atMs, 132);
  assert.equal(waitFirst.interaction.steps[1].waitMs, 50);
  assert.equal(waitFirst.interaction.steps[1].captureMs, 182);
  assert.equal(requireNamed(readTree(waitFirst.treePath).root, 'ctrl.timer_status').text, 'pending');

  const invalid = runCli([
    'render', '--project', fx.projectDir, '--out', out, '--json',
    '--gesture', 'swipe:10,10,10,10',
  ]);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /--gesture/);

  // Out-of-bounds screen coordinates are checked once the display is known,
  // and still surface as JSON stage "taps" (exit 2).
  const outOfBounds = runCli([
    'render', '--project', fx.projectDir, '--out', out, '--no-build', '--json',
    '--gesture', 'tap:240,0',
  ]);
  assert.equal(outOfBounds.status, 2, outOfBounds.stderr);
  assert.equal(outOfBounds.json().error.stage, 'taps');
  assert.match(outOfBounds.json().error.message, /within 240x320/);

  const withPages = runCli([
    'render', '--project', fx.projectDir, '--all-pages', '--gesture', 'wait:10ms',
  ]);
  assert.equal(withPages.status, 2);
  assert.match(withPages.stderr, /--all-pages/);
});

test('gestures CLI: drag vs swipe scrolling, slider drag and tree scroll offsets', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  ensureBuilt();
  const out = path.join(fx.outDir, 'gestures-scroll');

  // A wait-only gesture must not create the virtual pointer: the LVGL heap
  // numbers stay identical to a plain static render.
  const baseline = render(path.join(fx.outDir, 'gestures-mem-baseline'), ['--no-build']);
  const waited = render(path.join(fx.outDir, 'gestures-mem-wait'), ['--no-build', '--gesture', 'wait:100ms']);
  assert.deepEqual(waited.memory, baseline.memory);

  // Precise drag: scrolls, then stays put (4 zero-velocity settle frames kill
  // LVGL's scroll throw). Step 2 waits 300 ms and must see the same offset.
  const dragged = render(out, [
    '--no-build', '--gesture', SCROLL_DRAG, '--gesture', 'wait:300ms',
  ]);
  const dragStep = dragged.interaction.steps[0];
  const waitStep = dragged.interaction.steps[1];
  assert.deepEqual(
    {
      step: dragStep.step,
      type: dragStep.type,
      x1: dragStep.x1,
      y1: dragStep.y1,
      x2: dragStep.x2,
      y2: dragStep.y2,
      durationFrames: dragStep.durationFrames,
      durationMs: dragStep.durationMs,
      settleMs: dragStep.settleMs,
      waitFrames: dragStep.waitFrames,
      waitMs: dragStep.waitMs,
      atMs: dragStep.atMs,
      releaseMs: dragStep.releaseMs,
      captureMs: dragStep.captureMs,
      png: dragStep.png,
      tree: dragStep.tree,
    },
    {
      step: 1,
      type: 'drag',
      x1: 70,
      y1: 200,
      x2: 70,
      y2: 60,
      durationFrames: 10,
      durationMs: 330,
      settleMs: 132,
      waitFrames: 1,
      waitMs: 33,
      atMs: 33,
      releaseMs: 33 + 330 + 132,
      captureMs: 33 + 330 + 132 + 33,
      png: 'taps/step-1.png',
      tree: 'taps/step-1.json',
    },
  );
  assert.equal(waitStep.type, 'wait');
  assert.equal(waitStep.atMs, dragStep.captureMs);
  assert.equal(waitStep.captureMs, dragStep.captureMs + 300);
  const dragTree = stepTree(out, dragStep);
  const waitTree = stepTree(out, waitStep);
  const dragBox = requireNamed(dragTree.root, 'scroll.box');
  const waitBox = requireNamed(waitTree.root, 'scroll.box');
  assert.equal(dragBox.scrollable, true);
  assert.equal(dragBox.scrollX, 0);
  assert.ok(dragBox.scrollY > 0, `drag did not scroll: scrollY=${dragBox.scrollY}`);
  assert.equal(waitBox.scrollX, 0);
  assert.equal(waitBox.scrollY, dragBox.scrollY, 'drag offset drifted after release');
  assert.equal(waitBox.scrollable, true);
  const finalTree = readTree(dragged.treePath);
  assert.equal(requireNamed(finalTree.root, 'scroll.box').scrollY, dragBox.scrollY);
  assert.equal(requireNamed(finalTree.root, 'scroll.box').scrollX, 0);
  const nonScroll = requireNamed(dragTree.root, 'ctrl.swipe_area');
  assert.equal(nonScroll.scrollable, false);
  assert.equal('scrollX' in nonScroll, false);
  assert.equal('scrollY' in nonScroll, false);
  assert.equal(dragStep.sha256, sha256(path.join(out, dragStep.png)));
  assert.equal(waitStep.sha256, sha256(path.join(out, waitStep.png)));
  assert.equal(dragged.meta.png.sha256, waitStep.sha256);
  assert.equal(dragged.meta.png.sha256, sha256(path.join(out, 'shot.png')));

  // Fast swipe: release keeps velocity, so the 300 ms wait keeps scrolling.
  const swiped = render(out, [
    '--no-build', '--gesture', SCROLL_SWIPE, '--gesture', 'wait:300ms',
  ]);
  const swipeStep = swiped.interaction.steps[0];
  assert.equal(swipeStep.type, 'swipe');
  assert.equal(swipeStep.durationMs, 200);
  assert.equal(swipeStep.waitMs, 0);
  assert.equal(swipeStep.atMs, 33);
  assert.equal(swipeStep.releaseMs, 233);
  assert.equal(swipeStep.captureMs, 233);
  assert.equal('settleMs' in swipeStep, false);
  const beforeWait = requireNamed(stepTree(out, swipeStep).root, 'scroll.box');
  const afterWait = requireNamed(readTree(swiped.treePath).root, 'scroll.box');
  assert.equal(beforeWait.scrollX, 0);
  assert.equal(afterWait.scrollX, 0);
  assert.ok(beforeWait.scrollY > 0, `swipe did not scroll: scrollY=${beforeWait.scrollY}`);
  assert.ok(
    afterWait.scrollY > beforeWait.scrollY,
    `swipe lost inertia: step1=${beforeWait.scrollY}, after 300ms=${afterWait.scrollY}`,
  );

  // Dragging the horizontal slider changes its value significantly.
  const slider = render(out, ['--no-build', '--gesture', SLIDER_DRAG]);
  const sliderStep = slider.interaction.steps[0];
  assert.equal(sliderStep.type, 'drag');
  assert.equal(sliderStep.durationMs, 330);
  assert.equal(sliderStep.settleMs, 132);
  assert.equal(sliderStep.waitMs, 0);
  assert.equal(sliderStep.releaseMs, 33 + 330 + 132);
  assert.equal(sliderStep.captureMs, sliderStep.releaseMs);
  assert.equal('durationFrames' in sliderStep, false);
  const sliderNode = requireNamed(readTree(slider.treePath).root, 'ctrl.slider');
  assert.ok(sliderNode.value > 50, `slider drag did not move value: ${sliderNode.value}`);
});

test('gestures: durations that are not multiples of 33ms interpolate by elapsed time', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, () => {
  ensureBuilt();
  const out = path.join(fx.outDir, 'gestures-rem');

  // 65ms = 33ms + 32ms. The endpoint is only reached on the final 32ms partial
  // tick, and the release keeps the per-ms velocity (no extra zero-velocity
  // read), so a wait must keep scrolling the container.
  const swiped = render(out, [
    '--gesture', 'swipe:70,190,70,50,65ms',
    '--gesture', 'wait:300ms',
  ]);
  const swipeStep = swiped.interaction.steps[0];
  assert.equal(swipeStep.durationMs, 65);
  assert.equal(swipeStep.releaseMs, 33 + 65);
  assert.equal(swipeStep.captureMs, 33 + 65);
  const swipeRelease = requireNamed(stepTree(out, swipeStep).root, 'scroll.box');
  const swipeFinal = requireNamed(readTree(swiped.treePath).root, 'scroll.box');
  assert.equal(swipeRelease.scrollX, 0);
  assert.ok(swipeRelease.scrollY > 0, `65ms swipe did not scroll: scrollY=${swipeRelease.scrollY}`);
  assert.ok(
    swipeFinal.scrollY > swipeRelease.scrollY,
    `65ms swipe lost its release velocity: ${swipeRelease.scrollY} -> ${swipeFinal.scrollY}`,
  );

  // The same short duration still triggers LVGL's direction gesture on the
  // non-scrollable area, proving the endpoint was delivered on the partial tick.
  const direction = render(out, ['--gesture', 'swipe:185,145,185,215,65ms']);
  assert.equal(direction.interaction.steps[0].durationMs, 65);
  assert.equal(requireNamed(readTree(direction.treePath).root, 'ctrl.gesture_status').text, 'down');

  // A drag at the same short duration keeps the precise-landing contract: after
  // the endpoint is reached, the 132ms settle kills the throw, so a 300ms wait
  // must not move the container any further.
  const dragged = render(out, [
    '--gesture', 'drag:70,200,70,60,65ms',
    '--gesture', 'wait:300ms',
  ]);
  const dragStep = dragged.interaction.steps[0];
  assert.equal(dragStep.durationMs, 65);
  assert.equal(dragStep.settleMs, 132);
  assert.equal(dragStep.releaseMs, 33 + 65 + 132);
  const dragRelease = requireNamed(stepTree(out, dragStep).root, 'scroll.box');
  const dragFinal = requireNamed(readTree(dragged.treePath).root, 'scroll.box');
  assert.ok(dragRelease.scrollY > 0, `65ms drag did not scroll: scrollY=${dragRelease.scrollY}`);
  assert.equal(dragFinal.scrollY, dragRelease.scrollY, '65ms drag drifted after release');
  assert.equal(dragFinal.scrollX, 0);
});

test('MCP render_ui drives gestures end to end and rejects taps+gestures', {
  skip: SKIP,
  timeout: 15 * 60 * 1000,
}, async () => {
  ensureBuilt();
  const outDir = path.join(fx.outDir, 'gestures-mcp');
  const srv = startServer();
  try {
    await srv.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });

    const dragged = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        project: fx.projectDir,
        frames: 1,
        rebuild: false,
        outDir,
        gestures: [
          { type: 'drag', x1: 70, y1: 200, x2: 70, y2: 60, durationFrames: 10, waitMs: 0 },
          { type: 'wait', waitMs: 300 },
        ],
      },
    });
    assert.equal(dragged.error, undefined, JSON.stringify(dragged));
    assert.equal(dragged.result.isError, false, JSON.stringify(dragged.result));
    const image = dragged.result.content.find((part) => part.type === 'image');
    assert.ok(image && image.mimeType === 'image/png' && image.data.length > 1000);
    const body = JSON.parse(dragged.result.content.find((part) => part.type === 'text').text);
    assert.equal(body.ok, true);
    assert.deepEqual(body.interaction.steps.map((step) => step.type), ['drag', 'wait']);
    assert.deepEqual(body.meta.interaction, body.interaction);
    const dragStep = body.interaction.steps[0];
    assert.equal(dragStep.durationFrames, 10);
    assert.equal(dragStep.durationMs, 330);
    assert.equal(dragStep.settleMs, 132);
    assert.equal(dragStep.waitMs, 0);
    assert.equal(dragStep.atMs, 33);
    assert.equal(dragStep.releaseMs, 495);
    assert.equal(dragStep.captureMs, 495);
    const waitStep = body.interaction.steps[1];
    assert.equal(waitStep.atMs, 495);
    assert.equal(waitStep.captureMs, 795);
    const step1Box = requireNamed(readTree(path.join(outDir, dragStep.tree)).root, 'scroll.box');
    const finalBox = requireNamed(body.tree.root, 'scroll.box');
    assert.ok(step1Box.scrollY > 0, `MCP drag did not scroll: ${step1Box.scrollY}`);
    assert.equal(finalBox.scrollY, step1Box.scrollY);
    assert.equal(finalBox.scrollX, 0);
    assert.equal(body.meta.png.sha256, waitStep.sha256);
    assert.equal(waitStep.sha256, sha256(path.join(outDir, waitStep.png)));

    // gestures also carries a plain tap + wait (timer label pending -> done).
    const timer = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        project: fx.projectDir,
        frames: 1,
        rebuild: false,
        outDir,
        gestures: [
          { type: 'tap', x: TIMER_BTN.x, y: TIMER_BTN.y },
          { type: 'wait', waitMs: 200 },
        ],
      },
    });
    assert.equal(timer.error, undefined, JSON.stringify(timer));
    assert.equal(timer.result.isError, false, JSON.stringify(timer.result));
    const timerBody = JSON.parse(timer.result.content.find((part) => part.type === 'text').text);
    assert.deepEqual(timerBody.interaction.steps.map((step) => step.type), ['tap', 'wait']);
    assert.equal(timerBody.interaction.steps[0].x, TIMER_BTN.x);
    assert.equal(timerBody.interaction.steps[0].y, TIMER_BTN.y);
    assert.equal(timerBody.interaction.steps[0].waitMs, 0);
    assert.equal(
      requireNamed(readTree(path.join(outDir, timerBody.interaction.steps[0].tree)).root, 'ctrl.timer_status').text,
      'pending',
    );
    assert.equal(requireNamed(timerBody.tree.root, 'ctrl.timer_status').text, 'done');

    const both = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        project: fx.projectDir,
        taps: [{ x: HOLD.x, y: HOLD.y }],
        gestures: [{ type: 'longpress', x: HOLD.x, y: HOLD.y }],
      },
    });
    assert.equal(both.error, undefined);
    assert.equal(both.result.isError, true);
    const bothBody = JSON.parse(both.result.content.find((part) => part.type === 'text').text);
    assert.equal(bothBody.ok, false);
    assert.equal(bothBody.stage, 'taps');
    assert.match(bothBody.message, /cannot be combined/);

    const outOfBounds = await srv.request('tools/call', {
      name: 'render_ui',
      arguments: {
        project: fx.projectDir,
        frames: 1,
        rebuild: false,
        outDir,
        gestures: [{ type: 'tap', x: 240, y: 0 }],
      },
    });
    assert.equal(outOfBounds.error, undefined);
    assert.equal(outOfBounds.result.isError, true);
    const boundsBody = JSON.parse(outOfBounds.result.content.find((part) => part.type === 'text').text);
    assert.equal(boundsBody.ok, false);
    assert.equal(boundsBody.stage, 'taps');
    assert.match(boundsBody.message, /within 240x320/);
  } finally {
    await srv.close();
  }
  assert.equal(srv.stderr, '', `MCP server wrote to stderr:\n${srv.stderr}`);
});
