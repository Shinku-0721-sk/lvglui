# lvglui

**不用烧板子，在 PC 上秒级预览你的 ESP-IDF + LVGL 界面。**

[English](README.en.md) | 简体中文

![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-0078D6?style=flat-square)
![ESP-IDF](https://img.shields.io/badge/ESP--IDF-5.x%20%7C%206.x-E7352C?style=flat-square)
![LVGL](https://img.shields.io/badge/LVGL-9.x-2E8B57?style=flat-square)
![Toolchains](https://img.shields.io/badge/Toolchain-GCC%20%7C%20Clang%20%7C%20Zig%20%7C%20MSVC-4B5563?style=flat-square)
![MCP](https://img.shields.io/badge/MCP-CLI%20%2B%20Server%20%2B%20Skill-7C3AED?style=flat-square)
![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue?style=flat-square)

<p align="center">
  <img src="docs/showcase/sensor-dashboard.png" width="300" alt="lvglui 渲染的 240×320 环境监测面板">
</p>

<p align="center">240×320 LVGL 界面由 <code>lvglui</code> 在 PC 上原生渲染，源码见 <a href="examples/demo-sensor/">examples/demo-sensor</a>。</p>

`lvglui` 直接编译你工程里**同一份 UI C 源码**和**同一份 LVGL 源码**，一边吐出给脚本和 AI 看的高清 PNG + 控件树 + 堆占用，一边弹出保存即刷新的实时预览窗口。预览能亮，真机就能编能亮。

---

## 为什么做它？

| 以前的日常 | 用上 `lvglui` 之后 |
| --- | --- |
| 改 1 个像素或文案 → 编译烧录 → 等半分钟重启看屏 | **改完保存 < 1 秒刷新**，零改动重渲仅 **~0.34 秒** |
| 在电脑模拟器调得飞起 → 拷回真机发现头文件/驱动全炸 | **同源码编译**，通过 `ui_port` 隔离硬件依赖，预览即真机 |
| 装个 10 GB Visual Studio 才能编 PC 预览 | 解压几十 MB 的 **MinGW-w64 GCC（`w64devkit`）** 即开即用，也兼容 Clang / `zig cc` / VS2022 |
| 让 AI 写 LVGL 页面全靠盲猜坐标、一张张看大图烧 Token | 原生 **MCP Server + Skill**：按控件名 `@name` 跨页连招手势 + 无图快测 + 自动断言，**1 次调用验完整个交互** |

> 实测在相同界面与 LVGL 配置下，GCC 与 MSVC 渲染结果**逐像素一致（同一 SHA-256）**。

---

## 3 分钟快速上手

### 1. 准备环境

- **Node.js ≥ 22**，支持 **Windows 10/11、Linux、macOS**：

| 平台 | 无头编译 / 渲染 / 手势断言 / MCP | 浏览器热重载 (`serve`) | 原生桌面预览窗 (`preview`) |
| --- | --- | --- | --- |
| Windows 10/11 | ✅ | ✅ | ✅（Win32 `preview.exe`） |
| Linux / macOS | ✅ | ✅ | —（请使用 `lvglui serve`） |

- **基础编译与渲染零运行时依赖**：使用 `font add` 生成自定义字体前，需先在 `lvglui` 仓库根目录运行一次 `npm install`（安装 `lv_font_conv`）。
- **一键准备 C 编译器**（自动按 `GCC → Clang → zig cc → MSVC` 顺序识别）：
  - **Windows 推荐（一键安装绿色 GCC）**：运行 `node cli/lvglui.mjs setup`（非交互终端加 `--yes`，预览计划加 `--dry-run`）。自动从官方固定版本下载 WinLibs MinGW-w64 GCC `.zip`（内置 CMake 与 Ninja），强校验 SHA-256 后由 Windows 原生 `tar -xf` 无弹窗静默解压到 `%LOCALAPPDATA%\lvglui\toolchains\winlibs-gcc-16.2.0`（支持 `--url`/`--sha256` 及 `LVGLUI_SETUP_URL`/`LVGLUI_SETUP_SHA256` 镜像覆盖）。
  - **Windows 其他方式**：也可手动解压 [w64devkit](https://github.com/skeeto/w64devkit/releases) 到 `%LOCALAPPDATA%\lvglui\toolchains\w64devkit`，或使用 MSYS2（`ucrt64`/`mingw64`）、LLVM-MinGW / Clang、`zig cc`、Visual Studio 2022（自动兜底）。
  - **Linux / macOS**：运行 `node cli/lvglui.mjs setup` 检测现有 `gcc`/`clang` + `cmake` + `ninja`，缺失时会打印包管理器安装命令（Ubuntu/Debian: `sudo apt install build-essential cmake ninja-build`；macOS: `xcode-select --install && brew install cmake ninja`）。
  - *CMake / Ninja* 在 Windows 上会优先复用 ESP-IDF 工具目录里现成的版本。
- **已有可工作的 ESP-IDF 5.x（≥ 5.0）或 6.x + LVGL 9.x 工程**（工具会自动从工程元数据里找 IDF 和 LVGL，不会乱信全局环境变量）。

### 2. 三条命令跑出第一张图

```bash
# 1) 给现有工程补齐 UI 骨架和 lvglui.json（只增不改；已有 components/ui_port/ 原样保留）
node cli/lvglui.mjs init --project D:/my_project --width 240 --height 320

# 2) 无头渲染 → .lvglui/out/shot.png + tree.json + meta.json
node cli/lvglui.mjs render --project D:/my_project

# 3) 打开实时预览窗口（保存 UI 源码即自动重编刷新，失败保留旧画面）
node cli/lvglui.mjs preview --project D:/my_project
```

> 如果 `sdkconfig` 里能唯一推断出分辨率，可以省略 `--width`/`--height`。首次接入前也可以先跑 `node cli/lvglui.mjs doctor --project D:/my_project` 做一次只读体检。
>
> `init` 完成后会打印一段 `main` 接入代码，粘进你的工程即可；如果你是全新的 UI 组件，`components/ui_port/` 与 `components/app_ui/` 已经帮你分好了。

### 3. 真实速度参考

在真实 3 页中文工程上的实测数据（基于共享 `lvgl` 静态库缓存 + 智能增量构建）：

| 场景 | 优化前 | 现在 |
| --- | --- | --- |
| 新工程冷编译（命中共享 `lvgl` 缓存） | 19.5s | **~2.4–2.9s**（实测 2.41s） |
| 改 1 行 UI 源码热增量 | 5.30s | **< 1s**（实测 0.90s） |
| 零改动重渲（智能跳过编译） | 3.67s | **~0.34s** |
| MCP 常驻连续调用 | 3.24s | **~0.13s** |

---

## 给 AI 编程助手接上（MCP + Skill）

`lvglui` 内置标准 stdio MCP Server（`cli/lvglui-mcp.mjs`，npm `bin` 名 `lvglui-mcp`，Windows 也可用根目录 `lvglui-mcp.cmd`），暴露 7 个通用工具：`detect_project`、`doctor`、`init_ui`、`render_ui`、`build_ui`、`font`、`preview_ui`。

### 通用配置（Codex / Cursor / Antigravity 等）

把下面配置（同 [`mcp.example.json`](mcp.example.json)）合并到你的 MCP 客户端配置，替换成你的本机路径：

```json
{
  "mcpServers": {
    "lvglui": {
      "command": "node",
      "args": ["<path-to-LVGL_preview>/cli/lvglui-mcp.mjs"],
      "env": {
        "LVGLUI_PROJECT": "<path-to-your-esp-idf-project>"
      }
    }
  }
}
```

也可以在 `args` 里传 `"--project", "<path-to-your-esp-idf-project>"`（优先级：`工具参数 project` → `--project` → `LVGLUI_PROJECT` → 当前目录）。

- **Claude Code**：`claude mcp add lvglui -- node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs`
- **Orca**：`orca bot tools add "node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs" --name lvglui`
- **搭配通用 Skill**：把 [`skills/lvglui/SKILL.md`](skills/lvglui/SKILL.md) 放进客户端的 Skill / 规则目录。它会约束模型只改 UI 层、先做体检、用无图断言快速迭代，最后再出图验收。

### 一次 MCP 调用，跑完跨页交互验收

改逻辑和调交互时，不用每步都传 base64 大图。一次 `render_ui` 就能按控件名 `@name` 跨页连招手势、只拿精简交互树、自动比对每步状态变化（`stepDiffs`）并跑内置断言（`expect`）：

```json
{
  "includeImage": false,
  "treeMode": "interactive",
  "gestures": [
    { "type": "tap", "target": "@btn_count" },
    { "type": "tap", "target": "@btn_goto_page2" },
    { "type": "longpress", "target": "@btn_reset", "holdMs": 600 },
    { "type": "drag", "target": "@slider_val", "percent": 20 },
    { "type": "swipe", "target": "@list_items", "dir": "up" }
  ],
  "expect": [
    { "step": 1, "target": "@lbl_count", "text": "1", "shaChanged": true },
    { "step": 2, "target": "@btn_reset", "exists": true },
    { "step": 3, "target": "@lbl_reset", "text": "reset" },
    { "step": 4, "target": "@slider_val", "valueMin": 18, "valueMax": 22 },
    { "step": 5, "target": "@list_items", "scrollYMin": 1 }
  ]
}
```

全部断言变绿后，再调一次 `render_ui({ allPages: true })` 抽查总览图 `shot-sheet.png` 确认视觉与中文渲染即可。

---

## 常用命令速查

| 命令 | 说明 |
| --- | --- |
| `setup` | 一键安装便携 WinLibs MinGW-w64 GCC（Windows，内置 CMake/Ninja）或检测 Linux/macOS 构建工具 |
| `init` | 给工程注入 UI 骨架和 `lvglui.json`（保留已有 `components/ui_port/`） |
| `render` | 编译 + 跑帧 + 输出 PNG / `tree.json` / `meta.json`（默认命令） |
| `preview` | 打开实时预览窗口（保存即刷新；左键点击/长按/拖拽滑块与列表、滚轮滚动；`Enter`/`Tab`/`Shift+Tab`/`Backspace`/`Delete`/`Alt+方向键` 按键交互，`Shift+滚轮`/`Shift+左键` 旋钮编码器；标题栏/右键/中键/`Alt+左键`移窗；多页 `PgUp/PgDn`、`←/→`、`1-9`；`--shape round` 圆屏遮罩；`--topmost` 置顶；`--stop` 关闭） |
| `serve` | 启动 HTTP + SSE 网页预览（`127.0.0.1:8765`，端口占用自动 +1） |
| `watch` | 监听 UI `.c/.h` 变化并防抖 300ms 自动重渲 |
| `build` | 只编译 host 渲染器 |
| `new <name>` | 在 `init` 生成的模板工程里新增页面并自动注册 |
| `font add/status/off` | 管理工程中文字体（`labels` 最小子集 / `common` 3755 常用字 / `freetype` 运行时 TTF） |
| `doctor` | 只读检查工程、ESP-IDF、LVGL、编译器工具链、平台头与 `ui_port` 边界 |

<details>
<summary><b>展开：常用参数与环境变量</b></summary>

**常用 CLI 参数**

- `--project <dir>`：工程根目录（默认 `LVGLUI_PROJECT` 或当前目录）
- `--width <n> / --height <n>`：分辨率（`sdkconfig` / `lvglui.json` 无法唯一确定时必填）
- `--shape <rect|round>`：屏幕形状（默认 `rect`；`init` 仅在 `round` 时写入 `display.shape`，`render`/`preview` 临时覆盖本次圆屏表圈遮罩与 `[round-clip]` 诊断）
- `--frames <n>`：预热帧数，默认 `12`（每帧 33 ms 虚拟时钟）
- `--out <dir>`：输出**目录**（默认 `<project>/.lvglui/out`）
- `--no-build` / `--rebuild`（`--force-build`）：跳过编译复用现有 `shot.exe`，或强制走构建流程（默认智能增量，零改动跳过）
- `--all-pages`：渲染全部页面并生成 `shot-sheet.png` 总览图
- `--page <name|n>`：
  - **`render --page`**：数字页号从 **0** 开始（与 `--all-pages` 顺序一致）
  - **`preview --page`**：数字页号从 **1** 开始（与窗口标题栏及 `1`–`9` 键一致）
- `--scroll <spec>`：`120`、`name=120`、`name=top` / `name=bottom`（滚动后截图，不能与 `--all-pages` 同用）
- `--tap <x,y[,Nf|Nms]>` / `--gesture <spec>`：无头点击或高层手势序列，支持绝对像素与 `@name` 跨页定位（不能与 `--all-pages` 同用）
- `--max-heap-pct <1-100>`：LVGL 堆使用率预算检查（超限将 `meta.budget.exceeded` 置为 `true`，退出码仍为 `0`）
- `--mock <k=v>` / `--mock-file <path>`：运行时注入 `ui_port` 桩假数据（仅用于 `render`/`preview`，支持重复 `--mock`，`--mock` 覆盖 `--mock-file` 同名键）；仅改数据时零重编 Fast Skip 命中（`buildMs === 0`），`preview` 监听 `--mock-file` 保存即实时热切换数据
- `--topmost` / `--stop`：`preview` 窗口置顶（也可用 `Ctrl+Alt+T` 切换）或关闭已启动窗口
- `--json`：结构化 JSON 输出到 stdout（日志走 stderr）

**环境变量与共享缓存**

共享构建缓存默认位于 Windows `%LOCALAPPDATA%\lvglui\cache\`、Linux `~/.cache/lvglui/cache/`（支持 `$XDG_CACHE_HOME`）、macOS `~/Library/Caches/lvglui/cache/`（含工具链探测缓存、MSVC 环境快照和按内容 SHA-256 跨工程复用的预编译 `lvgl` 静态库缓存，默认保留 4 份 / 160 MB）：

| 环境变量 | 作用 |
| --- | --- |
| `LVGLUI_TOOLCHAIN` | 强制指定编译器后端：`auto`（默认）/ `gcc` / `clang` / `zig` / `msvc` |
| `LVGLUI_CC` / `LVGLUI_VCVARS` | 显式指定编译器路径 / MSVC `vcvars64.bat` 路径 |
| `LVGLUI_CMAKE` / `LVGLUI_NINJA` | 显式指定 `cmake.exe` / `ninja.exe` 路径 |
| `LVGLUI_CACHE_DIR` | 覆盖用户级缓存根目录 |
| `LVGLUI_NO_CACHE=1` | 禁用全部缓存读写 |
| `LVGLUI_LVGL_CACHE_MAX_ENTRIES` | 覆盖预编译 `lvgl` 缓存最大保留条目数（默认 `4`） |
| `LVGLUI_PROJECT` | 设置默认工程根目录 |

也可在 `lvglui.json` 的 `build` 字段中写 `toolchain`、`cc`、`vcvars`、`cmake`、`ninja`（环境变量优先于配置；显式路径失效会直接报错，不会静默回退）。

</details>

<details>
<summary><b>展开：多页、中文字体、手势语法与内存说明</b></summary>

- **多页契约**（可选）：在 UI 组件中实现 `ui_page_count()`、`ui_page_name(index)`、`ui_page_show(index, parent)`。`render --all-pages` 会为每页单独启动进程并输出 `shot-sheet.png` 总览图；模板工程可直接用 `lvglui new settings` 新增页面。
- **中文字体**：默认 `font.mode = "off"`。
  - 固定文案：`lvglui font add --preset noto-sans-sc --size 16`（仅收 UI 字符串字面量，最小最清晰）；
  - 动态中文：加 `--dynamic common`（额外包含 GB2312 一级 3755 常用字）；
  - 任意字符：加 `--dynamic freetype --font <ttf> --fs-path A:/fonts/x.ttf --freetype-dir <prefix>`（BYO 模式，需固件自带 `esp_freetype` 与文件系统，预览端需 FreeType 库）。
- **无头手势语法**（`--gesture` 可与 `--tap` 按顺序混排，单轮最多 32 步 / 总虚拟时间 ≤ 330000 ms，需 `LV_USE_OBJ_NAME=1` 以启用 `@name`）：
  - `tap:<x>,<y>[,<wait>]` / `tap:@<name>[,<wait>]`
  - `longpress:<x>,<y>[,<hold>][,<wait>]` / `longpress:@<name>[,<hold>][,<wait>]`（`hold` 默认 600ms）
  - `swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `swipe:@<name>,<dir>[,<dur>][,<wait>]`（`dir`: `up|down|left|right`，`dur` 默认 200ms，保留惯性）
  - `drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `drag:@<name>,<dir|pct%>[,<dur>][,<wait>]`（`dur` 默认 330ms，到达后按住 132ms 消惯性）
  - `wait:<dur>`（仅推进虚拟时钟，不碰虚拟指针）
  - `key:<name>[,<wait>]`（物理按键：`up|down|left|right|enter|esc|next|prev|home|end|backspace|del`，默认 `wait` 100ms）
  - `enc:<+N|-N|press|longpress>[,<hold>][,<wait>]`（旋钮编码器：`+N/-N` 格数 `1..100` 默认 `wait` 100ms；`press` 60ms / `longpress` 默认 600ms，默认 `wait` 150ms）
- **无图静态视觉/布局诊断**：`render` 与 MCP `render_ui` 会在完整 `tree.json` 上自动检查六类问题并写入 `meta.json.warnings`（即便 `includeImage: false`、`treeMode: "none"` 也照常返回）：越界裁剪（`[clip]`）、低对比度隐形文字（`[low-contrast]`，基于真实 RGB565 帧缓冲众数背景采样，WCAG < 2.5）、同级语义/交互控件重叠（`[overlap]`）、过小点击热区（`[tiny-target]`，< 20×20px）、同屏重复 `@name`（`[duplicate-name]`）与圆屏内切圆越界（`[round-clip]`，`display.shape: "round"` 或 `--shape round` 时启用）。
- **LVGL 堆监控**：`render` 与 `preview` 直接报告固件同一套 LVGL builtin 堆（`memory.lvgl` 的 `total`/`free`/`maxUsed`/`usedPct`/`fragPct`），不拿误导性的进程 RSS 充数；`allPages` 时取最坏页并附带 `perPage`。
- **产物与一致性**：只写入 `<project>/.lvglui/build/` 和 `<project>/.lvglui/out/`；手势/点击产物通过私有 `.stage-*` 原子发布（`meta.json` 最后落盘），失败时保留上一版成功产物。更多内部架构细节见 [`docs/HANDOVER.md`](docs/HANDOVER.md)。

</details>

<details>
<summary><b>展开：常见问题排查</b></summary>

| 现象 | 处理 |
| --- | --- |
| 找不到编译器 / `cmake` / `ninja` | 先运行 `node cli/lvglui.mjs setup`（Windows 加 `--yes` 自动下载 WinLibs GCC；Linux/macOS 输出包管理器命令），或用 `LVGLUI_TOOLCHAIN` / `LVGLUI_CC` / `LVGLUI_CMAKE` 指定 |
| 找不到 ESP-IDF 或版本不符 | 检查 `lvglui.json` 的 `idfPath`、`.vscode/settings.json` 或 `IDF_PATH`；需 ESP-IDF **5.x（≥ 5.0）或 6.x** |
| `cannot determine display resolution` | 传 `--width/--height`，或在 `lvglui.json` 写 `display` |
| 编译或链接报 `undefined reference` | 查看 `<project>/.lvglui/build/build.log` 与 `render --json` 的 `diagnostics`；确认 `ui_port_impl.c` 在独立 `components/ui_port/` 中 |
| 中文显示方块 | 跑 `lvglui font status`，需要时执行 `font add --preset noto-sans-sc`（改文案后重跑） |
| `BUILD_BUSY` | 预览 watcher 与 CLI/MCP 共用构建锁，先执行 `preview --stop` 再重试，别删 `build/` |

</details>

<details>
<summary><b>展开：本地开发与测试</b></summary>

```bash
npm test                     # 单元测试（无需编译器与 LVGL）
npm run test:fixture:fetch   # 首次拉取 LVGL 9.6 夹具到 test/.tmp/lvgl
npm run test:integration     # 集成测试（真实编译 + 渲染 + SHA-256 复现）
npm run test:fixture:clean   # 清理临时工作副本与下载缓存
npm pack --dry-run           # 检查打包清单
```

架构说明、模块职责、工程不变量与维护规范见 [`docs/HANDOVER.md`](docs/HANDOVER.md)。

</details>

---

## 工程约定（极简 4 条）

1. **隔离硬件依赖**：业务数据与控制指令统一走 `components/ui_port/include/ui_port.h`（固件实现放 `components/ui_port/ui_port_impl.c`，PC 预览桩放 `<uiDir>/src/ui_port_stub.c` 的 `#ifdef LVGLUI_HOST` 里）。**不要**把 `ui_port_impl.c` 放进 `main/`（静态库单遍扫描会导致链接期找不到符号）。
2. **UI 层保持纯净**：`<uiDir>` 下的 `.c` 只 include LVGL 和 UI 自己的头，不要碰 `driver/`、`esp_`、`freertos/`；用 `lv_obj_set_name()` 给关键控件起名，便于控件树核对和 `@name` 手势定位。
3. **当前只支持 16-bit RGB565**：无头编译、渲染、手势断言、MCP 与浏览器热重载 `serve` 支持 Windows 10/11、Linux 与 macOS；原生 Win32 实时预览窗口（`preview.exe`）仅在 Windows 提供（Linux/macOS 请使用 `lvglui serve`）。均面向 ESP-IDF 5.x/6.x + LVGL 9.x（16-bit）；不拉取组件、不代搭显示/触摸 BSP。实时 `preview` 窗口已支持左键点击/长按/拖拽滑块与列表及滚轮滚动（拖拽标题栏、右键/中键或 `Alt+左键` 移动窗口）；自动化多步手势与 `@name` 断言走无头 `render`。
4. **绝不烧录、不碰串口**：工具没有 `flash` 命令，也不会操作串口、eFuse 或分区表——把固件烧进板子始终由你手动执行（`idf.py -p <PORT> flash`）。

---

## 可选：DeepSeek Harness (DSH) 适配器

`dsh/` 是可选的薄适配层，复用顶层 `skills/lvglui/SKILL.md` 与同一个 `lvglui-mcp` Server：

```bash
node cli/lvglui.mjs dsh install
# 按输出提示执行 plugin_manager install_bundle 并重启 DSH（移动仓库后需重跑）
```

## 贡献者

- **Shinku_721** — 项目所有者、需求与验收

## 许可证

- `lvglui` 本体：[**AGPL-3.0-or-later**](LICENSE)。
- `ui-template/` 及 `init` / `font add` 生成的 UI 与配置：适用 [**LICENSE-EXCEPTION**](LICENSE-EXCEPTION)，可放入任意许可证工程，AGPL 不延伸到你的固件。
- 内置字体 Noto Sans SC：SIL OFL 1.1（[`assets/fonts/OFL.txt`](assets/fonts/OFL.txt)）；第三方声明见 [`NOTICE`](NOTICE)。
