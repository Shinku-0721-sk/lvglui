/**
 * @file ui_sim.c
 * Pure C11 zero-dependency parser and virtual-clock timeline executor for
 * lvglui-sim-v1 JSON trace files. Shared by shot.exe and ui.dll via ui_obj.
 */
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ui_host.h"
#include "ui_mock.h"
#include "ui_sim.h"
#include "path_utf8.h"

#define SIM_DEFAULT_TICK_MS 33

typedef enum {
    SIM_OP_SET = 1,
    SIM_OP_PUSH = 2
} sim_op_kind_t;

typedef struct {
    uint32_t time_ms;
    sim_op_kind_t kind;
    ui_mock_val_type_t val_type;
    char key[UI_MOCK_MAX_KEY + 1];
    int64_t i_val;
    double d_val;
    int b_val;
    char * s_val;
} sim_op_t;

typedef struct {
    int loaded;
    int has_duration;
    int has_tick;
    uint32_t duration_ms;
    int tick_ms;
    size_t event_count;
    size_t set_ops;
    size_t push_ops;
    sim_op_t * ops;
    size_t op_count;
    size_t op_cap;
    size_t next_op;
} sim_trace_t;

static sim_trace_t g_sim = {0};
static int g_tick_ms = SIM_DEFAULT_TICK_MS;
static uint32_t g_next_tick_t = SIM_DEFAULT_TICK_MS;
static char g_last_err[256] = {0};

static void sim_trace_free(sim_trace_t * tr)
{
    if(!tr) return;
    if(tr->ops) {
        for(size_t i = 0; i < tr->op_count; i++) {
            free(tr->ops[i].s_val);
        }
        free(tr->ops);
    }
    memset(tr, 0, sizeof(*tr));
}

static uint32_t sim_effective_duration(const sim_trace_t * tr)
{
    if(!tr || !tr->loaded) return 0u;
    if(tr->has_duration) return tr->duration_ms;
    if(tr->op_count > 0) return tr->ops[tr->op_count - 1u].time_ms;
    return 0u;
}

static int sim_op_append(sim_trace_t * tr, const sim_op_t * src, const char * str_val)
{
    if(tr->op_count >= SIM_MAX_OPS) return -1;
    if(tr->op_count == tr->op_cap) {
        size_t next_cap = tr->op_cap == 0 ? 64u : (tr->op_cap > SIM_MAX_OPS / 2u ? SIM_MAX_OPS : tr->op_cap * 2u);
        if(next_cap < tr->op_cap || next_cap > SIZE_MAX / sizeof(sim_op_t)) return -1;
        sim_op_t * grown = (sim_op_t *)realloc(tr->ops, next_cap * sizeof(sim_op_t));
        if(!grown) return -1;
        tr->ops = grown;
        tr->op_cap = next_cap;
    }
    sim_op_t * dst = &tr->ops[tr->op_count];
    *dst = *src;
    dst->s_val = NULL;
    if(str_val) {
        size_t len = strlen(str_val);
        dst->s_val = (char *)malloc(len + 1u);
        if(!dst->s_val) return -1;
        memcpy(dst->s_val, str_val, len + 1u);
    }
    tr->op_count++;
    return 0;
}

