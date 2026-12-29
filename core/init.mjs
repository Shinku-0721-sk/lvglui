// `init`: create the UI component from `ui-template/` and write the project
// config. Validation happens before the first write, so a rejected init leaves
// the target project untouched. v1 never overwrites: `force` is accepted for
// the CLI/MCP contract but has no effect here.

import fs from 'node:fs';
import path from 'node:path';

import { DISPLAY_MAX, DISPLAY_MIN, DISPLAY_SHAPES } from './config.mjs';

const CONFIG_FILE = 'lvglui.json';
const TEMPLATE_DIR = 'ui-template';
const DEFAULT_UI_DIR = 'components/app_ui';
const LVGL_COMPONENT_TOKEN = '__LVGL_COMPONENT__';
const CONFIG_EXISTS_PROBLEM = 'lvglui.json 已存在；init 不会覆盖';

// Copy order is also the order of the returned `created` list.
const PORT_TEMPLATE_DIR = 'ui-port-template';
// The ui_port component always lives at components/ui_port so ESP-IDF discovers
// it as its own component, whatever directory uiDir points at (e.g. main/ui).
const PORT_REL = 'components/ui_port';
const PORT_FILES = ['CMakeLists.txt', 'include/ui_port.h', 'ui_port_impl.c'];

// Copy order is also the order of the returned `created` list.
const TEMPLATE_FILES = [
  'CMakeLists.txt',
  'include/ui.h',
  'include/ui_theme.h',
  'include/ui_pages.h',
  'include/pages/home.h',
  'src/ui.c',
  'src/ui_pages.c',
  'src/ui_theme.c',
  'src/ui_port_stub.c',
  'src/pages/home.c',
];

// Text a business project pastes after LVGL/display bring-up. Kept byte-stable
// because the CLI and MCP print it verbatim.
const SNIPPET = [
  '#include "ui.h"',
  '',
  '/* 放在 LVGL 显示/触摸初始化完成之后 */',
  '/* 若 main/CMakeLists.txt 显式写了 REQUIRES 或 PRIV_REQUIRES，需要把 app_ui 加上 */',
  'ui_start(NULL);',
  '',
].join('\n');

function isDisplayDimension(value) {
  return Number.isInteger(value) && value >= DISPLAY_MIN && value <= DISPLAY_MAX;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function show(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  return String(value);
}

function statOrNull(target) {
  try {
    return fs.statSync(target);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`failed to inspect ${target}: ${e.message}`);
  }
}

// lstat-based existence check. Unlike stat, a dangling symlink or junction is
// still "present": init must preserve it rather than follow it or write through.
function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new Error(`failed to inspect ${target}: ${e.message}`);
  }
}

// `rel` is inside `root` when it is neither the root itself nor an escape.
function insideRoot(rel) {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// True when `child` is `parent` itself or lies below it.
function sameOrNested(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || insideRoot(rel);
}

// mkdir -p that records every directory this call actually creates. Existing
// directories are never recorded, so rollback cannot delete project content;
// an existing non-directory fails through mkdirSync with the OS error.
function mkdirTracked(rootAbs, dirAbs, createdDirs) {
  if (statOrNull(rootAbs) === null) {
    fs.mkdirSync(rootAbs, { recursive: true });
  }
  const rel = path.relative(rootAbs, dirAbs);
  if (!insideRoot(rel)) {
    fs.mkdirSync(dirAbs, { recursive: true });
    return;
  }
  let current = rootAbs;
  for (const part of rel.split(path.sep)) {
    if (part === '') continue;
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (stat === null) {
      fs.mkdirSync(current);
      createdDirs.push(current);
    } else if (stat.isSymbolicLink()) {
      throw new Error(`路径包含符号链接或目录联接，拒绝写入: ${current}`);
    } else if (!stat.isDirectory()) {
      // Let mkdirSync raise the same OS error for an occupied path segment.
      fs.mkdirSync(current);
    }
  }
}

// Walk every existing segment below `rootAbs`; a junction/symlink ancestor
// would redirect mkdir/copy outside the project even though the lexical
// relative path looks contained. Windows junctions are symlinks to lstat.
function findLinkedSegment(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  let current = rootAbs;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw new Error(`failed to inspect ${current}: ${e.message}`);
    }
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

// Recursive .c scan, symlinks skipped so a link loop cannot hang init. Any
// unreadable directory is an error: silently skipping it could hide an
// existing UI implementation.
function findCFiles(dir) {
  const found = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (e) {
      throw new Error(`failed to scan ${current}: ${e.message}`);
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.c') found.push(full);
    }
  }
  return found.sort();
}

