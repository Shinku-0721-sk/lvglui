/**
 * @file ui_mock.h
 * Runtime key-value mock data injection and lightweight ring-buffer message
 * queue for PC host previews and headless rendering.
 *
 * Firmware builds never compile or include this header. Inside a project's
 * ui_port_stub.c, guard usage with `#ifdef LVGLUI_HOST`:
 *
 *   #ifdef LVGLUI_HOST
 *   #include "ui_mock.h"
 *   float ui_port_get_temp(void) {
 *       return (float)lvglui_mock_num("temp", 25.0);
 *   }
 *   #endif
 */
#ifndef LVGLUI_UI_MOCK_H
#define LVGLUI_UI_MOCK_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#ifdef __cplusplus
extern "C" {
#endif

#define UI_MOCK_MAX_ENTRIES 128
#define UI_MOCK_MAX_KEY     64
#define UI_MOCK_KEY_MAX     UI_MOCK_MAX_KEY
#define UI_MOCK_MAX_STR     256
#define UI_MOCK_QUEUE_CAP   1024
#define UI_MOCK_EMIT_CAP    1024u
#define UI_MOCK_TOPIC_MAX   63
#define UI_MOCK_MSG_STR_MAX 255
#define UI_MOCK_COV_CAP     256

typedef enum {
    UI_MOCK_VAL_INT = 1,
    UI_MOCK_VAL_DOUBLE = 2,
    UI_MOCK_VAL_BOOL = 3,
    UI_MOCK_VAL_STR = 4
} ui_mock_val_type_t;

typedef struct {
    uint32_t time_ms;
    char topic[64];
    ui_mock_val_type_t type;
    int64_t i_val;
    double d_val;
    int b_val;
    char s_val[256];
} ui_mock_msg_t;

typedef struct {
    uint32_t t_ms;
    char topic[UI_MOCK_KEY_MAX];
    ui_mock_val_type_t type;
    int64_t i_val;
    double d_val;
    int b_val;
    char s_val[UI_MOCK_MSG_STR_MAX + 1];
} ui_mock_emit_event_t;

/* Load a flat JSON object {"key": number | boolean | string} from a UTF-8
 * file path. Parses atomically; on any I/O, syntax, or limit error, leaves
 * the existing table unchanged and returns -1. Returns 0 on success. */
int ui_mock_load_file(const char * utf8_path);

/* Merge a flat JSON object from a UTF-8 file path into the existing KV table
 * (upsert only specified keys; untouched keys and the message queue remain
 * intact). Atomic on error. Returns 0 on success, -1 on error. */
int ui_mock_merge_file(const char * utf8_path);

/* Clear all loaded mock entries and reset the message queue (including dropped count). */
void ui_mock_clear(void);

/* Clear loaded mock entries and the message queue while keeping the runtime
 * coverage counters collected so far (used by mid-sim `mock_clear` steps). */
void ui_mock_clear_keep_coverage(void);

/* Reset the runtime key/topic coverage sets (not exported by ui.def). */
void ui_mock_coverage_reset(void);

/* Write one strict JSON line describing runtime access coverage to `out`:
 *   sim_cov {"accessedKeys":[...],...}
 * All arrays are sorted lexicographically for deterministic output. */
void ui_mock_dump_coverage_json(FILE * out);

/* Query helpers for ui_port_stub.c (existing v1.3+ API). */
int lvglui_mock_has(const char * key);
double lvglui_mock_num(const char * key, double fallback);
int lvglui_mock_bool(const char * key, int fallback);
const char * lvglui_mock_str(const char * key, const char * fallback);

/* Typed query aliases for ui_port_stub.c. */
int ui_mock_has(const char * key);
/* Internal host-only helpers (not exported by ui.def; never touch coverage). */
int ui_mock_has_key_silent(const char * key);
int ui_mock_entry_count(void);
int64_t ui_mock_get_int(const char * key, int64_t fallback);
double ui_mock_get_double(const char * key, double fallback);
int ui_mock_get_bool(const char * key, int fallback);
const char * ui_mock_get_str(const char * key, const char * fallback);

/* Incremental upsert setters (update one key without clearing untouched keys).
 * Return 0 on success, -1 on invalid input or full table. */
int ui_mock_set_int(const char * key, int64_t v);
int ui_mock_set_double(const char * key, double v);
int ui_mock_set_bool(const char * key, int v);
int ui_mock_set_str(const char * key, const char * v);

/* Fixed-capacity FIFO message queue consumer API (for ui_port_stub.c / lv_timer). */
int ui_mock_pop_msg(ui_mock_msg_t * out);
int ui_mock_pop_msg_by_topic(const char * topic, ui_mock_msg_t * out);
int ui_mock_msg_count(void);
uint32_t ui_mock_msg_dropped(void);

/* Message queue producer & reset API (for headless host simulation).
 * Return 0 on success, -1 on invalid arguments or full queue (increments dropped). */
int ui_mock_push_int(uint32_t time_ms, const char * topic, int64_t v);
int ui_mock_push_double(uint32_t time_ms, const char * topic, double v);
int ui_mock_push_bool(uint32_t time_ms, const char * topic, int v);
int ui_mock_push_str(uint32_t time_ms, const char * topic, const char * v);
void ui_mock_queue_clear(void);

/* Virtual clock injection for outbound emit timestamps (defaults to 0u when
 * unregistered so ui_mock.c can be compiled and tested standalone). */
void ui_mock_set_clock(uint32_t (*fn)(void));

/* Outbound command emit API (for ui_port_stub.c under #ifdef LVGLUI_HOST).
 * Sends a screen-originated control event back to the external simulator.
 * Return 0 on success, -1 on invalid input or full queue (increments dropped). */
int ui_mock_emit_int(const char * topic, int64_t val);
int ui_mock_emit_double(const char * topic, double val);
int ui_mock_emit_bool(const char * topic, int val);
int ui_mock_emit_str(const char * topic, const char * val);

/* Outbound queue consumer & stats API (for headless host simulation). */
int ui_mock_emit_pop(ui_mock_emit_event_t * out);
/* Drain outbound events into `buf` as strict JSON array:
 *   [{"t":500,"topic":"auto_mode","value":true},...]
 * Always NUL-terminated and valid JSON when cap >= 3. Writes "[]" when empty.
 * Returns 0 on full drain, -1 on invalid buffer (cap < 3), or -2 when the
 * buffer could not fit all queued events (remaining events stay queued). */
int ui_mock_emit_drain_json(char * buf, size_t cap, size_t * out_count, size_t * out_dropped);
size_t ui_mock_emit_count(void);
size_t ui_mock_emit_dropped(void);
void ui_mock_emit_clear(void);

#ifdef __cplusplus
}
#endif

#endif /* LVGLUI_UI_MOCK_H */
