import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactTree,
  collectNames,
  clipWarnings,
  contrastRatio,
  treeWarnings,
  buildInteractiveTree,
} from '../../core/tree.mjs';

test('compacts deep tree and truncates text', () => {
  let node = { name: 'leaf', cls: 'lv_label', text: 'x'.repeat(100), children: [] };
  for (let i = 0; i < 30; i++) node = { name: `n${i}`, cls: 'lv_obj', children: [node] };
  const c = compactTree({ root: node }, { maxNodes: 5, maxText: 8 });
  assert.equal(c.truncated, true);
  assert.ok(JSON.stringify(c).length < JSON.stringify(node).length);
});

test('collects names recursively', () => {
  const t = { root: { name: 'a', children: [{ name: 'b', children: [] }] } };
  assert.deepEqual(collectNames(t).sort(), ['a', 'b']);
});
test('keeps absolute coordinates from the host dump', () => {
  const t = { root: { cls: 'lv_obj', x: 4, y: 5, absX: 34, absY: 45, children: [] } };
  const c = compactTree(t);
  assert.equal(c.root.absX, 34);
  assert.equal(c.root.absY, 45);
});

test('clipWarnings reports content wider than its box', () => {
  const t = { root: { cls: 'lv_obj', w: 200, h: 100, children: [
    { cls: 'lv_label', name: 'probe', w: 80, h: 20, selfW: 318, selfH: 20, children: [] },
  ] } };
  const warnings = clipWarnings(t);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[clip\] lv_label "probe"/);
  assert.match(warnings[0], /318px wide but the box is 80px/);
});

test('clipWarnings reports a child outside a non-scrollable parent', () => {
  const t = { root: { cls: 'lv_obj', absX: 0, absY: 0, w: 100, h: 100, scrollable: false, overflow: false, children: [
    { cls: 'lv_label', name: 'tail', absX: 0, absY: 150, w: 40, h: 10, children: [] },
  ] } };
  const warnings = clipWarnings(t);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /lies outside its parent/);
});

test('clipWarnings stays quiet inside a scrollable parent', () => {
  const t = { root: { cls: 'lv_obj', absX: 0, absY: 0, w: 100, h: 100, scrollable: true, children: [
    { cls: 'lv_label', name: 'tail', absX: 0, absY: 150, w: 40, h: 10, children: [] },
  ] } };
  assert.deepEqual(clipWarnings(t), []);
});

test('contrastRatio matches WCAG 2.x reference values', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff') * 100) / 100, 21);
  assert.equal(Math.round(contrastRatio('#ffffff', '#2196f3') * 100) / 100, 3.12);
  assert.equal(contrastRatio('#222222', '#181818') < 2.5, true);
  assert.equal(contrastRatio('#dddddd', '#ffffff') < 2.5, true);
  assert.equal(contrastRatio('#bad', '#ffffff'), null);
});

test('treeWarnings detects low-contrast labels without false positives on blue/white or dark/white', () => {
  const t = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        { cls: 'lv_label', name: 'dark_bad', text: 'Hi', absX: 10, absY: 10, w: 40, h: 20, textColor: '#222222', bgColor: '#181818' },
        { cls: 'lv_label', name: 'light_bad', text: 'Yo', absX: 10, absY: 40, w: 40, h: 20, textColor: '#dddddd', bgColor: '#ffffff' },
        { cls: 'lv_label', name: 'blue_ok', text: 'OK', absX: 10, absY: 70, w: 40, h: 20, textColor: '#ffffff', bgColor: '#2196f3' },
        { cls: 'lv_label', name: 'white_ok', text: 'OK', absX: 10, absY: 100, w: 40, h: 20, textColor: '#ffffff', bgColor: '#181818' },
        { cls: 'lv_label', name: 'gray_ok', text: 'Sub', absX: 10, absY: 130, w: 40, h: 20, textColor: '#999999', bgColor: '#181818' },
        { cls: 'lv_label', name: 'hidden_bad', text: 'No', absX: 10, absY: 160, w: 40, h: 20, hidden: true, textColor: '#181818', bgColor: '#181818' },
        {
          cls: 'lv_obj',
          hidden: true,
          absX: 0,
          absY: 0,
          w: 100,
          h: 240,
          children: [
            { cls: 'lv_label', name: 'ancestor_hidden', text: 'No', absX: 10, absY: 190, w: 40, h: 20, textColor: '#181818', bgColor: '#181818' },
          ],
        },
      ],
    },
  };
  const warnings = treeWarnings(t);
  assert.equal(warnings.length, 2, JSON.stringify(warnings));
  assert.match(warnings[0], /^\[low-contrast\] lv_label "@dark_bad"/);
  assert.match(warnings[1], /^\[low-contrast\] lv_label "@light_bad"/);

  // Sampling colors must not bloat compact or interactive tree outputs.
  const compact = compactTree(t);
  assert.equal(compact.root.children[0].textColor, undefined);
  assert.equal(compact.root.children[0].bgColor, undefined);
  const interactive = buildInteractiveTree(t);
  const entry = interactive.nodes.find((n) => n.name === 'dark_bad');
  assert.equal(entry.textColor, undefined);
  assert.equal(entry.bgColor, undefined);
});

