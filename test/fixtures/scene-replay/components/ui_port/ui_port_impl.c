#include "ui_port.h"

float ui_port_get_temp(void)
{
    return 25.0f;
}

bool ui_port_is_online(void)
{
    return true;
}

const char * ui_port_get_status(void)
{
    return "OK";
}
