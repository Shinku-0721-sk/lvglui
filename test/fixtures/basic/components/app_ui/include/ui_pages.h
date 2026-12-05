#pragma once
#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Optional multi-page contract; all three functions must exist. */
int ui_page_count(void);
const char *ui_page_name(int index);
lv_obj_t *ui_page_show(int index, lv_obj_t *parent);

#ifdef __cplusplus
}
#endif
