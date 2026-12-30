# LVGLUI

[English](README.en.md) | 简体中文

LVGLUI 是一个在 PC 上编译和渲染 LVGL 9.x 界面的命令行工具，面向使用 ESP-IDF 5.x/6.x 的嵌入式工程。它使用工程里同一份 UI C 源码和同一份 LVGL 源码构建主机程序，不需要烧录固件或连接串口，就可以输出截图、控件树和 LVGL 堆统计，也可以在保存源码后自动重新编译并刷新预览。

Windows 10/11 支持完整功能：无头渲染、手势回放、MCP 服务、原生桌面实时预览窗口（`preview`）和浏览器预览（`serve`）。Linux 和 macOS 支持无头编译、渲染、手势回放、MCP 服务和浏览器预览；原生桌面预览窗口仅支持 Windows。当前仅支持 16-bit RGB565，不下载 LVGL 组件，也不生成显示或触摸 BSP。

## 安装与环境准备

需要准备：

- Node.js 22 或更高版本。
- C 编译器：Windows 按 `GCC → Clang → zig cc → MSVC` 顺序自动探测；Linux/macOS 使用系统的 `gcc` 或 `clang`。
- CMake 3.20 或更高版本、Ninja，以及一个已有的 ESP-IDF 5.x（>= 5.0）或 6.x 工程（界面基于 LVGL 9.x）。

Windows 可以用 `setup` 安装便携版 WinLibs MinGW-w64 GCC（压缩包内含 CMake 和 Ninja）。下载后会校验 SHA-256，并解压到 `%LOCALAPPDATA%\lvglui\toolchains\winlibs-gcc-16.2.0`：

```powershell
node cli/lvglui.mjs setup
node cli/lvglui.mjs setup --dry-run   # 只查看计划，不联网、不写盘
node cli/lvglui.mjs setup --yes       # 在非交互终端中确认下载并安装
```

