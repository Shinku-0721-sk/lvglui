#!/usr/bin/env node
// lvglui —— 用 C 写的 LVGL 界面，在 PC 上无头渲染成图 / 实时预览。
//
// 所有工程探测都交给 core/context.mjs（loadContext）；本文件只做参数解析、
// 命令编排、退出码和文本/JSON 输出，不复制核心逻辑。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadContext } from '../core/context.mjs';
import { renderProject, firstBuildError } from '../core/render.mjs';
import { findToolchain } from '../core/toolchain.mjs';
import { doctor } from '../core/doctor.mjs';
import { buildHost, writeBuildScript } from '../core/build.mjs';
import { previewProject, stopPreview } from '../core/preview.mjs';
import { initProject } from '../core/init.mjs';
import { newPage } from '../core/newpage.mjs';
import { discoverProject } from '../core/discover.mjs';
import { readText } from '../core/fsutil.mjs';
import { fontAddWithChanges, fontOff, fontStatus, FONT_PRESET, FONT_SIZE_MIN, FONT_SIZE_MAX } from '../core/font.mjs';
import { parseDiagnostics } from '../core/diagnostics.mjs';
import { DISPLAY_MAX, DISPLAY_MIN } from '../core/config.mjs';
import { normalizeTaps, parseTap } from '../core/taps.mjs';
import { normalizeGestures, parseGesture } from '../core/gestures.mjs';

const TOOL_DIR = path.resolve(import.meta.dirname, '..');

// One place for the version: package.json is the source of truth, and both the
// MCP server and --version report the same string.
function toolVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

const COMMANDS = new Set([
  'render',
  'build',
  'watch',
  'serve',
  'preview',
  'init',
  'new',
  'doctor',
  'dsh install',
  'font off',
  'font add',
  'font status',
  'help',
]);

const VALUE_FLAGS = new Set(['project', 'width', 'height', 'frames', 'out', 'port', 'preset', 'size', 'chars', 'name', 'font', 'dynamic', 'fs-path', 'freetype-dir', 'page', 'scroll', 'tap', 'gesture', 'max-heap-pct']);
const NUMBER_FLAGS = new Set(['width', 'height', 'frames', 'port', 'size', 'max-heap-pct']);
const KNOWN_FLAGS = new Set([
  'project',
  'width',
  'height',
  'frames',
  'out',
  'port',
  'json',
  'force',
  'noBuild',
  'noRender',
  'topmost',
  'stop',
  'preset',
  'size',
  'chars',
  'name',
  'font',
  'dynamic',
  'fsPath',
  'freetypeDir',
  'page',
  'scroll',
  'tap',
  'gesture',
  'maxHeapPct',
  'allPages',
  'dryRun',
  'help',
]);

const FRAMES_MAX = 10000;
const PORT_MAX = 65535;
const DEFAULT_SERVE_PORT = 8765;
// serve tries 8765-8774, matching the documented "port busy -> +1" behaviour.
const SERVE_PORT_ATTEMPTS = 10;

export const USAGE = `lvglui —— LVGL UI 无头渲染 / 预览工具

用法:
  node cli/lvglui.mjs <command> [options]

命令:
  render       渲染当前界面到 <project>/.lvglui/out（默认命令）
  build        只编译 host 渲染器
  watch        监听 UI 源码变化并持续重渲
  serve        启动 HTTP 预览（127.0.0.1:8765，端口占用时自动 +1）
  preview      打开实时预览窗口（多页可用 PgUp/PgDn 或 1-9 切换）
  init         在现有 ESP-IDF 工程中创建 UI 组件（已有 ui_port 原样保留）
  new <name>   在模板工程里新增一个页面，并注册到页面表
  doctor       检查工程 / 工具链 / 显示配置
  font add     生成工程字体子集（默认 tools 内置 Noto Sans SC）
  font off     移除生成的字体与 theme 接入
  font status  查看字体模式与缺字
  dsh install  生成 DeepSeek Harness 插件（当前版本可用）
  help         显示本帮助

选项:
  --project <dir>   工程目录（默认 LVGLUI_PROJECT 或当前目录）
  --width <n>       显示宽度（工程未配置 display 时必填，不会默认 240x320）
  --height <n>      显示高度
  --frames <n>      渲染帧数（默认 12）
  --out <dir>       渲染输出目录（默认 <project>/.lvglui/out）
  --no-build        渲染时跳过编译，直接复用已有 shot.exe
  --topmost        实时预览窗口置顶（Ctrl+Alt+T 也可以随时切换）
  --stop           关闭本工具启动的预览窗口（只用于 preview）
  --page <name|n>   render 只渲染某一页（数字页号从 0 开始，与 --all-pages 顺序一致）；
                    preview 用它作为启动页（数字页号从 1 开始，与标题栏和 1-9 键一致）
  --scroll <spec>   render 先滚动再截图：<y>、<name>=<y>、<name>=bottom（不能和 --all-pages 同用）
  --tap <x,y[,Nf|Nms]>  render 按绝对坐标点击后等待并截图；可按顺序重复，不能与 --all-pages 同用
  --gesture <spec>  render 执行手势后等待并截图：tap:<x>,<y>[,<wait>]、
                   longpress:<x>,<y>[,<hold>][,<wait>]、swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]、
                   drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]、wait:<dur>；
                   时长用 <N>f 或 <N>ms，可与 --tap 混排，不能与 --all-pages 同用
  --max-heap-pct <1-100>  render 后检查 LVGL 堆使用率，超过则 meta.budget.exceeded=true
  --all-pages       渲染所有页，另出一张 shot-sheet.png 总览
  --dry-run         new 只报告会改哪些文件，不落盘
  --version         打印工具版本与 CLI 路径后退出
  --json            render / build / doctor / new / preview 只向 stdout 输出结果 JSON，日志走 stderr
  --force           init 兼容参数（v1 不覆盖已有文件）
  --no-render       init 后不做空白页渲染
  --port <n>        serve 起始端口（默认 8765）
  --preset <name>   font add 字体预设（noto-sans-sc）
  --size <n>        font add 字号（8..64，默认 16）
  --chars <text>    font add 额外字符
  --dynamic <mode>  font add 字符集：labels（默认）、common（GB2312 一级 3755 常用字）或 freetype（运行时 TTF）
  --fs-path <p>     FreeType 模式设备端字体路径（默认 A:/fonts/<file>）
  --freetype-dir <d> 主机 FreeType 安装前缀（含 include/freetype2 与 lib）
  --name <id>       font add 生成的 C 符号名
  --font <path>     font add 自定义 TTF/OTF（与 --preset 二选一）

退出码: 0 成功；1 构建/渲染失败；2 用法或配置错误；3 运行时/IO 错误`;

