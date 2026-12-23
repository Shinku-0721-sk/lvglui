# lvglui — 在 PC 上预览任意 ESP-IDF + LVGL 工程

[English](README.en.md) | 简体中文

当前版本：`1.1.0`（Windows）。

`lvglui` 把工程里同一份 LVGL 界面源码编成 PC 程序：一张 PNG 给无头渲染/CI/模型看，一个窗口给你实时改。

它面向**已有的 ESP-IDF 6.x + LVGL 9.x 工程**：LVGL 组件、显示驱动、触摸 BSP 都由工程自己准备好；`lvglui` 只负责 UI 层的搭建、预览、截图和控件树。

它既是命令行工具，也是通用标准 MCP Server（`cli/lvglui-mcp.mjs`，`bin` 名 `lvglui-mcp`）与通用 AI Skill（[`skills/lvglui/SKILL.md`](skills/lvglui/SKILL.md)），可以接入 Claude Code、Orca、Codex、Cursor、Antigravity 等任意支持 stdio MCP 的客户端。

<p align="center">
  <img src="docs/showcase/sensor-dashboard.png" width="320" alt="lvglui 渲染的 240×320 环境监测面板">
</p>

<p align="center">一个 240×320 的 LVGL 页面，由 lvglui 在 PC 上渲染；源码见 <a href="examples/demo-sensor/">examples/demo-sensor</a>。</p>

## 前置条件

- Windows 10/11
- Node.js 22+
- Visual Studio 2022（C++ 桌面开发）
- ESP-IDF **6.x**（工具会从工程自己的 `build/project_description.json`、`.vscode/settings.json`、`lvglui.json` 或 `IDF_PATH` 发现它，不信任全局环境）
- 工程里已有可用的 LVGL **9.x**，并且显示/触摸已经能工作
- 界面 `.c` 只 include LVGL 和 UI 自己的头；**不要** include `driver/`、`esp_`、`freertos/` 等平台头

## 快速开始

```bash
# 1. 检查工程/LVGL/IDF/工具链（还没注入 UI 时只给 warn 和下一步提示，不算失败）
node cli/lvglui.mjs doctor --project D:/my_project --width 240 --height 320

# 2. 在现有工程里注入 UI 组件（只新增文件，不改现有文件）
node cli/lvglui.mjs init --project D:/my_project --width 240 --height 320

# 3.（可选）在模板工程里加一个页面：生成 .c/.h，追加注册行并更新 CMakeLists
node cli/lvglui.mjs new settings --project D:/my_project

# 4. 无头渲染 → .lvglui/out/shot.png + tree.json + meta.json
node cli/lvglui.mjs render --project D:/my_project

# 5. 实时预览窗口（改 UI 保存即重编，约 1 秒）
node cli/lvglui.mjs preview --project D:/my_project
```

`init` 会：

- 创建 `components/app_ui/`（或 `lvglui.json` 指定的 `uiDir`）和 `components/ui_port/`
- 创建 `lvglui.json`
- 在 stdout 打印一段接入代码；需要你把它粘到 `main` 里（通常替换原来的 `lv_screen_load(...)`）

如果 `components/ui_port/` 已经存在（真实硬件工程通常已经写了传感器/业务代码），`init` / MCP `init_ui`
会**原样保留它（零字节修改）**，把路径记在返回的 `skipped` 里，只补齐缺失的 `app_ui` 与 `lvglui.json`；
`app_ui` 里已有冲突文件时仍然拒绝，不会覆盖任何已有源码。

如果 `sdkconfig` 里能唯一推断出宽高，可以省略 `--width/--height`；推断不出时命令会失败，不会偷偷用 240×320。

## 目录

```
cli/                 CLI 入口 + 通用标准 MCP stdio Server（lvglui-mcp）
core/                工程发现、配置、IDF/LVGL、构建、渲染、诊断、DSH 适配安装
host/                PC 壳：窗口、计时、PNG、UI 树、ABI
skills/lvglui/       通用 AI Skill（SKILL.md，唯一真源）：LVGL UI 开发与视觉验收闭环
ui-template/         init 注入的 UI 组件模板
examples/            可复制的示例 UI（demo-sensor 等）
assets/              内置字体与第三方素材
dsh/                 可选 DeepSeek Harness 薄适配器（复用顶层 Skill 与同一个 MCP Server）
test/                node:test 单测 + 集成测试
```

产物只写 `<project>/.lvglui/build/` 和 `<project>/.lvglui/out/`：

- `build/`：`lv_conf.h`、`lvglui.cmake`、`build.cmd`、`build.log`、`shot.exe`、`preview.exe`、`ui.dll`
- `out/`：`shot.png`、`tree.json`、`meta.json`；指定 `--page` 时另写 `shot-<page>.png`、`tree-<page>.json`

共享构建缓存默认放在 `%LOCALAPPDATA%/lvglui/cache/`（含 `vcvars` 环境快照、工具链探测结果和按 LVGL 源码内容 SHA-256 跨工程复用的预编译 `lvgl-lib/` 静态库，默认保留 4 份 / 160 MB；缓存命中前校验 SHA-256，预编译构建失败会自动淘汰条目并回退源码编译）：

- `LVGLUI_CACHE_DIR`：覆盖用户级缓存根目录
- `LVGLUI_NO_CACHE=1`：禁用全部缓存读写
- `LVGLUI_LVGL_CACHE_MAX_ENTRIES`：覆盖 `lvgl-lib/` 最大保留条目数（默认 `4`）

