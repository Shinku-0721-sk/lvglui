#include "lvgl.h"
#include "ui.h"

static lv_obj_t * s_status;
static lv_obj_t * s_swatch;

static void set_status(const char * text, lv_color_t color)
{
    if(s_status) lv_label_set_text(s_status, text);
    if(s_swatch) lv_obj_set_style_bg_color(s_swatch, color, 0);
}

static void on_btn_one(lv_event_t * e)
{
    lv_event_code_t code = lv_event_get_code(e);
    if(code == LV_EVENT_SHORT_CLICKED) {
        set_status("one", lv_color_make(248, 0, 0));
    }
    else if(code == LV_EVENT_LONG_PRESSED) {
        set_status("one-long", lv_color_make(248, 252, 0));
    }
}

static void on_btn_two(lv_event_t * e)
{
    lv_event_code_t code = lv_event_get_code(e);
    if(code == LV_EVENT_SHORT_CLICKED) {
        set_status("two", lv_color_make(0, 252, 0));
    }
    else if(code == LV_EVENT_LONG_PRESSED) {
        set_status("two-long", lv_color_make(0, 252, 248));
    }
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    lv_group_t * grp = lv_group_create();
    lv_group_set_default(grp);

    lv_obj_t * root = parent ? parent : lv_obj_create(NULL);
    lv_obj_set_style_pad_all(root, 0, 0);
    lv_obj_set_style_bg_color(root, lv_color_make(0x18, 0x20, 0x2c), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    /* Intentionally placed in the top-left corner outside the inscribed circle. */
    lv_obj_t * corner = lv_label_create(root);
    lv_label_set_text(corner, "CLIP");
    lv_obj_set_pos(corner, 4, 4);
    lv_obj_set_style_text_color(corner, lv_color_make(255, 255, 255), 0);
    lv_obj_set_name(corner, "lbl_corner");

    /* Safe center status label + swatch for headless RGB565 probe inspection. */
    s_status = lv_label_create(root);
    lv_label_set_text(s_status, "idle");
    lv_obj_set_style_text_color(s_status, lv_color_make(255, 255, 255), 0);
    lv_obj_align(s_status, LV_ALIGN_CENTER, 0, -40);
    lv_obj_set_name(s_status, "lbl_status");

    s_swatch = lv_obj_create(root);
    lv_obj_remove_style_all(s_swatch);
    lv_obj_set_size(s_swatch, 24, 24);
    lv_obj_align(s_swatch, LV_ALIGN_CENTER, 0, 56);
    lv_obj_set_style_bg_opa(s_swatch, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(s_swatch, lv_color_make(0, 0, 248), 0);
    lv_obj_remove_flag(s_swatch, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(s_swatch, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_name(s_swatch, "swatch_status");

    /* Two buttons inside the inscribed circle safe area. */
    lv_obj_t * btn1 = lv_button_create(root);
    lv_obj_set_size(btn1, 76, 36);
    lv_obj_align(btn1, LV_ALIGN_CENTER, -44, 8);
    lv_obj_add_event_cb(btn1, on_btn_one, LV_EVENT_SHORT_CLICKED, NULL);
    lv_obj_add_event_cb(btn1, on_btn_one, LV_EVENT_LONG_PRESSED, NULL);
    lv_obj_set_name(btn1, "btn_one");
    lv_obj_t * lbl1 = lv_label_create(btn1);
    lv_label_set_text(lbl1, "One");
    lv_obj_center(lbl1);

    lv_obj_t * btn2 = lv_button_create(root);
    lv_obj_set_size(btn2, 76, 36);
    lv_obj_align(btn2, LV_ALIGN_CENTER, 44, 8);
    lv_obj_add_event_cb(btn2, on_btn_two, LV_EVENT_SHORT_CLICKED, NULL);
    lv_obj_add_event_cb(btn2, on_btn_two, LV_EVENT_LONG_PRESSED, NULL);
    lv_obj_set_name(btn2, "btn_two");
    lv_obj_t * lbl2 = lv_label_create(btn2);
    lv_label_set_text(lbl2, "Two");
    lv_obj_center(lbl2);

    lv_group_add_obj(grp, btn1);
    lv_group_add_obj(grp, btn2);
    lv_group_focus_obj(btn1);

    if(!parent) lv_screen_load(root);
    return root;
}
