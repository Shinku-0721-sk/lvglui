#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Queue message delivered from the application to the UI. */
typedef struct {
    int type; /* 1=int, 2=double, 3=bool, 4=str */
    char topic[64];
    int64_t i_val;
    double d_val;
    int b_val;
    char s_val[256];
} ui_port_msg_t;

double ui_port_get_temp(void);
int64_t ui_port_get_lux(void);
const char * ui_port_get_status(void);
int ui_port_pop_pulse(ui_port_msg_t * out);
void ui_port_set_auto_mode(bool on);

#ifdef __cplusplus
}
#endif