## lvglui.json

```json
{
  "schema": 1,
  "idfPath": "E:/esp/v6.1/esp-idf",
  "lvglDir": "managed_components/lvgl__lvgl",
  "uiDir": "components/app_ui",
  "entry": "ui_start",
  "display": { "width": 240, "height": 320, "colorDepth": 16 },
  "build": { "dir": ".lvglui/build" },
  "font": { "mode": "off" }
}
```

- `idfPath` / `lvglDir` / `uiDir` 可相对工程根
- `entry` 是 UI 入口函数，默认 `ui_start`
- `colorDepth` 目前只接受 `16`
- `font.mode` 默认 `off`：不启用中文字体；`project` 用工程生成的子集；`cjk` 是 LVGL 自带 CJK 子集（覆盖不全，仅兼容旧配置）；`freetype` 用运行时 FreeType（用户自带组件与文件系统）
- `font.dynamic` 默认 `labels`：只生成 UI 字符串用到的字符；`common` 生成 GB2312 一级 3755 常用字 + UI 字符 + ASCII，适合动态中文；`freetype` 由运行时 FreeType 渲染
- `font.mode == "project"` 时，`font.file`/`font.size`/`font.name` 由 `font add` 写入；`font.mode == "freetype"` 时写 `font.file`/`font.size`/`font.fsPath`/`font.freetypeDir`；不要手改
- `build.dir` 只能指向工程内；默认 `.lvglui/build`

## UI 契约

```c
/* ui.h */
lv_obj_t *ui_start(lv_obj_t *parent);
```

- `parent == NULL`：创建并返回根 screen
- `parent != NULL`：在父对象里建页面，返回页面根

业务数据只通过 `ui_port.h`：

```c
/* components/ui_port/include/ui_port.h —— 业务实现在同组件的 ui_port_impl.c */
float ui_port_get_temperature(void);
float ui_port_get_humidity(void);
void  ui_port_set_relay(bool on);
```

- UI 层只声明/调用 `ui_port_*`，不碰业务状态
- `components/ui_port/` 是业务适配层：头文件 + 实现都在这里，`app_ui` 的 `CMakeLists.txt` 写 `REQUIRES ... ui_port`
- `app_ui` 里的 `ui_port_stub.c` 在 PC 构建时提供桩；固件构建时是空 TU
- 缺实现会在链接期报错，不会悄悄编过

> **不要把 `ui_port_impl.c` 放进 `main/`。** `libmain.a` 排在 `libapp_ui.a` 之前且只被扫描一次，
> 扫 main 时还没有人引用 `ui_port_*`，那个 .obj 不会被拉进来，后面 app_ui 需要时就报
> `undefined reference to 'ui_port_get_temperature'`。放进独立组件 `ui_port`（app_ui 依赖它）才对。

控件命名用 `lv_obj_set_name(obj, "val_temp")`（预览 `lv_conf.h` 强制开启 `LV_USE_OBJ_NAME`；固件侧也要开），渲染时 `tree.json` 和 PNG 一起给你。`tree.json` 里的 `x`/`y` 相对父容器，`absX`/`absY` 是相对屏幕的绝对坐标；可滚动控件还带 `scrollX`/`scrollY`（当前滚动偏移，像素）。若控件内容超出自身盒子、或子控件落在不滚动/不 overflow 的父容器之外，`render` 会在 `diagnostics.warnings` 里给出 `[clip] ...`，先看它再调布局。

**AI 的编辑边界**：`ui_port.h` 只允许追加声明（不改已有签名/类型），`ui_port_stub.c` 只允许改 `#ifdef LVGLUI_HOST` 内的预览桩，`ui_port_impl.c` 只读。AI 需要新 getter 时应报告“固件需在 `ui_port_impl.c` 补哪一行”，而不是替用户实现业务；`doctor` 会检查头文件声明与实现是否漂移，缺实现时明确提示固件会链接失败，并在 `writable` / `appendOnly` / `readonly` 三项里打印这份边界清单（约定，不是强制）。

## 多页界面

默认只渲染入口 `ui_start()` 返回的那一屏。要让工具按页渲染，UI 组件里再实现三个函数（可选契约，签名固定，不需要共享头文件结构）：

```c
/* ui_pages.h */
int         ui_page_count(void);
const char *ui_page_name(int index);              /* 稳定 id，用作文件名 */
lv_obj_t   *ui_page_show(int index, lv_obj_t *parent);
```

`ui_page_show(index, NULL)` 自己创建根 screen 并加载它；`parent` 非 NULL 时只在该对象里建页，不要 `lv_screen_load`。

```bash
lvglui render --all-pages          # 每页 shot-<name>.png + tree-<name>.json，另出 shot-sheet.png 总览
lvglui render --page settings      # 只渲染这一页，并额外写 shot-settings.png / tree-settings.json
lvglui render --scroll 120         # 先把内容滚到 120px 再截图（可视区与固件同一套裁剪）
```

- 总览图按 `meta.json` 的 `pages` 顺序排：≤4 页两列，否则四列，格间距 8px，底色 `#101820`，不放文字标签
- `meta.json` 里 `pages[]` 有每页的 `name/png/sha256/bytes/nodes`，`allPages: true`
- 一个 `_page_` 函数都不实现时，行为与今天完全一致；只实现一部分会直接报“契约不完整”，不会拖到链接期
- 每页单独起一个 `shot.exe` 进程，避免复用 LVGL 引擎产生悬空指针
- 页面里自己创建的 `lv_timer`/`lv_anim` 不会随屏幕对象销毁：如果页面可能被销毁（设备侧切页、任何删屏逻辑），把句柄存下来并在页面根的 `LV_EVENT_DELETE` 里删掉，或只让回调写数据、不直接抓页面内控件。预览窗口会缓存页面、不删旧屏，正是为了兼容这类工程

