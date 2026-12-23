// Step-to-step widget tree diffing and built-in render assertions.
//
// Zero-dependency pure module shared by core/render.mjs (to attach stepDiffs
// to interaction metadata) and cli/lvglui-mcp.mjs (to evaluate `expect`
// assertions without extra round trips or reading step-N.json files).

export const MAX_CHANGES_PER_STEP = 30;
export const MAX_VISIBLE_TARGETS = 20;
export const MAX_EXPECTATIONS = 64;

const DIFF_FIELDS = ['text', 'checked', 'value', 'scrollX', 'scrollY', 'hidden'];

export const EXPECT_CONDITION_KEYS = [
  'exists',
  'hidden',
  'text',
  'textContains',
  'checked',
  'value',
  'valueMin',
  'valueMax',
  'scrollYMin',
  'scrollYMax',
  'scrollXMin',
  'scrollXMax',
  'shaChanged',
];

const EXPECT_BOOLEAN_KEYS = new Set(['exists', 'hidden', 'checked', 'shaChanged']);
const EXPECT_STRING_KEYS = new Set(['text', 'textContains']);
const EXPECT_NUMBER_KEYS = new Set([
  'value', 'valueMin', 'valueMax',
  'scrollYMin', 'scrollYMax', 'scrollXMin', 'scrollXMax',
]);
const EXPECT_ALLOWED_KEYS = new Set(['step', 'target', ...EXPECT_CONDITION_KEYS]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sourceRoot(tree) {
  if (!isObject(tree)) return null;
  return isObject(tree.root) ? tree.root : tree;
}

function normalizeTargetName(target) {
  if (typeof target !== 'string') return null;
  const trimmed = target.trim();
  if (trimmed === '') return null;
  const bare = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  return bare === '' ? null : bare;
}

function flattenTree(tree) {
  const root = sourceRoot(tree);
  if (!root) {
    return {
      rootName: null,
      entries: [],
      byKey: new Map(),
      namedCounts: new Map(),
      namedSet: new Set(),
      visibleNamed: [],
    };
  }

  const rawEntries = [];
  const namedCounts = new Map();
  const namedSet = new Set();
  const visibleNamed = [];
  const visibleNamedSeen = new Set();

  const walk = (node, structuralPath, ancestorHidden) => {
    if (!isObject(node)) return;
    const cls = typeof node.cls === 'string' && node.cls.length > 0
      ? node.cls
      : (typeof node.type === 'string' && node.type.length > 0 ? node.type : 'widget');
    const name = typeof node.name === 'string' && node.name.length > 0 ? node.name : null;
    const isHidden = ancestorHidden || node.hidden === true;

    if (name) {
      namedCounts.set(name, (namedCounts.get(name) ?? 0) + 1);
      namedSet.add(name);
      if (!isHidden && !visibleNamedSeen.has(name)) {
        visibleNamedSeen.add(name);
        visibleNamed.push(`@${name}`);
      }
    }

    const fields = {};
    for (const field of DIFF_FIELDS) {
      if (node[field] !== undefined) fields[field] = node[field];
    }

    rawEntries.push({ name, cls, structuralPath, fields });

    const children = Array.isArray(node.children) ? node.children : [];
    const clsCounts = new Map();
    for (const child of children) {
      if (!isObject(child)) continue;
      const childCls = typeof child.cls === 'string' && child.cls.length > 0
        ? child.cls
        : (typeof child.type === 'string' && child.type.length > 0 ? child.type : 'widget');
      const idx = clsCounts.get(childCls) ?? 0;
      clsCounts.set(childCls, idx + 1);
      walk(child, `${structuralPath}/${childCls}[${idx}]`, isHidden);
    }
  };

  const rootCls = typeof root.cls === 'string' && root.cls.length > 0
    ? root.cls
    : (typeof root.type === 'string' && root.type.length > 0 ? root.type : 'widget');
  const rootName = typeof root.name === 'string' && root.name.length > 0 ? root.name : null;
  walk(root, `${rootCls}[0]`, false);

  const byKey = new Map();
  const entries = rawEntries.map((entry) => {
    const uniqueName = entry.name !== null && namedCounts.get(entry.name) === 1;
    const key = uniqueName ? `@${entry.name}` : entry.structuralPath;
    const target = uniqueName ? `@${entry.name}` : (entry.name ? `@${entry.name}` : entry.structuralPath);
    const full = { ...entry, key, target };
    byKey.set(key, full);
    return full;
  });

  return { rootName, entries, byKey, namedCounts, namedSet, visibleNamed };
}

function isScreenChange(prev, next) {
  if (prev.rootName && next.rootName && prev.rootName !== next.rootName) {
    return true;
  }
  const prevSize = prev.namedSet.size;
  const nextSize = next.namedSet.size;
  if (prevSize === 0 || nextSize === 0) return false;

  let shared = 0;
  for (const name of prev.namedSet) {
    if (next.namedSet.has(name)) shared += 1;
  }
  if (shared === 0) return true;
  const union = prevSize + nextSize - shared;
  if (prevSize >= 2 && nextSize >= 2 && union > 0 && (shared / union) < 0.25) {
    return true;
  }
  return false;
}

/**
 * Compute a compact semantic diff between two widget trees.
 *
 * Matches widgets by unique `name` (formatted as `@name`), falling back to
 * stable structural `cls[idx]/...` paths for unnamed or duplicate-name nodes.
 * Whole-screen transitions collapse into `{ screenChanged: true, visibleTargets }`.
 */
export function diffTrees(prevTree, nextTree, {
  maxChanges = MAX_CHANGES_PER_STEP,
  maxVisibleTargets = MAX_VISIBLE_TARGETS,
} = {}) {
  const prev = flattenTree(prevTree);
  const next = flattenTree(nextTree);
  const limit = Number.isInteger(maxChanges) && maxChanges > 0 ? maxChanges : MAX_CHANGES_PER_STEP;
  const visLimit = Number.isInteger(maxVisibleTargets) && maxVisibleTargets > 0
    ? maxVisibleTargets
    : MAX_VISIBLE_TARGETS;

  if (isScreenChange(prev, next)) {
    return {
      screenChanged: true,
      visibleTargets: next.visibleNamed.slice(0, visLimit),
      changes: [],
    };
  }

  const allChanges = [];

  for (const [key, prevNode] of prev.byKey) {
    const nextNode = next.byKey.get(key);
    if (!nextNode) {
      if (prevNode.name !== null) {
        allChanges.push({ target: prevNode.target, field: 'exists', from: true, to: false });
      }
      continue;
    }
    for (const field of DIFF_FIELDS) {
      const from = prevNode.fields[field];
      const to = nextNode.fields[field];
      if (from === undefined && to === undefined) continue;
      if (from !== to) {
        allChanges.push({
          target: nextNode.target,
          field,
          from: from ?? null,
          to: to ?? null,
        });
      }
    }
  }

  for (const [key, nextNode] of next.byKey) {
    if (!prev.byKey.has(key) && nextNode.name !== null) {
      allChanges.push({ target: nextNode.target, field: 'exists', from: false, to: true });
    }
  }

  const truncated = allChanges.length > limit;
  return {
    screenChanged: false,
    changes: truncated ? allChanges.slice(0, limit) : allChanges,
    ...(truncated ? { truncatedChanges: allChanges.length - limit } : {}),
  };
}

function snapshotSha(snapshot) {
  if (!isObject(snapshot)) return null;
  if (typeof snapshot.rawSha256 === 'string' && snapshot.rawSha256.length > 0) return snapshot.rawSha256;
  if (typeof snapshot.sha256 === 'string' && snapshot.sha256.length > 0) return snapshot.sha256;
  return null;
}

/**
 * Build per-step diff summaries for a tap/gesture sequence.
 *
 * @param {{tree: object|null, rawSha256?: string, sha256?: string}|null} initialSnapshot
 * @param {Array<{step: number, gesture: string, target?: string, tree: object|null, rawSha256?: string, sha256?: string}>} stepSnapshots
 * @param {{maxChanges?: number, maxVisibleTargets?: number}} [options]
 */
export function buildStepDiffs(initialSnapshot, stepSnapshots = [], options = {}) {
  if (!Array.isArray(stepSnapshots)) return [];
  const out = [];
  for (let i = 0; i < stepSnapshots.length; i++) {
    const prev = i === 0 ? (initialSnapshot ?? null) : stepSnapshots[i - 1];
    const curr = stepSnapshots[i];
    const prevSha = snapshotSha(prev);
    const currSha = snapshotSha(curr);
    const shaChanged = prevSha !== null && currSha !== null ? prevSha !== currSha : null;
    const diff = prev?.tree && curr?.tree
      ? diffTrees(prev.tree, curr.tree, options)
      : { screenChanged: false, changes: [] };

    out.push({
      step: curr.step,
      gesture: curr.gesture,
      ...(curr.target !== undefined ? { target: curr.target } : {}),
      shaChanged,
      ...(diff.screenChanged ? { screenChanged: true, visibleTargets: diff.visibleTargets } : {}),
      changes: diff.changes,
      ...(diff.truncatedChanges ? { truncatedChanges: diff.truncatedChanges } : {}),
    });
  }
  return out;
}

/**
 * Validate an MCP `expect` assertion array. Throws a descriptive Error on any
 * malformed entry, unknown property, empty condition, or out-of-range step.
 *
 * @param {unknown} expectList
 * @param {{stepCount?: number|null}} [options]
 */
export function validateExpectations(expectList, { stepCount = null } = {}) {
  if (!Array.isArray(expectList) || expectList.length < 1 || expectList.length > MAX_EXPECTATIONS) {
    throw new Error(`expect 必须是长度 1..${MAX_EXPECTATIONS} 的数组`);
  }

  for (let i = 0; i < expectList.length; i++) {
    const item = expectList[i];
    const prefix = `expect[${i}]`;
    if (!isObject(item)) {
      throw new Error(`${prefix} 必须是对象`);
    }
    for (const key of Object.keys(item)) {
      if (!EXPECT_ALLOWED_KEYS.has(key)) {
        throw new Error(`${prefix}: 未知字段 ${JSON.stringify(key)}`);
      }
    }
    if (item.step !== undefined) {
      if (!Number.isSafeInteger(item.step) || item.step < 1) {
        throw new Error(`${prefix}: step 必须是 >= 1 的整数`);
      }
      if (stepCount !== null) {
        if (stepCount === 0) {
          throw new Error(`${prefix}: 当前调用未传 taps/gestures，不能指定 step=${item.step}`);
        }
        if (item.step > stepCount) {
          throw new Error(`${prefix}: step ${item.step} 超出手势步数范围 (1..${stepCount})`);
        }
      }
    }
    if (item.target !== undefined) {
      if (normalizeTargetName(item.target) === null) {
        throw new Error(`${prefix}: target 必须是非空控件名（如 "@btn_ok" 或 "btn_ok"）`);
      }
    }

    const conditions = EXPECT_CONDITION_KEYS.filter((key) => item[key] !== undefined);
    if (conditions.length === 0) {
      throw new Error(`${prefix}: 至少需要一个断言条件（如 exists/hidden/text/textContains/checked/value/valueMin/valueMax/scrollYMin/scrollYMax/shaChanged）`);
    }

    for (const key of conditions) {
      const value = item[key];
      if (EXPECT_BOOLEAN_KEYS.has(key) && typeof value !== 'boolean') {
        throw new Error(`${prefix}: ${key} 必须是 boolean`);
      }
      if (EXPECT_STRING_KEYS.has(key) && typeof value !== 'string') {
        throw new Error(`${prefix}: ${key} 必须是 string`);
      }
      if (EXPECT_NUMBER_KEYS.has(key) && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`${prefix}: ${key} 必须是有限数字`);
      }
      if (key === 'shaChanged' && stepCount === 0) {
        throw new Error(`${prefix}: 当前调用未传 taps/gestures（静态帧），不能断言 shaChanged`);
      }
      if (key !== 'shaChanged' && item.target === undefined) {
        throw new Error(`${prefix}: 断言 ${key} 时必须提供 target`);
      }
    }
  }
}

