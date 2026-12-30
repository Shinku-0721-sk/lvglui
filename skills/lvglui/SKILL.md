---
name: lvglui
description: 在 ESP-IDF 5.x / 6.x + LVGL 9.x 工程里编写或调整 UI 页面：用 LVGLUI MCP 渲染截图、读控件树、只改 UI 层，业务数据通过 ui_port 注入。
---

# LVGLUI：LVGL 页面编写

当用户要在 ESP32 工程里新增/修改 LVGL 页面、布局、控件、字体，或要看当前 UI 的 PC 预览时使用本技能。UI 是 C，写在工程的 `uiDir` 里；同一份源码会同时编进固件和 PC 预览。业务逻辑归用户，UI 只通过 `ui_port.h` 取数/发命令。

> 工具名说明：下文用通用工具名（`detect_project`、`doctor`、`init_ui`、`render_ui`、`replay_scene`、`build_ui`、`font`、`preview_ui`）；不同客户端可能会为工具名自动加上服务器前缀（例如 `lvglui:render_ui` 或 `mcp__<server>__render_ui`），以客户端实际显示的名称为准。

跨目录调用：每次工具调用都可显式传 `project` 参数（字符串，工程根目录）；也可以在启动 MCP Server 时通过 `--project <dir>` 或环境变量 `LVGLUI_PROJECT` 指定默认工程目录。默认工程目录的优先级是：`project` 参数 → `--project <dir>` → `LVGLUI_PROJECT` → Server 的当前工作目录。

## 先确认工具看到了正确的工程

1. 调 `detect_project`，确认：
   - `root` 是目标工程；
   - `uiDir` 是 UI 目录；
   - `entry` 是入口函数（如 `sensor_ui_create`）；
   - `idf` 是 5.x（≥ 5.0）或 6.x，`lvgl` 是 9.x，`display` 是预期分辨率。
2. 调 `doctor`。有 `fail` 先修：
   - `uiDir`/`entry` 只是 `warn` 且提示 `lvglui init` 时，说明 UI 还没注入，继续第 3 步即可；
   - IDF/LVGL 版本不对：让用户改工程，不要自己拉组件；
   - 工具链缺失：Windows 可运行 `lvglui setup`（非交互终端加 `--yes`，支持 `--dry-run`/`--url`/`--sha256`）一键下载并校验安装绿色 WinLibs MinGW-w64 GCC，或手动解压 `w64devkit` / 安装 Clang / `zig cc` / VS2022 MSVC；Linux/macOS 运行 `lvglui setup` 查看对应包管理器安装命令（`apt`/`brew`）；
   - 平台头文件：UI 里只能 include LVGL 和 UI 自己的头；
   - 缺分辨率：让用户给 `--width/--height` 或在 `lvglui.json` 写 `display`。
3. 工程还没有 UI 骨架时，调 `init_ui`（显式传 width/height，除非已有 `lvglui.json`/sdkconfig）。它只新增 `uiDir`、`lvglui.json` 和独立的 `components/ui_port/`（`include/ui_port.h` + `ui_port_impl.c`），返回接入片段；把片段交给用户粘到 `main`，**不要**自己改 `main/`。若工程已有 `components/ui_port/`（真实硬件工程的业务代码），`init_ui` 会原样保留、零字节修改，在 `skipped` 里报告并跳过该组件，只补缺失的 `app_ui`/`lvglui.json`；`uiDir` 里已有冲突源码时仍会被拒绝。

## AI 极速调试三步法（省轮次 + 省 Token）

改逻辑、调布局、验多步交互时**不要**每步都传 base64 大图或手动翻 `taps/step-N.json`，按这三步跑最省轮次和 Token：

1. **开发 / 调逻辑与手势连招阶段**：单次 `render_ui` 一次带齐 `includeImage: false`、`treeMode: "interactive"`、`gestures`（用 `@name` 跨页免算坐标）和 `expect` 自动断言：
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
   这一步返回 **0 个 `image` 块**、精简扁平交互树、每步自动计算的 `stepDiffs`（含 Step 1 相对初始帧 Step 0 的变化，以及整页切换的 `screenChanged: true` + `visibleTargets`）和结构化 `assertions`。磁盘上仍照常生成 `shot.png` / `tree.json` / `taps/step-N.*`。