// Config paths are relative when they stay under the project root, absolute
// otherwise. Always emitted with forward slashes so lvglui.json does not
// contain doubled JSON backslashes.
function configPath(rootAbs, value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const abs = path.resolve(rootAbs, value);
  const rel = path.relative(rootAbs, abs);
  if (rel === '') return '.';
  return toPosix(insideRoot(rel) ? rel : abs);
}

function buildConfig({ rootAbs, uiDir, width, height, shape, idfPath, lvglDir }) {
  const config = { schema: 1 };
  const idf = configPath(rootAbs, idfPath);
  if (idf !== null) config.idfPath = idf;
  const lvgl = configPath(rootAbs, lvglDir);
  if (lvgl !== null) config.lvglDir = lvgl;
  config.uiDir = uiDir;
  config.entry = 'ui_start';
  config.display = { width, height, colorDepth: 16 };
  if (shape === 'round') config.display.shape = 'round';
  config.build = { dir: '.lvglui/build' };
  config.font = { mode: 'off', dynamic: 'labels', file: '', size: 16, name: '', cjk: false, fsPath: '', freetypeDir: '' };
  return config;
}

/**
 * The C snippet a target project needs after its display/LVGL init.
 * `config` is accepted for interface symmetry; v1 always calls the default
 * entry (`ui_start`) with NULL.
 */
export function integrationSnippet(config) {
  void config;
  return SNIPPET;
}

/**
 * Create `<root>/<uiDir>/**` from `ui-template/` and `<root>/lvglui.json`.
 *
 * @param {object} ctx project context (`root`, `uiDir`, `config`, `idf`, `lvgl`, `display`)
 * @param {object} [options]
 * @param {number} [options.width] display width override
 * @param {number} [options.height] display height override
 * @param {boolean} [options.force] accepted but ignored; v1 never overwrites
 * @returns {{ok:boolean, created:string[], skipped:string[],
 *   configFile:string|null, snippet:string, problems:string[]}} `skipped`
 *   lists pre-existing paths this call deliberately left untouched (currently
 *   an existing `components/ui_port`)
 */
// Shared pre-flight for both target directories: inside the root, no symlink
// in the path, no existing .c files and no file we would overwrite.
function checkTarget({ problems, rootAbs, abs, rel, files, label }) {
  if (!insideRoot(rel)) {
    problems.push(`${label} 必须位于工程根内: "${rel}" (${abs})`);
    return;
  }
  const linked = findLinkedSegment(rootAbs, abs);
  if (linked !== null) {
    problems.push(`${label} 路径包含符号链接，拒绝写入: ${toPosix(path.relative(rootAbs, linked))} (${abs})`);
    return;
  }
  for (const name of files) {
    const dest = path.join(abs, name);
    const destLinked = findLinkedSegment(rootAbs, dest);
    if (destLinked !== null) {
      problems.push(`${label} 目标路径包含符号链接，拒绝写入: ${toPosix(path.relative(rootAbs, destLinked))} (${dest})`);
    }
  }
  const stat = lstatOrNull(abs);
  if (stat === null) return;
  if (!stat.isDirectory()) {
    problems.push(`${label} 已存在且不是目录，拒绝覆盖: ${abs}`);
    return;
  }
  const existingC = findCFiles(abs);
  if (existingC.length > 0) {
    const first = toPosix(path.relative(rootAbs, existingC[0]));
    problems.push(
      `${label} 已存在且包含 .c 文件，拒绝覆盖: ${first}` +
        (existingC.length > 1 ? ` (等共 ${existingC.length} 个)` : ''),
    );
  }
  for (const name of files) {
    const dest = path.join(abs, name);
    if (lstatOrNull(dest) !== null) {
      problems.push(`目标文件已存在，拒绝覆盖: ${toPosix(path.relative(rootAbs, dest))}`);
    }
  }
}

