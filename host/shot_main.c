/**
 * @file shot_main.c
 * Headless renderer: builds the UI into an in-memory RGB565 framebuffer,
 * advances a fixed number of frames, writes the result as a PNG.
 *
 * No window, no wall clock -> two runs of the same UI produce identical
 * pixels. That determinism is what makes "render, look, fix" loops reliable.
 *
 * Same ui_entry.c and same LVGL sources as ui.dll, and RGB565 like the panel,
 * so the picture is what the board will show.
 *
 *   shot.exe [--out preview.png] [--frames 12] [--tree tree.json]
 *            [--raw frame.bin] [--page N] [--list-pages pages.txt]
 *            [--scroll <y>|<name>=<y>|<...>=top|bottom]
 *            [--tap x,y,waitMs ... --tap-out <scratch-directory>]
 *            [--gesture <spec> ... --gesture-out <scratch-directory>]
 *
 * `--page N` renders one page of the optional ui_page_* contract;
 * `--scroll` moves the page's scroll offset before the frames are sampled,
 * so the PNG shows the same visible viewport the firmware shows at that
 * offset. `--list-pages` only writes the page names (one per line, render
 * order) and exits. Multi-page rendering runs one process per page: each run
 * gets a fresh LVGL engine, so no state leaks between pages.
 *
 * `--tap` and `--gesture` append to one ordered step list (at most 32 steps
 * and 330000 ms of virtual time in total). Gesture specs are machine formats
 * with no spaces:
 *   tap,x,y,waitMs                  | tap,@name,waitMs
 *   longpress,x,y,holdMs,waitMs     | longpress,@name,holdMs,waitMs
 *   swipe,x1,y1,x2,y2,durationMs,waitMs | swipe,@name,<dir>,durationMs,waitMs
 *   drag,x1,y1,x2,y2,durationMs,waitMs  | drag,@name,<dir|pct%>,durationMs,waitMs
 *   wait,waitMs
 * Each step writes `<scratch>/<step>.bin` and `<scratch>/<step>.json` (plus
 * `<scratch>/<step>.coord` for gesture steps carrying resolved coordinates).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <wchar.h>
#include "ui_host.h"
#include "ui_mock.h"
#include "png_write.h"
#include "path_utf8.h"

#define FRAME_MS 33
#define SIM_MAX_FILE_BYTES (16u * 1024u * 1024u)
#define SIM_MAX_EVENTS 50000u
#define SIM_MAX_DURATION_MS 600000u
#define SIM_MIN_TICK_MS 1
#define SIM_MAX_TICK_MS 33
#define ENC_TURN_TICK_MS 16
#define MAX_ENC_STEPS 100
#define MAX_STEPS 32
#define MAX_WAIT_MS (10000 * FRAME_MS)
#define DRAG_SETTLE_MS (4 * FRAME_MS)
#define MOCK_SETTLE_MS FRAME_MS
#define MAX_TARGET_NAME 64
/* #3a3f47 rounded to RGB565: R=round(58*31/255)=7, G=round(63*63/255)=16, B=round(71*31/255)=9 */
#define ROUND_BEZEL_RGB565 0x3A09u

enum {
    STEP_TAP = 0,
    STEP_LONGPRESS,
    STEP_SWIPE,
    STEP_DRAG,
    STEP_WAIT,
    STEP_KEY,
    STEP_ENC_TURN,
    STEP_ENC_PRESS,
    STEP_MOCK,
    STEP_MOCK_MERGE,
    STEP_MOCK_CLEAR,
};

typedef struct {
    int type;
    int named;
    char target[MAX_TARGET_NAME + 1];
    int dir;
    int is_drag_pct;
    int percent;
    int x1, y1, x2, y2;
    uint32_t key_code;
    int enc_steps;
    int hold_ms;
    int duration_ms;
    int wait_ms;
    const char *mock_path;
} step_t;

static const char *step_type_name(int type)
{
    switch(type) {
        case STEP_TAP:        return "tap";
        case STEP_LONGPRESS:  return "longpress";
        case STEP_SWIPE:      return "swipe";
        case STEP_DRAG:       return "drag";
        case STEP_WAIT:       return "wait";
        case STEP_KEY:        return "key";
        case STEP_ENC_TURN:
        case STEP_ENC_PRESS:  return "enc";
        case STEP_MOCK:       return "mock";
        case STEP_MOCK_MERGE: return "mock_merge";
        case STEP_MOCK_CLEAR: return "mock_clear";
        default:              return "unknown";
    }
}

static int parse_uint32(const char *s, uint32_t *out)
{
    if(!s || *s < '0' || *s > '9') return 0;
    uint64_t val = 0;
    for(const char *p = s; *p != '\0'; ++p) {
        if(*p < '0' || *p > '9') return 0;
        val = val * 10u + (uint64_t)(*p - '0');
        if(val > 0xFFFFFFFFu) return 0;
    }
    *out = (uint32_t)val;
    return 1;
}

