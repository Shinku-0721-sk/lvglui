# LVGL_preview (`LVGLUI`) 接手与维护指南

本文档面向接手本仓库进行后续维护与开发的开发者 / 本地 AI Agent，汇总项目架构、模块职责、核心不变量、常见踩坑点与测试验证流程。

---

## 1. 项目概览与当前状态

- **项目名称 / 版本**：`LVGLUI` v1.6.0（`package.json` 标记 `private: true`，协议 `AGPL-3.0-or-later`）
- **运行平台与前提**：Windows 10/11、Linux、macOS；Node.js >= 22（纯 ESM，运行时第三方依赖仅 `lv_font_conv`）、C 编译器（Windows 自动按 `MinGW-w64 GCC → Clang → zig cc → MSVC` 探测，提供 `lvglui setup` 一键下载校验安装绿色 WinLibs MinGW-w64 GCC；Linux/macOS 自动探测宿主 `gcc`/`clang`/`cc`/`zig`）+ CMake + Ninja。原生 Win32 预览窗（`preview.exe` + `ui.dll`）仅限 Windows，Linux/macOS 支持完整无头渲染/手势断言/MCP 与 `lvglui serve` 浏览器热预览。
- **CI 矩阵**：`.github/workflows/ci.yml` 覆盖三端（`windows-latest` / `ubuntu-latest` / `macos-latest`）单测与 `npm pack --dry-run`，以及三端无头真编译集成测试（POSIX 自动跳过 Win32 `ui.dll`/`preview.exe` 专用子用例）。
- **目标对象**：已有的 **ESP-IDF 5.x / 6.x + LVGL 9.x（16-bit RGB565）** 工程
- **核心理念**：把被测工程的同一份 UI C 源码与同一份 LVGL 源码在 PC 上编译为原生程序：
  - `shot.exe`：无头确定性渲染（固定 33 ms 虚拟帧步进），输出 `shot.png`、`tree.json`、`meta.json`（含 LVGL 堆统计、裁剪告警、可选多页总览与点击/手势序列产物）。
  - `preview.exe` + `ui.dll`：Win32 实时预览窗口，监听源码保存后异步重编并热重载 `ui.dll`（约 1 秒刷新，编译失败保留旧画面）。
  - 对外接口：CLI（`cli/lvglui.mjs`）、通用标准 MCP stdio Server（`cli/lvglui-mcp.mjs`，`bin` 名 `lvglui-mcp`）、通用 AI Skill（`skills/lvglui/SKILL.md`）以及可选的 DeepSeek Harness 薄适配层（`dsh/`）。
