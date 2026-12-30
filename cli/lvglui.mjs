#!/usr/bin/env node
// lvglui —— 用 C 写的 LVGL 界面，在 PC 上无头渲染成图 / 实时预览。
//
// 所有工程探测都交给 core/context.mjs（loadContext）；本文件只做参数解析、
// 命令编排、退出码和文本/JSON 输出，不复制核心逻辑。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadContext } from '../core/context.mjs';
import { renderProjectAsync, firstBuildError } from '../core/render.mjs';
import { findToolchain } from '../core/toolchain.mjs';
import { doctor } from '../core/doctor.mjs';
import { buildHost } from '../core/build.mjs';
import { previewProjectAsync, SIM_SPEED_MAX, SIM_SPEED_MIN, stopPreview } from '../core/preview.mjs';
import { initProject } from '../core/init.mjs';
import { newPage } from '../core/newpage.mjs';
import { discoverProject } from '../core/discover.mjs';
import { readText } from '../core/fsutil.mjs';
import { fontAddWithChanges, fontOff, fontStatus, FONT_PRESET, FONT_SIZE_MIN, FONT_SIZE_MAX } from '../core/font.mjs';
import { parseDiagnostics } from '../core/diagnostics.mjs';
import { DISPLAY_MAX, DISPLAY_MIN, DISPLAY_SHAPES } from '../core/config.mjs';
import { normalizeTaps, parseTap } from '../core/taps.mjs';
import { normalizeGestures, parseGesture } from '../core/gestures.mjs';
import { parseMockPairs, validateMockObject } from '../core/mock.mjs';
import {
  MAX_SIM_DURATION_MS,
  MAX_SIM_TIMEOUT_MS,
  MAX_TICK_MS,
  MIN_SIM_TIMEOUT_MS,
  MIN_TICK_MS,
  parseSimCommand,
} from '../core/sim.mjs';
import {
  buildSceneFromRender,
  listScenes,
  normalizeTimelineSteps,
  parseTimelineStep,
  replayScene,
  resolveScenePath,
  saveScene,
  validateSeed,
} from '../core/scene.mjs';
import { evaluateExpectations, validateExpectations } from '../core/stepdiff.mjs';
import { setupToolchain } from '../core/setup.mjs';
import { extraWatchPaths, runWatch } from './watch.mjs';
import { runServe } from './serve.mjs';

export { extraWatchPaths, runServe };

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
  'replay',
  'scenes',
  'build',
  'watch',
  'serve',
  'preview',
  'init',
  'new',
  'doctor',
  'setup',
  'dsh install',
  'font off',
  'font add',
  'font status',
  'help',
]);

const VALUE_FLAGS = new Set(['project', 'width', 'height', 'shape', 'frames', 'seed', 'out', 'port', 'preset', 'size', 'chars', 'name', 'font', 'dynamic', 'fs-path', 'freetype-dir', 'page', 'scroll', 'tap', 'gesture', 'max-heap-pct', 'mock', 'mock-file', 'sim', 'sim-duration', 'sim-timeout', 'tick-ms', 'sim-speed', 'save', 'save-on-fail', 'to-step', 'branch-gesture', 'branch-mock', 'expect', 'url', 'sha256', 'dir']);
const NUMBER_FLAGS = new Set(['width', 'height', 'frames', 'port', 'size', 'max-heap-pct', 'sim-duration', 'sim-timeout', 'tick-ms', 'sim-speed']);
const KNOWN_FLAGS = new Set([
  'project',
  'width',
  'height',
  'shape',
  'frames',
  'seed',
  'out',
  'port',
  'json',
  'yes',
  'force',
  'url',
  'sha256',
  'dir',
  'noBuild',
  'rebuild',
  'forceBuild',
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
  'mock',
  'mockFile',
  'sim',
  'simDuration',
  'simTimeout',
  'tickMs',
  'simSpeed',
  'simLoop',
  'strictSim',
  'save',
  'saveOnFail',
  'toStep',
  'branchGesture',
  'branchMock',
  'expect',
  'verify',
  'list',
  'allPages',
  'dryRun',
  'help',
]);

// Non-enumerable carrier for parseArgs() errors so validationProblem() can
// reject them without polluting the public flags object.
const PARSE_ERRORS = Symbol('parseErrors');

