#include "ui_port.h"

#ifdef LVGLUI_HOST
#include <string.h>
#include "ui_mock.h"

double ui_port_get_temp(void)
{
    return ui_mock_get_double("temp", 20.0);
}

int64_t ui_port_get_seq(void)
{
    return ui_mock_get_int("seq", 0);
}

const char * ui_port_get_status(void)
{
    return ui_mock_get_str("status", "INIT");
}

const char * ui_port_get_tag(void)
{
    return ui_mock_get_str("tag", "BASE");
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

int ui_port_pop_by_topic(const char * topic, ui_port_msg_t * out)
{
    ui_mock_msg_t m;
    if(!out || !ui_mock_pop_msg_by_topic(topic, &m)) return 0;
    convert_msg(&m, out);
    return 1;
}

int ui_port_pop_any(ui_port_msg_t * out)
{
    ui_mock_msg_t m;
    if(!out || !ui_mock_pop_msg(&m)) return 0;
    convert_msg(&m, out);
    return 1;
}

uint32_t ui_port_msg_dropped(void)
{
    return ui_mock_msg_dropped();
}
#endif
