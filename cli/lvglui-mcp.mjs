#!/usr/bin/env node
// lvglui-mcp: MCP (stdio, newline-delimited JSON-RPC 2.0) server exposing the
// headless LVGL renderer so an agent can "look at" the screen it just wrote.
//
// The server is intentionally thin: every command maps to one core seam from
// core/context.mjs, core/render.mjs, core/build.mjs, core/doctor.mjs or
// core/preview.mjs. It writes only JSON-RPC to stdout; diagnostics live in the
// tool result or in the build log on disk.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { buildErrors, buildHost } from '../core/build.mjs';
import { loadContext } from '../core/context.mjs';
import { doctor as runDoctor } from '../core/doctor.mjs';
import { initProject } from '../core/init.mjs';
import { previewProjectAsync, SIM_SPEED_MAX, SIM_SPEED_MIN, stopPreview } from '../core/preview.mjs';
import { renderProjectAsync } from '../core/render.mjs';
import { FRAME_MS, MAX_TAPS, MAX_WAIT_MS } from '../core/taps.mjs';
import { ENC_ACTIONS, KEY_NAMES, MAX_ENC_STEPS, MAX_STEPS, MAX_TOTAL_MS } from '../core/gestures.mjs';
import { buildInteractiveTree, readTree } from '../core/tree.mjs';
import { MAX_EXPECTATIONS, evaluateExpectations, validateExpectations } from '../core/stepdiff.mjs';
import { fontAddWithChanges, fontOff, fontStatus, FONT_SIZE_MIN, FONT_SIZE_MAX } from '../core/font.mjs';
import { findToolchain } from '../core/toolchain.mjs';
import { DISPLAY_MAX, DISPLAY_MIN, DISPLAY_SHAPES } from '../core/config.mjs';
import { validateMockObject } from '../core/mock.mjs';
import {
  MAX_SIM_DURATION_MS,
  MAX_SIM_TIMEOUT_MS,
  MAX_TICK_MS,
  MIN_SIM_TIMEOUT_MS,
  MIN_TICK_MS,
  normalizeSimCommandArgv,
} from '../core/sim.mjs';
import {
  buildSceneFromRender,
  listScenes,
  loadScene,
  replayScene,
  resolveScenePath,
  saveScene,
  validateSeed,
} from '../core/scene.mjs';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_PROTOCOL = PROTOCOL_VERSIONS[0];
const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SERVER_INFO = { name: 'lvglui', version: PKG.version };

const USAGE = `lvglui-mcp —— 通用标准 MCP Server（stdio，换行分隔 JSON-RPC 2.0）

用法:
  node cli/lvglui-mcp.mjs [--project <dir>] [--help]

选项:
  --project <dir>   默认 ESP-IDF 工程目录（也支持 --project=<dir>）
  -h, --help        显示本帮助并退出

默认工程目录优先级:
  工具调用参数 project → --project <dir> → 环境变量 LVGLUI_PROJECT → 当前工作目录

stdout 只输出 JSON-RPC 消息；诊断与用法错误写到 stderr。`;

/**
 * Parse startup flags for the MCP server. Pure: does not start the server or
 * touch the environment. Unknown flags are rejected rather than silently
 * ignored, so a typo cannot print non-JSON-RPC text to stdout.
 *
 * @param {string[]} argv
 * @returns {{ok: boolean, help?: boolean, project?: string, error?: string}}
 */
export function parseServerArgs(argv = []) {
  let project;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--project') {
      const next = argv[i + 1];
      if (typeof next !== 'string' || next.trim() === '' || next.startsWith('-')) {
        return { ok: false, error: '--project 需要一个目录路径' };
      }
      project = next;
      i++;
      continue;
    }
    if (arg.startsWith('--project=')) {
      const value = arg.slice('--project='.length);
      if (value.trim() === '') return { ok: false, error: '--project 需要一个目录路径' };
      project = value;
      continue;
    }
    return { ok: false, error: `未知选项: ${arg}` };
  }

  return { ok: true, help, project };
}

/**
 * Resolve the project directory: per-call `project` → startup `--project` →
 * `LVGLUI_PROJECT` → cwd.
 *
 * An explicitly supplied but unusable value (`""`, `"   "`, `123`, `null`) is a
 * caller error: it throws a message the tool layer turns into a validation
 * error, instead of silently falling back to cwd or crashing in path.resolve.
 * A whitespace-only `LVGLUI_PROJECT` is treated as unset.
 */
export function resolveProjectDir(
  toolArgs = {},
  serverOptions = {},
  env = process.env,
  cwd = process.cwd(),
) {
  const projectString = (value, label) => {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`${label} 必须是目录路径字符串（不能为空或纯空白）`);
    }
    return value;
  };

  const callProject = toolArgs?.project;
  if (callProject !== undefined) projectString(callProject, 'project 参数');
  const startupProject = serverOptions?.project;
  if (startupProject !== undefined && startupProject !== null) {
    projectString(startupProject, '--project 参数');
  }
  const envProject = env?.LVGLUI_PROJECT;
  const fromEnv = typeof envProject === 'string' && envProject.trim() !== '' ? envProject : undefined;

  const raw = callProject ?? startupProject ?? fromEnv ?? cwd;
  return path.resolve(cwd, String(raw));
}

const PROJECT_ARG = {
  type: 'string',
  description: 'ESP-IDF 工程目录（默认：启动参数 --project，其次 LVGLUI_PROJECT，最后当前工作目录）',
};

const WIDTH_ARG = {
  type: 'integer',
  minimum: DISPLAY_MIN,
  maximum: DISPLAY_MAX,
  description: `屏幕宽（${DISPLAY_MIN}..${DISPLAY_MAX}）；缺省用 lvglui.json/sdkconfig`,
};
const HEIGHT_ARG = {
  type: 'integer',
  minimum: DISPLAY_MIN,
  maximum: DISPLAY_MAX,
  description: `屏幕高（${DISPLAY_MIN}..${DISPLAY_MAX}）；缺省用 lvglui.json/sdkconfig`,
};
const SHAPE_ARG = {
  type: 'string',
  enum: DISPLAY_SHAPES,
  description: '屏幕形状：rect（矩形，默认）或 round（圆屏遮罩与内切圆越界诊断）',
};
const MOCK_ARG = {
  type: 'object',
  description: '运行时注入 ui_port 桩的平面假数据键值（最多 128 项，键名匹配 [A-Za-z0-9_.-]{1,64}，值仅允许 string/number/boolean，字符串 <= 255 UTF-8 字节）；仅改 mock 时零重编 Fast Skip 命中（buildMs === 0）',
  additionalProperties: { type: ['string', 'number', 'boolean'] },
};
const MOCK_FILE_ARG = {
  type: 'string',
  description: '运行时假数据 JSON 文件路径（平面对象，相对路径基于工程根目录）；与 mock 同时传入时内联 mock 覆盖同名键',
};

const GESTURE_DURATION_MAX_FRAMES = MAX_TOTAL_MS / FRAME_MS;
const FRAMES_MAX = 10000;
const TREE_MODES = ['compact', 'interactive', 'none'];

const EXPECT_ARG = {
  type: 'array',
  minItems: 1,
  maxItems: MAX_EXPECTATIONS,
  description:
    '可选内置断言列表（最多 64 条）。每条可指定 step（1-based 手势步号；省略时若有手势取最后一步，否则取静态帧）、' +
    'target（控件名，兼容 "@btn_ok" 与 "btn_ok"；仅断言 shaChanged 时可省略），以及至少一个断言条件：' +
    'exists/hidden/text/textContains/checked/value/valueMin/valueMax/scrollYMin/scrollYMax/scrollXMin/scrollXMax/shaChanged。' +
    '断言失败时渲染产物与诊断仍照常返回，结果在 assertions: { ok, passed, failed, results } 中',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      step: { type: 'integer', minimum: 1 },
      target: { type: 'string', minLength: 1 },
      exists: { type: 'boolean' },
      hidden: { type: 'boolean' },
      text: { type: 'string' },
      textContains: { type: 'string' },
      checked: { type: 'boolean' },
      value: { type: 'number' },
      valueMin: { type: 'number' },
      valueMax: { type: 'number' },
      scrollYMin: { type: 'number' },
      scrollYMax: { type: 'number' },
      scrollXMin: { type: 'number' },
      scrollXMax: { type: 'number' },
      shaChanged: { type: 'boolean' },
    },
  },
};