`init` 生成的模板自带 `ui_pages.c`（默认一页 `home`）。用 `new` 加页面会自动生成 `include/pages/<name>.h` 和 `src/pages/<name>.c`，把注册行追加到页面表末尾，并在组件用显式 `SRCS` 时把新 `.c` 加进 `CMakeLists.txt`。改动前备份到 `.lvglui/backup/`；页面表或 `CMakeLists.txt` 的结构不认识时直接报错，不会猜着改，失败会自动回滚。只支持 `init` 生成的模板（页面表是单行 `{ "name", ui_page_xxx_create },` 形式）。

## 中文字体

默认不启用中文字体。需要时运行：

```bash
# 固定文案：只生成 UI 里出现的字符
lvglui font add --project D:/my_project --preset noto-sans-sc --size 16

# 动态中文：生成 3755 个 GB2312 一级常用字 + UI 字符 + ASCII
lvglui font add --project D:/my_project --preset noto-sans-sc --dynamic common --size 16

lvglui font status --project D:/my_project
lvglui font off --project D:/my_project
```

`labels` 模式生成的文件最小、字形最好；`common` 模式覆盖常用中文，适合状态文字、设备名、用户输入等运行时才确定的文本。16px 4bpp 的 common 字体 C 文件约 3 MB，实际占用取决于链接器裁剪。

`labels` 模式会扫描 `uiDir` 里的 C 字符串字面量，用工具自带的 Noto Sans SC 只生成这些字符的子集；`common` 模式会额外加入 GB2312 一级常用字：

```text
components/app_ui/fonts/ui_font_noto_sc_16.c       # labels
components/app_ui/fonts/ui_font_noto_sc_16_common.c # common
components/app_ui/include/ui_font.h
```

预览和固件编译同一个 `.c`。模板工程有 `src/ui_theme.c` 时自动挂到主题；已有工程没有主题文件时，会生成 `src/ui_font_apply.c`，预览自动应用，固件需在 `ui_start` 之后调用一次：

```c
lvglui_apply_font(lv_screen_active());
```

字体原件和 OFL 许可证在 `assets/fonts/`。`font status` 会报告缺字；改完 UI 文案后重新跑一次 `font add`。`font add` 会列出 `created` / `updated` / `removed` 的文件；字号是全局的，改字号会重排所有使用该字体的文本，改完重新 render 确认布局。

### FreeType（可选高级模式）

需要任意中文、不想每次改文案都重新生成子集时，用 FreeType 运行时渲染。这是 BYO 模式：工具只复制 TTF、生成配置和 apply 代码，不提供 `esp_freetype`、分区表或 SPIFFS 镜像。

```bash
lvglui font add --project D:/my_project \
  --dynamic freetype \
  --font D:/fonts/NotoSansSC-Regular.ttf \
  --fs-path A:/fonts/NotoSansSC-Regular.ttf \
  --freetype-dir E:/freetype
```

- `--font`：TTF/OTF 源文件；会复制到 `components/app_ui/fonts/`。
- `--fs-path`：固件运行时路径（通常是 SPIFFS/FATFS 挂载点），默认 `A:/fonts/<文件名>`。
- `--freetype-dir`：**预览端** FreeType 安装前缀（含 `include/freetype2` 与 `lib`）；不传则让 CMake 在系统路径里找。

固件侧需要：`LV_USE_FREETYPE=1`、`esp_freetype`（或等价实现）、TTF 已烧进 `fs-path` 指向的文件系统。预览侧需要主机 FreeType 头/库；Windows 上还要把 `freetype.dll` 所在目录加入 `PATH`，否则渲染会报找不到 DLL。

生成的 `src/ui_font_apply.c` 在 `LVGLUI_FONT_PATH` 下创建字体；主机构建会用工程内 TTF 绝对路径覆盖该宏，固件用 `fs-path`。没有 `ui_theme.c` 的工程，固件仍需在 `ui_start` 后调用：

```c
lvglui_apply_font(lv_screen_active());
```

FreeType 不生成 `.c` 字库，工程体积小，但运行时占 RAM、首次渲染有解析成本；字符集不受限。`font off` 会删除复制的 TTF、apply 代码和配置项。

## 命令

| 命令 | 作用 |
| --- | --- |
| `render` | 编译 + 跑 12 帧 + 输出 PNG/tree/meta（默认命令） |
| `build` | 只编译 host 渲染器（冷启动会自动生成 `.lvglui/build/lv_conf.h`） |
| `watch` | 监听 `uiDir` 的 `.c/.h`，防抖 300ms 后重渲 |
| `serve` | HTTP + SSE 预览（`127.0.0.1:8765`，占用自动 +1） |
| `preview` | 打开实时窗口；保存→重编→换 `ui.dll`，失败保留旧画面；窗口可拖到任意位置并记住；多页可用 `PgUp/PgDn`、`←/→` 或 `1`–`9` 切换；`--topmost` 置顶 |
| `init` | 注入 UI 组件骨架和 `lvglui.json` |
| `new <name>` | 在 `init` 的模板工程里新增页面：生成 `.c/.h`、追加页面表、同步显式 `SRCS`；写前备份，失配即报错 |
| `font add` | 生成工程字体：默认 labels 子集，`--dynamic common` 常用字大子集，`--dynamic freetype` 运行时 FreeType |
| `font off` | 移除工程字体、主题挂载和 CMake 条目 |
| `font status` | 查看字体模式、字符数和缺字 |
| `doctor` | 检查工程、IDF/LVGL 版本、工具链、显示配置、平台头、UI 写入边界（可以在 `init` 之前跑：UI 还没注入时给 warn 和下一步提示） |
| `dsh install` | 生成可选 DeepSeek Harness 适配器用的 `dsh/cordis.patch.yml` 并打印安装命令 |
| `help` | 帮助 |