2. **看 `stepDiffs` 与 `assertions` 精准修复**：直接依据 `assertions.results[].failures`（`expected` vs `actual`）和 `stepDiffs[].changes` 定位问题改 C 代码，重复第 1 步直到 `assertions.ok === true`（仅做纯断言回归时甚至可用 `treeMode: "none"`）。
3. **终检视觉阶段**：交互与断言全部通过后，再调 1 次 `render_ui({ allPages: true })`（默认 `includeImage: true`、`treeMode: "compact"`）抽查 `shot-sheet.png` 总览图，确认对齐、颜色、裁剪与中文字体渲染。

## 写页面的流程

1. 读 `uiDir` 里现有的 `ui.c`、`ui.h`、`ui_theme.h` 和 `pages/`，以及同级的 `ui_port` 组件（`ui_port.h` 在那），沿用既有命名和风格。
2. 涉及新页面、新数据源或跨文件改动时，先给出一个短计划（页面结构、控件、数据来源、中文字体），等用户确认；单个页面的布局微调直接改，不必等确认。
3. 只改 `<uiDir>/**`，以及同级的 `components/ui_port/include/ui_port.h` 与 `<uiDir>/src/ui_port_stub.c`：
   - `ui_port.h` 只做追加声明，不改已有签名/类型；
   - `ui_port_stub.c` 只改 `#ifdef LVGLUI_HOST` 内的预览值；如需零重编测试多组边界态，可 `#include "ui_mock.h"` 读取 `lvglui_mock_num/bool/str/has`；
   - `ui_port_impl.c` **只读**。缺 getter 时在报告里写清“固件需在 `ui_port_impl.c` 补 `ui_port_xxx()`（`return <已有数据>;`）”，不要替用户实现业务。
   新增页面放在 `<uiDir>/src/pages/<name>.c`，在 `ui.c` 里挂载。