- **当前仓库状态**（已合入至 M30，版本 v1.6.0）：
  - **M29 + M30 发版（v1.6.0）摘要**：无头 `render` 双向闭环仿真——`host/ui_mock.{h,c}` 新增 C11 固定容量（1024）出站指令环形队列与 4 个对称 `ui_port` 发指令接口（`ui_mock_emit_int`/`ui_mock_emit_double`/`ui_mock_emit_bool`/`ui_mock_emit_str`），`shot.exe --sim-live` 纯 C11 实时锁步模式（`init` 延迟 `ui_attach`、`t==T` 边界严格同构、分段手势状态机与前导换行协议隔离），Node 居中桥接自动烘焙至 M19 剧本支持 100% 脱机 `replay --verify` 与 Fast Skip，`meta.sim` 输出 `mode`/`emittedEvents`/`emittedCount`/`emittedDropped`/`emittedTopics`；`preview.exe` 实时预览窗双向闭环仿真——`host/ui.def` 新增 `ui_sim_apply_live_json`（原子预检）与 `ui_mock_emit_drain_json`（安全截断）两个跨 DLL 字符串边界导出（共 29 导出），独立后台桥接 `core/preview-sim-bridge.mjs`（支持主动 `for`/`at` 背压与被动 `runTick`、世代号 `gen` + 抢占式 `restart` 与三向防僵尸清理），`preview.exe --sim-live` 通过异步 Win32 读线程把鼠标点击/拖拽实时反馈给物理脚本，支持 `Ctrl+R` 热重启脚本与 `Ctrl+P`/`.`/`[`/`]`/`L` 全套播控防连发；双端薄 SDK 100% 向后兼容升级——`wait(ms)` 保持返回 `bool`，新增深拷贝 `last_events()`/`poll_events()`（Python）与 `lastEvents()`/`pollEvents()`（Node），`run_tick`/`runTick` 统一零歧义 `(t, dt, events)` 回调；CLI/MCP 补齐 `preview --seed` 透传校验与 `[sim-emit]` 摘要，`examples/demo-sensor/` 接入 `@btn_auto` 真实双向闭环示例。v1.6.0 同步升版 `package.json`/`package-lock.json`/`dsh/package.json` 并完成 `npm test`（550/550）、`npm pack --dry-run`（107 文件）与 Gitee/GitHub 双端推送。
  - **M27 盲审热修 + M28 发版（v1.5.1）摘要**：修复 19 项 M27 盲审问题——`setup` 归档列表 `maxBuffer` 提升至 64 MiB 且空列表/异常格式 fail-closed 拒绝解压；`init` 改用独占创建 `writeExclusiveTracked` 仅在确认创建新文件后登记回滚防误删；`lvglcache` 并发驱逐时平滑返回 miss 降级；`build.cmd` 回退透传完整 `env`；`font` FreeType 拦截含 `%`/引号/换行的字体名；`ui_mock` 容量 256 覆盖表截断标记 `truncated`/`truncatedSets` 与满队丢弃主题记账（`render` 输出 `[sim-truncated]` 且 `--strict-sim` 不对截断表误报）；`ui_sim` 操作上限与 `ev.t <= durationMs` 在 C 宿主与 Node 端统一校验；`preview` 热重载清队列并重新加载 mock、清理 sim trace 前做 PID 存活探测；`sim` 拒绝未知顶层字段并增加 1 MiB 单行 / 16 MiB 累积体积分帧上限，Windows Python 注入 `PYTHONUTF8`/`PYTHONIOENCODING`；Python/Node 薄 SDK 拒绝 `NaN`/`Infinity` 并校验写入失败；MCP stdio 捕获 `EPIPE`、EOF 排空并 flush stdout、严格校验字符串参数；三端 CI 显式 `permissions: contents: read` 并统一 `actions/setup-python@v5`（Python 3.12）。v1.5.1 同步升版 `package.json`/`package-lock.json`/`dsh/package.json` 并完成 `npm test`（541/541）、`npm pack --dry-run` 与 Gitee/GitHub 双端推送。
  - **M24–M26 摘要（v1.5.0）**：新增虚拟时钟独立传感器模拟进程（`lvglui-sim-v1`，`core/sim.mjs` + 共享纯 C11 回放器 `host/ui_sim.{h,c}`，支持主动 `for` 循环 `set`/`push`/`wait`/`at` 与被动 `tick` 回调、`shell: false` 防注入、最高 `1 ms` 事件对齐精度、`--tick-ms 1..33`）；`host/ui_mock.{h,c}` 在全部状态键值 `ui_mock_get_*` 之上新增固定容量 1024 的零堆碎片环形消息队列（`ui_mock_pop_msg`/`ui_mock_pop_msg_by_topic`/`ui_mock_msg_count`/`ui_mock_msg_dropped`）与键值增量 upsert/`ui_mock_merge_file`；`--sim` 毫秒事件流自动烘焙进 `lvglui-scene-v1` 剧本，`replay --verify` 与分叉全程脱机零外挂失步，热路径保持 Fast Skip（`buildMs === 0`）；`host/ui.def` 扩至 23 导出，`preview --sim` 与 MCP `preview_ui` 支持实时虚拟时钟推进、标题栏进度显示、热重载联动与 6 组无冲突播控热键（`Ctrl+P`/`Ctrl+R`/`Ctrl+.`/`Ctrl+[`/`]`/`Ctrl+L`）；内置零安装薄 SDK `sdk/python/lvglui_sim.py` 与 `sdk/node/lvglui_sim.mjs`（自动注入 `PYTHONPATH`/`PYTHONDONTWRITEBYTECODE=1`/`LVGLUI_SDK_DIR`/`LVGLUI_SDK_NODE`/`LVGLUI_SDK_NODE_URL`），`host/ui_mock.c` 新增运行时真实变量/主题覆盖追踪并输出 `missingKeys`/`missingTopics`/`unusedKeys`/`unusedTopics`，`--strict-sim`/MCP `strictSim` 对 `missing` 严格报错、对 `unused` 仅警告；`examples/demo-sensor/` 补全 `ui_port` 双组件动态刷新与 `sim_sensor.py`/`sim_sensor.mjs` 示例；文档与展示名统一大写为 `LVGLUI`（npm 包名、CLI 命令与文件名保持小写兼容）；MCP stdio 服务升级严格异步串行与 EOF 排空保护。
  - **M22 安全审计 + M23a–c 清雷（v1.4.1）摘要**：修复 33 项审计问题——`fontAdd` FreeType 同文件重跑保护与 `removeConfiguredFontFile` 软链接逃逸防护；`vcvars` v2 最小纯净环境增量缓存（防凭据落盘、不覆盖调用方 `CFLAGS`/`PATH`、`Path` 大小写不敏感）；`init`/`scene`/`setup` 全路径 `lstatSync`/`realpathSync` 与归档链接拦截；`replayScene --verify` 失败禁止自覆盖黄金基线；POSIX `stopPreview` 增加 `pid > 0` 保护；CLI 布尔 flag `=value` 拒绝与子命令 flag 白名单、MCP 严格布尔/Schema 边界；`tree` 隐藏子树 `[clip]`、背景图 `[overlap]`、祖先裁剪 `[round-clip]` 与 `render` 末尾匹配防 UI `printf` 劫持；`kconfig`/`font`/`display`/`cscan`/`pages`/`doctor` 扫描修复；`png_write`/`ui_entry`/`preview_main` 宿主 C 修复；`buildlock` 令牌校验与原子 `renameSync` 回收陈旧锁；文档与示例同步。
  - **M19a（场景剧本存档与确定性重放）**：新增 `core/scene.mjs`（schema `lvglui-scene-v1`）、`host/shot_main.c` 支持 `--seed <uint32>`、精确 LVGL 虚拟时钟 `virtualTimeMs`（`ui_tick_get()` 仅无头链接，保持 `ui.def` 17/17 导出不变）与时间轴动态 `mock:<path>` / `mock_clear`；CLI 新增 `replay` / `scenes` 与 `render --seed / --save / --save-on-fail / --expect`；MCP 新增第 8 个工具 `replay_scene` 并扩展 `render_ui`；动态 Mock 临时文件隔离在 OS 临时目录，热路径 Fast Skip 保持 `buildMs === 0`。
  - 主分支已支持 **ESP-IDF 5.x（≥ 5.0）与 6.x**、**GCC / Clang / `zig cc` / MSVC** 四种编译器后端（默认 `auto` 自动探测，环境变量优先于 `lvglui.json` 配置）以及 **Windows / Linux / macOS** 跨平台无头编译、渲染、手势断言与 MCP；公共 CI 在 `windows-latest` / `ubuntu-latest` / `macos-latest` 三端跑通全量单测与 `npm pack --dry-run`，并在三端运行真实无头编译集成测试（POSIX 自动跳过 Win32 `ui.dll`/`preview.exe` 专用子用例）。
  - **M16（v1.3.0）摘要**：ESP-IDF 5.x/6.x 双代兼容；多工具链解耦（MinGW-w64 GCC / Clang / `zig cc` / MSVC 兜底，GCC 与 MSVC 像素零差）；Windows 一键 `lvglui setup`（固定版本 + SHA-256 校验 + Zip Slip 防护与静默解压，自动命中内置 `cmake`/`ninja`）；Linux/macOS 跨平台无头支持与三端 GitHub Actions CI；Win32 预览窗鼠标左键点击/长按/拖拽、高 DPI 与多屏适配、非 MSVC 轻量 `build-ui.cmd` 热重载与滚轮/横滚修复；AI 视觉与布局静态诊断（`low-contrast` / `overlap` / `tiny-target` / `duplicate-name`）；圆屏表圈遮罩与 `round-clip` 越界诊断、物理按键/旋钮编码器模拟；`ui_port` 零重编运行时场景假数据注入；中英 README 重写与发版前盲审安全/契约加固。
  - 较早里程碑：M11a 完成 `preview` 实时鼠标/切屏、`ui.dll` 过期检测、工具链优先级与缓存/构建锁加固；M11b 完成 MCP 契约严格校验、`doctor` 对齐 CLI、链接诊断补齐及词法/字体/复杂工程边界清雷。
  - 本地可能存在历史 `.claude/worktrees/` 及未跟踪的 `.dsh/`，改动前先确认所在 worktree 与 `git status`。

---

## 2. 整体架构与数据流

```text
CLI (cli/lvglui.mjs) / MCP Server (cli/lvglui-mcp.mjs, bin lvglui-mcp) / optional DSH adapter (dsh/)
                                │
                                ▼
            唯一上下文组合缝：core/context.mjs (loadContext)
     ┌──────────────┬──────────────┬──────────────┬──────────────┐
     ▼              ▼              ▼              ▼              ▼
  discover.mjs   config.mjs     idf.mjs       lvgl.mjs      display.mjs / pages.mjs
  (工程/UI/入口) (lvglui.json) (IDF 5.x/6.x) (LVGL 9.x)    (分辨率/RGB565/多页契约)
                                │
                                ▼
  工具链与构建：toolchain.mjs → kconfig.mjs (sdkconfig→lv_conf.h)
              → build.mjs (lvglui.cmake + build.cmd) + lvconf.mjs (冷启动 lv_conf.h) + buildlock.mjs (.build-lock)
                                │
                                ▼
  CMakeLists.txt + host/ (GCC / Clang / Zig / MSVC + Ninja) ──► 被测工程/.lvglui/build/
     ├── ui_obj      (host/ui_entry.c + 被测工程 uiDir/*.c)
     ├── ui.dll      (ui_obj + lvgl + host/ui.def)
     ├── preview.exe (host/preview_main.c，不含任何 LVGL 代码)
     └── shot.exe    (ui_obj + host/shot_main.c + host/png_write.c + lvgl)
                                │
                                ▼
  渲染与发布：render.mjs → taps.mjs / gestures.mjs / tree.mjs / png.mjs / sheet.mjs → publish.mjs
              ──► 被测工程/.lvglui/out/ (shot.png, tree.json, meta.json, taps/*)
```

