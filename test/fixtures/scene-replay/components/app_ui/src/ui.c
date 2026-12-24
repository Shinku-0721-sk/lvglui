#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lvgl.h"
#include "ui.h"
#include "ui_port.h"

static lv_obj_t * s_lbl_temp = NULL;
static lv_obj_t * s_lbl_online = NULL;
static lv_obj_t * s_lbl_status = NULL;
static lv_obj_t * s_lbl_mode = NULL;
static lv_obj_t * s_lbl_rand = NULL;
static lv_timer_t * s_poll_timer = NULL;
static int s_mode = 0;

static void refresh_telemetry(void)
{
    if(!s_lbl_temp || !s_lbl_online || !s_lbl_status) return;
    float temp = ui_port_get_temp();
    bool online = ui_port_is_online();
    const char * status = ui_port_get_status();
    if(!status) status = "";

    char buf[32];
    snprintf(buf, sizeof(buf), "%.1fC", (double)temp);
    lv_label_set_text(s_lbl_temp, buf);
    lv_label_set_text(s_lbl_online, online ? "ONLINE" : "OFFLINE");
    lv_obj_set_style_text_color(s_lbl_online, online ? lv_color_hex(0x4ADE80) : lv_color_hex(0xF87171), 0);
    lv_label_set_text(s_lbl_status, status);
}

static void on_poll_timer(lv_timer_t * timer)
{
    LV_UNUSED(timer);
    refresh_telemetry();
}

static void on_root_delete(lv_event_t * e)
{
    LV_UNUSED(e);
    if(s_poll_timer) {
        lv_timer_delete(s_poll_timer);
        s_poll_timer = NULL;
    }
    s_lbl_temp = NULL;
    s_lbl_online = NULL;
    s_lbl_status = NULL;
    s_lbl_mode = NULL;
    s_lbl_rand = NULL;
}

static void on_mode_click(lv_event_t * e)
{
    LV_UNUSED(e);
    s_mode++;
    if(s_lbl_mode) {
        char buf[32];
        snprintf(buf, sizeof(buf), "MODE:%d", s_mode);
        lv_label_set_text(s_lbl_mode, buf);
    }
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    s_mode = 0;
    lv_obj_t * root = parent ? parent : lv_obj_create(NULL);
    lv_obj_set_style_bg_color(root, lv_color_hex(0x101820), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_set_style_pad_all(root, 12, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_name(root, "scr_main");
    lv_obj_add_event_cb(root, on_root_delete, LV_EVENT_DELETE, NULL);

    s_lbl_temp = lv_label_create(root);
    lv_obj_set_style_text_color(s_lbl_temp, lv_color_hex(0xFFFFFF), 0);
    lv_obj_align(s_lbl_temp, LV_ALIGN_TOP_MID, 0, 16);
    lv_obj_set_name(s_lbl_temp, "lbl_temp");

    s_lbl_online = lv_label_create(root);
    lv_obj_align(s_lbl_online, LV_ALIGN_TOP_MID, 0, 48);
    lv_obj_set_name(s_lbl_online, "lbl_online");

    s_lbl_status = lv_label_create(root);
    lv_obj_set_style_text_color(s_lbl_status, lv_color_hex(0xFDE047), 0);
    lv_obj_align(s_lbl_status, LV_ALIGN_TOP_MID, 0, 80);
    lv_obj_set_name(s_lbl_status, "lbl_status");

    s_lbl_mode = lv_label_create(root);
    lv_label_set_text(s_lbl_mode, "MODE:0");
    lv_obj_set_style_text_color(s_lbl_mode, lv_color_hex(0x93C5FD), 0);
    lv_obj_align(s_lbl_mode, LV_ALIGN_TOP_MID, 0, 112);
    lv_obj_set_name(s_lbl_mode, "lbl_mode");

    s_lbl_rand = lv_label_create(root);
    char rbuf[32];
    snprintf(rbuf, sizeof(rbuf), "R:%d", rand() % 10000);
    lv_label_set_text(s_lbl_rand, rbuf);
    lv_obj_set_style_text_color(s_lbl_rand, lv_color_hex(0xCBD5E1), 0);
    lv_obj_align(s_lbl_rand, LV_ALIGN_TOP_MID, 0, 144);
    lv_obj_set_name(s_lbl_rand, "lbl_rand");

    lv_obj_t * btn = lv_button_create(root);
    lv_obj_set_size(btn, 140, 44);
    lv_obj_align(btn, LV_ALIGN_BOTTOM_MID, 0, -24);
    lv_obj_set_name(btn, "btn_mode");
    lv_obj_add_event_cb(btn, on_mode_click, LV_EVENT_CLICKED, NULL);

    lv_obj_t * btn_lbl = lv_label_create(btn);
    lv_label_set_text(btn_lbl, "NEXT");
    lv_obj_center(btn_lbl);

    refresh_telemetry();
    s_poll_timer = lv_timer_create(on_poll_timer, 30, NULL);

    if(!parent) lv_screen_load(root);
    return root;
}