// Flat gesture objects mirror core/gestures.mjs: the frame/ms pair for each
// duration is mutually exclusive, and targets are either absolute screen pixels
// or runtime `@<name>` widget identifiers.
const GESTURES_ARG = {
  type: 'array',
  minItems: 1,
  maxItems: MAX_STEPS,
  description:
    '按顺序执行高层手势（支持绝对像素、运行时控件名 @<name>、物理按键与旋钮编码器，可跨页连招），每步保存 PNG 和树。支持 7 种 type：' +
    'tap{x,y|target,wait?}；longpress{x,y|target,hold?=600ms,wait?}；' +
    'swipe{x1,y1,x2,y2|target+dir,duration?=200ms,wait?}（快速滑动，松手保留惯性/触发方向手势）；' +
    'drag{x1,y1,x2,y2|target+(dir|percent),duration?=330ms,wait?}（到达终点后静止 132ms 消惯性再松手；percent 为 0..100 整数专为滑块定位）；' +
    'wait{waitMs|waitFrames}（必填 >0，仅推进虚拟时间）；' +
    'key{key,wait?=100ms}（物理按键：up/down/left/right/enter/esc/next/prev/home/end/backspace/del，按下 33ms 后松开）；' +
    'enc{action:"turn",steps,wait?=100ms} | enc{action:"press",wait?=150ms} | enc{action:"longpress",hold?=600ms,wait?=150ms}（旋钮编码器，steps 为 -100..100 非零整数）。' +
    '另支持时间轴中途动态 Mock（字符串 "mock:{...}" / "mock-replace:{...}" / "mock:@file.json" / "mock_clear"，或对象 {type:"mock",mock:{...},merge?} / {type:"mock_clear"}，每次切换推进 1 帧 33ms 刷新）。' +
    'target 形如 "@btn_ok"（仅 [A-Za-z0-9_.-]{1,64}，需 LV_USE_OBJ_NAME=1）；dir 为 up|down|left|right。' +
    '时长可用 *Frames（每帧 33ms）或 *Ms，二者互斥；不能与 taps 或 allPages 同用',
  items: {
    oneOf: [
      {
        type: 'string',
        description: '时间轴动作简写：手势字符串（如 "tap:@btn"），或动态 Mock（"mock:{...}"、"mock-replace:{...}"、"mock:@file.json"、"mock_clear"）',
      },
      {
        type: 'object',
        required: ['type'],
        additionalProperties: false,
        properties: {
          type: { type: 'string', const: 'mock' },
          mock: MOCK_ARG,
          merge: { type: 'boolean' },
        },
      },
      {
        type: 'object',
        required: ['type'],
        additionalProperties: false,
        properties: {
          type: { type: 'string', const: 'mock_clear' },
        },
      },
      {
        type: 'object',
        required: ['type', 'gesture'],
        additionalProperties: false,
        properties: {
          type: { type: 'string', const: 'gesture' },
          gesture: { oneOf: [{ type: 'string' }, { type: 'object' }] },
        },
      },
      {
        type: 'object',
        required: ['type'],
        additionalProperties: false,
        properties: {
          type: { type: 'string', enum: ['tap', 'longpress', 'swipe', 'drag', 'wait', 'key', 'enc'] },
          target: { type: 'string', pattern: '^@[A-Za-z0-9_.-]{1,64}$' },
          dir: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          percent: { type: 'integer', minimum: 0, maximum: 100 },
          key: { type: 'string', enum: KEY_NAMES },
          action: { type: 'string', enum: ENC_ACTIONS },
          steps: {
            type: 'integer',
            minimum: -MAX_ENC_STEPS,
            maximum: MAX_ENC_STEPS,
            not: { const: 0 },
            description: `enc action=turn 的步数，非零整数（-${MAX_ENC_STEPS}..${MAX_ENC_STEPS}）`,
          },
          x: { type: 'integer', minimum: 0 },
          y: { type: 'integer', minimum: 0 },
          x1: { type: 'integer', minimum: 0 },
          y1: { type: 'integer', minimum: 0 },
          x2: { type: 'integer', minimum: 0 },
          y2: { type: 'integer', minimum: 0 },
          holdFrames: { type: 'integer', minimum: 1, maximum: GESTURE_DURATION_MAX_FRAMES },
          holdMs: { type: 'integer', minimum: 1, maximum: MAX_TOTAL_MS },
          durationFrames: { type: 'integer', minimum: 1, maximum: GESTURE_DURATION_MAX_FRAMES },
          durationMs: { type: 'integer', minimum: 1, maximum: MAX_TOTAL_MS },
          waitFrames: { type: 'integer', minimum: 0, maximum: GESTURE_DURATION_MAX_FRAMES },
          waitMs: { type: 'integer', minimum: 0, maximum: MAX_TOTAL_MS },
        },
        allOf: [
          { not: { required: ['holdFrames', 'holdMs'] } },
          { not: { required: ['durationFrames', 'durationMs'] } },
          { not: { required: ['waitFrames', 'waitMs'] } },
          {
            if: { properties: { type: { const: 'tap' } }, required: ['type'] },
            then: { oneOf: [{ required: ['target'] }, { required: ['x', 'y'] }] },
          },
          {
            if: { properties: { type: { const: 'longpress' } }, required: ['type'] },
            then: { oneOf: [{ required: ['target'] }, { required: ['x', 'y'] }] },
          },
          {
            if: { properties: { type: { const: 'swipe' } }, required: ['type'] },
            then: { oneOf: [{ required: ['target', 'dir'] }, { required: ['x1', 'y1', 'x2', 'y2'] }] },
          },
          {
            if: { properties: { type: { const: 'drag' } }, required: ['type'] },
            then: {
              oneOf: [
                { required: ['target', 'dir'], not: { required: ['percent'] } },
                { required: ['target', 'percent'], not: { required: ['dir'] } },
                { required: ['x1', 'y1', 'x2', 'y2'], not: { required: ['target'] } },
              ],
            },
          },
          {
            if: { properties: { type: { const: 'wait' } }, required: ['type'] },
            then: {
              anyOf: [{ required: ['waitMs'] }, { required: ['waitFrames'] }],
              properties: {
                waitMs: { minimum: 1 },
                waitFrames: { minimum: 1 },
              },
            },
          },
          {
            if: { properties: { type: { const: 'key' } }, required: ['type'] },
            then: { required: ['key'] },
          },
          {
            if: { properties: { type: { const: 'enc' } }, required: ['type'] },
            then: { required: ['action'] },
          },
        ],
      },
    ],
  },
};