---

## 3. 目录与模块职责速查

### 3.1 入口与集成层

| 文件/目录 | 职责 |
| --- | --- |
| `cli/lvglui.mjs` | CLI 入口。只做参数解析（`parseArgs`，拒绝布尔 flag 的 `=value` 写法，并按子命令 flag 白名单拦截不适用选项如 `init`/`font --dry-run`、`watch --no-build`）、参数校验（`validationProblem`）、命令编排、退出码映射（`0` 成功 / `1` 构建渲染失败 / `2` 用法配置错误 / `3` 运行时 IO 错误）和文本/JSON 输出，**不复制核心逻辑**。包含 `render`/`build`/`watch`/`serve`/`preview`/`init`/`new`/`doctor`/`setup`/`font *`/`dsh install`/`help`（其中 `watch`/`serve` 实现已抽离至 `cli/watch.mjs` 与 `cli/serve.mjs`，并保留原导出转发）。 |
| `core/platform.mjs` | 跨平台命名与目录辅助：`shotExeName`/`lvglLibName`/`cacheRootDir`/`defaultToolchainsDir`/`exeName`/`pathListSeparator`（Windows 保持 `%LOCALAPPDATA%\lvglui`，macOS `~/Library/Caches/lvglui`，Linux `$XDG_CACHE_HOME/lvglui` 或 `~/.cache/lvglui`）。 |
| `core/setup.mjs` | `lvglui setup`：Windows 一键下载官方固定版本 WinLibs MinGW-w64 GCC `.zip`（SHA-256 强校验 + `tar -tvf` 拦截链接条目 + 原生 `tar -xf` 静默解压 + 解压后递归链接扫描 + `bin/gcc.exe` 校验 + 原子落盘，支持 `--dry-run`/`--yes`/`--force`/`--url`/`--sha256`/`--dir` 与 `LVGLUI_SETUP_URL`/`LVGLUI_SETUP_SHA256` 镜像覆盖，非 TTY 无 `--yes` 直接拒绝）；Linux/macOS 检测工具链并输出包管理器安装指引。 |
| `cli/watch.mjs` | `lvglui watch` 命令与共用的 `extraWatchPaths` / `createProjectWatchers` 文件监听逻辑（防抖、watcher 错误容错、Windows 递归监听）。 |
| `cli/serve.mjs` | `lvglui serve` HTTP + SSE 实时预览服务（独立 HTML 页面、`/shot.png`、`/events`、`/state`、端口占用自动 +1、子进程树清理）。 |
| `cli/lvglui-mcp.mjs` | 通用标准 stdio 换行分隔 JSON-RPC 2.0 MCP Server（协议版本 `2025-06-18` / `2025-03-26` / `2024-11-05`），`package.json` 的 `bin` 暴露 `lvglui-mcp`（Windows 另有根目录 `lvglui-mcp.cmd`）。启动参数支持 `--project <dir>` / `--project=<dir>`、`--help`/`-h`；未知选项写 stderr 并退出 2，stdout 严格只输出 JSON-RPC。暴露 8 个工具：`detect_project`、`init_ui`、`render_ui`、`replay_scene`、`build_ui`、`doctor`、`font`、`preview_ui`。`callTool` 对未知参数做白名单拒绝，校验 `width`/`height` 范围（`DISPLAY_MIN..DISPLAY_MAX`），拒绝 `allPages && expect` 以及 `render_ui` 的 `allPages + page` 冲突，对 `preview_ui` 等布尔参数做严格布尔校验，并收紧 Schema 整数边界（`enc` 步数与 `wait` 时长非零等）；`doctor` 不因未 `init` 短路且缺工具链必报 `ok: false`。默认工程目录优先级：单次调用 `project` 参数 → 启动参数 `--project` → 环境变量 `LVGLUI_PROJECT` → Server cwd。 |
| `skills/lvglui/SKILL.md` | 通用 AI Skill 唯一真源（含 frontmatter），工具名不写死客户端前缀；指导任意 MCP 客户端按“探测 → 编写 → 渲染 → 看图/树/内存 → 修正”的视觉验收闭环工作，并覆盖手势、字体、多页与工程边界。 |
| `dsh/` | 可选 DeepSeek Harness 薄适配层：`lib/index.js` 直接读取顶层 `skills/lvglui/SKILL.md` 注册 skill（不再保存副本）；`cordis.patch.template.yml` 由 `dsh install` 渲染为被 `.gitignore` 忽略的 `cordis.patch.yml`，拉起同一个 `cli/lvglui-mcp.mjs`。 |
| `ui-template/` & `ui-port-template/` | `init` 注入的双组件骨架：`components/app_ui`（含 `ui.h`、`ui_pages.h`、`ui_theme.*`、`ui_port_stub.c`、`pages/home.*`）和独立的 `components/ui_port`（`ui_port.h` + `ui_port_impl.c`）。 |
| `examples/demo-sensor/` | 240×320 环境监测面板示例 UI，含 `ui_port` 双组件动态刷新与 `sim_sensor.py`/`sim_sensor.mjs` 模拟进程示例。 |
| `sdk/` | 零安装薄 SDK：`sdk/python/lvglui_sim.py` 与 `sdk/node/lvglui_sim.mjs`，自动注入 `PYTHONPATH`、`PYTHONDONTWRITEBYTECODE=1`、`LVGLUI_SDK_DIR`、`LVGLUI_SDK_NODE`/`LVGLUI_SDK_NODE_URL`；支持双向闭环出站事件（`wait(ms)` 保持返回 `bool`，Python 新增深拷贝 `last_events()`/`poll_events()`，Node 新增 `lastEvents()`/`pollEvents()`，`run_tick`/`runTick` 统一 `(t, dt, events)` 回调）。 |

### 3.2 核心层 (`core/*.mjs`)

