# LVGLUI Changelog

All notable changes to LVGLUI are documented here.

## [Unreleased]

## [1.6.0] - 2026-12-30

双向闭环仿真版本。无头 `render` 与 `preview.exe` 实时预览窗均支持 UI 与物理脚本实时互发指令的闭环仿真，双端薄 SDK 100% 向后兼容升级，并同步 CLI/MCP 与示例。涵盖 M29 + M30 两个里程碑。

### Added

- **无头 `render` 双向闭环仿真（M29）**：`host/ui_mock.{h,c}` 新增 C11 固定容量（1024）出站指令环形队列与 4 个对称 `ui_port` 发指令接口（`ui_mock_emit_int`/`ui_mock_emit_double`/`ui_mock_emit_bool`/`ui_mock_emit_str`）；`shot.exe --sim-live` 纯 C11 实时锁步模式（`init` 延迟 `ui_attach`、`t==T` 边界严格同构、分段手势状态机与前导换行协议隔离）；Node 居中桥接将出站指令自动烘焙至 M19 剧本，支持 100% 脱机 `replay --verify` 与 Fast Skip；`meta.sim` 输出 `mode`/`emittedEvents`/`emittedCount`/`emittedDropped`/`emittedTopics`。
- **`preview.exe` 实时预览窗双向闭环仿真（M30）**：`host/ui.def` 新增 2 个跨 DLL 字符串边界导出（`ui_sim_apply_live_json` 原子预检 + `ui_mock_emit_drain_json` 安全截断），导出总数达 29；新增独立后台桥接 `core/preview-sim-bridge.mjs`（支持主动 `for`/`at` 背压与被动 `runTick`、世代号 `gen` + 抢占式 `restart` 与三向防僵尸清理）；`preview.exe --sim-live` 通过异步 Win32 读线程把鼠标点击/拖拽实时反馈给物理脚本，支持 `Ctrl+R` 热重启脚本与 `Ctrl+P`/`.`/`[`/`]`/`L` 全套播控防连发。
- **双端薄 SDK 100% 向后兼容升级与 CLI/MCP/示例同步**：Python/Node 薄 SDK 的 `wait(ms)` 保持返回 `bool`，新增深拷贝 `last_events()`/`poll_events()`（Python）与 `lastEvents()`/`pollEvents()`（Node），`run_tick`/`runTick` 统一零歧义 `(t, dt, events)` 回调；CLI/MCP 补齐 `preview --seed` 透传校验与 `[sim-emit]` 摘要；`examples/demo-sensor/` 接入 `@btn_auto` 真实双向闭环示例。

### Verified

- Windows 本地验证：550 个单元测试、41/41 个真实双后端（MinGW-w64 GCC + MSVC）集成测试与 `npm pack --dry-run`（洁净 `lvglui-1.6.0.tgz`，107 文件）全绿。

## [1.5.1] - 2026-12-29

M27 盲审热修版本。修复 19 项边界、安全与跨平台健壮性问题，覆盖安装解压预检、脚手架回滚、缓存并发驱逐、构建回退环境、字体名校验、模拟器与 `ui_mock` 上限记账、预览热重载、双端薄 SDK、MCP stdio 排空及三端 CI 权限。

### Fixes

- **`setup` 归档预检与下载缓冲**：`tar -tvf` 归档列表缓冲提升至 64 MiB `maxBuffer`，归档列表为空或格式异常时 fail-closed 拒绝解压，并兼容 GNU/BSD 时间列与 `+`/`@`/`,` 权限后缀。
- **`init` 独占创建回滚**：新增 `writeExclusiveTracked`，仅在操作系统确认本次调用独占创建新文件（`wx`）后才登记回滚目标，避免并发文件竞争时误删已有工程文件。
- **`lvglcache` 并发驱逐**：`materializeLvglCacheLib` 在目标目录或源库已被并发驱逐时平滑返回 miss 降级，不再抛出未捕获异常。
- **`build.cmd` 回退路径**：经 `build.cmd` 回退构建时透传完整 `env`，与直接调用 `cmake`/`ninja` 的路径保持一致。
- **`font` FreeType 字体名校验**：拦截包含 `%`、引号或换行的字体文件名，防止生成的 C 源码字符串与格式化串被注入。
- **`ui_mock` 覆盖表与队列记账**：容量 256 的覆盖表达到上限时置 `truncated` 标记并输出 `truncatedSets`，`render` 据此给出 `[sim-truncated]` 告警且 `--strict-sim` 不对被截断表误报缺失；环形队列满队丢弃时同步记录主题维度。
- **`ui_sim` 与 `sim` 校验统一**：操作数上限与 `ev.t <= durationMs` 在 C 宿主与 Node 端统一校验；`sim` 拒绝未知顶层字段，新增单行 1 MiB 与累积 trace 16 MiB 分帧上限，并为 Windows Python 子进程注入 `PYTHONUTF8`/`PYTHONIOENCODING` 防止中文乱码。
- **`preview` 热重载与 trace 清理**：`reload_mock` 在仿真重载前清空队列并重新加载 mock 文件；清理上一会话 sim trace 前先做 PID 存活探测，避免误删仍在运行会话的 trace。
- **双端薄 SDK 严格校验**：Python/Node 薄 SDK 拒绝 `NaN`/`Infinity` 时间与数值并检查写入失败。
- **MCP stdio 健壮性**：捕获 stdout `EPIPE` 平滑退出，stdin EOF 时排空请求并等待 stdout flush；字符串参数强制类型校验并拒绝必填字符串为空或纯空白。
- **三端 CI 加固**：工作流显式声明 `permissions: contents: read`，各任务统一通过 `actions/setup-python@v5` 固定 Python 3.12。

