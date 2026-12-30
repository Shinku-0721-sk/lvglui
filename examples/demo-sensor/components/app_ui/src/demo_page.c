#include <stdio.h>
#include <string.h>

#include "demo_page.h"
#include "demo_avatar.h"
#include "ui_port.h"

#define C_BG       0x0B1220
#define C_CARD     0x141E32
#define C_BORDER   0x24314D
#define C_TEXT     0xE6EDF7
#define C_MUTED    0x8FA3BF
#define C_CYAN     0x4FD1C5
#define C_BLUE     0x60A5FA
#define C_AMBER    0xFBBF24
#define C_GREEN    0x34D399

typedef struct {
    lv_obj_t *lbl_temp;
    lv_obj_t *lbl_lux;
    lv_obj_t *lbl_status;
    lv_obj_t *lbl_pulse;
    lv_obj_t *btn_auto;
    lv_timer_t *timer;
    int pulse_count;
    int64_t pulse_last;
    bool auto_mode;
} demo_state_t;

static demo_state_t s_state;

static lv_obj_t *card_new(lv_obj_t *parent)
{
    lv_obj_t *card = lv_obj_create(parent);

    lv_obj_remove_flag(card, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_style_bg_color(card, lv_color_hex(C_CARD), 0);
    lv_obj_set_style_bg_opa(card, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(card, 1, 0);
    lv_obj_set_style_border_color(card, lv_color_hex(C_BORDER), 0);
    lv_obj_set_style_radius(card, 12, 0);
    lv_obj_set_style_pad_all(card, 9, 0);
    lv_obj_set_style_pad_row(card, 2, 0);
    lv_obj_set_flex_flow(card, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(card, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START);

    return card;
}

static lv_obj_t *metric_card(lv_obj_t *parent, const char *caption, const char *value, uint32_t color)
{
    lv_obj_t *card = card_new(parent);
    lv_obj_set_height(card, 54);
    lv_obj_set_width(card, 0);
    lv_obj_set_flex_grow(card, 1);

    lv_obj_t *cap = lv_label_create(card);
    lv_label_set_text(cap, caption);
    lv_obj_set_style_text_color(cap, lv_color_hex(C_MUTED), 0);

    lv_obj_t *val = lv_label_create(card);
    lv_label_set_text(val, value);
    lv_obj_set_style_text_color(val, lv_color_hex(color), 0);
    return val;
}

static lv_obj_t *row_new(lv_obj_t *parent)
{
    lv_obj_t *row = lv_obj_create(parent);

    lv_obj_remove_flag(row, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(row, LV_PCT(100), 54);
    lv_obj_set_style_bg_opa(row, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_set_style_pad_column(row, 6, 0);
    lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(row, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);

    return row;
}

static void refresh_sensor_ui(void)
{
    char buf[64];
    double temp = ui_port_get_temp();
    int64_t lux = ui_port_get_lux();
    const char *status = ui_port_get_status();

    if(s_state.lbl_temp) {
        snprintf(buf, sizeof(buf), "%.1f °C", temp);
        lv_label_set_text(s_state.lbl_temp, buf);
    }
    if(s_state.lbl_lux) {
        snprintf(buf, sizeof(buf), "%lld lx", (long long)lux);
        lv_label_set_text(s_state.lbl_lux, buf);
    }
    if(s_state.lbl_status) {
        lv_label_set_text(s_state.lbl_status, (status && status[0]) ? status : "在线");
    }
    if(s_state.lbl_pulse && s_state.pulse_count > 0) {
        snprintf(buf, sizeof(buf), "脉搏 %d · %lld", s_state.pulse_count, (long long)s_state.pulse_last);
        lv_label_set_text(s_state.lbl_pulse, buf);
    }
}

static void sensor_timer_cb(lv_timer_t *timer)
{
    LV_UNUSED(timer);
    ui_port_msg_t msg;
    while(ui_port_pop_pulse(&msg)) {
        s_state.pulse_count++;
        if(msg.type == 1) s_state.pulse_last = msg.i_val;
        else if(msg.type == 2) s_state.pulse_last = (int64_t)msg.d_val;
    }
    refresh_sensor_ui();
}

static void on_root_delete(lv_event_t *e)
{
    LV_UNUSED(e);
    if(s_state.timer) {
        lv_timer_delete(s_state.timer);
        s_state.timer = NULL;
    }
}

static void on_auto_btn_clicked(lv_event_t *e)
{
    LV_UNUSED(e);
    s_state.auto_mode = !s_state.auto_mode;
    if(s_state.btn_auto) {
        lv_obj_set_style_bg_color(s_state.btn_auto,
                                  lv_color_hex(s_state.auto_mode ? C_CYAN : C_CARD), 0);
        lv_obj_t *lbl = lv_obj_get_child(s_state.btn_auto, 0);
        if(lbl) {
            lv_obj_set_style_text_color(lbl,
                                        lv_color_hex(s_state.auto_mode ? C_BG : C_TEXT), 0);
        }
    }
    ui_port_set_auto_mode(s_state.auto_mode);
}

lv_obj_t *demo_sensor_create(lv_obj_t *parent)
{
    memset(&s_state, 0, sizeof(s_state));

    lv_obj_t *root = lv_obj_create(parent);

    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(root, LV_PCT(100), LV_PCT(100));
    lv_obj_set_style_bg_color(root, lv_color_hex(C_BG), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(root, 0, 0);
    lv_obj_set_style_radius(root, 0, 0);
    lv_obj_set_style_pad_all(root, 10, 0);
    lv_obj_set_style_pad_row(root, 6, 0);
    lv_obj_set_flex_flow(root, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(root, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START);

    lv_obj_t *header = lv_obj_create(root);
    lv_obj_remove_flag(header, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(header, LV_PCT(100), 24);
    lv_obj_set_style_bg_opa(header, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(header, 0, 0);
    lv_obj_set_style_pad_all(header, 0, 0);
    lv_obj_set_flex_flow(header, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(header, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);

    lv_obj_t *title = lv_label_create(header);
    lv_label_set_text(title, "环境监测");
    lv_obj_set_style_text_color(title, lv_color_hex(C_TEXT), 0);

    lv_obj_t *badge = lv_obj_create(header);
    lv_obj_remove_flag(badge, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(badge, LV_SIZE_CONTENT, 20);
    lv_obj_set_style_bg_color(badge, lv_color_hex(C_GREEN), 0);
    lv_obj_set_style_bg_opa(badge, LV_OPA_20, 0);
    lv_obj_set_style_border_width(badge, 0, 0);
    lv_obj_set_style_radius(badge, 10, 0);
    lv_obj_set_style_pad_all(badge, 5, 0);
    lv_obj_set_style_pad_column(badge, 4, 0);
    lv_obj_set_flex_flow(badge, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(badge, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);

    lv_obj_t *dot = lv_obj_create(badge);
    lv_obj_remove_flag(dot, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(dot, 5, 5);
    lv_obj_set_style_bg_color(dot, lv_color_hex(C_GREEN), 0);
    lv_obj_set_style_bg_opa(dot, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(dot, 0, 0);
    lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);

    lv_obj_t *online = lv_label_create(badge);
    lv_label_set_text(online, "在线");
    lv_obj_set_style_text_color(online, lv_color_hex(C_GREEN), 0);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(online, "lbl_status");
#endif
    s_state.lbl_status = online;

    lv_obj_t *hero = card_new(root);
    lv_obj_set_size(hero, LV_PCT(100), 92);
    lv_obj_set_style_pad_all(hero, 10, 0);
    lv_obj_set_style_pad_column(hero, 10, 0);
    lv_obj_set_flex_flow(hero, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(hero, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);

    lv_obj_t *avatar_box = lv_obj_create(hero);
    lv_obj_remove_flag(avatar_box, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(avatar_box, 70, 70);
    lv_obj_set_style_bg_opa(avatar_box, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(avatar_box, 2, 0);
    lv_obj_set_style_border_color(avatar_box, lv_color_hex(C_CYAN), 0);
    lv_obj_set_style_radius(avatar_box, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_clip_corner(avatar_box, true, 0);
    lv_obj_set_style_pad_all(avatar_box, 0, 0);

    lv_obj_t *avatar = lv_image_create(avatar_box);
    lv_image_set_src(avatar, &demo_avatar);
    lv_image_set_scale(avatar, 140);
    lv_obj_center(avatar);
    lv_obj_remove_flag(avatar, LV_OBJ_FLAG_CLICKABLE);

    lv_obj_t *info = lv_obj_create(hero);
    lv_obj_remove_flag(info, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_height(info, LV_PCT(100));
    lv_obj_set_width(info, 0);
    lv_obj_set_flex_grow(info, 1);
    lv_obj_set_style_bg_opa(info, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(info, 0, 0);
    lv_obj_set_style_pad_all(info, 0, 0);
    lv_obj_set_style_pad_row(info, 2, 0);
    lv_obj_set_flex_flow(info, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(info, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START);

    lv_obj_t *caption = lv_label_create(info);
    lv_label_set_text(caption, "室内温度");
    lv_obj_set_style_text_color(caption, lv_color_hex(C_MUTED), 0);

    lv_obj_t *temperature = lv_label_create(info);
    lv_label_set_text(temperature, "23.5 °C");
    lv_obj_set_style_text_color(temperature, lv_color_hex(C_TEXT), 0);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(temperature, "lbl_temp");
#endif
    s_state.lbl_temp = temperature;

    lv_obj_t *comfort = lv_label_create(info);
    lv_label_set_text(comfort, "舒适 · 58% RH");
    lv_obj_set_style_text_color(comfort, lv_color_hex(C_CYAN), 0);

    lv_obj_t *row1 = row_new(root);
    metric_card(row1, "湿度", "58 %", C_CYAN);
    metric_card(row1, "气压", "1013 hPa", C_BLUE);

    lv_obj_t *row2 = row_new(root);
    lv_obj_t *lux = metric_card(row2, "光照", "320 lx", C_AMBER);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(lux, "lbl_lux");
#endif
    s_state.lbl_lux = lux;
    metric_card(row2, "空气质量", "优", C_GREEN);

    lv_obj_t *footer = lv_obj_create(root);
    lv_obj_remove_flag(footer, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(footer, LV_PCT(100), 22);
    lv_obj_set_style_bg_opa(footer, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(footer, 0, 0);
    lv_obj_set_style_pad_all(footer, 0, 0);
    lv_obj_set_flex_flow(footer, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(footer, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);

    lv_obj_t *updated = lv_label_create(footer);
    lv_label_set_text(updated, "12:30 更新");
    lv_obj_set_style_text_color(updated, lv_color_hex(C_MUTED), 0);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(updated, "lbl_pulse");
#endif
    s_state.lbl_pulse = updated;

    lv_obj_t *btn_auto = lv_button_create(footer);
    lv_obj_set_size(btn_auto, 52, 20);
    lv_obj_set_style_bg_color(btn_auto, lv_color_hex(C_CARD), 0);
    lv_obj_set_style_bg_opa(btn_auto, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(btn_auto, 1, 0);
    lv_obj_set_style_border_color(btn_auto, lv_color_hex(C_BORDER), 0);
    lv_obj_set_style_radius(btn_auto, 10, 0);
    lv_obj_set_style_pad_all(btn_auto, 0, 0);
    lv_obj_set_style_shadow_width(btn_auto, 0, 0);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(btn_auto, "btn_auto");
#endif
    lv_obj_t *auto_lbl = lv_label_create(btn_auto);
    lv_label_set_text(auto_lbl, "自动");
    lv_obj_set_style_text_color(auto_lbl, lv_color_hex(C_TEXT), 0);
    lv_obj_center(auto_lbl);
    lv_obj_add_event_cb(btn_auto, on_auto_btn_clicked, LV_EVENT_CLICKED, NULL);
    s_state.btn_auto = btn_auto;

    refresh_sensor_ui();
    s_state.timer = lv_timer_create(sensor_timer_cb, 50, NULL);
    lv_obj_add_event_cb(root, on_root_delete, LV_EVENT_DELETE, NULL);

    return root;
}