test('treeWarnings detects overlapping semantic siblings and exempts backgrounds, parent-child, composites, and offscreen nodes', () => {
  const t = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        // Decorative non-clickable background under label -> NO warning.
        { cls: 'lv_obj', absX: 0, absY: 0, w: 200, h: 40 },
        { cls: 'lv_label', name: 'title', text: 'Header', absX: 10, absY: 10, w: 80, h: 20 },
        // Label colliding with clickable button -> WARNING.
        { cls: 'lv_button', name: 'btn_hit', clickable: true, absX: 50, absY: 12, w: 60, h: 24 },
        // Parent containing child -> NO warning.
        {
          cls: 'lv_button',
          name: 'btn_wrap',
          clickable: true,
          absX: 10,
          absY: 80,
          w: 100,
          h: 36,
          children: [
            { cls: 'lv_label', text: 'Inside', absX: 20, absY: 88, w: 60, h: 20 },
          ],
        },
        // Composite widget internals -> NO warning.
        {
          cls: 'lv_dropdown',
          name: 'dd',
          clickable: true,
          absX: 10,
          absY: 140,
          w: 100,
          h: 30,
          children: [
            { cls: 'lv_label', text: 'A', absX: 14, absY: 144, w: 40, h: 20 },
            { cls: 'lv_label', text: 'B', absX: 14, absY: 144, w: 40, h: 20 },
          ],
        },
        // Completely off-screen overlapping siblings -> NO warning.
        { cls: 'lv_label', text: 'Off1', absX: 400, absY: 0, w: 40, h: 20 },
        { cls: 'lv_label', text: 'Off2', absX: 400, absY: 0, w: 40, h: 20 },
      ],
    },
  };
  const warnings = treeWarnings(t).filter((w) => w.startsWith('[overlap]'));
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0], /@title.*@btn_hit/);
});

test('treeWarnings detects tiny clickable targets and exempts sliders, normal buttons, and hidden targets', () => {
  const t = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        { cls: 'lv_button', name: 'btn_small', clickable: true, absX: 10, absY: 10, w: 14, h: 14 },
        { cls: 'lv_button', name: 'btn_ok', clickable: true, absX: 40, absY: 10, w: 24, h: 24 },
        { cls: 'lv_slider', name: 'sld_thin', clickable: true, absX: 10, absY: 50, w: 120, h: 10 },
        { cls: 'lv_button', name: 'btn_hidden', clickable: true, hidden: true, absX: 10, absY: 80, w: 8, h: 8 },
      ],
    },
  };
  const warnings = treeWarnings(t);
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0], /^\[tiny-target\] lv_button "@btn_small": clickable target is 14x14px/);
});

test('treeWarnings detects duplicate visible @name values and ignores hidden duplicates', () => {
  const t = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        { cls: 'lv_button', name: 'btn_ok', clickable: true, absX: 10, absY: 10, w: 60, h: 30 },
        { cls: 'lv_button', name: 'btn_ok', clickable: true, absX: 90, absY: 10, w: 60, h: 30 },
        { cls: 'lv_label', name: 'tpl_only', text: 'One', absX: 10, absY: 60, w: 40, h: 20 },
        { cls: 'lv_label', name: 'tpl_only', text: 'Two', absX: 60, absY: 60, w: 40, h: 20, hidden: true },
      ],
    },
  };
  const warnings = treeWarnings(t);
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0], /^\[duplicate-name\] "@btn_ok" appears 2 times/);
});