function flagLabel(key) {
  return `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

// Single-valued string flags: when present they must be non-empty strings.
// Numeric flags go through NUMBER_FLAGS and repeatable flags are validated by
// their own parsers.
const STRING_VALUE_FLAGS = new Set([
  'project', 'shape', 'out', 'preset', 'chars', 'name', 'font', 'dynamic',
  'fsPath', 'freetypeDir', 'page', 'scroll', 'mockFile', 'sim', 'save', 'saveOnFail',
  'branchMock', 'url', 'sha256', 'dir',
]);
const BOOLEAN_FLAGS = new Set([
  'json', 'yes', 'force', 'noBuild', 'rebuild', 'forceBuild', 'noRender',
  'topmost', 'stop', 'simLoop', 'strictSim', 'verify', 'list', 'allPages', 'dryRun', 'help',
]);

// Per-command allowlist of flags that the command actually reads. Anything
// else is rejected instead of being silently ignored (e.g. `init --dry-run`
// must never create files, `watch --no-build` must not pretend to skip builds).
const COMMON_FLAGS = ['project', 'help'];
export const COMMAND_ALLOWED_FLAGS = {
  render: [...COMMON_FLAGS, 'json', 'width', 'height', 'shape', 'frames', 'seed', 'out', 'noBuild', 'rebuild', 'forceBuild', 'page', 'allPages', 'scroll', 'tap', 'gesture', 'maxHeapPct', 'mock', 'mockFile', 'sim', 'simDuration', 'simTimeout', 'tickMs', 'strictSim', 'save', 'saveOnFail', 'expect'],
  replay: [...COMMON_FLAGS, 'json', 'width', 'height', 'shape', 'out', 'noBuild', 'verify', 'list', 'toStep', 'branchGesture', 'branchMock', 'save', 'expect', 'maxHeapPct', 'strictSim'],
  scenes: [...COMMON_FLAGS, 'json', 'width', 'height'],
  build: [...COMMON_FLAGS, 'json', 'width', 'height'],
  watch: [...COMMON_FLAGS, 'width', 'height', 'frames', 'out'],
  serve: [...COMMON_FLAGS, 'width', 'height', 'frames', 'out', 'noBuild', 'port'],
  preview: [...COMMON_FLAGS, 'json', 'width', 'height', 'shape', 'stop', 'topmost', 'page', 'mock', 'mockFile', 'sim', 'simDuration', 'simTimeout', 'tickMs', 'simSpeed', 'simLoop', 'seed'],
  init: [...COMMON_FLAGS, 'width', 'height', 'shape', 'force', 'noRender', 'frames', 'out'],
  new: [...COMMON_FLAGS, 'json', 'dryRun'],
  doctor: [...COMMON_FLAGS, 'json', 'width', 'height'],
  'font add': [...COMMON_FLAGS, 'json', 'width', 'height', 'font', 'preset', 'size', 'chars', 'name', 'dynamic', 'fsPath', 'freetypeDir'],
  'font off': [...COMMON_FLAGS, 'json', 'width', 'height'],
  'font status': [...COMMON_FLAGS, 'json', 'width', 'height'],
  setup: [...COMMON_FLAGS, 'json', 'yes', 'force', 'dryRun', 'url', 'sha256', 'dir'],
  'dsh install': [...COMMON_FLAGS, 'json'],
  help: [...COMMON_FLAGS],
};
const COMMAND_ALLOWED_FLAG_SETS = new Map(
  Object.entries(COMMAND_ALLOWED_FLAGS).map(([command, list]) => [command, new Set(list)]),
);

const FRAMES_MAX = 10000;
const PORT_MAX = 65535;

export const USAGE = `lvglui —— LVGL UI 无头渲染 / 预览工具

用法:
  node cli/lvglui.mjs <command> [options]

命令:
  render       渲染当前界面到 <project>/.lvglui/out（默认命令）
  replay       确定性重放 / 回溯 / 分叉已保存的场景剧本（lvglui replay <name|path>）
  scenes       列出工程 .lvglui/scenes/ 下全部场景剧本
  build        只编译 host 渲染器
  watch        监听 UI 源码变化并持续重渲
  serve        启动 HTTP 预览（127.0.0.1:8765，端口占用时自动 +1）
  preview      打开实时预览窗口（多页可用 PgUp/PgDn 或 1-9 切换）
  init         在现有 ESP-IDF 工程中创建 UI 组件（已有 ui_port 原样保留）
  new <name>   在模板工程里新增一个页面，并注册到页面表
  doctor       检查工程 / 工具链 / 显示配置
  setup        安装 Windows 便携 MinGW-w64 GCC（Linux/macOS 检测并给出包管理器命令）
  font add     生成工程字体子集（默认 tools 内置 Noto Sans SC）
  font off     移除生成的字体与 theme 接入
  font status  查看字体模式与缺字
  dsh install  生成 DeepSeek Harness 插件（当前版本可用）
  help         显示本帮助

选项:
  --project <dir>   工程目录（默认 LVGLUI_PROJECT 或当前目录）
  --width <n>       显示宽度（工程未配置 display 时必填，不会默认 240x320）
  --height <n>      显示高度
  --shape <mode>    屏幕形状：rect（默认）或 round（圆屏遮罩与内切圆越界诊断）
  --frames <n>      渲染帧数（默认 12）
  --seed <uint32>   render 固定随机种子（默认 1，供 UI 内 rand() 确定性重放）；preview 下需配合 --sim，仅作用于仿真进程 LVGLUI_SEED
  --out <dir>       渲染输出目录（默认 <project>/.lvglui/out）
  --no-build        渲染时跳过编译，直接复用已有 shot.exe
  --rebuild         强制重新编译（默认仅在源码/配置变化时做增量编译；--force-build 同义）
  --topmost        实时预览窗口置顶（Ctrl+Alt+T 也可以随时切换）
  --stop           关闭本工具启动的预览窗口（只用于 preview）
  --page <name|n>   render 只渲染某一页（数字页号从 0 开始，与 --all-pages 顺序一致）；
                    preview 用它作为启动页（数字页号从 1 开始，与标题栏和 1-9 键一致）
  --scroll <spec>   render 先滚动再截图：<y>、<name>=<y>、<name>=top|bottom（不能和 --all-pages 同用）
  --tap <x,y[,Nf|Nms]>  render 按绝对坐标点击后等待并截图；可按顺序重复，不能与 --all-pages 同用
  --gesture <spec>  render 执行手势或动态 Mock 后等待并截图：tap:<x>,<y>|@<name>[,<wait>]、
                   longpress:<x>,<y>|@<name>[,<hold>][,<wait>]、
                   swipe:<x1>,<y1>,<x2>,<y2>|@<name>,<dir>[,<dur>][,<wait>]、
                   drag:<x1>,<y1>,<x2>,<y2>|@<name>,<dir|pct%>[,<dur>][,<wait>]、wait:<dur>、
                   key:<name>[,<wait>]、enc:<+N|-N|press|longpress>[,<hold>][,<wait>]、
                   mock:<json|@file>、mock-replace:<json|@file>、mock_clear；
                   时长用 <N>f 或 <N>ms，可与 --tap 混排，不能与 --all-pages 同用
  --save <name|p>   render/replay 结束后将场景剧本保存为 lvglui-scene-v1 JSON（不能与 --all-pages 同用）
  --save-on-fail <n> render 断言或堆预算失败时自动保存失败现场剧本（不能与 --all-pages 同用）
  --to-step <n>     replay 只重放到第 n 步（0..steps.length）
  --branch-gesture <g> replay 从分叉点追加手势或动态 mock 动作（可重复）
  --branch-mock <json> replay 在分叉点合并注入 JSON Mock 状态
  --expect <json>   render/replay 断言 JSON 对象或数组（可重复）
  --verify          replay 严格校验指纹、像素 SHA-256、虚拟时间、断言与堆预算（失败退出非零）
  --list            replay 快捷列出全部场景剧本
  --max-heap-pct <1-100>  render 后检查 LVGL 堆使用率，超过则 meta.budget.exceeded=true
  --mock <k=v>      运行时注入 ui_port 假数据（可重复，仅用于 render/preview；零重编切换状态）
  --mock-file <p>   运行时假数据 JSON 文件路径（平面对象；与 --mock 同用时 --mock 优先）
  --sim <cmd>       render/preview 启动独立传感器模拟进程（无 shell，协议 lvglui-sim-v1；均支持实时双向闭环，render 不能与 --all-pages 同用，preview 下 Ctrl+R 热重启脚本）
  --sim-duration <ms> 模拟虚拟时钟总时长（1..600000，默认 5000；需配合 --sim）
  --sim-timeout <ms>  模拟进程墙钟超时（100..120000，默认 10000；需配合 --sim）
  --tick-ms <1..33>   render/preview 虚拟时钟帧步长（默认 33ms；preview 需配合 --sim）
  --sim-speed <x>     preview 实时仿真倍速（0.25..10，默认 1.0；需配合 --sim）
  --sim-loop          preview 仿真到达末尾后自动从 t=0 循环播放（需配合 --sim）
                      preview 仿真播控热键: Ctrl+P 暂停/继续、Ctrl+R 重播、Ctrl+. 单步、
                      Ctrl+[ / Ctrl+] 减速/加速（0.25x/0.5x/1x/2x/5x/10x）、Ctrl+L 开关循环
  --strict-sim        render（需配合 --sim）/replay 严格覆盖门禁：UI 读取但模拟未提供的 key/topic
                      （missing）直接判定失败退出码 1；仅多发未使用的 key/topic（unused）仍通过并告警
  --all-pages       渲染所有页，另出一张 shot-sheet.png 总览
  --dry-run         new/setup 只报告计划动作，不发起网络请求也不落盘
  --yes             setup 在非交互终端下显式确认下载安装
  --url <url>       setup 自定义工具链压缩包 URL（也可用 LVGLUI_SETUP_URL）
  --sha256 <hex>    setup 预期 SHA-256 校验值（也可用 LVGLUI_SETUP_SHA256）
  --dir <target>    setup 自定义安装目录（默认 %LOCALAPPDATA%\\lvglui\\toolchains\\...）
  --version         打印工具版本与 CLI 路径后退出
  --json            render / replay / scenes / build / doctor / setup / new / preview / font / dsh install 只向 stdout 输出结果 JSON，日志走 stderr
  --force           init 兼容参数（不覆盖已有文件）；setup 强制重新安装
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
  const errors = [];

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
    } else if (key === 'mock' || key === 'branch-gesture' || key === 'expect') {
      (flags[name] ??= []).push(value);
    } else if (VALUE_FLAGS.has(key)) {
      flags[name] = value === undefined
        ? true
        : NUMBER_FLAGS.has(key)
          ? Number(value)
          : value;
    } else if (inline !== undefined && KNOWN_FLAGS.has(name)) {
      // Boolean flags never take inline values: `--json=false` used to become
      // the truthy string "false" and silently invert the option.
      errors.push(`${flagLabel(key)} does not take a value`);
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

  Object.defineProperty(flags, PARSE_ERRORS, {
    value: errors,
    enumerable: false,
    configurable: false,
  });
  const result = { command, flags, positionals };
  Object.defineProperty(result, 'errors', {
    value: errors,
    enumerable: false,
    configurable: false,
  });
  return result;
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
  const target = step.target ? `${step.target} ` : '';
  switch (step.type) {
    case 'tap':
      return `step ${step.step} tap ${target}(${step.x},${step.y}) +${step.waitMs}ms ${files}`;
    case 'longpress':
      return `step ${step.step} longpress ${target}(${step.x},${step.y}) hold ${step.holdMs}ms +${step.waitMs}ms ${files}`;
    case 'swipe': {
      const head = step.target ? `${step.target},${step.dir} ` : '';
      return `step ${step.step} swipe ${head}(${step.x1},${step.y1})->(${step.x2},${step.y2}) ${step.durationMs}ms +${step.waitMs}ms ${files}`;
    }
    case 'drag': {
      const head = step.target
        ? `${step.target},${step.percent !== undefined ? `${step.percent}%` : step.dir} `
        : '';
      return `step ${step.step} drag ${head}(${step.x1},${step.y1})->(${step.x2},${step.y2}) ${step.durationMs}ms settle ${step.settleMs}ms +${step.waitMs}ms ${files}`;
    }
    case 'wait':
      return `step ${step.step} wait ${step.waitMs}ms ${files}`;
    case 'key':
      return `step ${step.step} key ${step.key} +${step.waitMs}ms ${files}`;
    case 'enc':
      if (step.action === 'turn') {
        const signed = step.steps > 0 ? `+${step.steps}` : `${step.steps}`;
        return `step ${step.step} enc ${signed} +${step.waitMs}ms ${files}`;
      }
      return `step ${step.step} enc ${step.action} hold ${step.holdMs}ms +${step.waitMs}ms ${files}`;
    case 'mock':
      return `step ${step.step} mock (${step.merge ? 'merge' : 'replace'}) ${JSON.stringify(step.mock)} ${files}`;
    case 'mock_clear':
      return `step ${step.step} mock_clear ${files}`;
    default:
      return `step ${step.step} ${step.type} ${files}`;
  }
}