常用选项：

- `--project <dir>`：工程目录（默认 `LVGLUI_PROJECT` 或 cwd）
- `--width/--height`：显示尺寸；工程没配置时必填
- `--frames <n>`：渲染帧数，默认 12
- `--out <dir>`：输出**目录**（不是 PNG 文件路径）
- `--no-build`：复用已有 `shot.exe`（shot 缺失时会自动构建）
- `--rebuild`（`--force-build` 同义）：`render` 强制走构建流程；默认不传时按源码/配置指纹智能增量编译，零改动直接跳过构建（`buildMs=0`），任何文件变化都会自动回退完整构建。不能与 `--no-build` 同用
- `--page <name|n>`：`render` 只渲染某一页（数字页号从 0 开始，与 `--all-pages` 的渲染顺序一致）；`preview` 用它作为启动页（页名，或从 1 开始的页号，与标题栏和 `1`–`9` 键一致；需要 `ui_page_*` 契约）
- `--scroll <spec>`：`render` 先滚动再截图，写入 `meta.json.scroll`；`120` 滚当前屏第一个可竖滚对象，`name=120` 指定控件，`name=bottom`/`name=top` 跳到端点（需要控件设置 `lv_obj_set_name`）；不能和 `--all-pages` 同用
- `--tap <x,y[,Nf|Nms]>`：`render` 按绝对坐标点击序列；可按顺序重复，不能和 `--all-pages` 同用
- `--gesture <spec>`：`render` 执行高层手势（`tap`/`longpress`/`swipe`/`drag`/`wait`），可与 `--tap` 按 argv 顺序混排；时长用 `<N>f` 或 `<N>ms`；不能和 `--all-pages` 同用
- `--max-heap-pct <1-100>`：`render` 后检查 LVGL 堆使用率，超过上限时 `meta.budget.exceeded` 为 `true`（退出码仍 0，供 MCP/skill 判定“先优化再交付”）；不能和 `--all-pages` 同用
- `--stop`：关闭本工具启动的预览窗口（只用于 `preview`；MCP 用 `preview_ui { stop: true }`）
- `--all-pages`：渲染所有页，另出 `shot-sheet.png` 总览
- `--topmost`：`preview` 窗口置顶（开着窗口时也可随时按 `Ctrl+Alt+T` 切换）
- `--json`：`render/build/doctor/new/preview` 只向 stdout 输出 JSON，日志走 stderr
- `--no-render`：`init` 后不做空白页渲染
- `--dry-run`：`new` 只报告会创建/修改哪些文件，不落盘
- `--preset noto-sans-sc`：`font add` 使用工具自带字体
- `--size 8..64`：字体像素大小
- `--chars "保存"`：额外加入字体的字符（仍会合并 UI 字符串）
- `--dynamic labels|common|freetype`：`labels` 只收 UI 字符（默认）；`common` 加 GB2312 一级 3755 常用字；`freetype` 用运行时 FreeType
- `--font <ttf>`：`font add` 的源字体文件（默认工具自带 Noto Sans SC）
- `--fs-path A:/fonts/x.ttf`：FreeType 固件运行时路径
- `--freetype-dir <prefix>`：预览端 FreeType 安装前缀
- `--name ui_font_xxx`：生成字体符号名

退出码：`0` 成功，`1` 构建/渲染失败，`2` 用法/配置错误，`3` 运行时/IO 错误。

### 无头点击与手势序列

```powershell
lvglui render --tap 120,80,2f --tap 40,200,100ms --json
```

点击坐标是屏幕绝对像素，左上角为 `(0,0)`；越界会报错。工具先选页（`--page`）、应用 `--scroll`（若指定），再跑 `--frames` 指定的预热帧，然后在同一个 LVGL 进程中按顺序送入 pointer 按下和抬起。每次抬起后可等待 `Nf`（每帧 33 ms）或 `Nms`（毫秒），省略则不等待。等待只推进 LVGL 虚拟时钟，以 33 ms 为步长，加上最后不足一帧的余数；它不是实际休眠，也不保证动画已经结束。

每步等待结束后输出 `taps/step-N.png` 和 `taps/step-N.json`；`shot.png` / `tree.json` 对应最后一步。`meta.json` 和 CLI JSON 的 `interaction.steps` 记录坐标、虚拟点击时间 `atMs`、截图时间 `captureMs`、等待时间、相对输出路径和 PNG 哈希。MCP `render_ui` 使用 `taps: [{"x":120,"y":80,"waitFrames":2},{"x":40,"y":200,"waitMs":100}]`，返回最终 PNG 和同一份记录；中间文件保存在输出目录。

