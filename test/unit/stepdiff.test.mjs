import test from 'node:test';
import assert from 'node:assert/strict';

import { buildInteractiveTree, compactTree } from '../../core/tree.mjs';
import {
  MAX_CHANGES_PER_STEP,
  MAX_EXPECTATIONS,
  buildStepDiffs,
  diffTrees,
  evaluateExpectations,
  validateExpectations,
} from '../../core/stepdiff.mjs';

test('buildInteractiveTree drops decorative containers and keeps meaningful nodes', () => {
  const tree = {
    nodes: 12,
    truncated: false,
    root: {
      name: '',
      cls: 'lv_obj',
      x: 0, y: 0, w: 240, h: 320, absX: 0, absY: 0,
      selfW: 240, selfH: 320, overflow: false, scrollable: false, hidden: false,
      children: [
        // Pure anonymous decorative wrapper (dropped, but its meaningful children survive).
        {
          name: '', cls: 'lv_obj', x: 0, y: 0, w: 240, h: 100, absX: 0, absY: 0,
          selfW: 240, selfH: 100, overflow: false, scrollable: false, hidden: false,
          children: [
            {
              name: '', cls: 'lv_obj', x: 4, y: 4, w: 232, h: 92, absX: 4, absY: 4,
              selfW: 232, selfH: 92, overflow: false, scrollable: false, hidden: false,
              children: [],
            },
            {
              name: 'lbl_title', cls: 'lv_label', x: 10, y: 10, w: 100, h: 20, absX: 10, absY: 10,
              selfW: 100, selfH: 20, overflow: false, scrollable: false, hidden: false,
              text: 'Hello',
              children: [],
            },
            {
              name: '', cls: 'lv_label', x: 10, y: 36, w: 80, h: 16, absX: 10, absY: 36,
              selfW: 80, selfH: 16, overflow: false, scrollable: false, hidden: false,
              text: 'anon text',
              children: [],
            },
          ],
        },
        // Anonymous label with empty text (dropped).
        {
          name: '', cls: 'lv_label', x: 0, y: 0, w: 10, h: 10, absX: 0, absY: 0,
          selfW: 10, selfH: 10, overflow: false, scrollable: false, hidden: false,
          text: '',
          children: [],
        },
        // Clickable anonymous icon button (kept).
        {
          name: '', cls: 'lv_button', x: 200, y: 10, w: 30, h: 30, absX: 200, absY: 10,
          selfW: 30, selfH: 30, overflow: false, scrollable: false, hidden: false,
          clickable: true,
          children: [],
        },
        // Anonymous switch with checked state (kept).
        {
          name: '', cls: 'lv_switch', x: 10, y: 120, w: 40, h: 20, absX: 10, absY: 120,
          selfW: 40, selfH: 20, overflow: false, scrollable: false, hidden: false,
          checked: true,
          children: [],
        },
        // Anonymous slider with value (kept).
        {
          name: '', cls: 'lv_slider', x: 10, y: 150, w: 200, h: 16, absX: 10, absY: 150,
          selfW: 200, selfH: 16, overflow: false, scrollable: false, hidden: false,
          value: 42,
          children: [],
        },
        // Anonymous scrollable list with scroll offsets (kept).
        {
          name: '', cls: 'lv_obj', x: 10, y: 180, w: 220, h: 100, absX: 10, absY: 180,
          selfW: 220, selfH: 100, overflow: false, scrollable: true, scrollX: 0, scrollY: 64, hidden: false,
          children: [],
        },
        // Anonymous clipped label (kept with clip: true).
        {
          name: '', cls: 'lv_label', x: 10, y: 290, w: 50, h: 16, absX: 10, absY: 290,
          selfW: 120, selfH: 16, overflow: false, scrollable: false, hidden: false,
          text: '',
          children: [],
        },
        // Anonymous overflowing container (kept with overflow: true).
        {
          name: '', cls: 'lv_obj', x: 230, y: 290, w: 40, h: 20, absX: 230, absY: 290,
          selfW: 40, selfH: 20, overflow: false, scrollable: false, hidden: false,
          children: [],
        },
        // Named hidden widget (kept with hidden: true).
        {
          name: 'btn_hidden', cls: 'lv_button', x: 0, y: 0, w: 50, h: 20, absX: 0, absY: 0,
          selfW: 50, selfH: 20, overflow: false, scrollable: false, hidden: true,
          children: [],
        },
      ],
    },
  };

  const interactive = buildInteractiveTree(tree);
  assert.equal(interactive.mode, 'interactive');
  assert.equal(interactive.totalNodes, 12);
  assert.equal(interactive.count, 9);
  assert.deepEqual(
    interactive.nodes.map((n) => n.name ?? n.type),
    ['lbl_title', 'lv_label', 'lv_button', 'lv_switch', 'lv_slider', 'lv_obj', 'lv_label', 'lv_obj', 'btn_hidden'],
  );
  // Confirm exact kept payload fields.
  const lbl = interactive.nodes.find((n) => n.name === 'lbl_title');
  assert.deepEqual(lbl, { name: 'lbl_title', type: 'lv_label', text: 'Hello', rect: [10, 10, 100, 20] });
  const btn = interactive.nodes.find((n) => n.clickable === true);
  assert.deepEqual(btn, { type: 'lv_button', rect: [200, 10, 30, 30], clickable: true });
  const sw = interactive.nodes.find((n) => n.checked !== undefined);
  assert.equal(sw.checked, true);
  const sl = interactive.nodes.find((n) => n.value !== undefined);
  assert.equal(sl.value, 42);
  const list = interactive.nodes.find((n) => n.scrollY !== undefined);
  assert.equal(list.scrollX, 0);
  assert.equal(list.scrollY, 64);
  const clipped = interactive.nodes.find((n) => n.clip === true);
  assert.ok(clipped);
  const overflowed = interactive.nodes.find((n) => n.overflow === true);
  assert.ok(overflowed);
  const hidden = interactive.nodes.find((n) => n.name === 'btn_hidden');
  assert.equal(hidden.hidden, true);

  // Significantly smaller than compactTree.
  const compact = compactTree(tree);
  assert.ok(
    JSON.stringify(interactive).length < JSON.stringify(compact).length * 0.65,
    `expected interactive (${JSON.stringify(interactive).length}) < 65% of compact (${JSON.stringify(compact).length})`,
  );
});