function camelCase(key) {
  return key.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

/**
 * Parse argv without touching the filesystem or environment beyond the
 * documented LVGLUI_PROJECT default.
 *
 * @param {string[]} argv
 * @returns {{command:string, flags:object, positionals:string[]}}
 */
export function parseArgs(argv = []) {
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }

    let key = arg.slice(2);
    let inline;
    const eq = key.indexOf('=');
    if (eq !== -1) {
      inline = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (key === '') continue;

    let value = inline;
    if (value === undefined && VALUE_FLAGS.has(key)) {
      const next = argv[i + 1];
      if (typeof next === 'string' && !next.startsWith('--')) {
        value = next;
        i++;
      }
    }

    const name = camelCase(key);
    if (key === 'tap' || key === 'gesture') {
      (flags[key] ??= []).push(value);
      // Ordered raw sequence: runRender must replay --tap and --gesture in
      // exactly the argv order the user typed them.
      (flags.interactions ??= []).push({ type: key, value });
    } else if (VALUE_FLAGS.has(key)) {
      flags[name] = value === undefined
        ? true
        : NUMBER_FLAGS.has(key)
          ? Number(value)
          : value;
    } else {
      flags[name] = value === undefined ? true : value;
    }
  }

  let command = positionals.shift() ?? 'render';
  if (command === 'dsh') {
    const sub = positionals.shift();
    if (sub === 'install') command = 'dsh install';
    else if (sub !== undefined) {
      positionals.unshift(sub);
      command = 'dsh';
    }
  }
  if (command === 'font') {
    const sub = positionals.shift();
    if (sub === 'off' || sub === 'add' || sub === 'status') command = `font ${sub}`;
    else if (sub !== undefined) {
      positionals.unshift(sub);
      command = 'font';
    }
  }

  if (flags.project === undefined) {
    flags.project = process.env.LVGLUI_PROJECT || process.cwd();
  }
  if (flags.help === true) command = 'help';

  return { command, flags, positionals };
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// renderProject keeps the PNG Buffer and the parsed tree for programmatic
// callers; neither belongs in a CLI JSON line (the Buffer alone is megabytes).
function renderResult(result) {
  const copy = { ...result };
  delete copy.png;
  delete copy.tree;
  return copy;
}

function stepLogLine(step) {
  const files = `png=${step.png} tree=${step.tree}`;
  switch (step.type) {
    case 'tap':
      return `step ${step.step} tap (${step.x},${step.y}) +${step.waitMs}ms ${files}`;
    case 'longpress':
      return `step ${step.step} longpress (${step.x},${step.y}) hold ${step.holdMs}ms +${step.waitMs}ms ${files}`;
    case 'swipe':
      return `step ${step.step} swipe (${step.x1},${step.y1})->(${step.x2},${step.y2}) ${step.durationMs}ms +${step.waitMs}ms ${files}`;
    case 'drag':
      return `step ${step.step} drag (${step.x1},${step.y1})->(${step.x2},${step.y2}) ${step.durationMs}ms settle ${step.settleMs}ms +${step.waitMs}ms ${files}`;
    case 'wait':
      return `step ${step.step} wait ${step.waitMs}ms ${files}`;
    default:
      return `step ${step.step} ${step.type} ${files}`;
  }
}

function exitForRender(result) {
  switch (result.error?.stage) {
    case 'build':
      return 1;
    case 'ctx':
    case 'toolchain':
    case 'scroll':
    case 'taps':
    case 'budget':
      return 2;
    default:
      return 3;
  }
}

function printDiagnostics(diagnostics) {
  for (const entry of diagnostics?.errors ?? []) {
    const location = entry.file
      ? `${entry.file}${entry.line ? `:${entry.line}` : ''}`
      : '';
    const code = entry.code ? ` ${entry.code}` : '';
    console.error(`[lvglui] ${location ? `${location} ` : ''}${entry.severity ?? 'error'}${code}: ${entry.message}`);
  }
  for (const hint of diagnostics?.hints ?? []) {
    console.error(`[lvglui] hint: ${hint}`);
  }
}

// Doctor details can be objects (e.g. the font check reports the missing file
// and the expected macro); console.log would otherwise print [object Object].
function formatDetail(detail) {
  if (typeof detail === 'string') return detail;
  if (detail === null || typeof detail !== 'object') return String(detail);
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

function reportRenderFailure(result) {
  const stage = result.error?.stage ?? 'unknown';
  console.error(`[lvglui] render failed (${stage}): ${result.error?.message ?? 'unknown error'}`);
  if (result.error?.buildLog) console.error(`[lvglui] build log: ${result.error.buildLog}`);
  printDiagnostics(result.diagnostics);
}

function loadFor(command, flags) {
  return loadContext({
    startDir: process.cwd(),
    projectDir: flags.project,
    cliWidth: flags.width,
    cliHeight: flags.height,
    requireUi: command !== 'init' && command !== 'doctor',
  });
}

function reportContextFailure(ctx, json) {
  const problems = ctx.problems?.length > 0 ? ctx.problems : ['工程上下文无效'];
  for (const problem of problems) console.error(`[lvglui] ${problem}`);
  if (json) {
    writeJson({ ok: false, stage: 'ctx', root: ctx.root ?? null, problems });
  }
  return 2;
}

function printChecks(checks, { json = false } = {}) {
  for (const check of checks) {
    if (json && check.status !== 'fail') continue;
    const line = `[${check.status}] ${check.id}: ${check.message}`;
    if (check.status === 'fail') console.error(line);
    else console.log(line);
    if (check.detail && !json) console.log(`       ${formatDetail(check.detail)}`);
  }
}

function findToolchainFor(ctx) {
  try {
    return findToolchain({
      root: ctx.root,
      config: ctx.config,
      idf: ctx.idf,
      env: process.env,
    });
  } catch (e) {
    return { ok: false, problems: [`toolchain discovery failed: ${e.message}`] };
  }
}

function toolchainPaths(toolchain) {
  return { vcvars: toolchain.vcvars, cmake: toolchain.cmake, ninja: toolchain.ninja };
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

// Parse --tap and --gesture specs in their exact argv order. Flags built by
// hand (unit tests) without `interactions` fall back to taps then gestures.
export function interactionSteps(flags) {
  const tapStep = (value) => {
    const tap = parseTap(value);
    return {
      type: 'tap',
      ...tap,
      ...(tap.waitFrames === undefined && tap.waitMs === undefined ? { waitMs: 0 } : {}),
    };
  };
  if (Array.isArray(flags?.interactions)) {
    return flags.interactions.map((entry) => (entry.type === 'tap'
      ? tapStep(entry.value)
      : parseGesture(entry.value)));
  }
  return [
    ...(flags?.tap ?? []).map(tapStep),
    ...(flags?.gesture ?? []).map((value) => parseGesture(value)),
  ];
}

export function validationProblem(command, flags, positionals) {
  if (!COMMANDS.has(command)) return `未知命令: ${command}`;
  if (command === 'help') return null;

  for (const key of Object.keys(flags)) {
    if (key === 'interactions' && Array.isArray(flags.interactions)) continue;
    if (!KNOWN_FLAGS.has(key)) return `未知选项: --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  }
  if (command === 'new') {
    if (positionals.length === 0) return 'new 需要一个页名: lvglui new <name>';
    if (positionals.length > 1) return `new 只接受一个页名: ${positionals.join(' ')}`;
  }
  if (positionals.length > 0 && command !== 'new') {
    if (command === 'dsh install') return `dsh install 不接受额外参数: ${positionals.join(' ')}`;
    if (command === 'font add') {
      if (positionals.length > 1) return `font add 最多接受一个字体路径: ${positionals.join(' ')}`;
    } else if (command.startsWith('font ')) {
      return `${command} 不接受额外参数: ${positionals.join(' ')}`;
    } else {
      return `多余的参数: ${positionals.join(' ')}`;
    }
  }
  if (command === 'font add') {
    if (flags.font !== undefined && flags.preset !== undefined) {
      return '--font 与 --preset 不能同时使用';
    }
    if (flags.size !== undefined
      && (!Number.isInteger(flags.size) || flags.size < FONT_SIZE_MIN || flags.size > FONT_SIZE_MAX)) {
      return `--size 必须是 ${FONT_SIZE_MIN}..${FONT_SIZE_MAX} 的整数`;
    }
  }
  if (typeof flags.project !== 'string' || flags.project.trim() === '') {
    return '--project 需要一个目录路径';
  }
  if (flags.out !== undefined && (typeof flags.out !== 'string' || flags.out.trim() === '')) {
    return '--out 需要一个输出目录';
  }
  if (flags.width !== undefined
    && (!Number.isInteger(flags.width) || flags.width < DISPLAY_MIN || flags.width > DISPLAY_MAX)) {
    return `--width 必须是 ${DISPLAY_MIN}..${DISPLAY_MAX} 的整数`;
  }
  if (flags.height !== undefined
    && (!Number.isInteger(flags.height) || flags.height < DISPLAY_MIN || flags.height > DISPLAY_MAX)) {
    return `--height 必须是 ${DISPLAY_MIN}..${DISPLAY_MAX} 的整数`;
  }
  if (flags.frames !== undefined
    && (!isPositiveInteger(flags.frames) || flags.frames > FRAMES_MAX)) {
    return `--frames 必须是 1..${FRAMES_MAX} 的整数`;
  }
  if (flags.port !== undefined
    && (!isPositiveInteger(flags.port) || flags.port > PORT_MAX)) {
    return `--port 必须是 1..${PORT_MAX} 的整数`;
  }
  if (flags.page !== undefined && flags.allPages !== undefined) {
    return '--page 与 --all-pages 不能同时使用';
  }
  if (flags.page !== undefined && typeof flags.page !== 'string') {
    return '--page 需要一个页名';
  }
  if (flags.allPages !== undefined && command !== 'render') {
    return '--all-pages 只用于 render';
  }
  if (flags.scroll !== undefined && command !== 'render') {
    return '--scroll 只用于 render';
  }
  if (flags.scroll !== undefined && flags.allPages !== undefined) {
    return '--scroll 与 --all-pages 不能同时使用';
  }
  if (flags.scroll !== undefined && (typeof flags.scroll !== 'string' || flags.scroll === '')) {
    return '--scroll 需要一个值: <y>、<name>=<y> 或 <name>=bottom';
  }
  if (flags.tap !== undefined && command !== 'render') return '--tap 只用于 render';
  if (flags.gesture !== undefined && command !== 'render') return '--gesture 只用于 render';
  if (flags.tap !== undefined && flags.allPages !== undefined) return '--tap 与 --all-pages 不能同时使用';
  if (flags.gesture !== undefined && flags.allPages !== undefined) {
    return '--gesture 与 --all-pages 不能同时使用';
  }
  if (flags.tap !== undefined || flags.gesture !== undefined) {
    if (flags.gesture === undefined) {
      // Keep the original tap-only path and error messages untouched.
      try {
        normalizeTaps(flags.tap.map(parseTap));
      } catch (e) {
        return e.message;
      }
    } else {
      try {
        normalizeGestures(interactionSteps(flags));
      } catch (e) {
        return e.message;
      }
    }
  }
  if (flags.stop !== undefined && command !== 'preview') {
    return '--stop 只用于 preview';
  }
  if (flags.maxHeapPct !== undefined && command !== 'render') {
    return '--max-heap-pct 只用于 render';
  }
  if (flags.maxHeapPct !== undefined && flags.allPages !== undefined) {
    return '--max-heap-pct 与 --all-pages 不能同时使用';
  }
  if (flags.maxHeapPct !== undefined
    && (!/^[0-9]+$/.test(String(flags.maxHeapPct))
      || Number(flags.maxHeapPct) < 1 || Number(flags.maxHeapPct) > 100)) {
    return '--max-heap-pct 需要 1-100 的整数';
  }
  return null;
}

async function runRender(flags) {
  const ctx = loadFor('render', flags);
  if (!ctx.ok) return reportContextFailure(ctx, flags.json);

  if (flags.page !== undefined || flags.allPages !== undefined) {
    if (ctx.pages?.supported !== true) {
      const message = '界面没有实现 ui_page_* 契约（ui_page_count / ui_page_name / ui_page_show），无法按页渲染';
      console.error(`[lvglui] ${message}`);
      if (flags.json) writeJson({ ok: false, stage: 'pages', message });
      return 2;
    }
  }

  const renderOptions = {
    frames: flags.frames,
    rebuild: flags.noBuild !== true,
    outDir: flags.out,
    page: flags.page,
    allPages: flags.allPages === true,
    scroll: flags.scroll,
    maxHeapPct: flags.maxHeapPct,
  };
  if (flags.gesture !== undefined) {
    // Any --gesture (even `tap:...`) switches to the ordered gesture channel.
    renderOptions.gestures = interactionSteps(flags);
  } else if (flags.tap !== undefined) {
    renderOptions.taps = flags.tap.map(parseTap);
  }
  const result = renderProject(ctx, renderOptions);
  const value = renderResult(result);

  if (flags.json) {
    writeJson(value);
    if (!result.ok) reportRenderFailure(result);
  } else if (result.ok) {
    const pageCount = Array.isArray(result.pages) ? result.pages.length : 0;
    const suffix = pageCount > 1 ? ` pages=${pageCount} sheet=${result.pngPath}` : '';
    console.log(`[lvglui] png=${result.pngPath} meta=${result.metaPath} tree=${result.treePath}${suffix}`);
    if (result.interaction) {
      const steps = result.interaction.steps;
      const legacyTapLog = steps.every((step) => step.type === 'tap');
      for (const step of steps) {
        if (legacyTapLog) {
          console.log(`[lvglui] tap ${step.step} (${step.x},${step.y}) +${step.waitMs}ms png=${step.png} tree=${step.tree}`);
        } else {
          console.log(`[lvglui] ${stepLogLine(step)}`);
        }
      }
    }
    if (result.memory?.lvgl) {
      const m = result.memory.lvgl;
      const where = typeof m.page === 'string' && m.page !== '' ? `[${m.page}] ` : '';
      console.log(`[lvglui] ${where}${m.summary ?? `heap ${m.usedPct}% used`}`);
    }
    if (result.budget?.exceeded) {
      console.warn(`[lvglui] heap budget exceeded: ${result.memory.lvgl.usedPct}% > ${result.budget.heapPct}%`);
    }
  } else {
    reportRenderFailure(result);
  }

  return result.ok ? 0 : exitForRender(result);
}

async function runBuild(flags) {
  const ctx = loadFor('build', flags);
  if (!ctx.ok) return reportContextFailure(ctx, flags.json);

  const found = findToolchainFor(ctx);
  if (!found.ok) {
    const problems = found.problems ?? ['toolchain not found'];
    for (const problem of problems) console.error(`[lvglui] ${problem}`);
    if (flags.json) writeJson({ ok: false, stage: 'toolchain', problems });
    return 2;
  }

  const buildCtx = { ...ctx, toolchain: toolchainPaths(found) };
  try {
    writeBuildScript(buildCtx);
  } catch (e) {
    console.error(`[lvglui] cannot write build script: ${e.message}`);
    if (flags.json) writeJson({ ok: false, stage: 'ctx', problems: [e.message] });
    return 2;
  }

  const build = buildHost(buildCtx);
  let diagnostics = null;
  let logText = build.stderr;
  if (!build.ok) {
    let log = build.stderr;
    try {
      // The log is written by cmd.exe in the OEM code page; readText decodes
      // UTF-8 first and falls back to GBK, so messages are readable.
      const logged = build.logPath ? readText(build.logPath) : null;
      if (logged) log = logged;
    } catch {
      // keep captured stderr
    }
    logText = log;
    diagnostics = parseDiagnostics(log ?? '', { root: ctx.root, toolDir: ctx.toolDir });
  }

  const failure = build.busy
    ? {
        stage: 'build',
        code: 'BUILD_BUSY',
        message: `another lvglui build is running (${build.stderr})`,
        holder: build.busy.holder ?? null,
        hint: 'close the preview window (or call preview_ui with stop) and retry',
      }
    : (!build.ok ? {
        stage: 'build',
        code: 'BUILD_FAILED',
        message: 'build failed',
        firstError: firstBuildError(logText, diagnostics ?? { errors: [] }),
      } : null);

  const value = {
    ok: build.ok,
    exitCode: build.exitCode,
    durationMs: build.durationMs,
    logPath: build.logPath,
    ...(diagnostics ? { diagnostics } : {}),
    ...(failure ? { error: failure } : {}),
  };

  if (flags.json) {
    writeJson(value);
    if (!build.ok) printDiagnostics(diagnostics);
  } else if (build.ok) {
    console.log(`[lvglui] build ok exit=0 log=${build.logPath} (${build.durationMs} ms)`);
  } else {
    console.error(`[lvglui] build failed exit=${build.exitCode ?? '?'} log=${build.logPath ?? '(none)'}`);
    if (failure?.code === 'BUILD_BUSY') {
      console.error(`[lvglui] ${failure.message}`);
      console.error(`[lvglui] hint: ${failure.hint}`);
    } else if (failure?.firstError) {
      console.error(`[lvglui] ${failure.firstError}`);
    }
    printDiagnostics(diagnostics);
  }

  return build.ok ? 0 : 1;
}

async function runDoctor(flags) {
  const ctx = loadFor('doctor', flags);
  const toolchain = findToolchainFor(ctx);
  const result = doctor(ctx, { toolchain });

  if (flags.json) {
    writeJson(result);
    for (const check of result.problems ?? []) {
      if (typeof check === 'string') {
        console.error(`[lvglui] ${check}`);
        continue;
      }
      console.error(`[lvglui] [${check.status ?? 'fail'}] ${check.id ?? '?'}: ${check.message ?? ''}`);
      const detail = check.detail === undefined ? [] : (Array.isArray(check.detail) ? check.detail : [check.detail]);
      for (const line of detail) console.error(`       ${formatDetail(line)}`);
    }
  } else {
    for (const warning of ctx.warnings ?? []) console.error(`[lvglui] warning: ${warning}`);
    printChecks(result.checks);
    if (!result.ok) console.error('[lvglui] doctor 发现问题，见上面的 fail 项');
  }

  return result.ok ? 0 : 1;
}

async function runInit(flags) {
  const ctx = loadFor('init', flags);
  const result = initProject(ctx, {
    width: flags.width,
    height: flags.height,
    force: flags.force === true,
  });

  if (!result.ok) {
    for (const problem of result.problems) console.error(`[lvglui] ${problem}`);
    return 2;
  }

  console.log(`[lvglui] init 创建了 ${result.created.length} 个文件（${ctx.root}）：`);
  for (const created of result.created) console.log(`  + ${created}`);
  if (Array.isArray(result.skipped) && result.skipped.length > 0) {
    // Existing components/ui_port is project-owned hardware code: init keeps
    // every byte and only scaffolds what was missing.
    console.log(`[lvglui] 保留已存在的 ui_port 组件（未改动，${result.skipped.length} 个路径）：`);
    for (const skipped of result.skipped) console.log(`  = ${skipped}`);
  }
  console.log('');
  console.log(result.snippet);
  console.error('[lvglui] 把上面的代码放到 LVGL 显示/触摸初始化完成之后');

  if (flags.noRender) return 0;

  // init 刚写完 lvglui.json / UI 源码；必须用 requireUi:true 重新探测，
  // 旧 ctx 里没有新 UI。
  const next = loadContext({
    startDir: process.cwd(),
    projectDir: flags.project,
    cliWidth: flags.width,
    cliHeight: flags.height,
    requireUi: true,
  });
  if (!next.ok) {
    for (const problem of next.problems) console.error(`[lvglui] ${problem}`);
    return 2;
  }

  const toolchain = findToolchainFor(next);
  const check = doctor(next, { toolchain });
  printChecks(check.checks);

  const rendered = renderProject(next, { frames: flags.frames, outDir: flags.out });
  if (rendered.ok) {
    console.log(`[lvglui] png=${rendered.pngPath} meta=${rendered.metaPath} tree=${rendered.treePath}`);
    return 0;
  }

  reportRenderFailure(rendered);
  return exitForRender(rendered);
}

async function runNew(flags, positionals) {
  // `new` only needs the project root and the UI directory; a display config
  // is not required yet, so use discovery instead of loadContext.
  const discovery = discoverProject(flags.project, { toolRoot: TOOL_DIR, requireUi: false });
  if (!discovery.uiDir) {
    const problems = discovery.problems.length > 0 ? discovery.problems : ['没有找到 UI 目录'];
    for (const problem of problems) console.error(`[lvglui] ${problem}`);
    if (flags.json) writeJson({ ok: false, stage: 'ctx', root: discovery.root ?? null, problems });
    return 2;
  }

  const result = newPage(discovery, { name: positionals[0], dryRun: flags.dryRun === true });
  if (!result.ok) {
    for (const problem of result.problems) console.error(`[lvglui] ${problem}`);
    if (flags.json) {
      writeJson({ ok: false, stage: result.stage, root: discovery.root, page: positionals[0], problems: result.problems });
    }
    return result.stage === 'io' ? 3 : 2;
  }

  if (flags.json) {
    writeJson(result);
    for (const warning of result.warnings) console.error(`[lvglui] warning: ${warning}`);
    return 0;
  }

  const verb = result.dryRun ? 'would add' : 'added';
  console.log(`[lvglui] ${verb} page "${result.page}" (${result.pages.before} -> ${result.pages.after} pages)`);
  for (const created of result.created) console.log(`  + ${created}`);
  for (const updated of result.updated) console.log(`  ~ ${updated}`);
  if (result.backups.length > 0) {
    for (const backup of result.backups) console.log(`[lvglui] backup: ${backup}`);
  }
  for (const warning of result.warnings) console.error(`[lvglui] warning: ${warning}`);
  if (!result.dryRun) console.log('[lvglui] 下一步: node cli/lvglui.mjs render --all-pages');
  return 0;
}

/**
 * Open the live preview window.
 *
 * `options` is a test seam: `ctx` injects a loaded context, `preview` replaces
 * `previewProject` and `exit` replaces `process.exit` so unit tests can assert
 * the JSON contract without spawning a window.
 *
 * @param {object} flags parsed CLI flags
 * @param {{ctx?: object, preview?: Function, exit?: Function}} [options]
 * @returns {Promise<number>} exit code
 */
export async function runPreview(flags, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const ctx = opts.ctx ?? loadFor('preview', flags);
  if (!ctx.ok) return reportContextFailure(ctx, flags.json);

  if (flags.stop === true) {
    const r = stopPreview(ctx);
    if (flags.json) writeJson(r);
    else console.log(`[lvglui] ${r.message}${r.pid ? ` (pid ${r.pid})` : ''}`);
    return r.ok ? 0 : 1;
  }

  if (flags.page !== undefined && ctx.pages?.supported !== true) {
    const message = '界面没有实现 ui_page_* 契约（ui_page_count / ui_page_name / ui_page_show），不能按页预览';
    if (flags.json) writeJson({ ok: false, stage: 'pages', message });
    else console.error(`[lvglui] ${message}`);
    return 2;
  }

  const preview = typeof opts.preview === 'function' ? opts.preview : previewProject;
  // ui_port.h lives outside uiDir; the C window must watch it too, otherwise
  // editing the port header leaves the preview showing stale data.
  const extraWatch = typeof ctx.portInclude === 'string' && ctx.portInclude !== '' ? [ctx.portInclude] : [];
  const result = preview(ctx, { topmost: flags.topmost === true, page: flags.page, extraWatch });
  if (!result.ok) {
    if (flags.json) writeJson(result);
    console.error(`[lvglui] preview failed (${result.error?.stage ?? 'unknown'}): ${result.error?.message ?? 'unknown error'}`);
    switch (result.error?.stage) {
      case 'ctx':
      case 'toolchain':
        return 2;
      case 'build':
        return 1;
      default:
        return 3;
    }
  }

  if (flags.json) writeJson(result);
  else console.log(`[lvglui] preview pid=${result.pid} args=${(result.args ?? []).join(' ')}`);
  // previewProject 的窗口是 detached 的子进程；不主动退出的话 CLI 会一直
  // 挂在这个 child handle 上。先 flush stdout，再退出，窗口本身继续运行。
  const exit = typeof opts.exit === 'function' ? opts.exit : process.exit;
  process.stdout.write('', () => exit(0));
  return 0;
}

const WATCH_DEBOUNCE_MS = 300;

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
function createProjectWatchers(ctx, onChange) {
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

function runWatch(flags) {
  const ctx = loadFor('watch', flags);
  if (!ctx.ok) return reportContextFailure(ctx, false);

  console.error(`[lvglui] watching ${ctx.uiDir}`);
  writeJson({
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
    const result = renderProject(ctx, {
      frames: flags.frames,
      rebuild: true,
      outDir: flags.out,
    });
    writeJson(renderResult(result));
    if (!result.ok) reportRenderFailure(result);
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

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>lvglui preview</title>
<style>
  html, body { margin: 0; height: 100%; background: #12151c; color: #e6e9f0;
    font: 13px/1.4 ui-monospace, Consolas, monospace; }
  main { display: flex; flex-direction: column; align-items: center; gap: 12px;
    padding: 16px; box-sizing: border-box; min-height: 100%; }
  img { max-width: 100%; height: auto; image-rendering: pixelated;
    box-shadow: 0 0 0 1px #2a2f3a; background: #000; }
  pre { margin: 0; color: #9aa4b2; white-space: pre-wrap; }
</style>
</head>
<body>
<main>
  <img id="shot" src="/shot.png" alt="LVGL 渲染结果">
  <pre id="status">waiting for first render…</pre>
</main>
<script>
const img = document.getElementById('shot');
const status = document.getElementById('status');
const events = new EventSource('/events');
events.onmessage = (event) => {
  let data;
  try { data = JSON.parse(event.data); } catch { return; }
  if (data.ok && data.bust) {
    img.src = '/shot.png?t=' + data.bust;
    const t = data.timings || {};
    status.textContent = 'ok  ' + new Date(data.t).toLocaleTimeString()
      + '  frames=' + (data.frames ?? '?')
      + '  shot=' + (t.shotMs ?? '?') + 'ms  encode=' + (t.encodeMs ?? '?') + 'ms';
  } else {
    status.textContent = 'render failed: ' + (data.error && data.error.message || 'unknown error');
  }
};
events.onerror = () => { status.textContent = 'event stream disconnected; retrying…'; };
</script>
</body>
</html>`;

/**
 * Serve the render output over HTTP with Server-Sent Events updates.
 *
 * `options` is the test seam for this long-running command: `ctx` injects a
 * loaded context, `port`/`portAttempts` pin the listen range, `renderOnce`
 * replaces the render subprocess, `onListening` receives a handle with
 * `close()`, and `installSignalHandlers: false` keeps process-level handlers
 * out of unit tests.
 *
 * @param {object} flags parsed CLI flags
 * @param {{ctx?: object, port?: number, portAttempts?: number,
 *   renderOnce?: Function, onListening?: Function,
 *   installSignalHandlers?: boolean}} [options]
 * @returns {Promise<number>} 0 once listening, 3 when no port can be bound
 */
export async function runServe(flags = {}, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const ctx = opts.ctx ?? loadFor('serve', flags);
  if (!ctx.ok) return reportContextFailure(ctx, false);

  const clients = new Set();
  const shotDir = flags.out !== undefined
    ? path.resolve(flags.out)
    : (typeof ctx.outDir === 'string' && ctx.outDir !== '' ? ctx.outDir : path.join(ctx.root, '.lvglui', 'out'));
  let last = null;
  let busy = false;
  let queued = false;
  let renderChild = null;
  let shuttingDown = false;

  const broadcast = (result) => {
    const payload = {
      t: Date.now(),
      ok: result.ok === true,
      bust: Date.now(),
      frames: result.meta?.frames ?? null,
      timings: result.meta
        ? {
            buildMs: result.meta.buildMs,
            shotMs: result.meta.shotMs,
            encodeMs: result.meta.encodeMs,
          }
        : null,
      error: result.error ?? null,
      diagnostics: result.diagnostics
        ? {
            summary: result.diagnostics.summary,
            errors: result.diagnostics.errors.slice(0, 5),
            hints: result.diagnostics.hints,
          }
        : null,
    };
    last = payload;
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) {
      try {
        client.write(data);
      } catch {
        clients.delete(client);
      }
    }
  };

  // Never call renderProject() from an HTTP callback: it uses spawnSync and
  // would freeze the event loop. One child CLI render at a time instead.
  const finishRender = (result) => {
    busy = false;
    if (shuttingDown) return;
    broadcast(result);
    if (queued) {
      queued = false;
      queueRender();
    }
  };

  const renderArgs = () => {
    const args = [fileURLToPath(import.meta.url), 'render', '--project', ctx.root, '--json'];
    if (flags.width !== undefined) args.push('--width', String(flags.width));
    if (flags.height !== undefined) args.push('--height', String(flags.height));
    if (flags.frames !== undefined) args.push('--frames', String(flags.frames));
    if (flags.out !== undefined) args.push('--out', flags.out);
    if (flags.noBuild === true) args.push('--no-build');
    return args;
  };

  // Keep the running render child reachable so shutdown can kill the whole
  // tree; otherwise a build keeps .build-lock after the server exits.
  const spawnRender = (done) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(process.execPath, renderArgs(), {
      // Keep the child's cwd equal to this process so a relative --out
      // resolves to the same directory that /shot.png serves.
      cwd: process.cwd(),
      windowsHide: true,
      env: process.env,
    });
    renderChild = child;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (renderChild === child) renderChild = null;
      done(result);
    };

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', (e) => {
      finish({ ok: false, error: { stage: 'spawn', message: e.message } });
    });
    child.on('close', (code) => {
      let result;
      try {
        result = JSON.parse(stdout.trim());
      } catch {
        result = {
          ok: false,
          error: {
            stage: 'json',
            message: `render child exited ${code} without JSON${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`,
          },
        };
      }
      finish(result);
    });
  };

  const renderOnce = typeof opts.renderOnce === 'function' ? opts.renderOnce : null;
  const queueRender = () => {
    if (shuttingDown) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;

    if (renderOnce) {
      Promise.resolve()
        .then(() => renderOnce())
        .then(
          (result) => finishRender(result && typeof result === 'object'
            ? result
            : { ok: false, error: { stage: 'render', message: 'render produced no result' } }),
          (e) => finishRender({ ok: false, error: { stage: 'render', message: e?.message ?? String(e) } }),
        );
      return;
    }
    try {
      spawnRender(finishRender);
    } catch (e) {
      finishRender({ ok: false, error: { stage: 'spawn', message: e.message } });
    }
  };

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      // A malformed request target must not throw out of the connection
      // handler: that would be an uncaught exception and kill the server.
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : PAGE);
      return;
    }

    if (url.pathname === '/shot.png') {
      let stream;
      try {
        stream = fs.createReadStream(path.join(shotDir, 'shot.png'));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`cannot read shot.png: ${e.message}`);
        return;
      }
      stream.once('error', () => {
        if (!res.headersSent) res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('shot.png not ready');
      });
      stream.once('open', () => {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        if (req.method === 'HEAD') {
          stream.destroy();
          res.end();
          return;
        }
        stream.pipe(res);
      });
      return;
    }

    if (url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('retry: 1000\n\n');
      clients.add(res);
      if (last) res.write(`data: ${JSON.stringify(last)}\n\n`);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (url.pathname === '/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(last ?? { ok: null, pending: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  const basePort = Number.isInteger(opts.port)
    ? opts.port
    : (Number.isInteger(flags.port) ? flags.port : DEFAULT_SERVE_PORT);
  const attempts = Number.isInteger(opts.portAttempts) && opts.portAttempts > 0
    ? opts.portAttempts
    : SERVE_PORT_ATTEMPTS;

  // Await every listen attempt. Returning 0 before the ports are exhausted
  // used to let main() stamp a stale success code over the failure.
  let listening = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const port = basePort + attempt;
    const result = await listenAttempt(server, port);
    if (result.ok) {
      listening = result;
      break;
    }
    if (result.code === 'EADDRINUSE' && attempt < attempts - 1) {
      console.error(`[lvglui] port ${port} busy, trying ${port + 1}`);
      continue;
    }
    console.error(`[lvglui] cannot listen on 127.0.0.1:${port}: ${result.message}`);
    try {
      server.close();
    } catch {
      // never listened
    }
    return 3;
  }
  if (!listening) return 3;

  console.error(`[lvglui] serve http://127.0.0.1:${listening.port}`);
  console.error(`[lvglui] project=${ctx.root} out=${shotDir}`);

  // Re-render when the UI sources or the project config/port header change.
  let timer = null;
  const watchers = createProjectWatchers(ctx, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(queueRender, WATCH_DEBOUNCE_MS);
  });
  for (const failure of watchers.failures) console.error(`[lvglui] warning: ${failure}`);

  const killRenderChild = () => {
    const child = renderChild;
    renderChild = null;
    if (!child) return;
    try {
      if (process.platform === 'win32' && typeof child.pid === 'number') {
        // The render child spawns cmd -> cmake -> ninja. taskkill /T reaches
        // the whole tree; a bare kill would leave builders holding the lock.
        // Spawn it synchronously: the CLI exits right after close().
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // best effort: the process already exited
    }
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    shuttingDown = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    watchers.close();
    killRenderChild();
    try {
      server.close();
    } catch {
      // already closed
    }
  };

  const stop = () => {
    close();
    process.exit(0);
  };
  if (opts.installSignalHandlers !== false) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }

  queueRender();
  if (typeof opts.onListening === 'function') {
    opts.onListening({ server, port: listening.port, close });
  }
  return 0;
}

