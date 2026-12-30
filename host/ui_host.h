/**
 * @file ui_host.h
 * The ABI between preview.exe (window shell) and ui.dll (LVGL + your UI).
 *
 * Everything LVGL lives inside ui.dll. The shell knows nothing about LVGL,
 * so reloading the DLL resets the whole engine cleanly -- no dangling
 * lv_obj pointers, no stale globals.
 */
#ifndef UI_HOST_H
#define UI_HOST_H

#include <stddef.h>
#include <stdint.h>

#ifdef UI_DLL_BUILD
#define UI_EXPORT __declspec(dllexport)
#else
#define UI_EXPORT
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* Bring the engine up and build the UI into it. Returns 0 on success. */
UI_EXPORT int  ui_attach(int width, int height);

/* Advance time by `ms` and run one LVGL frame. Returns 1 if anything was
 * repainted (so the shell knows to invalidate the window). */
UI_EXPORT int  ui_tick(uint32_t ms);

/* Current framebuffer: RGB565, width*height*2 bytes, row-major.
 * `version` increases every time the pixels change. */
UI_EXPORT const void *ui_pixels(int *width, int *height, uint32_t *version);

/* Tear the engine down. Called right before the DLL is unloaded. */
UI_EXPORT void ui_detach(void);

/* Write the active screen's widget tree as JSON to `path`. Never writes
 * pixels and never triggers a refresh; a failed open is a silent no-op. */
UI_EXPORT void ui_dump_tree(const char *path);

/* ---- optional multi-page contract (host side) ---------------------------
 * A UI component may define ui_page_count / ui_page_name / ui_page_show;
 * CMake then compiles the host with LVGLUI_HAS_PAGES. These wrappers always
 * exist: without the contract they report 0 pages and refuse to switch, so
 * a single-entry project keeps working unchanged.
 */
UI_EXPORT int         ui_page_total(void);
UI_EXPORT const char *ui_page_name_at(int index);
/* Select the page the next ui_attach builds. -1 means "use LVGLUI_ENTRY". */
UI_EXPORT int         ui_set_page(int index);
/* Resolve a page name to its index; -1 when the contract or the name is absent. */
UI_EXPORT int         ui_page_index(const char *name);
/* Switch to another page on the live UI. The page is built on first visit and
 * then reused from a per-page cache; older screens are kept alive so timers
 * created by a page never outlive their widgets. -1 means "no contract / bad
 * index / build failed". */
UI_EXPORT int         ui_goto_page(int index);

/* ---- scrolling ---------------------------------------------------------
 * LVGL only ever draws the visible viewport; the off-screen part of a
 * scrollable object is clipped and never reaches the framebuffer. Moving the
 * scroll offset is therefore all a scrolled screenshot needs: the same
 * engine, the same clip, the same pixels as the firmware at that offset.
 */
/* `spec`: "<y>" scrolls the first vertically scrollable object on the active
 * screen, "<name>=<y>" scrolls the named widget (needs LV_USE_OBJ_NAME), and
 * "...=bottom" / "...=top" jump to the end. On success prints
 * `scroll <name|-> <x> <y>` to stdout and returns 0; -1 on a bad spec/target. */
UI_EXPORT int         ui_scroll(const char *spec);
/* Preview wheel: scroll the deepest scrollable object under (x, y) by the
 * pixel deltas. Returns 0 when something moved, -1 when nothing there
 * scrolls. */
UI_EXPORT int         ui_wheel(int x, int y, int dx, int dy);
/* Live preview pointer event: deliver (x, y) in LVGL logical pixels with
 * pressed=1 (down/drag) or pressed=0 (up/hover). Coordinates are clamped to
 * [0, width-1] x [0, height-1]. Edge transitions dispatch immediately so a
 * fast click within one frame is never dropped. Returns 0 on success, -1 when
 * not attached or pointer creation fails. */
UI_EXPORT int         ui_pointer_event(int x, int y, int pressed);

/* LVGL 9 key codes shared between ui_entry.c, shot_main.c and preview_main.c
 * (preview_main.c does not include lvgl.h). */
enum {
    UI_KEY_HOME      = 2,
    UI_KEY_END       = 3,
    UI_KEY_BACKSPACE = 8,
    UI_KEY_NEXT      = 9,
    UI_KEY_ENTER     = 10,
    UI_KEY_PREV      = 11,
    UI_KEY_UP        = 17,
    UI_KEY_DOWN      = 18,
    UI_KEY_RIGHT     = 19,
    UI_KEY_LEFT      = 20,
    UI_KEY_ESC       = 27,
    UI_KEY_DEL       = 127,
};

/* Live preview keypad and encoder events (lazily created on first use, bound
 * to lv_group_get_default() before dispatch). Edge transitions read immediately
 * so fast taps/turns are never dropped. ui_key_event returns 0 on success, -1
 * on failure. ui_encoder_event returns 1 when consumed by a non-empty default
 * group, 0 when no focusable group exists, or -1 on failure. */
UI_EXPORT int         ui_key_event(uint32_t key, int pressed);
UI_EXPORT int         ui_encoder_event(int diff, int pressed);

/* Resolved screen coordinates for one gesture step. */
typedef struct {
    int x1;
    int y1;
    int x2;
    int y2;
} ui_gesture_coords_t;