test('diffTrees reports same-screen state changes across text, checked, value, scrollY, hidden and exists', () => {
  const prev = {
    root: {
      cls: 'lv_obj', name: '',
      children: [
        { cls: 'lv_label', name: 'lbl_count', text: '0', hidden: false },
        { cls: 'lv_switch', name: 'sw_wifi', checked: false, hidden: false },
        { cls: 'lv_slider', name: 'slider_bright', value: 80, hidden: false },
        { cls: 'lv_obj', name: 'list_main', scrollable: true, scrollX: 0, scrollY: 0, hidden: false },
        { cls: 'lv_button', name: 'btn_save', hidden: false },
      ],
    },
  };
  const next = {
    root: {
      cls: 'lv_obj', name: '',
      children: [
        { cls: 'lv_label', name: 'lbl_count', text: '1', hidden: false },
        { cls: 'lv_switch', name: 'sw_wifi', checked: true, hidden: false },
        { cls: 'lv_slider', name: 'slider_bright', value: 20, hidden: false },
        { cls: 'lv_obj', name: 'list_main', scrollable: true, scrollX: 0, scrollY: 140, hidden: false },
        { cls: 'lv_button', name: 'btn_save', hidden: true },
        { cls: 'lv_label', name: 'toast', text: 'saved', hidden: false },
      ],
    },
  };

  const diff = diffTrees(prev, next);
  assert.equal(diff.screenChanged, false);
  assert.deepEqual(diff.changes, [
    { target: '@lbl_count', field: 'text', from: '0', to: '1' },
    { target: '@sw_wifi', field: 'checked', from: false, to: true },
    { target: '@slider_bright', field: 'value', from: 80, to: 20 },
    { target: '@list_main', field: 'scrollY', from: 0, to: 140 },
    { target: '@btn_save', field: 'hidden', from: false, to: true },
    { target: '@toast', field: 'exists', from: false, to: true },
  ]);
});

test('diffTrees collapses whole-screen transitions and omits hidden targets', () => {
  const page1 = {
    root: {
      cls: 'lv_obj',
      children: [
        { cls: 'lv_label', name: 'lbl_count', text: '1' },
        { cls: 'lv_button', name: 'btn_count' },
        { cls: 'lv_button', name: 'btn_goto_page2' },
      ],
    },
  };
  const page2 = {
    root: {
      cls: 'lv_obj',
      children: [
        { cls: 'lv_label', name: 'lbl_reset', text: 'ready', hidden: false },
        { cls: 'lv_button', name: 'btn_reset', hidden: false },
        { cls: 'lv_slider', name: 'slider_val', value: 80, hidden: false },
        { cls: 'lv_button', name: 'secret_hidden', hidden: true },
      ],
    },
  };

  const diff = diffTrees(page1, page2);
  assert.equal(diff.screenChanged, true);
  assert.deepEqual(diff.visibleTargets, ['@lbl_reset', '@btn_reset', '@slider_val']);
  assert.deepEqual(diff.changes, []);
});

