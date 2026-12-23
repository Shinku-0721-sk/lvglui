# lvglui

**Preview your ESP-IDF + LVGL UI on the PC in seconds — no flashing required.**

[简体中文](README.md) | English

![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-0078D6?style=flat-square)
![ESP-IDF](https://img.shields.io/badge/ESP--IDF-5.x%20%7C%206.x-E7352C?style=flat-square)
![LVGL](https://img.shields.io/badge/LVGL-9.x-2E8B57?style=flat-square)
![Toolchains](https://img.shields.io/badge/Toolchain-GCC%20%7C%20Clang%20%7C%20Zig%20%7C%20MSVC-4B5563?style=flat-square)
![MCP](https://img.shields.io/badge/MCP-CLI%20%2B%20Server%20%2B%20Skill-7C3AED?style=flat-square)
![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue?style=flat-square)

<p align="center">
  <img src="docs/showcase/sensor-dashboard.png" width="300" alt="A 240×320 environmental dashboard rendered by lvglui">
</p>

<p align="center">A 240×320 LVGL screen rendered natively on the PC by <code>lvglui</code>; source in <a href="examples/demo-sensor/">examples/demo-sensor</a>.</p>

`lvglui` compiles your project's **exact same UI C sources** and **exact same LVGL source tree** into a PC binary — giving you crisp PNGs, a widget tree, and LVGL heap stats for scripts and AI tools, plus a live window that refreshes on save. If it builds and looks right here, it builds and lights up on the board.

---

## Why `lvglui`?

| The old workflow | With `lvglui` |
| --- | --- |
| Tweak 1 pixel or label → rebuild & flash → wait 30s to look at the screen | **Save and see it in < 1s**; zero-change re-renders take **~0.34s** |
| Tweak in a separate PC simulator → paste back to firmware and hit missing headers | **Same-source native build**, isolated through `ui_port` — preview matches device |
| Install a 10 GB Visual Studio just to preview UI | Drop in portable **MinGW-w64 GCC (`w64devkit`, tens of MB)**; Clang, `zig cc`, and VS2022 also work |
| AI coding assistants guess coordinates and burn tokens on huge screenshots | Built-in **MCP Server + Skill**: `@name` cross-page gestures, image-free fast checks, and inline assertions — **one call verifies the whole flow** |

> Measured on identical UI sources and LVGL config, GCC and MSVC render **pixel-for-pixel identical output (same SHA-256)**.

---

## Quick Start (3 Minutes)

### 1. Prerequisites

- **Node.js ≥ 22** on **Windows 10/11, Linux, or macOS**:

| Platform | Headless Build / Render / Gestures / MCP | Browser Live Reload (`serve`) | Native Preview Window (`preview`) |
| --- | --- | --- | --- |
| Windows 10/11 | ✅ | ✅ | ✅ (Win32 `preview.exe`) |
| Linux / macOS | ✅ | ✅ | — (use `lvglui serve`) |

- **Zero runtime dependencies for base compiling and rendering**: before using `font add` to generate custom fonts, run `npm install` once in the `lvglui` repository root (to install `lv_font_conv`).
- **One-command toolchain setup** (auto-detected in order `GCC → Clang → zig cc → MSVC`):
  - **Windows (recommended):** run `node cli/lvglui.mjs setup` (add `--yes` in non-TTY shells, or `--dry-run` to inspect the plan). It downloads a pinned official WinLibs MinGW-w64 GCC `.zip` (bundling CMake & Ninja), verifies its SHA-256 checksum, and silently extracts it with Windows native `tar -xf` into `%LOCALAPPDATA%\lvglui\toolchains\winlibs-gcc-16.2.0` (supports `--url`/`--sha256` and `LVGLUI_SETUP_URL`/`LVGLUI_SETUP_SHA256` mirror overrides).
  - **Windows alternatives:** extract portable [w64devkit](https://github.com/skeeto/w64devkit/releases) into `%LOCALAPPDATA%\lvglui\toolchains\w64devkit`, or use MSYS2 (`ucrt64`/`mingw64`), LLVM-MinGW / Clang, `zig cc`, or Visual Studio 2022 (automatic fallback).
  - **Linux / macOS:** run `node cli/lvglui.mjs setup` to check `gcc`/`clang` + `cmake` + `ninja`; if missing, it prints package-manager commands (Ubuntu/Debian: `sudo apt install build-essential cmake ninja-build`; macOS: `xcode-select --install && brew install cmake ninja`).
  - *CMake / Ninja* on Windows are automatically reused from your ESP-IDF tools directory when available.
- **An existing ESP-IDF 5.x (≥ 5.0) or 6.x + LVGL 9.x project** (IDF and LVGL are discovered from project metadata, never blindly from global shell env).

### 2. Three commands to your first PNG

```bash
# 1) Scaffold UI components and lvglui.json (adds files only; preserves existing components/ui_port/)
node cli/lvglui.mjs init --project D:/my_project --width 240 --height 320

# 2) Headless render → .lvglui/out/shot.png + tree.json + meta.json
node cli/lvglui.mjs render --project D:/my_project

# 3) Live preview window (rebuilds on save; keeps the last good frame on error)
node cli/lvglui.mjs preview --project D:/my_project
```

> You can omit `--width`/`--height` when `sdkconfig` uniquely determines the resolution. Run `node cli/lvglui.mjs doctor --project D:/my_project` anytime for a read-only environment check.
>
> `init` prints a short snippet to paste into `main` so your firmware calls the new UI entry.

### 3. Real-world speed

Measured on a real 3-page Chinese-UI project (shared `lvgl` static library cache + smart incremental builds):

| Scenario | Before | Now |
| --- | --- | --- |
| Cold build on a new project (shared `lvgl` cache hit) | 19.5s | **~2.4–2.9s** (2.41s measured) |
| Edit 1 line of UI C source (hot incremental) | 5.30s | **< 1s** (0.90s measured) |
| Zero-change re-render (smart skip) | 3.67s | **~0.34s** |
| Warm MCP consecutive calls | 3.24s | **~0.13s** |

---

## Plug Into Your AI Coding Assistant (MCP + Skill)

`lvglui` ships a standard stdio MCP server (`cli/lvglui-mcp.mjs`, npm `bin` name `lvglui-mcp`, plus `lvglui-mcp.cmd` at the repo root on Windows) with 7 generic tools: `detect_project`, `doctor`, `init_ui`, `render_ui`, `build_ui`, `font`, and `preview_ui`.

### Generic setup (Codex / Cursor / Antigravity / any MCP client)

Merge this snippet (same as [`mcp.example.json`](mcp.example.json)) into your client's MCP config with your local paths:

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

You can also pass `"--project", "<path-to-your-esp-idf-project>"` in `args` (precedence: per-call `project` → `--project` → `LVGLUI_PROJECT` → server cwd).

- **Claude Code:** `claude mcp add lvglui -- node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs`
- **Orca:** `orca bot tools add "node <path-to-LVGL_preview>/cli/lvglui-mcp.mjs" --name lvglui`
- **Generic Skill:** drop [`skills/lvglui/SKILL.md`](skills/lvglui/SKILL.md) into your client's skill/rules directory. It keeps edits inside the UI layer, runs checks first, iterates fast without base64 images, and ends with a visual review.

### One MCP call, full cross-page interaction check

During iteration, skip the base64 images: run `@name` cross-page gestures, ask for the compact `interactive` tree, get automatic `stepDiffs`, and validate with built-in `expect` assertions in a single `render_ui` call:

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

Once every assertion passes, call `render_ui({ allPages: true })` once to inspect `shot-sheet.png` for layout, clipping, and font rendering.

---

## Command Cheat Sheet

| Command | Purpose |
| --- | --- |
| `setup` | One-command portable WinLibs MinGW-w64 GCC install on Windows (bundles CMake/Ninja), or detect tools on Linux/macOS |
| `init` | Inject UI skeleton and `lvglui.json` (keeps existing `components/ui_port/` untouched) |
| `render` | Build + advance frames + write PNG / `tree.json` / `meta.json` (default command) |
| `preview` | Open live window (rebuild on save; left-click/long-press/drag sliders & lists, wheel scroll; `Enter`/`Tab`/`Shift+Tab`/`Backspace`/`Delete`/`Alt+Arrows` keypad, `Shift+Wheel`/`Shift+Left` encoder; drag title bar/RMB/MMB/`Alt+Left` to move; `PgUp/PgDn`, `←/→`, `1-9` for pages; `--shape round` bezel mask; `--topmost`; `--stop`) |
| `serve` | HTTP + SSE browser preview (`127.0.0.1:8765`, auto-increments if busy) |
| `watch` | Watch UI `.c/.h` files and re-render after a 300ms debounce |
| `build` | Compile the host renderer only |
| `new <name>` | Add and register a page inside an `init`-generated template project |
| `font add/status/off` | Manage project Chinese fonts (`labels` subset / `common` 3755 chars / `freetype` runtime TTF) |
| `doctor` | Read-only check for project, ESP-IDF, LVGL, compiler toolchain, platform headers, and `ui_port` |

<details>
<summary><b>Expand: common flags &amp; environment variables</b></summary>

**Common CLI flags**

- `--project <dir>`: project root (defaults to `LVGLUI_PROJECT` or cwd)
- `--width <n> / --height <n>`: display size (required when `sdkconfig` / `lvglui.json` cannot uniquely determine it)
- `--shape <rect|round>`: display shape (`rect` by default; `init` writes `display.shape` only when `round`, while `render`/`preview` override the circular bezel mask and `[round-clip]` checks for that run)
- `--frames <n>`: warm-up frames, default `12` (33 ms virtual time per frame)
- `--out <dir>`: output **directory** (default `<project>/.lvglui/out`)
- `--no-build` / `--rebuild` (`--force-build`): reuse an existing `shot.exe`, or force a rebuild (default is smart incremental with zero-change skip)
- `--all-pages`: render every page and write a `shot-sheet.png` contact sheet
- `--page <name|n>`:
  - **`render --page`**: numeric index is **0-based** (matches `--all-pages` order)
  - **`preview --page`**: numeric index is **1-based** (matches the title bar and `1`–`9` keys)
- `--scroll <spec>`: `120`, `name=120`, `name=top` / `name=bottom` (cannot combine with `--all-pages`)
- `--tap <x,y[,Nf|Nms]>` / `--gesture <spec>`: headless tap/gesture sequences using pixels or `@name` cross-page targets (cannot combine with `--all-pages`)
- `--max-heap-pct <1-100>`: LVGL heap budget check (sets `meta.budget.exceeded: true` if exceeded; exit code stays `0`)
- `--mock <k=v>` / `--mock-file <path>`: inject runtime mock key-value data for `ui_port` stubs (`render`/`preview` only; repeatable `--mock` overrides matching keys from `--mock-file`); changing mock data hits Fast Skip with zero rebuild (`buildMs === 0`), and `preview` watches `--mock-file` to hot-reload data without compiling
- `--topmost` / `--stop`: keep `preview` on top (toggle anytime with `Ctrl+Alt+T`) or close the running window
- `--json`: emit structured JSON on stdout (logs go to stderr)

**Environment variables &amp; shared cache**

Shared build caches live under `%LOCALAPPDATA%\lvglui\cache\` on Windows, `~/.cache/lvglui/cache/` on Linux (respects `$XDG_CACHE_HOME`), and `~/Library/Caches/lvglui/cache/` on macOS by default (toolchain discovery cache, MSVC env snapshot, and cross-project precompiled `lvgl` static libraries keyed by content SHA-256, capped at 4 entries / 160 MB LRU):

| Env var | Effect |
| --- | --- |
| `LVGLUI_TOOLCHAIN` | Force compiler backend: `auto` (default) / `gcc` / `clang` / `zig` / `msvc` |
| `LVGLUI_CC` / `LVGLUI_VCVARS` | Explicit compiler path / MSVC `vcvars64.bat` path |
| `LVGLUI_CMAKE` / `LVGLUI_NINJA` | Explicit `cmake.exe` / `ninja.exe` path |
| `LVGLUI_CACHE_DIR` | Override user-level cache root directory |
| `LVGLUI_NO_CACHE=1` | Disable all cache reads and writes |
| `LVGLUI_LVGL_CACHE_MAX_ENTRIES` | Override max cached prebuilt `lvgl` entries (default `4`) |
| `LVGLUI_PROJECT` | Default project root directory |

You can also configure `toolchain`, `cc`, `vcvars`, `cmake`, and `ninja` under `build` in `lvglui.json` (env vars override config; invalid explicit paths fail immediately instead of silently falling back).

</details>

<details>
<summary><b>Expand: multi-page, fonts, gesture syntax &amp; memory</b></summary>

- **Multi-page contract (optional):** implement `ui_page_count()`, `ui_page_name(index)`, and `ui_page_show(index, parent)` in your UI component. `render --all-pages` runs each page in a fresh process and builds `shot-sheet.png`; template projects can add pages with `lvglui new settings`.
- **Chinese fonts:** `font.mode = "off"` by default.
  - Fixed copy: `lvglui font add --preset noto-sans-sc --size 16` (extracts only characters found in UI string literals);
  - Dynamic Chinese: add `--dynamic common` (adds 3,755 GB2312 level-1 common characters);
  - Arbitrary glyphs: add `--dynamic freetype --font <ttf> --fs-path A:/fonts/x.ttf --freetype-dir <prefix>` (BYO mode; firmware needs `esp_freetype` + filesystem, host needs FreeType libs).
- **Headless gesture syntax** (`--gesture` interleaves with `--tap` in argv order; max 32 steps / ≤ 330,000 ms virtual time per run; `@name` requires `LV_USE_OBJ_NAME=1`):
  - `tap:<x>,<y>[,<wait>]` / `tap:@<name>[,<wait>]`
  - `longpress:<x>,<y>[,<hold>][,<wait>]` / `longpress:@<name>[,<hold>][,<wait>]` (`hold` defaults to 600 ms)
  - `swipe:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `swipe:@<name>,<dir>[,<dur>][,<wait>]` (`dir`: `up|down|left|right`, `dur` defaults to 200 ms, preserves scroll velocity)
  - `drag:<x1>,<y1>,<x2>,<y2>[,<dur>][,<wait>]` / `drag:@<name>,<dir|pct%>[,<dur>][,<wait>]` (`dur` defaults to 330 ms, holds 132 ms at endpoint to kill scroll inertia)
  - `wait:<dur>` (advances virtual clock without creating or touching a virtual pointer)
  - `key:<name>[,<wait>]` (keypad key: `up|down|left|right|enter|esc|next|prev|home|end|backspace|del`, default `wait` 100 ms)
  - `enc:<+N|-N|press|longpress>[,<hold>][,<wait>]` (rotary encoder: `+N/-N` in `1..100`, default `wait` 100 ms; `press` 60 ms / `longpress` default 600 ms, default `wait` 150 ms)
- **Image-free static visual & layout diagnostics:** `render` and MCP `render_ui` inspect the full raw `tree.json` and emit warnings into `meta.json.warnings` and CLI/MCP output (even with `includeImage: false` and `treeMode: "none"`): clipping/overflow (`[clip]`), low-contrast invisible labels (`[low-contrast]`, WCAG < 2.5 sampled from the real RGB565 framebuffer mode background), overlapping semantic/interactive siblings (`[overlap]`), tiny clickable targets (`[tiny-target]`, < 20×20px), duplicate visible `@name` identifiers (`[duplicate-name]`), and round-screen inscribed-circle clipping (`[round-clip]` when `display.shape: "round"` or `--shape round`).
- **LVGL heap stats:** `render` and `preview` report the exact same LVGL builtin heap used on device (`memory.lvgl`: `total`/`free`/`maxUsed`/`usedPct`/`fragPct`) instead of misleading process RSS. With `allPages`, `memory.lvgl` reports the worst page plus `perPage`.
- **Artifacts &amp; safety:** outputs stay inside `<project>/.lvglui/build/` and `<project>/.lvglui/out/`. Tap/gesture bundles publish atomically from a private `.stage-*` directory (`meta.json` last), leaving the previous good output intact on failure. Deep internals live in [`docs/HANDOVER.md`](docs/HANDOVER.md).

</details>

<details>
<summary><b>Expand: troubleshooting</b></summary>

| Symptom | Fix |
| --- | --- |
| Compiler / `cmake` / `ninja` not found | Run `node cli/lvglui.mjs setup` (add `--yes` on Windows to install WinLibs GCC automatically; Linux/macOS prints package-manager commands), or set `LVGLUI_TOOLCHAIN` / `LVGLUI_CC` / `LVGLUI_CMAKE` |
| ESP-IDF not found or unsupported version | Check `idfPath` in `lvglui.json`, `.vscode/settings.json`, or `IDF_PATH`; requires ESP-IDF **5.x (≥ 5.0) or 6.x** |
| `cannot determine display resolution` | Pass `--width/--height` or set `display` in `lvglui.json` |
| Compile error or `undefined reference` | Check `<project>/.lvglui/build/build.log` and `diagnostics` from `render --json`; keep `ui_port_impl.c` in its own `components/ui_port/` component |
| Chinese glyphs show boxes | Run `lvglui font status`, then `font add --preset noto-sans-sc` (re-run after text edits) |
| `BUILD_BUSY` | The preview watcher, CLI, and MCP share one build lock; run `preview --stop` and retry instead of deleting `build/` |

</details>

<details>
<summary><b>Expand: development &amp; tests</b></summary>

```bash
npm test                     # unit tests (no compiler or LVGL needed)
npm run test:fixture:fetch   # fetch LVGL 9.6 fixture into test/.tmp/lvgl
npm run test:integration     # real compile + render + SHA-256 parity tests
npm run test:fixture:clean   # remove temp working copy & downloaded fixture
npm pack --dry-run           # verify package file list
```

Architecture notes, module map, invariants, and maintainer guidelines are in [`docs/HANDOVER.md`](docs/HANDOVER.md).

</details>

---

## Project Conventions (4 Short Rules)

1. **Isolate hardware behind `ui_port`:** declare business APIs in `components/ui_port/include/ui_port.h`, implement firmware logic in `components/ui_port/ui_port_impl.c`, and put PC preview stubs inside `#ifdef LVGLUI_HOST` in `<uiDir>/src/ui_port_stub.c`. **Never** put `ui_port_impl.c` under `main/` (single-pass static-lib linking causes `undefined reference`).
2. **Keep UI sources pure:** `.c` files under `<uiDir>` include only LVGL and UI headers (no `driver/`, `esp_`, or `freertos/`). Give interactive widgets names with `lv_obj_set_name()` so tree checks and `@name` gestures work reliably.
3. **Current scope:** ESP-IDF 5.x/6.x + LVGL 9.x + **16-bit RGB565**. Headless build, render, gesture assertions, MCP, and browser live reload (`serve`) support Windows 10/11, Linux, and macOS; the native Win32 preview window (`preview.exe`) is Windows-only (use `lvglui serve` on Linux/macOS). It does not pull LVGL components or build display/touch BSPs. The live `preview` window supports left-click, long-press, slider/list dragging, and wheel scrolling (drag the title bar, right/middle button, or `Alt+Left` to move the window); scripted multi-step gestures and `@name` assertions run in headless `render`.
4. **No flashing, no serial ports:** there is no `flash` command and no access to serial ports, eFuse, or partition tables — flashing firmware is always a manual step (`idf.py -p <PORT> flash`).

---

## Optional: DeepSeek Harness (DSH) Adapter

`dsh/` is an optional thin adapter that reuses the top-level `skills/lvglui/SKILL.md` and the same `lvglui-mcp` server:

```bash
node cli/lvglui.mjs dsh install
# Follow the printed plugin_manager install_bundle command and restart DSH (re-run if you move the repo)
```

## Contributors

- **Shinku_721** — project owner, requirements, and acceptance

## License

- `lvglui` itself: [**AGPL-3.0-or-later**](LICENSE).
- `ui-template/` and files generated by `init` / `font add`: covered by [**LICENSE-EXCEPTION**](LICENSE-EXCEPTION), so you can use them in any license without extending AGPL to your firmware.
- Bundled Noto Sans SC font: SIL OFL 1.1 ([`assets/fonts/OFL.txt`](assets/fonts/OFL.txt)); third-party notices in [`NOTICE`](NOTICE).