| 分组 | 模块 | 关键职责与注意点 |
| --- | --- | --- |
| **上下文与发现** | `context.mjs` | `loadContext()`：只读组合缝，串联工程发现、配置校验、IDF/LVGL/分辨率/多页检测与路径派生。**故意不探测 C 编译器工具链**，保证无编译环境也能运行配置/发现类逻辑。 |
| | `config.mjs` | `lvglui.json`（`schema: 1`）读写与规范化。校验 `display`（16..2048，色深仅 16）、`uiDir`/`build.dir`/`font.file` 不得逃逸工程根。 |
| | `discover.mjs` | 向上查找工程根（`lvglui.json` 或 `CMakeLists.txt` 含 `project()` + `sdkconfig`/`main/`），**自动跳过 `toolRoot` 及其子目录**。探测 UI 目录与入口函数（配置 → `lv_screen_load(...)` 调用点 → 非 `static` 的 `lv_obj_t *fn(...)` 定义，排除前向声明）。 |
| | `idf.mjs` | ESP-IDF 5.x / 6.x 发现，顺序：`config.idfPath` → `build/project_description.json` → `.vscode/settings.json`（支持 JSONC 去注释与尾逗号、`idf.currentSetup` / `idf.espIdfPathWin` / `idf.espIdfPath`）→ `env.IDF_PATH`。支持直接目录与 `<dir>/esp-idf` 布局；按 `esp_idf_version.h` → `tools/cmake/version.cmake` → `version.txt` 解析版本并校验主版本为 5 或 6。 |
| | `lvgl.mjs` | LVGL 9.x 发现，顺序：`config.lvglDir` → `managed_components/lvgl__lvgl` → `components/lvgl` → 工程根深度 4 遍历。兼容 9.6 根目录弃用 shim 头，跳过无定义的 shim 读取真实版本头。 |
| | `display.mjs` | 纯函数解析宽高与色深。优先级：`cli > config.display > sdkconfig > sourceText`。**绝不默认 240×320**；色深只接受 16-bit RGB565。 |
| | `pages.mjs` | 基于 `cscan.mjs` 的 `scanCFunctionDefinitions` 检测可选多页契约（`ui_page_count` / `ui_page_name` / `ui_page_show`，兼容无 `void`、多行签名与注释，排除 `static`），只实现部分时直接报错；源码经 `readText` 读取以兼容 GBK 编码；提供安全文件名生成（`pageFileStems`）。 |
| **配置与构建** | `kconfig.mjs` | `sdkconfig` → `lv_conf.h` 翻译器。以 `lv_conf_template.h` 为白名单过滤，过滤 `BUILD_ONLY`、`DEPRECATED`（`LV_COLOR_DEPTH`）与空字符串宏（修复水平空白吞行与空值/BOM 处理）；通过 `writeIfChanged` 避免无变化写盘触发全量重编。 |
| | `toolchain.mjs` | 发现 C 编译器后端（`auto`: `gcc → clang → zig → msvc`，支持绿色 `w64devkit` / MSYS2 / LLVM-MinGW / Zig / `vcvars64.bat`）、`cmake.exe`、`ninja.exe`。单项顺序：环境变量（`LVGLUI_TOOLCHAIN`/`LVGLUI_CC`/`LVGLUI_VCVARS`/`LVGLUI_CMAKE`/`LVGLUI_NINJA`）→ 显式配置 → 自动发现（`%LOCALAPPDATA%\lvglui\toolchains\`、常见安装目录、`VCINSTALLDIR`/`vswhere.exe`/`where.exe`/ESP-IDF tools）。显式路径失效时不静默回退；老配置仅设 `build.vcvars` / `LVGLUI_VCVARS` 时默认走 `msvc`。探测结果缓存到进程内 Map 与用户级磁盘缓存（`LVGLUI_CACHE_DIR` / `LVGLUI_NO_CACHE=1`），命中前用 `fs.existsSync` 复验。 |
| | `envcache.mjs` | 用户级缓存目录与 `vcvars64.bat` 环境快照缓存（键含 vcvars 路径/size/mtime、平台架构与 `VSLANG`；命中前校验 `PATH`/`INCLUDE`/`LIB` 非空且 PATH 上能找到 `cl.exe`）；v2 改为基于最小纯净基线的增量缓存（仅保存白名单新增变量，防凭据落盘，合并时不覆盖调用方 `CFLAGS`/`PATH`，`Path` 大小写不敏感校验与去重）；`LVGLUI_CACHE_DIR` / `LVGLUI_NO_CACHE=1` 控制隔离与禁用。 |
| | `buildstamp.mjs` | `.configure-stamp.json`（跳过冗余 `cmake configure`）与 `.build-stamp.json`（保守 Fast Skip 指纹：UI `.c/.h`、`ui_port.h`、`lv_conf.h` 内容、`lvglui.cmake` 内容、`lvglui.json`/`sdkconfig`、工具源码、LVGL 路径与 `src`/`include`、可选 `LVGLUI_PREBUILT_LVGL` 路径/stat、工具链与 `CMAKE_BUILD_TYPE`；任何缺失/变更/mtime ≥ 上次构建开始时间一律回退完整构建）。导出 `walkFiles` / `hashFileList` 供 `lvglcache.mjs` 复用（热路径 Fast Skip 仍保持轻量 `mtimeMs` 检查）。 |
| | `lvglcache.mjs` | 跨工程共享预编译 LVGL 静态库缓存（`lvgl.lib` / `liblvgl.a`，零三方依赖，位于 `<cacheDir>/lvgl-lib/`）。键为强 `sha256`（协议版本 `lvgl-lib-cache-v2` + 配方版本 `3` + 编译器类型与版本/路径 + LVGL 源码内容 SHA-256 指纹 + `lv_conf.h` 内容哈希 + `x64`/`Release`/`CFLAGS` + FreeType 开关与头文件指纹 + `CMakeLists.txt` LVGL 目标摘要）。写入与 LRU 淘汰复用 `.build-lock`，原子发布（先写临时文件、核验哈希再 rename `manifest.json`），命中严格重算 SHA-256，损坏自动删条并返回 miss。默认上限 4 份 / 160 MB（`LVGLUI_LVGL_CACHE_MAX_ENTRIES` 可覆盖，`LVGLUI_NO_CACHE=1` 禁用读写）。 |
| | `hostsources.mjs` | 工具侧 host 源码清单（`LAUNCHER_SOURCES`，含 `host/ui_mock.h` 与 `host/ui_mock.c`），供 `preview.mjs` 启动器过期检测与 `buildstamp.mjs` 指纹共用，避免循环依赖。 |
| | `mock.mjs` | 零依赖运行时假数据解析与校验（`parseMockPairs`/`validateMockObject`/`loadMockFile`/`resolveMockData`）：最多 128 项、键名 `[A-Za-z0-9_.-]{1,64}`、仅允许 `string`/`number`/`boolean`、字符串 `<= 255` UTF-8 字节。 |
| | `scene.mjs` | 零依赖场景剧本引擎（schema `lvglui-scene-v1`）：源码/配置内容指纹 `computeSceneFingerprint`/`diffSceneFingerprints`（`toolchain` 仅作信息字段不误报源码变更）、安全路径解析 `resolveScenePath`（全路径 `lstatSync`/`realpathSync` 防软链接/NTFS junction 逃逸）、原子存取 `saveScene`/`loadScene`/`listScenes`、时间轴动态 `mock:`/`mock-replace:`/`mock_clear` 规范化与物化（临时文件只写 OS tmpdir）、确定性重放/截断/分叉编排 `replayScene`（`--verify` 失败时禁止自覆盖黄金基线）。 |
| | `sim.mjs` | 零依赖虚拟时钟模拟进程编排（schema `lvglui-sim-v1`）：以 `shell: false` 启动任意语言独立传感器模拟进程防注入（支持主动 `for` 循环 `set`/`push`/`wait`/`at` 与被动 `tick` 回调）、最高 `1 ms` 事件对齐精度、`--tick-ms 1..33`，将 `--sim` 毫秒事件流自动烘焙进 `lvglui-scene-v1` 剧本，并输出运行时覆盖诊断（`missingKeys`/`missingTopics`/`unusedKeys`/`unusedTopics`）与 `--strict-sim` 判定；M29 起支持 `shot.exe --sim-live` 双向闭环锁步桥接（出站 `emit` 事件自动烘焙进剧本，支持脱机 `replay --verify`）。 |
| | `build.mjs` | 生成 `lvglui.cmake` 与 `build.cmd`，检测并清理过期 CMakeCache（`clearStaleCmakeCache`，含 `LVGLUI_PREBUILT_LVGL` 与 `CMAKE_BUILD_TYPE`）；获取构建锁并确保 `lv_conf.h` 后优先用缓存的 vcvars 环境快照直调 `cmake`/`ninja`（冷构建或缓存失效时查 `lvglcache`：命中走 `LVGLUI_PREBUILT_LVGL` 极速链接，失败自动淘汰条目并置空回退源码重编一次，未命中编成功后发布 `lvgl.lib`；已就绪热工程保留本地 `lvgl.lib` 增量构建不重配）；并在 `.configure-stamp.json` 匹配时跳过 `cmake configure`；写 UTF-8 `build.log` 与 `.build-stamp.json`。 |
| | `lvconf.mjs` | 冷启动 `lv_conf.h` 准备与复用辅助模块（由 `build.mjs` / `render.mjs` 共用），确保无缓存首次构建也能生成与固件一致的预览配置。 |
| | `cscan.mjs` | 零依赖轻量 C/CMake 词法扫描模块：兼容开头 UTF-8 BOM（替为空格保持 1:1 偏移对齐），基于状态机剥离注释与可选字符串（保留 `\r`/`\n`）并剥离 `#if 0` 块，提供 `#include` 扫描、排除控制流关键字的 C 函数定义/声明扫描、`findFunctionBody` 与 `findCMakeKeyword`，供 `doctor`/`pages`/`discover`/`font` 共用。 |
| | `buildlock.mjs` | 基于原子 `mkdir` 的跨进程目录锁 `<buildDir>/.build-lock` + `owner.json`（记录 pid/purpose/startedAt/token）；释放前校验 owner 令牌，陈旧锁经原子 `renameSync` 移入唯一 graveyard 目录后再删除（消除 TOCTOU），死进程或超 10 分钟可回收，孤儿空锁目录给予 5 秒宽限期。 |
| | `diagnostics.mjs` | 解析 MSVC/GCC/Clang/Zig 编译与链接错误（含 `LNK2019`、MinGW `ld.exe` `:file.c:` `undefined reference`、`lld-link`/`ld.lld` `undefined symbol`/`duplicate symbol`、`multiple definition` 及 `'lv_...' undeclared`），归一化相对路径并附带中文修复建议。 |
| | `fsutil.mjs` | UTF-8 读取（无效序列自动回退 GBK）、原子临时文件 `writeIfChanged`、`sha256File`。 |
| **渲染与产物** | `render.mjs` | 编排完整无头渲染：工具链 → `lv_conf.h` → `buildHost` → `shot.exe` → PNG 编码 → 控件树压缩与 `[clip]` 裁剪检查 → LVGL 堆解析与预算判定 → `publishBundle` 发布。支持单页、多页总览（`--all-pages`）、滚动（`--scroll`）、点击序列（`--tap`）与 5 种高层手势（`--gesture`：`tap`/`longpress`/`swipe`/`drag`/`wait`，含运行时 `@name` 跨页目标）；读取私有 scratch 中的 Step 0 初始基线并调用 `stepdiff.mjs` 生成 `meta.interaction.stepDiffs`。纯 tap 序列继续走 `--tap`/`--tap-out` 老协议，含任一新手势或 `@name` 目标改走 `--gesture`/`--gesture-out`，产物仍在 `taps/step-N.*`。 |
| | `publish.mjs` | 产物一次性可恢复发布：校验受管目录与目标非 symlink/junction（`lstat`），先备份旧文件再 rename 新文件，`meta.json` 最后落盘；中途失败逆序回滚并保留未恢复项的备份。 |
| | `taps.mjs` | 校验并规范化点击序列（`FRAME_MS=33`，最多 `MAX_TAPS=32` 步，总等待 ≤ `330000 ms`，坐标在屏幕范围内）。 |
| | `gestures.mjs` | 5 种高层手势解析/规范化/预算校验（`FRAME_MS=33`、`MAX_STEPS=32`、`MAX_TOTAL_MS=330000`；`longpress` 默认 600 ms、`swipe` 默认 200 ms、`drag` 默认 330 ms + 132 ms settle、`wait` 必填 >0），支持像素与 `@name`（`dir`/`percent`）目标，`parseGesture` / `normalizeGestures` / `shotGestureArg` / `stepDurationMs`。 |
| | `stepdiff.mjs` | 零依赖纯函数模块：`diffTrees`（优先唯一 `@name` 匹配，自动折叠整页切换为 `screenChanged: true` + `visibleTargets`，同屏输出 `text`/`checked`/`value`/`scrollX`/`scrollY`/`hidden`/`exists` 变化并限 30 条）、`buildStepDiffs`（含 Step 1 相对 Step 0 基线的 `shaChanged` 与状态变化）、`validateExpectations` / `evaluateExpectations`（最多 64 条内置断言，`hidden` 继承祖先状态，静态帧拒绝 `shaChanged`，失败结构化返回 `expected`/`actual`）。 |
| | `tree.mjs` | 控件树读取、面向 Agent 的裁剪压缩（`compactTree`，默认上限 200 节点 / 64 字符文本，保留可滚动控件的 `scrollX`/`scrollY` 与可选 `clickable`，不向精简输出暴露 `textColor`/`bgColor`）、精简交互视图（`buildInteractiveTree`）、名称收集（`collectNames`）、几何裁剪告警（`clipWarnings`；跳过 `hidden` 子树）及 6 类完整静态诊断（`treeWarnings`：`[clip]`、`[low-contrast]`、`[overlap]`（排除全屏背景图）、`[tiny-target]`、`[duplicate-name]`、以及 `shape === 'round'` 时的 `[round-clip]`（遵循父容器裁剪区）；配合 `contrastRatio` 计算 WCAG 2.x 对比度）。 |
| | `png.mjs` / `sheet.mjs` | 零依赖 RGB565 → RGB888 PNG 编码器（与 `lv_color_to32()` 对齐）；多页 contact sheet 拼接器（≤4 页 2 列，否则 4 列，间距 8px，背景 `#101820`，最大宽度 2048）。 |
| **预览与工具** | `preview.mjs` | 构造 `preview.exe` 参数、检测工具侧 C 源码是否比已有 `preview.exe` 更新（自动重编）、以 `detached: true` 启动并记录 PID，支持 `stopPreview`（POSIX 仅对 `pid > 0` 终止，防误杀进程组）；支持 `--sim-live` 实时双向闭环预览与 `--seed` 透传。 |
| | `preview-sim-bridge.mjs` | 独立后台预览闭环桥接（M30）：对接 `preview.exe --sim-live`，支持主动 `for`/`at` 背压与被动 `runTick` 模拟脚本、世代号 `gen` + 抢占式 `restart` 与三向防僵尸清理。 |
| | `init.mjs` | 预检全部通过后再写入 `ui-template`、`ui-port-template` 和 `lvglui.json`，拒绝覆盖已有文件或穿越符号链接（全路径 `lstatSync` 拒绝软链接/NTFS junction）；已有 `components/ui_port/` 时原样保留（零字节修改，记入返回的 `skipped`）并继续生成缺失的 `app_ui`/`lvglui.json`；打印 `main` 接入片段。 |
| | `newpage.mjs` | 严格解析 `init` 模板的 `s_pages[]` 表和组件 `CMakeLists.txt`，生成 `include/pages/<name>.h` 与 `src/pages/<name>.c`；改前备份到 `.lvglui/backup/`，失败自动回滚。 |
| | `font.mjs` | 字体管理：`labels`（先剥离 C 注释再扫描 UI 字面量生成子集）、`common`（额外合并 `assets/fonts/common-gb2312-level1.txt` 3755 常用字）、`freetype`（复制 TTF 并生成 `ui_font_apply.c`）。`fontAdd` 先生成至临时目录，成功后再清理旧产物并落盘（FreeType 同文件重跑保护、全路径软链接逃逸校验、字符常量感知扫描）；`removeConfiguredFontFile` 拒绝经软链接逃逸工程根；通过 `/* lvglui:font:begin/end */` 标记安全修改 `ui_theme.c` 和 `CMakeLists.txt`（移除兼容单行多文件 `SRCS`）。 |
| | `doctor.mjs` | 只读全面自检：tool/project/idf/lvgl/display/uiDir/entry/srces/platformHeaders（含 `nvs` 平台头）/toolchain/uiPort（递归扫描整个 `components/ui_port/` 目录下的 `.c` 文件检测声明实现漂移）/writable/appendOnly/readonly（UI 写入边界）/font/objName。 |
| | `dsh.mjs` | 用当前仓库绝对路径替换 `dsh/cordis.patch.template.yml` 中的 `__TOOL_DIR__` 生成 `dsh/cordis.patch.yml`。 |