也可以手动解压 [w64devkit](https://github.com/skeeto/w64devkit/releases) 到 `%LOCALAPPDATA%\lvglui\toolchains\w64devkit`，或使用 MSYS2、LLVM-MinGW/Clang、Zig、Visual Studio 2022（`vcvars64.bat`）。`setup` 还支持 `--url`、`--sha256`、`--dir`，以及 `LVGLUI_SETUP_URL`、`LVGLUI_SETUP_SHA256` 环境变量。

Linux 和 macOS 用系统包管理器安装工具；`node cli/lvglui.mjs setup` 会检查现有工具链，缺少工具时打印对应平台的安装命令：

```bash
# Ubuntu / Debian
sudo apt install build-essential cmake ninja-build
# macOS
xcode-select --install
brew install cmake ninja
```

使用 `font add` 生成自定义字体前，需要先在 LVGLUI 仓库根目录执行一次 `npm install`（安装 `lv_font_conv`）。其他命令不依赖 `node_modules`。

## 快速上手

```bash
# 1. 初始化：在现有工程里补齐 UI 组件和 lvglui.json（只新增文件，已有 components/ui_port/ 保持不变）
node cli/lvglui.mjs init --project D:/my_project --width 240 --height 320
# 2. 只读检查：工程、ESP-IDF、LVGL、工具链、显示配置和 ui_port 边界
node cli/lvglui.mjs doctor --project D:/my_project
# 3. 无头渲染：输出 .lvglui/out/shot.png、tree.json 和 meta.json
node cli/lvglui.mjs render --project D:/my_project
# 4. 实时预览窗口（仅 Windows）：保存 UI 源码后自动重新编译并刷新，编译失败时保留上一次成功的画面
node cli/lvglui.mjs preview --project D:/my_project
# 5. 浏览器预览（Windows / Linux / macOS）：默认监听 127.0.0.1:8765，端口被占用时自动加 1
node cli/lvglui.mjs serve --project D:/my_project
```

`init` 完成后会打印一段接入代码，需要手动粘到 `main` 中调用 UI 入口。如果 `lvglui.json` 或 `sdkconfig` 能确定分辨率，可以省略 `--width` 和 `--height`。`--project` 默认取 `LVGLUI_PROJECT` 环境变量或当前目录；`render` 是默认命令，可以不写命令名直接传参数。

常用命令：

| 命令 | 说明 |
| --- | --- |
| `setup` | 安装或检查 C 编译器、CMake、Ninja |
| `init` | 创建 UI 组件和 `lvglui.json`，保留已有的 `components/ui_port/` |
| `doctor` | 只读检查工程配置与工具链 |
| `render` | 编译并渲染当前界面，输出 PNG、控件树和元数据 |
| `replay` | 确定性重放、回溯（`--to-step`）或分叉（`--branch-gesture` / `--branch-mock`）场景剧本 |
| `scenes` | 列出工程 `.lvglui/scenes/` 下已保存的场景剧本 |
| `preview` | 打开原生实时预览窗口（仅 Windows） |
| `serve` | 启动 HTTP + SSE 浏览器预览 |
| `new <name>` | 在模板工程中新增页面并注册到页面表 |
| `font add` / `font status` / `font off` | 生成、检查或移除工程中文字体 |

另有 `build`（只编译主机构建目标）和 `watch`（监听源码变化并重新渲染）。

常用参数：

- `--all-pages`：渲染所有页面，并生成总览图 `shot-sheet.png`；多页工程需要实现 `ui_page_count()`、`ui_page_name(index)` 和 `ui_page_show(index, parent)`。`--page <name|n>` 只渲染指定页面（`render` 的数字页号从 0 开始），或指定 `preview` 的启动页（数字页号从 1 开始）。
- `--gesture <spec>` / `--tap <x,y>`：无头执行手势或点击后再截图，支持像素坐标和 `@name` 控件名；`@name` 需要工程开启 `LV_USE_OBJ_NAME=1`。语法见下方折叠块。
- `--mock <k=v>` / `--mock-file <path>`：在 `render` / `preview` 时向 `ui_port` 桩注入运行时测试数据。`ui_port_stub.c` 需要 `#include "ui_mock.h"` 并通过 `lvglui_mock_has` / `lvglui_mock_num` / `lvglui_mock_bool` / `lvglui_mock_str`（或 `ui_mock_get_int` / `ui_mock_get_double` / `ui_mock_get_bool` / `ui_mock_get_str`）读取；只改数据时不会触发重编。时间轴 `--gesture` 还支持中途动态切换：`mock:<json|@file>`、`mock-replace:<json|@file>`、`mock_clear`。
- `--sim <cmd>` / `--sim-duration <ms>` / `--sim-timeout <ms>` / `--tick-ms <1..33>` / `--sim-speed <0.25..10>` / `--sim-loop`：`render` 与 `preview` 通过无 shell 的 `lvglui-sim-v1` JSONL 管道启动独立传感器模拟进程（支持主动 `for` 循环与被动 `tick` 回调），将 `set` 增量更新与 `push` FIFO 环形队列消息按 1 ms 虚拟时间对齐注入；配合 `render --save` 可把事件流烘焙进剧本，脱机 `replay --verify` 无需外部脚本。示例见 `examples/demo-sensor/sim_sensor.mjs` 与 `sim_sensor.py`。`render` 下 `--sim` 不能与 `--all-pages` 同用；`--tick-ms` 可单独用于 `render`（含 `--all-pages`），在 `preview` 下需配合 `--sim` 使用。`preview` 实时仿真播控热键表如下：

| 热键 | 动作 |
| --- | --- |
| `Ctrl+P` | 暂停 / 继续（已到末尾 `DONE` 时自动从 `t=0` 重播） |
| `Ctrl+R` | 立即从 `t=0` 重播（`preview --sim` 实时双向闭环模式下会热重启外部仿真脚本） |
| `Ctrl+.` | 暂停并向前单步推进一个 `tickMs` |
| `Ctrl+[` / `Ctrl+]` | 减速 / 加速（`0.25x` / `0.5x` / `1x` / `2x` / `5x` / `10x`） |
| `Ctrl+L` | 切换循环播放（`LOOP ON/OFF`） |
- 双向闭环仿真（无头 `render --sim` 与实时预览 `preview --sim`）：UI 在 `#ifdef LVGLUI_HOST` 下通过 `ui_mock_emit_int` / `ui_mock_emit_double` / `ui_mock_emit_bool` / `ui_mock_emit_str` 发出的控制指令，在无头渲染下由 Node 居中锁步桥接（`shot.exe --sim-live` ↔ Node ↔ 外部脚本，零 OS 子进程代码进 C）实时回传，`meta.sim` 输出 `mode: "live" | "trace"`、`emittedEvents`、`emittedCount`、`emittedDropped` 与 `emittedTopics`（`replay --verify` 仍走脱机 `--sim-trace`，100% 确定性复现像素、控件树与出站事件）。实时预览窗 `preview --sim` 通过独立后台桥接进程（`core/preview-sim-bridge.mjs`）连接 `preview.exe --sim-live` 与外部脚本：窗口内点击按钮/拖滑块实时触发脚本重算并推回画面，`Ctrl+R` 或热重载会干净重启仿真进程；脚本异常时窗口保持可交互并显示 `LIVE SIM ERR · Ctrl+R RETRY`。
- 薄 SDK（零安装）：`sdk/python/lvglui_sim.py`（纯 Python 标准库）与 `sdk/node/lvglui_sim.mjs`（纯 Node 内置模块）分别提供 `send` / `set_values`、`push`、`emit`、`wait`（保持向后兼容的布尔返回值）、`last_events` / `poll_events`（深拷贝隔离）、`done`、`run_tick`（严格保持 `(t)` / `(t, dt)` / `(t, dt, events)` 位置契约，`*args` 传 3 参）与 `seed` / `duration_ms` / `tick_ms`（Node 为 `send` / `setValues`、`push`、`emit`、`wait`、`lastEvents` / `pollEvents`、`done`、`runTick`（统一调用 `(t, dt, events)`）、`seed` / `durationMs` / `tickMs`）。`--sim` 启动模拟子进程时会自动把 `<工具目录>/sdk/python` 追加到现有 `PYTHONPATH` 末尾（不覆盖用户路径，已包含则不重复追加），同时注入 `LVGLUI_SDK_DIR`、`LVGLUI_SDK_NODE`、`LVGLUI_SDK_NODE_URL`（`file://` URL，Node 脚本可直接 `await import(process.env.LVGLUI_SDK_NODE_URL)`）并默认设置 `PYTHONDONTWRITEBYTECODE=1`（避免向仓库写入 `__pycache__`），脚本无需 `pip install` / `npm install` 即可 `from lvglui_sim import send, push, wait` 运行。
- `--strict-sim` 与运行时覆盖诊断：启用 `--sim-live`（`render --sim`）或离线 `--sim-trace`（`replay`）渲染后，宿主会输出一行 `sim_cov {...}` 并解析到 `meta.sim.coverage`（`accessedKeys` / `missingKeys` / `unusedKeys` / `accessedTopics` / `missingTopics` / `unusedTopics` / `emittedTopics`，均按字典序确定输出），诊断写入 `sim.warnings`（`[sim-missing]` / `[sim-unused]`）并在文本模式醒目打印，不污染既有 `meta.warnings` 树诊断。`--strict-sim`（`render` 需配合 `--sim`，`replay --strict-sim` 需剧本含 `simTrace`）在存在 UI 已读取但模拟未提供的 `missingKeys` / `missingTopics` 时判定失败（`ok: false`、`stage: "strict-sim"`、退出码 `1`，保留已发布产物及 `simTrace` / `simMeta` 以支持 `--save-on-fail`）；仅存在多发未用的 `unusedKeys` / `unusedTopics` 时仍保持通过并告警。`replay` 会继承剧本 `budgets.strictSim`。
- `--seed <uint32>` / `--save <name|path>` / `--save-on-fail <name|path>`：`render` 可固定 `rand()` 随机种子（默认 `1`），并把本次交互与基线摘要存为 `lvglui-scene-v1` JSON 剧本（`.lvglui/scenes/<name>.json`）；`--save` 与 `--save-on-fail` 不能和 `--all-pages` 同时使用。用 `lvglui replay <name|path>` 支持 `--to-step <n>` 回溯、`--branch-gesture` / `--branch-mock` 分叉、`--verify` 严格校验、`--save <new>` 另存分支，或用 `lvglui scenes` / `replay --list` 查看列表。
- `--shape round`：按圆屏渲染，叠加表圈遮罩并启用 `[round-clip]` 诊断；`rect` 为默认值。
- `--frames <n>`（默认 12，每帧 33 ms 虚拟时间）、`--out <dir>`（默认 `<project>/.lvglui/out`）、`--no-build`（复用已有 `shot.exe`）、`--rebuild`（强制重新编译）、`--scroll <spec>`（`<y>` / `<name>=<y>` / `<name>=top|bottom`）、`--max-heap-pct <1-100>`（超出时设置 `meta.budget.exceeded`）。
- `--topmost` / `--stop`（`preview` 窗口置顶或关闭）、`--json`（仅 `render` / `replay` / `scenes` / `build` / `doctor` / `setup` / `new` / `preview` / `font` / `dsh install` 向 stdout 输出 JSON，日志走 stderr）。

`--gesture`、`--tap`、`--scroll` 不能和 `--all-pages` 同时使用。手势和 `--tap` 可按命令行顺序混排，单轮最多 32 步，总时长不超过 330000 ms。

字体与新增页面示例：

```bash
node cli/lvglui.mjs font add --project D:/my_project --preset noto-sans-sc --size 16
node cli/lvglui.mjs font add --project D:/my_project --dynamic common
node cli/lvglui.mjs new settings --project D:/my_project
```

`font add` 默认只收集 UI 字符串字面量中用到的字符；`--dynamic common` 额外包含 GB2312 一级 3755 个常用字；`--dynamic freetype` 使用运行时 TTF，可配合 `--font <ttf>`、`--fs-path <设备路径>` 和 `--freetype-dir <主机 FreeType 前缀>`，固件侧需自带 `esp_freetype` 和文件系统。`font status` 查看当前字体模式和缺字，`font off` 移除生成的字体。

## MCP 接入

LVGLUI 提供标准 stdio MCP 服务 `cli/lvglui-mcp.mjs`（`package.json` 中的 bin 名为 `lvglui-mcp`，Windows 也可使用根目录的 `lvglui-mcp.cmd`），包含 8 个工具：`detect_project`、`doctor`、`init_ui`、`render_ui`、`replay_scene`、`build_ui`、`font`、`preview_ui`。

把下面的配置（与 [`mcp.example.json`](mcp.example.json) 相同）合并到 MCP 客户端配置中，并替换为你的本机路径：

```json
{
  "mcpServers": {
    "lvglui": {
      "command": "node",
      "args": ["<path-to-lvglui>/cli/lvglui-mcp.mjs"],
      "env": {
        "LVGLUI_PROJECT": "<path-to-your-esp-idf-project>"
      }
    }
  }
}
```

也可以在 `args` 中传 `"--project", "<工程目录>"`。工程目录优先级从高到低为：工具调用参数 `project`、启动参数 `--project`、环境变量 `LVGLUI_PROJECT`、服务进程当前目录。Claude Code 可以直接注册：`claude mcp add lvglui -- node <path-to-lvglui>/cli/lvglui-mcp.mjs`。

通用技能说明位于 [`skills/lvglui/SKILL.md`](skills/lvglui/SKILL.md)，可以放入客户端的 skill 或规则目录。`render_ui` 支持 `includeImage`、`treeMode`（`compact` / `interactive` / `none`）、`gestures`、`expect` 断言、`mock` / `mockFile`、`simCommand` / `simDurationMs` / `simTimeoutMs` / `tickMs` / `strictSim`（需配合 `simCommand`）、`seed` 与 `saveScene` / `saveOnFail`；`replay_scene` 支持确定性重放、回溯、分叉、`strictSim`、`sim.coverage` / `simWarnings` 透出与剧本列表查询。

<details>
<summary>环境变量与构建配置</summary>

| 环境变量 | 说明 |
| --- | --- |
| `LVGLUI_PROJECT` | 默认工程根目录 |
| `LVGLUI_TOOLCHAIN` | 强制指定编译器后端：`auto`（默认）/ `gcc` / `clang` / `zig` / `msvc` |
| `LVGLUI_CC` / `LVGLUI_VCVARS` | 显式指定编译器路径，或 MSVC 的 `vcvars64.bat` 路径 |
| `LVGLUI_CMAKE` / `LVGLUI_NINJA` | 显式指定 `cmake` / `ninja` 路径 |
| `LVGLUI_SETUP_URL` / `LVGLUI_SETUP_SHA256` | `setup` 下载地址与校验值的覆盖项 |
| `LVGLUI_CACHE_DIR` | 覆盖用户级缓存目录 |
| `LVGLUI_NO_CACHE=1` | 禁用构建与工具链缓存 |
| `LVGLUI_LVGL_CACHE_MAX_ENTRIES` | 预编译 `lvgl` 静态库缓存的最大条目数（默认 4） |

也可以在 `lvglui.json` 的 `build` 字段中配置 `toolchain`、`cc`、`vcvars`、`cmake`、`ninja`。环境变量优先于配置文件；显式路径不存在时会直接报错，不会回退到其他路径。

共享缓存默认位于 Windows `%LOCALAPPDATA%\lvglui\cache\`、Linux `~/.cache/lvglui/cache/`（支持 `XDG_CACHE_HOME`）、macOS `~/Library/Caches/lvglui/cache/`，包含工具链探测结果、MSVC 环境快照和预编译 `lvgl` 静态库缓存。

</details>

<details>
<summary>手势语法与工程约定</summary>

`--gesture` 支持以下格式（`@name` 需要工程开启 `LV_USE_OBJ_NAME=1`）：

- `tap:<x>,<y>[,<wait>]` / `tap:@<name>[,<wait>]`
- `longpress:<x>,<y>[,<hold>][,<wait>]` / `longpress:@<name>[,<hold>][,<wait>]`（`hold` 默认 600 ms）
- `swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `swipe:@<name>,<dir>[,<dur>][,<wait>]`（`dir` 为 `up|down|left|right`，`dur` 默认 200 ms）
- `drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `drag:@<name>,<dir|pct%>[,<dur>][,<wait>]`（`dur` 默认 330 ms）
- `wait:<dur>`；`key:<name>[,<wait>]`（`up|down|left|right|enter|esc|next|prev|home|end|backspace|del`）；`enc:<+N|-N|press|longpress>[,<hold>][,<wait>]`

工程约定：

1. 业务数据和控制命令统一通过 `components/ui_port/include/ui_port.h` 声明；固件实现放在 `components/ui_port/ui_port_impl.c`，不要放进 `main/`；PC 预览桩放在 `<uiDir>/src/ui_port_stub.c` 的 `#ifdef LVGLUI_HOST` 中。
2. `<uiDir>` 下的 `.c` 只 include LVGL 和 UI 自己的头文件，不引用 `driver/`、`esp_`、`freertos/`。需要被控件树核对或 `@name` 定位的控件用 `lv_obj_set_name()` 命名。
3. 渲染产物只写入 `<project>/.lvglui/build/`、`<project>/.lvglui/out/`、`<project>/.lvglui/scenes/` 和 `<project>/.lvglui/backup/`；不烧录固件，不访问串口、eFuse 或分区表。
4. 当前仅支持 ESP-IDF 5.x/6.x、LVGL 9.x 与 16-bit RGB565。

</details>

## 许可

- LVGLUI 本体：[AGPL-3.0-or-later](LICENSE)。
- `ui-template/` 以及 `init` / `font add` 生成的文件：[LICENSE-EXCEPTION](LICENSE-EXCEPTION)。
- 内置 Noto Sans SC 字体：SIL OFL 1.1（[`assets/fonts/OFL.txt`](assets/fonts/OFL.txt)），第三方声明见 [`NOTICE`](NOTICE)。