4. 布局用 flex/grid；尺寸用 `lv_pct` 或相对常量；不要写死与屏幕分辨率无关的像素；屏幕尺寸以 `ctx.display`/`lvglui.json` 为准。
5. 每个业务要读/改的控件用 `lv_obj_set_name()` 起名（契约）；名字用英文 snake_case，如 `val_temp`、`btn_save`。
6. 中文文本不要依赖 LVGL 自带的 CJK 子集；用 MCP 的 `font` 工具生成工程字体（`action:"add"`，参数同 `lvglui font add`，默认 `--preset noto-sans-sc --size 16`；工程默认 `font.mode=off`）。动态中文（设备名/用户输入）用 `dynamic:"common"`；任意中文/大字符集用 `dynamic:"freetype"`（用户需自带 `esp_freetype` 与文件系统，TTF 走 `fsPath`）。工具会返回 `created/updated/removed`，报告里说明改了哪些文件；字号是全局的，改完重新 render 看布局。缺字看 `font` 的 `status`。不要在 UI 里 include 字体源文件。
7. 调 `render_ui`（默认不传 `rebuild` 即可：按源码/配置指纹智能增量编译，零改动直接复用 `shot.exe`；`rebuild:true` 强制重编，`rebuild:false` 跳过编译），按需使用瘦身与断言参数：
   - `includeImage`（默认 `true`）：设为 `false` 时磁盘照常生成 PNG，但 MCP 响应不附带 base64 `image` 块（保留 `pngPath` / 多页 `sheetPath`），省掉多模态图片 Token；
   - `treeMode`（默认 `"compact"`）：`"compact"` 返回标准紧凑树；`"interactive"` 仅保留有 `name`、非空 `text`、交互/状态字段（`clickable`/`checked`/`value`/`scrollX`/`scrollY`）或 `clip`/`overflow` 告警的精简扁平节点；`"none"` 省略 `tree` 字段仅保留 `treePath`；
   - `expect`（可选数组，最多 64 条）：每条可指定 `step`（1-based 手势步号；省略时有手势取最后一步、静态帧取当前帧）、`target`（控件名，兼容 `"@btn_ok"` 与 `"btn_ok"`；仅断言 `shaChanged` 时可省略），以及 `exists` / `hidden` / `text` / `textContains` / `checked` / `value` / `valueMin` / `valueMax` / `scrollYMin` / `scrollYMax` / `scrollXMin` / `scrollXMax` / `shaChanged`。断言失败时渲染产物与诊断照常返回，结果放在 `assertions: { ok, passed, failed, results }`；
   - `mock` / `mockFile`（可选，零重编运行时假数据注入）：在 `ui_port_stub.c` 的 `#ifdef LVGLUI_HOST` 内 `#include "ui_mock.h"` 调用 `lvglui_mock_num`/`lvglui_mock_bool`/`lvglui_mock_str`/`lvglui_mock_has`（或 `ui_mock_get_int`/`ui_mock_get_double`/`ui_mock_get_bool`/`ui_mock_get_str`），即可通过 `render_ui` 的 `mock`（平面键值对象，最多 128 项）或 `mockFile`（JSON 文件路径）直接切换正常态/爆表/负温/断网等场景，Fast Skip 100% 命中（`buildMs === 0`），绝不触发重编；实际注入时 `meta.mock` 记录本次键值；时间轴 `gestures` 还支持中途动态切换 Mock（字符串 `"mock:{...}"`、`"mock-replace:{...}"`、`"mock:@file.json"`、`"mock_clear"`，或对象 `{ "type": "mock", "mock": { ... }, "merge": true }` / `{ "type": "mock_clear" }`），每次切换后推进 1 帧确定性刷新；
   - `simCommand` / `simDurationMs` / `simTimeoutMs` / `tickMs`（可选，双向闭环实时仿真与无损环形消息队列）：`render_ui` 可传 `simCommand`（非空字符串数组，如 `["node", "sim_sensor.mjs"]`，无 shell 启动）、`simDurationMs`（`1..600000`）、`simTimeoutMs`（`100..120000`）与 `tickMs`（`1..33`）；模拟进程走 `lvglui-sim-v1` JSONL 管道经由 Node 居中锁步桥接（`shot.exe --sim-live` ↔ Node ↔ 脚本）推送 `set` 增量键值与 `push` 队列消息，同时 UI 在 `#ifdef LVGLUI_HOST` 下调用 `ui_mock_emit_int`/`double`/`bool`/`str` 发出的控制指令会实时回传至脚本的 `wait()` / `run_tick()` / `runTick()`，并返回 `sim.mode`、`emittedEvents`、`emittedCount`、`emittedDropped`、`emittedTopics`；UI 桩在 `lv_timer` 回调中用 `ui_mock_pop_msg` / `ui_mock_pop_msg_by_topic` / `ui_mock_msg_count` / `ui_mock_msg_dropped` 按 FIFO 顺序无损消费（固定容量 1024，零堆分配，不丢包）；配合 `saveScene` 会将纯数据 `simTrace` 与 `simMeta` 烘焙进剧本，脱机 `replay_scene` 不再拉起外部进程且可 100% 复现像素与 `emittedEvents`；薄 SDK 零安装开箱即用：Python 脚本直接 `from lvglui_sim import send, push, wait, last_events, poll_events, emit, done, run_tick, seed, duration_ms, tick_ms`（`sdk/python/lvglui_sim.py`），Node 脚本可 `await import(process.env.LVGLUI_SDK_NODE_URL)` 导入 `sdk/node/lvglui_sim.mjs` 使用对称的 `send` / `push` / `emit` / `wait` / `lastEvents` / `pollEvents` / `done` / `runTick` API（`wait()` 保持布尔返回值兼容，事件经 `last_events()`/`poll_events()`/`lastEvents()`/`pollEvents()` 深拷贝读取；Node `runTick` 统一传 `(t, dt, events)`，Python `run_tick` 严格保持 `(t)` / `(t, dt)` / `(t, dt, events)` 位置契约、`*args` 传 3 参），`--sim` 启动子进程时自动把 `<toolRoot>/sdk/python` 追加到 `PYTHONPATH` 末尾并注入 `LVGLUI_SDK_DIR` / `LVGLUI_SDK_NODE` / `LVGLUI_SDK_NODE_URL`，默认 `PYTHONDONTWRITEBYTECODE=1`；运行时访问覆盖会解析到 `meta.sim.coverage`（`accessedKeys` / `missingKeys` / `unusedKeys` / `accessedTopics` / `missingTopics` / `unusedTopics` / `emittedTopics`）与 `sim.warnings`（`[sim-missing]` / `[sim-unused]`），`render_ui` / `replay_scene` 可传 `strictSim: true`（`render_ui` 需配合 `simCommand`，`replay_scene` 需剧本含 `simTrace`），存在 UI 读取但模拟未提供的 `missingKeys` / `missingTopics` 时返回 `stage: "strict-sim"` 失败，仅多发未使用的 `unusedKeys` / `unusedTopics` 仍通过并告警；
   - `seed`、`saveScene`、`saveOnFail` 与 `replay_scene`（确定性剧本存档、回溯与分叉）：`render_ui` 可传 `seed`（uint32，默认 `1`）固定 `rand()` 随机序列，并通过 `saveScene`（名称或路径，与 `allPages` 互斥）保存 `lvglui-scene-v1` 剧本到 `<project>/.lvglui/scenes/<name>.json`，或用 `saveOnFail` 在断言/堆预算失败时自动保存现场；调用 `replay_scene`（`list: true` 列出剧本，或传 `scene`、`toStep`、`branchSteps`、`branchMock`、`verify`、`saveAs`）即可在 Fast Skip（`buildMs === 0`）下按干净的 `shot` 进程确定性重放、回到任意步或分叉验证，并自动对比 `fingerprintMatch`、`pixelMatch` 与 `virtualTimeMatch`；
   - `tree` 的 `name/cls/x/y/w/h/text/value` 用来核对布局和文字；`absX/absY` 是相对屏幕的绝对坐标（`x/y` 相对父容器）；可滚动容器另有 `scrollX`/`scrollY` 偏移，用来确认拖拽/滑动是否真的滚动了容器；
   - 图片用来看溢出、对齐、颜色、中文是否正确；
   - 有编译错误先按 `diagnostics` 第一条修，不要猜 LVGL API；
   - `warnings` 里的自动静态诊断会直接在无图模式下一次报出六类问题：`[clip]`（越界/裁剪）、`[low-contrast]`（基于 RGB565 帧缓冲采样的低对比度隐形文字，WCAG < 2.5）、`[overlap]`（同级语义/交互控件意外重叠）、`[tiny-target]`（可点击热区 < 20×20px）、`[duplicate-name]`（同屏可见控件重复 `@name`）与圆屏模式下的 `[round-clip]`（内容或交互控件四角越出内切圆安全区），并在 `meta.json.warnings` 与 `render_ui` 返回中稳定透传（即使 `includeImage: false` + `treeMode: "none"`）；先修完告警再交付；`artifact.sha256` 是本次截图的指纹，比较时只认它，不要拿 out 目录里旧文件猜；
   - 同时看 `memory.lvgl`（`usedPct`/`maxUsed`）和 `budget`，别为了观感把堆吃超；
   - `--frames` 每帧推进 33 ms：70 帧≈2.3 s，足以看到 1 s 定时器的第二次触发；验证周期刷新就多跑几帧，不要只看默认 12 帧的首屏。