### Verified

- Windows 本地验证：541 个单元测试、38/38 个真实双后端（MinGW-w64 GCC + MSVC）集成测试与 `npm pack --dry-run`（洁净 `lvglui-1.5.1.tgz`）全绿。

## [1.5.0] - 2026-12-28

虚拟时钟独立传感器模拟进程、轻量环形消息队列、剧本自动烘焙、Win32 实时仿真预览窗与零安装薄 SDK 发布。涵盖 M24 + M25 + M26 三个里程碑。

### Added

- **虚拟时钟独立传感器模拟进程（`lvglui-sim-v1`）**：新增 `core/sim.mjs` 与共享纯 C11 回放器 `host/ui_sim.{h,c}`，支持任意语言编写的独立模拟进程——既可用主动 `for` 循环通过 `set`/`push`/`wait`/`at` 步进，也可用被动 `tick` 回调响应；模拟进程以 `shell: false` 启动防注入，事件对齐精度最高 `1 ms`，`--tick-ms` 支持 `1..33`。
- **纯 C11 轻量环形消息队列（`host/ui_mock.{h,c}`）**：在保留全部状态键值 `ui_mock_get_*` 基础上，新增固定容量 1024 的零堆碎片环形队列（`ui_mock_pop_msg`、`ui_mock_pop_msg_by_topic`、`ui_mock_msg_count`、`ui_mock_msg_dropped`），以及键值增量 upsert 与 `ui_mock_merge_file`。
- **M19 剧本自动烘焙与脱机重放**：`--sim` 毫秒事件流自动烘焙进 `lvglui-scene-v1` 剧本，`replay --verify` 与分叉全程脱机、零外挂、不失步，且热路径保持 Fast Skip（`buildMs === 0`）。
- **Win32 实时预览窗动态仿真与播控（`preview.exe` + `ui.dll`）**：`host/ui.def` 扩至 23 个导出符号，`preview --sim` 与 MCP `preview_ui` 支持实时虚拟时钟推进、标题栏进度显示、热重载联动与 6 组无冲突播控热键（`Ctrl+P` 暂停/继续、`Ctrl+R` 重播、`Ctrl+.` 单步、`Ctrl+[`/`]` 在 `0.25x..10x` 间调速、`Ctrl+L` 循环）。
- **零安装薄 SDK、运行时覆盖诊断与 `--strict-sim`**：内置 `sdk/python/lvglui_sim.py` 与 `sdk/node/lvglui_sim.mjs`（自动注入 `PYTHONPATH`、`PYTHONDONTWRITEBYTECODE=1`、`LVGLUI_SDK_DIR`、`LVGLUI_SDK_NODE`/`LVGLUI_SDK_NODE_URL`）；`host/ui_mock.c` 新增运行时真实变量/主题覆盖追踪，自动输出 `missingKeys`/`missingTopics` 与 `unusedKeys`/`unusedTopics`；`--strict-sim` 与 MCP `strictSim` 对 `missing` 严格报错、对 `unused` 仅给警告。

### Changed

- **示例动态化与品牌名统一**：`examples/demo-sensor/` 补全 `ui_port` 双组件动态刷新并附带 `sim_sensor.py` / `sim_sensor.mjs` 示例；文档与展示名统一大写为 **`LVGLUI`**（保持 npm 包名、CLI 命令与文件名小写兼容）；MCP stdio 服务升级严格异步串行与 EOF 排空保护。

### Verified

- Windows 本地验证：526 个单元测试、37/37 个真实双后端（MinGW-w64 GCC + MSVC）集成测试与 `npm pack --dry-run`（洁净 `lvglui-1.5.0.tgz`，106 文件）全绿。

## [1.4.1] - 2026-12-27

Security, boundary-hardening and audit-cleanup release. Resolves 33 findings from
the M22 security audit and the M23a–c cleanup passes across filesystem and
credential boundaries, CLI/MCP contracts, diagnostics and scanners, host C
code, build locks and documentation.

### Security & Safety

- **字体与 FreeType 边界**：`fontAdd` 增加 FreeType 同文件重跑保护，`removeConfiguredFontFile` 阻止经软链接逃逸工程根。
- **`vcvars` v2 最小纯净环境增量缓存**：仅增量缓存白名单环境变量，防止凭据落盘；合并时保留调用方 `CFLAGS`/`PATH` 不被覆盖，并对 `Path` 做大小写不敏感校验。
- **`init` / `scene` 全路径链接防护**：`init` 写入与 `scene` 剧本读写全路径使用 `lstatSync`/`realpathSync` 校验，拒绝软链接/NTFS junction 导致的工程根外读写逃逸。
- **`setup` 归档链接拦截**：解压前以 `tar -tvf` 拦截含链接条目，解压后递归扫描再次确认无链接逃逸。
- **POSIX `stopPreview` 进程组保护**：仅当 `pid > 0` 时才终止进程，避免畸形 PID 记录误杀进程组。

### Fixes