test('treeWarnings detects round-clip outside inscribed circle and skips safe area, bg, hidden and rect screens', () => {
  const t = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 240,
      children: [
        // Full-screen background container (even if clickable) -> SKIP.
        { cls: 'lv_obj', clickable: true, absX: 0, absY: 0, w: 240, h: 240 },
        // Top-left corner label -> WARNING.
        { cls: 'lv_label', name: 'lbl_corner', text: 'CLIP', absX: 4, absY: 4, w: 32, h: 16 },
        // Center safe button -> NO warning.
        { cls: 'lv_button', name: 'btn_safe', clickable: true, absX: 80, absY: 100, w: 80, h: 40 },
        // Hidden corner button -> SKIP.
        { cls: 'lv_button', name: 'btn_hidden', clickable: true, hidden: true, absX: 0, absY: 0, w: 40, h: 20 },
      ],
    },
  };

  // Rect / omitted shape must never emit round-clip.
  assert.deepEqual(treeWarnings(t).filter((w) => w.startsWith('[round-clip]')), []);
  assert.deepEqual(treeWarnings(t, { w: 240, h: 240, shape: 'rect' }).filter((w) => w.startsWith('[round-clip]')), []);

  // Round shape hits only the corner label.
  const roundWarnings = treeWarnings(t, { w: 240, h: 240, shape: 'round' })
    .filter((w) => w.startsWith('[round-clip]'));
  assert.equal(roundWarnings.length, 1, JSON.stringify(roundWarnings));
  assert.match(roundWarnings[0], /^\[round-clip\] lv_label "@lbl_corner"/);
  assert.match(roundWarnings[0], /top-left/);
});

test('P1-25: clipWarnings skips hidden widgets and their hidden subtrees', () => {
  const t = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 100,
      h: 100,
      children: [
        { cls: 'lv_label', name: 'hidden_wide', hidden: true, absX: 0, absY: 0, w: 40, h: 20, selfW: 200, selfH: 20 },
        {
          cls: 'lv_obj',
          name: 'hidden_parent',
          hidden: true,
          absX: 0,
          absY: 0,
          w: 80,
          h: 80,
          scrollable: false,
          children: [
            { cls: 'lv_label', name: 'hidden_child', absX: 500, absY: 500, w: 40, h: 20 },
          ],
        },
        { cls: 'lv_label', name: 'visible_wide', absX: 0, absY: 30, w: 80, h: 20, selfW: 220, selfH: 20 },
      ],
    },
  };
  const warnings = clipWarnings(t);
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0], /visible_wide/);
  const treeClip = treeWarnings(t).filter((w) => w.startsWith('[clip]'));
  assert.equal(treeClip.length, 1, JSON.stringify(treeClip));
  assert.match(treeClip[0], /visible_wide/);
});

