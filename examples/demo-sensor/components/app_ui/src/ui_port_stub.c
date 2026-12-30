#include "ui_port.h"

#ifdef LVGLUI_HOST
#include <string.h>
#include "ui_mock.h"

double ui_port_get_temp(void)
{
    return ui_mock_get_double("temp", 23.8);
}

int64_t ui_port_get_lux(void)
{
    return ui_mock_get_int("lux", 420);
}

const char * ui_port_get_status(void)
{
    return ui_mock_get_str("status", "OK");
}

static void convert_msg(const ui_mock_msg_t * src, ui_port_msg_t * dst)
{
    memset(dst, 0, sizeof(*dst));
    dst->type = (int)src->type;
    memcpy(dst->topic, src->topic, sizeof(dst->topic) - 1);
    dst->i_val = src->i_val;
    dst->d_val = src->d_val;
    dst->b_val = src->b_val;
    memcpy(dst->s_val, src->s_val, sizeof(dst->s_val) - 1);
}

int ui_port_pop_pulse(ui_port_msg_t * out)
{
    ui_mock_msg_t msg;
    if(!out || !ui_mock_pop_msg_by_topic("pulse", &msg)) return 0;
    convert_msg(&msg, out);
    return 1;
}

void ui_port_set_auto_mode(bool on)
{
    (void)ui_mock_emit_bool("auto_mode", on ? 1 : 0);
}
#endif
