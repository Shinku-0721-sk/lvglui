#include "ui_port.h"

#ifdef LVGLUI_HOST
/* Host preview only: the firmware links components/ui_port/ui_port_impl.c. */
float ui_port_get_value(void)
{
    return 1.0f;
}
#endif