test('P1-26: overlap excludes wallpaper/parent-covering lv_image backgrounds but keeps icons and clickable images', () => {
  const screen = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        { cls: 'lv_image', name: 'wallpaper', absX: 0, absY: 0, w: 240, h: 320 },
        { cls: 'lv_label', name: 'title', text: 'Header', absX: 10, absY: 10, w: 80, h: 20 },
        { cls: 'lv_button', name: 'btn_hit', clickable: true, absX: 50, absY: 12, w: 60, h: 24 },
      ],
    },
  };
  const screenOverlaps = treeWarnings(screen).filter((w) => w.startsWith('[overlap]'));
  assert.equal(screenOverlaps.length, 1, JSON.stringify(screenOverlaps));
  assert.match(screenOverlaps[0], /@title.*@btn_hit/);
  assert.ok(!screenOverlaps.some((w) => w.includes('wallpaper')));

  const card = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        {
          cls: 'lv_obj',
          name: 'card',
          absX: 20,
          absY: 20,
          w: 200,
          h: 120,
          children: [
            { cls: 'lv_image', name: 'card_bg', absX: 20, absY: 20, w: 200, h: 120 },
            { cls: 'lv_label', name: 'card_label', text: 'Hi', absX: 30, absY: 30, w: 60, h: 20 },
            { cls: 'lv_button', name: 'card_btn', clickable: true, absX: 40, absY: 32, w: 60, h: 24 },
          ],
        },
      ],
    },
  };
  const cardOverlaps = treeWarnings(card).filter((w) => w.startsWith('[overlap]'));
  assert.equal(cardOverlaps.length, 1, JSON.stringify(cardOverlaps));
  assert.match(cardOverlaps[0], /@card_label.*@card_btn/);
  assert.ok(!cardOverlaps.some((w) => w.includes('card_bg')));

  const icons = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        { cls: 'lv_image', name: 'icon_a', absX: 10, absY: 10, w: 32, h: 32 },
        { cls: 'lv_img', name: 'icon_b', absX: 20, absY: 20, w: 32, h: 32 },
      ],
    },
  };
  const iconOverlaps = treeWarnings(icons).filter((w) => w.startsWith('[overlap]'));
  assert.equal(iconOverlaps.length, 1, JSON.stringify(iconOverlaps));
  assert.match(iconOverlaps[0], /@icon_a.*@icon_b/);

  const clickable = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 320,
      children: [
        { cls: 'lv_image', name: 'full_click', clickable: true, absX: 0, absY: 0, w: 240, h: 320 },
        { cls: 'lv_button', name: 'btn_on_top', clickable: true, absX: 80, absY: 120, w: 60, h: 24 },
      ],
    },
  };
  const clickableOverlaps = treeWarnings(clickable).filter((w) => w.startsWith('[overlap]'));
  assert.equal(clickableOverlaps.length, 1, JSON.stringify(clickableOverlaps));
  assert.match(clickableOverlaps[0], /@full_click.*@btn_on_top/);
});

test('P1-29: round-clip respects ancestor clipping from scroll viewports and non-overflow containers', () => {
  const roundClips = (tree) => treeWarnings(tree, { w: 240, h: 240, shape: 'round' })
    .filter((w) => w.startsWith('[round-clip]'));

  // Scroll viewport clips its child: the off-viewport button is not visible.
  const viewport = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 240,
      children: [
        {
          cls: 'lv_obj',
          name: 'viewport',
          absX: 60,
          absY: 60,
          w: 120,
          h: 120,
          scrollable: true,
          children: [
            { cls: 'lv_button', name: 'btn_offscreen', clickable: true, absX: 10, absY: 10, w: 40, h: 30 },
          ],
        },
      ],
    },
  };
  assert.deepEqual(roundClips(viewport), []);

  // Clipping narrows the tested rectangle: (20,20)-(120,120) crosses the round
  // corner, but inside a panel at (40,40)-(200,200) only (40,40)-(120,120) is
  // painted, which stays inside the inscribed circle.
  const makePartial = (overflow) => ({
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 240,
      children: [
        {
          cls: 'lv_obj',
          name: 'panel',
          absX: 40,
          absY: 40,
          w: 160,
          h: 160,
          ...(overflow ? { overflow: true } : {}),
          children: [
            { cls: 'lv_button', name: 'btn_partial', clickable: true, absX: 20, absY: 20, w: 100, h: 100 },
          ],
        },
      ],
    },
  });
  assert.deepEqual(roundClips(makePartial(false)), []);
  const overflowWarnings = roundClips(makePartial(true));
  assert.equal(overflowWarnings.length, 1, JSON.stringify(overflowWarnings));
  assert.match(overflowWarnings[0], /@btn_partial/);
  assert.match(overflowWarnings[0], /box \(20,20\)-\(120,120\)/);
  assert.match(overflowWarnings[0], /top-left/);

  // A child completely clipped away by a non-overflow parent is skipped even
  // when its raw box sits in the round corner.
  const fullyClipped = {
    root: {
      cls: 'lv_obj',
      absX: 0,
      absY: 0,
      w: 240,
      h: 240,
      children: [
        {
          cls: 'lv_obj',
          name: 'panel',
          absX: 80,
          absY: 80,
          w: 80,
          h: 80,
          children: [
            { cls: 'lv_button', name: 'btn_clipped', clickable: true, absX: 0, absY: 0, w: 40, h: 30 },
          ],
        },
      ],
    },
  };
  assert.deepEqual(roundClips(fullyClipped), []);
});