8. 改完再 render，直到截图合理；最后报告改了哪些文件、截图路径、剩余 warning。
9. 多页界面：如果 UI 组件实现了 `ui_page_count/ui_page_name/ui_page_show`，用 `render_ui` 的 `allPages:true` 一次看全部页（返回 contact sheet，每页图在 `pages[]`），或用 `page:"<name>"` 单看一页（`render_ui` 的数字页号从 0 开始，与 `allPages` 顺序一致；`preview_ui` 的数字页号从 1 开始，与窗口标题栏一致）。页面表在 `<uiDir>/src/ui_pages.c`，新增页只往表里加一行 + 加 `include/pages/x.h` 与 `src/pages/x.c`。页面里创建的 `lv_timer` 不随屏幕对象销毁，清理规则见“业务边界”。
10. 用户想边改边看时调 `preview_ui`（仅 Windows 原生 Win32 预览窗；Linux/macOS 请使用 `lvglui serve` 浏览器热重载预览；需要看得见就传 `topmost:true` 让它置顶；圆屏工程或临时预览可传 `shape:"round"` 启用圆形表圈遮罩）；保存 UI 源码后窗口约 1 秒自动重建并刷新，失败会保留上一版画面。窗口内左键支持点击、长按、拖拽滑块与列表滚动，滚轮穿透到光标下可滚容器；键盘支持 `Enter`/`Tab`/`Shift+Tab`/`Backspace`/`Delete`/`Alt+方向键` 驱动按键焦点，鼠标 `Shift+滚轮` 旋转旋钮、`Shift+左键` 按压/长按旋钮；拖拽标题栏、右键/中键或 `Alt+左键` 可移动窗口。传入 `simCommand`（CLI `lvglui preview --sim "node examples/demo-sensor/sim_sensor.mjs" --sim-loop`，可选 `simDurationMs`/`simTimeoutMs`/`tickMs`/`simSpeed`/`simLoop`）可在预览窗启用 **实时双向闭环仿真**（经后台桥接 `core/preview-sim-bridge.mjs` 连接 `preview.exe --sim-live` 与外部脚本：窗口手点按钮/拖滑块产生的 `ui_mock_emit_*` 实时触发脚本重算并推回画面；脚本异常时窗口保持可交互并显示 `LIVE SIM ERR · Ctrl+R RETRY`），播控热键：`Ctrl+P` 暂停/继续（`DONE` 时从 `t=0` 重播）、`Ctrl+R` 重播并热重启外部脚本、`Ctrl+.` 暂停单步、`Ctrl+[` / `Ctrl+]` 调速（`0.25x`/`0.5x`/`1x`/`2x`/`5x`/`10x`）、`Ctrl+L` 切换循环播放。若返回 `BUILD_BUSY`（预览 watcher 与 CLI/MCP 共用一把构建锁），用 `preview_ui {stop:true}` 关窗后重试；不要杀进程或删 `.lvglui/build/`。

