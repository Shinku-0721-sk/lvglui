# LVGLUI

[简体中文](README.md) | English

LVGLUI is a command-line tool that builds and renders LVGL 9.x UIs on a PC, for embedded projects using ESP-IDF 5.x/6.x. It compiles the same UI C sources and the same LVGL source tree as your firmware into a host program, so you can produce screenshots, a widget tree, and LVGL heap statistics without flashing or opening a serial port, and rebuild/refresh a preview when you save your UI sources.

Windows 10/11 supports the full feature set: headless rendering, gesture replay, the MCP server, the native desktop live preview window (`preview`), and the browser preview (`serve`). Linux and macOS support headless builds, rendering, gesture replay, the MCP server, and the browser preview; the native desktop preview window is Windows-only. Only 16-bit RGB565 is supported. The tool does not download LVGL components or generate display/touch BSPs.

## Requirements and setup

You need:

- Node.js 22 or newer.
- A C compiler: on Windows it is auto-detected in the order `GCC → Clang → zig cc → MSVC`; on Linux/macOS it uses the system `gcc` or `clang`.
- CMake 3.20 or newer, Ninja, and an existing ESP-IDF 5.x (>= 5.0) or 6.x project whose UI uses LVGL 9.x.

On Windows, `setup` installs a portable WinLibs MinGW-w64 GCC bundle (the archive also contains CMake and Ninja). It verifies the SHA-256 checksum and extracts to `%LOCALAPPDATA%\lvglui\toolchains\winlibs-gcc-16.2.0`:

```powershell
node cli/lvglui.mjs setup
node cli/lvglui.mjs setup --dry-run   # show the plan only; no network or disk writes
node cli/lvglui.mjs setup --yes       # confirm download and install in a non-interactive shell
```