- **场景重放**：`replayScene --verify` 校验失败时禁止自覆盖黄金基线剧本。
- **CLI 参数校验**：拒绝布尔 flag 的 `=value` 写法；为各子命令建立 flag 白名单（拦截 `init`/`font --dry-run`、`watch --no-build` 等不适用选项）；完善 `font add` 预置名与位置参数冲突及非空字符串校验。
- **MCP 契约**：`render_ui` 拒绝 `allPages` 与 `page` 同时传入；`preview_ui` 严格布尔校验；收紧工具 Schema 整数边界（`enc` 步数与 `wait` 时长非零等）。
- **控件树与渲染诊断**：`tree` 的 `[clip]` 跳过 `hidden` 子树；`[overlap]` 排除全屏背景图；`[round-clip]` 遵循父容器裁剪区；`render` 的 `scrollInfo`/`memInfo` 改为末尾匹配，防止 UI `printf` 伪输出劫持解析。
- **扫描器**：`kconfig` 修正水平空白导致的覆盖行吞并以及空值/BOM 处理；`font` 词法状态机正确跳过 `'"'` 字符常量；`display` 复用 `stripCComments`；`cscan` 剥离 `#if 0` 块且 `pages` 改用 `readText` 兼容 GBK 编码源码。
- **`doctor`**：补全 `nvs` 平台头检查。
- **C 宿主**：`png_write` 增加 `fclose()` 返回值检查与尺寸/溢出防御；`ui_entry` 的 `ui_tap`/`ui_longpress`/`ui_swipe` 增加活跃屏判空；`preview_main` 修复 `reload_mock` 热循环、启动恢复以及编码器/键盘按键卡死。
- **并发构建锁**：`buildlock` 增加 owner 令牌校验，使用原子 `renameSync` 抢占并回收陈旧锁，为孤儿空锁目录设置短宽限期，消除 TOCTOU 窗口。

### Documentation

- 补全 `examples/demo-sensor/README.md` 的 `demo_avatar.{h,c}`；统一多处文案的 `--json`（`font` / `dsh install`）与 `--scroll`（`top|bottom`）；对齐 `mcp.example.json` 占位符与 README 输出目录清单（`.lvglui/scenes/`、`.lvglui/backup/`）；`SKILL.md` 补列 `replay_scene` 及 `shape` 参数。

### Verified

- Windows 本地验证：498 个单元测试、35/35 个真实双后端（MinGW-w64 GCC + MSVC）集成测试与 `npm pack --dry-run`（洁净 `lvglui-1.4.1.tgz`）全绿。

## [1.4.0] - 2026-12-25

Cross-platform build robustness and deterministic scene replay release. Fixes
three-platform CI / POSIX path handling and Windows non-ASCII 8.3 short paths,
rewrites the bilingual READMEs as plain documentation, and adds recordable,
replayable, branchable scene scripts plus the eighth MCP tool.

### Added

- **场景剧本存档与确定性重放（`lvglui-scene-v1`）**：新增 `core/scene.mjs`，`render` 支持 `--seed <uint32>` 固定 `rand()` 随机种子（默认 `1`）、`--save <name|path>` 保存场景剧本（`.lvglui/scenes/<name>.json`）与 `--save-on-fail <n>` 在断言或堆预算失败时自动保存失败现场；`host/shot_main.c` 提供精确 LVGL 虚拟时钟 `virtualTimeMs`；时间轴 `--gesture` 支持中途动态 Mock（`mock:<json|@file>`、`mock-replace:<json|@file>`、`mock_clear`）。
- **场景回溯、节点分叉与回归对比**：CLI 新增 `replay <name|path>` 与 `scenes` 命令（`replay --list` 列出全部剧本）；`replay` 支持 `--to-step <n>` 任意步读档回溯、`--branch-gesture` / `--branch-mock` 分叉并用 `--save <new>` 另存分支，`--verify` 严格校验指纹、像素 SHA-256、虚拟时间、断言与堆预算（失败退出非零），并自动对比源码变更指纹、像素/虚拟时间基线、告警与堆变化。
- **MCP 第 8 个工具 `replay_scene`**：支持确定性重放、回溯、分叉与剧本列表查询；`render_ui` 扩展 `seed`、`saveScene`、`saveOnFail` 与场景相关参数。

### Changed

- **三端 CI 跨平台修复（M17）**：修复 POSIX 宿主上的单元测试与构建路径处理（`core/platform.mjs` 新增 `hasNonAscii` / `isWindowsAbsolutePath` / `resolveHostPath` / `resolveHostPathUnder`，`core/buildstamp.mjs` 与 `core/build.mjs` 透传目标平台并保留 Windows 盘符/UNC 绝对路径）。
- **Windows 非 ASCII 8.3 短路径修复（M17）**：`core/platform.mjs` 的 `windowsAsciiPath` 将含非 ASCII 字符的 Windows 工程与构建路径转换为纯 ASCII 8.3 短路径供 CMake/Ninja/编译器参数使用，`buildTempDir` 为仍含非 ASCII 的构建目录提供 ASCII 安全的 `TMP`/`TEMP` 兜底，使 GCC `as`/`ld`/`ar` 与 MSVC 均可在中文/Unicode 路径下构建；集成测试改用 `unicode-项目-한글-<pid>` 路径覆盖。
- **平实版中英 README 重写（M17）**：`README.md` 与 `README.en.md` 精简重写为平实文档，并补充 `replay` / `scenes`、`--seed` / `--save` / `--save-on-fail`、时间轴动态 Mock 与 `replay_scene` 说明。

### Verified

- Windows 本地验证：467 个单元测试、35 个真实双后端（MinGW-w64 GCC + MSVC）集成测试与 `npm pack --dry-run`（洁净 `lvglui-1.4.0.tgz`）全绿。