## 业务边界（硬约束）

- `doctor` 的 `writable` / `appendOnly` / `readonly` 三项就是当前工程的边界清单（约定，不强制）；先看它再写文件。
- UI 只依赖 LVGL 和 UI 自己的头（`ui.h`、`ui_port.h`、`ui_theme.h` 等）；**禁止** `#include "esp_..."`、`freertos/...`、`driver/...`、`nvs...`。
- 业务数据/命令只通过 `ui_port.h` 的 `ui_port_*` 函数。UI 不直接读传感器、不写 NVS、不建任务、不调 `vTaskDelay`。
- 默认不创建 `lv_timer`：动效用 `lv_anim`（随对象删除自动清理），数据变化直接更新控件。
- 确实需要周期刷新时，一个页面至多一个 timer：在页面入口创建、句柄存 static，并在页面根的 `LV_EVENT_DELETE` 里 `lv_timer_delete`；不要每个控件各建一个。页面可能被反复创建时，先确认旧 timer 已删除。
- timer 回调里只读 `ui_port_*` 和更新控件：不 `delay`、不阻塞、不建/删屏幕或控件；回调可能在页面已隐藏或销毁后触发，访问控件前先确认页面仍有效。
- `ui_port.h` 可追加声明、`ui_port_stub.c` 可加 host 桩；`ui_port_impl.c` 只读。数据在工程里根本不存在时（例如没有分贝传感器），先问用户口径与来源，只做 UI + 声明 + 桩，并说明“固件缺实现会链接失败”，不要编造数据或采集逻辑。

### 内存预算（硬约束）

