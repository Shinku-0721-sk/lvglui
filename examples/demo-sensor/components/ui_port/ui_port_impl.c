#include "ui_port.h"

/* Firmware implementation for the demo sensor dashboard.
 *
 * Replace the default returns below with real sensor/BSP reads, e.g.:
 *   - ui_port_get_temp():   SHT30 / SHT40 temperature in °C
 *   - ui_port_get_lux():    LTR-303 ambient light sensor in lux
 *   - ui_port_get_status(): Wi-Fi / MQTT / sensor health state
 *   - ui_port_pop_pulse():  pop a heart-rate / pulse event from your queue
 * Keep the signatures stable: the same ui_port.h is compiled into the UI.
 */
double ui_port_get_temp(void)
{
    return 23.5; /* TODO: read the real temperature sensor */
}

int64_t ui_port_get_lux(void)
{
    return 320; /* TODO: read the real ambient light sensor */
}

const char * ui_port_get_status(void)
{
    return "在线"; /* TODO: map the real device status */
}

int ui_port_pop_pulse(ui_port_msg_t * out)
{
    (void)out;
    return 0; /* TODO: pop a real pulse event */
}

void ui_port_set_auto_mode(bool on)
{
    (void)on; /* TODO: enable or disable automatic temperature control */
}