一轮最多 32 次点击，总等待最多 330000 ms；不能与 `--all-pages` 同用。记录表示输入已送入 LVGL，不保证命中可点击控件或触发业务动作；页面切换动画也可能暂时屏蔽输入。实时预览窗口仍不接收鼠标点击/手势，也不支持 `ui_port` 状态注入。若复用的 `shot.exe` 无点击/手势支持，去掉 `--no-build` 重编（纯 `--tap` 序列仍兼容旧的 `--tap` 协议）。

#### 5 种高层手势（`--gesture` / MCP `gestures`，支持 `@name` 跨页定位）

```powershell
lvglui render --gesture tap:@btn_count --gesture tap:@btn_goto_page2 `
  --gesture longpress:@btn_reset,600ms --gesture drag:@slider_val,20% `
  --gesture swipe:@list_items,up --json
lvglui render --gesture longpress:185,80,600ms,200ms --json
lvglui render --gesture drag:145,28,225,28,330ms
lvglui render --gesture swipe:70,190,70,50 --gesture wait:300ms
lvglui render --tap 70,302 --gesture wait:200ms
```

手势解析与时间预算校验在 `core/gestures.mjs`；除屏幕绝对像素外，也支持运行时控件名 `@<name>` 跨页定位（需开启 `LV_USE_OBJ_NAME=1`，在当前活动屏或 `lv_layer_top()` 查找，目标缺失/隐藏/屏外时原子报错并保留上一版产物），时长统一写成 `<N>f`（N×33 ms）或 `<N>ms`：

- `tap:<x>,<y>[,<wait>]` / `tap:@<name>[,<wait>]`：点击；`wait` 默认 0。
- `longpress:<x>,<y>[,<hold>][,<wait>]` / `longpress:@<name>[,<hold>][,<wait>]`：按住触发 `LV_EVENT_LONG_PRESSED`；`hold` 默认 600 ms（传值必须 >0），`wait` 默认 0。
- `swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `swipe:@<name>,<dir>[,<dur>][,<wait>]`：快速滑动/甩动（`dir` 为 `up|down|left|right`），`dur` 默认 200 ms；到达终点直接松手保留速度，用于 `LV_EVENT_GESTURE` 方向手势或可滚动容器惯性。
- `drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `drag:@<name>,<dir|pct%>[,<dur>][,<wait>]`：精准拖拽（`pct%` 为 `0%..100%` 整数专为滑块定位），`dur` 默认 330 ms；线性插值到达终点后原地按住 132 ms（4 帧 `settleMs`）让 LVGL 的 scroll throw 归零再松手，适合拖滑块或把容器稳定滚到固定偏移。
- `wait:<dur>`：仅推进虚拟时钟并截图，`dur` 必填且必须 >0，不创建/触碰虚拟指针。

起终点不能重合；`--tap` 与 `--gesture` 按 argv 顺序交错混排（单次合计 1..32 步）；整条序列总虚拟时间增量 ≤ 330000 ms（`drag` 计入 132 ms settle）；不能与 `--all-pages` 同用。每步在 `wait` 结束后输出 `taps/step-N.png` + `taps/step-N.json`，并在私有 scratch 目录采集初始帧 Step 0 基线，自动计算 `meta.interaction.stepDiffs[]`（每步含 `step`/`gesture`/`target?`/`shaChanged`/同屏 `changes: [{ target, field, from, to }]` 或跨页 `screenChanged: true` + `visibleTargets`）。`meta.interaction.steps[]` 带 `type`、解析后坐标与 `target`/`dir`/`percent`、时长字段（`holdFrames?`/`holdMs`、`durationFrames?`/`durationMs`、`waitFrames?`/`waitMs`、`drag` 的 `settleMs: 132`）、`atMs`、手势的 `releaseMs`、`captureMs`、`png`/`tree` 与 `sha256`。

MCP `render_ui` 用 `gestures` 数组传同构的扁平对象（如 `{type:"tap",target:"@btn_ok"}`、`{type:"longpress",target:"@btn_reset",holdMs:600}`、`{type:"drag",target:"@slider_val",percent:20}`、`{type:"swipe",target:"@list_items",dir:"up"}`、`{type:"wait",waitMs:200}`），并新增三项低 Token / 闭环参数：

- `includeImage`（默认 `true`）：设为 `false` 时磁盘照常生成 PNG，MCP 响应不包含 base64 `image` 块（JSON 中保留 `pngPath`/`sheetPath`）；
- `treeMode`（默认 `"compact"`）：`"compact"` 返回标准紧凑树，`"interactive"` 返回精简扁平交互/语义/告警节点，`"none"` 省略 `tree` 仅保留 `treePath`；
- `expect`（可选数组，最多 64 条）：内置断言（`step?`/`target?` + `exists`/`hidden`/`text`/`textContains`/`checked`/`value`/`valueMin`/`valueMax`/`scrollYMin`/`scrollYMax`/`scrollXMin`/`scrollXMax`/`shaChanged`），结果放在 `assertions: { ok, passed, failed, results }`，断言失败时渲染产物与诊断仍完整返回；
- 响应顶层与 `meta.interaction.stepDiffs` 直接携带每步状态变化摘要 `stepDiffs`。

同一时长对（如 `waitFrames`/`waitMs`）互斥；`taps` 与 `gestures` 不能同时传（同时传返回 `stage: "taps"`）。

