#include <stdio.h>
#include "ui.h"

#if LV_USE_OBJ_NAME
#define NAME_OBJ(obj, label) lv_obj_set_name((obj), (label))
#else
#define NAME_OBJ(obj, label) ((void)0)
#endif

#define SCROLL_ITEMS 12
#define SCROLL_ITEM_H 60

/* Long-press / short-click target: LVGL decides which one fires from the
 * pointer hold duration. */
static void hold_event_cb(lv_event_t * event)
{
    lv_obj_t * status = (lv_obj_t *)lv_event_get_user_data(event);
    lv_event_code_t code = lv_event_get_code(event);
    if(code == LV_EVENT_LONG_PRESSED) {
        lv_label_set_text(status, "long");
    }
    else if(code == LV_EVENT_SHORT_CLICKED) {
        lv_label_set_text(status, "short");
    }
}

/* Non-scrollable gesture area: LVGL's built-in direction gesture should fire
 * for a fast swipe and report the direction through the input device. */
static void swipe_area_cb(lv_event_t * event)
{
    lv_obj_t * status = (lv_obj_t *)lv_event_get_user_data(event);
    lv_indev_t * indev = lv_indev_active();
    if(!indev) return;
    switch(lv_indev_get_gesture_dir(indev)) {
        case LV_DIR_LEFT:
            lv_label_set_text(status, "left");
            break;
        case LV_DIR_RIGHT:
            lv_label_set_text(status, "right");
            break;
        case LV_DIR_TOP:
            lv_label_set_text(status, "up");
            break;
        case LV_DIR_BOTTOM:
            lv_label_set_text(status, "down");
            break;
        default:
            break;
    }
}

/* One-shot delayed timer target: tapping the button arms a 150 ms timer. */
static void timer_done_cb(lv_timer_t * timer)
{
    lv_obj_t * status = (lv_obj_t *)lv_timer_get_user_data(timer);
    lv_label_set_text(status, "done");
}

static void timer_btn_cb(lv_event_t * event)
{
    lv_obj_t * status = (lv_obj_t *)lv_event_get_user_data(event);
    lv_label_set_text(status, "pending");
    lv_timer_t * timer = lv_timer_create(timer_done_cb, 150, status);
    lv_timer_set_repeat_count(timer, 1);
}

static lv_obj_t * make_label(lv_obj_t * parent, int x, int y, int w, int h,
                             const char * text, const char * name)
{
    lv_obj_t * label = lv_label_create(parent);
    lv_obj_set_pos(label, x, y);
    lv_obj_set_size(label, w, h);
    lv_label_set_text(label, text);
    NAME_OBJ(label, name);
    return label;
}

static lv_obj_t * make_button(lv_obj_t * parent, int x, int y, int w, int h, const char * name)
{
    lv_obj_t * button = lv_button_create(parent);
    lv_obj_set_pos(button, x, y);
    lv_obj_set_size(button, w, h);
    NAME_OBJ(button, name);
    return button;
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    lv_obj_t * root = parent;
    if(root == NULL) root = lv_obj_create(NULL);

    lv_obj_set_style_bg_color(root, lv_color_hex(0x101820), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    /* Vertical scroll container with content taller than its viewport. */
    lv_obj_t * scroll = lv_obj_create(root);
    lv_obj_set_pos(scroll, 10, 10);
    lv_obj_set_size(scroll, 130, 200);
    lv_obj_set_style_pad_all(scroll, 0, 0);
    lv_obj_set_style_pad_row(scroll, 0, 0);
    lv_obj_set_flex_flow(scroll, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_scroll_dir(scroll, LV_DIR_VER);
    NAME_OBJ(scroll, "scroll.box");
    for(int i = 0; i < SCROLL_ITEMS; i++) {
        lv_obj_t * item = lv_obj_create(scroll);
        lv_obj_set_size(item, lv_pct(100), SCROLL_ITEM_H);
        lv_obj_remove_flag(item, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_set_style_bg_color(item, lv_color_hex(i % 2 ? 0x224466 : 0x336699), 0);
        char name[32];
        snprintf(name, sizeof(name), "scroll.item.%d", i);
        NAME_OBJ(item, name);
        lv_obj_t * label = lv_label_create(item);
        lv_label_set_text_fmt(label, "row %d", i);
        lv_obj_center(label);
    }

    /* Horizontal slider: a drag should move its value well above zero. */
    lv_obj_t * slider = lv_slider_create(root);
    lv_obj_set_pos(slider, 140, 20);
    lv_obj_set_size(slider, 90, 16);
    lv_slider_set_range(slider, 0, 100);
    lv_slider_set_value(slider, 0, LV_ANIM_OFF);
    NAME_OBJ(slider, "ctrl.slider");

    /* Long press vs short click target. */
    lv_obj_t * hold_status = make_label(root, 140, 108, 90, 20, "idle", "ctrl.hold_status");
    lv_obj_t * hold = make_button(root, 140, 62, 90, 38, "ctrl.hold");
    lv_obj_add_event_cb(hold, hold_event_cb, LV_EVENT_LONG_PRESSED, hold_status);
    lv_obj_add_event_cb(hold, hold_event_cb, LV_EVENT_SHORT_CLICKED, hold_status);
    lv_obj_t * hold_label = lv_label_create(hold);
    lv_label_set_text(hold_label, "hold");
    lv_obj_center(hold_label);

    /* Non-scrollable area reporting LVGL's direction gesture. */
    lv_obj_t * swipe_area = lv_obj_create(root);
    lv_obj_set_pos(swipe_area, 140, 136);
    lv_obj_set_size(swipe_area, 90, 88);
    lv_obj_remove_flag(swipe_area, LV_OBJ_FLAG_SCROLLABLE);
    /* Stop LV_EVENT_GESTURE bubbling at the area so its callback sees it
       instead of the screen root. */
    lv_obj_remove_flag(swipe_area, LV_OBJ_FLAG_GESTURE_BUBBLE);
    lv_obj_set_style_bg_color(swipe_area, lv_color_hex(0x445566), 0);
    NAME_OBJ(swipe_area, "ctrl.swipe_area");
    lv_obj_t * gesture_status = make_label(root, 140, 232, 90, 20, "none", "ctrl.gesture_status");
    lv_obj_add_event_cb(swipe_area, swipe_area_cb, LV_EVENT_GESTURE, gesture_status);
    lv_obj_t * area_label = lv_label_create(swipe_area);
    lv_label_set_text(area_label, "swipe");
    lv_obj_center(area_label);

    /* Delayed one-shot timer target. */
    lv_obj_t * timer_status = make_label(root, 10, 264, 120, 20, "waiting", "ctrl.timer_status");
    lv_obj_t * timer_btn = make_button(root, 10, 288, 120, 28, "ctrl.timer_btn");
    lv_obj_add_event_cb(timer_btn, timer_btn_cb, LV_EVENT_CLICKED, timer_status);
    lv_obj_t * timer_label = lv_label_create(timer_btn);
    lv_label_set_text(timer_label, "arm");
    lv_obj_center(timer_label);

    if(parent == NULL) lv_screen_load(root);
    (void)slider;
    return root;
}