## [1.3.0] - 2026-12-24

Cross-platform, multi-toolchain and static-diagnostics release. Extends LVGLUI
from a Windows-only MSVC tool into a cross-platform headless + live preview
suite covering ESP-IDF 5.x/6.x, four compiler backends, one-click GCC setup,
round displays, hardware key/encoder simulation, runtime mock data injection
and visual/layout diagnostics.

### Added

- **ESP-IDF 5.x / 6.x 双代兼容**：`core/idf.mjs` 同时支持 ESP-IDF 5.x（≥ 5.0）与 6.x（直接目录与 `<dir>/esp-idf` 布局均可，按 `esp_idf_version.h` → `tools/cmake/version.cmake` → `version.txt` 解析版本），`doctor` 校验主版本为 5 或 6 并对低于 5.0 的版本给出明确提示。
- **多工具链解耦**：`core/toolchain.mjs` 与 `CMakeLists.txt` 解耦为 **MinGW-w64 GCC / Windows Clang / `zig cc` / MSVC** 四种编译器后端（`auto` 依次探测，支持绿色 `w64devkit`/WinLibs、MSYS2、LLVM-MinGW、Zig 与 `vcvars64.bat`，环境变量优先于配置，显式路径失效不静默回退）；相同界面与 LVGL 配置下 GCC 与 MSVC 渲染结果**逐像素零差**（同一 SHA-256）。
- **Windows 一键 `lvglui setup`**：新增 `core/setup.mjs` 与 CLI `setup` 命令，下载固定版本 WinLibs MinGW-w64 GCC（内置 `cmake` 与 `ninja`），经 SHA-256 强校验、Zip Slip 路径穿越防护与大小上限检查后由 Windows 原生 `tar -xf` 静默解压并原子落盘；工具链探测自动命中其内置 `cmake`/`ninja`；支持 `--dry-run`/`--yes`/`--force`/`--url`/`--sha256`/`--dir` 与镜像环境变量；Linux/macOS 检测现有工具链并输出包管理器安装指引。
- **Linux / macOS 跨平台无头支持与三端 CI**：新增 `core/platform.mjs`（跨平台可执行名/静态库名/用户缓存目录），Linux/macOS 支持完整无头编译、渲染、手势断言、MCP 与 `lvglui serve` 浏览器热预览；`.github/workflows/ci.yml` 新增 `ubuntu-latest` / `macos-latest` 单测与 `npm pack --dry-run`，并在三端（Windows / Ubuntu / macOS）运行真实无头编译集成测试。
- **AI 智能视觉与布局静态诊断**：`core/tree.mjs` 的 `treeWarnings` 新增 `low-contrast`（从 RGB565 帧缓冲众数采样背景色并按 WCAG 2.x 计算对比度，捕获隐形文字）、`overlap`（同级控件重叠）、`tiny-target`（过小可点击热区）与 `duplicate-name`（重复 `@name`）诊断。
- **圆屏与物理按键/旋钮编码器模拟**：`lvglui.json` 新增 `display.shape: "round"`，`shot.exe` 与 `preview.exe` 绘制圆形表圈遮罩，控件树新增 `round-clip` 越界诊断；无头手势新增 `key:<name>` 与 `enc:±N` / `enc:press|longpress`，预览窗新增 `Enter`/`Tab`/`Shift+Tab`/`Backspace`/`Delete`/`Alt+方向键` 键盘与 `Shift+滚轮`/`Shift+左键` 旋钮编码器交互。
- **`ui_port` 零重编运行时假数据注入**：新增 `core/mock.mjs` 与 `host/ui_mock.{c,h}`（最多 128 项，仅允许 `string`/`number`/`boolean`），CLI `--mock`/`--mock-file`、MCP `mock` 与预览窗 0ms 热切换场景数据，`ui_port` 桩函数通过 `lvglui_mock_has`/`lvglui_mock_num`/`lvglui_mock_bool`/`lvglui_mock_str` 读取，真机固件零污染。
- **中英 README 重写**：`README.md` 与 `README.en.md` 全面重写，同步 ESP-IDF 5.x/6.x、多工具链、跨平台能力、`setup`、圆屏、按键/编码器与 `--mock` 说明。

### Changed

- **Win32 实时预览窗增强**：`host/preview_main.c` 支持鼠标左键点击/长按/拖拽滑块与列表、悬停与滚轮穿透、高 DPI 与多屏适配、窗口位置/置顶记忆、多页键盘导航；非 MSVC 工具链改用轻量 `build-ui.cmd` 热重载并修复滚轮/横滚事件，首次启动后台捕获 vcvars 环境生成 `build-fast.cmd` 加速后续重编；热重载前自动释放按键捕获防卡死。
- **发版前盲审安全与契约加固**：修复审计发现的 P0/P1/P2 问题，涵盖 `setup` 下载校验与无弹窗解压、MCP 参数白名单与契约校验、`ui.dll` 过期检测与切屏/热重载安全、工具链优先级与缓存/构建锁加固、链接诊断提示及词法/字体/扫描边界修复。

### Verified

- Windows 本地验证：458 个单元测试、33 个真实双后端（MinGW-w64 GCC + MSVC）集成测试与 `npm pack --dry-run`（洁净 `lvglui-1.3.0.tgz`）全绿；GCC 与 MSVC 渲染输出逐像素一致（同一 SHA-256）。

## [1.2.0] - 2026-12-23

