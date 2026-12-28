#include "ui_port.h"

double ui_port_get_temp(void) { return 20.0; }
int64_t ui_port_get_seq(void) { return 0; }
const char * ui_port_get_status(void) { return "INIT"; }
const char * ui_port_get_tag(void) { return "BASE"; }
int ui_port_pop_by_topic(const char * topic, ui_port_msg_t * out)
{
    (void)topic;
    (void)out;
    return 0;
}
int ui_port_pop_any(ui_port_msg_t * out)
{
    (void)out;
    return 0;
}
uint32_t ui_port_msg_dropped(void) { return 0; }
