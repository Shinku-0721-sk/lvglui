#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct {
    int type; /* 1=int, 2=double, 3=bool, 4=str */
    char topic[64];
    int64_t i_val;
    double d_val;
    int b_val;
    char s_val[256];
} ui_port_msg_t;

double ui_port_get_temp(void);
int64_t ui_port_get_seq(void);
const char * ui_port_get_status(void);
const char * ui_port_get_tag(void);
int ui_port_pop_by_topic(const char * topic, ui_port_msg_t * out);
int ui_port_pop_any(ui_port_msg_t * out);
uint32_t ui_port_msg_dropped(void);