`tree.json` 里可滚动控件会导出整数 `scrollX`/`scrollY`（LVGL 当前滚动偏移）。配合 `swipe`/`drag` 与 `wait` 可独立验证输入效果：`drag` 后接 `wait:300ms` 偏移保持不变（已消惯性），`swipe` 后接 `wait:300ms` 偏移通常继续增大（惯性）；长按/滑动方向看命名控件的 `text` 是否变化。手势能力编进 `shot.exe`：沿用旧二进制时 `rebuild:false` 会以 `stage: "taps"` 失败并提示重编；纯 `--tap` 序列仍走原 `--tap`/`--tap-out` 协议兼容老二进制。

### 实时预览的细节

- **窗口拖到哪就是哪**：整块画面都能当标题栏拖（1.x 没有可点的控件），松手后位置记在 `.lvglui/build/preview-window.txt`，下次 `preview` 原位打开。
- **想一直看着画面**：`preview --topmost` 让窗口始终在其它窗口之上，写代码时不用来回切。开着窗口也能用 `Ctrl+Alt+T` 随时置顶/取消，标题栏会显示 `[topmost]`；这个开关也会和位置一起记住。
- **滚轮**：鼠标滚轮会滚动指针下最深的可滚动容器（Shift 滚轮走水平方向），走的是 LVGL 自己的 `lv_obj_scroll_by`，不是模拟。截图永远只包含可视区——LVGL 只画屏幕内的部分；要看滚动后的画面，用 `render --scroll` 把偏移量固定下来再截，`meta.json` 会记录解析到的控件与偏移。
- **构建冲突**：预览 watcher、CLI、MCP 共用同一把构建锁（`.lvglui/build/.build-lock`）。拿不到锁会返回 `BUILD_BUSY`（带持有者 pid 和建议），用 `preview --stop` 关掉窗口再重试；不要杀进程或删 `build/`，那不是权限问题。
- **多页切换**：实现了 `ui_page_*` 的工程，`preview` 标题会显示 `page 2/3 settings`，按 `PgUp`/`PgDn` 或 `←`/`→` 循环切页，`1`–`9` 直接跳到第 N 页；`preview --page settings` 直接以某一页启动。不带 `--page` 时按模板契约把入口屏当作第 1 页（`ui_start()` 就是 `ui_page_show(0, parent)`），所以第一次按 `→` 直接去第 2 页。每页第一次访问时构建，之后复用缓存的屏幕；旧页不销毁——页面里用 `lv_timer`/`lv_anim` 更新控件时，删屏会让回调访问已释放对象。缓存上限是页数，不随按键次数增长。保存重新编译后停在当前页；当前页被删掉时退回入口页。这只是查看器导航，不做输入注入。
- **保存到刷新约 1 秒**：第一次启动会把 `vcvars64.bat` 的环境缓存成 `.lvglui/build/build-fast.cmd`，之后每次保存只跑 `cmake --build --target ui`，省掉 1.3 秒的 vcvars 和 0.3 秒的 configure。文件轮询 50ms、防抖 100ms。
- 构建失败时窗口保留旧画面，标题变成 `reload failed (see build.log)`，不会每 100ms 重试刷屏。
- 想看鼠标/移动事件，设 `LVGLUI_PREVIEW_DEBUG=1`，日志写到 `.lvglui/build/preview-debug.log`。

## 内存

`render` 和 `preview` 会报告 LVGL 自己的堆，固件也是从这个池分配（生成的 `lv_conf.h` 里的
`LV_MEM_SIZE`，通常 64 KB）：

```json
"memory": { "lvgl": { "total": 60912, "free": 42416, "maxUsed": 19200,
                      "usedCount": 266, "usedPct": 31, "fragPct": 1,
                      "summary": "LVGL heap 59.5 KB: 31% used (18.1 KB), peak 18.8 KB, 41.4 KB free" } }
```

`lvglui render --max-heap-pct 70` 会再加一段
`"budget": { "heapPct": 70, "measured": true, "exceeded": false }`；`usedPct` 超过预算时
`exceeded` 变成 `true`（退出码仍是 0——图仍然有效，但 MCP 客户端和 skill 会把它当成
“先优化再交付”的信号）。`render_ui` 也把同样的数字放在 `memory` / `budget` 里，约束 AI 时
不用靠猜。

- `total` / `free` / `maxUsed` 是 LVGL 池内的字节数，`usedCount` 是当前存活分配数；
- `summary` 是一句话结论（总量、当前使用率与占用、峰值、剩余），CLI 直接打印它；结构化字段才是权威；
- `allPages` 时 `memory.lvgl` 取最坏的一页，`memory.perPage` 列出每页的数字——某页特别高时按页优化；
- `maxUsed` 是本进程的峰值——切页前后对比它，能看出堆是否只涨不落；
- 不报告进程 RSS：它混了纹理、字体和无关分配，容易误导；
- preview 在 attach 后和每次切页后打印同一行，并追加到 `.lvglui/build/preview-mem.log`（CLI 启动窗口时 stdout 被忽略，日志文件是给人和脚本看的落点）；
- `LV_USE_STDLIB_MALLOC` 换成 clib 或自定义分配器时没有 monitor，`memory` 直接省略，不伪造数字。

## 在 AI 客户端里用（MCP + Skill）

`cli/lvglui-mcp.mjs`（npm `bin` 命令 `lvglui-mcp`；Windows 也可直接用仓库根目录的 `lvglui-mcp.cmd`）是一个标准 stdio MCP Server，不绑定任何特定 AI 客户端。它暴露 7 个工具：`detect_project`、`init_ui`、`render_ui`、`build_ui`、`doctor`、`font`、`preview_ui`。部分客户端会自动给工具名加服务器前缀（例如 `lvglui:render_ui` 或 `mcp__<server>__render_ui`），以客户端实际显示为准。

