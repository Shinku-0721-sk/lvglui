/**
 * @file ui_sim.h
 * Shared pure C11 virtual-clock simulation trace parser and timeline executor.
 * Compiled into ui_obj and shared by both headless shot.exe and live ui.dll.
 */
#ifndef LVGLUI_UI_SIM_H
#define LVGLUI_UI_SIM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SIM_MAX_FILE_BYTES  (16u * 1024u * 1024u)
#define SIM_MAX_EVENTS      50000u
#define SIM_MAX_OPS         200000u
#define SIM_MAX_DURATION_MS 600000u
#define SIM_MIN_TICK_MS     1
#define SIM_MAX_TICK_MS     33

/* Public ABI (declared as UI_EXPORT in ui_host.h and exported by ui.def). */
int  ui_sim_load_file(const char * utf8_path);
void ui_sim_clear(void);
void ui_sim_reset(void);
int  ui_sim_step_to(uint32_t target_ms);
int  ui_sim_get_info(uint32_t * cur_ms, uint32_t * duration_ms, uint32_t * tick_ms,
                     uint32_t * event_count, uint32_t * dropped);
void ui_sim_set_tick_ms(uint32_t tick_ms);
/* Apply incremental live simulation payload {"set":{...},"push":[...]} into
 * ui_mock. Supports empty object {} or partial set/push. Returns 0 on success
 * or negative error code (-1 syntax/schema, -2 invalid set, -3 invalid push,
 * -4 entry limit / queue full). */
int  ui_sim_apply_live_json(const char * json_line);

/* Headless-only helpers (used by shot_main.c; not exported by ui.dll). */
const char * ui_sim_last_error(void);
int          ui_sim_is_loaded(void);
int          ui_sim_has_duration(void);
uint32_t     ui_sim_duration_ms(void);
int          ui_sim_has_tick(void);
int          ui_sim_tick_ms(void);
void         ui_sim_apply_due(uint32_t cur_t);
void         ui_sim_tick_hook(uint32_t vt);
void         ui_sim_advance_to(uint32_t target_t);
void         ui_sim_advance_by(uint32_t ms);
void         ui_sim_get_stats(size_t * events, size_t * set_ops, size_t * push_ops);

#ifdef __cplusplus
}
#endif

#endif /* LVGLUI_UI_SIM_H */