const TOOLS = [
  {
    name: 'detect_project',
    description:
      '探测 ESP-IDF 工程：找工程根、UI 目录、入口函数、IDF/LVGL、分辨率和色深。' +
      '只读；不会写文件。用于在写界面前确认工具看到了正确的工程。',
    inputSchema: {
      type: 'object',
      properties: { project: PROJECT_ARG, width: WIDTH_ARG, height: HEIGHT_ARG },
      additionalProperties: false,
    },
  },
  {
    name: 'init_ui',
    description:
      '在已有 ESP-IDF 工程里注入 UI 组件骨架（components/app_ui 与 lvglui.json），' +
      '不改任何现有文件，并返回需要粘到 main 的接入片段。已有 lvglui.json 时拒绝；' +
      '已有 components/ui_port/ 时原样保留（零字节改动），在 skipped 中报告并继续生成缺失的 app_ui。',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        width: WIDTH_ARG,
        height: HEIGHT_ARG,
        shape: SHAPE_ARG,
        force: { type: 'boolean', description: 'v1 保留参数，当前不覆盖已有文件' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'render_ui',
    description:
      '编译并渲染界面为 PNG 图片，同时返回控件树（含可滚动容器的 scrollX/scrollY 偏移）和元数据。' +
      '改完 .c 再调一次，看图再改。同一份源码、同一配置下像素确定。' +
      '默认按源码/配置指纹智能增量编译（零改动直接复用已有 shot.exe）；' +
      '可用 taps 点击，或用 gestures 执行 7 种手势：tap、longpress、swipe、drag、wait、key、enc。',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        width: WIDTH_ARG,
        height: HEIGHT_ARG,
        shape: SHAPE_ARG,
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: FRAMES_MAX,
          description: `截图前跑几帧（1..${FRAMES_MAX}，默认 12 × 33ms）`,
        },
        seed: {
          type: 'integer',
          minimum: 0,
          maximum: 4294967295,
          description: '可选 uint32 随机种子（默认 1，保证 UI 内 rand() 确定性重放）',
        },
        rebuild: {
          type: 'boolean',
          description: '默认不传时按源码/配置指纹智能增量编译（无改动直接跳过构建）；显式 true 强制重新编译；false 跳过编译复用已有 shot.exe',
        },
        outDir: { type: 'string', description: '输出目录（默认工程的 .lvglui/out）' },
        page: {
          type: 'string',
          description: '只渲染某一页：页名或从 0 开始的页号（与 allPages 顺序一致；界面需实现 ui_page_* 契约）',
        },
        allPages: {
          type: 'boolean',
          description: '渲染所有页，返回 contact sheet 总览图；每页单独的 PNG 也在 meta.pages 里',
        },
        scroll: {
          type: 'string',
          description: '先滚动再截图：<y>、<name>=<y>、<name>=top|bottom（不能与 allPages 同用）',
        },
        taps: {
          type: 'array', minItems: 1, maxItems: MAX_TAPS,
          description: '按顺序点击屏幕绝对像素（左上角为 0,0），每步等待后保存 PNG 和树；不与 allPages 同用',
          items: {
            type: 'object', required: ['x', 'y'], additionalProperties: false,
            not: { required: ['waitFrames', 'waitMs'] },
            properties: {
              x: { type: 'integer', minimum: 0 },
              y: { type: 'integer', minimum: 0 },
              waitFrames: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS / FRAME_MS },
              waitMs: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS },
            },
          },
        },
        gestures: GESTURES_ARG,
        includeImage: {
          type: 'boolean',
          description: '是否在 MCP 响应中附带 base64 PNG 图片块（默认 true）。设为 false 时磁盘照常生成 PNG，JSON 中保留 pngPath/sheetPath，大幅省掉图片 Token 与思考延迟',
        },
        treeMode: {
          type: 'string',
          enum: TREE_MODES,
          description: '控件树返回模式（默认 "compact"）："compact" 返回标准紧凑树；"interactive" 仅保留语义/交互/状态/告警节点；"none" 省略 tree 字段仅保留 treePath',
        },
        expect: EXPECT_ARG,
        mock: MOCK_ARG,
        mockFile: MOCK_FILE_ARG,
        simCommand: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: '可选：独立传感器模拟进程命令数组（无 shell 启动，彻底防命令注入；协议 lvglui-sim-v1）。render_ui 启用双向闭环实时锁步：屏幕 ui_mock_emit_* 发出的控制指令通过 lastEvents()/pollEvents() 或 runTick(t, dt, events) 实时回传脚本，返回值 sim 含 mode/emittedEvents/emittedCount/emittedDropped/emittedTopics。不能与 allPages 同用',
        },
        simDurationMs: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SIM_DURATION_MS,
          description: `可选：模拟虚拟时钟总时长（1..${MAX_SIM_DURATION_MS} ms，默认 5000；需配合 simCommand）`,
        },
        simTimeoutMs: {
          type: 'integer',
          minimum: MIN_SIM_TIMEOUT_MS,
          maximum: MAX_SIM_TIMEOUT_MS,
          description: `可选：模拟进程墙钟超时（${MIN_SIM_TIMEOUT_MS}..${MAX_SIM_TIMEOUT_MS} ms，默认 10000；需配合 simCommand）`,
        },
        tickMs: {
          type: 'integer',
          minimum: MIN_TICK_MS,
          maximum: MAX_TICK_MS,
          description: `可选：虚拟时钟帧步长（${MIN_TICK_MS}..${MAX_TICK_MS} ms，默认 33）`,
        },
        strictSim: {
          type: 'boolean',
          description: '可选：严格仿真覆盖门禁。UI 读取但模拟未提供的 key/topic（missing）判定失败（isError=true，stage="strict-sim"）；仅多发未使用的 key/topic（unused）仍通过并告警。需要配合 simCommand 使用',
        },
        saveScene: {
          type: 'string',
          minLength: 1,
          description: '可选：渲染完成后将场景剧本保存为 lvglui-scene-v1 JSON（名称或路径；不能与 allPages 同用）',
        },
        saveOnFail: {
          type: 'string',
          minLength: 1,
          description: '可选：当 expect 断言或 maxHeapPct 预算失败时自动保存失败现场剧本（不能与 allPages 同用）',
        },
        maxHeapPct: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'LVGL 堆使用率上限（1-100）；超过时返回 budget.exceeded=true，应先优化界面',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'build_ui',
    description:
      '只编译不渲染（ui.dll / preview.exe / shot.exe），返回退出码和 build.log 路径。' +
      '冷启动也可直接调用：构建前会自动生成 .lvglui/build/lv_conf.h；成功时 errors 一定为空数组。',
    inputSchema: {
      type: 'object',
      properties: { project: PROJECT_ARG, width: WIDTH_ARG, height: HEIGHT_ARG },
      additionalProperties: false,
    },
  },
  {
    name: 'doctor',
    description: '自检：IDF/LVGL、分辨率、UI 目录/入口、SRCS、平台头文件、UI 写入边界、工具链和字体。',
    inputSchema: {
      type: 'object',
      properties: { project: PROJECT_ARG, width: WIDTH_ARG, height: HEIGHT_ARG },
      additionalProperties: false,
    },
  },
  {
    name: 'font',
    description:
      '管理工程字体：add 生成 Noto Sans SC 子集（或常用字 / FreeType 运行时字体）并接入主题，' +
      'off 移除生成物，status 报告缺字。add 会返回 created/updated/removed 文件清单。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'off', 'status'], description: 'add / off / status' },
        project: PROJECT_ARG,
        preset: { type: 'string', description: '字体预设，当前仅 noto-sans-sc（默认）' },
        size: {
          type: 'integer',
          minimum: FONT_SIZE_MIN,
          maximum: FONT_SIZE_MAX,
          description: `字号 ${FONT_SIZE_MIN}-${FONT_SIZE_MAX}，默认 16`,
        },
        dynamic: {
          type: 'string',
          enum: ['labels', 'common', 'freetype'],
          description: 'labels 只含 UI 字符串；common 加 3755 个常用字；freetype 运行时解析 TTF',
        },
        chars: { type: 'string', description: '额外要包含的字符' },
        fontPath: { type: 'string', description: 'TTF/OTF 源文件（默认内置 Noto Sans SC）' },
        fsPath: { type: 'string', description: 'FreeType 在固件里的字体路径，如 A:/fonts/x.ttf' },
        freetypeDir: { type: 'string', description: '预览侧 FreeType 安装前缀（含 include/freetype2 与 lib）' },
        name: { type: 'string', description: '生成的字模符号名' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'replay_scene',
    description:
      '确定性重放、回溯（toStep）或分叉（branchSteps/branchMock）已保存的 lvglui-scene-v1 场景剧本，' +
      '或传 list:true 列出工程全部剧本。复用 Fast Skip（buildMs === 0）并对比源码指纹、像素 SHA-256 与虚拟时间。',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        width: WIDTH_ARG,
        height: HEIGHT_ARG,
        shape: SHAPE_ARG,
        list: { type: 'boolean', description: '设为 true 时仅列出 .lvglui/scenes/ 下全部剧本，无需传 scene' },
        scene: { type: 'string', minLength: 1, description: '剧本名称或路径（list:true 时不可传）' },
        toStep: { type: 'integer', minimum: 0, description: '可选：只重放到第 N 步（0..steps.length）' },
        branchSteps: {
          type: 'array',
          description: '可选：在 toStep 分叉点追加的步骤（支持字符串简写或结构化手势/mock 对象）',
          items: { oneOf: [{ type: 'string' }, { type: 'object' }] },
        },
        branchMock: MOCK_ARG,
        expect: EXPECT_ARG,
        maxHeapPct: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'LVGL 堆使用率上限（1-100）',
        },
        verify: { type: 'boolean', description: '严格校验指纹匹配时的像素 SHA-256、虚拟时间、断言与堆预算' },
        strictSim: {
          type: 'boolean',
          description: '可选：严格仿真覆盖门禁。重放含 simTrace 的剧本时，UI 读取但模拟未提供的 key/topic（missing）判定失败；仅未使用的 key/topic（unused）仍通过并告警',
        },
        saveAs: { type: 'string', minLength: 1, description: '可选：将本次重放/分叉结果保存为新剧本' },
        includeImage: { type: 'boolean', description: '是否附带 base64 PNG 图片块（默认 true）' },
        treeMode: { type: 'string', enum: TREE_MODES, description: '控件树返回模式（默认 compact）' },
        noBuild: { type: 'boolean', description: '跳过编译直接复用已有 shot.exe' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'preview_ui',
    description: '在桌面上打开实时预览窗口；保存界面源码会自动重建并重载。',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        width: WIDTH_ARG,
        height: HEIGHT_ARG,
        shape: SHAPE_ARG,
        mock: MOCK_ARG,
        mockFile: MOCK_FILE_ARG,
        simCommand: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: '可选：独立传感器模拟进程命令数组（无 shell 启动；协议 lvglui-sim-v1）。通过后台桥接启用实时双向闭环：窗口内点按钮/拖滑块触发的 ui_mock_emit_* 会实时发给脚本计算并推回屏幕，Ctrl+R 可热重启脚本；脚本异常时窗口保留错误态等待修复后 Ctrl+R 恢复。',
        },
        simDurationMs: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SIM_DURATION_MS,
          description: `可选：模拟虚拟时钟总时长（1..${MAX_SIM_DURATION_MS} ms，默认 5000；需配合 simCommand）`,
        },
        simTimeoutMs: {
          type: 'integer',
          minimum: MIN_SIM_TIMEOUT_MS,
          maximum: MAX_SIM_TIMEOUT_MS,
          description: `可选：模拟进程墙钟超时（${MIN_SIM_TIMEOUT_MS}..${MAX_SIM_TIMEOUT_MS} ms，默认 10000；需配合 simCommand）`,
        },
        tickMs: {
          type: 'integer',
          minimum: MIN_TICK_MS,
          maximum: MAX_TICK_MS,
          description: `可选：虚拟时钟帧步长（${MIN_TICK_MS}..${MAX_TICK_MS} ms，默认 33；需配合 simCommand）`,
        },
        simSpeed: {
          type: 'number',
          minimum: SIM_SPEED_MIN,
          maximum: SIM_SPEED_MAX,
          description: `可选：实时仿真倍速（${SIM_SPEED_MIN}..${SIM_SPEED_MAX}，默认 1.0；需配合 simCommand）`,
        },
        simLoop: {
          type: 'boolean',
          description: '可选：到达 durationMs 后自动从 t=0 循环播放（需配合 simCommand）',
        },
        seed: {
          type: 'integer',
          minimum: 0,
          maximum: 0xFFFFFFFF,
          description: '可选：仿真随机种子（0..4294967295，仅作用于 simCommand 的 LVGLUI_SEED；需配合 simCommand）',
        },
        topmost: { type: 'boolean', description: '让窗口保持在其它窗口之上（Ctrl+Alt+T 也可以随时切换）' },
        page: { type: 'string', description: '启动页：页名或从 1 开始的页号（需要 ui_page_* 契约）' },
        stop: { type: 'boolean', description: '关闭本工具启动的预览窗口，不再打开新窗口' },
      },
      additionalProperties: false,
    },
  },
];