### 3.3 宿主 C 层 (`CMakeLists.txt` & `host/`)

- `CMakeLists.txt`：强制 C11；CMake 4 + Ninja 单配置生成器默认强制 `Release`（避免 Debug 的 `/RTC1` 与 `/O2` 冲突导致 MSVC D8016）；按 `LVGLUI_TOOLCHAIN_KIND`（`gcc|clang|zig|msvc`）配置编译器标志（MSVC 启用 `/utf-8`，GCC/Clang/Zig 静态链接兼容与 MinGW 运行时设置）。通过 `LVGLUI_*` 缓存变量接收被测工程路径、入口、尺寸、字体、多页、端口头目录；当 `LVGLUI_PREBUILT_LVGL` 指向存在的预编译静态库时切换为 `STATIC IMPORTED` 目标并挂上等价的 `INTERFACE_*` 头路径、宏与 FreeType 依赖。
- `host/ui_host.h` & `host/ui.def`：定义 `preview.exe` 与 `ui.dll` 的 29 个导出 C ABI 符号（`ui_attach`/`ui_tick`/`ui_pixels`/`ui_detach`/`ui_page_*`/`ui_scroll`/`ui_wheel`/`ui_pointer_event`/`ui_key_event`/`ui_encoder_event`/`ui_mem_info`/`ui_mock_load_file`/`ui_mock_clear`、4 个对称出站发指令接口 `ui_mock_emit_int`/`ui_mock_emit_double`/`ui_mock_emit_bool`/`ui_mock_emit_str`，以及实时仿真所需的 `ui_sim_load_file`/`ui_sim_clear`/`ui_sim_reset`/`ui_sim_step_to`/`ui_sim_get_info`/`ui_sim_set_tick_ms`/`ui_sim_apply_live_json`/`ui_mock_emit_drain_json`）。注意 **`ui_tap`/`ui_longpress`/`ui_swipe`/`ui_wait`/`ui_key`/`ui_encoder_turn`/`ui_encoder_press` 仅链接进 `shot.exe`，不导出到 `ui.def`**。
- `host/ui_mock.h` & `host/ui_mock.c`：纯 C11 零依赖运行时 KV 注入表（最多 128 项，键 ≤ 64 字节，字符串 ≤ 256 字节，使用 `lvglui_fopen_utf8` 支持中文路径），提供 `ui_mock_load_file`/`ui_mock_clear`、键值增量 upsert/`ui_mock_merge_file`、面向 `ui_port_stub.c` 的 `lvglui_mock_has`/`lvglui_mock_num`/`lvglui_mock_bool`/`lvglui_mock_str`，以及固定容量 1024 的零堆碎片环形消息队列（`ui_mock_pop_msg`/`ui_mock_pop_msg_by_topic`/`ui_mock_msg_count`/`ui_mock_msg_dropped`）、固定容量 1024 的出站指令环形队列（`ui_mock_emit_int`/`ui_mock_emit_double`/`ui_mock_emit_bool`/`ui_mock_emit_str`/`ui_mock_emit_drain_json`）和运行时真实变量/主题覆盖追踪；`ui_obj` 定义 `LVGLUI_HOST=1` 并包含 `host/`，真机固件零污染。
- `host/ui_sim.h` & `host/ui_sim.c`：共享纯 C11 虚拟时钟模拟事件回放器（schema `lvglui-sim-v1`），供 `shot.exe` 与 `ui.dll` 共用：解析毫秒事件流 `set`/`push`/`wait`/`at`，支持最高 `1 ms` 事件对齐精度与 `--tick-ms 1..33` 帧步进；M29/M30 起扩展实时锁步 `--sim-live` 会话与 `ui_sim_apply_live_json` 原子预检。
- `host/ui_entry.c`：
  - `ui_flush_cb` 必须立即调用 `lv_display_flush_ready(disp)`，否则 LVGL 单缓冲路径会在第二次刷新时卡死在 `wait_for_flushing()`。
  - 不硬编码主题，沿用 `lv_display_create()` 默认行为及工程自身的 `lv_display_set_theme()`。
  - `ui_goto_page()` 缓存每页根屏而不删除旧屏，避免页面内未随屏销毁的 `lv_timer` 触发悬空指针。
  - `ensure_pointer()` 惰性创建 `LV_INDEV_TYPE_POINTER`（`LV_INDEV_MODE_EVENT`），保证普通渲染与纯 `ui_wait` 不会多分配输入设备而改变 `ui_mem_info` 数值。
  - `ui_pointer_event(x,y,pressed)` 复用 `ensure_pointer()`、将坐标夹紧到 `[0,width-1] × [0,height-1]`，按下/抬起状态跳变时立即调用 `lv_indev_read(s_pointer)`（避免极快单击被同帧吞掉），持续拖拽/悬停坐标变化时同步读入并保留原生滚动惯性；`ui_attach()` 与 `ui_detach()` 均复位指针按下态与坐标。
  - `tick_advance(ms)` 按 33 ms 切块推进虚拟时钟，余数用最后一帧补齐；`ui_tap` 保持原有按下/抬起零耗时语义。
  - `ui_longpress(x,y,hold_ms)` 按住期间由 33 ms read timer 采样，余数 tick 在松手前补一次 `lv_indev_read` 以保证精确在 `hold_ms` 触发 `LV_EVENT_LONG_PRESSED`；`ui_swipe(...,duration_ms,settle_ms)` 线性插值、`settle_ms=132`（drag）在终点原地保持 4 帧消掉 `scroll_throw_vect` 惯性后再松手，`settle_ms=0`（swipe）保留速度；`ui_wait` 只推进时间、绝不创建指针；`ui_tap`/`ui_longpress`/`ui_swipe` 对活跃屏判空，避免空指针崩溃。
  - `ui_dump_tree()` 递归导出控件树 JSON（深度上限 16、节点上限 500、文本截断 256 字节且按 UTF-8 边界安全截断）；可滚动对象（`LV_OBJ_FLAG_SCROLLABLE`）额外导出整数 `scrollX`/`scrollY`；可见且非空、不透明度 `>= 128`、裁剪面积 `>= 2×2` 的 `lv_label` 额外导出 `textColor` 与从 RGB565 帧缓冲 `s_fb` 众数采样的 `bgColor`（供 `treeWarnings` 做 `[low-contrast]` 诊断）。
