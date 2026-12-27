// Compact LVGL widget trees for MCP responses.
//
// The shot binary writes the full tree to `.lvglui/out/tree.json`; callers send
// the compact form to an agent: bounded nodes, truncated text, no empty
// `children`. Input tolerates `{ root }`, a raw root node, and null children.

import fs from 'node:fs';

const KEPT_FIELDS = [
  'name', 'cls', 'x', 'y', 'w', 'h', 'absX', 'absY',
  'selfW', 'selfH', 'overflow', 'scrollable', 'scrollX', 'scrollY', 'hidden',
  'clickable', 'text', 'value', 'checked',
];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Prefer the wrapper's root when present; otherwise treat the input as a node.
function sourceRoot(tree) {
  if (!isObject(tree)) return null;
  return isObject(tree.root) ? tree.root : tree;
}

function truncateText(text, maxText) {
  if (typeof text !== 'string') return text;
  if (maxText <= 0) return '';
  if (text.length <= maxText) return text;
  return `${text.slice(0, maxText - 1)}…`;
}

/** @returns {object|null} parsed tree, or null on any read/parse failure. */
export function readTree(file) {
  try {
    const tree = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObject(tree) ? tree : null;
  } catch {
    return null;
  }
}

/**
 * Depth-first compact copy. Emits at most `maxNodes` nodes; when the budget
 * runs out, stops descending, sets `truncated`, and marks the parent that still
 * had children with `elided: true` (no dangling child references).
 *
 * @returns {{root: object|null, nodes: number, truncated: boolean}}
 */
export function compactTree(tree, { maxNodes = 200, maxText = 64 } = {}) {
  const source = sourceRoot(tree);
  if (!source) return { root: null, nodes: 0, truncated: false };

  const nodeLimit = Number.isInteger(maxNodes) && maxNodes > 0 ? maxNodes : 200;
  const textLimit = Number.isInteger(maxText) && maxText >= 0 ? maxText : 64;
  let nodes = 0;
  let truncated = false;

  const visit = (node) => {
    const out = {};
    for (const field of KEPT_FIELDS) {
      if (node[field] === undefined) continue;
      out[field] = field === 'text' ? truncateText(node[field], textLimit) : node[field];
    }
    nodes += 1;

    const children = Array.isArray(node.children) ? node.children : [];
    const kept = [];
    for (const child of children) {
      if (!isObject(child)) continue;
      if (nodes >= nodeLimit) {
        truncated = true;
        out.elided = true;
        break;
      }
      kept.push(visit(child));
    }
    if (kept.length > 0) out.children = kept;
    return out;
  };

  const root = visit(source);
  return { root, nodes, truncated };
}

/** Recursively collect non-empty widget names: deduped, lexicographic order. */
export function collectNames(tree) {
  const source = sourceRoot(tree);
  const names = new Set();
  if (!source) return [];

  const walk = (node) => {
    if (!isObject(node)) return;
    if (typeof node.name === 'string' && node.name.length > 0) names.add(node.name);
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child);
  };
  walk(source);

  return [...names].sort();
}
/**
 * Advisory clipping check for a compact tree: a widget whose intrinsic size
 * is larger than its own box, or a child that falls outside a parent that
 * neither scrolls nor shows overflow, is being cut. This is geometry, not a
 * pixel measurement, so it is deterministic and cheap; it intentionally
 * ignores scrollable/overflow parents where children are expected to extend.
 *
 * @returns {string[]} human-readable warnings (bounded)
 */