test('diffTrees truncates excessive change lists and records truncatedChanges', () => {
  const makeChildren = (suffix) => Array.from({ length: MAX_CHANGES_PER_STEP + 5 }, (_, i) => ({
    cls: 'lv_label',
    name: `lbl_${i}`,
    text: `${suffix}-${i}`,
  }));
  const diff = diffTrees(
    { root: { cls: 'lv_obj', children: makeChildren('a') } },
    { root: { cls: 'lv_obj', children: makeChildren('b') } },
  );
  assert.equal(diff.screenChanged, false);
  assert.equal(diff.changes.length, MAX_CHANGES_PER_STEP);
  assert.equal(diff.truncatedChanges, 5);
});

test('buildStepDiffs compares step 1 against initial step 0 baseline and handles missing baseline', () => {
  const step0 = {
    tree: { root: { cls: 'lv_obj', children: [{ cls: 'lv_label', name: 'lbl_count', text: '0' }] } },
    rawSha256: 'aaa',
  };
  const step1 = {
    step: 1,
    gesture: 'tap',
    target: '@btn_count',
    tree: { root: { cls: 'lv_obj', children: [{ cls: 'lv_label', name: 'lbl_count', text: '1' }] } },
    rawSha256: 'bbb',
  };
  const step2 = {
    step: 2,
    gesture: 'wait',
    tree: { root: { cls: 'lv_obj', children: [{ cls: 'lv_label', name: 'lbl_count', text: '1' }] } },
    rawSha256: 'bbb',
  };

  const diffs = buildStepDiffs(step0, [step1, step2]);
  assert.deepEqual(diffs, [
    {
      step: 1,
      gesture: 'tap',
      target: '@btn_count',
      shaChanged: true,
      changes: [{ target: '@lbl_count', field: 'text', from: '0', to: '1' }],
    },
    {
      step: 2,
      gesture: 'wait',
      shaChanged: false,
      changes: [],
    },
  ]);

  const noBaseline = buildStepDiffs(null, [step1]);
  assert.equal(noBaseline[0].shaChanged, null);
  assert.deepEqual(noBaseline[0].changes, []);
});

test('evaluateExpectations supports all conditions and reports exact expected vs actual failures', () => {
  const step1Tree = {
    root: {
      cls: 'lv_obj',
      children: [
        { cls: 'lv_label', name: 'lbl_count', text: '1 count', hidden: false },
        { cls: 'lv_switch', name: 'sw_mode', checked: true, hidden: false },
        { cls: 'lv_slider', name: 'slider_val', value: 20, hidden: false },
        { cls: 'lv_obj', name: 'list_items', scrollable: true, scrollX: 12, scrollY: 90, hidden: false },
        { cls: 'lv_button', name: 'btn_hidden', hidden: true },
      ],
    },
  };
  const stepDiffs = [{ step: 1, gesture: 'tap', shaChanged: true, changes: [] }];

  const pass = evaluateExpectations([
    { step: 1, shaChanged: true },
    { target: '@lbl_count', exists: true, hidden: false, text: '1 count', textContains: 'count' },
    { target: 'sw_mode', checked: true },
    { target: '@slider_val', value: 20, valueMin: 18, valueMax: 22 },
    { target: '@list_items', scrollYMin: 50, scrollYMax: 100, scrollXMin: 10, scrollXMax: 20 },
    { target: '@btn_hidden', hidden: true },
    { target: '@missing_widget', exists: false },
  ], { finalTree: step1Tree, stepTrees: [step1Tree], stepDiffs });

  assert.equal(pass.ok, true);
  assert.equal(pass.passed, 7);
  assert.equal(pass.failed, 0);

  const fail = evaluateExpectations([
    { target: '@lbl_count', text: '99', textContains: 'nope' },
    { target: '@sw_mode', checked: false },
    { target: '@slider_val', valueMin: 50, valueMax: 10 },
    { target: '@list_items', scrollYMin: 200, scrollYMax: 10 },
    { target: '@btn_hidden', hidden: false },
    { target: '@ghost', exists: true },
    { step: 1, shaChanged: false },
  ], { finalTree: step1Tree, stepTrees: [step1Tree], stepDiffs });

  assert.equal(fail.ok, false);
  assert.equal(fail.passed, 0);
  assert.equal(fail.failed, 7);
  assert.deepEqual(fail.results[0].failures, [
    { field: 'text', expected: '99', actual: '1 count' },
    { field: 'textContains', expected: 'nope', actual: '1 count' },
  ]);
  assert.deepEqual(fail.results[1].failures, [{ field: 'checked', expected: false, actual: true }]);
  assert.deepEqual(fail.results[2].failures, [
    { field: 'valueMin', expected: 50, actual: 20 },
    { field: 'valueMax', expected: 10, actual: 20 },
  ]);
  assert.deepEqual(fail.results[3].failures, [
    { field: 'scrollYMin', expected: 200, actual: 90 },
    { field: 'scrollYMax', expected: 10, actual: 90 },
  ]);
  assert.deepEqual(fail.results[4].failures, [{ field: 'hidden', expected: false, actual: true }]);
  assert.deepEqual(fail.results[5].failures, [{ field: 'exists', expected: true, actual: false }]);
  assert.deepEqual(fail.results[6].failures, [{ field: 'shaChanged', expected: false, actual: true }]);
});