/* Direction enum shared between ui_entry.c and shot_main.c. */
enum {
    UI_GESTURE_DIR_NONE = 0,
    UI_GESTURE_DIR_UP,
    UI_GESTURE_DIR_DOWN,
    UI_GESTURE_DIR_LEFT,
    UI_GESTURE_DIR_RIGHT,
};

/* Headless only (not exported by ui.dll): inject a pointer press/release in
 * absolute screen pixels. Returns -1 on invalid coordinates or setup failure. */
int ui_tap(int x, int y);
/* Headless-only high-level gestures. ui_longpress holds the pointer for
 * `hold_ms`; ui_swipe interpolates from (x1,y1) to (x2,y2) over `duration_ms`,
 * optionally holding still for `settle_ms` before release (to let scroll
 * momentum decay); ui_wait only advances virtual time and never touches the
 * pointer. ui_longpress/ui_swipe return -1 on invalid arguments or setup
 * failure. */
int ui_longpress(int x, int y, int hold_ms);
int ui_swipe(int x1, int y1, int x2, int y2, int duration_ms, int settle_ms);
void ui_wait(int wait_ms);
/* Headless-only keypad and encoder helpers (not exported by ui.dll). */
int ui_key(uint32_t key, int wait_ms);
int ui_encoder_turn(int steps, int wait_ms);
int ui_encoder_press(int hold_ms, int wait_ms);
/* Headless-only: return the current LVGL virtual clock in milliseconds
 * (driven strictly by lv_tick_inc(), independent of wall-clock time). */
uint32_t ui_tick_get(void);
/* Internal engine attachment query (shared across ui_obj; not exported). */
int ui_is_attached(void);
/* Headless-only: trigger an immediate lv_indev_read() on the active pointer
 * device (used by segmented live gestures; not exported by ui.dll). */
void ui_pointer_sample(void);
/* Headless-only: advance LVGL's virtual clock by `ms` without forcing a full
 * display repaint, and run due timers. */
void ui_advance_ms(uint32_t ms);
void ui_timers_run(void);
/* Headless-only: register an optional virtual-clock hook invoked immediately
 * after lv_tick_inc() inside ui_tick(), so simulation events fire on time
 * during multi-frame gestures (longpress / swipe / drag / key / enc). */
typedef void (*ui_sim_hook_t)(uint32_t virtual_time_ms);
void ui_set_sim_hook(ui_sim_hook_t hook);
/* Headless-only: register an optional custom advance callback so gesture waits
 * and holds align strictly to 1 ms simulation events and configurable tickMs. */
typedef void (*ui_advance_fn_t)(uint32_t ms);
void ui_set_advance_fn(ui_advance_fn_t fn);
/* Headless-only: configure the gesture cadence step (default 33 ms). */
void ui_set_tick_ms(int tick_ms);

/* Headless-only runtime target resolution for `@name` gestures. Updates
 * layout on the active screen (fallback: lv_layer_top()), rejects missing,
 * hidden (self or ancestor) or off-screen widgets, and writes a clear error
 * message into `err` on failure. */
int ui_resolve_target(const char * name, int dir, int percent, int is_drag_pct,
                      ui_gesture_coords_t * out, char * err, int err_cap);

/* ---- memory ------------------------------------------------------------
 * The preview and the firmware share LVGL's builtin heap (LV_MEM_SIZE from
 * the generated lv_conf.h), so these numbers describe the same pool the
 * device allocates from. Writes one line to `buf`:
 *   mem total=65536 free=... max_used=... used_cnt=... used_pct=.. frag_pct=..
 * Returns 0 on success, -1 when LVGL uses another allocator (no monitor).
 */
UI_EXPORT int         ui_mem_info(char *buf, int cap);

/* ---- runtime mock data (optional) --------------------------------------
 * Load a flat JSON object {"key": number | boolean | string} into the host
 * KV store before calling ui_attach(). Clears prior entries; returns 0 on
 * success or -1 on error (leaving the store empty). */
UI_EXPORT int         ui_mock_load_file(const char *utf8_path);
UI_EXPORT void        ui_mock_clear(void);
UI_EXPORT int         ui_mock_emit_int(const char *topic, int64_t val);
UI_EXPORT int         ui_mock_emit_double(const char *topic, double val);
UI_EXPORT int         ui_mock_emit_bool(const char *topic, int val);
UI_EXPORT int         ui_mock_emit_str(const char *topic, const char *val);
UI_EXPORT int         ui_mock_emit_drain_json(char *buf, size_t cap,
                                              size_t *out_count, size_t *out_dropped);

/* ---- runtime virtual-clock simulation trace (optional) -----------------
 * Load and replay lvglui-sim-v1 JSON trace files inside live preview. */
UI_EXPORT int         ui_sim_load_file(const char *utf8_path);
UI_EXPORT void        ui_sim_clear(void);
UI_EXPORT void        ui_sim_reset(void);
UI_EXPORT int         ui_sim_step_to(uint32_t target_ms);
UI_EXPORT int         ui_sim_get_info(uint32_t *cur_ms, uint32_t *duration_ms,
                                      uint32_t *tick_ms, uint32_t *event_count,
                                      uint32_t *dropped);
UI_EXPORT void        ui_sim_set_tick_ms(uint32_t tick_ms);
UI_EXPORT int         ui_sim_apply_live_json(const char *json_line);

#ifdef __cplusplus
}
#endif

#endif /* UI_HOST_H */