- `host/shot_main.c`：无头渲染驱动。支持 `--round` 在临时副本缓冲上应用圆形表圈遮罩（圆外 `#000000` + 1px `#3a3f47` 表圈环，不污染 `s_fb` 帧缓冲采样）；按 `--page` → `--scroll` → 预热 `--frames`（每帧 33 ms）→ 若存在手势/点击则先采集 Step 0 初始基线 `<scratch>/0.bin` + `0.json`（不落入 `out/taps/`，供 `stepDiffs` 计算 Step 1 diff）→ 按 argv 顺序回放 `--tap` 与 `--gesture`（同一 32 步 / 330000 ms 预算；`--tap`/`--gesture` 与 `--tap-out`/`--gesture-out` 配对校验，两者 out 互斥且不与 `--list-pages` 同用；每步输出 `<scratch>/<step>.bin` + `<step>.json`，命名手势另写 `<step>.coord`）→ 打印 `mem ...` → 导出最终树和原始 RGB565 帧（由 Node 端编码更小的 PNG）。`--gesture` 机器格式：`tap,x,y|@name,waitMs`、`longpress,x,y|@name,holdMs,waitMs`、`swipe,x1,y1,x2,y2|@name,dir,durationMs,waitMs`、`drag,x1,y1,x2,y2|@name,dir|pct%,durationMs,waitMs`、`wait,waitMs`、`key,name,waitMs`、`enc,+N|-N,waitMs`、`enc,press|longpress,holdMs,waitMs`。
- `host/preview_main.c`：纯 Win32 窗口壳（不含 LVGL）。特性：支持 `--round` 使用 Win32 GDI 在 `paint_rect` 内切椭圆外涂黑并画 1px `RGB(58,63,71)` 表圈环（随窗口缩放自适应）；可选 `GetProcAddress` 加载 `ui_key_event` / `ui_encoder_event`（缺符号静默降级），支持 `Enter`/`Tab`/`Shift+Tab`/`Backspace`/`Delete`/`Alt+方向键` 键盘与 `Shift+滚轮`/`Shift+左键` 旋钮编码器（不冲突现有 `Esc`/`Left`/`Right`/`1-9`/`Alt+左键`）；画布与绘制复用 `get_paint_rect()`/`client_to_lvgl()`（等比居中缩放、黑边不误点、按住拖拽出界夹紧跟踪）；左键支持点击/长按/拖拽滑块与列表、悬停更新与滚轮穿透；标题栏拖拽及右键/中键/`Alt+左键`拖拽移动窗口；`WM_CAPTURECHANGED`/`WM_KILLFOCUS`/`WM_CANCELMODE` 及热重载 `unload_ui()`/`load_ui()` 前自动发送释放事件防卡死（并修复 `reload_mock` 热循环、启动恢复以及编码器/键盘按键卡死）；位置与置顶状态保存在 `preview-window.txt`、`Ctrl+Alt+T` 切换置顶、支持多页键盘导航（`PgUp`/`PgDn`/`←`/`→`/`1-9`）、首次启动后台捕获 `vcvars64.bat` 环境生成 `build-fast.cmd` 加速后续重编、与 Node 端共用 `.build-lock` 目录锁。
- `host/path_utf8.c` & `host/path_utf8.h`：UTF-8 路径编解码与宽字符文件访问辅助模块（已纳入 `core/preview.mjs` 的 `LAUNCHER_SOURCES`）。
- `host/png_write.c` & `host/png_write.h`：零依赖 RGB565 → RGB888 PNG 编码器；`write_chunk` 校验块长度上限与缓冲区溢出，`png_write_rgb565` 校验宽高/乘法溢出并检查 `fclose()` 返回值。