// Create a brand-new file exclusively and call `onCreated` only after the OS
// confirms this call owns the newly created inode. Closing the fd before
// unwinding lets Windows rollback unlink a partially written file cleanly.
function writeExclusiveTracked(dest, data, onCreated) {
  let fd = null;
  try {
    fd = fs.openSync(dest, 'wx');
    onCreated();
    fs.writeFileSync(fd, data);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function initProject(ctx, { width, height, shape, force = false } = {}) {
  void force;

  const created = [];
  const createdDirs = [];
  const skipped = [];
  const problems = [];
  let rootAbs = null;
  let configFile = null;
  let inFlightDest = null;
  let inFlightCreated = false;
  let configWritten = false;

  const fail = () => ({
    ok: false,
    created: [...created],
    skipped: [...skipped],
    configFile: null,
    snippet: '',
    problems: [...new Set(problems)],
  });

  try {
    if (ctx === null || typeof ctx !== 'object') {
      problems.push('initProject 需要项目 ctx');
      return fail();
    }

    rootAbs = path.resolve(typeof ctx.root === 'string' && ctx.root !== '' ? ctx.root : '.');
    configFile = path.join(rootAbs, CONFIG_FILE);

    if (lstatOrNull(configFile) !== null) {
      problems.push(CONFIG_EXISTS_PROBLEM);
    }

    // ---- Display: args first, then the detected display. No 240x320 default.
    const display = ctx.display !== null && typeof ctx.display === 'object' ? ctx.display : {};
    const resolvedWidth = width ?? display.width;
    const resolvedHeight = height ?? display.height;
    if (!isDisplayDimension(resolvedWidth) || !isDisplayDimension(resolvedHeight)) {
      problems.push(
        `width/height 必须是 ${DISPLAY_MIN}..${DISPLAY_MAX} 的整数，来自 --width/--height 或 ctx.display；` +
          `收到 width=${show(resolvedWidth)}, height=${show(resolvedHeight)}；init 不会默认 240x320`,
      );
    }

    const resolvedShape = shape ?? display.shape ?? 'rect';
    if (!DISPLAY_SHAPES.includes(resolvedShape)) {
      problems.push(`shape 必须是 "rect" 或 "round"，收到 ${show(resolvedShape)}`);
    }

    // ---- Target directories: the UI component (config.uiDir, then ctx.uiDir,
    // then the default) and the ui_port component at a fixed path. The port
    // must be its own component so that libapp_ui.a can resolve ui_port_*
    // symbols: anything living in `main` is linked *before* app_ui and is
    // scanned only once, so its archive members are never pulled in.
    const configuredUiDir = isNonEmptyString(ctx.config?.uiDir) ? ctx.config.uiDir : null;
    const contextUiDir = isNonEmptyString(ctx.uiDir) ? ctx.uiDir : null;
    const uiDirSpec = configuredUiDir ?? contextUiDir ?? DEFAULT_UI_DIR;
    const targetAbs = path.resolve(rootAbs, uiDirSpec);
    const relTarget = path.relative(rootAbs, targetAbs);
    const portRel = PORT_REL;
    const portAbs = path.resolve(rootAbs, portRel);

    // An existing ui_port component is hardware/business code owned by the
    // project: never inspect, rewrite or delete anything below it. When only
    // app_ui/lvglui.json are missing (a real board project that already wired
    // its sensors), skip the port scaffold, keep going with the rest and report
    // the preserved path in `skipped`.
    const portExists = lstatOrNull(portAbs) !== null;
    if (portExists) skipped.push(portRel);

    // ---- Templates (the checkout that owns this module). A skipped ui_port
    // needs no template, so a checkout missing ui-port-template files must not
    // block the app_ui/lvglui.json scaffold in that case.
    const toolDir = path.resolve(
      isNonEmptyString(ctx.toolDir) ? ctx.toolDir : path.join(import.meta.dirname, '..'),
    );
    const groups = [
      { dir: TEMPLATE_DIR, files: TEMPLATE_FILES, kind: 'UI', needed: true },
      { dir: PORT_TEMPLATE_DIR, files: PORT_FILES, kind: 'ui_port', needed: !portExists },
    ];
    const templateSources = groups.map((group) => {
      const files = new Map();
      if (!group.needed) return files;
      const dir = path.join(toolDir, group.dir);
      for (const rel of group.files) {
        const source = path.join(dir, rel);
        if (statOrNull(source) === null) problems.push(`${group.kind} 模板缺失: ${source}`);
        else files.set(rel, source);
      }
      return files;
    });

    // ---- LVGL component name: the CMake component is the directory basename
    // (`lvgl__lvgl` for managed_components, `lvgl` for components/lvgl).
    const lvglDirValue = ctx.lvgl?.dir;
    const lvglDir = isNonEmptyString(lvglDirValue) ? lvglDirValue : null;
    const componentName = lvglDir === null ? null : path.basename(path.resolve(rootAbs, lvglDir));
    if (componentName === null || componentName === '') {
      problems.push('ctx.lvgl.dir 未设置；无法确定 UI 组件的 REQUIRES 名称（init 未写入任何文件）');
    }

    if (sameOrNested(targetAbs, portAbs) || sameOrNested(portAbs, targetAbs)) {
      problems.push(
        `uiDir 与 ui_port 组件路径冲突（不能相同或互相包含）: uiDir="${toPosix(relTarget)}" (${targetAbs})，` +
          `ui_port="${portRel}" (${portAbs})`,
      );
    }

    checkTarget({ problems, rootAbs, abs: targetAbs, rel: relTarget, files: TEMPLATE_FILES, label: 'uiDir' });
    if (!portExists) {
      checkTarget({ problems, rootAbs, abs: portAbs, rel: portRel, files: PORT_FILES, label: 'ui_port 组件' });
    }

    if (problems.length > 0) return fail();

    // ---- Write. Validation is complete; failures here roll back the files
    // and directories this call created before reporting the error.
    const targets = [{ abs: targetAbs, files: TEMPLATE_FILES, sources: templateSources[0] }];
    if (!portExists) {
      targets.push({ abs: portAbs, files: PORT_FILES, sources: templateSources[1] });
    }
    for (const target of targets) {
      mkdirTracked(rootAbs, target.abs, createdDirs);
      for (const rel of target.files) {
        const source = target.sources.get(rel);
        const dest = path.join(target.abs, rel);
        const destLinked = findLinkedSegment(rootAbs, dest);
        if (destLinked !== null) {
          throw new Error(`目标路径包含符号链接或目录联接，拒绝写入: ${toPosix(path.relative(rootAbs, destLinked))}`);
        }
        mkdirTracked(rootAbs, path.dirname(dest), createdDirs);
        if (rel === 'CMakeLists.txt') {
          const text = fs.readFileSync(source, 'utf8').replaceAll(LVGL_COMPONENT_TOKEN, componentName);
          if (text.includes(LVGL_COMPONENT_TOKEN)) {
            throw new Error(`failed to substitute ${LVGL_COMPONENT_TOKEN} in ${source}`);
          }
          inFlightDest = dest;
          inFlightCreated = false;
          writeExclusiveTracked(dest, text, () => { inFlightCreated = true; });
        } else {
          const data = fs.readFileSync(source);
          inFlightDest = dest;
          inFlightCreated = false;
          writeExclusiveTracked(dest, data, () => { inFlightCreated = true; });
        }
        created.push(toPosix(path.relative(rootAbs, dest)));
        inFlightDest = null;
        inFlightCreated = false;
      }
    }

    const config = buildConfig({
      rootAbs,
      uiDir: toPosix(relTarget),
      width: resolvedWidth,
      height: resolvedHeight,
      shape: resolvedShape,
      idfPath: ctx.idf?.path,
      lvglDir,
    });
    inFlightDest = configFile;
    inFlightCreated = false;
    writeExclusiveTracked(configFile, `${JSON.stringify(config, null, 2)}\n`, () => { inFlightCreated = true; });
    configWritten = true;
    inFlightDest = null;
    inFlightCreated = false;

    return {
      ok: true,
      created,
      skipped,
      configFile,
      snippet: integrationSnippet(config),
      problems: [],
    };
  } catch (e) {
    problems.push(`init 失败: ${e.message}`);

    const cleanupWarning = (error, target) => {
      problems.push(`回滚清理失败: ${target}: ${error.message}`);
    };

    // Roll back best-effort in reverse order. Only paths created by this call
    // are removed; pre-existing project files and directories stay untouched.
    // 1. Partially written destination (only delete if this call created it).
    if (inFlightDest !== null && inFlightCreated) {
      try {
        fs.unlinkSync(inFlightDest);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') cleanupWarning(cleanupError, inFlightDest);
      }
    }
    // 2. Config file already written before a later step threw.
    if (configWritten && configFile !== null) {
      try {
        fs.unlinkSync(configFile);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') cleanupWarning(cleanupError, configFile);
      }
    }
    // 3. Files written by this call, newest first.
    if (rootAbs !== null) {
      for (const rel of [...created].reverse()) {
        const file = path.join(rootAbs, rel);
        try {
          fs.unlinkSync(file);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') cleanupWarning(cleanupError, file);
        }
      }
    }
    created.length = 0;
    // 4. Directories created by this call, deepest first; existing project
    // directories were never recorded and cannot be removed here.
    for (const dir of [...createdDirs].reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT' && cleanupError.code !== 'ENOTEMPTY') {
          cleanupWarning(cleanupError, dir);
        }
      }
    }

    return fail();
  }
}