export function clipWarnings(compact, { tolerance = 1, limit = 20 } = {}) {
  const root = isObject(compact?.root) ? compact.root : compact;
  if (!isObject(root)) return [];
  const out = [];
  const push = (node, message) => {
    if (out.length >= limit) return;
    const label = node.name ? `${node.cls} "${node.name}"` : node.cls || 'widget';
    out.push(`[clip] ${label}: ${message}`);
  };
  const walk = (node, parent, ancestorHidden) => {
    if (!isObject(node)) return;
    // Hidden widgets and every descendant are not drawn; their geometry must
    // not raise `[clip]` warnings (matches treeWarnings()).
    if (ancestorHidden || node.hidden === true) return;
    const w = Number(node.w);
    const h = Number(node.h);
    const selfW = Number(node.selfW);
    const selfH = Number(node.selfH);
    if (Number.isFinite(selfW) && Number.isFinite(w) && selfW > w + tolerance) {
      push(node, `content is ${selfW}px wide but the box is ${w}px; it will be clipped`);
    }
    if (Number.isFinite(selfH) && Number.isFinite(h) && selfH > h + tolerance) {
      push(node, `content is ${selfH}px tall but the box is ${h}px; it will be clipped`);
    }
    if (isObject(parent) && parent.scrollable !== true && parent.overflow !== true
        && Number.isFinite(parent.absX) && Number.isFinite(parent.absY)
        && Number.isFinite(parent.w) && Number.isFinite(parent.h)
        && Number.isFinite(node.absX) && Number.isFinite(node.absY)
        && Number.isFinite(node.w) && Number.isFinite(node.h)) {
      const left = parent.absX;
      const top = parent.absY;
      const right = parent.absX + parent.w;
      const bottom = parent.absY + parent.h;
      if (node.absX < left - tolerance || node.absY < top - tolerance
          || node.absX + node.w > right + tolerance
          || node.absY + node.h > bottom + tolerance) {
        push(node, `lies outside its parent (parent ${parent.w}x${parent.h} at ${parent.absX},${parent.absY}); the parent does not scroll or show overflow`);
      }
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child, node, false);
  };
  walk(root, null, false);
  if (out.length >= limit) out.push(`[clip] ... more clipped widgets were not listed (limit ${limit})`);
  return out;
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/;
const COMPOSITE_PARENTS = new Set([
  'tabview', 'tileview', 'dropdown', 'roller', 'spinner',
  'bar', 'slider', 'arc', 'switch', 'chart', 'scale',
  'keyboard', 'calendar', 'msgbox',
]);
const OVERLAP_SEMANTIC_TYPES = new Set([
  'button', 'btn', 'switch', 'slider', 'checkbox', 'dropdown',
  'textarea', 'roller', 'arc', 'bar', 'image', 'img', 'led',
]);
const TINY_TARGET_TYPES = new Set([
  'button', 'btn', 'imagebutton', 'imgbtn', 'checkbox', 'dropdown', 'obj',
]);

function parseHexRgb(hex) {
  if (typeof hex !== 'string') return null;
  const match = HEX_COLOR_RE.exec(hex);
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function relativeLuminance(rgb) {
  const lin = (channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

/**
 * WCAG 2.x contrast ratio between two `#rrggbb` colors (1.0 to 21.0).
 * @returns {number|null} null when either input is not a valid `#rrggbb` color
 */
export function contrastRatio(fgHex, bgHex) {
  const fg = parseHexRgb(fgHex);
  const bg = parseHexRgb(bgHex);
  if (!fg || !bg) return null;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function nodeClassName(node) {
  if (typeof node.cls === 'string' && node.cls.length > 0) return node.cls;
  if (typeof node.type === 'string' && node.type.length > 0) return node.type;
  return '';
}

function normalizedType(node) {
  const raw = nodeClassName(node).toLowerCase();
  return raw.startsWith('lv_') ? raw.slice(3) : raw;
}

function formatNodeRef(node, maxText = 24) {
  const cls = nodeClassName(node) || 'widget';
  if (typeof node.name === 'string' && node.name.length > 0) {
    return `${cls} "@${node.name}"`;
  }
  if (typeof node.text === 'string' && node.text.length > 0) {
    return `${cls} "${truncateText(node.text, maxText)}"`;
  }
  return cls;
}

function nodeBox(node) {
  const x0 = Number(node.absX);
  const y0 = Number(node.absY);
  const w = Number(node.w);
  const h = Number(node.h);
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  if (w <= 0 || h <= 0) return null;
  return { x0, y0, x1: x0 + w, y1: y0 + h, w, h, area: w * h };
}

function isBoxOnScreen(box, rootBox) {
  if (!rootBox) return true;
  return Math.min(box.x1, rootBox.x1) > Math.max(box.x0, rootBox.x0)
    && Math.min(box.y1, rootBox.y1) > Math.max(box.y0, rootBox.y0);
}

function isOverlapParticipant(node) {
  if (typeof node.text === 'string' && node.text.length > 0) return true;
  if (node.clickable === true) return true;
  return OVERLAP_SEMANTIC_TYPES.has(normalizedType(node));
}

// Non-clickable full-screen (or parent-covering) `lv_image` nodes are almost
// always wallpapers/backgrounds; treating them as overlap participants makes
// every sibling collide with the backdrop at 100%.
function isBackgroundImage(node, box, parentBox, screenW, screenH) {
  const kind = normalizedType(node);
  if (kind !== 'image' && kind !== 'img') return false;
  if (node.clickable === true) return false;
  if (typeof node.text === 'string' && node.text.length > 0) return false;
  if (screenW > 0 && screenH > 0 && box.w >= screenW && box.h >= screenH) return true;
  if (!parentBox) return false;
  return box.w >= parentBox.w && box.h >= parentBox.h;
}

/**
 * Full static visual & layout diagnostics over the raw widget tree.
 *
 * Runs six deterministic checks (each bounded to `limit` warnings):
 *   - `[clip]`           content larger than box or outside a non-scrolling parent
 *   - `[low-contrast]`   visible non-empty label with WCAG ratio < `contrastThreshold`
 *   - `[overlap]`        overlapping visible semantic/interactive sibling widgets
 *   - `[tiny-target]`    clickable target smaller than `minTarget`x`minTarget`px
 *   - `[duplicate-name]` duplicate `@name` across visible widgets on the same screen
 *   - `[round-clip]`     visible content/interactive widget corner outside inscribed ellipse (`shape === 'round'`)
 *
 * @returns {string[]} human-readable warnings
 */
export function treeWarnings(tree, {
  tolerance = 1,
  limit = 20,
  contrastThreshold = 2.5,
  minTarget = 20,
  minOverlapArea = 16,
  minOverlapRatio = 0.2,
  w,
  h,
  shape = 'rect',
} = {}) {
  const root = sourceRoot(tree);
  if (!isObject(root)) return [];

  const out = clipWarnings(root, { tolerance, limit });
  const lowContrast = [];
  const overlaps = [];
  const tinyTargets = [];
  const roundClips = [];
  const nameCounts = new Map();
  const rootBox = nodeBox(root);
  const checkRound = shape === 'round';
  const screenW = Number.isFinite(w) && w > 0 ? w : (rootBox?.w ?? 0);
  const screenH = Number.isFinite(h) && h > 0 ? h : (rootBox?.h ?? 0);
  const roundReady = checkRound && screenW > 0 && screenH > 0;
  const cx = screenW / 2;
  const cy = screenH / 2;
  const rx = screenW / 2 + 1.5;
  const ry = screenH / 2 + 1.5;

  const pushBounded = (bucket, message) => {
    if (bucket.length < limit) bucket.push(message);
  };

  const outsideRound = (px, py) => {
    const nx = (px - cx) / rx;
    const ny = (py - cy) / ry;
    return nx * nx + ny * ny > 1.0;
  };

  const walk = (node, ancestorHidden, isRoot, clipBox) => {
    if (!isObject(node)) return;
    const isHidden = ancestorHidden || node.hidden === true;
    if (isHidden) return;

    const kind = normalizedType(node);
    const hasName = typeof node.name === 'string' && node.name.length > 0;
    const hasText = typeof node.text === 'string' && node.text.length > 0;
    const box = nodeBox(node);

    if (hasName) {
      nameCounts.set(node.name, (nameCounts.get(node.name) ?? 0) + 1);
    }

    if (kind === 'label' && hasText && typeof node.textColor === 'string' && typeof node.bgColor === 'string') {
      const ratio = contrastRatio(node.textColor, node.bgColor);
      if (ratio !== null && ratio < contrastThreshold) {
        pushBounded(
          lowContrast,
          `[low-contrast] ${formatNodeRef(node)}: ${node.textColor.toLowerCase()} on ${node.bgColor.toLowerCase()} `
            + `(contrast ${ratio.toFixed(2)} < ${contrastThreshold})`,
        );
      }
    }

    if (node.clickable === true && TINY_TARGET_TYPES.has(kind) && box
        && (box.w < minTarget || box.h < minTarget)) {
      pushBounded(
        tinyTargets,
        `[tiny-target] ${formatNodeRef(node)}: clickable target is ${box.w}x${box.h}px (min ${minTarget}x${minTarget}px)`,
      );
    }

    if (roundReady && !isRoot && box) {
      const isFullScreenBg = box.w >= screenW && box.h >= screenH && !(kind === 'label' && hasText);
      const isRoundTarget = (kind === 'label' && hasText)
        || node.clickable === true
        || OVERLAP_SEMANTIC_TYPES.has(kind);
      if (!isFullScreenBg && isRoundTarget) {
        // Only the part of the widget that survives ancestor clipping (and the
        // screen bounds) is actually painted, so test that visible rectangle.
        const x0 = Math.max(clipBox.x0, box.x0);
        const y0 = Math.max(clipBox.y0, box.y0);
        const x1 = Math.min(clipBox.x1, box.x1);
        const y1 = Math.min(clipBox.y1, box.y1);
        if (x1 > x0 && y1 > y0) {
          const corners = [];
          if (outsideRound(x0, y0)) corners.push('top-left');
          if (outsideRound(x1, y0)) corners.push('top-right');
          if (outsideRound(x0, y1)) corners.push('bottom-left');
          if (outsideRound(x1, y1)) corners.push('bottom-right');
          if (corners.length > 0) {
            pushBounded(
              roundClips,
              `[round-clip] ${formatNodeRef(node)}: box (${x0},${y0})-(${x1},${y1}) extends outside round screen `
                + `${screenW}x${screenH} (${corners.join(', ')}); move inward into the inscribed safe area`,
            );
          }
        }
      }
    }

    const children = Array.isArray(node.children) ? node.children : [];
    if (!COMPOSITE_PARENTS.has(kind) && children.length > 1) {
      const parentBox = nodeBox(node);
      const candidates = [];
      for (const child of children) {
        if (!isObject(child) || child.hidden === true) continue;
        if (!isOverlapParticipant(child)) continue;
        const cbox = nodeBox(child);
        if (!cbox || !isBoxOnScreen(cbox, rootBox)) continue;
        if (isBackgroundImage(child, cbox, parentBox, screenW, screenH)) continue;
        candidates.push({ node: child, box: cbox });
      }
      for (let i = 0; i < candidates.length; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
          const a = candidates[i];
          const b = candidates[j];
          const ix0 = Math.max(a.box.x0, b.box.x0);
          const iy0 = Math.max(a.box.y0, b.box.y0);
          const ix1 = Math.min(a.box.x1, b.box.x1);
          const iy1 = Math.min(a.box.y1, b.box.y1);
          if (ix1 <= ix0 || iy1 <= iy0) continue;
          const interArea = (ix1 - ix0) * (iy1 - iy0);
          const minArea = Math.min(a.box.area, b.box.area);
          const ratio = minArea > 0 ? interArea / minArea : 0;
          if (interArea >= minOverlapArea && ratio > minOverlapRatio) {
            pushBounded(
              overlaps,
              `[overlap] ${formatNodeRef(a.node)} and ${formatNodeRef(b.node)} overlap by `
                + `${Math.round(ratio * 100)}% (${interArea}px²)`,
            );
          }
        }
      }
    }

    // Containers clip children unless they explicitly let content overflow.
    // Intersect progressively so scroll viewports and nested wrappers narrow
    // the visible rectangle passed down the tree.
    let childClip = clipBox;
    if (node.overflow !== true && box) {
      const cx0 = Math.max(clipBox.x0, box.x0);
      const cy0 = Math.max(clipBox.y0, box.y0);
      const cx1 = Math.min(clipBox.x1, box.x1);
      const cy1 = Math.min(clipBox.y1, box.y1);
      childClip = cx1 > cx0 && cy1 > cy0
        ? { x0: cx0, y0: cy0, x1: cx1, y1: cy1 }
        : { x0: 0, y0: 0, x1: 0, y1: 0 };
    }

    for (const child of children) walk(child, false, false, childClip);
  };

  walk(root, false, true, { x0: 0, y0: 0, x1: screenW, y1: screenH });

  const duplicates = [];
  for (const name of [...nameCounts.keys()].sort()) {
    const count = nameCounts.get(name);
    if (count >= 2) {
      pushBounded(
        duplicates,
        `[duplicate-name] "@${name}" appears ${count} times on screen; @name gestures may target the wrong widget`,
      );
    }
  }

  if (lowContrast.length >= limit) {
    lowContrast.push(`[low-contrast] ... more low-contrast labels were not listed (limit ${limit})`);
  }
  if (overlaps.length >= limit) {
    overlaps.push(`[overlap] ... more overlapping sibling pairs were not listed (limit ${limit})`);
  }
  if (tinyTargets.length >= limit) {
    tinyTargets.push(`[tiny-target] ... more tiny clickable targets were not listed (limit ${limit})`);
  }
  if (duplicates.length >= limit) {
    duplicates.push(`[duplicate-name] ... more duplicate names were not listed (limit ${limit})`);
  }
  if (roundClips.length >= limit) {
    roundClips.push(`[round-clip] ... more round-clipped widgets were not listed (limit ${limit})`);
  }

  return [...out, ...lowContrast, ...overlaps, ...tinyTargets, ...duplicates, ...roundClips];
}

/**
 * Slim flat view of semantically meaningful widgets for low-token MCP replies.
 *
 * Drops anonymous decorative containers and keeps only nodes that carry a
 * non-empty `name`, non-empty `text`, interactive/state fields (`clickable`,
 * `checked`, `value`, scrollable `scrollX`/`scrollY`), or a clip/overflow
 * diagnostic. Emits compact fields (`name`, `type`, `text`, `rect`, ...).
 *
 * @returns {{mode: 'interactive', nodes: object[], count: number, totalNodes: number, truncated?: boolean}}
 */
export function buildInteractiveTree(tree, { maxNodes = 200, maxText = 64, tolerance = 1 } = {}) {
  const source = sourceRoot(tree);
  if (!source) {
    return { mode: 'interactive', nodes: [], count: 0, totalNodes: 0 };
  }

  const nodeLimit = Number.isInteger(maxNodes) && maxNodes > 0 ? maxNodes : 200;
  const textLimit = Number.isInteger(maxText) && maxText >= 0 ? maxText : 64;
  const nodes = [];
  let visited = 0;
  let truncated = tree?.truncated === true;

  const walk = (node, parent) => {
    if (!isObject(node)) return;
    visited += 1;

    const w = Number(node.w);
    const h = Number(node.h);
    const selfW = Number(node.selfW);
    const selfH = Number(node.selfH);
    const isClip = node.clip === true
      || (Number.isFinite(selfW) && Number.isFinite(w) && selfW > w + tolerance)
      || (Number.isFinite(selfH) && Number.isFinite(h) && selfH > h + tolerance);

    let isOverflow = false;
    if (isObject(parent) && parent.scrollable !== true && parent.overflow !== true
        && Number.isFinite(parent.absX) && Number.isFinite(parent.absY)
        && Number.isFinite(parent.w) && Number.isFinite(parent.h)
        && Number.isFinite(node.absX) && Number.isFinite(node.absY)
        && Number.isFinite(w) && Number.isFinite(h)) {
      const left = parent.absX;
      const top = parent.absY;
      const right = parent.absX + parent.w;
      const bottom = parent.absY + parent.h;
      if (node.absX < left - tolerance || node.absY < top - tolerance
          || node.absX + w > right + tolerance
          || node.absY + h > bottom + tolerance) {
        isOverflow = true;
      }
    }

    const hasName = typeof node.name === 'string' && node.name.length > 0;
    const hasText = typeof node.text === 'string' && node.text.length > 0;
    const isClickable = node.clickable === true;
    const hasChecked = node.checked !== undefined;
    const hasValue = node.value !== undefined;
    const hasScroll = node.scrollable === true
      && (node.scrollX !== undefined || node.scrollY !== undefined);

    if (hasName || hasText || isClickable || hasChecked || hasValue || hasScroll || isClip || isOverflow) {
      if (nodes.length >= nodeLimit) {
        truncated = true;
      } else {
        const entry = {};
        if (hasName) entry.name = node.name;
        const type = typeof node.cls === 'string' && node.cls.length > 0
          ? node.cls
          : (typeof node.type === 'string' && node.type.length > 0 ? node.type : null);
        if (type) entry.type = type;
        if (hasText) entry.text = truncateText(node.text, textLimit);
        const rx = Number.isFinite(node.absX) ? node.absX : node.x;
        const ry = Number.isFinite(node.absY) ? node.absY : node.y;
        if (Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(w) && Number.isFinite(h)) {
          entry.rect = [rx, ry, w, h];
        }
        if (isClickable) entry.clickable = true;
        if (hasChecked) entry.checked = node.checked;
        if (hasValue) entry.value = node.value;
        if (hasScroll) {
          if (node.scrollX !== undefined) entry.scrollX = node.scrollX;
          if (node.scrollY !== undefined) entry.scrollY = node.scrollY;
        }
        if (node.hidden === true) entry.hidden = true;
        if (isClip) entry.clip = true;
        if (isOverflow) entry.overflow = true;
        nodes.push(entry);
      }
    }

    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child, node);
  };

  walk(source, null);
  const totalNodes = Number.isInteger(tree?.nodes) ? tree.nodes : visited;
  return {
    mode: 'interactive',
    nodes,
    count: nodes.length,
    totalNodes,
    ...(truncated ? { truncated: true } : {}),
  };
}