static int parse_key_name(const char **spec, char delimiter, uint32_t *out)
{
    const char *p = *spec;
    const char *end = strchr(p, delimiter);
    if(!end) return 0;
    size_t len = (size_t)(end - p);
    if(len == 0 || len > 16) return 0;
    char lower[17];
    for(size_t i = 0; i < len; i++) {
        char c = p[i];
        lower[i] = (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : c;
    }
    lower[len] = '\0';
    if(strcmp(lower, "up") == 0) *out = UI_KEY_UP;
    else if(strcmp(lower, "down") == 0) *out = UI_KEY_DOWN;
    else if(strcmp(lower, "left") == 0) *out = UI_KEY_LEFT;
    else if(strcmp(lower, "right") == 0) *out = UI_KEY_RIGHT;
    else if(strcmp(lower, "enter") == 0) *out = UI_KEY_ENTER;
    else if(strcmp(lower, "esc") == 0) *out = UI_KEY_ESC;
    else if(strcmp(lower, "next") == 0) *out = UI_KEY_NEXT;
    else if(strcmp(lower, "prev") == 0) *out = UI_KEY_PREV;
    else if(strcmp(lower, "home") == 0) *out = UI_KEY_HOME;
    else if(strcmp(lower, "end") == 0) *out = UI_KEY_END;
    else if(strcmp(lower, "backspace") == 0) *out = UI_KEY_BACKSPACE;
    else if(strcmp(lower, "del") == 0) *out = UI_KEY_DEL;
    else return 0;
    if(delimiter) *spec = end + 1;
    return 1;
}

static int read_signed_enc_steps(const char **spec, char delimiter, int *out)
{
    const char *p = *spec;
    int sign = 0;
    if(*p == '+') sign = 1;
    else if(*p == '-') sign = -1;
    else return 0;
    p++;
    if(*p < '0' || *p > '9') return 0;
    int n = 0;
    do {
        int digit = *p++ - '0';
        if(n > MAX_ENC_STEPS / 10 || (n == MAX_ENC_STEPS / 10 && digit > MAX_ENC_STEPS % 10)) return 0;
        n = n * 10 + digit;
    } while(*p >= '0' && *p <= '9');
    if(n < 1 || *p != delimiter) return 0;
    *out = sign * n;
    if(delimiter) *spec = p + 1;
    return 1;
}

static int is_name_char(char c)
{
    return (c >= 'A' && c <= 'Z')
        || (c >= 'a' && c <= 'z')
        || (c >= '0' && c <= '9')
        || c == '_' || c == '.' || c == '-';
}

static int read_target(const char **spec, char *out)
{
    const char *p = *spec;
    if(*p != '@') return 0;
    p++;
    size_t len = 0;
    while(p[len] && p[len] != ',') {
        if(!is_name_char(p[len]) || len >= MAX_TARGET_NAME) return 0;
        len++;
    }
    if(len == 0 || p[len] != ',') return 0;
    memcpy(out, p, len);
    out[len] = '\0';
    *spec = p + len + 1;
    return 1;
}

static int read_dir(const char **spec, char delimiter, int *dir_out)
{
    const char *p = *spec;
    const char *end = strchr(p, delimiter);
    if(!end) return 0;
    size_t len = (size_t)(end - p);
    if(len == 2 && strncmp(p, "up", 2) == 0) *dir_out = UI_GESTURE_DIR_UP;
    else if(len == 4 && strncmp(p, "down", 4) == 0) *dir_out = UI_GESTURE_DIR_DOWN;
    else if(len == 4 && strncmp(p, "left", 4) == 0) *dir_out = UI_GESTURE_DIR_LEFT;
    else if(len == 5 && strncmp(p, "right", 5) == 0) *dir_out = UI_GESTURE_DIR_RIGHT;
    else return 0;
    if(delimiter) *spec = end + 1;
    return 1;
}

static int read_percent(const char **spec, char delimiter, int *pct_out)
{
    const char *p = *spec;
    int n = 0;
    if(*p < '0' || *p > '9') return 0;
    do {
        int digit = *p++ - '0';
        if(n > 100 / 10 || (n == 100 / 10 && digit > 100 % 10)) return 0;
        n = n * 10 + digit;
    } while(*p >= '0' && *p <= '9');
    if(*p != '%' || p[1] != delimiter) return 0;
    *pct_out = n;
    if(delimiter) *spec = p + 2;
    return 1;
}

/* Only unsigned decimal fields; cap before multiplying to avoid overflow. */
static int read_number(const char **spec, int limit, char delimiter, int *out)
{
    int n = 0;
    const char *p = *spec;
    if(*p < '0' || *p > '9') return 0;
    do {
        int digit = *p++ - '0';
        if(n > limit / 10 || (n == limit / 10 && digit > limit % 10)) return 0;
        n = n * 10 + digit;
    } while(*p >= '0' && *p <= '9');
    if(*p != delimiter) return 0;
    *out = n;
    if(delimiter) *spec = p + 1;
    return 1;
}

static int read_tap(const char *spec, step_t *step)
{
    memset(step, 0, sizeof(*step));
    step->type = STEP_TAP;
    return read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x1)
        && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y1)
        && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
}

static int read_type(const char **spec, int *type)
{
    const char *p = *spec;
    const char *comma = strchr(p, ',');
    if(!comma) return 0;
    size_t len = (size_t)(comma - p);
    if(len == 3 && strncmp(p, "tap", 3) == 0) *type = STEP_TAP;
    else if(len == 9 && strncmp(p, "longpress", 9) == 0) *type = STEP_LONGPRESS;
    else if(len == 5 && strncmp(p, "swipe", 5) == 0) *type = STEP_SWIPE;
    else if(len == 4 && strncmp(p, "drag", 4) == 0) *type = STEP_DRAG;
    else if(len == 4 && strncmp(p, "wait", 4) == 0) *type = STEP_WAIT;
    else if(len == 3 && strncmp(p, "key", 3) == 0) *type = STEP_KEY;
    else if(len == 3 && strncmp(p, "enc", 3) == 0) *type = STEP_ENC_TURN;
    else return 0;
    *spec = comma + 1;
    return 1;
}

static int read_gesture(const char *spec, step_t *step)
{
    memset(step, 0, sizeof(*step));
    if(strncmp(spec, "mock_merge:", 11) == 0) {
        if(spec[11] == '\0') return 0;
        step->type = STEP_MOCK_MERGE;
        step->mock_path = spec + 11;
        return 1;
    }
    if(strncmp(spec, "mock:", 5) == 0) {
        if(spec[5] == '\0') return 0;
        step->type = STEP_MOCK;
        step->mock_path = spec + 5;
        return 1;
    }
    if(strcmp(spec, "mock_clear") == 0) {
        step->type = STEP_MOCK_CLEAR;
        return 1;
    }
    if(!read_type(&spec, &step->type)) return 0;
    switch(step->type) {
        case STEP_TAP:
            if(*spec == '@') {
                step->named = 1;
                return read_target(&spec, step->target)
                    && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
            }
            return read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x1)
                && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y1)
                && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
        case STEP_LONGPRESS:
            if(*spec == '@') {
                step->named = 1;
                return read_target(&spec, step->target)
                    && read_number(&spec, MAX_WAIT_MS, ',', &step->hold_ms)
                    && step->hold_ms > 0
                    && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
            }
            return read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x1)
                && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y1)
                && read_number(&spec, MAX_WAIT_MS, ',', &step->hold_ms)
                && step->hold_ms > 0
                && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
        case STEP_SWIPE:
            if(*spec == '@') {
                step->named = 1;
                return read_target(&spec, step->target)
                    && read_dir(&spec, ',', &step->dir)
                    && read_number(&spec, MAX_WAIT_MS, ',', &step->duration_ms)
                    && step->duration_ms > 0
                    && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
            }
            return read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x1)
                && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y1)
                && read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x2)
                && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y2)
                && read_number(&spec, MAX_WAIT_MS, ',', &step->duration_ms)
                && step->duration_ms > 0
                && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms)
                && !(step->x1 == step->x2 && step->y1 == step->y2);
        case STEP_DRAG:
            if(*spec == '@') {
                step->named = 1;
                if(!read_target(&spec, step->target)) return 0;
                if(read_percent(&spec, ',', &step->percent)) {
                    step->is_drag_pct = 1;
                }
                else if(!read_dir(&spec, ',', &step->dir)) {
                    return 0;
                }
                return read_number(&spec, MAX_WAIT_MS, ',', &step->duration_ms)
                    && step->duration_ms > 0
                    && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
            }
            return read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x1)
                && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y1)
                && read_number(&spec, LVGLUI_WIDTH - 1, ',', &step->x2)
                && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &step->y2)
                && read_number(&spec, MAX_WAIT_MS, ',', &step->duration_ms)
                && step->duration_ms > 0
                && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms)
                && !(step->x1 == step->x2 && step->y1 == step->y2);
        case STEP_WAIT:
            return read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms)
                && step->wait_ms > 0;
        case STEP_KEY:
            return parse_key_name(&spec, ',', &step->key_code)
                && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
        case STEP_ENC_TURN:
            if(strncmp(spec, "press,", 6) == 0) {
                spec += 6;
                step->type = STEP_ENC_PRESS;
                return read_number(&spec, MAX_WAIT_MS, ',', &step->hold_ms)
                    && step->hold_ms > 0
                    && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
            }
            if(strncmp(spec, "longpress,", 10) == 0) {
                spec += 10;
                step->type = STEP_ENC_PRESS;
                return read_number(&spec, MAX_WAIT_MS, ',', &step->hold_ms)
                    && step->hold_ms > 0
                    && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
            }
            return read_signed_enc_steps(&spec, ',', &step->enc_steps)
                && read_number(&spec, MAX_WAIT_MS, '\0', &step->wait_ms);
    }
    return 0;
}

