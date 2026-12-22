// Generate `<buildDir>/lv_conf.h` before compiling the host targets.
//
// CMake aborts configuration when the file is missing, so every build entry
// point (render, CLI `build`, MCP `build_ui`, preview's launcher rebuild) must
// prepare it first. Translation follows the firmware `sdkconfig` through
// kconfig.mjs (lv_conf_template.h whitelist); without one, the tool's bundled
// host/lv_conf.h is copied and the caller gets a warning. Both paths go through
// writeIfChanged, so an unchanged file keeps its mtime and Ninja does not
// rebuild hundreds of LVGL sources.

import fs from 'node:fs';
import path from 'node:path';

import { writeLvConf, applyOverrides } from './kconfig.mjs';
import { previewOverrides } from './font.mjs';
import { writeIfChanged } from './fsutil.mjs';

/**
 * Write `ctx.lvConfPath` for the current project.
 *
 * @param {object} ctx `loadContext`-shaped context (`sdkconfig`, `lvgl.dir`,
 *   `lvConfPath`, `config`, `toolDir`)
 * @param {string[]} [warnings] receives a note when the bundled config is used
 * @returns {{source: 'sdkconfig'|'bundled', file: string}}
 * @throws when the sdkconfig, template or bundled file cannot be read, or the
 *   destination cannot be written
 */
export function ensureLvConf(ctx, warnings = []) {
  if (!ctx || typeof ctx.lvConfPath !== 'string' || ctx.lvConfPath === '') {
    throw new Error('ctx.lvConfPath is required');
  }
  const overrides = previewOverrides(ctx.config);

  if (typeof ctx.sdkconfig === 'string' && ctx.sdkconfig !== '' && ctx.lvgl?.dir) {
    writeLvConf({
      sdkconfig: ctx.sdkconfig,
      lvglDir: ctx.lvgl.dir,
      out: ctx.lvConfPath,
      overrides,
    });
    return { source: 'sdkconfig', file: ctx.lvConfPath };
  }

  const toolDir = typeof ctx.toolDir === 'string' && ctx.toolDir !== ''
    ? ctx.toolDir
    : path.resolve(import.meta.dirname, '..');
  const fallback = path.join(toolDir, 'host', 'lv_conf.h');
  const fallbackText = fs.readFileSync(fallback, 'utf8');
  fs.mkdirSync(path.dirname(ctx.lvConfPath), { recursive: true });
  writeIfChanged(ctx.lvConfPath, applyOverrides(fallbackText, overrides));
  warnings.push(
    ctx.sdkconfig
      ? `sdkconfig is set but ctx.lvgl.dir is missing; copied ${fallback} to ${ctx.lvConfPath}`
      : `no sdkconfig; copied ${fallback} to ${ctx.lvConfPath}`,
  );
  return { source: 'bundled', file: ctx.lvConfPath };
}