function text(t) {
  return { type: 'text', text: String(t) };
}

function jsonText(value) {
  return text(JSON.stringify(value));
}

function toolResult(value, isError = false) {
  return { content: [jsonText(value)], isError };
}

function errorResult(message, extra = {}) {
  return toolResult({ ok: false, message, ...extra }, true);
}

function projectArg(args, serverOptions = {}) {
  return resolveProjectDir(args, serverOptions, process.env, process.cwd());
}

function load(project, requireUi, args = {}) {
  return loadContext({
    projectDir: project,
    cliWidth: args.width,
    cliHeight: args.height,
    cliShape: args.shape,
    requireUi,
  });
}

function pickContext(ctx) {
  return {
    ok: ctx.ok,
    root: ctx.root,
    uiDir: ctx.uiDir,
    entry: ctx.entry,
    entryHow: ctx.entryHow,
    idf: ctx.idf,
    lvgl: ctx.lvgl,
    display: ctx.display,
    problems: ctx.problems,
    warnings: ctx.warnings,
  };
}

function resolveToolchain(ctx) {
  try {
    const found = findToolchain({ root: ctx.root, config: ctx.config, idf: ctx.idf, env: process.env });
    if (!found.ok) return { ok: false, problems: found.problems ?? ['toolchain not found'] };
    return {
      ok: true,
      toolchain: {
        kind: found.kind,
        cc: found.cc,
        ar: found.ar,
        vcvars: found.vcvars,
        cmake: found.cmake,
        ninja: found.ninja,
        version: found.version,
        target: found.target,
      },
      source: found.source,
    };
  } catch (e) {
    return { ok: false, problems: [`toolchain discovery failed: ${e.message}`] };
  }
}

// Map render_ui arguments to renderProject options. Omitted `rebuild` uses the
// smart Fast Skip default; explicit `true` forces buildHost; `false` skips it.
export function renderToolOptions(args = {}) {
  return {
    frames: args.frames,
    seed: args.seed,
    rebuild: args.rebuild === false ? false : undefined,
    forceRebuild: args.rebuild === true,
    outDir: args.outDir,
    page: args.page,
    allPages: args.allPages === true,
    scroll: args.scroll,
    taps: args.taps,
    gestures: args.gestures,
    maxHeapPct: args.maxHeapPct,
    shape: args.shape,
    mock: args.mock,
    mockFile: args.mockFile,
    sim: args.simCommand,
    simDurationMs: args.simDurationMs,
    simTimeoutMs: args.simTimeoutMs,
    tickMs: args.tickMs,
    strictSim: args.strictSim,
  };
}