function exitForRender(result) {
  switch (result.error?.stage) {
    case 'build':
    case 'strict-sim':
      return 1;
    case 'ctx':
    case 'toolchain':
    case 'scroll':
    case 'taps':
    case 'budget':
    case 'mock':
    case 'sim':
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

// Print `[sim-missing]` / `[sim-unused]` coverage diagnostics in text mode.
function printSimCoverage(sim) {
  if (!sim?.coverage) return;
  for (const warning of sim.warnings ?? []) {
    if (typeof warning === 'string' && warning !== '') console.warn(`[lvglui] ${warning}`);
  }
}

// Print compact `[sim-emit]` outbound command summary when the UI emitted events.
function printSimEmit(sim) {
  if (!sim) return;
  const total = Number.isSafeInteger(sim.emittedCount) ? sim.emittedCount : 0;
  const dropped = Number.isSafeInteger(sim.emittedDropped) ? sim.emittedDropped : 0;
  if (total === 0 && dropped === 0) return;
  const list = Array.isArray(sim.emittedEvents) ? sim.emittedEvents : [];
  const shown = list.slice(0, 8);
  const sample = shown.map((ev) => `${ev.topic}@${ev.t}ms`).join(', ');
  const rest = Math.max(total, list.length) - shown.length;
  const more = rest > 0 ? ` +${rest} more` : '';
  const dropStr = dropped > 0 ? ` (dropped=${dropped})` : '';
  const label = total === 1 ? 'event' : 'events';
  console.log(`[lvglui] [sim-emit] ${total} ${label}${sample ? `: ${sample}${more}` : ''}${dropStr}`);
}

function loadFor(command, flags) {
  return loadContext({
    startDir: process.cwd(),
    projectDir: flags.project,
    cliWidth: flags.width,
    cliHeight: flags.height,
    cliShape: flags.shape,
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
  return {
    kind: toolchain.kind,
    cc: toolchain.cc,
    ar: toolchain.ar,
    vcvars: toolchain.vcvars,
    cmake: toolchain.cmake,
    ninja: toolchain.ninja,
    version: toolchain.version,
    target: toolchain.target,
  };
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
      : parseTimelineStep(entry.value, { baseDir: process.cwd() })));
  }
  return [
    ...(flags?.tap ?? []).map(tapStep),
    ...(flags?.gesture ?? []).map((value) => parseTimelineStep(value, { baseDir: process.cwd() })),
  ];
}

function parseExpectFlags(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error('--expect 需要 JSON 对象或数组');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`--expect JSON 解析失败: ${e.message}`);
    }
    if (Array.isArray(parsed)) out.push(...parsed);
    else out.push(parsed);
  }
  return out;
}