Performance and AI-MCP interaction release. Delivers end-to-end build/render
speedups with a cross-project precompiled `lvgl.lib` cache, runtime `@name`
cross-page headless gestures, and compact MCP `render_ui` responses with
automatic state diffs and built-in assertions.

### Added

- **编译与渲染链路全套提速**：新增 `core/envcache.mjs`（`vcvars64.bat` 无损 JSON 环境快照 + Node 直调 `cmake`/`ninja`，支持 `LVGLUI_CACHE_DIR` / `LVGLUI_NO_CACHE`）、`.configure-stamp.json` 跳过冗余热 `cmake configure`、`core/buildstamp.mjs` 零改动保守 Fast Skip（保留 CLI `--rebuild` / MCP `rebuild: true` 强制重建）、`findToolchain` 进程内与磁盘缓存，以及 `core/lvglcache.mjs` 跨工程共享预编译 `lvgl.lib` 静态库缓存（基于 LVGL 源码内容 SHA-256 + `lv_conf.h` 哈希 + 编译器/配置强校验键、文件锁、manifest-last 原子发布、SHA-256 命中核验、LRU 淘汰与失败自动回退源码编译）。
- **按控件名 `@name` 运行时跨页无头手势**：CLI `--gesture` 与 MCP `render_ui.gestures` 支持 `tap:@name[,wait]`、`longpress:@name[,hold][,wait]`、`swipe:@name,<dir>[,dur][,wait]`、`drag:@name,<pct%|dir>[,dur][,wait]`；每步执行前在 C 宿主层实时解析当前活跃屏幕（兜底 `lv_layer_top()`）可见坐标，原生支持单次调用跨页连招，兼容 `LV_USE_OBJ_NAME=0` 条件编译并记录解析坐标到 `meta.json`。
- **MCP `render_ui` 瘦身、自动状态 Diff 与内置断言**：新增 `includeImage`（默认 `true`，`false` 省略 base64 图块）、`treeMode`（`compact` / `interactive` / `none`，`interactive` 剥离装饰性容器减重 57%–73%）、Step 0 初始基线 + `core/stepdiff.mjs` 自动 `stepDiffs`（含跨页 `screenChanged` 摘要）与 13 条件内置 `expect` 断言。

### Changed

- `CMakeLists.txt` 将 `CMAKE_BUILD_TYPE=Release` 移至 `project()` 之前并纳入 `CMakeEntries` / `clearStaleCmakeCache`（消除新版 CMake 静默退回 Debug 导致 `shot.exe` 重链首跑 ~0.6–1.0s 惩罚及旧缓存残留）。
- `render` 构建目标默认精简为 `['shot']`；升级 `skills/lvglui/SKILL.md` 及中英文 README 写入“无图快测 + `@name` 跨页连招 + 自动断言 → 终检看图”极速三步法。

### Verified

- Windows 本地验证：386 个单元测试、28 个真实 MSVC/LVGL 9.6 集成测试与 `npm pack --dry-run`（94 文件）全绿；真实 3 页中文工程实测：跨工程冷编译命中共享缓存 `19.5s → 2.41s`（8.1×），改 1 行热增量 `5.30s → 0.90s`（5.9×），零改动重渲 `3.67s → 0.34s`（10.9×），MCP 常驻连续调用 `3.24s → 0.13s`（25.5×）。

## [1.1.0] - 2026-12-22

Interaction and integration release. Headless interaction grows from fixed taps
into ordered gesture sequences, the MCP server is decoupled from the DSH bundle
into a generic `lvglui-mcp` entry point, and a batch of cold-start,
Unicode-path, build-cache, watcher and MCP-validation bugs are fixed.

### Added

- 新增 5 种无头交互手势：`tap`、`longpress`、`swipe`、`drag`、`wait`。CLI 可重复 `--gesture`（支持与 `--tap` 按命令行顺序混排执行），MCP `render_ui.gestures` 接收数组；`tree.json` 为可滚动容器新增 `scrollX` / `scrollY` 偏移输出。
- 通用 AI 客户端接入体系：顶层单一真源 `skills/lvglui/SKILL.md`，新增 `lvglui-mcp` 可执行入口与 `lvglui-mcp.cmd`，MCP Server 支持启动参数 `--project <dir>` 并按优先级解析工程目录；中英文 README 补充 Claude Code / Orca / Codex / Cursor / Antigravity 等客户端接入指引，`dsh/` 保留为可选薄适配器。
- `init` / `init_ui` 复用已有 `components/ui_port/`：零字节保留既有硬件实现并记入 `skipped`，继续生成缺失的 `components/app_ui/` 与 `lvglui.json`；`preview --json` 提供结构化输出。
- 新增零依赖轻量 C/CMake 词法扫描模块 `core/cscan.mjs`（1:1 偏移保真地剥离注释与字符串），以及 Windows Unicode 路径支持 `host/path_utf8.{c,h}`。

### Changed

- 从 `cli/lvglui.mjs` 抽离 `cli/serve.mjs` 与 `cli/watch.mjs`。
- 明确并固化 `--page` 数字页号双基数契约：`render` 为 0-based，`preview` 为 1-based。
- 清理仓库贡献者名单与示例中的无关第三方致谢与冗余图片资源。

### Fixed