// Exported for unit tests: the transport layer only adds JSON-RPC framing.
export async function callTool(name, args = {}, serverOptions = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return errorResult(`unknown tool: ${name}`);

  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return errorResult(`${name} 参数必须是对象`);
  }
  const props = tool.inputSchema?.properties ?? {};
  const unknownKeys = Object.keys(args).filter((key) => !Object.prototype.hasOwnProperty.call(props, key));
  if (unknownKeys.length > 0) {
    return errorResult(`${name} 包含未知参数: ${unknownKeys.join(', ')}`);
  }
  // Boolean and string parameters must match their declared runtime types:
  // `{ stop: "true" }` or `{ page: 0 }` used to slip past truthiness/`typeof`
  // checks and fall through silently. `project` keeps its dedicated error
  // message inside `projectArg` below.
  const NON_EMPTY_STRING_ARGS = new Set([
    'outDir', 'page', 'scroll', 'mockFile', 'saveScene', 'saveOnFail', 'scene', 'saveAs',
  ]);
  for (const [key, schema] of Object.entries(props)) {
    if (schema?.type === 'boolean' && args[key] !== undefined && typeof args[key] !== 'boolean') {
      return errorResult(`${key} 必须是 boolean（true 或 false），收到 ${JSON.stringify(args[key])}`);
    }
    if (key !== 'project' && schema?.type === 'string' && args[key] !== undefined) {
      if (typeof args[key] !== 'string') {
        return errorResult(`${key} 必须是 string，收到 ${JSON.stringify(args[key])}`);
      }
      if (NON_EMPTY_STRING_ARGS.has(key) && args[key].trim() === '') {
        return errorResult(`${key} 不能为空或纯空白字符串`);
      }
    }
  }
  for (const dim of ['width', 'height']) {
    if (Object.prototype.hasOwnProperty.call(props, dim) && args[dim] !== undefined) {
      if (!Number.isInteger(args[dim]) || args[dim] < DISPLAY_MIN || args[dim] > DISPLAY_MAX) {
        return errorResult(`${dim} 必须是 ${DISPLAY_MIN}..${DISPLAY_MAX} 的整数`);
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(props, 'shape') && args.shape !== undefined) {
    if (!DISPLAY_SHAPES.includes(args.shape)) {
      return errorResult(`shape 必须是 rect 或 round，收到 ${JSON.stringify(args.shape)}`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(props, 'mock') && args.mock !== undefined) {
    try {
      validateMockObject(args.mock, 'mock');
    } catch (e) {
      return errorResult(e.message);
    }
  }
  if (Object.prototype.hasOwnProperty.call(props, 'mockFile') && args.mockFile !== undefined) {
    if (typeof args.mockFile !== 'string' || args.mockFile.trim() === '') {
      return errorResult('mockFile 必须是非空文件路径字符串');
    }
  }

  let project;
  try {
    project = projectArg(args, serverOptions);
  } catch (e) {
    return errorResult(e.message);
  }

  if (name === 'detect_project') {
    const ctx = load(project, false, args);
    // Discovery is informational: a missing display pair is a finding, not a
    // transport-level tool error.
    return toolResult(pickContext(ctx), false);
  }

  if (name === 'init_ui') {
    const ctx = loadContext({
      projectDir: project,
      cliWidth: args.width,
      cliHeight: args.height,
      cliShape: args.shape,
      requireUi: false,
    });
    if (!ctx.ok) return errorResult('工程探测失败，未写入任何文件', { problems: ctx.problems });
    const r = initProject(ctx, { width: args.width, height: args.height, shape: args.shape, force: args.force === true });
    return toolResult(r, !r.ok);
  }

  if (name === 'render_ui') {
    // Validate scalar options before loading the project: a bad frame count
    // must be a clear tool error, not a coerced 1 or a deep render failure.
    if (args.frames !== undefined
      && (!Number.isSafeInteger(args.frames) || args.frames < 1 || args.frames > FRAMES_MAX)) {
      return errorResult(`frames 必须是 1..${FRAMES_MAX} 的整数`);
    }
    if (args.seed !== undefined) {
      if (typeof args.seed !== 'number') {
        return errorResult(`seed 必须是 0..4294967295 的无符号整数，收到 ${args.seed === null ? 'null' : typeof args.seed}`);
      }
      try {
        validateSeed(args.seed);
      } catch (e) {
        return errorResult(e.message);
      }
    }
    if (args.saveScene !== undefined) {
      if (typeof args.saveScene !== 'string' || args.saveScene.trim() === '') {
        return errorResult('saveScene 必须是非空字符串');
      }
      if (args.allPages === true) {
        return errorResult('saveScene 不能与 allPages 同用');
      }
    }
    if (args.saveOnFail !== undefined) {
      if (typeof args.saveOnFail !== 'string' || args.saveOnFail.trim() === '') {
        return errorResult('saveOnFail 必须是非空字符串');
      }
      if (args.allPages === true) {
        return errorResult('saveOnFail 不能与 allPages 同用');
      }
    }
    if (args.maxHeapPct !== undefined
      && (typeof args.maxHeapPct !== 'number'
        || !Number.isInteger(args.maxHeapPct)
        || args.maxHeapPct < 1
        || args.maxHeapPct > 100)) {
      return errorResult('maxHeapPct 必须是 1..100 的整数');
    }
    if (args.includeImage !== undefined && typeof args.includeImage !== 'boolean') {
      return errorResult('includeImage 必须是 boolean（true 或 false）');
    }
    if (args.treeMode !== undefined && !TREE_MODES.includes(args.treeMode)) {
      return errorResult(`treeMode 必须是 ${TREE_MODES.join(' | ')} 之一`);
    }
    if (args.allPages === true && args.page !== undefined) {
      return errorResult('allPages 与 page 不能同时使用；请去掉 page 渲染全部页，或去掉 allPages 只渲染单页');
    }
    if (args.taps !== undefined && args.gestures !== undefined) {
      return toolResult(
        {
          ok: false,
          stage: 'taps',
          code: null,
          message: 'taps and gestures cannot be combined in one render_ui call; pass only one',
          firstError: null,
          hint: null,
          holder: null,
          diagnostics: null,
          buildLog: null,
          problems: [],
        },
        true,
      );
    }
    if (args.allPages === true && args.expect !== undefined) {
      return errorResult('allPages 与 expect 不能同时使用；请去掉 allPages 针对单页断言，或去掉 expect 渲染总览图');
    }
    if (args.simCommand !== undefined) {
      if (!Array.isArray(args.simCommand)) {
        return errorResult('simCommand 必须是非空字符串数组');
      }
      try {
        normalizeSimCommandArgv(args.simCommand);
      } catch (e) {
        return errorResult(e.message);
      }
      if (args.allPages === true) {
        return errorResult('simCommand 不能与 allPages 同用');
      }
    }
    if (args.simDurationMs !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('simDurationMs 必须配合 simCommand 使用');
      }
      if (!Number.isSafeInteger(args.simDurationMs)
        || args.simDurationMs < 1
        || args.simDurationMs > MAX_SIM_DURATION_MS) {
        return errorResult(`simDurationMs 必须是 1..${MAX_SIM_DURATION_MS} 的整数`);
      }
    }
    if (args.simTimeoutMs !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('simTimeoutMs 必须配合 simCommand 使用');
      }
      if (!Number.isSafeInteger(args.simTimeoutMs)
        || args.simTimeoutMs < MIN_SIM_TIMEOUT_MS
        || args.simTimeoutMs > MAX_SIM_TIMEOUT_MS) {
        return errorResult(`simTimeoutMs 必须是 ${MIN_SIM_TIMEOUT_MS}..${MAX_SIM_TIMEOUT_MS} 的整数`);
      }
    }
    if (args.tickMs !== undefined) {
      if (!Number.isSafeInteger(args.tickMs)
        || args.tickMs < MIN_TICK_MS
        || args.tickMs > MAX_TICK_MS) {
        return errorResult(`tickMs 必须是 ${MIN_TICK_MS}..${MAX_TICK_MS} 的整数`);
      }
    }
    if (args.strictSim !== undefined && typeof args.strictSim !== 'boolean') {
      return errorResult('strictSim 必须是 boolean（true 或 false）');
    }
    if (args.strictSim === true && args.simCommand === undefined) {
      return errorResult('strictSim 必须配合 simCommand 使用');
    }
    if (args.expect !== undefined) {
      const stepCount = Array.isArray(args.gestures)
        ? args.gestures.length
        : (Array.isArray(args.taps)
          ? args.taps.length
          : (args.gestures === undefined && args.taps === undefined ? 0 : null));
      try {
        validateExpectations(args.expect, { stepCount });
      } catch (e) {
        return errorResult(e.message);
      }
    }
    const ctx = load(project, true, args);
    if (!ctx.ok) return errorResult('工程探测失败', { problems: ctx.problems });

    // Pre-validate scene save paths before running any build or render.
    let prevalidatedSavePath = null;
    let prevalidatedSaveOnFailPath = null;
    try {
      if (args.saveScene !== undefined) {
        prevalidatedSavePath = resolveScenePath(ctx, args.saveScene, {
          baseDir: ctx.root,
          allowOutsideRoot: false,
        });
      }
      if (args.saveOnFail !== undefined) {
        prevalidatedSaveOnFailPath = resolveScenePath(ctx, args.saveOnFail, {
          baseDir: ctx.root,
          allowOutsideRoot: false,
        });
      }
    } catch (e) {
      return errorResult(e.message);
    }

    const r = await renderProjectAsync(ctx, renderToolOptions(args));
    if (!r.ok) {
      let failedSavedScene;
      if (prevalidatedSaveOnFailPath && (r.error?.stage === 'shot' || r.error?.stage === 'taps' || r.error?.stage === 'strict-sim')) {
        try {
          const failure = { stage: r.error.stage, message: r.error.message ?? 'render failed' };
          const rawSteps = args.gestures ?? (args.taps ?? []).map((t) => ({ type: 'tap', ...t }));
          const sceneObj = buildSceneFromRender(ctx, null, {
            scenePath: prevalidatedSaveOnFailPath,
            baseDir: ctx.root,
            page: args.page ?? null,
            scroll: args.scroll ?? null,
            frames: args.frames,
            seed: args.seed,
            mock: r.mock ?? args.mock ?? null,
            tickMs: r.tickMs ?? args.tickMs ?? null,
            simDurationMs: r.simDurationMs ?? args.simDurationMs ?? null,
            simTrace: r.simTrace ?? null,
            simMeta: r.simMeta ?? null,
            framesExplicit: r.framesExplicit,
            steps: rawSteps,
            maxHeapPct: args.maxHeapPct,
            expect: args.expect,
            strictSim: args.strictSim === true,
            failure,
          });
          saveScene(prevalidatedSaveOnFailPath, sceneObj);
          failedSavedScene = {
            name: sceneObj.name,
            path: prevalidatedSaveOnFailPath,
            stepCount: sceneObj.steps.length,
            fingerprint: sceneObj.fingerprint,
            failure,
          };
        } catch {
          // Preserve original render error even if failure scene write fails.
        }
      }
      return toolResult(
        {
          ok: false,
          stage: r.error?.stage ?? r.stage,
          code: r.error?.code ?? null,
          message: r.error?.message ?? r.message,
          firstError: r.error?.firstError ?? null,
          hint: r.error?.hint ?? null,
          holder: r.error?.holder ?? null,
          diagnostics: r.diagnostics,
          buildLog: r.error?.buildLog ?? r.buildLog ?? null,
          ...(r.meta?.sim ? { sim: r.meta.sim } : {}),
          ...(r.simWarnings ? { simWarnings: r.simWarnings } : {}),
          ...(r.strictSimOk !== undefined ? { strictSimOk: r.strictSimOk } : {}),
          ...(r.error?.missingKeys ? { missingKeys: r.error.missingKeys } : {}),
          ...(r.error?.missingTopics ? { missingTopics: r.error.missingTopics } : {}),
          ...(failedSavedScene ? { savedScene: failedSavedScene } : {}),
          problems: ctx.problems,
        },
        true,
      );
    }
    const includeImage = args.includeImage !== false;
    const treeMode = args.treeMode ?? 'compact';
    const rawTree = (treeMode === 'interactive' || args.expect !== undefined)
      ? (readTree(r.treePath) ?? r.tree)
      : null;

    let treeField = {};
    if (treeMode === 'compact') {
      treeField = { tree: r.tree };
    } else if (treeMode === 'interactive') {
      treeField = { tree: buildInteractiveTree(rawTree) };
    }

    const stepDiffs = r.interaction?.stepDiffs;
    let assertions;
    if (args.expect !== undefined) {
      const outDir = path.dirname(r.metaPath);
      const stepTrees = (r.interaction?.steps ?? []).map((step) => readTree(path.join(outDir, step.tree)));
      assertions = evaluateExpectations(args.expect, {
        finalTree: rawTree,
        stepTrees,
        stepDiffs: stepDiffs ?? [],
      });
    }

    let savedScene;
    const hasFailure = assertions?.ok === false || r.budget?.exceeded === true;
    const savePath = prevalidatedSavePath ?? (hasFailure ? prevalidatedSaveOnFailPath : null);
    if (savePath) {
      try {
        const failure = hasFailure
          ? {
              ...(assertions?.ok === false ? { expectFailed: assertions.results.filter((x) => !x.ok) } : {}),
              ...(r.budget?.exceeded === true ? { heapBudgetExceeded: true } : {}),
            }
          : null;
        const rawSteps = args.gestures ?? (args.taps ?? []).map((t) => ({ type: 'tap', ...t }));
        const sceneObj = buildSceneFromRender(ctx, r, {
          scenePath: savePath,
          baseDir: ctx.root,
          page: args.page !== undefined ? (r.meta?.page ?? args.page) : null,
          scroll: args.scroll ?? null,
          frames: args.frames,
          seed: args.seed,
          mock: r.mock ?? null,
          steps: rawSteps,
          maxHeapPct: args.maxHeapPct,
          expect: args.expect,
          strictSim: args.strictSim === true,
          failure,
        });
        saveScene(savePath, sceneObj);
        savedScene = {
          name: sceneObj.name,
          path: savePath,
          stepCount: sceneObj.steps.length,
          fingerprint: sceneObj.fingerprint,
          ...(failure ? { failure } : {}),
        };
      } catch (e) {
        return errorResult(`保存剧本失败: ${e.message}`);
      }
    }

    const payload = {
      ok: true,
      width: r.meta?.display?.width ?? ctx.display?.width,
      height: r.meta?.display?.height ?? ctx.display?.height,
      entry: ctx.entry,
      uiDir: ctx.uiDir,
      pngPath: r.pngPath,
      ...(r.meta?.sheet ? { sheetPath: r.pngPath } : {}),
      treePath: r.treePath,
      metaPath: r.metaPath,
      names: r.names,
      page: r.page ?? null,
      pages: r.pages ?? [],
      sheet: r.meta?.sheet ?? null,
      ...(r.interaction ? { interaction: r.interaction } : {}),
      ...(stepDiffs ? { stepDiffs } : {}),
      ...(assertions ? { assertions } : {}),
      ...(savedScene ? { savedScene } : {}),
      memory: r.meta?.memory ?? null,
      budget: r.meta?.budget ?? null,
      meta: r.meta,
      ...(r.meta?.sim ? { sim: r.meta.sim } : {}),
      ...(r.simWarnings ? { simWarnings: r.simWarnings } : {}),
      ...(r.strictSimOk !== undefined ? { strictSimOk: r.strictSimOk } : {}),
      ...treeField,
      diagnostics: r.diagnostics,
    };

    const content = [];
    if (includeImage) {
      const image = readFileSync(r.pngPath).toString('base64');
      content.push({ type: 'image', data: image, mimeType: 'image/png' });
    }
    content.push(jsonText(payload));
    return { content, isError: false };
  }

  if (name === 'build_ui') {
    const ctx = load(project, true, args);
    if (!ctx.ok) return errorResult('工程探测失败', { problems: ctx.problems });
    const tc = resolveToolchain(ctx);
    if (!tc.ok) return errorResult('工具链发现失败', { problems: tc.problems });
    const buildCtx = { ...ctx, toolchain: tc.toolchain };
    const r = buildHost(buildCtx, { quiet: true });
    const payload = {
      ok: r.ok,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      logPath: r.logPath,
      script: r.script ?? null,
      errors: buildErrors(r),
    };
    if (!r.ok) {
      payload.error = r.busy
        ? {
            stage: 'build',
            code: 'BUILD_BUSY',
            message: `another lvglui build is running: ${r.stderr}`,
            holder: r.busy.holder ?? null,
            hint: 'close the preview window (or call preview_ui with stop) and retry',
          }
        : { stage: 'build', code: 'BUILD_FAILED', message: 'build failed', logPath: r.logPath };
    }
    return toolResult(payload, !r.ok);
  }

  if (name === 'doctor') {
    const ctx = load(project, false, args);
    const tc = resolveToolchain(ctx);
    const d = runDoctor(ctx, {
      toolchain: tc.ok ? tc.toolchain : { ok: false, problems: tc.problems },
    });
    return toolResult(d, !d.ok);
  }

  if (name === 'font') {
    const ctx = load(project, true, args);
    if (!ctx.ok) return errorResult('工程探测失败', { problems: ctx.problems });
    const action = args.action;
    if (action === 'add') {
      const r = fontAddWithChanges(ctx, {
        fontPath: args.fontPath,
        // Relative fontPath values are relative to the target project, not the
        // MCP server's own working directory.
        baseDir: ctx.root,
        preset: args.preset,
        size: args.size,
        chars: args.chars,
        name: args.name,
        dynamic: args.dynamic,
        fsPath: args.fsPath,
        freetypeDir: args.freetypeDir,
      });
      return toolResult(r, !r.ok);
    }
    if (action === 'off') {
      const r = fontOff(ctx);
      return toolResult(r, !r.ok);
    }
    if (action === 'status') {
      const r = fontStatus(ctx);
      return toolResult(r, !r.ok);
    }
    return errorResult('font 需要 action: add | off | status');
  }

  if (name === 'replay_scene') {
    if (args.list !== undefined && typeof args.list !== 'boolean') {
      return errorResult('list 必须是 boolean');
    }
    if (args.includeImage !== undefined && typeof args.includeImage !== 'boolean') {
      return errorResult('includeImage 必须是 boolean（true 或 false）');
    }
    if (args.treeMode !== undefined && !TREE_MODES.includes(args.treeMode)) {
      return errorResult(`treeMode 必须是 ${TREE_MODES.join(' | ')} 之一`);
    }
    if (args.verify !== undefined && typeof args.verify !== 'boolean') {
      return errorResult('verify 必须是 boolean');
    }
    if (args.strictSim !== undefined && typeof args.strictSim !== 'boolean') {
      return errorResult('strictSim 必须是 boolean（true 或 false）');
    }
    if (args.noBuild !== undefined && typeof args.noBuild !== 'boolean') {
      return errorResult('noBuild 必须是 boolean');
    }
    if (args.toStep !== undefined && (!Number.isSafeInteger(args.toStep) || args.toStep < 0)) {
      return errorResult('toStep 必须是 >= 0 的整数');
    }
    if (args.saveAs !== undefined && (typeof args.saveAs !== 'string' || args.saveAs.trim() === '')) {
      return errorResult('saveAs 必须是非空字符串');
    }
    if (args.branchSteps !== undefined && !Array.isArray(args.branchSteps)) {
      return errorResult('branchSteps 必须是数组');
    }
    if (args.branchMock !== undefined) {
      try {
        validateMockObject(args.branchMock, 'branchMock');
      } catch (e) {
        return errorResult(e.message);
      }
    }
    if (args.maxHeapPct !== undefined
      && (typeof args.maxHeapPct !== 'number'
        || !Number.isInteger(args.maxHeapPct)
        || args.maxHeapPct < 1
        || args.maxHeapPct > 100)) {
      return errorResult('maxHeapPct 必须是 1..100 的整数');
    }
    if (args.expect !== undefined) {
      try {
        validateExpectations(args.expect);
      } catch (e) {
        return errorResult(e.message);
      }
    }
    if (args.list === true) {
      if (args.scene !== undefined || args.toStep !== undefined
        || args.branchSteps !== undefined || args.branchMock !== undefined
        || args.saveAs !== undefined || args.verify !== undefined
        || args.expect !== undefined || args.maxHeapPct !== undefined
        || args.noBuild !== undefined || args.width !== undefined
        || args.height !== undefined || args.shape !== undefined
        || args.includeImage !== undefined || args.treeMode !== undefined
        || args.strictSim !== undefined) {
        return errorResult('list: true 不能与 scene / toStep / branchSteps / branchMock / saveAs / verify / strictSim / expect / maxHeapPct / noBuild / width / height / shape / includeImage / treeMode 同时传入');
      }
      const ctx = load(project, true, args);
      if (!ctx.ok) return errorResult('工程探测失败', { problems: ctx.problems });
      return toolResult({ ok: true, scenes: listScenes(ctx) }, false);
    }
    if (typeof args.scene !== 'string' || args.scene.trim() === '') {
      return errorResult('replay_scene 需要非空字符串 scene（或传 list: true 列出剧本）');
    }

    let ctx = load(project, true, args);
    if (!ctx.ok && args.width === undefined && args.height === undefined) {
      // If the project lacks display in lvglui.json, fall back to the saved
      // scene's recorded geometry before giving up.
      try {
        const prePath = resolveScenePath({ root: project }, args.scene, {
          baseDir: project,
          allowOutsideRoot: false,
        });
        const preScene = loadScene(prePath);
        if (Number.isInteger(preScene.fingerprint?.width) && Number.isInteger(preScene.fingerprint?.height)) {
          ctx = load(project, true, {
            ...args,
            width: preScene.fingerprint.width,
            height: preScene.fingerprint.height,
            shape: args.shape ?? preScene.fingerprint.shape,
          });
        }
      } catch {
        // Keep the original load error below.
      }
    }
    if (!ctx.ok) return errorResult('工程探测失败', { problems: ctx.problems });

    let res;
    try {
      res = replayScene(ctx, {
        scene: args.scene,
        baseDir: ctx.root,
        allowOutsideRoot: false,
        toStep: args.toStep,
        branchSteps: args.branchSteps,
        branchMock: args.branchMock,
        expect: args.expect,
        maxHeapPct: args.maxHeapPct,
        verify: args.verify === true,
        strictSim: args.strictSim,
        saveAs: args.saveAs,
        width: args.width,
        height: args.height,
        shape: args.shape,
        noBuild: args.noBuild === true,
      });
    } catch (e) {
      return errorResult(e.message);
    }

    if (!res.ok) {
      return toolResult(
        {
          ok: false,
          stage: res.error?.stage ?? 'render',
          message: res.error?.message ?? 'replay render failed',
          scenePath: res.scenePath,
          diagnostics: res.diagnostics,
          ...(res.strictSimOk !== undefined ? { strictSimOk: res.strictSimOk } : {}),
          ...(res.error?.missingKeys ? { missingKeys: res.error.missingKeys } : {}),
          ...(res.error?.missingTopics ? { missingTopics: res.error.missingTopics } : {}),
          ...(res.render?.meta?.sim ? { sim: res.render.meta.sim } : {}),
          ...(res.render?.simWarnings ? { simWarnings: res.render.simWarnings } : {}),
        },
        true,
      );
    }

    const r = res.render;
    const includeImage = args.includeImage !== false;
    const treeMode = args.treeMode ?? 'compact';
    const rawTree = treeMode === 'interactive' ? (readTree(r.treePath) ?? r.tree) : null;
    let treeField = {};
    if (treeMode === 'compact') {
      treeField = { tree: r.tree };
    } else if (treeMode === 'interactive') {
      treeField = { tree: buildInteractiveTree(rawTree) };
    }

    const ok = res.verifyOk !== false;
    const payload = {
      ok,
      verifyOk: res.verifyOk,
      ...(res.strictSimOk !== undefined ? { strictSimOk: res.strictSimOk } : {}),
      ...(ok ? {} : { message: (res.replay.verifyReasons ?? []).join('; ') }),
      replay: res.replay,
      pngPath: r.pngPath,
      treePath: r.treePath,
      metaPath: r.metaPath,
      meta: r.meta,
      ...(r.meta?.sim ? { sim: r.meta.sim } : {}),
      ...(r.simWarnings ? { simWarnings: r.simWarnings } : {}),
      ...(r.interaction ? { interaction: r.interaction } : {}),
      ...(r.interaction?.stepDiffs ? { stepDiffs: r.interaction.stepDiffs } : {}),
      ...(res.assertions ? { assertions: res.assertions } : {}),
      ...(res.savedAs ? { savedScene: res.savedAs } : {}),
      ...(res.saveBlockedReason ? { saveBlockedReason: res.saveBlockedReason } : {}),
      warnings: res.warnings,
      ...treeField,
      diagnostics: res.diagnostics,
    };

    const content = [];
    if (includeImage && r.pngPath) {
      const image = readFileSync(r.pngPath).toString('base64');
      content.push({ type: 'image', data: image, mimeType: 'image/png' });
    }
    content.push(jsonText(payload));
    return { content, isError: !ok };
  }

  if (name === 'preview_ui') {
    if (args.stop === true && (args.simCommand !== undefined || args.simDurationMs !== undefined
      || args.simTimeoutMs !== undefined || args.tickMs !== undefined
      || args.simSpeed !== undefined || args.simLoop !== undefined
      || args.seed !== undefined)) {
      return errorResult('stop: true 不能与 simCommand / simDurationMs / simTimeoutMs / tickMs / simSpeed / simLoop / seed 同时使用');
    }
    if (args.simCommand !== undefined) {
      if (!Array.isArray(args.simCommand)) {
        return errorResult('simCommand 必须是非空字符串数组');
      }
      try {
        normalizeSimCommandArgv(args.simCommand);
      } catch (e) {
        return errorResult(e.message);
      }
    }
    if (args.simDurationMs !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('simDurationMs 必须配合 simCommand 使用');
      }
      if (!Number.isSafeInteger(args.simDurationMs)
        || args.simDurationMs < 1
        || args.simDurationMs > MAX_SIM_DURATION_MS) {
        return errorResult(`simDurationMs 必须是 1..${MAX_SIM_DURATION_MS} 的整数`);
      }
    }
    if (args.simTimeoutMs !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('simTimeoutMs 必须配合 simCommand 使用');
      }
      if (!Number.isSafeInteger(args.simTimeoutMs)
        || args.simTimeoutMs < MIN_SIM_TIMEOUT_MS
        || args.simTimeoutMs > MAX_SIM_TIMEOUT_MS) {
        return errorResult(`simTimeoutMs 必须是 ${MIN_SIM_TIMEOUT_MS}..${MAX_SIM_TIMEOUT_MS} 的整数`);
      }
    }
    if (args.tickMs !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('tickMs 必须配合 simCommand 使用');
      }
      if (!Number.isSafeInteger(args.tickMs)
        || args.tickMs < MIN_TICK_MS
        || args.tickMs > MAX_TICK_MS) {
        return errorResult(`tickMs 必须是 ${MIN_TICK_MS}..${MAX_TICK_MS} 的整数`);
      }
    }
    if (args.simSpeed !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('simSpeed 必须配合 simCommand 使用');
      }
      if (typeof args.simSpeed !== 'number'
        || !Number.isFinite(args.simSpeed)
        || args.simSpeed < SIM_SPEED_MIN
        || args.simSpeed > SIM_SPEED_MAX) {
        return errorResult(`simSpeed 必须是 ${SIM_SPEED_MIN}..${SIM_SPEED_MAX} 之间的有限数值`);
      }
    }
    if (args.simLoop !== undefined && args.simCommand === undefined) {
      return errorResult('simLoop 必须配合 simCommand 使用');
    }
    if (args.seed !== undefined) {
      if (args.simCommand === undefined) {
        return errorResult('seed 必须配合 simCommand 使用');
      }
      try {
        validateSeed(args.seed);
      } catch (e) {
        return errorResult(e.message);
      }
    }

    const ctx = load(project, true, args);
    if (!ctx.ok) return errorResult('工程探测失败', { problems: ctx.problems });
    if (args.stop === true) {
      const r = stopPreview(ctx);
      return toolResult(r, !r.ok);
    }
    if (typeof args.page === 'string' && ctx.pages?.supported !== true) {
      return errorResult('界面没有实现 ui_page_* 契约，不能按页预览');
    }
    // ui_port.h lives outside uiDir; the preview window must watch it too.
    const extraWatch = typeof ctx.portInclude === 'string' && ctx.portInclude !== '' ? [ctx.portInclude] : [];
    const p = await previewProjectAsync(ctx, {
      topmost: args.topmost === true,
      page: args.page,
      extraWatch,
      shape: args.shape,
      mock: args.mock,
      mockFile: args.mockFile,
      mockBaseDir: ctx.root,
      sim: args.simCommand,
      simDurationMs: args.simDurationMs,
      simTimeoutMs: args.simTimeoutMs,
      tickMs: args.tickMs,
      simSpeed: args.simSpeed,
      simLoop: args.simLoop,
      seed: args.seed,
    });
    return toolResult(p, !p.ok);
  }

  return errorResult(`unknown tool: ${name}`);
}

