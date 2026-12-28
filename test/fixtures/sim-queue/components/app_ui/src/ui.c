#include <stdio.h>
#include <string.h>

#include "lvgl.h"
#include "ui.h"
#include "ui_port.h"

typedef struct {
    lv_obj_t * lbl_temp;
    lv_obj_t * lbl_seq;
    lv_obj_t * lbl_status;
    lv_obj_t * lbl_tag;
    lv_obj_t * lbl_pulse;
    lv_obj_t * lbl_log;
    lv_obj_t * lbl_other;
    lv_obj_t * lbl_dropped;
    lv_timer_t * timer;
    int pulse_count;
    int64_t pulse_sum;
    int log_count;
    char last_log[64];
    int other_count;
} sim_ui_state_t;

static sim_ui_state_t s_state;

static lv_obj_t * make_label(lv_obj_t * parent, const char * name, int y, uint32_t hex)
{
    lv_obj_t * lbl = lv_label_create(parent);
    lv_obj_set_name(lbl, name);
    lv_obj_set_style_text_color(lbl, lv_color_hex(hex), 0);
    lv_obj_align(lbl, LV_ALIGN_TOP_LEFT, 8, y);
    lv_label_set_text(lbl, "-");
    return lbl;
}

static void refresh_ui(void)
{
    char buf[96];

    snprintf(buf, sizeof(buf), "%.1fC", ui_port_get_temp());
    lv_label_set_text(s_state.lbl_temp, buf);

    snprintf(buf, sizeof(buf), "SEQ:%lld", (long long)ui_port_get_seq());
    lv_label_set_text(s_state.lbl_seq, buf);

    lv_label_set_text(s_state.lbl_status, ui_port_get_status());
    lv_label_set_text(s_state.lbl_tag, ui_port_get_tag());

    snprintf(buf, sizeof(buf), "PULSE:%d/%lld", s_state.pulse_count, (long long)s_state.pulse_sum);
    lv_label_set_text(s_state.lbl_pulse, buf);

    snprintf(buf, sizeof(buf), "LOG:%d:%s", s_state.log_count, s_state.last_log[0] ? s_state.last_log : "-");
    lv_label_set_text(s_state.lbl_log, buf);

    snprintf(buf, sizeof(buf), "OTHER:%d", s_state.other_count);
    lv_label_set_text(s_state.lbl_other, buf);

    snprintf(buf, sizeof(buf), "DROP:%u", (unsigned)ui_port_msg_dropped());
    lv_label_set_text(s_state.lbl_dropped, buf);
}

static void sim_timer_cb(lv_timer_t * timer)
{
    LV_UNUSED(timer);
    ui_port_msg_t msg;

    /* Consume all queued "pulse" messages first (FIFO order preserved). */
    while(ui_port_pop_by_topic("pulse", &msg)) {
        if(msg.type == 1) {
            s_state.pulse_count++;
            s_state.pulse_sum += msg.i_val;
        }
    }

    /* Consume all remaining queued messages via generic FIFO pop. */
    while(ui_port_pop_any(&msg)) {
        if(strcmp(msg.topic, "log") == 0 && msg.type == 4) {
            s_state.log_count++;
            size_t len = strlen(msg.s_val);
            if(len >= sizeof(s_state.last_log)) len = sizeof(s_state.last_log) - 1;
            memcpy(s_state.last_log, msg.s_val, len);
            s_state.last_log[len] = '\0';
        }
        else {
            s_state.other_count++;
        }
    }

    refresh_ui();
}

static void on_root_delete(lv_event_t * e)
{
    LV_UNUSED(e);
    if(s_state.timer) {
        lv_timer_delete(s_state.timer);
        s_state.timer = NULL;
    }
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    memset(&s_state, 0, sizeof(s_state));
    lv_obj_t * root = parent ? parent : lv_obj_create(NULL);
    lv_obj_set_style_bg_color(root, lv_color_hex(0x0F172A), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    s_state.lbl_temp    = make_label(root, "lbl_temp",    12, 0xFFFFFF);
    s_state.lbl_seq     = make_label(root, "lbl_seq",     44, 0x93C5FD);
    s_state.lbl_status  = make_label(root, "lbl_status",  76, 0xFDE047);
    s_state.lbl_tag     = make_label(root, "lbl_tag",    108, 0xC4B5FD);
    s_state.lbl_pulse   = make_label(root, "lbl_pulse",  140, 0x4ADE80);
    s_state.lbl_log     = make_label(root, "lbl_log",    172, 0xFDBA74);
    s_state.lbl_other   = make_label(root, "lbl_other",  204, 0x67E8F9);
    s_state.lbl_dropped = make_label(root, "lbl_dropped", 236, 0xF87171);

    refresh_ui();
    s_state.timer = lv_timer_create(sim_timer_cb, 10, NULL);
    lv_obj_add_event_cb(root, on_root_delete, LV_EVENT_DELETE, NULL);

    if(!parent) lv_screen_load(root);
    return root;
}
