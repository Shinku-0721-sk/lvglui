#include "ui_port.h"

#ifdef LVGLUI_HOST
#include "ui_mock.h"

float ui_port_get_temp(void)
{
    return (float)lvglui_mock_num("temp", 25.0);
}

bool ui_port_is_online(void)
{
    return lvglui_mock_bool("online", 1) != 0;
}

const char * ui_port_get_status(void)
{
    return lvglui_mock_str("status", "OK");
}
#endif