You can also extract [w64devkit](https://github.com/skeeto/w64devkit/releases) into `%LOCALAPPDATA%\lvglui\toolchains\w64devkit`, or use MSYS2, LLVM-MinGW/Clang, Zig, or Visual Studio 2022 (`vcvars64.bat`). `setup` also accepts `--url`, `--sha256`, `--dir`, and the `LVGLUI_SETUP_URL` / `LVGLUI_SETUP_SHA256` environment variables.

On Linux and macOS, install the tools with your system package manager; `node cli/lvglui.mjs setup` checks the existing toolchain and prints the package-manager commands when something is missing:

```bash
# Ubuntu / Debian
sudo apt install build-essential cmake ninja-build
# macOS
xcode-select --install
brew install cmake ninja
```

Before using `font add` to generate custom fonts, run `npm install` once in the LVGLUI repository root (to install `lv_font_conv`). Other commands do not need `node_modules`.

## Quick start

```bash
# 1. Initialize: add the UI component and lvglui.json to an existing project (adds files only; keeps an existing components/ui_port/)
node cli/lvglui.mjs init --project D:/my_project --width 240 --height 320
# 2. Read-only check: project, ESP-IDF, LVGL, toolchain, display config, and ui_port boundary
node cli/lvglui.mjs doctor --project D:/my_project
# 3. Headless render: writes .lvglui/out/shot.png, tree.json, and meta.json
node cli/lvglui.mjs render --project D:/my_project
# 4. Live preview window (Windows only): rebuilds and refreshes when UI sources are saved; keeps the last good frame on compile errors
node cli/lvglui.mjs preview --project D:/my_project
# 5. Browser preview (Windows / Linux / macOS): listens on 127.0.0.1:8765 by default, increments the port if busy
node cli/lvglui.mjs serve --project D:/my_project
```

After `init` finishes it prints a small integration snippet; paste it into `main` to call the UI entry. `--width` and `--height` can be omitted when `lvglui.json` or `sdkconfig` determines the resolution. `--project` defaults to the `LVGLUI_PROJECT` environment variable or the current directory; `render` is the default command, so you can pass flags without naming it.

Common commands:

| Command | Purpose |
| --- | --- |
| `setup` | Install or check the C compiler, CMake, and Ninja |
| `init` | Create the UI component and `lvglui.json`; keeps an existing `components/ui_port/` |
| `doctor` | Read-only check of project configuration and the toolchain |
| `render` | Build and render the current UI to PNG, widget tree, and metadata |
| `replay` | Deterministically replay, truncate (`--to-step`), or branch (`--branch-gesture` / `--branch-mock`) a saved scene |
| `scenes` | List saved scene files under `.lvglui/scenes/` |
| `preview` | Open the native live preview window (Windows only) |
| `serve` | Start the HTTP + SSE browser preview |
| `new <name>` | Add a page to a template project and register it in the page table |
| `font add` / `font status` / `font off` | Generate, inspect, or remove project fonts |

`build` (compile the host build targets only) and `watch` (re-render when UI sources change) are also available.

Common flags:

- `--all-pages`: render every page and write the `shot-sheet.png` overview; multi-page projects must implement `ui_page_count()`, `ui_page_name(index)`, and `ui_page_show(index, parent)`. `--page <name|n>` renders one page (`render` page numbers are 0-based) or selects the `preview` start page (page numbers are 1-based).
- `--gesture <spec>` / `--tap <x,y>`: replay a headless gesture or tap before taking the screenshot, using pixel coordinates or `@name` widget names; `@name` requires `LV_USE_OBJ_NAME=1`. See the collapsible block below for the syntax.
- `--mock <k=v>` / `--mock-file <path>`: inject runtime test data into the `ui_port` stub for `render` / `preview`. The UI's `ui_port_stub.c` must `#include "ui_mock.h"` and read values with `lvglui_mock_has` / `lvglui_mock_num` / `lvglui_mock_bool` / `lvglui_mock_str` (or `ui_mock_get_int` / `ui_mock_get_double` / `ui_mock_get_bool` / `ui_mock_get_str`); changing only mock data does not trigger a rebuild. Mid-timeline `--gesture` also accepts `mock:<json|@file>`, `mock-replace:<json|@file>`, and `mock_clear`.
- `--sim <cmd>` / `--sim-duration <ms>` / `--sim-timeout <ms>` / `--tick-ms <1..33>` / `--sim-speed <0.25..10>` / `--sim-loop`: launch a standalone sensor simulator process for `render` or `preview` over a shell-free `lvglui-sim-v1` JSONL pipe (active `for`-loop or passive `tick` callback), applying incremental `set` updates and FIFO ring-buffer `push` messages aligned to 1 ms virtual time. Pair with `render --save` to bake the trace into a scene for offline `replay --verify` with no external process; see `examples/demo-sensor/sim_sensor.mjs` and `sim_sensor.py`. `--sim` cannot be combined with `--all-pages` in `render`; `--tick-ms` works standalone with `render` (including `--all-pages`) and requires `--sim` in `preview`. Live `preview` playback hotkeys:

| Hotkey | Action |
| --- | --- |
| `Ctrl+P` | Pause / resume (restarts from `t=0` when at `DONE`) |
| `Ctrl+R` | Restart from `t=0` (hot-restarts the external simulator script in live bidirectional `preview --sim`) |
| `Ctrl+.` | Pause and single-step forward by one `tickMs` |
| `Ctrl+[` / `Ctrl+]` | Slow down / speed up (`0.25x` / `0.5x` / `1x` / `2x` / `5x` / `10x`) |
| `Ctrl+L` | Toggle loop playback (`LOOP ON/OFF`) |
- Bidirectional closed-loop simulation (headless `render --sim` and live `preview --sim`): control commands emitted by UI code under `#ifdef LVGLUI_HOST` via `ui_mock_emit_int` / `ui_mock_emit_double` / `ui_mock_emit_bool` / `ui_mock_emit_str` are bridged in real time by Node (`shot.exe --sim-live` ↔ Node ↔ external simulator, zero OS subprocess code in C). `meta.sim` includes `mode: "live" | "trace"`, `emittedEvents`, `emittedCount`, `emittedDropped`, and `emittedTopics` (`replay --verify` remains fully offline via `--sim-trace` with deterministic pixel, widget tree, and outbound-event reproduction). In live `preview --sim`, a detached background bridge (`core/preview-sim-bridge.mjs`) connects `preview.exe --sim-live` to the external script so clicking buttons or dragging sliders feeds real events back to the script in real time, `Ctrl+R` or hot reload restarts the simulator cleanly, and script errors show `LIVE SIM ERR · Ctrl+R RETRY` without closing the window.
- Thin SDKs (zero install): `sdk/python/lvglui_sim.py` (Python standard library only) and `sdk/node/lvglui_sim.mjs` (Node built-ins only) expose `send` / `set_values`, `push`, `emit`, `wait` (backward-compatible `bool` return), `last_events` / `poll_events` (deep copies), `done`, `run_tick` (strict positional contract: `(t)` / `(t, dt)` / `(t, dt, events)`, `*args` gets 3 args), and `seed` / `duration_ms` / `tick_ms` (Node: `send` / `setValues`, `push`, `emit`, `wait`, `lastEvents` / `pollEvents`, `done`, `runTick` always invoking `(t, dt, events)`, `seed` / `durationMs` / `tickMs`). When `--sim` launches a simulator child process, `<toolRoot>/sdk/python` is appended to the end of the existing `PYTHONPATH` (user paths stay first, no duplicates), `LVGLUI_SDK_DIR` / `LVGLUI_SDK_NODE` / `LVGLUI_SDK_NODE_URL` (a `file://` URL for `await import(process.env.LVGLUI_SDK_NODE_URL)`) are injected, and `PYTHONDONTWRITEBYTECODE=1` is set by default so no `__pycache__` lands in the repo; scripts can run `from lvglui_sim import send, push, wait` with no `pip install` / `npm install`.
- `--strict-sim` and runtime coverage diagnostics: with `--sim-live` (`render --sim`) or offline `--sim-trace` (`replay`), the host prints one `sim_cov {...}` line parsed into `meta.sim.coverage` (`accessedKeys` / `missingKeys` / `unusedKeys` / `accessedTopics` / `missingTopics` / `unusedTopics` / `emittedTopics`, all deterministically sorted); diagnostics go to `sim.warnings` (`[sim-missing]` / `[sim-unused]`) and are printed in text mode without polluting existing `meta.warnings` tree diagnostics. `--strict-sim` (`render` requires `--sim`; `replay --strict-sim` requires a scene with `simTrace`) fails when the UI read keys/topics the simulator never supplied (`missingKeys` / `missingTopics`: `ok: false`, `stage: "strict-sim"`, exit code `1`, keeping published artifacts plus `simTrace` / `simMeta` for `--save-on-fail`); extra unused-by-UI `unusedKeys` / `unusedTopics` still pass with warnings. `replay` inherits `budgets.strictSim` from the baked scene.
- `--seed <uint32>` / `--save <name|path>` / `--save-on-fail <name|path>`: pin the `rand()` seed (default `1`) in `render` and save the timeline and baseline digest as an `lvglui-scene-v1` JSON script (`.lvglui/scenes/<name>.json`); `--save` and `--save-on-fail` cannot be combined with `--all-pages`. `lvglui replay <name|path>` supports `--to-step <n>`, `--branch-gesture`, `--branch-mock`, `--verify`, and `--save <new>`; `lvglui scenes` / `replay --list` lists saved scenes.
- `--shape round`: render as a round display with a bezel mask and `[round-clip]` diagnostics; `rect` is the default.
- `--frames <n>` (default 12, 33 ms of virtual time per frame), `--out <dir>` (default `<project>/.lvglui/out`), `--no-build` (reuse an existing `shot.exe`), `--rebuild` (force a rebuild), `--scroll <spec>` (`<y>` / `<name>=<y>` / `<name>=top|bottom`), `--max-heap-pct <1-100>` (sets `meta.budget.exceeded` when exceeded).
- `--topmost` / `--stop` (keep the `preview` window on top or close it), `--json` (stdout carries JSON only for `render` / `replay` / `scenes` / `build` / `doctor` / `setup` / `new` / `preview` / `font` / `dsh install`; logs go to stderr).

`--gesture`, `--tap`, and `--scroll` cannot be combined with `--all-pages`. Gestures and `--tap` can be interleaved in command-line order; a run allows up to 32 steps and 330000 ms of total virtual time.

Font and page examples:

```bash
node cli/lvglui.mjs font add --project D:/my_project --preset noto-sans-sc --size 16
node cli/lvglui.mjs font add --project D:/my_project --dynamic common
node cli/lvglui.mjs new settings --project D:/my_project
```

By default `font add` collects only the characters used in UI string literals; `--dynamic common` adds the 3,755 GB2312 level-1 common characters; `--dynamic freetype` uses a runtime TTF and can be paired with `--font <ttf>`, `--fs-path <device path>`, and `--freetype-dir <host FreeType prefix>`, with `esp_freetype` and a filesystem on the firmware side. `font status` shows the current font mode and missing characters; `font off` removes the generated font.

## MCP integration

LVGLUI ships a standard stdio MCP server at `cli/lvglui-mcp.mjs` (npm `bin` name `lvglui-mcp`, also available as `lvglui-mcp.cmd` at the repository root on Windows) with 8 tools: `detect_project`, `doctor`, `init_ui`, `render_ui`, `replay_scene`, `build_ui`, `font`, and `preview_ui`.

Merge the configuration below (same as [`mcp.example.json`](mcp.example.json)) into your MCP client config and replace the paths with your local ones:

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

You can also pass `"--project", "<project dir>"` in `args`. Project directory precedence is: per-call `project` argument, `--project` argument, `LVGLUI_PROJECT` environment variable, then the server's current directory. For Claude Code: `claude mcp add lvglui -- node <path-to-lvglui>/cli/lvglui-mcp.mjs`.

The generic skill instructions live in [`skills/lvglui/SKILL.md`](skills/lvglui/SKILL.md) and can be placed in your client's skill or rules directory. `render_ui` supports `includeImage`, `treeMode` (`compact` / `interactive` / `none`), `gestures`, `expect` assertions, `mock` / `mockFile`, `simCommand` / `simDurationMs` / `simTimeoutMs` / `tickMs` / `strictSim` (requires `simCommand`), `seed`, and `saveScene` / `saveOnFail`; `replay_scene` handles deterministic replay, truncation, branching, `strictSim`, `sim.coverage` / `simWarnings` exposure, and listing saved scenes.

<details>
<summary>Environment variables and build configuration</summary>

| Environment variable | Purpose |
| --- | --- |
| `LVGLUI_PROJECT` | Default project root directory |
| `LVGLUI_TOOLCHAIN` | Force the compiler backend: `auto` (default) / `gcc` / `clang` / `zig` / `msvc` |
| `LVGLUI_CC` / `LVGLUI_VCVARS` | Explicit compiler path, or MSVC `vcvars64.bat` path |
| `LVGLUI_CMAKE` / `LVGLUI_NINJA` | Explicit `cmake` / `ninja` paths |
| `LVGLUI_SETUP_URL` / `LVGLUI_SETUP_SHA256` | Override the `setup` download URL and checksum |
| `LVGLUI_CACHE_DIR` | Override the user-level cache directory |
| `LVGLUI_NO_CACHE=1` | Disable build and toolchain caches |
| `LVGLUI_LVGL_CACHE_MAX_ENTRIES` | Maximum prebuilt `lvgl` static library entries (default 4) |

You can also set `toolchain`, `cc`, `vcvars`, `cmake`, and `ninja` under `build` in `lvglui.json`. Environment variables take precedence over the config file; a missing explicit path is reported as an error instead of falling back to another path.

Shared caches live under `%LOCALAPPDATA%\lvglui\cache\` on Windows, `~/.cache/lvglui/cache/` on Linux (respects `XDG_CACHE_HOME`), and `~/Library/Caches/lvglui/cache/` on macOS. They hold toolchain discovery results, the MSVC environment snapshot, and the prebuilt `lvgl` static library cache.

</details>

<details>
<summary>Gesture syntax and project conventions</summary>

`--gesture` supports these forms (`@name` requires `LV_USE_OBJ_NAME=1`):

- `tap:<x>,<y>[,<wait>]` / `tap:@<name>[,<wait>]`
- `longpress:<x>,<y>[,<hold>][,<wait>]` / `longpress:@<name>[,<hold>][,<wait>]` (`hold` defaults to 600 ms)
- `swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `swipe:@<name>,<dir>[,<dur>][,<wait>]` (`dir`: `up|down|left|right`, `dur` defaults to 200 ms)
- `drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `drag:@<name>,<dir|pct%>[,<dur>][,<wait>]` (`dur` defaults to 330 ms)
- `wait:<dur>`; `key:<name>[,<wait>]` (`up|down|left|right|enter|esc|next|prev|home|end|backspace|del`); `enc:<+N|-N|press|longpress>[,<hold>][,<wait>]`

Project conventions:

1. Declare business data and control commands in `components/ui_port/include/ui_port.h`; implement firmware logic in `components/ui_port/ui_port_impl.c`, never under `main/`; put PC preview stubs in the `#ifdef LVGLUI_HOST` block of `<uiDir>/src/ui_port_stub.c`.
2. `.c` files under `<uiDir>` include only LVGL and UI headers, never `driver/`, `esp_`, or `freertos/`. Name widgets that the tree check or `@name` targets need with `lv_obj_set_name()`.
3. Render artifacts are written only to `<project>/.lvglui/build/`, `<project>/.lvglui/out/`, `<project>/.lvglui/scenes/`, and `<project>/.lvglui/backup/`; the tool never flashes firmware and never touches serial ports, eFuse, or partition tables.
4. Only ESP-IDF 5.x/6.x, LVGL 9.x, and 16-bit RGB565 are supported.

</details>

## License

- LVGLUI itself: [AGPL-3.0-or-later](LICENSE).
- `ui-template/` and files generated by `init` / `font add`: [LICENSE-EXCEPTION](LICENSE-EXCEPTION).
- Bundled Noto Sans SC font: SIL OFL 1.1 ([`assets/fonts/OFL.txt`](assets/fonts/OFL.txt)); third-party notices in [`NOTICE`](NOTICE).