test('validateExpectations rejects malformed, empty, oversized and out-of-bounds inputs', () => {
  assert.throws(() => validateExpectations([]), /1\.\./);
  assert.throws(
    () => validateExpectations(Array.from({ length: MAX_EXPECTATIONS + 1 }, () => ({ target: '@a', exists: true }))),
    /1\.\./,
  );
  assert.throws(() => validateExpectations([{ target: '@a' }]), /至少需要一个断言条件/);
  assert.throws(() => validateExpectations([{ text: 'hi' }]), /target/);
  assert.throws(() => validateExpectations([{ target: '@', exists: true }]), /target/);
  assert.throws(() => validateExpectations([{ target: '@a', unknownField: true }]), /未知字段/);
  assert.throws(() => validateExpectations([{ target: '@a', valueMin: '10' }]), /有限数字/);
  assert.throws(() => validateExpectations([{ step: 3, target: '@a', exists: true }], { stepCount: 2 }), /超出/);
  assert.throws(() => validateExpectations([{ step: 1, target: '@a', exists: true }], { stepCount: 0 }), /未传/);
  assert.throws(() => validateExpectations([{ shaChanged: true }], { stepCount: 0 }), /静态帧/);
});

test('evaluateExpectations inherits hidden from ancestors', () => {
  const tree = {
    root: {
      cls: 'lv_obj',
      children: [
        {
          cls: 'lv_obj',
          name: 'panel_modal',
          hidden: true,
          children: [
            { cls: 'lv_label', name: 'lbl_inside', text: 'secret', hidden: false },
          ],
        },
        {
          cls: 'lv_obj',
          name: 'panel_open',
          hidden: false,
          children: [
            { cls: 'lv_label', name: 'lbl_visible', text: 'ok', hidden: false },
          ],
        },
      ],
    },
  };

  const pass = evaluateExpectations([
    { target: '@lbl_inside', exists: true, hidden: true },
    { target: '@lbl_visible', exists: true, hidden: false },
  ], { finalTree: tree, stepTrees: [] });
  assert.equal(pass.ok, true, JSON.stringify(pass.results));

  const fail = evaluateExpectations([
    { target: '@lbl_inside', hidden: false },
  ], { finalTree: tree, stepTrees: [] });
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.results[0].failures, [{ field: 'hidden', expected: false, actual: true }]);
});

test('buildInteractiveTree retains anonymous clickable cards while folding non-clickable containers', () => {
  const tree = {
    root: {
      cls: 'lv_obj', w: 240, h: 320, absX: 0, absY: 0,
      children: [
        {
          cls: 'lv_obj', w: 100, h: 100, absX: 0, absY: 0,
          children: [
            { cls: 'lv_obj', w: 48, h: 48, absX: 8, absY: 8, clickable: true, children: [] },
          ],
        },
      ],
    },
  };
  const interactive = buildInteractiveTree(tree);
  assert.equal(interactive.count, 1);
  assert.deepEqual(interactive.nodes[0], { type: 'lv_obj', rect: [8, 8, 48, 48], clickable: true });
});
