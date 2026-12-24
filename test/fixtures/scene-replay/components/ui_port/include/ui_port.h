#pragma once

#include <stdbool.h>

float ui_port_get_temp(void);
bool ui_port_is_online(void);
const char * ui_port_get_status(void);
