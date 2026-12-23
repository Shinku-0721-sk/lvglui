/**
 * @file ui_mock.h
 * Runtime key-value mock data injection for PC host previews and headless
 * rendering.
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

#ifdef __cplusplus
extern "C" {
#endif

#define UI_MOCK_MAX_ENTRIES 128
#define UI_MOCK_MAX_KEY     64
#define UI_MOCK_MAX_STR     256

/* Load a flat JSON object {"key": number | boolean | string} from a UTF-8
 * file path. Clears any previously loaded entries first; on any I/O, syntax,
 * or limit error, leaves the table empty and returns -1. Returns 0 on success. */
int ui_mock_load_file(const char * utf8_path);

/* Clear all loaded mock entries. */
void ui_mock_clear(void);

/* Query helpers for ui_port_stub.c. */
int lvglui_mock_has(const char * key);
double lvglui_mock_num(const char * key, double fallback);
int lvglui_mock_bool(const char * key, int fallback);
const char * lvglui_mock_str(const char * key, const char * fallback);

#ifdef __cplusplus
}
#endif

#endif /* LVGLUI_UI_MOCK_H */