---

## 4. 核心设计不变量与踩坑红线

后续改动代码时，请务必守住以下工程不变量（均有对应单测或集成测试保护）：

1. **绝不回退默认分辨率**：`display.mjs` 与 `init.mjs` 禁止默认 240×320；缺失宽高必须明确报错。
2. **保持 `lv_conf.h` 与固件零漂移且不触发多余重编**：
   - `kconfig.mjs` 翻译必须经过 `lv_conf_template.h` 白名单，防止把枚举值（如 `LV_OS_CUSTOM`）误当开关导致 `LV_USE_OS(0) == LV_OS_CUSTOM(0)`。
   - 任何写入 `lv_conf.h`、`lvglui.cmake`、`build.cmd` 的逻辑必须走 `writeIfChanged`，避免 mtime 变化引发 Ninja 重编数百个 LVGL 源文件。
3. **修改 `LVGLUI_*` CMake 参数时同步更新 `clearStaleCmakeCache`**：在 `core/build.mjs` 里新增 CMake 缓存参数时，必须同步加入 `CMakeEntries` 和 `clearStaleCmakeCache` 的比对列表，否则切换配置会残留旧缓存。
4. **维护跨进程构建锁一致性**：`core/buildlock.mjs` 与 `host/preview_main.c` 共用 `<buildDir>/.build-lock` 目录锁，不要擅自改锁名或绕过锁直接调用 CMake/Ninja。
5. **维护 `publishBundle` 的可恢复与防链接穿越语义**：`core/publish.mjs` 依赖 `lstat` 拒绝 symlink/junction，且 `meta.json` 必须作为 `final` 最后 rename。改动 `render.mjs` 产物时不要直接写死覆盖目标目录。
6. **双组件 `ui_port` 链接规则**：`ui_port_impl.c` 必须在独立的 `components/ui_port/` 组件中，由 `app_ui` 的 `REQUIRES` 依赖；绝不能放进 `main/`（静态库单遍扫描会导致链接期 `undefined reference`）。
7. **安全与破坏性操作边界**：
   - 仓库内永远不引入烧录/串口/eFuse/分区表能力。
   - `init` 不覆盖已有文件；已有 `components/ui_port/` 时只跳过该组件的脚手架、原样保留并在 `skipped` 中报告，`uiDir` 下的冲突文件仍必须拒绝；`new` 遇到非模板格式的 `ui_pages.c` 或 `CMakeLists.txt` 必须拒绝而不是猜着改。
   - `host/preview_main.c` 等宿主 C 文件变更后，记得检查 `core/preview.mjs` 中的 `LAUNCHER_SOURCES` 列表，确保旧工程能自动检测到宿主源码更新并重建 `preview.exe`。
