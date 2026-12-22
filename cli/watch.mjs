// File watching and `lvglui watch` command implementation.
//
// Shared by `cli/lvglui.mjs` (the `watch` command) and `cli/serve.mjs`
// (re-rendering on source/config/ui_port changes).

import fs from 'node:fs';
import path from 'node:path';

import { loadContext } from '../core/context.mjs';
import { renderProject } from '../core/render.mjs';

export const WATCH_DEBOUNCE_MS = 300;

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// renderProject keeps the PNG Buffer and the parsed tree for programmatic
// callers; neither belongs in a CLI JSON line (the Buffer alone is megabytes).
function stripRenderBuffers(result) {
  const copy = { ...result };
  delete copy.png;
  delete copy.tree;
  return copy;
}

function defaultReportContextFailure(ctx) {
  const problems = ctx.problems?.length > 0 ? ctx.problems : ['工程上下文无效'];
  for (const problem of problems) console.error(`[lvglui] ${problem}`);
  return 2;
}

function defaultReportRenderFailure(result) {
  const stage = result.error?.stage ?? 'unknown';
  console.error(`[lvglui] render failed (${stage}): ${result.error?.message ?? 'unknown error'}`);
  if (result.error?.buildLog) console.error(`[lvglui] build log: ${result.error.buildLog}`);
  for (const entry of result.diagnostics?.errors ?? []) {
    const location = entry.file
      ? `${entry.file}${entry.line ? `:${entry.line}` : ''}`
      : '';
    const code = entry.code ? ` ${entry.code}` : '';
    console.error(`[lvglui] ${location ? `${location} ` : ''}${entry.severity ?? 'error'}${code}: ${entry.message}`);
  }
  for (const hint of result.diagnostics?.hints ?? []) {
    console.error(`[lvglui] hint: ${hint}`);
  }
}

// Files outside uiDir whose edits change what a render should look like:
// ui_port.h (via its include dir), lvglui.json and sdkconfig. Missing files
// are skipped: watch only what actually exists.
export function extraWatchPaths(ctx) {
  const root = typeof ctx?.root === 'string' ? ctx.root : '';
  const configFile = typeof ctx?.configFile === 'string' && ctx.configFile !== ''
    ? ctx.configFile
    : (root === '' ? '' : path.join(root, 'lvglui.json'));
  const candidates = [ctx?.portInclude, configFile, root === '' ? '' : path.join(root, 'sdkconfig')];
  const result = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue;
    if (result.includes(candidate)) continue;
    try {
      fs.statSync(candidate);
      result.push(candidate);
    } catch {
      // not present: nothing to watch
    }
  }
  return result;
}

// Mount every fs.watch the watch/serve commands need. Every watcher gets an
// 'error' handler: a watched directory can be deleted or renamed at any time,
// and an unhandled 'error' event would crash the CLI instead of just stopping
// that one watch.
export function createProjectWatchers(ctx, onChange) {
  const watchers = [];
  const failures = [];
  let uiProblem = null;

  const mount = (target, { recursive = false, filter = null } = {}) => {
    try {
      const watcher = fs.watch(target, { recursive }, (_event, filename) => {
        if (filter && !filter(filename)) return;
        onChange();
      });
      watcher.on('error', (e) => {
        const message = `watch ${target}: ${e.message}`;
        failures.push(message);
        console.error(`[lvglui] ${message}`);
      });
      watchers.push(watcher);
      return null;
    } catch (e) {
      failures.push(`cannot watch ${target}: ${e.message}`);
      return e.message;
    }
  };

  if (typeof ctx.uiDir === 'string' && ctx.uiDir !== '') {
    uiProblem = mount(ctx.uiDir, {
      recursive: true,
      // Only C sources matter for a render; editor temp files must not loop.
      filter: (filename) => !filename || /\.(c|h)$/i.test(String(filename)),
    });
  }

  for (const target of extraWatchPaths(ctx)) {
    let stats;
    try {
      stats = fs.statSync(target);
    } catch {
      continue;
    }
    // Directory watches are recursive on Windows only (the platform this tool
    // targets); elsewhere watch the single file or the directory's children.
    mount(target, { recursive: process.platform === 'win32' && stats.isDirectory() });
  }

  return {
    failures,
    problem: uiProblem,
    close() {
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // already closed
        }
      }
      watchers.length = 0;
    },
  };
}

/**
 * Watch UI sources and project configuration, re-rendering on changes.
 *
 * @param {object} flags parsed CLI flags
 * @param {{ctx?: object, render?: Function, writeJson?: Function,
 *   reportContextFailure?: Function, reportRenderFailure?: Function}} [options]
 * @returns {number} 0 once watching, 2 on bad context, 3 on watcher failure
 */
export function runWatch(flags = {}, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const ctx = opts.ctx ?? loadContext({
    startDir: process.cwd(),
    projectDir: flags.project,
    cliWidth: flags.width,
    cliHeight: flags.height,
    requireUi: true,
  });
  const onContextFailure = typeof opts.reportContextFailure === 'function'
    ? opts.reportContextFailure
    : defaultReportContextFailure;
  if (!ctx.ok) return onContextFailure(ctx, false);

  const emitJson = typeof opts.writeJson === 'function' ? opts.writeJson : writeJson;
  const formatRender = typeof opts.renderResult === 'function' ? opts.renderResult : stripRenderBuffers;
  const onRenderFailure = typeof opts.reportRenderFailure === 'function'
    ? opts.reportRenderFailure
    : defaultReportRenderFailure;
  const render = typeof opts.render === 'function' ? opts.render : renderProject;

  console.error(`[lvglui] watching ${ctx.uiDir}`);
  emitJson({
    event: 'watching',
    project: ctx.root,
    uiDir: ctx.uiDir,
    width: ctx.display?.width ?? null,
    height: ctx.display?.height ?? null,
  });

  let busy = false;
  let queued = false;
  let timer = null;

  const renderNow = () => {
    timer = null;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    const result = render(ctx, {
      frames: flags.frames,
      rebuild: true,
      outDir: flags.out,
    });
    emitJson(formatRender(result));
    if (!result.ok) onRenderFailure(result);
    busy = false;
    if (queued) {
      queued = false;
      renderNow();
    }
  };

  const watchers = createProjectWatchers(ctx, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(renderNow, WATCH_DEBOUNCE_MS);
  });
  if (watchers.problem) {
    console.error(`[lvglui] cannot watch ${ctx.uiDir}: ${watchers.problem}`);
    watchers.close();
    return 3;
  }
  for (const failure of watchers.failures) console.error(`[lvglui] warning: ${failure}`);

  renderNow();
  const stop = () => {
    if (timer) clearTimeout(timer);
    watchers.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return 0;
}