function listenAttempt(server, port) {
  return new Promise((resolve) => {
    const onError = (e) => {
      server.removeListener('listening', onListening);
      resolve({ ok: false, code: e.code ?? null, message: e.message });
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const address = server.address();
      const actual = typeof address === 'object' && address ? address.port : port;
      resolve({ ok: true, port: actual });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, '127.0.0.1');
    } catch (e) {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      resolve({ ok: false, code: e.code ?? null, message: e.message });
    }
  });
}

function toPosix(value) {
  return String(value).split(path.sep).join('/');
}

async function runDshInstall(flags) {
  const modulePath = path.join(TOOL_DIR, 'core', 'dsh.mjs');
  if (!fs.existsSync(modulePath)) {
    console.error('[lvglui] dsh installer not available: core/dsh.mjs 不存在');
    if (flags.json) writeJson({ ok: false, problems: ['core/dsh.mjs not available'] });
    return 2;
  }

  const { installDsh } = await import('../core/dsh.mjs');
  const result = installDsh(TOOL_DIR);
  const target = `file:${toPosix(path.join(TOOL_DIR, 'dsh'))}`;

  if (!result?.ok) {
    const problems = result?.problems ?? ['dsh install failed'];
    for (const problem of problems) console.error(`[lvglui] ${problem}`);
    if (flags.json) writeJson({ ok: false, problems, target });
    return 2;
  }

  if (flags.json) {
    writeJson({
      ok: true,
      patchFile: result.patchFile ?? null,
      target,
      note: '移动工具目录后需要重新运行 dsh install',
    });
    return 0;
  }

  console.log(`[lvglui] dsh 插件已生成: ${result.patchFile ?? path.join(TOOL_DIR, 'dsh')}`);
  console.log(`[lvglui] 安装: plugin_manager install_bundle target="${target}"`);
  console.log('[lvglui] 注意: 移动工具目录后需要重新运行 dsh install');
  return 0;
}