8. **文档与 Skill 同步**：改动 CLI 选项、MCP 工具 schema、返回字段或行为边界时，需同步检查并更新：
   - `cli/lvglui.mjs`（`USAGE` / `VALUE_FLAGS` / `KNOWN_FLAGS` / `validationProblem`）
   - `cli/lvglui-mcp.mjs`（`TOOLS` schema、返回结构、启动参数与 `resolveProjectDir` 优先级）
   - `skills/lvglui/SKILL.md`（通用唯一真源；`dsh/lib/index.js` 复用，不再保留 `dsh/skills/` 副本）
   - `README.md` 与 `README.en.md`

---

## 5. 测试与 CI 验证流程

### 5.1 单元测试（快，无需 VS 与 LVGL）

```bash
npm test
```

执行 `test/unit/*.test.mjs`（共 43 个测试文件、550 个用例；最新基线 550/550 通过、0 fail 0 skip），覆盖 CLI 参数与子命令 flag 白名单、配置校验、发现逻辑、Kconfig 翻译与 `lv_conf.h` 冷启动准备、诊断解析、构建锁令牌与原子回收、可恢复发布、点击/手势规范化、控件树裁剪（含 `scrollX`/`scrollY` 与 `clickable`）、静态诊断（`low-contrast`/`overlap`/`tiny-target`/`duplicate-name`/`round-clip`）、`replayScene` 基线保护、`setup` 下载校验与归档链接拦截、`mock` 假数据解析、跨平台辅助、通用 MCP 启动参数/白名单与 Schema 校验/Skill/打包配置、DSH 薄适配、字体/页面脚手架等。

### 5.2 集成测试（真实编译与渲染，需 GCC/Clang/Zig/MSVC + CMake + Ninja + LVGL 9.6）

```bash
# 1. 下载并缓存 LVGL 9.6.0 到 test/.tmp/lvgl（幂等；也可用环境变量 LVGLUI_TEST_LVGL 指定已有路径）
npm run test:fixture:fetch

# 2. 串行运行全量集成测试（含编译、渲染、多页、点击回放、MCP、冷启动构建、生命周期夹具）
npm run test:integration

# 可选：强校验模式（与 CI 一致，缺前置条件时直接失败而非 skip）
# PowerShell: $env:LVGLUI_TEST_REQUIRE='1'; npm run test:integration

# 清理测试缓存与临时工作目录
npm run test:fixture:clean
```

- **集成基线与后端覆盖**：Windows 双后端（MinGW-w64 GCC + MSVC）共 41 个集成用例全绿（当前基线 41/41），且两后端渲染输出逐像素一致（同一 SHA-256）；Linux/macOS 自动跳过 Win32 `ui.dll`/`preview.exe` 专用子用例。
- 集成测试使用的提交夹具位于 `test/fixtures/basic`、`test/fixtures/gestures`（可滚动容器/滑块/长按按钮/方向手势区/延时定时器）与 `test/fixtures/lifecycle`。
- `test/integration/helpers/fixture.mjs` 的 `ensureFixture(name = 'basic')` 支持加载指定夹具，并把夹具和伪造的 ESP-IDF 6.1.0 复制到系统临时目录（默认 `basic` 为 `os.tmpdir()/lvglui-fixture-<hash>`，其他夹具带夹具名前缀）执行——这是因为 `core/discover.mjs` 会主动跳过工具仓库目录本身。

### 5.3 打包检查（CI 同款）

```bash
npm pack --dry-run
```

确保 `package.json` 的 `files` 白名单包含所有需要分发的目录与文件（包括 `README.en.md`、`skills/lvglui/SKILL.md` 与 `lvglui-mcp.cmd`，排除 `docs/superpowers/` 与 `docs/HANDOVER.md`，不再包含已迁出的 `dsh/skills`），且不含临时产物（如 `dsh/cordis.patch.yml`、`.lvglui/`、`test/.tmp/`）。

---

## 6. 后续开发与 2.0 演进参考

根据 `CHANGELOG.md` 与当前 1.6.0 架构，后续迭代可重点关注以下方向：

- **交互能力增强（2.0 方向）**：
  - （已完成：`ui_port` 运行时假数据注入 `--mock`/`--mock-file` 与预览窗 0ms 热切换；实时 `preview.exe` 鼠标左键点击/长按/拖拽滑块与列表交互；基于控件名 `@name` 的无头点击/手势定位；圆屏 `display.shape: "round"` 表圈遮罩与 `round-clip` 诊断；物理按键/旋钮编码器 `key:`/`enc:` 无头模拟与预览窗快捷交互。）
- **平台与渲染扩展**：
  - 支持除 16-bit RGB565 之外的色深配置。
  - Linux / macOS 原生桌面预览窗口壳（当前 Linux/macOS 已支持完整无头编译、渲染、手势断言、MCP 与 `lvglui serve` 浏览器热预览，Win32 `preview.exe` 仍仅限 Windows）。
- **日常维护建议**：
  - 新增 `core/` 能力时，尽量保持纯函数或可注入 `fs`/`run` 依赖（参考 `display.mjs`、`toolchain.mjs`、`publish.mjs`），方便在 `test/unit/` 里做确定性单测。
  - 修改 `host/shot_main.c` 或 `host/ui_entry.c` 的 stdout 机器可读协议（如 `mem ...`、`scroll ...`、尾部 `<w> <h> <repaints> <path>`）时，必须同步更新 `core/render.mjs` 中的解析正则与单测。