/* Virtual time consumed by one step, including drag's settle frames. */
static int step_advance_ms(const step_t *step)
{
    switch(step->type) {
        case STEP_LONGPRESS:
            return step->hold_ms + step->wait_ms;
        case STEP_SWIPE:
            return step->duration_ms + step->wait_ms;
        case STEP_DRAG:
            return step->duration_ms + DRAG_SETTLE_MS + step->wait_ms;
        case STEP_KEY:
            return FRAME_MS + step->wait_ms;
        case STEP_ENC_TURN:
            return abs(step->enc_steps) * ENC_TURN_TICK_MS + step->wait_ms;
        case STEP_ENC_PRESS:
            return step->hold_ms + step->wait_ms;
        case STEP_MOCK:
        case STEP_MOCK_MERGE:
        case STEP_MOCK_CLEAR:
            return MOCK_SETTLE_MS;
        default:
            return step->wait_ms;
    }
}

/* Apply circular bezel mask on a copy buffer; never mutate s_fb so
 * ui_dump_tree() framebuffer contrast sampling stays unpolluted. */
static uint16_t *alloc_round_masked_rgb565(const void *pixels, int w, int h)
{
    if(!pixels || w <= 0 || h <= 0) return NULL;
    size_t count = (size_t)w * (size_t)h;
    uint16_t *copy = (uint16_t *)malloc(count * 2u);
    if(!copy) return NULL;
    memcpy(copy, pixels, count * 2u);

    double cx = (double)w * 0.5;
    double cy = (double)h * 0.5;
    double rx = (double)w * 0.5;
    double ry = (double)h * 0.5;
    for(int y = 0; y < h; y++) {
        double ny = ((double)y + 0.5 - cy) / ry;
        double ny2 = ny * ny;
        double gy = ny / ry;
        uint16_t *row = copy + (size_t)y * (size_t)w;
        for(int x = 0; x < w; x++) {
            double nx = ((double)x + 0.5 - cx) / rx;
            double d2 = nx * nx + ny2;
            if(d2 > 1.0) {
                row[x] = 0x0000u;
            }
            else if(d2 > 0.25) {
                double d = sqrt(d2);
                double gx = nx / rx;
                double g = sqrt(gx * gx + gy * gy);
                if(1.0 - d <= g * 1.1) {
                    row[x] = ROUND_BEZEL_RGB565;
                }
            }
        }
    }
    return copy;
}

static int g_round_mask = 0;

/* ---- virtual-clock simulation trace (--sim-trace) ---------------------- */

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
    char *s_val;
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
    sim_op_t *ops;
    size_t op_count;
    size_t op_cap;
    size_t next_op;
} sim_trace_t;

static sim_trace_t g_sim = {0};
static int g_tick_ms = FRAME_MS;
static uint32_t g_next_tick_t = FRAME_MS;

static void sim_trace_free(sim_trace_t *tr)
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