function parseStrictNonNegInt(raw, label) {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw)) {
    throw new Error(`${label} 必须是非负整数，收到 ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${label} 数值过大: ${raw}`);
  }
  return n;
}

export function validationProblem(command, flags, positionals) {
  if (!COMMANDS.has(command)) return `未知命令: ${command}`;
  const parseErrors = flags && typeof flags === 'object' ? flags[PARSE_ERRORS] : null;
  if (Array.isArray(parseErrors) && parseErrors.length > 0) return parseErrors[0];
  if (flags && typeof flags === 'object') {
    for (const key of BOOLEAN_FLAGS) {
      if (flags[key] !== undefined && typeof flags[key] !== 'boolean') {
        return `${flagLabel(key)} does not take a value`;
      }
    }
  }
  if (command === 'help') return null;

  for (const key of Object.keys(flags)) {
    if (key === 'interactions' && Array.isArray(flags.interactions)) continue;
    if (!KNOWN_FLAGS.has(key)) return `未知选项: ${flagLabel(key)}`;
  }
  if (command === 'new') {
    if (positionals.length === 0) return 'new 需要一个页名: lvglui new <name>';
    if (positionals.length > 1) return `new 只接受一个页名: ${positionals.join(' ')}`;
  }
  if (command === 'replay') {
    if (flags.list === true) {
      if (positionals.length > 0) return 'replay --list 不接受额外参数';
      if (flags.toStep !== undefined || flags.branchGesture !== undefined
        || flags.branchMock !== undefined || flags.save !== undefined || flags.verify !== undefined
        || flags.expect !== undefined || flags.maxHeapPct !== undefined || flags.noBuild !== undefined
        || flags.width !== undefined || flags.height !== undefined || flags.shape !== undefined
        || flags.out !== undefined || flags.strictSim !== undefined) {
        return 'replay --list 不能与 --to-step/--branch-gesture/--branch-mock/--save/--verify/--expect/--max-heap-pct/--no-build/--width/--height/--shape/--out/--strict-sim 同用';
      }
    } else {
      if (positionals.length === 0) return 'replay 需要一个剧本名称或路径: lvglui replay <name|path>';
      if (positionals.length > 1) return `replay 只接受一个剧本名称或路径: ${positionals.join(' ')}`;
    }
  }
  if (positionals.length > 0 && command !== 'new' && command !== 'replay') {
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
    if (positionals.length > 0 && flags.preset !== undefined) {
      return '字体路径与 --preset 不能同时使用';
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
  if (flags.shape !== undefined) {
    if (command !== 'init' && command !== 'render' && command !== 'replay' && command !== 'preview') {
      return '--shape 只用于 init、render、replay 或 preview';
    }
    if (!DISPLAY_SHAPES.includes(flags.shape)) {
      return `--shape 必须是 rect 或 round，收到 ${JSON.stringify(flags.shape)}`;
    }
  }
  if (flags.seed !== undefined) {
    if (command !== 'render' && command !== 'preview') return '--seed 只用于 render 或 preview';
    if (command === 'preview' && flags.stop !== true && flags.sim === undefined) {
      return '--seed 在 preview 下必须配合 --sim 使用';
    }
    try {
      validateSeed(flags.seed);
    } catch (e) {
      return e.message;
    }
  }
  if (flags.save !== undefined) {
    if (command !== 'render' && command !== 'replay') return '--save 只用于 render 或 replay';
    if (typeof flags.save !== 'string' || flags.save.trim() === '') return '--save 需要一个剧本名称或路径';
    if (command === 'render' && flags.allPages === true) return '--save 不能与 --all-pages 同用';
  }
  if (flags.saveOnFail !== undefined) {
    if (command !== 'render') return '--save-on-fail 只用于 render';
    if (typeof flags.saveOnFail !== 'string' || flags.saveOnFail.trim() === '') return '--save-on-fail 需要一个剧本名称或路径';
    if (flags.allPages === true) return '--save-on-fail 不能与 --all-pages 同用';
  }
  if (flags.toStep !== undefined) {
    if (command !== 'replay') return '--to-step 只用于 replay';
    try {
      parseStrictNonNegInt(flags.toStep, '--to-step');
    } catch (e) {
      return e.message;
    }
  }
  if (flags.branchGesture !== undefined) {
    if (command !== 'replay') return '--branch-gesture 只用于 replay';
    try {
      for (const spec of flags.branchGesture) {
        parseTimelineStep(spec, { baseDir: process.cwd() });
      }
    } catch (e) {
      return e.message;
    }
  }
  if (flags.branchMock !== undefined) {
    if (command !== 'replay') return '--branch-mock 只用于 replay';
    if (typeof flags.branchMock !== 'string' || flags.branchMock.trim() === '') {
      return '--branch-mock 需要一个 JSON 对象字符串';
    }
    try {
      validateMockObject(JSON.parse(flags.branchMock), '--branch-mock');
    } catch (e) {
      return `--branch-mock 解析失败: ${e.message}`;
    }
  }
  if (flags.verify !== undefined && command !== 'replay') return '--verify 只用于 replay';
  if (flags.list !== undefined && command !== 'replay') return '--list 只用于 replay';
  if (flags.expect !== undefined) {
    if (command !== 'render' && command !== 'replay') return '--expect 只用于 render 或 replay';
    if (command === 'render' && flags.allPages === true) return '--expect 不能与 --all-pages 同用';
    try {
      const list = parseExpectFlags(flags.expect);
      if (command === 'render') {
        const stepCount = Array.isArray(flags.interactions)
          ? flags.interactions.length
          : ((flags.tap?.length ?? 0) + (flags.gesture?.length ?? 0));
        validateExpectations(list, { stepCount });
      } else {
        validateExpectations(list);
      }
    } catch (e) {
      return e.message;
    }
  }
  if (flags.frames !== undefined
    && (!isPositiveInteger(flags.frames) || flags.frames > FRAMES_MAX)) {
    return `--frames 必须是 1..${FRAMES_MAX} 的整数`;
  }
  if (flags.port !== undefined
    && (!isPositiveInteger(flags.port) || flags.port > PORT_MAX)) {
    return `--port 必须是 1..${PORT_MAX} 的整数`;
  }
  if (flags.page !== undefined && command !== 'render' && command !== 'preview') {
    return '--page 只用于 render 或 preview';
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
    return '--scroll 需要一个值: <y>、<name>=<y> 或 <name>=top|bottom';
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
        normalizeTimelineSteps(interactionSteps(flags), { baseDir: process.cwd() });
      } catch (e) {
        return e.message;
      }
    }
  }
  if (flags.stop !== undefined && command !== 'preview') {
    return '--stop 只用于 preview';
  }
  if (flags.stop === true && (flags.sim !== undefined || flags.simDuration !== undefined
    || flags.simTimeout !== undefined || flags.tickMs !== undefined
    || flags.simSpeed !== undefined || flags.simLoop !== undefined
    || flags.seed !== undefined)) {
    return '--stop 不能与 --sim / --sim-duration / --sim-timeout / --tick-ms / --sim-speed / --sim-loop / --seed 同时使用';
  }
  if ((flags.rebuild !== undefined || flags.forceBuild !== undefined) && command !== 'render') {
    return '--rebuild 只用于 render';
  }
  if ((flags.rebuild === true || flags.forceBuild === true) && flags.noBuild === true) {
    return '--rebuild 与 --no-build 不能同时使用';
  }
  if (flags.maxHeapPct !== undefined && command !== 'render' && command !== 'replay') {
    return '--max-heap-pct 只用于 render 或 replay';
  }
  if (flags.maxHeapPct !== undefined && flags.allPages !== undefined) {
    return '--max-heap-pct 与 --all-pages 不能同时使用';
  }
  if (flags.maxHeapPct !== undefined
    && (!/^[0-9]+$/.test(String(flags.maxHeapPct))
      || Number(flags.maxHeapPct) < 1 || Number(flags.maxHeapPct) > 100)) {
    return '--max-heap-pct 需要 1-100 的整数';
  }
  if (flags.mock !== undefined && command !== 'render' && command !== 'preview') {
    return '--mock 只用于 render 或 preview';
  }
  if (flags.mockFile !== undefined && command !== 'render' && command !== 'preview') {
    return '--mock-file 只用于 render 或 preview';
  }
  if (flags.mockFile !== undefined && (typeof flags.mockFile !== 'string' || flags.mockFile.trim() === '')) {
    return '--mock-file 需要一个 JSON 文件路径';
  }
  if (flags.mock !== undefined) {
    try {
      parseMockPairs(flags.mock);
    } catch (e) {
      return e.message;
    }
  }
  if (flags.sim !== undefined) {
    if (command !== 'render' && command !== 'preview') return '--sim 只用于 render 或 preview';
    if (command === 'render' && flags.allPages === true) return '--sim 与 --all-pages 不能同时使用';
    if (typeof flags.sim !== 'string' || flags.sim.trim() === '') {
      return '--sim 需要一个非空命令字符串';
    }
    try {
      parseSimCommand(flags.sim);
    } catch (e) {
      return e.message;
    }
  }
  if (flags.simDuration !== undefined) {
    if (command !== 'render' && command !== 'preview') return '--sim-duration 只用于 render 或 preview';
    if (flags.sim === undefined) return '--sim-duration 必须配合 --sim 使用';
    if (!Number.isSafeInteger(flags.simDuration)
      || flags.simDuration < 1
      || flags.simDuration > MAX_SIM_DURATION_MS) {
      return `--sim-duration 必须是 1..${MAX_SIM_DURATION_MS} 的整数`;
    }
  }
  if (flags.simTimeout !== undefined) {
    if (command !== 'render' && command !== 'preview') return '--sim-timeout 只用于 render 或 preview';
    if (flags.sim === undefined) return '--sim-timeout 必须配合 --sim 使用';
    if (!Number.isSafeInteger(flags.simTimeout)
      || flags.simTimeout < MIN_SIM_TIMEOUT_MS
      || flags.simTimeout > MAX_SIM_TIMEOUT_MS) {
      return `--sim-timeout 必须是 ${MIN_SIM_TIMEOUT_MS}..${MAX_SIM_TIMEOUT_MS} 的整数`;
    }
  }
  if (flags.tickMs !== undefined) {
    if (command !== 'render' && command !== 'preview') return '--tick-ms 只用于 render 或 preview';
    if (command === 'preview' && flags.sim === undefined) return '--tick-ms 在 preview 下必须配合 --sim 使用';
    if (!Number.isSafeInteger(flags.tickMs)
      || flags.tickMs < MIN_TICK_MS
      || flags.tickMs > MAX_TICK_MS) {
      return `--tick-ms 必须是 ${MIN_TICK_MS}..${MAX_TICK_MS} 的整数`;
    }
  }
  if (flags.simSpeed !== undefined) {
    if (command !== 'preview') return '--sim-speed 只用于 preview';
    if (flags.sim === undefined) return '--sim-speed 必须配合 --sim 使用';
    if (typeof flags.simSpeed !== 'number'
      || !Number.isFinite(flags.simSpeed)
      || flags.simSpeed < SIM_SPEED_MIN
      || flags.simSpeed > SIM_SPEED_MAX) {
      return `--sim-speed 必须是 ${SIM_SPEED_MIN}..${SIM_SPEED_MAX} 之间的有限数值`;
    }
  }
  if (flags.simLoop !== undefined) {
    if (command !== 'preview') return '--sim-loop 只用于 preview';
    if (flags.sim === undefined) return '--sim-loop 必须配合 --sim 使用';
  }
  if (flags.strictSim !== undefined) {
    if (command !== 'render' && command !== 'replay') return '--strict-sim 只用于 render 或 replay';
    if (command === 'render' && flags.sim === undefined) return '--strict-sim 必须配合 --sim 使用';
  }
  if ((flags.yes !== undefined || flags.url !== undefined || flags.sha256 !== undefined || flags.dir !== undefined) && command !== 'setup') {
    return '--yes / --url / --sha256 / --dir 只用于 setup';
  }
  if (flags.url !== undefined && (typeof flags.url !== 'string' || flags.url.trim() === '')) {
    return '--url 需要一个下载地址';
  }
  if (flags.sha256 !== undefined && (typeof flags.sha256 !== 'string' || flags.sha256.trim() === '')) {
    return '--sha256 需要 64 位十六进制校验值';
  }
  if (flags.dir !== undefined && (typeof flags.dir !== 'string' || flags.dir.trim() === '')) {
    return '--dir 需要一个目标目录路径';
  }
  const allowed = COMMAND_ALLOWED_FLAG_SETS.get(command);
  if (allowed) {
    for (const key of Object.keys(flags)) {
      if (key === 'interactions' && Array.isArray(flags.interactions)) continue;
      if (!allowed.has(key)) return `${flagLabel(key)} 不适用于 ${command}`;
    }
  }
  for (const key of STRING_VALUE_FLAGS) {
    const value = flags[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '') {
      return `${flagLabel(key)} 需要一个非空字符串值`;
    }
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

  // Pre-validate scene save destinations before running any build or render.
  let prevalidatedSavePath = null;
  let prevalidatedSaveOnFailPath = null;
  try {
    if (flags.save !== undefined) {
      prevalidatedSavePath = resolveScenePath(ctx, flags.save, {
        baseDir: process.cwd(),
        allowOutsideRoot: false,
      });
    }
    if (flags.saveOnFail !== undefined) {
      prevalidatedSaveOnFailPath = resolveScenePath(ctx, flags.saveOnFail, {
        baseDir: process.cwd(),
        allowOutsideRoot: false,
      });
    }
  } catch (e) {
    console.error(`[lvglui] ${e.message}`);
    if (flags.json) writeJson({ ok: false, stage: 'scene', message: e.message });
    return 2;
  }

  const renderOptions = {
    frames: flags.frames,
    seed: flags.seed !== undefined ? validateSeed(flags.seed) : undefined,
    rebuild: flags.noBuild === true ? false : undefined,
    forceRebuild: flags.rebuild === true || flags.forceBuild === true,
    outDir: flags.out,
    page: flags.page,
    allPages: flags.allPages === true,
    scroll: flags.scroll,
    maxHeapPct: flags.maxHeapPct,
    shape: flags.shape,
    mock: flags.mock !== undefined ? parseMockPairs(flags.mock) : undefined,
    mockFile: flags.mockFile,
    mockBaseDir: process.cwd(),
    sim: flags.sim,
    simDurationMs: flags.simDuration,
    simTimeoutMs: flags.simTimeout,
    tickMs: flags.tickMs,
    strictSim: flags.strictSim === true ? true : undefined,
  };
  let orderedSteps = [];
  if (flags.gesture !== undefined) {
    // Any --gesture (even `tap:...`) switches to the ordered gesture channel.
    orderedSteps = interactionSteps(flags);
    renderOptions.gestures = orderedSteps;
  } else if (flags.tap !== undefined) {
    const taps = flags.tap.map(parseTap);
    orderedSteps = taps.map((tap) => ({ type: 'tap', ...tap }));
    renderOptions.taps = taps;
  }
  const expectList = flags.expect !== undefined ? parseExpectFlags(flags.expect) : undefined;
  const result = await renderProjectAsync(ctx, renderOptions);
  const value = renderResult(result);

  let assertions = null;
  if (result.ok && expectList !== undefined) {
    const outDir = path.dirname(result.metaPath);
    const readJsonSafe = (file) => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    };
    const finalTree = readJsonSafe(result.treePath) ?? result.tree;
    const stepTrees = (result.interaction?.steps ?? []).map((step) => readJsonSafe(path.join(outDir, step.tree)));
    try {
      assertions = evaluateExpectations(expectList, {
        finalTree,
        stepTrees,
        stepDiffs: result.interaction?.stepDiffs ?? [],
      });
      value.assertions = assertions;
    } catch (e) {
      result.ok = false;
      result.error = { stage: 'taps', message: e.message };
      value.ok = false;
      value.error = result.error;
    }
  }

  if (!result.ok && prevalidatedSaveOnFailPath
    && (result.error?.stage === 'shot' || result.error?.stage === 'taps' || result.error?.stage === 'strict-sim')) {
    try {
      const failure = {
        stage: result.error.stage,
        message: result.error.message ?? 'render failed',
      };
      const sceneObj = buildSceneFromRender(ctx, null, {
        scenePath: prevalidatedSaveOnFailPath,
        baseDir: process.cwd(),
        page: flags.page ?? null,
        scroll: flags.scroll ?? null,
        frames: flags.frames,
        seed: renderOptions.seed,
        mock: result.mock ?? renderOptions.mock ?? null,
        tickMs: result.tickMs ?? flags.tickMs ?? null,
        simDurationMs: result.simDurationMs ?? flags.simDuration ?? null,
        simTrace: result.simTrace ?? null,
        simMeta: result.simMeta ?? null,
        framesExplicit: result.framesExplicit,
        steps: orderedSteps,
        maxHeapPct: flags.maxHeapPct,
        expect: expectList,
        strictSim: flags.strictSim === true,
        failure,
      });
      saveScene(prevalidatedSaveOnFailPath, sceneObj);
      value.savedScene = {
        name: sceneObj.name,
        path: prevalidatedSaveOnFailPath,
        stepCount: sceneObj.steps.length,
        fingerprint: sceneObj.fingerprint,
        failure,
      };
    } catch (e) {
      console.error(`[lvglui] failed to save failure scene: ${e.message}`);
    }
  }

  if (result.ok) {
    const hasFailure = assertions?.ok === false || result.budget?.exceeded === true;
    const savePath = prevalidatedSavePath ?? (hasFailure ? prevalidatedSaveOnFailPath : null);
    if (savePath) {
      try {
        const failure = hasFailure
          ? {
              ...(assertions?.ok === false ? { expectFailed: assertions.results.filter((r) => !r.ok) } : {}),
              ...(result.budget?.exceeded === true ? { heapBudgetExceeded: true } : {}),
            }
          : null;
        const sceneObj = buildSceneFromRender(ctx, result, {
          scenePath: savePath,
          baseDir: process.cwd(),
          page: flags.page !== undefined ? (result.meta?.page ?? flags.page) : null,
          scroll: flags.scroll ?? null,
          frames: flags.frames,
          seed: renderOptions.seed,
          mock: result.mock ?? null,
          steps: orderedSteps,
          maxHeapPct: flags.maxHeapPct,
          expect: expectList,
          strictSim: flags.strictSim === true,
          failure,
        });
        saveScene(savePath, sceneObj);
        value.savedScene = {
          name: sceneObj.name,
          path: savePath,
          stepCount: sceneObj.steps.length,
          fingerprint: sceneObj.fingerprint,
          ...(failure ? { failure } : {}),
        };
      } catch (e) {
        console.error(`[lvglui] failed to save scene: ${e.message}`);
        if (flags.json) writeJson({ ok: false, stage: 'scene', message: e.message });
        return 3;
      }
    }
  }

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
    if (result.sim) {
      const modeStr = result.sim.mode ? ` mode=${result.sim.mode}` : '';
      console.log(`[lvglui] sim${modeStr} events=${result.sim.events} set=${result.sim.set} push=${result.sim.push} dropped=${result.sim.dropped} remaining=${result.sim.remaining}`);
      printSimEmit(result.sim);
      printSimCoverage(result.sim);
    }
    if (assertions) {
      console.log(`[lvglui] assertions: ${assertions.passed} passed, ${assertions.failed} failed`);
    }
    if (value.savedScene) {
      console.log(`[lvglui] saved scene: ${value.savedScene.path} (${value.savedScene.stepCount} steps)`);
    }
    for (const warning of result.diagnostics?.warnings ?? []) {
      console.warn(`[lvglui] warning: ${warning}`);
    }
  } else {
    if (value.savedScene) {
      console.error(`[lvglui] saved failure scene: ${value.savedScene.path}`);
    }
    reportRenderFailure(result);
  }

  return result.ok ? 0 : exitForRender(result);
}