function reply(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function handle(msg, serverOptions = {}) {
  const { id, method, params } = msg ?? {};
  const isNotification = id === undefined;

  // JSON-RPC 2.0: notifications never receive a response. Do not run
  // request-only methods (initialize, ping, tools/list) as notifications.
  if (isNotification) {
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }
    return null;
  }

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : FALLBACK_PROTOCOL;
      return reply(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions:
          '工具名是 lvglui。界面是 C，写在 uiDir（默认 components/app_ui）里，只能 include LVGL 和 UI 自己的头；' +
          '业务数据只能通过 ui_port.h 取。画布尺寸/色深/LVGL 由工程配置决定。' +
          '改完调 render_ui 看图，再看 tree 查控件名和文字。',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      if (!params || typeof params.name !== 'string') {
        return isNotification ? null : rpcError(id, -32602, 'invalid params: tools/call requires a tool name');
      }
      const args = params.arguments ?? {};
      try {
        const out = await callTool(params.name, args, serverOptions);
        return reply(id, { content: out.content, isError: !!out.isError });
      } catch (e) {
        const detail = e && e.stack ? e.message : String(e);
        return reply(id, { content: [text(`internal error: ${detail}`)], isError: true });
      }
    }
    default:
      return isNotification ? null : rpcError(id, -32601, `method not found: ${method}`);
  }
}