static int sim_op_append(sim_trace_t *tr, const sim_op_t *src, const char *str_val)
{
    if(tr->op_count == tr->op_cap) {
        size_t next_cap = tr->op_cap == 0 ? 64u : tr->op_cap * 2u;
        if(next_cap < tr->op_cap) return -1;
        sim_op_t *grown = (sim_op_t *)realloc(tr->ops, next_cap * sizeof(sim_op_t));
        if(!grown) return -1;
        tr->ops = grown;
        tr->op_cap = next_cap;
    }
    sim_op_t *dst = &tr->ops[tr->op_count];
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

static void sim_skip_ws(const char **pp)
{
    const char *p = *pp;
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

static int sim_parse_hex4(const char **pp, uint32_t *out)
{
    const char *p = *pp;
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

static int sim_append_utf8(char *out, size_t max_bytes, size_t *len, uint32_t cp)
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

static int sim_parse_string(const char **pp, char *out, size_t max_bytes)
{
    const char *p = *pp;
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

static int sim_parse_number(const char **pp, int *out_is_int, int64_t *out_int, double *out_dbl)
{
    const char *start = *pp;
    const char *p = start;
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
    char *dend = NULL;
    double dv = strtod(tmp, &dend);
    if(dend != tmp + raw_len || errno == ERANGE || !isfinite(dv)) return -1;
    if(dv == 0.0) dv = 0.0;

    *out_is_int = 0;
    *out_int = 0;
    *out_dbl = dv;
    if(!has_frac_or_exp) {
        errno = 0;
        char *iend = NULL;
        long long iv = strtoll(tmp, &iend, 10);
        if(iend == tmp + raw_len && errno != ERANGE) {
            *out_is_int = 1;
            *out_int = (int64_t)iv;
        }
    }
    *pp = p;
    return 0;
}

static int sim_parse_bool_lit(const char **pp, int *out_bool)
{
    const char *p = *pp;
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

static int sim_load_trace(const char *utf8_path, sim_trace_t *out, char *err, size_t err_cap)
{
    memset(out, 0, sizeof(*out));
    if(!utf8_path || !utf8_path[0]) {
        snprintf(err, err_cap, "empty --sim-trace path");
        return -1;
    }
    FILE *f = lvglui_fopen_utf8(utf8_path, L"rb");
    if(!f) {
        snprintf(err, err_cap, "cannot open sim trace file: %s", utf8_path);
        return -1;
    }
    size_t cap = 4096u;
    size_t size = 0u;
    char *buf = (char *)malloc(cap + 1u);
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
            char *grown = (char *)realloc(buf, next + 1u);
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

    const char *p = buf;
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
                            if(*p != '{') { snprintf(err, err_cap, "sim trace event 'set' must be object"); goto fail; }
                            p++;
                            sim_skip_ws(&p);
                            if(*p == '}') {
                                p++;
                            }
                            else {
                                for(;;) {
                                    sim_op_t op;
                                    memset(&op, 0, sizeof(op));
                                    op.kind = SIM_OP_SET;
                                    if(sim_parse_string(&p, op.key, UI_MOCK_MAX_KEY) != 0 || op.key[0] == '\0') {
                                        snprintf(err, err_cap, "sim trace invalid set key");
                                        goto fail;
                                    }
                                    sim_skip_ws(&p);
                                    if(*p != ':') { snprintf(err, err_cap, "sim trace set expected ':'"); goto fail; }
                                    p++;
                                    sim_skip_ws(&p);

                                    char sval[UI_MOCK_MAX_STR + 1];
                                    const char *sp = NULL;
                                    if(*p == '"') {
                                        op.val_type = UI_MOCK_VAL_STR;
                                        if(sim_parse_string(&p, sval, UI_MOCK_MAX_STR) != 0) {
                                            snprintf(err, err_cap, "sim trace set string value invalid or > %d bytes", UI_MOCK_MAX_STR);
                                            goto fail;
                                        }
                                        sp = sval;
                                    }
                                    else if(*p == 't' || *p == 'f') {
                                        op.val_type = UI_MOCK_VAL_BOOL;
                                        if(sim_parse_bool_lit(&p, &op.b_val) != 0) {
                                            snprintf(err, err_cap, "sim trace set invalid boolean");
                                            goto fail;
                                        }
                                    }
                                    else if(*p == '-' || (*p >= '0' && *p <= '9')) {
                                        int is_int = 0;
                                        if(sim_parse_number(&p, &is_int, &op.i_val, &op.d_val) != 0) {
                                            snprintf(err, err_cap, "sim trace set invalid number");
                                            goto fail;
                                        }
                                        op.val_type = is_int ? UI_MOCK_VAL_INT : UI_MOCK_VAL_DOUBLE;
                                    }
                                    else {
                                        snprintf(err, err_cap, "sim trace set value must be int/double/bool/string");
                                        goto fail;
                                    }

                                    if(sim_op_append(out, &op, sp) != 0) {
                                        snprintf(err, err_cap, "out of memory storing sim set op");
                                        goto fail;
                                    }
                                    out->set_ops++;
                                    sim_skip_ws(&p);
                                    if(*p == ',') {
                                        p++;
                                        sim_skip_ws(&p);
                                        if(*p == '}') { snprintf(err, err_cap, "sim trace trailing comma in set"); goto fail; }
                                        continue;
                                    }
                                    if(*p == '}') { p++; break; }
                                    snprintf(err, err_cap, "sim trace expected ',' or '}' in set");
                                    goto fail;
                                }
                            }
                        }
                        else if(strcmp(ek, "push") == 0) {
                            if(*p != '[') { snprintf(err, err_cap, "sim trace event 'push' must be array"); goto fail; }
                            p++;
                            sim_skip_ws(&p);
                            if(*p == ']') {
                                p++;
                            }
                            else {
                                for(;;) {
                                    if(*p != '{') { snprintf(err, err_cap, "sim trace push item must be object"); goto fail; }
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
                                    if(*p == '}') { snprintf(err, err_cap, "sim trace empty push item"); goto fail; }
                                    for(;;) {
                                        char pk[32];
                                        if(sim_parse_string(&p, pk, sizeof(pk) - 1u) != 0) {
                                            snprintf(err, err_cap, "sim trace push invalid key");
                                            goto fail;
                                        }
                                        sim_skip_ws(&p);
                                        if(*p != ':') { snprintf(err, err_cap, "sim trace push expected ':'"); goto fail; }
                                        p++;
                                        sim_skip_ws(&p);
                                        if(strcmp(pk, "topic") == 0) {
                                            if(sim_parse_string(&p, topic, UI_MOCK_TOPIC_MAX) != 0 || topic[0] == '\0') {
                                                snprintf(err, err_cap, "sim trace push topic invalid or > %d bytes", UI_MOCK_TOPIC_MAX);
                                                goto fail;
                                            }
                                            has_topic = 1;
                                        }
                                        else if(strcmp(pk, "type") == 0) {
                                            if(sim_parse_string(&p, type_str, sizeof(type_str) - 1u) != 0) {
                                                snprintf(err, err_cap, "sim trace push invalid type");
                                                goto fail;
                                            }
                                            has_type = 1;
                                        }
                                        else if(strcmp(pk, "value") == 0) {
                                            if(*p == '"') {
                                                if(sim_parse_string(&p, val_s, UI_MOCK_MSG_STR_MAX) != 0) {
                                                    snprintf(err, err_cap, "sim trace push string value invalid or > %d bytes", UI_MOCK_MSG_STR_MAX);
                                                    goto fail;
                                                }
                                                val_is_str = 1;
                                            }
                                            else if(*p == 't' || *p == 'f') {
                                                if(sim_parse_bool_lit(&p, &val_b) != 0) {
                                                    snprintf(err, err_cap, "sim trace push invalid boolean");
                                                    goto fail;
                                                }
                                                val_is_bool = 1;
                                            }
                                            else if(*p == '-' || (*p >= '0' && *p <= '9')) {
                                                if(sim_parse_number(&p, &val_is_int, &val_i, &val_d) != 0) {
                                                    snprintf(err, err_cap, "sim trace push invalid number");
                                                    goto fail;
                                                }
                                                val_is_num = 1;
                                            }
                                            else {
                                                snprintf(err, err_cap, "sim trace push value must be int/double/bool/string");
                                                goto fail;
                                            }
                                            has_val = 1;
                                        }
                                        else {
                                            snprintf(err, err_cap, "sim trace push unknown field '%s'", pk);
                                            goto fail;
                                        }
                                        sim_skip_ws(&p);
                                        if(*p == ',') {
                                            p++;
                                            sim_skip_ws(&p);
                                            if(*p == '}') { snprintf(err, err_cap, "sim trace trailing comma in push item"); goto fail; }
                                            continue;
                                        }
                                        if(*p == '}') { p++; break; }
                                        snprintf(err, err_cap, "sim trace expected ',' or '}' in push item");
                                        goto fail;
                                    }
                                    if(!has_topic || !has_val) {
                                        snprintf(err, err_cap, "sim trace push item requires topic and value");
                                        goto fail;
                                    }
                                    sim_op_t op;
                                    memset(&op, 0, sizeof(op));
                                    op.kind = SIM_OP_PUSH;
                                    memcpy(op.key, topic, strlen(topic) + 1u);
                                    const char *sp = NULL;
                                    if(has_type) {
                                        if(strcmp(type_str, "int") == 0) {
                                            if(!val_is_num || !val_is_int) { snprintf(err, err_cap, "sim trace push int mismatch"); goto fail; }
                                            op.val_type = UI_MOCK_VAL_INT;
                                            op.i_val = val_i;
                                        }
                                        else if(strcmp(type_str, "double") == 0) {
                                            if(!val_is_num) { snprintf(err, err_cap, "sim trace push double mismatch"); goto fail; }
                                            op.val_type = UI_MOCK_VAL_DOUBLE;
                                            op.d_val = val_d;
                                        }
                                        else if(strcmp(type_str, "bool") == 0) {
                                            if(!val_is_bool) { snprintf(err, err_cap, "sim trace push bool mismatch"); goto fail; }
                                            op.val_type = UI_MOCK_VAL_BOOL;
                                            op.b_val = val_b;
                                        }
                                        else if(strcmp(type_str, "str") == 0) {
                                            if(!val_is_str) { snprintf(err, err_cap, "sim trace push str mismatch"); goto fail; }
                                            op.val_type = UI_MOCK_VAL_STR;
                                            sp = val_s;
                                        }
                                        else {
                                            snprintf(err, err_cap, "sim trace push unknown type '%s'", type_str);
                                            goto fail;
                                        }
                                    }
                                    else if(val_is_str) { op.val_type = UI_MOCK_VAL_STR; sp = val_s; }
                                    else if(val_is_bool) { op.val_type = UI_MOCK_VAL_BOOL; op.b_val = val_b; }
                                    else if(val_is_int) { op.val_type = UI_MOCK_VAL_INT; op.i_val = val_i; }
                                    else { op.val_type = UI_MOCK_VAL_DOUBLE; op.d_val = val_d; }

                                    if(sim_op_append(out, &op, sp) != 0) {
                                        snprintf(err, err_cap, "out of memory storing sim push op");
                                        goto fail;
                                    }
                                    out->push_ops++;
                                    sim_skip_ws(&p);
                                    if(*p == ',') {
                                        p++;
                                        sim_skip_ws(&p);
                                        if(*p == ']') { snprintf(err, err_cap, "sim trace trailing comma in push"); goto fail; }
                                        continue;
                                    }
                                    if(*p == ']') { p++; break; }
                                    snprintf(err, err_cap, "sim trace expected ',' or ']' in push");
                                    goto fail;
                                }
                            }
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

    /* Stable sort set ops before push ops within the same timestamp is already
     * preserved if emitted in order; leave event order intact. */
    out->loaded = 1;
    free(buf);
    return 0;

fail:
    free(buf);
    sim_trace_free(out);
    return -1;
}

static void sim_apply_due(uint32_t cur_t)
{
    while(g_sim.loaded && g_sim.next_op < g_sim.op_count && g_sim.ops[g_sim.next_op].time_ms <= cur_t) {
        const sim_op_t *op = &g_sim.ops[g_sim.next_op++];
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

static void sim_tick_hook(uint32_t vt)
{
    sim_apply_due(vt);
}

static void sim_advance_to(uint32_t target_t)
{
    uint32_t cur_t = ui_tick_get();
    if(g_next_tick_t <= cur_t) {
        uint32_t step = (uint32_t)g_tick_ms;
        g_next_tick_t = ((cur_t / step) + 1u) * step;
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
            cur_t = ui_tick_get();
        }
        sim_apply_due(cur_t);
        if(cur_t == g_next_tick_t) {
            ui_tick(0);
            g_next_tick_t += (uint32_t)g_tick_ms;
            refreshed_at_target = 1;
        }
        else {
            ui_timers_run();
            refreshed_at_target = 0;
        }
    }
    sim_apply_due(ui_tick_get());
    /* Ensure framebuffer (s_fb) and widget tree stay in sync when target_t
     * does not land cleanly on a g_next_tick_t boundary. */
    if(!refreshed_at_target) {
        ui_tick(0);
    }
}

static void sim_advance_by(uint32_t ms)
{
    if(ms == 0u) return;
    sim_advance_to(ui_tick_get() + ms);
}

static int parse_int_in_range(const char *s, int min_v, int max_v, int *out)
{
    if(!s || *s < '0' || *s > '9') return 0;
    errno = 0;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if(errno == ERANGE || !end || *end != '\0' || v < min_v || v > max_v) return 0;
    *out = (int)v;
    return 1;
}

static int parse_uint32_in_range(const char *s, uint32_t max_v, uint32_t *out)
{
    if(!s || *s < '0' || *s > '9') return 0;
    errno = 0;
    char *end = NULL;
    unsigned long long v = strtoull(s, &end, 10);
    if(errno == ERANGE || !end || *end != '\0' || v > max_v) return 0;
    *out = (uint32_t)v;
    return 1;
}

static void tick_advance(int ms)
{
    if(ms <= 0) return;
    if(g_sim.loaded || g_tick_ms != FRAME_MS) {
        sim_advance_to(ui_tick_get() + (uint32_t)ms);
        return;
    }
    while(ms >= FRAME_MS) {
        ui_tick(FRAME_MS);
        ms -= FRAME_MS;
    }
    if(ms > 0) ui_tick((uint32_t)ms);
}

static int write_raw(const char *path, const void *pixels, int w, int h)
{
    uint16_t *masked = g_round_mask ? alloc_round_masked_rgb565(pixels, w, h) : NULL;
    if(g_round_mask && !masked) return -1;
    const void *src = masked ? (const void *)masked : pixels;
    FILE *f = lvglui_fopen_utf8(path, L"wb");
    if(!f) {
        free(masked);
        return -1;
    }
    size_t n = (size_t)w * (size_t)h * 2u;
    size_t written = fwrite(src, 1, n, f);
    int closed = fclose(f);
    free(masked);
    return written == n && closed == 0 ? 0 : -1;
}

static int capture_tap(const char *dir, int step, const step_t *spec, const ui_gesture_coords_t *coords)
{
    /* Space for "/32.coord" plus NUL. */
    size_t cap = strlen(dir) + 16;
    char *path = malloc(cap);
    if(!path) return -1;
    int w = 0, h = 0;
    const void *pixels = ui_pixels(&w, &h, NULL);
    snprintf(path, cap, "%s/%d.bin", dir, step);
    int status = pixels ? write_raw(path, pixels, w, h) : -1;
    if(status == 0) {
        snprintf(path, cap, "%s/%d.json", dir, step);
        ui_dump_tree(path); /* Node checks that the file was produced and is valid. */
    }
    if(status == 0) {
        snprintf(path, cap, "%s/%d.vt", dir, step);
        FILE *vf = lvglui_fopen_utf8(path, L"wb");
        if(!vf) {
            status = -1;
        }
        else {
            fprintf(vf, "%u\n", (unsigned)ui_tick_get());
            if(fclose(vf) != 0) status = -1;
        }
    }
    if(status == 0 && spec && spec->named && coords) {
        snprintf(path, cap, "%s/%d.coord", dir, step);
        FILE *cf = lvglui_fopen_utf8(path, L"wb");
        if(!cf) {
            status = -1;
        }
        else {
            if(spec->type == STEP_TAP || spec->type == STEP_LONGPRESS) {
                fprintf(cf, "x=%d y=%d\n", coords->x1, coords->y1);
            }
            else if(spec->type == STEP_SWIPE || spec->type == STEP_DRAG) {
                fprintf(cf, "x1=%d y1=%d x2=%d y2=%d\n", coords->x1, coords->y1, coords->x2, coords->y2);
            }
            if(fclose(cf) != 0) status = -1;
        }
    }
    free(path);
    return status;
}

static int list_pages(const char *path)
{
    int total = ui_page_total();
    if(total <= 0) {
        fprintf(stderr, "this UI has no ui_page_count/ui_page_name/ui_page_show contract\n");
        return 2;
    }
    FILE * f = lvglui_fopen_utf8(path, L"wb");
    if(!f) {
        fprintf(stderr, "cannot write %s\n", path);
        return 1;
    }
    for(int i = 0; i < total; i++) {
        const char * name = ui_page_name_at(i);
        fprintf(f, "%s\n", name ? name : "");
    }
    fclose(f);
    printf("pages %d\n", total);
    return 0;
}

#if defined(_WIN32)
/* wmain hands us the real Unicode command line. The rest of the file keeps
 * working on UTF-8 so every path can be reopened through
 * lvglui_fopen_utf8(); argv itself is never interpreted in the ANSI code
 * page, which is what used to mangle non-ACP project paths. */
static char ** argv_utf8(int argc, wchar_t ** argv)
{
    char ** out = (char **)calloc((size_t)argc, sizeof(*out));
    int i;
    if(!out) return NULL;
    for(i = 0; i < argc; ++i) {
        /* UTF-8 needs at most 4 bytes per UTF-16 code unit, plus the NUL. */
        size_t cap = wcslen(argv[i]) * 4u + 1u;
        if(cap > (size_t)INT_MAX) break;
        out[i] = (char *)malloc(cap);
        if(!out[i] || lvglui_wide_to_utf8(argv[i], out[i], (int)cap) != 0) break;
    }
    if(i == argc) return out;
    for(i = 0; i < argc; ++i) free(out[i]);
    free(out);
    return NULL;
}
#endif

#if defined(_WIN32)
int wmain(int argc, wchar_t ** wargv)
#else
int main(int argc, char ** argv)
#endif
{
#if defined(_WIN32)
    /* Process lifetime: argv is only released when the process exits. */
    char ** argv = argv_utf8(argc, wargv);
    if(!argv) {
        fprintf(stderr, "cannot convert the command line to UTF-8\n");
        return 2;
    }
#endif
    const char *out = "preview.png";
    const char *raw = NULL;
    const char *tree_path = NULL;
    const char *pages_path = NULL;
    const char *scroll_spec = NULL;
    const char *tap_out = NULL;
    const char *gesture_out = NULL;
    const char *mock_path = NULL;
    const char *sim_trace_path = NULL;
    int has_tick_flag = 0;
    int tick_ms = FRAME_MS;
    int has_sim_duration = 0;
    uint32_t sim_duration_ms = 0u;
    int has_sim_init_ms = 0;
    uint32_t sim_init_ms = 0u;
    int frames_explicit = 0;
    step_t steps[MAX_STEPS];
    int step_count = 0, total_wait = 0;
    int frames = 12;
    int page = -1;
    uint32_t seed = 1u;

    for(int i = 1; i < argc; ++i) {
        if(strcmp(argv[i], "--out") == 0 && i + 1 < argc) out = argv[++i];
        else if(strcmp(argv[i], "--raw") == 0 && i + 1 < argc) raw = argv[++i];
        else if(strcmp(argv[i], "--tree") == 0 && i + 1 < argc) tree_path = argv[++i];
        else if(strcmp(argv[i], "--frames") == 0 && i + 1 < argc) {
            frames = atoi(argv[++i]);
            frames_explicit = 1;
        }
        else if(strcmp(argv[i], "--page") == 0 && i + 1 < argc) page = atoi(argv[++i]);
        else if(strcmp(argv[i], "--list-pages") == 0 && i + 1 < argc) pages_path = argv[++i];
        else if(strcmp(argv[i], "--scroll") == 0 && i + 1 < argc) scroll_spec = argv[++i];
        else if(strcmp(argv[i], "--round") == 0) g_round_mask = 1;
        else if(strcmp(argv[i], "--tick-ms") == 0) {
            if(i + 1 >= argc || !parse_int_in_range(argv[++i], SIM_MIN_TICK_MS, SIM_MAX_TICK_MS, &tick_ms)) {
                fprintf(stderr, "invalid --tick-ms: expected integer %d..%d\n", SIM_MIN_TICK_MS, SIM_MAX_TICK_MS);
                return 2;
            }
            has_tick_flag = 1;
        }
        else if(strcmp(argv[i], "--sim-trace") == 0) {
            if(i + 1 >= argc || argv[i + 1][0] == '\0') {
                fprintf(stderr, "invalid --sim-trace: expected non-empty path\n");
                return 2;
            }
            sim_trace_path = argv[++i];
        }
        else if(strcmp(argv[i], "--sim-duration") == 0) {
            if(i + 1 >= argc || !parse_uint32_in_range(argv[++i], SIM_MAX_DURATION_MS, &sim_duration_ms)) {
                fprintf(stderr, "invalid --sim-duration: expected integer 0..%u\n", SIM_MAX_DURATION_MS);
                return 2;
            }
            has_sim_duration = 1;
        }
        else if(strcmp(argv[i], "--sim-init-ms") == 0) {
            if(i + 1 >= argc || !parse_uint32_in_range(argv[++i], SIM_MAX_DURATION_MS, &sim_init_ms)) {
                fprintf(stderr, "invalid --sim-init-ms: expected integer 0..%u\n", SIM_MAX_DURATION_MS);
                return 2;
            }
            has_sim_init_ms = 1;
        }
        else if(strcmp(argv[i], "--tap") == 0) {
            if(i + 1 >= argc) {
                fprintf(stderr, "invalid tap %d: expected in-bounds x,y,waitMs\n", step_count + 1);
                return 2;
            }
            const char *spec = argv[++i];
            if(step_count >= MAX_STEPS || !read_tap(spec, &steps[step_count])) {
                fprintf(stderr, "invalid tap %d: expected in-bounds x,y,waitMs\n", step_count + 1);
                return 2;
            }
            total_wait += step_advance_ms(&steps[step_count]);
            if(total_wait > MAX_WAIT_MS) {
                fprintf(stderr, "tap wait exceeds %d ms in total\n", MAX_WAIT_MS);
                return 2;
            }
            step_count++;
        }
        else if(strcmp(argv[i], "--gesture") == 0) {
            if(i + 1 >= argc) {
                fprintf(stderr, "invalid gesture %d: expected type,x,y,...\n", step_count + 1);
                return 2;
            }
            const char *spec = argv[++i];
            if(step_count >= MAX_STEPS || !read_gesture(spec, &steps[step_count])) {
                fprintf(stderr, "invalid gesture %d: expected tap,x,y,waitMs | tap,@name,waitMs | "
                        "longpress,x,y,holdMs,waitMs | longpress,@name,holdMs,waitMs | "
                        "swipe,x1,y1,x2,y2,durationMs,waitMs | swipe,@name,dir,durationMs,waitMs | "
                        "drag,x1,y1,x2,y2,durationMs,waitMs | drag,@name,dir|pct%%,durationMs,waitMs | "
                        "wait,waitMs | key,name,waitMs | enc,+N|-N,waitMs | enc,press|longpress,holdMs,waitMs | "
                        "mock:<path> | mock_clear\n", step_count + 1);
                return 2;
            }
            total_wait += step_advance_ms(&steps[step_count]);
            if(total_wait > MAX_WAIT_MS) {
                fprintf(stderr, "gesture duration exceeds %d ms in total\n", MAX_WAIT_MS);
                return 2;
            }
            step_count++;
        }
        else if(strcmp(argv[i], "--tap-out") == 0) {
            if(i + 1 >= argc || argv[i + 1][0] == '\0') return 2;
            tap_out = argv[++i];
        }
        else if(strcmp(argv[i], "--gesture-out") == 0) {
            if(i + 1 >= argc || argv[i + 1][0] == '\0') return 2;
            gesture_out = argv[++i];
        }
        else if(strcmp(argv[i], "--mock-file") == 0) {
            if(i + 1 >= argc || argv[i + 1][0] == '\0') {
                fprintf(stderr, "invalid --mock-file: expected non-empty path\n");
                return 2;
            }
            mock_path = argv[++i];
        }
        else if(strcmp(argv[i], "--seed") == 0) {
            if(i + 1 >= argc || !parse_uint32(argv[++i], &seed)) {
                fprintf(stderr, "invalid --seed: expected unsigned 32-bit integer (0..4294967295)\n");
                return 2;
            }
        }
    }

    if(tap_out && gesture_out) {
        fprintf(stderr, "--tap-out and --gesture-out cannot be used together\n");
        return 2;
    }
    const char *step_out = tap_out ? tap_out : gesture_out;
    if((step_count > 0) != (step_out != NULL) || (step_count > 0 && pages_path)) {
        fprintf(stderr, "--tap/--gesture and --tap-out/--gesture-out must be used together, "
                "without --list-pages\n");
        return 2;
    }
    if(pages_path) return list_pages(pages_path);

    if(page >= 0 && ui_set_page(page) != 0) {
        fprintf(stderr, "unknown page %d (no ui_page_* contract, or index out of range)\n", page);
        return 3;
    }

    if(mock_path && ui_mock_load_file(mock_path) != 0) {
        fprintf(stderr, "cannot load mock file: %s\n", mock_path);
        return 2;
    }

    if(sim_trace_path) {
        char sim_err[256];
        sim_err[0] = '\0';
        if(sim_load_trace(sim_trace_path, &g_sim, sim_err, sizeof(sim_err)) != 0) {
            fprintf(stderr, "cannot load sim trace: %s\n", sim_err[0] ? sim_err : sim_trace_path);
            ui_mock_clear();
            return 2;
        }
        if(!has_tick_flag && g_sim.has_tick) tick_ms = g_sim.tick_ms;
        if(!has_sim_duration && g_sim.has_duration) {
            sim_duration_ms = g_sim.duration_ms;
            has_sim_duration = 1;
        }
    }
    g_tick_ms = tick_ms;
    g_next_tick_t = (uint32_t)g_tick_ms;

    /* Apply t==0 simulation events before ui_attach() so initial UI setup sees
     * t=0 set overrides and initial queued messages. */
    if(g_sim.loaded) sim_apply_due(0u);

    srand(seed);

    if(ui_attach(LVGLUI_WIDTH, LVGLUI_HEIGHT) != 0) {
        fprintf(stderr, "ui_attach failed\n");
        sim_trace_free(&g_sim);
        ui_mock_clear();
        return 1;
    }
    if(g_sim.loaded) ui_set_sim_hook(sim_tick_hook);
    if(g_sim.loaded || has_sim_duration || has_tick_flag || has_sim_init_ms) {
        ui_set_tick_ms(g_tick_ms);
        ui_set_advance_fn(sim_advance_by);
    }
    if(scroll_spec && ui_scroll(scroll_spec) != 0) {
        fprintf(stderr, "scroll failed: %s\n", scroll_spec);
        ui_set_advance_fn(NULL);
        ui_set_sim_hook(NULL);
        ui_detach();
        sim_trace_free(&g_sim);
        ui_mock_clear();
        return 2;
    }
    if(!g_sim.loaded && !has_sim_duration && !has_tick_flag && !has_sim_init_ms) {
        /* Exact v1.4.1 default loop for bit-identical determinism. */
        for(int i = 0; i < frames; ++i) ui_tick(FRAME_MS);
    }
    else {
        uint32_t warmup_ms = (frames > 0) ? (uint32_t)frames * (uint32_t)g_tick_ms : 0u;
        uint32_t init_target = has_sim_init_ms ? sim_init_ms : warmup_ms;
        if(!has_sim_init_ms && step_count == 0 && has_sim_duration) {
            init_target = frames_explicit
                ? (sim_duration_ms > warmup_ms ? sim_duration_ms : warmup_ms)
                : sim_duration_ms;
        }
        if(init_target == 0u) {
            sim_apply_due(0u);
            ui_timers_run();
            ui_tick(0u);
        }
        else {
            sim_advance_to(init_target);
        }
    }
    if(step_count > 0) {
        /* Baseline snapshot (step 0) lives only in the private scratch dir so
           the renderer can compute an accurate Step 1 diff without polluting
           out/taps/ with an extra PNG. */
        if(capture_tap(step_out, 0, NULL, NULL) != 0) {
            fprintf(stderr, "cannot write initial baseline framebuffer\n");
            ui_detach();
            ui_mock_clear();
            return 1;
        }
    }
    for(int i = 0; i < step_count; ++i) {
        const step_t *step = &steps[i];
        ui_gesture_coords_t coords = { step->x1, step->y1, step->x2, step->y2 };
        if(step->named) {
            char err[256];
            err[0] = '\0';
            if(ui_resolve_target(step->target, step->dir, step->percent, step->is_drag_pct,
                                 &coords, err, (int)sizeof(err)) != 0) {
                fprintf(stderr, "step %d (%s @%s): %s\n",
                        i + 1, step_type_name(step->type), step->target,
                        err[0] ? err : "target resolution failed");
                ui_detach();
                ui_mock_clear();
                return 1;
            }
        }
        int ok = 0;
        switch(step->type) {
            case STEP_TAP:
                ok = ui_tap(coords.x1, coords.y1) == 0;
                if(ok) tick_advance(step->wait_ms);
                break;
            case STEP_LONGPRESS:
                ok = ui_longpress(coords.x1, coords.y1, step->hold_ms) == 0;
                if(ok) tick_advance(step->wait_ms);
                break;
            case STEP_SWIPE:
                ok = ui_swipe(coords.x1, coords.y1, coords.x2, coords.y2, step->duration_ms, 0) == 0;
                if(ok) tick_advance(step->wait_ms);
                break;
            case STEP_DRAG:
                if(step->is_drag_pct && coords.x1 == coords.x2 && coords.y1 == coords.y2) {
                    /* Slider already at target percent: keep timing consistent without failing. */
                    ui_wait(step->duration_ms + DRAG_SETTLE_MS);
                    ok = 1;
                }
                else {
                    ok = ui_swipe(coords.x1, coords.y1, coords.x2, coords.y2,
                                  step->duration_ms, DRAG_SETTLE_MS) == 0;
                }
                if(ok) tick_advance(step->wait_ms);
                break;
            case STEP_WAIT:
                if(g_sim.loaded || g_tick_ms != FRAME_MS) tick_advance(step->wait_ms);
                else ui_wait(step->wait_ms);
                ok = 1;
                break;
            case STEP_KEY:
                ok = ui_key(step->key_code, step->wait_ms) == 0;
                break;
            case STEP_ENC_TURN:
                ok = ui_encoder_turn(step->enc_steps, step->wait_ms) == 0;
                break;
            case STEP_ENC_PRESS:
                ok = ui_encoder_press(step->hold_ms, step->wait_ms) == 0;
                break;
            case STEP_MOCK:
                if(ui_mock_load_file(step->mock_path) != 0) {
                    fprintf(stderr, "step %d (mock): cannot load mock file: %s\n",
                            i + 1, step->mock_path);
                    ui_set_advance_fn(NULL);
                    ui_set_sim_hook(NULL);
                    ui_detach();
                    ui_mock_clear();
                    return 1;
                }
                tick_advance(MOCK_SETTLE_MS);
                ok = 1;
                break;
            case STEP_MOCK_MERGE:
                if(ui_mock_merge_file(step->mock_path) != 0) {
                    fprintf(stderr, "step %d (mock_merge): cannot merge mock file: %s\n",
                            i + 1, step->mock_path);
                    ui_set_advance_fn(NULL);
                    ui_set_sim_hook(NULL);
                    ui_detach();
                    ui_mock_clear();
                    return 1;
                }
                tick_advance(MOCK_SETTLE_MS);
                ok = 1;
                break;
            case STEP_MOCK_CLEAR:
                ui_mock_clear();
                tick_advance(MOCK_SETTLE_MS);
                ok = 1;
                break;
        }
        if(!ok) {
            if(step->named) {
                fprintf(stderr, "cannot inject step %d (%s @%s)\n",
                        i + 1, step_type_name(step->type), step->target);
            }
            else {
                fprintf(stderr, "cannot inject step %d\n", i + 1);
            }
            ui_detach();
            ui_mock_clear();
            return 1;
        }
        if(capture_tap(step_out, i + 1, step, &coords) != 0) {
            fprintf(stderr, "cannot write step %d framebuffer\n", i + 1);
            ui_detach();
            ui_mock_clear();
            return 1;
        }
    }

    if(step_count > 0 && has_sim_duration && ui_tick_get() < sim_duration_ms) {
        sim_advance_to(sim_duration_ms);
    }

    /* One machine-readable line for the renderer's meta.json; harmless when
       the UI uses an allocator without a monitor (nothing is printed). */
    {
        char membuf[192];
        if(ui_mem_info(membuf, (int)sizeof(membuf)) == 0) printf("%s\n", membuf);
    }
    printf("seed %u\n", (unsigned)seed);
    printf("vt %u\n", (unsigned)ui_tick_get());
    if(g_sim.loaded) {
        printf("sim events=%zu set=%zu push=%zu dropped=%u remaining=%d\n",
               g_sim.event_count, g_sim.set_ops, g_sim.push_ops,
               (unsigned)ui_mock_msg_dropped(), ui_mock_msg_count());
    }
    ui_set_advance_fn(NULL);
    ui_set_sim_hook(NULL);
    sim_trace_free(&g_sim);

    if(tree_path) ui_dump_tree(tree_path);

    int w = 0, h = 0;
    unsigned int ver = 0;
    const void *px = ui_pixels(&w, &h, &ver);
    if(!px) {
        fprintf(stderr, "no framebuffer\n");
        ui_detach();
        ui_mock_clear();
        return 1;
    }

    if(raw) {
        /* Raw RGB565 dump: lets the Node CLI do a proper (small) PNG. */
        if(write_raw(raw, px, w, h) != 0) {
            fprintf(stderr, "cannot write %s\n", raw);
            ui_detach();
            ui_mock_clear();
            return 1;
        }
        printf("%d %d %u %s\n", w, h, ver, raw);
        ui_detach();
        ui_mock_clear();
        return 0;
    }

    uint16_t *masked = g_round_mask ? alloc_round_masked_rgb565(px, w, h) : NULL;
    if(g_round_mask && !masked) {
        fprintf(stderr, "out of memory applying round mask\n");
        ui_detach();
        ui_mock_clear();
        return 1;
    }
    int write_rc = png_write_rgb565(out, (const unsigned char *)(masked ? (const void *)masked : px), w, h);
    free(masked);
    if(write_rc != 0) {
        fprintf(stderr, "cannot write %s\n", out);
        ui_detach();
        ui_mock_clear();
        return 1;
    }
    printf("rendered %dx%d (%u repaints) -> %s\n", w, h, ver, out);
    ui_detach();
    ui_mock_clear();
    return 0;
}