function printSceneList(scenes, json) {
  if (json) {
    writeJson({ ok: true, scenes });
    return 0;
  }
  if (scenes.length === 0) {
    console.log('[lvglui] 暂无已保存的场景剧本（使用 render --save <name> 创建）');
    return 0;
  }
  console.log('NAME\tSTEPS\tPAGE\tFP\tFAIL\tPARENT\tCREATED_AT');
  for (const s of scenes) {
    const fp = s.fingerprintMatch === true ? 'match' : (s.fingerprintMatch === false ? 'changed' : '?');
    const parent = s.parent ? `${s.parent.name}@${s.parent.fromStep}` : '-';
    console.log(`${s.name}\t${s.stepCount}\t${s.page ?? '-'}\t${fp}\t${s.hasFailure ? 'yes' : 'no'}\t${parent}\t${s.createdAt ?? '-'}`);
  }
  return 0;
}

async function runScenes(flags) {
  const ctx = loadFor('scenes', flags);
  if (!ctx.ok) return reportContextFailure(ctx, flags.json);
  return printSceneList(listScenes(ctx), flags.json);
}

async function runReplay(flags, positionals) {
  const ctx = loadFor('replay', flags);
  if (!ctx.ok) return reportContextFailure(ctx, flags.json);

  if (flags.list === true) {
    return printSceneList(listScenes(ctx), flags.json);
  }

  const branchMock = flags.branchMock !== undefined ? JSON.parse(flags.branchMock) : undefined;
  const expectList = flags.expect !== undefined ? parseExpectFlags(flags.expect) : undefined;
  const toStep = flags.toStep !== undefined ? parseStrictNonNegInt(flags.toStep, '--to-step') : undefined;

  let res;
  try {
    res = replayScene(ctx, {
      scene: positionals[0],
      baseDir: process.cwd(),
      toStep,
      branchSteps: flags.branchGesture,
      branchMock,
      expect: expectList,
      maxHeapPct: flags.maxHeapPct,
      verify: flags.verify === true,
      saveAs: flags.save,
      strictSim: flags.strictSim === true ? true : undefined,
      width: flags.width,
      height: flags.height,
      shape: flags.shape,
      noBuild: flags.noBuild === true,
      outDir: flags.out,
    });
  } catch (e) {
    console.error(`[lvglui] replay error: ${e.message}`);
    if (flags.json) writeJson({ ok: false, stage: 'scene', message: e.message });
    return 2;
  }

  if (!res.ok) {
    if (flags.json) {
      writeJson({
        ok: false,
        stage: res.error?.stage ?? 'render',
        error: res.error,
        scenePath: res.scenePath,
        diagnostics: res.diagnostics,
        ...(res.strictSimOk !== undefined ? { strictSimOk: res.strictSimOk } : {}),
        ...(res.render?.sim ? { sim: res.render.sim } : {}),
        ...(res.render?.meta?.sim ? { sim: res.render.meta.sim } : {}),
        ...(res.render?.simWarnings ? { simWarnings: res.render.simWarnings } : {}),
      });
    }
    reportRenderFailure(res);
    return exitForRender(res);
  }

  const exitOk = res.verifyOk !== false;
  const outValue = {
    ok: exitOk,
    verifyOk: res.verifyOk,
    ...(res.strictSimOk !== undefined ? { strictSimOk: res.strictSimOk } : {}),
    replay: res.replay,
    pngPath: res.render.pngPath,
    treePath: res.render.treePath,
    metaPath: res.render.metaPath,
    buildMs: res.render.buildMs,
    shotMs: res.render.shotMs,
    encodeMs: res.render.encodeMs,
    meta: res.render.meta,
    ...(res.render.sim ? { sim: res.render.sim } : {}),
    ...(res.render.simWarnings ? { simWarnings: res.render.simWarnings } : {}),
    ...(res.render.interaction ? { interaction: res.render.interaction } : {}),
    ...(res.assertions ? { assertions: res.assertions } : {}),
    ...(res.savedAs ? { savedAs: res.savedAs, savedScene: res.savedAs } : {}),
    ...(res.saveBlockedReason ? { saveBlockedReason: res.saveBlockedReason } : {}),
    warnings: res.warnings,
    diagnostics: res.diagnostics,
  };

  if (flags.json) {
    writeJson(outValue);
  } else {
    const r = res.replay;
    console.log(
      `[lvglui] replay ${r.sceneName}: step ${r.replayedToStep}/${r.totalSavedSteps}`
        + `${r.branched ? ` +${r.branchStepCount} branch` : ''}`
        + ` build=${res.render.buildMs}ms shot=${res.render.shotMs}ms`
        + ` fp=${r.fingerprintMatch ? 'match' : `changed(${r.fingerprintDiff.join(',')})`}`
        + (r.pixelMatch !== null ? ` pixel=${r.pixelMatch ? 'match' : 'DIFF'}` : '')
        + (r.virtualTimeMatch !== null ? ` vt=${r.virtualTimeMatch ? 'match' : 'DIFF'}` : ''),
    );
    if (res.assertions) {
      console.log(`[lvglui] assertions: ${res.assertions.passed} passed, ${res.assertions.failed} failed`);
    }
    printSimEmit(res.render.sim ?? res.render.meta?.sim);
    printSimCoverage(res.render.sim ?? res.render.meta?.sim);
    if (res.savedAs) {
      console.log(`[lvglui] saved scene: ${res.savedAs.path} (${res.savedAs.stepCount} steps)`);
    }
    if (res.saveBlockedReason) {
      console.error(`[lvglui] save skipped: ${res.saveBlockedReason}`);
    }
    if (!exitOk) {
      console.error(`[lvglui] verify failed: ${(r.verifyReasons ?? []).join('; ')}`);
    }
  }

  return exitOk ? 0 : 1;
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

async function runSetup(flags) {
  const result = await setupToolchain({
    yes: flags.yes === true,
    force: flags.force === true,
    dryRun: flags.dryRun === true,
    url: flags.url,
    sha256: flags.sha256,
    dir: flags.dir,
    projectRoot: flags.project,
  });

  if (flags.json) {
    writeJson(result);
    if (!result.ok) console.error(`[lvglui] ${result.message}`);
  } else if (result.ok) {
    console.log(`[lvglui] ${result.message}`);
    if (result.action === 'dry-run' && result.plan) {
      console.log(`  url:    ${result.plan.url}`);
      console.log(`  sha256: ${result.plan.sha256}`);
      console.log(`  dir:    ${result.plan.targetDir}`);
    }
  } else {
    console.error(`[lvglui] ${result.message}`);
  }

  if (result.ok) return 0;
  if (result.stage === 'args' || result.stage === 'confirm' || result.action === 'manual-install') {
    return 2;
  }
  return 1;
}

async function runInit(flags) {
  const ctx = loadFor('init', flags);
  const result = initProject(ctx, {
    width: flags.width,
    height: flags.height,
    shape: flags.shape,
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

  const rendered = await renderProjectAsync(next, { frames: flags.frames, outDir: flags.out });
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

  const preview = typeof opts.preview === 'function' ? opts.preview : previewProjectAsync;
  // ui_port.h lives outside uiDir; the C window must watch it too, otherwise
  // editing the port header leaves the preview showing stale data.
  const extraWatch = typeof ctx.portInclude === 'string' && ctx.portInclude !== '' ? [ctx.portInclude] : [];
  const result = await preview(ctx, {
    topmost: flags.topmost === true,
    page: flags.page,
    extraWatch,
    shape: flags.shape,
    mock: flags.mock !== undefined ? parseMockPairs(flags.mock) : undefined,
    mockFile: flags.mockFile,
    mockBaseDir: process.cwd(),
    sim: flags.sim,
    simDurationMs: flags.simDuration,
    simTimeoutMs: flags.simTimeout,
    tickMs: flags.tickMs,
    simSpeed: flags.simSpeed,
    simLoop: flags.simLoop === true ? true : undefined,
    seed: flags.seed !== undefined ? validateSeed(flags.seed) : undefined,
  });
  if (!result.ok) {
    if (flags.json) writeJson(result);
    console.error(`[lvglui] preview failed (${result.error?.stage ?? 'unknown'}): ${result.error?.message ?? 'unknown error'}`);
    switch (result.error?.stage) {
      case 'ctx':
      case 'toolchain':
      case 'mock':
      case 'sim':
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
  const parseErrors = flags[PARSE_ERRORS];
  if (Array.isArray(parseErrors) && parseErrors.length > 0) {
    console.error(`[lvglui] ${parseErrors[0]}`);
    console.error(USAGE);
    process.exitCode = 2;
    return 2;
  }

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
      case 'replay':
        code = await runReplay(flags, positionals);
        break;
      case 'scenes':
        code = await runScenes(flags);
        break;
      case 'build':
        code = await runBuild(flags);
        break;
      case 'doctor':
        code = await runDoctor(flags);
        break;
      case 'setup':
        code = await runSetup(flags);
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
        code = runWatch(flags, {
          renderResult,
          reportContextFailure,
          reportRenderFailure,
          writeJson,
        });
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