- 预览和固件共用 LVGL 的 builtin 堆（`lv_conf.h` 的 `LV_MEM_SIZE`，通常 64 KB）。`render_ui` 返回的 `memory.lvgl` 是这个池的真实占用：`usedPct`、`maxUsed`、`usedCount`、`fragPct`；报告里可直接引用 `memory.lvgl.summary`（一句话结论），同时带上 `usedPct` 和 `maxUsed`。
- 用户给了上限时，把它传给 `render_ui` 的 `maxHeapPct`（1-100）。返回 `budget.exceeded: true` 时**不许交付**：先降级再截图，直到不超过上限；不要用“再加点装饰更好看”换内存。
- 没给上限时按默认线把握：`usedPct ≥ 70%` 视为偏紧，要在报告里说明；`≥ 85%` 视为不可交付，先优化或请用户明确同意。`fragPct` 持续偏高（>30%）时把大对象放到页面初期一次性创建，避免反复分配。
- 优化顺序：删装饰（阴影/模糊/渐变/过多圆角）→ 复用样式与对象 → 减少嵌套层级和控件数 → 缩小字号/字符集（`font add --dynamic labels`）→ 小图/少动画。优先保布局与可读性，不要用更多控件堆视觉效果。
- 只认 `memory.lvgl`；进程内存、设备端 `esp_get_free_heap_size` 都混了别的子系统，不能拿来说“UI 用了多少”。工程换成 clib/外部分配器时 `memory` 缺失，如实说无法测量，不要编数字。
- `ui_port_stub.c` 是 host 预览用的桩，全部包在 `#ifdef LVGLUI_HOST` 里；固件里是空 TU。真正的实现在 `components/ui_port/ui_port_impl.c`（独立组件，app_ui 依赖它）。**不要**把它放进 `main/`：链接顺序会导致 `undefined reference to ui_port_*`。
- 不改 `main/`、BSP、`sdkconfig`、工程级 `CMakeLists.txt`、`managed_components/`。
- 无头交互支持点击与 7 种高层手势（**同时支持绝对像素与运行时控件名 `@<name>` 跨页定位**）：`render_ui` 的 `taps: [{"x":120,"y":80,"waitFrames":2}]`（即 `render --tap x,y[,Nf|Nms]`）保持原样；`render_ui` 的 `gestures`（即 `render --gesture <spec>`）在同一个 LVGL 进程里按顺序执行，每步做完后执行该步的 `wait` 再落一套 `taps/step-N.png` + `taps/step-N.json`，`shot.png`/`tree.json` 是最后一步。同时自动采集初始帧 Step 0 基线（仅留在私有 scratch 目录），为每步计算 `stepDiffs`（写入 `meta.json.interaction.stepDiffs` 并在 MCP 返回顶层 `stepDiffs`）：含 `shaChanged`、同屏状态变化 `changes: [{ target, field, from, to }]`（覆盖 `text`/`checked`/`value`/`scrollX`/`scrollY`/`hidden`，单步上限 30 条）、以及跨页切换摘要 `screenChanged: true` + `visibleTargets`。7 种手势语法（CLI / MCP）、默认值与惯性区别：
  - `tap:<x>,<y>[,<wait>]` 或 `tap:@<name>[,<wait>]`：点击，`wait` 默认 0；MCP `{type:"tap",x,y|target,waitFrames?|waitMs?}`。
  - `longpress:<x>,<y>[,<hold>][,<wait>]` 或 `longpress:@<name>[,<hold>][,<wait>]`：按住触发 `LV_EVENT_LONG_PRESSED`，`hold` 默认 600ms（传值必须 >0），`wait` 默认 0；MCP `{type:"longpress",x,y|target,holdFrames?|holdMs?,waitFrames?|waitMs?}`。
  - `swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` 或 `swipe:@<name>,<dir>[,<dur>][,<wait>]`（`dir` 为 `up|down|left|right`）：快速滑动/甩动，`dur` 默认 200ms（必须 >0），到达终点直接松手保留速度，可触发 `LV_EVENT_GESTURE` 方向手势或可滚动容器惯性；MCP `{type:"swipe",x1,y1,x2,y2|target+dir,durationFrames?|durationMs?,waitFrames?|waitMs?}`。
  - `drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` 或 `drag:@<name>,<pct%|dir>[,<dur>][,<wait>]`（`pct%` 为 `0%..100%` 整数专为滑块定位）：精准拖拽，`dur` 默认 330ms（必须 >0），线性插值到达终点后原地按住 132ms（4 帧 settle）让 LVGL 惯性归零再松手，适合拖滑块或把容器滚到固定偏移；MCP `{type:"drag",x1,y1,x2,y2|target+(dir|percent),durationFrames?|durationMs?,waitFrames?|waitMs?}`。
  - `wait:<dur>`：只推进虚拟时钟并截图，不创建/触碰虚拟指针；`dur` 必填且必须 >0；MCP `{type:"wait",waitMs|waitFrames}`。
  - `key:<name>[,<wait>]`：物理按键事件（大小写不敏感：`up`/`down`/`left`/`right`/`enter`/`esc`/`next`/`prev`/`home`/`end`/`backspace`/`del`），按下 33ms 后松开并推进 `wait`（默认 100ms）；MCP `{type:"key",key,waitFrames?|waitMs?}`。
  - `enc:<+N|-N|press|longpress>[,<hold>][,<wait>]`：旋钮编码器事件（`+N`/`-N` 范围 `1..100`，默认 `wait` 100ms；`press` 固定 `hold` 60ms、默认 `wait` 150ms；`longpress` 默认 `hold` 600ms、`wait` 150ms）；MCP `{type:"enc",action:"turn"|"press"|"longpress",steps?,holdFrames?|holdMs?,waitFrames?|waitMs?}`。
  - 屏幕形状：`lvglui.json` 的 `display.shape` 支持 `"rect"`（默认）或 `"round"`，`init_ui`/`render_ui`/`replay_scene`/`preview_ui` 均支持可选 `shape` 参数（`init_ui` 仅在 `"round"` 时写入配置；`render_ui`/`replay_scene`/`preview_ui` 临时覆盖本次渲染/重放/预览，不改配置文件）。圆屏模式在输出图与预览窗绘制纯黑遮罩和 1px `#3a3f47` 深灰表圈环，并自动开启 `[round-clip]` 越界诊断。
  - `@<name>` 目标仅允许 `[A-Za-z0-9_.-]{1,64}`，需开启 `LV_USE_OBJ_NAME=1`，在当前活动屏（其次 `lv_layer_top()`）运行时解析；目标不存在、自身/祖先隐藏或完全位于屏外时会原子报错并保留上一版输出。
  - 时长统一用 `<N>f`（N×33ms）或 `<N>ms`；像素模式起终点不能重合。`--tap` 与 `--gesture` 可按 argv 顺序交错混排；MCP 单次只能用 `taps` 或 `gestures` 之一，同时传会报 `stage: "taps"`。`meta.interaction.steps` 记录每步 `type`、解析后的坐标与 `target`/`dir`/`percent`、时长（含 `*Frames`/`*Ms`）、`drag` 的 `settleMs: 132`、`atMs`、`releaseMs`（手势）、`captureMs`、相对 `png`/`tree` 与 `sha256`；`tree.json` 的可滚动控件带 `scrollX`/`scrollY`，`swipe` 后接 `wait` 可看到 `scrollY` 继续增大（惯性），`drag` 后接 `wait` 应保持不变（已消惯性）。限制：一轮最多 32 步（`--tap` 与 `--gesture` 合计）、总虚拟时间增量最多 330000ms（`drag` 计入 132ms settle）、坐标越界/起点终点重合/`hold` 或 `dur` ≤ 0 报错、不能与 `--all-pages` 同用；记录只表示输入已送入 LVGL，**不保证**命中控件或回调跑完（页面切换动画期间输入可能被屏蔽）。`ui_port` 运行时假数据注入已通过 `--mock <k=v>` / `--mock-file <json>`（MCP `mock` / `mockFile`）零重编支持，`preview_ui` 传 `mockFile` 后保存该 JSON 文件也会自动热切换数据；实时 `preview` 窗口已支持左键点击/长按/拖拽滑块与列表及滚轮滚动（拖拽标题栏、右键/中键或 `Alt+左键` 移动窗口）。点击与手势能力都编进 `shot.exe`：默认智能增量会自动感知 host 源码变化；只有复用旧二进制（`rebuild:false` 且产物不支持 gestures）才会在本次新建 scratch 里缺少每步产物，此时返回 **`stage: "taps"` 失败**并提示重编——不会静默成功（显式传 `rebuild:true` 可强制重编）；纯 `--tap` 序列仍用旧的 `--tap`/`--tap-out` 协议兼容老二进制。产物一致性：`render --tap/--gesture` 先把所有产物准备在输出目录内的私有 `.stage-*`，再一次性发布（`meta.json` 最后，且在被取代的旧 `step-N.*` 处理之后），所以本次调用失败（`stage: taps`/`encode`/`tree`/`publish` 等）时，输出目录里上一次成功的 `shot.png`/`tree.json`/`meta.json`/`taps/step-N.*` 逐字节不变，不会被误当成本次结果；序列变短时超出的旧 `step-N.*` 在发布阶段清理。不跟随链接：`taps/` 必须是普通目录，受管路径上是目录/symlink/junction 或其他非普通文件时会在读取或覆盖前拒绝。发布失败会回滚已发布文件，恢复不了的部分会连同备份位置一起报告，且该备份目录会被保留而不是清掉。该保证只覆盖单次调用正常结束或失败后可恢复的情况，不是崩溃、断电或并发写入下的事务保证。