- 冷启动直调 `build_ui` / `preview_ui` 时缺少 `lv_conf.h` 导致的失败（抽取 `core/lvconf.mjs` 在构建入口统一生成）；`vcvars` 探测中的 `vswhere.exe` 噪音不再混入 `errors`。
- `clearStaleCmakeCache` 漏检 `LVGLUI_WIDTH` / `LVGLUI_HEIGHT` / `LVGLUI_CONF_DIR`，导致修改分辨率后仍按旧尺寸编译。
- `build.cmd` 改用无 BOM UTF-8 + CRLF 并加入 `chcp 65001`，配合 `shot.exe` 的 `wmain` 与 `lvglui_fopen_utf8`，打通中文/Unicode 路径工程的冷构建与渲染。
- `serve` 补齐文件监听防抖、非法请求返回 400、端口全忙返回退出码 3 并清理子进程；`watch` / `preview` 同步监听 `ui_port.h` 与错误事件。
- `preview.exe` 关窗前先终止后台编译进程树再释放 `.build-lock`，并补齐异常放锁。
- `ui_dump_tree` 触达节点/深度上限时正确输出 `truncated: true`；`ui_swipe` 在非 33 ms 整数倍时按累计虚拟时间比例插值。
- `font` 前置校验零副作用，避免删除旧字体；MCP 相对 `fontPath` 按目标工程解析；`patchCMake` 在 `SRCS` 段安全插位；`kconfig` 字符串反斜杠重新转义；MCP `--project` / `project` / `frames` / `maxHeapPct` 边界校验；修复 `doctor` / `pages` / `discover` / `font` 注释与 `if (ui_port_foo())` 误判；`LAUNCHER_SOURCES` 补齐 `host/ui.def`、`host/png_write.h`、`host/path_utf8.{c,h}`；`init` 模板清理、C++ `extern "C"` 与失败回滚。

### Verified

- Windows 本地验证：318 个单元测试、23 个真实 MSVC/LVGL 9.6 集成测试与 `npm pack --dry-run` 全绿；并完成 ESP32-S3（ESP-IDF 6.1 + LVGL 9.6 + BH1750 硬件底板）真机端到端烧录点亮自测。

## [1.0.0] - 2026-12-06

First stable release on Windows. It finishes the tap capability that the release
candidates left out, and makes the artifacts of a tap sequence safe to reuse.

### Added

- `render --tap x,y[,Nf|Nms]`（可重复）和 MCP `render_ui.taps` 新增无头绝对坐标点击。每步通过 LVGL pointer 输入，等待后保存 PNG/控件树，并在 `meta.json.interaction` 记录点击时间和输出；普通截图输出为最后一步。等待推进的是虚拟时钟（33 ms 帧步进），不是真实墙钟。点击只表示输入已送入 LVGL：**不保证**命中目标控件、不保证回调跑完，也不代替人工判断——它不会自动找出界面 bug。
- 点击序列的产物先在输出目录内的私有 `.stage-*` 准备，再一次性发布（`meta.json` 最后）。本次调用失败时，上一次成功的那套 `shot.png`/`tree.json`/`meta.json`/`taps/step-N.*` 逐字节不变；发布失败会回滚并报告无法恢复的文件与后备位置。该保证只覆盖单次调用正常结束或可恢复失败，不是崩溃或并发写入下的事务保证。
- `doctor` 新增 `writable` / `appendOnly` / `readonly` 三组路径清单：可改 `<uiDir>/**`；`ui_port.h` 只追加声明、`ui_port_stub.c` 只改 host 桩；`ui_port_impl.c`、`sdkconfig*`、`main/**`、工程级 `CMakeLists.txt`、`managed_components/**` 只读。这是 skill 约定的机器可读版本，不改变任何检查结果。
- `memory.lvgl` 增加一句话 `summary`（例如 `LVGL heap 59.5 KB: 31% used (18.1 KB), peak 18.8 KB, 41.4 KB free`），CLI 直接打印；`--all-pages` 的 `perPage` 每项也带。`total/free/maxUsed/usedPct/fragPct` 等结构化字段不变。

### Changed

- 集成测试改用仓库内 `test/fixtures/basic` 与共享 helper，LVGL 由 `npm run test:fixture:fetch`（CI 缓存）或 `LVGLUI_TEST_LVGL` 提供；不再依赖本机某一 ESP-IDF 工程（原回归基线），公共 CI 首次真正执行"编译→截图→控件树"，并以"两次渲染 sha 一致"代替机器相关的固定基线。
- 新增基于真实 LVGL 的生命周期夹具，用 CLI 产物区分"页面销毁时清理定时器"与"漏删"两种实现。
- 版本号定为 `1.0.0`；`private: true` 保持不变，本轮不发布 npm 包。

### Not covered

- 只在 Windows 主机验证。未做 MCU 实机验证，也未验证实时 `preview` 窗口的鼠标点击（该窗口仍不接收点击）。

## [1.0.0-rc.2] - 2026-11-21

Second release candidate. It closes the gaps that showed up when the tool was
driven by an agent: concurrent builds corrupting each other, clipped text that
looked fine in the tree, artifacts that were easy to measure by mistake, and a
preview that froze on the second repaint. Still a release candidate until a
clean-machine install and public CI run are confirmed.

### Added

- Multi-page rendering: a UI that defines `ui_page_count` / `ui_page_name` /
  `ui_page_show` can render every page at once (`render --all-pages`, one PNG
  per page plus a `shot-sheet.png` contact sheet) or one page
  (`render --page <name|n>`). MCP's `render_ui` exposes `page` / `allPages`;
  `meta.json` lists per-page name, SHA-256 and node count.
