#pragma once
#include "lvgl.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Entry point: create the UI inside parent, or as its own screen when NULL. */
lv_obj_t *ui_start(lv_obj_t *parent);

#ifdef __cplusplus
}
#endif