async function runFont(command, flags, positionals) {
  const ctx = loadFor('font', flags);
  if (!ctx.ok) return reportContextFailure(ctx, flags.json);

  let result;
  if (command === 'font add') {
    result = fontAddWithChanges(ctx, {
      fontPath: flags.font ?? positionals[0],
      preset: flags.preset,
      size: flags.size,
      chars: flags.chars,
      name: flags.name,
      dynamic: flags.dynamic,
      fsPath: flags.fsPath,
      freetypeDir: flags.freetypeDir,
    });
  } else if (command === 'font off') {
    result = fontOff(ctx);
  } else {
    result = fontStatus(ctx);
  }

  if (flags.json) {
    writeJson(result);
    return result.ok ? 0 : 2;
  }

  if (!result.ok) {
    for (const problem of result.problems ?? ['font operation failed']) {
      console.error(`[lvglui] ${problem}`);
    }
    return 2;
  }

  if (command === 'font add') {
    console.log(`[lvglui] font ${result.mode}/${result.dynamic ?? 'labels'}: ${result.file} (${result.chars} chars, ${result.glyphs} glyphs)`);
    if (result.fsPath) console.log(`[lvglui] 设备字体路径: ${result.fsPath}`);
    for (const file of result.created ?? []) console.log(`  + ${file}`);
    for (const file of result.updated ?? []) console.log(`  ~ ${file}`);
    for (const file of result.removed ?? []) console.log(`  - ${file}`);
    console.log('[lvglui] 字号是全局的：改动会重排所有使用该字体的文本；改完跑一次 render 确认布局。');
    if ((result.missing ?? []).length > 0) {
      console.log(`[lvglui] 缺字: ${result.missing.map((cp) => `U+${cp.toString(16).toUpperCase()}`).join(', ')}`);
    }
  } else if (command === 'font off') {
    console.log(`[lvglui] font off; 移除 ${result.removed.length} 个文件`);
    for (const file of result.removed) console.log(`  - ${file}`);
  } else {
    console.log(`[lvglui] font mode=${result.mode} dynamic=${result.dynamic ?? 'labels'} chars=${result.chars} glyphs=${result.glyphs} file=${result.file || '(none)'}${result.fsPath ? ` fs=${result.fsPath}` : ''}`);
  }
  for (const warning of result.warnings ?? []) console.error(`[lvglui] warning: ${warning}`);
  return 0;
}