- `lvglui new <name>` scaffolds `include/pages/<name>.h` and
  `src/pages/<name>.c` into an `init`-generated template, appends the page to
  `ui_pages.c`, and syncs explicit `SRCS`. Files are backed up to
  `.lvglui/backup/` and a failed insert rolls back; anything that is not the
  template's page table is rejected, not guessed. `--dry-run` reports only.
- `render --scroll <y|name=y|name=top|bottom>` samples the visible viewport at
  a pinned scroll offset and records the resolved widget and offset in
  `meta.json.scroll`. The preview window scrolls the deepest scrollable
  container under the pointer with the wheel (Shift for horizontal), using
  LVGL's own `lv_obj_scroll_to_*`.
- LVGL heap visibility: `render` / `render_ui` report `memory.lvgl`
  (`total/free/maxUsed/usedCount/usedPct/fragPct`) from the same `LV_MEM_SIZE`
  pool the firmware uses; `--max-heap-pct` sets `budget.exceeded` when usage is
  over the limit. With `--all-pages` each page carries its own numbers, the
  top-level value is the worst page, and `perPage` lists every page.
- Diagnostics for agents: `doctor` reports the tool version and CLI path,
  checks fonts according to `font.mode`, checks whether the firmware disabled
  `LV_USE_OBJ_NAME` while the UI calls `lv_obj_set_name()`, and compares
  `ui_port.h` declarations with `ui_port_impl.c` definitions (a missing
  accessor means the firmware will fail at link time). `render` puts missing
  project-font glyphs (with code points) into `warnings` and `meta.font`.
  `--version` prints the tool version and CLI path.
- MCP gained a `font` tool (`add` / `off` / `status`); `font add` now returns
  the `created` / `updated` / `removed` files it touched.
- `tree.json` gained `absX` / `absY` (screen coordinates next to the
  parent-relative `x` / `y`) and `selfW` / `selfH` / `overflow` /
  `scrollable`. `render` emits `[clip] ...` warnings when a widget's content is
  larger than its own box, or a child lies outside a parent that neither
  scrolls nor shows overflow.
- Named single-page artifacts: `render --page` also writes
  `shot-<page>.png` / `tree-<page>.json` and returns `artifact`
  (`png/tree/bytes/sha256`), so two runs can be compared without guessing which
  file is current.
- Cross-process build mutex: the CLI, MCP server and preview watcher share
  `<build>/.build-lock` (a directory with `owner.json` recording pid and
  purpose; a dead owner is reclaimed). A waiting build returns `BUILD_BUSY`
  with the holder and a concrete next step; other CMake/Ninja failures carry
  `code: BUILD_FAILED`, `firstError`, parsed `diagnostics` and the log path.
  `preview --stop` / MCP `preview_ui {stop:true}` closes the window this tool
  started.
- Preview window options: `preview --topmost` keeps the window above others
  (`Ctrl+Alt+T` toggles it at runtime, the title shows `[topmost]`), and the
  whole client area is draggable. Position and topmost state are remembered in
  `.lvglui/build/preview-window.txt`; the process is per-monitor DPI aware.
- Multi-page preview navigation: the title shows `page 2/3 settings`;
  `PgUp` / `PgDn`, `←` / `→` cycle pages and `1`–`9` jump directly;
  `preview --page <name>` starts on a page. This is viewer navigation only.
- `init` now generates a second component, `components/ui_port`
  (`ui_port.h` + `ui_port_impl.c`), and `app_ui` depends on it. The host build
  finds the header through `LVGLUI_PORT_INCLUDE`; `doctor` understands the new
  location. Putting `ui_port_impl.c` in `main/` is what produced
  `undefined reference to ui_port_*` on device.
- Docs and examples: an English README, a 240x320 sensor-dashboard showcase
  with the DeepSeek avatar, the no-flash/no-serial boundary, and page-local
  timer ownership rules in the skill.

### Changed

- The preview rebuild path caches the `vcvars64.bat` environment once
  (`.lvglui/build/build-fast.cmd`) and then runs only
  `cmake --build --target ui`; file polling is 50 ms with a 100 ms debounce,
  bringing save-to-refresh from about 2.4 s to about 1 s. `preview` also
  rebuilds its launcher when the tool's own host sources are newer than the
  project's `preview.exe`.
- Preview page switching caches and reuses each page's screen instead of
  destroying old screens: page-local `lv_timer` callbacks do not die with the
  screen, so destroying it made the window vanish after a few switches. The
  entry screen counts as page 1 when no `--page` is given.
- `doctor` can run before `init`: a missing UI directory or entry is a warning
  with the next step, not a failure (a `lvglui.json` that points at a bad
  directory or entry is still a failure). The quick-start order is
  doctor → init.
- The host no longer hard-codes `lv_theme_simple_init()`; `lv_display_create()`
  picks the theme from `LV_USE_THEME_DEFAULT / SIMPLE / MONO` exactly like the
  firmware, and a project calling `lv_display_set_theme()` in its UI entry is
  honored. Previously unstyled widgets (buttons, sliders, switches) differed
  between preview and device.
- `--width` / `--height` and sdkconfig resolution detection remain strict: the
  tool never falls back to 240x320.
- The DSH skill was updated: `ui_port_impl.c` is read-only (the header and the
  host stub may change), `--frames` means 33 ms per frame (70 frames ≈ 2.3 s,
  enough to see a 1 s timer), and a new page or data source must be planned
  first while single-page layout tweaks do not.