启动方式与默认工程目录：

```bash
node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs
node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs --project <path-to-your-esp-idf-project>
# 或设置环境变量 LVGLUI_PROJECT=<path-to-your-esp-idf-project>
```

默认工程目录优先级：工具调用参数 `project` → 启动参数 `--project <dir>`（也支持 `--project=<dir>`）→ 环境变量 `LVGLUI_PROJECT` → MCP Server 进程的 cwd。跨目录使用时，推荐每次工具调用都显式传 `project`，或在客户端配置里固定 `--project` / `LVGLUI_PROJECT`；`node cli/lvglui-mcp.mjs --help` 可查看用法。

### 接入示例

**Claude Code**

```bash
claude mcp add lvglui -- node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs
# 固定默认工程：在命令末尾追加 --project <path-to-your-esp-idf-project>
```

**Orca**

```bash
orca bot tools add "node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs" --name lvglui
```

**Codex / Cursor / Antigravity / 其他标准 MCP 客户端**

把下面这段（与 [`mcp.example.json`](mcp.example.json) 相同）合并到客户端的 MCP 配置（`mcpServers`），并把占位符换成本机路径：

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

不写 `env.LVGLUI_PROJECT` 时，可以在 `args` 里追加 `"--project", "<path-to-your-esp-idf-project>"`（优先于环境变量），或者两者都不写、由每次工具调用传 `project` 参数。

**搭配通用 Skill**

把顶层 [`skills/lvglui/SKILL.md`](skills/lvglui/SKILL.md) 加入客户端的 Skill / 规则目录（或作为提示词/项目规则引用）。它要求模型先 `detect_project` / `doctor`，只改 `uiDir`（含同级 `ui_port` 组件），不改 `main`/BSP/`sdkconfig`/工程 CMakeLists，不 include 平台头，业务只走 `ui_port`；每次改完用 `render_ui` 看截图、控件树和内存占用量，必要时用 `taps` / `gestures` 验证交互，形成“编写 → 渲染 → 看图 → 修正”的视觉验收闭环。Skill 的约束是文字约定：没有强制写入围栏，也没有自动审计。

然后在任意接入的客户端里直接说：

> 在 D:/my_project 里把 home 页改成三个传感器卡片，数据走 ui_port，改完截图给我看。

### 可选：DeepSeek Harness (DSH) 适配器

仓库里的 `dsh/` 是可选薄适配层：它把顶层 `skills/lvglui/SKILL.md` 注册为 DSH skill，并通过 `dsh/cordis.patch.template.yml` 拉起同一个 `lvglui-mcp` Server。使用 DSH 时：

```bash
node cli/lvglui.mjs dsh install
# 输出里会给你：
# plugin_manager install_bundle target="file:<path-to-LVGL_preview>/dsh"
```

然后重启 DSH。重启后技能列表里出现 `lvglui`，工具列表出现带 DSH 自动前缀的 `lvglui` MCP 工具（`detect_project`、`init_ui`、`render_ui`、`build_ui`、`doctor`、`font`、`preview_ui`）。

> 移动工具目录后必须重新跑 `dsh install`，再重新安装 bundle；`dsh/cordis.patch.yml` 是生成文件，已被 `.gitignore` 忽略。

## 限制

- **静态**渲染 + 控件树；交互支持无头 `render --tap` 点击序列与 `render --gesture` 高层手势（`tap`/`longpress`/`swipe`/`drag`/`wait`，同时支持绝对像素与 `@name` 跨页控件定位，见“无头点击与手势序列”），MCP 对应 `taps`/`gestures` 并支持 `includeImage`/`treeMode`/`stepDiffs`/`expect`。`ui_port` 状态注入仍不在范围内；实时 `preview` 窗口不接收鼠标点击/手势。点击与手势能力编进 `shot.exe`：沿用未支持 gestures 的旧二进制时，`render`/CLI/MCP 拿不到每步产物，会以 `stage: taps` 失败并提示重编——不会报成功
- 只支持 **16bit** 色深
- Windows + ESP-IDF 6.x + LVGL 9.x
- 不拉 LVGL 组件、不配 component manager、不搭显示/触摸 BSP
- 不做写入审计；UI 层边界靠 skill 约定
- **不烧录、不接触串口**：工具没有 `flash` 命令，MCP 也不暴露任何串口/烧录能力。它只编译出一份 host 预览产物；把固件写进板子始终是人工步骤（`idf.py flash`）。同理，工具从不操作 eFuse、bootloader、分区表——这些才是真正不可逆的操作

### 像素一致的前提

`render` 复用的是工程真实的 UI 源码、同一版 LVGL 和同一份 `lv_conf.h`，所以静态画面可以做到和固件一致；但要逐像素一致，下面几件事必须同时成立：