static void sim_skip_ws(const char ** pp)
{
    const char * p = *pp;
    while(*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    *pp = p;
}

static int sim_hex_val(char c)
{
    if(c >= '0' && c <= '9') return c - '0';
    if(c >= 'a' && c <= 'f') return c - 'a' + 10;
    if(c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int sim_parse_hex4(const char ** pp, uint32_t * out)
{
    const char * p = *pp;
    uint32_t v = 0;
    for(int i = 0; i < 4; i++) {
        int h = sim_hex_val(p[i]);
        if(h < 0) return -1;
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    *pp = p + 4;
    return 0;
}

static int sim_append_utf8(char * out, size_t max_bytes, size_t * len, uint32_t cp)
{
    char enc[4];
    size_t n = 0;
    if(cp == 0 || cp > 0x10FFFFu) return -1;
    if(cp <= 0x7Fu) {
        enc[0] = (char)cp;
        n = 1;
    }
    else if(cp <= 0x7FFu) {
        enc[0] = (char)(0xC0u | (cp >> 6));
        enc[1] = (char)(0x80u | (cp & 0x3Fu));
        n = 2;
    }
    else if(cp <= 0xFFFFu) {
        enc[0] = (char)(0xE0u | (cp >> 12));
        enc[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[2] = (char)(0x80u | (cp & 0x3Fu));
        n = 3;
    }
    else {
        enc[0] = (char)(0xF0u | (cp >> 18));
        enc[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        enc[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[3] = (char)(0x80u | (cp & 0x3Fu));
        n = 4;
    }
    if(*len + n > max_bytes) return -1;
    memcpy(out + *len, enc, n);
    *len += n;
    return 0;
}

static int sim_parse_string(const char ** pp, char * out, size_t max_bytes)
{
    const char * p = *pp;
    size_t len = 0;
    if(*p != '"') return -1;
    p++;
    while(*p != '\0' && *p != '"') {
        unsigned char c = (unsigned char)*p++;
        if(c < 0x20u) return -1;
        if(c == '\\') {
            char esc = *p++;
            switch(esc) {
                case '"':  c = '"';  break;
                case '\\': c = '\\'; break;
                case '/':  c = '/';  break;
                case 'b':  c = '\b'; break;
                case 'f':  c = '\f'; break;
                case 'n':  c = '\n'; break;
                case 'r':  c = '\r'; break;
                case 't':  c = '\t'; break;
                case 'u': {
                    uint32_t cp = 0;
                    if(sim_parse_hex4(&p, &cp) != 0) return -1;
                    if(cp >= 0xD800u && cp <= 0xDBFFu) {
                        uint32_t lo = 0;
                        if(p[0] != '\\' || p[1] != 'u') return -1;
                        p += 2;
                        if(sim_parse_hex4(&p, &lo) != 0) return -1;
                        if(lo < 0xDC00u || lo > 0xDFFFu) return -1;
                        cp = 0x10000u + (((cp - 0xD800u) << 10) | (lo - 0xDC00u));
                    }
                    else if(cp >= 0xDC00u && cp <= 0xDFFFu) {
                        return -1;
                    }
                    if(sim_append_utf8(out, max_bytes, &len, cp) != 0) return -1;
                    continue;
                }
                default:
                    return -1;
            }
        }
        if(len + 1 > max_bytes) return -1;
        out[len++] = (char)c;
    }
    if(*p != '"') return -1;
    out[len] = '\0';
    *pp = p + 1;
    return 0;
}

static int sim_parse_number(const char ** pp, int * out_is_int, int64_t * out_int, double * out_dbl)
{
    const char * start = *pp;
    const char * p = start;
    int has_frac_or_exp = 0;
    if(*p == '-') p++;
    if(*p == '0') {
        p++;
    }
    else if(*p >= '1' && *p <= '9') {
        while(*p >= '0' && *p <= '9') p++;
    }
    else {
        return -1;
    }
    if(*p == '.') {
        has_frac_or_exp = 1;
        p++;
        if(*p < '0' || *p > '9') return -1;
        while(*p >= '0' && *p <= '9') p++;
    }
    if(*p == 'e' || *p == 'E') {
        has_frac_or_exp = 1;
        p++;
        if(*p == '+' || *p == '-') p++;
        if(*p < '0' || *p > '9') return -1;
        while(*p >= '0' && *p <= '9') p++;
    }
    size_t raw_len = (size_t)(p - start);
    if(raw_len == 0 || raw_len > 64) return -1;
    char tmp[65];
    memcpy(tmp, start, raw_len);
    tmp[raw_len] = '\0';

    errno = 0;
    char * dend = NULL;
    double dv = strtod(tmp, &dend);
    if(dend != tmp + raw_len || errno == ERANGE || !isfinite(dv)) return -1;
    if(dv == 0.0) dv = 0.0;

    *out_is_int = 0;
    *out_int = 0;
    *out_dbl = dv;
    if(!has_frac_or_exp) {
        errno = 0;
        char * iend = NULL;
        long long iv = strtoll(tmp, &iend, 10);
        if(iend == tmp + raw_len && errno != ERANGE) {
            *out_is_int = 1;
            *out_int = (int64_t)iv;
        }
    }
    *pp = p;
    return 0;
}

static int sim_parse_bool_lit(const char ** pp, int * out_bool)
{
    const char * p = *pp;
    if(strncmp(p, "true", 4) == 0) {
        char c = p[4];
        if(c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\0') {
            *out_bool = 1;
            *pp = p + 4;
            return 0;
        }
    }
    if(strncmp(p, "false", 5) == 0) {
        char c = p[5];
        if(c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\0') {
            *out_bool = 0;
            *pp = p + 5;
            return 0;
        }
    }
    return -1;
}

static int sim_parse_set_obj(const char ** pp, sim_trace_t * out, char * err, size_t err_cap)
{
    const char * p = *pp;
    if(*p != '{') {
        snprintf(err, err_cap, "sim 'set' must be object");
        return -1;
    }
    p++;
    sim_skip_ws(&p);
    if(*p == '}') {
        *pp = p + 1;
        return 0;
    }
    for(;;) {
        sim_op_t op;
        memset(&op, 0, sizeof(op));
        op.kind = SIM_OP_SET;
        if(sim_parse_string(&p, op.key, UI_MOCK_MAX_KEY) != 0 || op.key[0] == '\0') {
            snprintf(err, err_cap, "sim invalid set key");
            return -1;
        }
        sim_skip_ws(&p);
        if(*p != ':') {
            snprintf(err, err_cap, "sim set expected ':'");
            return -1;
        }
        p++;
        sim_skip_ws(&p);

        char sval[UI_MOCK_MAX_STR + 1];
        const char * sp = NULL;
        if(*p == '"') {
            op.val_type = UI_MOCK_VAL_STR;
            if(sim_parse_string(&p, sval, UI_MOCK_MAX_STR) != 0) {
                snprintf(err, err_cap, "sim set string value invalid or > %d bytes", UI_MOCK_MAX_STR);
                return -1;
            }
            sp = sval;
        }
        else if(*p == 't' || *p == 'f') {
            op.val_type = UI_MOCK_VAL_BOOL;
            if(sim_parse_bool_lit(&p, &op.b_val) != 0) {
                snprintf(err, err_cap, "sim set invalid boolean");
                return -1;
            }
        }
        else if(*p == '-' || (*p >= '0' && *p <= '9')) {
            int is_int = 0;
            if(sim_parse_number(&p, &is_int, &op.i_val, &op.d_val) != 0) {
                snprintf(err, err_cap, "sim set invalid number");
                return -1;
            }
            op.val_type = is_int ? UI_MOCK_VAL_INT : UI_MOCK_VAL_DOUBLE;
        }
        else {
            snprintf(err, err_cap, "sim set value must be int/double/bool/string");
            return -1;
        }

        if(sim_op_append(out, &op, sp) != 0) {
            if(out->op_count >= SIM_MAX_OPS) {
                snprintf(err, err_cap, "sim op count exceeds %u", SIM_MAX_OPS);
            }
            else {
                snprintf(err, err_cap, "out of memory storing sim set op");
            }
            return -1;
        }
        out->set_ops++;
        sim_skip_ws(&p);
        if(*p == ',') {
            p++;
            sim_skip_ws(&p);
            if(*p == '}') {
                snprintf(err, err_cap, "sim trailing comma in set");
                return -1;
            }
            continue;
        }
        if(*p == '}') {
            *pp = p + 1;
            return 0;
        }
        snprintf(err, err_cap, "sim expected ',' or '}' in set");
        return -1;
    }
}

static int sim_parse_push_arr(const char ** pp, sim_trace_t * out, char * err, size_t err_cap)
{
    const char * p = *pp;
    if(*p != '[') {
        snprintf(err, err_cap, "sim 'push' must be array");
        return -1;
    }
    p++;
    sim_skip_ws(&p);
    if(*p == ']') {
        *pp = p + 1;
        return 0;
    }
    for(;;) {
        if(*p != '{') {
            snprintf(err, err_cap, "sim push item must be object");
            return -1;
        }
        p++;
        sim_skip_ws(&p);
        char topic[UI_MOCK_TOPIC_MAX + 1] = {0};
        char type_str[16] = {0};
        int has_topic = 0, has_type = 0, has_val = 0;
        int val_is_str = 0, val_is_bool = 0, val_is_num = 0, val_is_int = 0;
        int64_t val_i = 0;
        double val_d = 0.0;
        int val_b = 0;
        char val_s[UI_MOCK_MSG_STR_MAX + 1] = {0};
        if(*p == '}') {
            snprintf(err, err_cap, "sim empty push item");
            return -1;
        }
        for(;;) {
            char pk[32];
            if(sim_parse_string(&p, pk, sizeof(pk) - 1u) != 0) {
                snprintf(err, err_cap, "sim push invalid key");
                return -1;
            }
            sim_skip_ws(&p);
            if(*p != ':') {
                snprintf(err, err_cap, "sim push expected ':'");
                return -1;
            }
            p++;
            sim_skip_ws(&p);
            if(strcmp(pk, "topic") == 0) {
                if(has_topic) {
                    snprintf(err, err_cap, "sim push duplicate field 'topic'");
                    return -1;
                }
                if(sim_parse_string(&p, topic, UI_MOCK_TOPIC_MAX) != 0 || topic[0] == '\0') {
                    snprintf(err, err_cap, "sim push topic invalid or > %d bytes", UI_MOCK_TOPIC_MAX);
                    return -1;
                }
                has_topic = 1;
            }
            else if(strcmp(pk, "type") == 0) {
                if(has_type) {
                    snprintf(err, err_cap, "sim push duplicate field 'type'");
                    return -1;
                }
                if(sim_parse_string(&p, type_str, sizeof(type_str) - 1u) != 0) {
                    snprintf(err, err_cap, "sim push invalid type");
                    return -1;
                }
                has_type = 1;
            }
            else if(strcmp(pk, "value") == 0) {
                if(has_val) {
                    snprintf(err, err_cap, "sim push duplicate field 'value'");
                    return -1;
                }
                if(*p == '"') {
                    if(sim_parse_string(&p, val_s, UI_MOCK_MSG_STR_MAX) != 0) {
                        snprintf(err, err_cap, "sim push string value invalid or > %d bytes", UI_MOCK_MSG_STR_MAX);
                        return -1;
                    }
                    val_is_str = 1;
                }
                else if(*p == 't' || *p == 'f') {
                    if(sim_parse_bool_lit(&p, &val_b) != 0) {
                        snprintf(err, err_cap, "sim push invalid boolean");
                        return -1;
                    }
                    val_is_bool = 1;
                }
                else if(*p == '-' || (*p >= '0' && *p <= '9')) {
                    if(sim_parse_number(&p, &val_is_int, &val_i, &val_d) != 0) {
                        snprintf(err, err_cap, "sim push invalid number");
                        return -1;
                    }
                    val_is_num = 1;
                }
                else {
                    snprintf(err, err_cap, "sim push value must be int/double/bool/string");
                    return -1;
                }
                has_val = 1;
            }
            else {
                snprintf(err, err_cap, "sim push unknown field '%s'", pk);
                return -1;
            }
            sim_skip_ws(&p);
            if(*p == ',') {
                p++;
                sim_skip_ws(&p);
                if(*p == '}') {
                    snprintf(err, err_cap, "sim trailing comma in push item");
                    return -1;
                }
                continue;
            }
            if(*p == '}') { p++; break; }
            snprintf(err, err_cap, "sim expected ',' or '}' in push item");
            return -1;
        }
        if(!has_topic || !has_val) {
            snprintf(err, err_cap, "sim push item requires topic and value");
            return -1;
        }
        sim_op_t op;
        memset(&op, 0, sizeof(op));
        op.kind = SIM_OP_PUSH;
        memcpy(op.key, topic, strlen(topic) + 1u);
        const char * sp = NULL;
        if(has_type) {
            if(strcmp(type_str, "int") == 0) {
                if(!val_is_num || !val_is_int) { snprintf(err, err_cap, "sim push int mismatch"); return -1; }
                op.val_type = UI_MOCK_VAL_INT;
                op.i_val = val_i;
            }
            else if(strcmp(type_str, "double") == 0) {
                if(!val_is_num) { snprintf(err, err_cap, "sim push double mismatch"); return -1; }
                op.val_type = UI_MOCK_VAL_DOUBLE;
                op.d_val = val_d;
            }
            else if(strcmp(type_str, "bool") == 0) {
                if(!val_is_bool) { snprintf(err, err_cap, "sim push bool mismatch"); return -1; }
                op.val_type = UI_MOCK_VAL_BOOL;
                op.b_val = val_b;
            }
            else if(strcmp(type_str, "str") == 0) {
                if(!val_is_str) { snprintf(err, err_cap, "sim push str mismatch"); return -1; }
                op.val_type = UI_MOCK_VAL_STR;
                sp = val_s;
            }
            else {
                snprintf(err, err_cap, "sim push unknown type '%s'", type_str);
                return -1;
            }
        }
        else if(val_is_str) { op.val_type = UI_MOCK_VAL_STR; sp = val_s; }
        else if(val_is_bool) { op.val_type = UI_MOCK_VAL_BOOL; op.b_val = val_b; }
        else if(val_is_int) { op.val_type = UI_MOCK_VAL_INT; op.i_val = val_i; }
        else { op.val_type = UI_MOCK_VAL_DOUBLE; op.d_val = val_d; }

        if(sim_op_append(out, &op, sp) != 0) {
            if(out->op_count >= SIM_MAX_OPS) {
                snprintf(err, err_cap, "sim op count exceeds %u", SIM_MAX_OPS);
            }
            else {
                snprintf(err, err_cap, "out of memory storing sim push op");
            }
            return -1;
        }
        out->push_ops++;
        sim_skip_ws(&p);
        if(*p == ',') {
            p++;
            sim_skip_ws(&p);
            if(*p == ']') {
                snprintf(err, err_cap, "sim trailing comma in push");
                return -1;
            }
            continue;
        }
        if(*p == ']') {
            *pp = p + 1;
            return 0;
        }
        snprintf(err, err_cap, "sim expected ',' or ']' in push");
        return -1;
    }
}

static int sim_load_trace(const char * utf8_path, sim_trace_t * out, char * err, size_t err_cap)
{
    memset(out, 0, sizeof(*out));
    if(!utf8_path || !utf8_path[0]) {
        snprintf(err, err_cap, "empty --sim-trace path");
        return -1;
    }
    FILE * f = lvglui_fopen_utf8(utf8_path, L"rb");
    if(!f) {
        snprintf(err, err_cap, "cannot open sim trace file: %s", utf8_path);
        return -1;
    }
    size_t cap = 4096u;
    size_t size = 0u;
    char * buf = (char *)malloc(cap + 1u);
    if(!buf) {
        fclose(f);
        snprintf(err, err_cap, "out of memory reading sim trace");
        return -1;
    }
    for(;;) {
        if(size == cap) {
            if(cap >= SIM_MAX_FILE_BYTES) {
                int extra = fgetc(f);
                if(extra == EOF && !ferror(f)) break;
                free(buf);
                fclose(f);
                snprintf(err, err_cap, "sim trace exceeds %u bytes", SIM_MAX_FILE_BYTES);
                return -1;
            }
            size_t next = cap * 2u;
            if(next > SIM_MAX_FILE_BYTES) next = SIM_MAX_FILE_BYTES;
            char * grown = (char *)realloc(buf, next + 1u);
            if(!grown) {
                free(buf);
                fclose(f);
                snprintf(err, err_cap, "out of memory reading sim trace");
                return -1;
            }
            buf = grown;
            cap = next;
        }
        size_t got = fread(buf + size, 1, cap - size, f);
        size += got;
        if(got == 0) {
            if(ferror(f)) {
                free(buf);
                fclose(f);
                snprintf(err, err_cap, "I/O error reading sim trace: %s", utf8_path);
                return -1;
            }
            break;
        }
    }
    fclose(f);
    if(memchr(buf, '\0', size) != NULL) {
        free(buf);
        snprintf(err, err_cap, "sim trace contains NUL byte");
        return -1;
    }
    buf[size] = '\0';

    const char * p = buf;
    if(size >= 3 && (unsigned char)p[0] == 0xEFu && (unsigned char)p[1] == 0xBBu && (unsigned char)p[2] == 0xBFu) {
        p += 3;
    }

    int has_protocol = 0;
    int has_events = 0;
    uint32_t prev_t = 0;
    int have_prev_t = 0;

    sim_skip_ws(&p);
    if(*p != '{') { snprintf(err, err_cap, "sim trace root must be JSON object"); goto fail; }
    p++;
    sim_skip_ws(&p);
    if(*p == '}') { snprintf(err, err_cap, "sim trace missing protocol/events"); goto fail; }

    for(;;) {
        char top_key[64];
        if(sim_parse_string(&p, top_key, sizeof(top_key) - 1u) != 0) {
            snprintf(err, err_cap, "sim trace invalid top-level key");
            goto fail;
        }
        sim_skip_ws(&p);
        if(*p != ':') { snprintf(err, err_cap, "sim trace expected ':' after key '%s'", top_key); goto fail; }
        p++;
        sim_skip_ws(&p);

        if(strcmp(top_key, "protocol") == 0) {
            char proto[64];
            if(sim_parse_string(&p, proto, sizeof(proto) - 1u) != 0 || strcmp(proto, "lvglui-sim-v1") != 0) {
                snprintf(err, err_cap, "sim trace protocol must be 'lvglui-sim-v1'");
                goto fail;
            }
            has_protocol = 1;
        }
        else if(strcmp(top_key, "durationMs") == 0) {
            int is_int = 0;
            int64_t iv = 0;
            double dv = 0.0;
            if(sim_parse_number(&p, &is_int, &iv, &dv) != 0 || !is_int || iv < 0 || iv > (int64_t)SIM_MAX_DURATION_MS) {
                snprintf(err, err_cap, "sim trace durationMs must be integer 0..%u", SIM_MAX_DURATION_MS);
                goto fail;
            }
            out->duration_ms = (uint32_t)iv;
            out->has_duration = 1;
        }
        else if(strcmp(top_key, "tickMs") == 0) {
            int is_int = 0;
            int64_t iv = 0;
            double dv = 0.0;
            if(sim_parse_number(&p, &is_int, &iv, &dv) != 0 || !is_int || iv < SIM_MIN_TICK_MS || iv > SIM_MAX_TICK_MS) {
                snprintf(err, err_cap, "sim trace tickMs must be integer %d..%d", SIM_MIN_TICK_MS, SIM_MAX_TICK_MS);
                goto fail;
            }
            out->tick_ms = (int)iv;
            out->has_tick = 1;
        }
        else if(strcmp(top_key, "events") == 0) {
            if(*p != '[') { snprintf(err, err_cap, "sim trace events must be array"); goto fail; }
            p++;
            sim_skip_ws(&p);
            has_events = 1;
            if(*p == ']') {
                p++;
            }
            else {
                for(;;) {
                    if(out->event_count >= SIM_MAX_EVENTS) {
                        snprintf(err, err_cap, "sim trace event count exceeds %u", SIM_MAX_EVENTS);
                        goto fail;
                    }
                    if(*p != '{') { snprintf(err, err_cap, "sim trace event must be object"); goto fail; }
                    p++;
                    sim_skip_ws(&p);

                    int ev_has_t = 0;
                    uint32_t ev_t = 0;
                    size_t ev_op_start = out->op_count;
                    if(*p == '}') { snprintf(err, err_cap, "sim trace event missing 't'"); goto fail; }

                    for(;;) {
                        char ek[32];
                        if(sim_parse_string(&p, ek, sizeof(ek) - 1u) != 0) {
                            snprintf(err, err_cap, "sim trace event invalid key");
                            goto fail;
                        }
                        sim_skip_ws(&p);
                        if(*p != ':') { snprintf(err, err_cap, "sim trace event expected ':'"); goto fail; }
                        p++;
                        sim_skip_ws(&p);

                        if(strcmp(ek, "t") == 0) {
                            int is_int = 0;
                            int64_t iv = 0;
                            double dv = 0.0;
                            if(sim_parse_number(&p, &is_int, &iv, &dv) != 0 || !is_int || iv < 0 || iv > (int64_t)SIM_MAX_DURATION_MS) {
                                snprintf(err, err_cap, "sim trace event 't' must be integer 0..%u", SIM_MAX_DURATION_MS);
                                goto fail;
                            }
                            ev_t = (uint32_t)iv;
                            ev_has_t = 1;
                        }
                        else if(strcmp(ek, "set") == 0) {
                            if(sim_parse_set_obj(&p, out, err, err_cap) != 0) goto fail;
                        }
                        else if(strcmp(ek, "push") == 0) {
                            if(sim_parse_push_arr(&p, out, err, err_cap) != 0) goto fail;
                        }
                        else {
                            snprintf(err, err_cap, "sim trace event unknown field '%s'", ek);
                            goto fail;
                        }

                        sim_skip_ws(&p);
                        if(*p == ',') {
                            p++;
                            sim_skip_ws(&p);
                            if(*p == '}') { snprintf(err, err_cap, "sim trace trailing comma in event"); goto fail; }
                            continue;
                        }
                        if(*p == '}') { p++; break; }
                        snprintf(err, err_cap, "sim trace expected ',' or '}' in event");
                        goto fail;
                    }

                    if(!ev_has_t) {
                        snprintf(err, err_cap, "sim trace event missing 't'");
                        goto fail;
                    }
                    if(have_prev_t && ev_t < prev_t) {
                        snprintf(err, err_cap, "sim trace event timestamps must be monotonic non-decreasing");
                        goto fail;
                    }
                    prev_t = ev_t;
                    have_prev_t = 1;
                    /* Backfill event timestamp onto all ops parsed in this event
                     * (handles arbitrary JSON key order in each event object). */
                    for(size_t k = ev_op_start; k < out->op_count; k++) {
                        out->ops[k].time_ms = ev_t;
                    }
                    out->event_count++;

                    sim_skip_ws(&p);
                    if(*p == ',') {
                        p++;
                        sim_skip_ws(&p);
                        if(*p == ']') { snprintf(err, err_cap, "sim trace trailing comma in events"); goto fail; }
                        continue;
                    }
                    if(*p == ']') { p++; break; }
                    snprintf(err, err_cap, "sim trace expected ',' or ']' in events");
                    goto fail;
                }
            }
        }
        else {
            snprintf(err, err_cap, "sim trace unknown top-level field '%s'", top_key);
            goto fail;
        }

        sim_skip_ws(&p);
        if(*p == ',') {
            p++;
            sim_skip_ws(&p);
            if(*p == '}') { snprintf(err, err_cap, "sim trace trailing comma at root"); goto fail; }
            continue;
        }
        if(*p == '}') { p++; break; }
        snprintf(err, err_cap, "sim trace expected ',' or '}' at root");
        goto fail;
    }

    sim_skip_ws(&p);
    if(*p != '\0') { snprintf(err, err_cap, "sim trace trailing characters"); goto fail; }
    if(!has_protocol || !has_events) {
        snprintf(err, err_cap, "sim trace requires 'protocol' and 'events'");
        goto fail;
    }
    if(out->has_duration && have_prev_t && prev_t > out->duration_ms) {
        snprintf(err, err_cap, "sim trace event 't' (%u) exceeds durationMs (%u)",
                 prev_t, out->duration_ms);
        goto fail;
    }

    out->loaded = 1;
    free(buf);
    return 0;

fail:
    free(buf);
    sim_trace_free(out);
    return -1;
}

void ui_sim_apply_due(uint32_t cur_t)
{
    while(g_sim.loaded && g_sim.next_op < g_sim.op_count && g_sim.ops[g_sim.next_op].time_ms <= cur_t) {
        const sim_op_t * op = &g_sim.ops[g_sim.next_op++];
        if(op->kind == SIM_OP_SET) {
            switch(op->val_type) {
                case UI_MOCK_VAL_INT:    (void)ui_mock_set_int(op->key, op->i_val); break;
                case UI_MOCK_VAL_DOUBLE: (void)ui_mock_set_double(op->key, op->d_val); break;
                case UI_MOCK_VAL_BOOL:   (void)ui_mock_set_bool(op->key, op->b_val); break;
                case UI_MOCK_VAL_STR:    (void)ui_mock_set_str(op->key, op->s_val ? op->s_val : ""); break;
            }
        }
        else {
            switch(op->val_type) {
                case UI_MOCK_VAL_INT:    (void)ui_mock_push_int(op->time_ms, op->key, op->i_val); break;
                case UI_MOCK_VAL_DOUBLE: (void)ui_mock_push_double(op->time_ms, op->key, op->d_val); break;
                case UI_MOCK_VAL_BOOL:   (void)ui_mock_push_bool(op->time_ms, op->key, op->b_val); break;
                case UI_MOCK_VAL_STR:    (void)ui_mock_push_str(op->time_ms, op->key, op->s_val ? op->s_val : ""); break;
            }
        }
    }
}

void ui_sim_tick_hook(uint32_t vt)
{
    ui_sim_apply_due(vt);
}

void ui_sim_advance_to(uint32_t target_t)
{
    uint32_t cur_t = ui_tick_get();
    uint32_t step = (uint32_t)g_tick_ms;
    if(step == 0u) step = SIM_DEFAULT_TICK_MS;
    if(g_next_tick_t <= cur_t) {
        uint32_t q = cur_t / step;
        if(q >= UINT32_MAX / step) {
            g_next_tick_t = UINT32_MAX;
        }
        else {
            g_next_tick_t = (q + 1u) * step;
        }
    }
    int refreshed_at_target = 1;
    while(cur_t < target_t) {
        uint32_t next_t = target_t;
        if(g_next_tick_t < next_t) next_t = g_next_tick_t;
        if(g_sim.loaded && g_sim.next_op < g_sim.op_count && g_sim.ops[g_sim.next_op].time_ms < next_t) {
            next_t = g_sim.ops[g_sim.next_op].time_ms;
        }
        if(next_t > cur_t) {
            ui_advance_ms(next_t - cur_t);
            uint32_t next_cur = ui_tick_get();
            if(next_cur <= cur_t) break;
            cur_t = next_cur;
        }
        ui_sim_apply_due(cur_t);
        if(cur_t == g_next_tick_t) {
            ui_tick(0u);
            g_next_tick_t = (g_next_tick_t > UINT32_MAX - step) ? UINT32_MAX : (g_next_tick_t + step);
            refreshed_at_target = 1;
        }
        else {
            ui_timers_run();
            refreshed_at_target = 0;
        }
    }
    ui_sim_apply_due(ui_tick_get());
    /* Ensure framebuffer (s_fb) and widget tree stay in sync when target_t
     * does not land cleanly on a g_next_tick_t boundary. */
    if(!refreshed_at_target) {
        ui_tick(0u);
    }
}

void ui_sim_advance_by(uint32_t ms)
{
    if(ms == 0u) return;
    uint32_t cur_t = ui_tick_get();
    uint32_t target_t = (ms > UINT32_MAX - cur_t) ? UINT32_MAX : (cur_t + ms);
    ui_sim_advance_to(target_t);
}

int ui_sim_load_file(const char * utf8_path)
{
    sim_trace_t next;
    char err[sizeof(g_last_err)];
    err[0] = '\0';
    if(sim_load_trace(utf8_path, &next, err, sizeof(err)) != 0) {
        snprintf(g_last_err, sizeof(g_last_err), "%s", err[0] ? err : "failed to load sim trace");
        return -1;
    }
    /* Atomic swap: old trace stays intact until the new trace finishes parsing. */
    sim_trace_free(&g_sim);
    g_sim = next;
    g_sim.next_op = 0u;
    g_last_err[0] = '\0';
    g_tick_ms = g_sim.has_tick ? g_sim.tick_ms : SIM_DEFAULT_TICK_MS;
    g_next_tick_t = (uint32_t)g_tick_ms;
    ui_set_sim_hook(ui_sim_tick_hook);
    return 0;
}

void ui_sim_clear(void)
{
    ui_set_sim_hook(NULL);
    sim_trace_free(&g_sim);
    g_last_err[0] = '\0';
    g_tick_ms = SIM_DEFAULT_TICK_MS;
    g_next_tick_t = (uint32_t)g_tick_ms;
}

void ui_sim_reset(void)
{
    g_sim.next_op = 0u;
    g_next_tick_t = (uint32_t)g_tick_ms;
}

int ui_sim_step_to(uint32_t target_ms)
{
    if(!g_sim.loaded) return -1;
    if(target_ms > 0u && !ui_is_attached()) return -1;
    uint32_t cur_t = ui_tick_get();
    if(target_ms <= cur_t) {
        ui_sim_apply_due(cur_t);
        ui_timers_run();
        ui_tick(0u);
    }
    else {
        ui_sim_advance_to(target_ms);
    }
    return ui_tick_get() < sim_effective_duration(&g_sim) ? 1 : 0;
}

int ui_sim_get_info(uint32_t * cur_ms, uint32_t * duration_ms, uint32_t * tick_ms,
                    uint32_t * event_count, uint32_t * dropped)
{
    if(!g_sim.loaded) {
        if(cur_ms) *cur_ms = 0u;
        if(duration_ms) *duration_ms = 0u;
        if(tick_ms) *tick_ms = 0u;
        if(event_count) *event_count = 0u;
        if(dropped) *dropped = 0u;
        return -1;
    }
    if(cur_ms) *cur_ms = ui_tick_get();
    if(duration_ms) *duration_ms = sim_effective_duration(&g_sim);
    if(tick_ms) *tick_ms = (uint32_t)g_tick_ms;
    if(event_count) *event_count = (uint32_t)g_sim.event_count;
    if(dropped) *dropped = ui_mock_msg_dropped();
    return 0;
}

const char * ui_sim_last_error(void)
{
    return g_last_err;
}

int ui_sim_is_loaded(void)
{
    return g_sim.loaded;
}

int ui_sim_has_duration(void)
{
    return g_sim.has_duration;
}

uint32_t ui_sim_duration_ms(void)
{
    return g_sim.duration_ms;
}

int ui_sim_has_tick(void)
{
    return g_sim.has_tick;
}

int ui_sim_tick_ms(void)
{
    return g_tick_ms;
}

void ui_sim_set_tick_ms(uint32_t tick_ms)
{
    if(tick_ms >= (uint32_t)SIM_MIN_TICK_MS && tick_ms <= (uint32_t)SIM_MAX_TICK_MS) {
        g_tick_ms = (int)tick_ms;
        g_next_tick_t = tick_ms;
    }
}

void ui_sim_get_stats(size_t * events, size_t * set_ops, size_t * push_ops)
{
    if(events) *events = g_sim.event_count;
    if(set_ops) *set_ops = g_sim.set_ops;
    if(push_ops) *push_ops = g_sim.push_ops;
}

int ui_sim_apply_live_json(const char * json_line)
{
    if(!json_line) {
        snprintf(g_last_err, sizeof(g_last_err), "live sim json is NULL");
        return -1;
    }

    const char * p = json_line;
    if((unsigned char)p[0] == 0xEFu && (unsigned char)p[1] == 0xBBu && (unsigned char)p[2] == 0xBFu) {
        p += 3;
    }
    sim_skip_ws(&p);
    if(*p != '{') {
        snprintf(g_last_err, sizeof(g_last_err), "live sim payload must be JSON object");
        return -1;
    }
    p++;
    sim_skip_ws(&p);

    sim_trace_t tmp;
    memset(&tmp, 0, sizeof(tmp));
    char err[sizeof(g_last_err)];
    err[0] = '\0';
    int rc = -1;

    if(*p == '}') {
        p++;
        sim_skip_ws(&p);
        if(*p != '\0') {
            snprintf(g_last_err, sizeof(g_last_err), "live sim trailing characters");
            return -1;
        }
        g_last_err[0] = '\0';
        return 0;
    }

    int has_set = 0;
    int has_push = 0;
    for(;;) {
        char key[32];
        if(sim_parse_string(&p, key, sizeof(key) - 1u) != 0) {
            snprintf(err, sizeof(err), "live sim invalid top-level key");
            rc = -1;
            goto fail;
        }
        sim_skip_ws(&p);
        if(*p != ':') {
            snprintf(err, sizeof(err), "live sim expected ':' after key '%s'", key);
            rc = -1;
            goto fail;
        }
        p++;
        sim_skip_ws(&p);

        if(strcmp(key, "set") == 0) {
            if(has_set) {
                snprintf(err, sizeof(err), "live sim duplicate top-level field 'set'");
                rc = -1;
                goto fail;
            }
            has_set = 1;
            if(sim_parse_set_obj(&p, &tmp, err, sizeof(err)) != 0) {
                rc = -2;
                goto fail;
            }
            if(tmp.set_ops > (size_t)UI_MOCK_MAX_ENTRIES) {
                snprintf(err, sizeof(err), "live sim set count exceeds %d", UI_MOCK_MAX_ENTRIES);
                rc = -4;
                goto fail;
            }
        }
        else if(strcmp(key, "push") == 0) {
            if(has_push) {
                snprintf(err, sizeof(err), "live sim duplicate top-level field 'push'");
                rc = -1;
                goto fail;
            }
            has_push = 1;
            if(sim_parse_push_arr(&p, &tmp, err, sizeof(err)) != 0) {
                rc = -3;
                goto fail;
            }
        }
        else {
            snprintf(err, sizeof(err), "live sim unknown field '%s'", key);
            rc = -1;
            goto fail;
        }

        sim_skip_ws(&p);
        if(*p == ',') {
            p++;
            sim_skip_ws(&p);
            if(*p == '}') {
                snprintf(err, sizeof(err), "live sim trailing comma");
                rc = -1;
                goto fail;
            }
            continue;
        }
        if(*p == '}') {
            p++;
            break;
        }
        snprintf(err, sizeof(err), "live sim expected ',' or '}'");
        rc = -1;
        goto fail;
    }

    sim_skip_ws(&p);
    if(*p != '\0') {
        snprintf(err, sizeof(err), "live sim trailing characters");
        rc = -1;
        goto fail;
    }

    /* Atomic preflight: reject table/queue overflow before mutating ui_mock. */
    {
        int new_keys = 0;
        for(size_t i = 0u; i < tmp.op_count; i++) {
            const sim_op_t * op = &tmp.ops[i];
            if(op->kind != SIM_OP_SET) continue;
            if(ui_mock_has_key_silent(op->key)) continue;
            int seen = 0;
            for(size_t j = 0u; j < i; j++) {
                if(tmp.ops[j].kind == SIM_OP_SET && strcmp(tmp.ops[j].key, op->key) == 0) {
                    seen = 1;
                    break;
                }
            }
            if(!seen) new_keys++;
        }
        if(ui_mock_entry_count() + new_keys > UI_MOCK_MAX_ENTRIES) {
            snprintf(err, sizeof(err), "live sim set would exceed %d entries (cur=%d new=%d)",
                     UI_MOCK_MAX_ENTRIES, ui_mock_entry_count(), new_keys);
            rc = -4;
            goto fail;
        }
        if(tmp.push_ops > (size_t)UI_MOCK_QUEUE_CAP
           || ui_mock_msg_count() + (int)tmp.push_ops > UI_MOCK_QUEUE_CAP) {
            snprintf(err, sizeof(err), "live sim push would exceed queue capacity %d (cur=%d add=%zu)",
                     UI_MOCK_QUEUE_CAP, ui_mock_msg_count(), tmp.push_ops);
            rc = -4;
            goto fail;
        }
    }

    uint32_t cur_t = ui_tick_get();
    for(size_t i = 0u; i < tmp.op_count; i++) {
        const sim_op_t * op = &tmp.ops[i];
        int ar = 0;
        if(op->kind == SIM_OP_SET) {
            switch(op->val_type) {
                case UI_MOCK_VAL_INT:    ar = ui_mock_set_int(op->key, op->i_val); break;
                case UI_MOCK_VAL_DOUBLE: ar = ui_mock_set_double(op->key, op->d_val); break;
                case UI_MOCK_VAL_BOOL:   ar = ui_mock_set_bool(op->key, op->b_val); break;
                case UI_MOCK_VAL_STR:    ar = ui_mock_set_str(op->key, op->s_val ? op->s_val : ""); break;
            }
            if(ar != 0) {
                snprintf(err, sizeof(err), "live sim set failed for key '%s' (table full or invalid)", op->key);
                rc = -4;
                goto fail;
            }
        }
        else {
            switch(op->val_type) {
                case UI_MOCK_VAL_INT:    ar = ui_mock_push_int(cur_t, op->key, op->i_val); break;
                case UI_MOCK_VAL_DOUBLE: ar = ui_mock_push_double(cur_t, op->key, op->d_val); break;
                case UI_MOCK_VAL_BOOL:   ar = ui_mock_push_bool(cur_t, op->key, op->b_val); break;
                case UI_MOCK_VAL_STR:    ar = ui_mock_push_str(cur_t, op->key, op->s_val ? op->s_val : ""); break;
            }
            if(ar != 0) {
                snprintf(err, sizeof(err), "live sim push failed for topic '%s' (queue full or invalid)", op->key);
                rc = -4;
                goto fail;
            }
        }
    }

    sim_trace_free(&tmp);
    g_last_err[0] = '\0';
    return 0;

fail:
    sim_trace_free(&tmp);
    snprintf(g_last_err, sizeof(g_last_err), "%s", err[0] ? err : "live sim apply failed");
    return rc;
}