/**
 * Run one CLI command. Async because `dsh install` and watch/serve setup use
 * promises; the long-running commands return immediately and keep the event
 * loop alive via their watcher/server handles.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>} exit code (also assigned to process.exitCode)
 */
export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    console.log(`lvglui ${toolVersion()} (${TOOL_DIR.split(path.sep).join('/')})`);
    process.exitCode = 0;
    return 0;
  }

  const { command, flags, positionals } = parseArgs(argv);

  if (command === 'help') {
    console.log(USAGE);
    process.exitCode = 0;
    return 0;
  }

  const problem = validationProblem(command, flags, positionals);
  if (problem) {
    console.error(`[lvglui] ${problem}`);
    console.error(USAGE);
    process.exitCode = 2;
    return 2;
  }

  let code;
  try {
    switch (command) {
      case 'render':
        code = await runRender(flags);
        break;
      case 'build':
        code = await runBuild(flags);
        break;
      case 'doctor':
        code = await runDoctor(flags);
        break;
      case 'init':
        code = await runInit(flags);
        break;
      case 'new':
        code = await runNew(flags, positionals);
        break;
      case 'preview':
        code = await runPreview(flags);
        break;
      case 'watch':
        code = runWatch(flags);
        break;
      case 'serve':
        code = await runServe(flags);
        break;
      case 'dsh install':
        code = await runDshInstall(flags);
        break;
      case 'font add':
      case 'font off':
      case 'font status':
        code = await runFont(command, flags, positionals);
        break;
      default:
        code = 2;
    }
  } catch (e) {
    console.error(`[lvglui] unexpected error: ${e.stack ?? e.message}`);
    code = 3;
  }

  process.exitCode = code;
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
