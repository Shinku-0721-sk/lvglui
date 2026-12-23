#include <stdio.h>
#include <string.h>

#include "lvgl.h"
#include "ui.h"
#include "ui_port.h"

static lv_obj_t * make_swatch(lv_obj_t * parent, int x, int y, lv_color_t color)
{
    lv_obj_t * o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_pos(o, x, y);
    lv_obj_set_size(o, 16, 16);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(o, color, 0);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_CLICKABLE);
    return o;
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    lv_obj_t * root = parent ? parent : lv_obj_create(NULL);
    lv_obj_set_style_bg_color(root, lv_color_hex(0x101820), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_set_style_pad_all(root, 12, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    float temp = ui_port_get_temp();
    bool online = ui_port_is_online();
    const char * status = ui_port_get_status();
    if(!status) status = "";

    char temp_buf[32];
    snprintf(temp_buf, sizeof(temp_buf), "%.1fC", (double)temp);

    lv_obj_t * lbl_temp = lv_label_create(root);
    lv_label_set_text(lbl_temp, temp_buf);
    lv_obj_set_style_text_color(lbl_temp, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(lbl_temp, LV_ALIGN_TOP_MID, 0, 24);
    lv_obj_set_name(lbl_temp, "lbl_temp");

    lv_obj_t * lbl_online = lv_label_create(root);
    lv_label_set_text(lbl_online, online ? "ONLINE" : "OFFLINE");
    lv_obj_set_style_text_color(lbl_online, online ? lv_color_hex(0x4ADE80) : lv_color_hex(0xF87171), 0);
    lv_obj_align(lbl_online, LV_ALIGN_TOP_MID, 0, 68);
    lv_obj_set_name(lbl_online, "lbl_online");

    lv_obj_t * lbl_status = lv_label_create(root);
    lv_label_set_text(lbl_status, status);
    lv_obj_set_style_text_color(lbl_status, lv_color_hex(0xFDE047), 0);
    lv_obj_align(lbl_status, LV_ALIGN_TOP_MID, 0, 112);
    lv_obj_set_name(lbl_status, "lbl_status");

    /* Small telemetry swatches for headless ui.dll LoadLibrary verification
     * (ui_dump_tree is intentionally not part of the 17-symbol DLL ABI). */
    lv_color_t online_col = online ? lv_color_make(0, 252, 0) : lv_color_make(248, 0, 0);
    lv_color_t temp_col = (temp < 0.0f)
        ? lv_color_make(0, 0, 248)
        : (temp > 50.0f ? lv_color_make(248, 0, 0) : lv_color_make(0, 252, 0));
    lv_color_t status_col = lv_color_make(128, 128, 128);
    if(strcmp(status, "ALARM") == 0) status_col = lv_color_make(248, 0, 0);
    else if(strcmp(status, "HOT") == 0) status_col = lv_color_make(248, 252, 0);
    else if(strcmp(status, "OK") == 0) status_col = lv_color_make(0, 252, 0);

    make_swatch(root, 4, 280, online_col);
    make_swatch(root, 28, 280, temp_col);
    make_swatch(root, 52, 280, status_col);

    if(!parent) lv_screen_load(root);
    return root;
}
