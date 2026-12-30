# Demo: ESP32-S3 sensor dashboard (LVGLUI)

A 240×320 LVGL 9.6 page used for the README screenshot.

![Sensor dashboard](../../docs/showcase/sensor-dashboard.png)

## What it shows

- dark card layout on a 240×320 screen
- example avatar image (RGB565 C array), two-column metric cards, status badge
- Chinese labels rendered from a project font subset
- entry point `ui_start(parent)` that fits both the previewer and firmware
- a lightweight 50 ms `lv_timer` that refreshes temperature, illuminance, status, and pulse readings through `ui_port_*`

## Use it in a project

Copy `components/app_ui` and `components/ui_port` into your project, then copy
`lvglui.example.json` to the project root as `lvglui.json`:

```bash
cp -r examples/demo-sensor/components/app_ui ./components/app_ui
cp -r examples/demo-sensor/components/ui_port ./components/ui_port
cp examples/demo-sensor/lvglui.example.json ./lvglui.json
```

If your LVGL component is managed as `lvgl__lvgl`, change the `REQUIRES` line in
`components/app_ui/CMakeLists.txt` accordingly, or let `lvglui init` generate the
component first and copy the source files into it.

`components/ui_port/ui_port_impl.c` holds the firmware defaults; replace them
with real sensor/BSP reads (`ui_port_get_temp`, `ui_port_get_lux`,
`ui_port_get_status`, `ui_port_pop_pulse`). On the PC host,
`components/app_ui/src/ui_port_stub.c` reads `ui_mock_*` values via `ui_mock.h`,
so `--mock` and `--sim` work with zero rebuilds.

Generate the Chinese font subset:

```bash
lvglui font add --preset noto-sans-sc --size 16
lvglui render
```

The preview uses the same subset as the firmware. Without `font add`, English and
digits still render; Chinese labels fall back to the project's LVGL fonts.

## Virtual-clock sensor simulation (`sim_sensor.py` / `sim_sensor.mjs`)

Both examples drive the `lvglui-sim-v1` bidirectional lockstep protocol (`set`
incremental KV updates, `push` FIFO ring-buffer messages, `wait` virtual-clock
advances, and outbound `ui_mock_emit_*` commands sent back from the screen).
Clicking the **自动** button (`@btn_auto`) calls `ui_port_set_auto_mode(on)` ->
`ui_mock_emit_bool("auto_mode", on)`; the simulator receives that event via
`last_events()` / `poll_events()` (or `ack.events`) in real time and switches
temperature control to `AUTO` mode (`wait(step_ms)` keeps returning `bool`). No installation is needed: when `--sim` launches a simulator
process, LVGLUI automatically appends `sdk/python` to `PYTHONPATH` (keeping
any user paths first), exports `LVGLUI_SDK_DIR` / `LVGLUI_SDK_NODE` /
`LVGLUI_SDK_NODE_URL` (a `file://` URL for Node `import()`), and sets
`PYTHONDONTWRITEBYTECODE=1` by default so no `__pycache__` is written into the
repository.

Run with the zero-install Python thin SDK (`from lvglui_sim import send, push, wait`):

```bash
lvglui render --project . \
  --sim "python -u examples/demo-sensor/sim_sensor.py" \
  --sim-duration 2000 --tick-ms 16 --strict-sim
```

Run with the zero-dependency Node example:

```bash
lvglui render --project . \
  --sim "node examples/demo-sensor/sim_sensor.mjs" \
  --sim-duration 2000 --tick-ms 16 --strict-sim
```

Node scripts can also use the thin SDK directly through the injected path:

```js
const { send, push, wait, durationMs } = await import(process.env.LVGLUI_SDK_NODE_URL);
```

`--strict-sim` reads `meta.sim.coverage` (from the host's `sim_cov {...}` line):
if the UI reads a key or topic the simulator never supplied (`missingKeys` /
`missingTopics`) the run fails with `stage: "strict-sim"` and exit code `1`;
extra keys/topics the UI never uses (`unusedKeys` / `unusedTopics`) only raise
`[sim-unused]` warnings and still pass. The same diagnostics are stored in
`sim.warnings` and visible in the CLI text output / MCP `sim` payload.

Run live bidirectional closed-loop simulation in the Windows preview window (clicking controls feeds `ui_mock_emit_*` events back to the script in real time; `Ctrl+R` hot-restarts the script):

```bash
lvglui preview --project . \
  --sim "python -u examples/demo-sensor/sim_sensor.py" \
  --sim-loop
```

Live simulation playback hotkeys inside `preview.exe`:

| Hotkey | Action |
| --- | --- |
| `Ctrl+P` | Pause / resume (restarts from `t=0` if `DONE`) |
| `Ctrl+R` | Restart from `t=0` (hot-restarts simulator script) |
| `Ctrl+.` | Pause and single-step by one `tickMs` |
| `Ctrl+[` / `Ctrl+]` | Slow down / speed up (`0.25x` / `0.5x` / `1x` / `2x` / `5x` / `10x`) |
| `Ctrl+L` | Toggle loop playback (`LOOP ON/OFF`) |

## Files

- `include/ui.h` — `ui_start(lv_obj_t *parent)`
- `include/demo_page.h` — demo page constructor
- `include/demo_avatar.h` — example RGB565 avatar image declaration
- `src/ui.c` — entry point, returns the root object
- `src/demo_page.c` — the page layout, styles, and 50 ms sensor refresh timer
- `src/demo_avatar.c` — example RGB565 avatar image data
- `src/ui_port_stub.c` — PC host `ui_port_*` implementation backed by `ui_mock.h` (`temp`, `lux`, `status`, `pulse`, outbound `auto_mode`)
- `components/ui_port/CMakeLists.txt` — standalone `ui_port` component registration
- `components/ui_port/include/ui_port.h` — `ui_port_*` getters, pulse consumer, `ui_port_set_auto_mode`, and `ui_port_msg_t`
- `components/ui_port/ui_port_impl.c` — firmware defaults with TODO markers for real sensors
- `sim_sensor.py` — zero-install Python thin SDK simulator (`from lvglui_sim import send, push, wait`)
- `sim_sensor.mjs` — standalone zero-dependency Node.js simulator example