### Fixed

- The preview and headless renderer froze on the second repaint. The host
  created a display without a flush callback, so `disp->flushing` stayed 1 and
  the single-buffer path busy-waited in `wait_for_flushing()`. A callback that
  immediately calls `lv_display_flush_ready()` fixes it; a static 12-frame
  render never showed the bug while a 1 s label timer always did. Pixel
  baseline unchanged.
- Linker errors are parsed: MSVC `xxx.obj : error LNK2019` (no line or column)
  and GCC `undefined reference to ...` are reported with hints for the common
  `snprintf` / `strdup` C-mode case and missing `ui_port_*` implementations.
  `build.log` is decoded as UTF-8 with a GBK fallback, and stray `\r` no longer
  defeats the line patterns.
- CMake/Ninja state is cleared when `lvglui.json` inputs change (tool
  directory, uiDir, LVGL directory, entry, font, pages, port include), so edits
  no longer keep a stale cache.
- Generated font C files include `lvgl.h` instead of `lvgl/lvgl.h`, which the
  IDF component include paths did not resolve.

### Known issues

- Windows 10/11 only; ESP-IDF 6.x and LVGL 9.x only; 16-bit RGB565 only.
- No interaction simulation in 1.x: no click/drag/sequence scripting and no
  screenshot after a tap. Navigation is verified with `--page` plus tree
  coordinates. Interaction is planned for 2.0.
- No `ui_port` state injection: verifying empty/full/edge data still requires
  editing the host stub and rebuilding (`portJson` is backlog).
- The widget tree is bounded (depth 16, 500 nodes, 256 bytes of text; the
  compact MCP tree keeps 200 nodes), so very large UIs are truncated, though
  `truncated: true` is reported.
- `memory` is only available with LVGL's builtin allocator; with clib or a
  custom allocator there is no monitor and the field is omitted rather than
  estimated.
- `--all-pages` cannot be combined with `--scroll` or `--max-heap-pct`
  (each page runs in its own process).
- Font auto-integration patches `ui_theme.c` / `CMakeLists.txt` using marker
  comments; a hand-edited theme or a non-template page table is rejected
  instead of guessed. The `common` subset adds roughly 3 MB of C source.
- `serve` and `watch` have no automated tests; the pixel baseline requires the
  local `D:/esps3_test/my_lcd` project and is skipped on public CI.
- The design documents under `docs/superpowers/` are historical (2026-11-08);
  font modes and preview timings there are out of date — README and code are
  the source of truth.
- The DSH bundle embeds absolute paths generated by `lvglui dsh install`;
  moving the checkout requires regenerating the patch and reinstalling the
  bundle. MCP schema changes require a DSH restart.
- UI-layer boundaries are a skill convention, not an enforced write fence;
  there is no audit of files the model edits.
- Not published to npm (`private: true`); the DSH bundle is installed from a
  local directory. A clean-machine install and a public CI run are still
  pending, which is why this remains a release candidate.

## [1.0.0-rc.1] - 2026-11-09

First release candidate. The tool is feature-complete for the documented
Windows + ESP-IDF 6.x + LVGL 9.x target, but is still a release candidate
until a clean-machine install and public CI run are confirmed.

### Added

- Project detection for existing ESP-IDF 6.x projects, including IDF and LVGL
  discovery from `lvglui.json`, build metadata and editor settings.
- `init` for adding a UI component and `lvglui.json` without overwriting
  existing project files.
- Headless rendering to `shot.png`, `tree.json` and `meta.json`, with
  deterministic frame ticking and a SHA-256 baseline.
- Compact LVGL widget tree for human and model inspection.
- Parameterized live preview with asynchronous rebuild, failed-load recovery
  and a visible foreground window.
- `doctor` diagnostics for project, display, toolchain and UI-layer hygiene.
- MCP stdio server with protocol negotiation and project defaults.
- DSH bundle: `lvglui` skill provider plus a stdio MCP client.
- Font modes: `labels`, `common` (GB2312 level-1 subset) and optional
  BYO FreeType runtime rendering.
- Bundled Noto Sans SC TTF and OFL license; `font add/off/status`.

### Changed

- The tool is no longer tied to `D:/esps3_test/my_lcd`; that project remains
  only as an optional integration baseline.
- Build and output directories moved under the target project's `.lvglui/`.
- The old `build.bat` / `build-cli.bat` scripts were removed in favor of
  generated, path-safe build scripts.

### Fixed

- Reusing a shared `.lvglui/build` directory after moving or cloning the tool
  no longer fails with a CMake source-directory mismatch; stale CMake/Ninja
  state is cleared while `lv_conf.h` is preserved.

### Security / licensing

- LVGLUI itself is AGPL-3.0-or-later.
- `ui-template/` and generated UI/configuration files carry the output
  exception in `LICENSE-EXCEPTION`.
- Noto Sans SC is SIL OFL 1.1; see `assets/fonts/OFL.txt` and `NOTICE`.

### Known limitations

- Windows 10/11 only.
- ESP-IDF 6.x and LVGL 9.x only; 16-bit color only.
- No interaction simulation (click, drag, animation) in headless renders.
- FreeType is BYO: no `esp_freetype`, partition table or filesystem image is
  provided; the preview host must have FreeType headers, library and DLL.
- Integration tests that need `D:/esps3_test/my_lcd` skip when it is absent.
- DSH bundle paths are generated for the current checkout; re-run
  `lvglui dsh install` after moving the tool directory.