function findNamedNode(tree, targetName) {
  const root = sourceRoot(tree);
  if (!root || !targetName) return null;
  let hit = null;
  const walk = (node, ancestorHidden) => {
    if (!isObject(node) || hit !== null) return;
    const isHidden = ancestorHidden || node.hidden === true;
    if (node.name === targetName) {
      hit = { node, effectiveHidden: isHidden };
      return;
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child, isHidden);
  };
  walk(root, false);
  return hit;
}

/**
 * Evaluate validated `expect` assertions against rendered widget trees and
 * per-step diffs. Returns structured pass/fail results without throwing on
 * assertion mismatches.
 */
export function evaluateExpectations(expectList, {
  finalTree = null,
  stepTrees = [],
  stepDiffs = [],
} = {}) {
  const stepCount = Array.isArray(stepTrees) ? stepTrees.length : 0;
  validateExpectations(expectList, { stepCount });

  let passed = 0;
  let failed = 0;
  const results = [];

  for (let i = 0; i < expectList.length; i++) {
    const item = expectList[i];
    const resolvedStep = item.step !== undefined
      ? item.step
      : (stepCount > 0 ? stepCount : null);
    const tree = resolvedStep !== null ? (stepTrees[resolvedStep - 1] ?? null) : finalTree;
    const diff = resolvedStep !== null
      ? (stepDiffs.find((d) => d?.step === resolvedStep) ?? stepDiffs[resolvedStep - 1] ?? null)
      : null;
    const bareTarget = item.target !== undefined ? normalizeTargetName(item.target) : null;
    const found = bareTarget !== null ? findNamedNode(tree, bareTarget) : null;
    const node = found ? found.node : null;

    const failures = [];
    const fail = (field, expected, actual) => failures.push({ field, expected, actual });

    if (item.exists !== undefined) {
      const actual = node !== null;
      if (actual !== item.exists) fail('exists', item.exists, actual);
    }
    if (item.shaChanged !== undefined) {
      const actual = diff ? diff.shaChanged : null;
      if (actual !== item.shaChanged) fail('shaChanged', item.shaChanged, actual);
    }
    if (item.hidden !== undefined) {
      const actual = found ? found.effectiveHidden : null;
      if (actual !== item.hidden) fail('hidden', item.hidden, actual);
    }
    if (item.text !== undefined) {
      const actual = node && node.text !== undefined ? node.text : null;
      if (actual !== item.text) fail('text', item.text, actual);
    }
    if (item.textContains !== undefined) {
      const actual = node && typeof node.text === 'string' ? node.text : null;
      if (actual === null || !actual.includes(item.textContains)) {
        fail('textContains', item.textContains, actual);
      }
    }
    if (item.checked !== undefined) {
      const actual = node && node.checked !== undefined ? node.checked : null;
      if (actual !== item.checked) fail('checked', item.checked, actual);
    }
    if (item.value !== undefined) {
      const actual = node && node.value !== undefined ? node.value : null;
      if (actual !== item.value) fail('value', item.value, actual);
    }
    if (item.valueMin !== undefined) {
      const actual = node && node.value !== undefined ? node.value : null;
      if (typeof actual !== 'number' || actual < item.valueMin) {
        fail('valueMin', item.valueMin, actual);
      }
    }
    if (item.valueMax !== undefined) {
      const actual = node && node.value !== undefined ? node.value : null;
      if (typeof actual !== 'number' || actual > item.valueMax) {
        fail('valueMax', item.valueMax, actual);
      }
    }
    if (item.scrollYMin !== undefined) {
      const actual = node && node.scrollY !== undefined ? node.scrollY : null;
      if (typeof actual !== 'number' || actual < item.scrollYMin) {
        fail('scrollYMin', item.scrollYMin, actual);
      }
    }
    if (item.scrollYMax !== undefined) {
      const actual = node && node.scrollY !== undefined ? node.scrollY : null;
      if (typeof actual !== 'number' || actual > item.scrollYMax) {
        fail('scrollYMax', item.scrollYMax, actual);
      }
    }
    if (item.scrollXMin !== undefined) {
      const actual = node && node.scrollX !== undefined ? node.scrollX : null;
      if (typeof actual !== 'number' || actual < item.scrollXMin) {
        fail('scrollXMin', item.scrollXMin, actual);
      }
    }
    if (item.scrollXMax !== undefined) {
      const actual = node && node.scrollX !== undefined ? node.scrollX : null;
      if (typeof actual !== 'number' || actual > item.scrollXMax) {
        fail('scrollXMax', item.scrollXMax, actual);
      }
    }

    const ok = failures.length === 0;
    if (ok) passed += 1;
    else failed += 1;

    results.push({
      index: i,
      step: resolvedStep,
      ...(item.target !== undefined ? { target: item.target } : {}),
      ok,
      ...(failures.length > 0 ? { failures } : {}),
    });
  }

  return {
    ok: failed === 0,
    passed,
    failed,
    results,
  };
}