export function startServer(serverOptions = {}) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Strictly serialize JSON-RPC requests so concurrent async tool calls
  // (e.g. render_ui with simCommand) never race on .lvglui/out or reply out of
  // order. On stdin EOF, drain all queued requests and flush stdout before exiting.
  let chain = Promise.resolve();

  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0);
  });

  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;

    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(s);
      } catch {
        process.stdout.write(`${JSON.stringify(rpcError(null, -32700, 'parse error'))}\n`);
        return;
      }

      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
        process.stdout.write(`${JSON.stringify(rpcError(msg?.id ?? null, -32600, 'invalid request'))}\n`);
        return;
      }

      if (msg.jsonrpc !== '2.0') {
        process.stdout.write(`${JSON.stringify(rpcError(msg.id ?? null, -32600, 'invalid request: jsonrpc must be 2.0'))}\n`);
        return;
      }

      try {
        const out = await handle(msg, serverOptions);
        if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
      } catch (e) {
        if (msg.id !== undefined) {
          process.stdout.write(`${JSON.stringify(rpcError(msg.id, -32603, String(e?.message ?? e)))}\n`);
        }
      }
    }).catch(() => {
      // Errors are converted to JSON-RPC error responses inside the handler.
    });
  });

  rl.on('close', () => {
    chain.finally(() => {
      process.exitCode = 0;
      if (process.stdout.writableEnded || process.stdout.destroyed) {
        process.exit(0);
      }
      process.stdout.end(() => {
        process.exit(0);
      });
    });
  });
  return rl;
}

export function main(argv = process.argv.slice(2)) {
  const parsed = parseServerArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`lvglui-mcp: ${parsed.error}\n用法见: node cli/lvglui-mcp.mjs --help\n`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  startServer({ project: parsed.project });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}