- **主题**：host 不硬编码主题，`lv_display_create()` 会按 `LV_USE_THEME_DEFAULT / SIMPLE / MONO` 自己选，和固件一致。工程如果在 UI 入口里调用 `lv_display_set_theme()`，两边同样生效；如果固件是在 BSP 初始化时才换主题、而 host 看不到那段代码，请把它挪进 `ui_start()` / `ui_theme_init()`，否则默认样式的按钮、滑杆、开关等会和固件不同
- **字体**：开了 `font` 特性后 host 会自动应用生成的字体；固件必须也调用同一处 `lvglui_apply_font()`（模板的 `ui_theme.c` 已自动挂钩）
- **静态时刻**：默认的 12 帧 × 33ms 采样的是"启动后稳定画面"。动画、定时器触发后的中间状态，取决于固件真实毫秒，不在逐像素保证范围内。`--tap`/`--gesture` 的每一步同理：`captureMs` 是虚拟时间，那一刻还没跑完的回调或动画不会出现在截图里
- **点击/手势产物**：只有用支持 taps/gestures 的 host 源码编出的 `shot.exe` 才会回放点击与手势。用 `--no-build` 复用旧产物时，`shot.exe` 本身可能忽略 `--tap`/`--gesture` 并照常退出，但 `render` 会检查本次新建 scratch 里的每步产物，缺一个就以 `stage: taps` 失败（`--no-build` 下错误里会提示重编）；MCP 用 `rebuild:true` 重编。`render --tap`/`--gesture` 的产物先在输出目录内的私有 `.stage-*` 目录准备齐全，再一次性发布（`meta.json` 最后），所以这一次调用失败（`stage: taps/encode/tree/publish` 等）时，输出目录里上一次成功的那套 `shot.png`/`tree.json`/`meta.json`/`taps/step-N.*` 逐字节保持不变，不会被当成"新版残留"；序列变短时超出的旧 `step-N.*` 在发布阶段清理。发布失败会回滚已发布文件并报告恢复位置，恢复不了的部分（例如备份丢失）会明确写出而不是仍称成功。这个保证只覆盖单次调用正常结束或失败后可恢复的情况，不是进程崩溃、断电或第二个写入者并发读写下的事务保证
- **显示参数**：host 固定 RGB565、按 `--width/--height` 或 sdkconfig 的分辨率渲染；旋转、字节序交换、面板 gamma/背光属于硬件行为，不在渲染保证范围内

同一台机器、同一套工具链下，SHA-256 基线保证可重复；换 MSVC 版本或换机器时，浮点/渲染细节可能变化，跨机器对比请留容差。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `需要 ESP-IDF 6.x，发现 5.3` | 在 `lvglui.json` 写 `idfPath`，或修 `.vscode/settings.json` 的 `idf.currentSetup` |
| `需要 LVGL 9.x` | 检查 `managed_components/lvgl__lvgl` 或 `lvglDir` |
| 找不到 vcvars/cmake/ninja | 装 VS2022 C++ 工具；或在 `lvglui.json.build` 写显式路径 |
| `cannot determine display resolution` | 传 `--width/--height`，或写 `lvglui.json.display`，或让 `sdkconfig` 有唯一的一对宽高 |
| 编译失败 | 看 `<project>/.lvglui/build/build.log` 和 `render --json` 的 `diagnostics`；链接错误（`LNK2019`/`LNK1120`、`undefined reference`）同样会被解析出来 |
| 中文显示方块 | 先 `lvglui font status`；需要时 `font add --preset noto-sans-sc`，改文案后重新生成 |
| `--no-build` 仍构建 | `shot.exe` 不存在时这是预期行为；先跑一次完整 `render` |
| `BUILD_BUSY` / `failed recompaction` | 另一个构建（通常是预览 watcher）正在写同一个 build 目录；先 `preview --stop` 再重试，不要删目录 |

## 贡献者

- Shinku_721 — 项目所有者、需求与验收

## 许可证

- `lvglui` 本体：**AGPL-3.0-or-later**，全文见 [`LICENSE`](LICENSE)。
- `ui-template/` 以及 `lvglui init` / `font add` 生成的文件：适用 [`LICENSE-EXCEPTION`](LICENSE-EXCEPTION) 的附加例外，可放入任意许可证的工程，AGPL 不延伸到你的工程。
- Noto Sans SC：SIL OFL 1.1，见 [`assets/fonts/OFL.txt`](assets/fonts/OFL.txt)。
- 第三方依赖与声明见 [`NOTICE`](NOTICE)。

如果你修改并分发 `lvglui` 本体，AGPL 的源码提供义务适用；用 `lvglui` 生成的 UI/配置不受影响。

## 开发

```bash
npm test                 # 单测
npm run test:fixture:fetch   # 首次：下载 LVGL 9.6 到 test/.tmp/lvgl（CI 会缓存这一步）
npm run test:integration # 集成（缺少 LVGL 时跳过，并提示怎么准备）
npm run test:fixture:clean   # 清理：OS 临时工作副本 + test/.tmp/lvgl 与 download
```

集成测试跑仓库内的 `test/fixtures/basic`（240×320、两页、纯 ASCII），断言"同一输入两次渲染的 sha 相同"，不再绑定某台机器上的工程；需要真实 LVGL 9.6，可用 `npm run test:fixture:fetch` 或 `LVGLUI_TEST_LVGL` 指向已有的 LVGL 源码。CI 以 `LVGLUI_TEST_REQUIRE=1` 运行集成测试，缺少 LVGL 会直接失败而不是跳过。

集成测试的共享工作副本（含热构建）位于 OS 临时目录、按 checkout 路径命名，随时可删；`npm run test:fixture:clean` 会连同 `test/.tmp/lvgl` 和 `test/.tmp/download` 一起清掉。同一次运行内已强制串行（`--test-concurrency=1`），但同一个 checkout 的两个集成测试不能并发跑。