- 不拉 LVGL 组件、不搭显示/触摸 bridge；这些是用户的前置工作。
- **不烧录、不碰串口**：禁止运行 `idf.py flash/monitor/erase-flash`、`esptool`、任何串口读写或 eFuse/分区表/bootloader 操作；工具本身也没有 `flash` 命令。用户要求烧板时，说明这是人工步骤：给出编译产物和 `idf.py -p <PORT> flash` 命令，由用户自己执行。原因：烧录本身可恢复，但未验证的业务逻辑可能驱动执行器（电机/加热/继电器），风险由固件内容决定，须由人把关。

## 典型页面骨架

```c
// <uiDir>/src/pages/home.c
#include "ui.h"
#include "ui_port.h"

lv_obj_t *page_home_create(lv_obj_t *parent) {
    lv_obj_t *root = lv_obj_create(parent);
    lv_obj_set_size(root, lv_pct(100), lv_pct(100));
    lv_obj_set_flex_flow(root, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_all(root, 12, 0);

    lv_obj_t *title = lv_label_create(root);
    lv_label_set_text(title, "环境");
    lv_obj_set_name(title, "title_env");

    lv_obj_t *temp = lv_label_create(root);
    lv_label_set_text_fmt(temp, "温度 %.1f °C", ui_port_get_temperature());
    lv_obj_set_name(temp, "val_temp");
    return root;
}
```

## 失败处理

- `doctor` 的 `fail`：先修配置/头文件/版本，不要绕过。
- 编译错误：读 `render_ui` 返回的 `diagnostics`，按文件:行修第一条；不要一次改很多处。
- `BUILD_BUSY`：另一个构建（通常是预览 watcher）正在写同一个 build 目录；`preview_ui {stop:true}` 后重试，不要删目录、不要归因于文件权限。
- 链接错误 `ui_port_*`：说明 `components/ui_port/ui_port_impl.c` 还没实现（或实现被挪进了 `main/`，链接顺序拉不进来）；报告缺失符号和需要补的那一行，不要替用户写业务，也不要改 `ui_port_impl.c`。
- 渲染成功但图片不对：先查 `tree` 的尺寸/文本，再查字体和 flex 参数；一次只改一个变量。
- 工具不可用：确认客户端的 MCP 配置指向正确的 `cli/lvglui-mcp.mjs`（Node 路径、`--project` 或 `LVGLUI_PROJECT`），重启客户端后再试；也可以直接回退到 `lvglui` CLI 命令（例如 `node cli/lvglui.mjs doctor --project <path>`、`node cli/lvglui.mjs render --project <path>`）。
