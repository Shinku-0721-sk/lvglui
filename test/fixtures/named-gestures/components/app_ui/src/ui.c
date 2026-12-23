#include <stdio.h>
#include "ui.h"

#if LV_USE_OBJ_NAME
#define NAME_OBJ(obj, label) lv_obj_set_name((obj), (label))
#else
#define NAME_OBJ(obj, label) ((void)0)
#endif

#define LIST_ITEMS 12
#define LIST_ITEM_H 56

static lv_obj_t *s_page1;
static lv_obj_t *s_page2;
static lv_obj_t *s_count_label;
static int s_count;

static void count_cb(lv_event_t *event)
{
    LV_UNUSED(event);
    s_count++;
    char buf[16];
    snprintf(buf, sizeof(buf), "%d", s_count);
    lv_label_set_text(s_count_label, buf);
}

static void goto_page2_cb(lv_event_t *event)
{
    LV_UNUSED(event);
    if (s_page2) lv_screen_load(s_page2);
}

static void reset_cb(lv_event_t *event)
{
    lv_obj_t *status = (lv_obj_t *)lv_event_get_user_data(event);
    lv_label_set_text(status, "reset");
}

static lv_obj_t *build_page2(void)
{
    lv_obj_t *page = lv_obj_create(NULL);
    lv_obj_set_style_bg_color(page, lv_color_hex(0x182028), 0);
    lv_obj_set_style_bg_opa(page, LV_OPA_COVER, 0);
    lv_obj_remove_flag(page, LV_OBJ_FLAG_SCROLLABLE);

    /* Long-press reset button and its status label. */
    lv_obj_t *lbl_reset = lv_label_create(page);
    lv_obj_set_pos(lbl_reset, 12, 12);
    lv_obj_set_size(lbl_reset, 96, 20);
    lv_label_set_text(lbl_reset, "ready");
    NAME_OBJ(lbl_reset, "lbl_reset");

    lv_obj_t *btn_reset = lv_button_create(page);
    lv_obj_set_pos(btn_reset, 12, 36);
    lv_obj_set_size(btn_reset, 96, 36);
    lv_obj_add_event_cb(btn_reset, reset_cb, LV_EVENT_LONG_PRESSED, lbl_reset);
    NAME_OBJ(btn_reset, "btn_reset");
    lv_obj_t *reset_text = lv_label_create(btn_reset);
    lv_label_set_text(reset_text, "hold reset");
    lv_obj_center(reset_text);

    /* Horizontal slider starting at 80 so drag:@slider_val,20% moves backward. */
    lv_obj_t *slider = lv_slider_create(page);
    lv_obj_set_pos(slider, 16, 92);
    lv_obj_set_size(slider, 208, 20);
    lv_slider_set_range(slider, 0, 100);
    lv_slider_set_value(slider, 80, LV_ANIM_OFF);
    NAME_OBJ(slider, "slider_val");

    /* Vertical scrollable list with overflow. */
    lv_obj_t *list = lv_obj_create(page);
    lv_obj_set_pos(list, 12, 128);
    lv_obj_set_size(list, 216, 180);
    lv_obj_set_style_pad_all(list, 0, 0);
    lv_obj_set_style_pad_row(list, 0, 0);
    lv_obj_set_flex_flow(list, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_scroll_dir(list, LV_DIR_VER);
    NAME_OBJ(list, "list_items");
    for (int i = 0; i < LIST_ITEMS; i++) {
        lv_obj_t *item = lv_obj_create(list);
        lv_obj_set_size(item, lv_pct(100), LIST_ITEM_H);
        lv_obj_remove_flag(item, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_set_style_bg_color(item, lv_color_hex(i % 2 ? 0x224466 : 0x336699), 0);
        lv_obj_t *label = lv_label_create(item);
        lv_label_set_text_fmt(label, "item %d", i);
        lv_obj_center(label);
    }

    return page;
}

lv_obj_t *ui_start(lv_obj_t *parent)
{
    s_count = 0;
    s_page1 = parent ? parent : lv_obj_create(NULL);
    s_page2 = build_page2();

    lv_obj_set_style_bg_color(s_page1, lv_color_hex(0x101820), 0);
    lv_obj_set_style_bg_opa(s_page1, LV_OPA_COVER, 0);
    lv_obj_remove_flag(s_page1, LV_OBJ_FLAG_SCROLLABLE);

    s_count_label = lv_label_create(s_page1);
    lv_obj_set_pos(s_count_label, 16, 20);
    lv_obj_set_size(s_count_label, 100, 24);
    lv_label_set_text(s_count_label, "0");
    NAME_OBJ(s_count_label, "lbl_count");

    lv_obj_t *btn_count = lv_button_create(s_page1);
    lv_obj_set_pos(btn_count, 16, 56);
    lv_obj_set_size(btn_count, 208, 44);
    lv_obj_add_event_cb(btn_count, count_cb, LV_EVENT_CLICKED, NULL);
    NAME_OBJ(btn_count, "btn_count");
    lv_obj_t *count_text = lv_label_create(btn_count);
    lv_label_set_text(count_text, "+1");
    lv_obj_center(count_text);

    lv_obj_t *btn_goto = lv_button_create(s_page1);
    lv_obj_set_pos(btn_goto, 16, 120);
    lv_obj_set_size(btn_goto, 208, 44);
    lv_obj_add_event_cb(btn_goto, goto_page2_cb, LV_EVENT_CLICKED, NULL);
    NAME_OBJ(btn_goto, "btn_goto_page2");
    lv_obj_t *goto_text = lv_label_create(btn_goto);
    lv_label_set_text(goto_text, "page 2");
    lv_obj_center(goto_text);

    /* Directly hidden button for negative visibility test. */
    lv_obj_t *hidden_btn = lv_button_create(s_page1);
    lv_obj_set_pos(hidden_btn, 16, 184);
    lv_obj_set_size(hidden_btn, 100, 36);
    lv_obj_add_flag(hidden_btn, LV_OBJ_FLAG_HIDDEN);
    NAME_OBJ(hidden_btn, "hidden_btn");

    /* Visible child inside a hidden ancestor container. */
    lv_obj_t *hidden_parent = lv_obj_create(s_page1);
    lv_obj_set_pos(hidden_parent, 124, 184);
    lv_obj_set_size(hidden_parent, 100, 44);
    lv_obj_add_flag(hidden_parent, LV_OBJ_FLAG_HIDDEN);
    NAME_OBJ(hidden_parent, "hidden_parent");
    lv_obj_t *child_in_hidden = lv_button_create(hidden_parent);
    lv_obj_set_pos(child_in_hidden, 0, 0);
    lv_obj_set_size(child_in_hidden, 80, 30);
    NAME_OBJ(child_in_hidden, "child_in_hidden");

    /* Off-screen button for bounds intersection test. */
    lv_obj_t *offscreen_btn = lv_button_create(s_page1);
    lv_obj_set_pos(offscreen_btn, 300, 10);
    lv_obj_set_size(offscreen_btn, 60, 30);
    NAME_OBJ(offscreen_btn, "offscreen_btn");

    if (parent == NULL) lv_screen_load(s_page1);
    return s_page1;
}
