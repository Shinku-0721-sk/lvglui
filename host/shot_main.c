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
#include "ui_sim.h"
#include "png_write.h"
#include "path_utf8.h"

#define FRAME_MS 33
#define ENC_TURN_TICK_MS 16
#define MAX_ENC_STEPS 100
#define MAX_STEPS 32
#define MAX_WAIT_MS (10000 * FRAME_MS)
#define DRAG_SETTLE_MS (4 * FRAME_MS)
#define MOCK_SETTLE_MS FRAME_MS
#define MAX_TARGET_NAME 64
#define LIVE_RES_PREFIX "LVGLUI_LIVE_RES "
#define LIVE_MAX_LINE_BYTES (1024u * 1024u)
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
static int g_sim_live = 0;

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
    if(g_sim_live || ui_sim_is_loaded() || ui_sim_tick_ms() != FRAME_MS) {
        ui_sim_advance_to(ui_tick_get() + (uint32_t)ms);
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

/* ---- pure C11 live bidirectional JSONL helpers ------------------------- */

static void live_write_json_string(FILE *out, const char *s)
{
    fputc('"', out);
    if(s) {
        for(const unsigned char *p = (const unsigned char *)s; *p != '\0'; ++p) {
            unsigned char c = *p;
            switch(c) {
                case '"':  fputs("\\\"", out); break;
                case '\\': fputs("\\\\", out); break;
                case '\b': fputs("\\b", out); break;
                case '\f': fputs("\\f", out); break;
                case '\n': fputs("\\n", out); break;
                case '\r': fputs("\\r", out); break;
                case '\t': fputs("\\t", out); break;
                default:
                    if(c < 0x20u) fprintf(out, "\\u%04x", (unsigned int)c);
                    else fputc((int)c, out);
                    break;
            }
        }
    }
    fputc('"', out);
}

static void live_write_emitted_array(FILE *out, size_t *total_out)
{
    ui_mock_emit_event_t ev;
    int first = 1;
    fputc('[', out);
    while(ui_mock_emit_pop(&ev)) {
        if(!first) fputc(',', out);
        first = 0;
        if(total_out) (*total_out)++;
        fprintf(out, "{\"t\":%u,\"topic\":", (unsigned)ev.t_ms);
        live_write_json_string(out, ev.topic);
        fputs(",\"value\":", out);
        switch(ev.type) {
            case UI_MOCK_VAL_INT:
                fprintf(out, "%lld", (long long)ev.i_val);
                break;
            case UI_MOCK_VAL_DOUBLE:
                if(isfinite(ev.d_val)) fprintf(out, "%.15g", ev.d_val);
                else fputs("0", out);
                break;
            case UI_MOCK_VAL_BOOL:
                fputs(ev.b_val ? "true" : "false", out);
                break;
            case UI_MOCK_VAL_STR:
            default:
                live_write_json_string(out, ev.s_val);
                break;
        }
        fputc('}', out);
    }
    fputc(']', out);
}

static void dump_sim_emit_json(FILE *out)
{
    size_t dropped = ui_mock_emit_dropped();
    size_t total = 0u;
    fputs("\nsim_emit {\"events\":", out);
    live_write_emitted_array(out, &total);
    fprintf(out, ",\"emittedTotal\":%zu,\"emittedDropped\":%zu}\n", total, dropped);
}

static void live_skip_ws(const char **pp)
{
    const char *p = *pp;
    while(*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    *pp = p;
}

static int live_hex_val(char c)
{
    if(c >= '0' && c <= '9') return c - '0';
    if(c >= 'a' && c <= 'f') return c - 'a' + 10;
    if(c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int live_parse_hex4(const char **pp, uint32_t *out)
{
    const char *p = *pp;
    uint32_t v = 0u;
    for(int i = 0; i < 4; i++) {
        int h = live_hex_val(p[i]);
        if(h < 0) return -1;
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    *pp = p + 4;
    return 0;
}

static int live_append_utf8(char *out, size_t max_bytes, size_t *len, uint32_t cp)
{
    char enc[4];
    size_t n = 0u;
    if(cp == 0u || cp > 0x10FFFFu) return -1;
    if(cp <= 0x7Fu) {
        enc[0] = (char)cp;
        n = 1u;
    }
    else if(cp <= 0x7FFu) {
        enc[0] = (char)(0xC0u | (cp >> 6));
        enc[1] = (char)(0x80u | (cp & 0x3Fu));
        n = 2u;
    }
    else if(cp <= 0xFFFFu) {
        enc[0] = (char)(0xE0u | (cp >> 12));
        enc[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[2] = (char)(0x80u | (cp & 0x3Fu));
        n = 3u;
    }
    else {
        enc[0] = (char)(0xF0u | (cp >> 18));
        enc[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        enc[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[3] = (char)(0x80u | (cp & 0x3Fu));
        n = 4u;
    }
    if(*len + n > max_bytes) return -1;
    memcpy(out + *len, enc, n);
    *len += n;
    return 0;
}

static int live_parse_string(const char **pp, char *out, size_t max_bytes)
{
    const char *p = *pp;
    size_t len = 0u;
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
                    uint32_t cp = 0u;
                    if(live_parse_hex4(&p, &cp) != 0) return -1;
                    if(cp >= 0xD800u && cp <= 0xDBFFu) {
                        uint32_t lo = 0u;
                        if(p[0] != '\\' || p[1] != 'u') return -1;
                        p += 2;
                        if(live_parse_hex4(&p, &lo) != 0) return -1;
                        if(lo < 0xDC00u || lo > 0xDFFFu) return -1;
                        cp = 0x10000u + (((cp - 0xD800u) << 10) | (lo - 0xDC00u));
                    }
                    else if(cp >= 0xDC00u && cp <= 0xDFFFu) {
                        return -1;
                    }
                    if(live_append_utf8(out, max_bytes, &len, cp) != 0) return -1;
                    continue;
                }
                default:
                    return -1;
            }
        }
        if(len + 1u > max_bytes) return -1;
        out[len++] = (char)c;
    }
    if(*p != '"') return -1;
    out[len] = '\0';
    *pp = p + 1;
    return 0;
}

static int live_parse_number(const char **pp, int *is_int, int64_t *i_val, double *d_val)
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
    if(raw_len == 0u || raw_len > 64u) return -1;
    char tmp[65];
    memcpy(tmp, start, raw_len);
    tmp[raw_len] = '\0';

    errno = 0;
    char *end = NULL;
    double dv = strtod(tmp, &end);
    if(end != tmp + raw_len || errno == ERANGE || !isfinite(dv)) return -1;
    if(dv == 0.0) dv = 0.0;
    *d_val = dv;
    *is_int = 0;
    *i_val = 0;
    if(!has_frac_or_exp) {
        errno = 0;
        char *iend = NULL;
        long long iv = strtoll(tmp, &iend, 10);
        if(iend == tmp + raw_len && errno != ERANGE) {
            *is_int = 1;
            *i_val = (int64_t)iv;
        }
    }
    *pp = p;
    return 0;
}

static int live_parse_json_value(const char **pp, ui_mock_val_type_t *type_out,
                                 int64_t *i_out, double *d_out, int *b_out,
                                 char *s_out, size_t s_max)
{
    const char *p = *pp;
    live_skip_ws(&p);
    if(*p == '"') {
        *type_out = UI_MOCK_VAL_STR;
        if(live_parse_string(&p, s_out, s_max) != 0) return -1;
        *pp = p;
        return 0;
    }
    if(strncmp(p, "true", 4) == 0 && (p[4] == ',' || p[4] == '}' || p[4] == ']' || p[4] == ' ' || p[4] == '\t' || p[4] == '\r' || p[4] == '\n' || p[4] == '\0')) {
        *type_out = UI_MOCK_VAL_BOOL;
        *b_out = 1;
        *i_out = 1;
        *d_out = 1.0;
        *pp = p + 4;
        return 0;
    }
    if(strncmp(p, "false", 5) == 0 && (p[5] == ',' || p[5] == '}' || p[5] == ']' || p[5] == ' ' || p[5] == '\t' || p[5] == '\r' || p[5] == '\n' || p[5] == '\0')) {
        *type_out = UI_MOCK_VAL_BOOL;
        *b_out = 0;
        *i_out = 0;
        *d_out = 0.0;
        *pp = p + 5;
        return 0;
    }
    if(*p == '-' || (*p >= '0' && *p <= '9')) {
        int is_int = 0;
        if(live_parse_number(&p, &is_int, i_out, d_out) != 0) return -1;
        *type_out = is_int ? UI_MOCK_VAL_INT : UI_MOCK_VAL_DOUBLE;
        *pp = p;
        return 0;
    }
    return -1;
}

static int live_parse_and_apply_set(const char **pp, size_t *set_ops_out, int *had_op_out,
                                    char *err_out, size_t err_cap)
{
    const char *p = *pp;
    live_skip_ws(&p);
    if(*p != '{') return -1;
    p++;
    live_skip_ws(&p);
    if(*p == '}') {
        *pp = p + 1;
        return 0;
    }
    for(;;) {
        char key[UI_MOCK_MAX_KEY + 1];
        if(live_parse_string(&p, key, UI_MOCK_MAX_KEY) != 0 || key[0] == '\0') return -1;
        live_skip_ws(&p);
        if(*p != ':') return -1;
        p++;
        ui_mock_val_type_t vtype = UI_MOCK_VAL_INT;
        int64_t iv = 0;
        double dv = 0.0;
        int bv = 0;
        char sv[UI_MOCK_MAX_STR + 1];
        sv[0] = '\0';
        if(live_parse_json_value(&p, &vtype, &iv, &dv, &bv, sv, UI_MOCK_MAX_STR) != 0) return -1;
        int rc = -1;
        switch(vtype) {
            case UI_MOCK_VAL_INT:    rc = ui_mock_set_int(key, iv); break;
            case UI_MOCK_VAL_DOUBLE: rc = ui_mock_set_double(key, dv); break;
            case UI_MOCK_VAL_BOOL:   rc = ui_mock_set_bool(key, bv); break;
            case UI_MOCK_VAL_STR:    rc = ui_mock_set_str(key, sv); break;
        }
        if(rc != 0) {
            if(err_out && err_cap > 0u) {
                snprintf(err_out, err_cap,
                         "sim-live: mock KV table full (max %d entries) or invalid value for key \"%s\"",
                         UI_MOCK_MAX_ENTRIES, key);
            }
            return -2;
        }
        if(set_ops_out) (*set_ops_out)++;
        if(had_op_out) *had_op_out = 1;
        live_skip_ws(&p);
        if(*p == ',') {
            p++;
            live_skip_ws(&p);
            if(*p == '}') return -1;
            continue;
        }
        if(*p == '}') {
            *pp = p + 1;
            return 0;
        }
        return -1;
    }
}

static int live_parse_and_apply_push(const char **pp, uint32_t cur_t, size_t *push_ops_out, int *had_op_out)
{
    const char *p = *pp;
    live_skip_ws(&p);
    if(*p != '[') return -1;
    p++;
    live_skip_ws(&p);
    if(*p == ']') {
        *pp = p + 1;
        return 0;
    }
    for(;;) {
        live_skip_ws(&p);
        if(*p != '{') return -1;
        p++;
        live_skip_ws(&p);
        char topic[UI_MOCK_KEY_MAX];
        topic[0] = '\0';
        int has_topic = 0;
        int has_val = 0;
        int has_type = 0;
        ui_mock_val_type_t declared_type = UI_MOCK_VAL_INT;
        ui_mock_val_type_t vtype = UI_MOCK_VAL_INT;
        int64_t iv = 0;
        double dv = 0.0;
        int bv = 0;
        char sv[UI_MOCK_MSG_STR_MAX + 1];
        sv[0] = '\0';

        for(;;) {
            char field[32];
            if(live_parse_string(&p, field, sizeof(field) - 1u) != 0) return -1;
            live_skip_ws(&p);
            if(*p != ':') return -1;
            p++;
            live_skip_ws(&p);
            if(strcmp(field, "topic") == 0) {
                if(live_parse_string(&p, topic, UI_MOCK_TOPIC_MAX) != 0 || topic[0] == '\0') return -1;
                has_topic = 1;
            }
            else if(strcmp(field, "type") == 0) {
                char tname[16];
                if(live_parse_string(&p, tname, sizeof(tname) - 1u) != 0) return -1;
                if(strcmp(tname, "int") == 0) declared_type = UI_MOCK_VAL_INT;
                else if(strcmp(tname, "double") == 0) declared_type = UI_MOCK_VAL_DOUBLE;
                else if(strcmp(tname, "bool") == 0) declared_type = UI_MOCK_VAL_BOOL;
                else if(strcmp(tname, "str") == 0) declared_type = UI_MOCK_VAL_STR;
                else return -1;
                has_type = 1;
            }
            else if(strcmp(field, "value") == 0) {
                if(live_parse_json_value(&p, &vtype, &iv, &dv, &bv, sv, UI_MOCK_MSG_STR_MAX) != 0) return -1;
                has_val = 1;
            }
            else {
                return -1;
            }
            live_skip_ws(&p);
            if(*p == ',') {
                p++;
                live_skip_ws(&p);
                if(*p == '}') return -1;
                continue;
            }
            if(*p == '}') {
                p++;
                break;
            }
            return -1;
        }
        if(!has_topic || !has_val) return -1;
        ui_mock_val_type_t eff_type = has_type ? declared_type : vtype;
        if(eff_type == UI_MOCK_VAL_INT && vtype == UI_MOCK_VAL_INT) {
            (void)ui_mock_push_int(cur_t, topic, iv);
        }
        else if(eff_type == UI_MOCK_VAL_DOUBLE && (vtype == UI_MOCK_VAL_DOUBLE || vtype == UI_MOCK_VAL_INT)) {
            (void)ui_mock_push_double(cur_t, topic, dv);
        }
        else if(eff_type == UI_MOCK_VAL_BOOL && vtype == UI_MOCK_VAL_BOOL) {
            (void)ui_mock_push_bool(cur_t, topic, bv);
        }
        else if(eff_type == UI_MOCK_VAL_STR && vtype == UI_MOCK_VAL_STR) {
            (void)ui_mock_push_str(cur_t, topic, sv);
        }
        else {
            return -1;
        }
        if(push_ops_out) (*push_ops_out)++;
        if(had_op_out) *had_op_out = 1;

        live_skip_ws(&p);
        if(*p == ',') {
            p++;
            live_skip_ws(&p);
            if(*p == ']') return -1;
            continue;
        }
        if(*p == ']') {
            *pp = p + 1;
            return 0;
        }
        return -1;
    }
}

enum {
    LIVE_CMD_STEP = 0,
    LIVE_CMD_INIT = 1,
    LIVE_CMD_FINISH = 2
};

static int live_parse_cmd_line(const char *line, uint32_t cur_t,
                               int *cmd_kind_out, uint32_t *target_t_out,
                               size_t *events_out, size_t *set_ops_out, size_t *push_ops_out,
                               char *err_out, size_t err_cap)
{
    const char *p = line;
    int has_cmd = 0;
    int cmd_kind = LIVE_CMD_STEP;
    int has_t = 0;
    uint32_t target_t = cur_t;
    int had_op = 0;

    if(err_out && err_cap > 0u) err_out[0] = '\0';
    live_skip_ws(&p);
    if(*p != '{') return -1;
    p++;
    live_skip_ws(&p);
    if(*p == '}') return -1;

    for(;;) {
        char field[32];
        if(live_parse_string(&p, field, sizeof(field) - 1u) != 0) return -1;
        live_skip_ws(&p);
        if(*p != ':') return -1;
        p++;
        live_skip_ws(&p);

        if(strcmp(field, "cmd") == 0) {
            char cmd[32];
            if(live_parse_string(&p, cmd, sizeof(cmd) - 1u) != 0) return -1;
            if(strcmp(cmd, "step") == 0) cmd_kind = LIVE_CMD_STEP;
            else if(strcmp(cmd, "init") == 0) cmd_kind = LIVE_CMD_INIT;
            else if(strcmp(cmd, "finish") == 0) cmd_kind = LIVE_CMD_FINISH;
            else return -1;
            has_cmd = 1;
        }
        else if(strcmp(field, "t") == 0) {
            int is_int = 0;
            int64_t iv = 0;
            double dv = 0.0;
            if(live_parse_number(&p, &is_int, &iv, &dv) != 0 || !is_int || iv < 0 || iv > (int64_t)SIM_MAX_DURATION_MS) {
                return -1;
            }
            target_t = (uint32_t)iv;
            has_t = 1;
        }
        else if(strcmp(field, "set") == 0) {
            int src = live_parse_and_apply_set(&p, set_ops_out, &had_op, err_out, err_cap);
            if(src != 0) return src;
        }
        else if(strcmp(field, "push") == 0) {
            if(live_parse_and_apply_push(&p, cur_t, push_ops_out, &had_op) != 0) return -1;
        }
        else {
            return -1;
        }

        live_skip_ws(&p);
        if(*p == ',') {
            p++;
            live_skip_ws(&p);
            if(*p == '}') return -1;
            continue;
        }
        if(*p == '}') {
            p++;
            break;
        }
        return -1;
    }
    live_skip_ws(&p);
    if(*p != '\0' || !has_cmd) return -1;
    if(cmd_kind == LIVE_CMD_STEP && !has_t) target_t = cur_t;
    if(had_op && events_out) (*events_out)++;
    *cmd_kind_out = cmd_kind;
    *target_t_out = target_t;
    return 0;
}

static int live_read_line(FILE *in, char **buf_out, size_t *cap_out, int *eof_out, int *too_long_out)
{
    size_t cap = *cap_out;
    char *buf = *buf_out;
    if(!buf || cap == 0u) {
        cap = 4096u;
        buf = (char *)malloc(cap);
        if(!buf) return -1;
        *buf_out = buf;
        *cap_out = cap;
    }
    size_t len = 0u;
    int saw_any = 0;
    *eof_out = 0;
    *too_long_out = 0;
    for(;;) {
        int ch = fgetc(in);
        if(ch == EOF) {
            if(ferror(in)) return -1;
            if(!saw_any) {
                *eof_out = 1;
                return 0;
            }
            break;
        }
        saw_any = 1;
        if(ch == '\n') break;
        if(ch == '\0') return -1;
        if(len >= LIVE_MAX_LINE_BYTES) {
            *too_long_out = 1;
            return -1;
        }
        if(len + 2u > cap) {
            size_t next = cap * 2u;
            if(next > LIVE_MAX_LINE_BYTES + 2u) next = LIVE_MAX_LINE_BYTES + 2u;
            char *grown = (char *)realloc(buf, next);
            if(!grown) return -1;
            buf = grown;
            *buf_out = buf;
            *cap_out = next;
        }
        buf[len++] = (char)ch;
    }
    if(len > 0u && buf[len - 1u] == '\r') len--;
    buf[len] = '\0';
    return 1;
}

typedef enum {
    LP_IDLE = 0,
    LP_HOLD_LONGPRESS,
    LP_SWIPE_MOVE,
    LP_SWIPE_FINAL_WAIT,
    LP_SWIPE_SETTLE,
    LP_KEY_HOLD,
    LP_ENC_TURN_WAIT,
    LP_ENC_PRESS_HOLD,
    LP_WAIT_AFTER
} live_phase_t;

typedef struct {
    const step_t *steps;
    int step_count;
    const char *step_out;
    uint32_t init_target;
    uint32_t tick_step;
    uint32_t next_tick_t;
    int cur_t_settled;
    int refreshed_at_cur;
    int baseline_captured;
    int next_step_idx;
    live_phase_t phase;
    uint32_t phase_rem;
    int post_wait_ms;
    int longpress_cadence;
    int longpress_hold_ms;
    int swipe_elapsed;
    int swipe_full;
    int swipe_rem_ms;
    int swipe_step_idx;
    int swipe_is_drag;
    int enc_dir;
    int enc_remaining;
    ui_gesture_coords_t coords;
    char err_msg[256];
} live_sched_t;

static void live_bump_next_tick(live_sched_t *s)
{
    uint32_t step = s->tick_step > 0u ? s->tick_step : (uint32_t)FRAME_MS;
    s->next_tick_t = (s->next_tick_t > UINT32_MAX - step) ? UINT32_MAX : (s->next_tick_t + step);
}

static void live_settle_now(live_sched_t *s)
{
    uint32_t cur_t = ui_tick_get();
    if(cur_t == s->next_tick_t) {
        ui_tick(0u);
        live_bump_next_tick(s);
        s->refreshed_at_cur = 1;
    }
    else {
        ui_timers_run();
        s->refreshed_at_cur = 0;
    }
    s->cur_t_settled = 1;
}

static int live_capture_current_step(live_sched_t *s)
{
    int idx = s->next_step_idx;
    if(capture_tap(s->step_out, idx + 1, &s->steps[idx], &s->coords) != 0) {
        snprintf(s->err_msg, sizeof(s->err_msg), "cannot write step %d framebuffer", idx + 1);
        return -1;
    }
    s->phase = LP_IDLE;
    s->phase_rem = 0u;
    s->next_step_idx++;
    return 0;
}

static int live_start_current_step(live_sched_t *s)
{
    int idx = s->next_step_idx;
    const step_t *step = &s->steps[idx];
    ui_gesture_coords_t coords = { step->x1, step->y1, step->x2, step->y2 };
    if(step->named) {
        char err[256];
        err[0] = '\0';
        if(ui_resolve_target(step->target, step->dir, step->percent, step->is_drag_pct,
                             &coords, err, (int)sizeof(err)) != 0) {
            snprintf(s->err_msg, sizeof(s->err_msg), "step %d (%s @%s): %s",
                     idx + 1, step_type_name(step->type), step->target,
                     err[0] ? err : "target resolution failed");
            return -1;
        }
    }
    s->coords = coords;
    s->post_wait_ms = step->wait_ms;

    switch(step->type) {
        case STEP_TAP:
            if(ui_tap(coords.x1, coords.y1) != 0) goto inject_fail;
            s->refreshed_at_cur = 1;
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)step->wait_ms;
            return 0;
        case STEP_LONGPRESS:
            if(coords.x1 < 0 || coords.x1 >= LVGLUI_WIDTH || coords.y1 < 0 || coords.y1 >= LVGLUI_HEIGHT || step->hold_ms <= 0) {
                goto inject_fail;
            }
            if(ui_pointer_event(coords.x1, coords.y1, 1) != 0) goto inject_fail;
            s->longpress_cadence = s->tick_step > 0u ? (int)s->tick_step : FRAME_MS;
            s->longpress_hold_ms = step->hold_ms;
            s->phase = LP_HOLD_LONGPRESS;
            s->phase_rem = (uint32_t)step->hold_ms;
            return 0;
        case STEP_SWIPE:
        case STEP_DRAG: {
            int is_drag = (step->type == STEP_DRAG);
            if(is_drag && step->is_drag_pct && coords.x1 == coords.x2 && coords.y1 == coords.y2) {
                s->swipe_is_drag = 1;
                s->phase = LP_SWIPE_SETTLE;
                s->phase_rem = (uint32_t)(step->duration_ms + DRAG_SETTLE_MS);
                return 0;
            }
            if(coords.x1 < 0 || coords.x1 >= LVGLUI_WIDTH || coords.y1 < 0 || coords.y1 >= LVGLUI_HEIGHT
               || coords.x2 < 0 || coords.x2 >= LVGLUI_WIDTH || coords.y2 < 0 || coords.y2 >= LVGLUI_HEIGHT
               || (coords.x1 == coords.x2 && coords.y1 == coords.y2) || step->duration_ms <= 0) {
                goto inject_fail;
            }
            if(ui_pointer_event(coords.x1, coords.y1, 1) != 0) goto inject_fail;
            {
                int frame = s->tick_step > 0u ? (int)s->tick_step : FRAME_MS;
                int full = step->duration_ms / frame;
                int rem = step->duration_ms % frame;
                s->swipe_is_drag = is_drag;
                s->swipe_full = full;
                s->swipe_rem_ms = rem;
                s->swipe_step_idx = 0;
                s->swipe_elapsed = 0;
                if(full >= 1) {
                    s->swipe_step_idx = 1;
                    s->swipe_elapsed = frame;
                    int nx = coords.x1 + (int)(((long long)(coords.x2 - coords.x1) * s->swipe_elapsed) / step->duration_ms);
                    int ny = coords.y1 + (int)(((long long)(coords.y2 - coords.y1) * s->swipe_elapsed) / step->duration_ms);
                    if(ui_pointer_event(nx, ny, 1) != 0) goto inject_fail;
                    s->phase = LP_SWIPE_MOVE;
                    s->phase_rem = (uint32_t)frame;
                }
                else {
                    if(ui_pointer_event(coords.x2, coords.y2, 1) != 0) goto inject_fail;
                    s->phase = LP_SWIPE_FINAL_WAIT;
                    s->phase_rem = (uint32_t)step->duration_ms;
                }
            }
            return 0;
        }
        case STEP_WAIT:
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)step->wait_ms;
            return 0;
        case STEP_KEY:
            if(ui_key_event(step->key_code, 1) != 0) goto inject_fail;
            s->phase = LP_KEY_HOLD;
            s->phase_rem = (uint32_t)FRAME_MS;
            return 0;
        case STEP_ENC_TURN:
            if(step->enc_steps == 0) goto inject_fail;
            s->enc_dir = step->enc_steps > 0 ? 1 : -1;
            s->enc_remaining = (step->enc_steps > 0 ? step->enc_steps : -step->enc_steps) - 1;
            if(ui_encoder_event(s->enc_dir, 0) < 0) goto inject_fail;
            s->phase = LP_ENC_TURN_WAIT;
            s->phase_rem = (uint32_t)ENC_TURN_TICK_MS;
            return 0;
        case STEP_ENC_PRESS:
            if(step->hold_ms <= 0) goto inject_fail;
            if(ui_encoder_event(0, 1) < 0) goto inject_fail;
            s->phase = LP_ENC_PRESS_HOLD;
            s->phase_rem = (uint32_t)step->hold_ms;
            return 0;
        case STEP_MOCK:
            if(ui_mock_load_file(step->mock_path) != 0) {
                snprintf(s->err_msg, sizeof(s->err_msg), "step %d (mock): cannot load mock file: %s",
                         idx + 1, step->mock_path);
                return -1;
            }
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)MOCK_SETTLE_MS;
            return 0;
        case STEP_MOCK_MERGE:
            if(ui_mock_merge_file(step->mock_path) != 0) {
                snprintf(s->err_msg, sizeof(s->err_msg), "step %d (mock_merge): cannot merge mock file: %s",
                         idx + 1, step->mock_path);
                return -1;
            }
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)MOCK_SETTLE_MS;
            return 0;
        case STEP_MOCK_CLEAR:
            ui_mock_clear_keep_coverage();
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)MOCK_SETTLE_MS;
            return 0;
    }

inject_fail:
    if(step->named) {
        snprintf(s->err_msg, sizeof(s->err_msg), "cannot inject step %d (%s @%s)",
                 idx + 1, step_type_name(step->type), step->target);
    }
    else {
        snprintf(s->err_msg, sizeof(s->err_msg), "cannot inject step %d", idx + 1);
    }
    return -1;
}

static int live_complete_phase(live_sched_t *s)
{
    const step_t *step = &s->steps[s->next_step_idx];
    switch(s->phase) {
        case LP_IDLE:
            return 0;
        case LP_HOLD_LONGPRESS:
            if(s->longpress_cadence > 0 && (s->longpress_hold_ms % s->longpress_cadence) != 0) {
                ui_pointer_sample();
            }
            (void)ui_pointer_event(s->coords.x1, s->coords.y1, 0);
            ui_tick(0u);
            s->refreshed_at_cur = 1;
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        case LP_SWIPE_MOVE: {
            int frame = s->tick_step > 0u ? (int)s->tick_step : FRAME_MS;
            if(s->swipe_step_idx < s->swipe_full) {
                s->swipe_step_idx++;
                s->swipe_elapsed += frame;
                int nx = s->coords.x1 + (int)(((long long)(s->coords.x2 - s->coords.x1) * s->swipe_elapsed) / step->duration_ms);
                int ny = s->coords.y1 + (int)(((long long)(s->coords.y2 - s->coords.y1) * s->swipe_elapsed) / step->duration_ms);
                (void)ui_pointer_event(nx, ny, 1);
                s->phase_rem = (uint32_t)frame;
                return 0;
            }
            if(s->swipe_rem_ms > 0) {
                int rem = s->swipe_rem_ms;
                s->swipe_rem_ms = 0;
                (void)ui_pointer_event(s->coords.x2, s->coords.y2, 1);
                s->phase = LP_SWIPE_FINAL_WAIT;
                s->phase_rem = (uint32_t)rem;
                return 0;
            }
            if(s->swipe_is_drag && DRAG_SETTLE_MS > 0) {
                s->phase = LP_SWIPE_SETTLE;
                s->phase_rem = (uint32_t)DRAG_SETTLE_MS;
                return 0;
            }
            (void)ui_pointer_event(s->coords.x2, s->coords.y2, 0);
            ui_tick(0u);
            s->refreshed_at_cur = 1;
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        }
        case LP_SWIPE_FINAL_WAIT:
            ui_pointer_sample();
            if(s->swipe_is_drag && DRAG_SETTLE_MS > 0) {
                s->phase = LP_SWIPE_SETTLE;
                s->phase_rem = (uint32_t)DRAG_SETTLE_MS;
                return 0;
            }
            (void)ui_pointer_event(s->coords.x2, s->coords.y2, 0);
            ui_tick(0u);
            s->refreshed_at_cur = 1;
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        case LP_SWIPE_SETTLE:
            if(!(step->type == STEP_DRAG && step->is_drag_pct && s->coords.x1 == s->coords.x2 && s->coords.y1 == s->coords.y2)) {
                (void)ui_pointer_event(s->coords.x2, s->coords.y2, 0);
                ui_tick(0u);
                s->refreshed_at_cur = 1;
            }
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        case LP_KEY_HOLD:
            (void)ui_key_event(step->key_code, 0);
            if(s->post_wait_ms == 0) {
                ui_tick(0u);
                s->refreshed_at_cur = 1;
            }
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        case LP_ENC_TURN_WAIT:
            if(s->enc_remaining > 0) {
                s->enc_remaining--;
                if(ui_encoder_event(s->enc_dir, 0) < 0) {
                    snprintf(s->err_msg, sizeof(s->err_msg), "cannot inject step %d (enc)", s->next_step_idx + 1);
                    return -1;
                }
                s->phase_rem = (uint32_t)ENC_TURN_TICK_MS;
                return 0;
            }
            if(s->post_wait_ms == 0) {
                ui_tick(0u);
                s->refreshed_at_cur = 1;
            }
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        case LP_ENC_PRESS_HOLD:
            (void)ui_encoder_event(0, 0);
            if(s->post_wait_ms == 0) {
                ui_tick(0u);
                s->refreshed_at_cur = 1;
            }
            s->phase = LP_WAIT_AFTER;
            s->phase_rem = (uint32_t)s->post_wait_ms;
            return 1;
        case LP_WAIT_AFTER:
            if(live_capture_current_step(s) != 0) return -1;
            return 1;
    }
    return 0;
}

static int live_process_milestones(live_sched_t *s)
{
    uint32_t cur_t = ui_tick_get();
    if(s->step_count > 0 && !s->baseline_captured && cur_t >= s->init_target) {
        if(!s->refreshed_at_cur) {
            ui_tick(0u);
            s->refreshed_at_cur = 1;
        }
        if(capture_tap(s->step_out, 0, NULL, NULL) != 0) {
            snprintf(s->err_msg, sizeof(s->err_msg), "cannot write initial baseline framebuffer");
            return -1;
        }
        s->baseline_captured = 1;
    }
    while(s->step_count > 0 && s->baseline_captured && s->next_step_idx < s->step_count) {
        if(s->phase == LP_IDLE) {
            if(live_start_current_step(s) != 0) return -1;
        }
        if(s->phase_rem > 0u) return 0;
        int cr = live_complete_phase(s);
        if(cr < 0) return -1;
    }
    return 0;
}

/* Advance from cur_t strictly up to target_ms, honoring P0-1 boundary semantics:
 * - First settle cur_t (if paused at cur_t by the previous step) and process
 *   any gesture milestone/capture due at cur_t AFTER cur_t's set/push arrived.
 * - Advance toward target_ms, settling every strictly interior tick/milestone.
 * - Upon reaching target_ms, STOP with cur_t_settled=0 BEFORE running
 *   lv_timer_handler()/ui_tick(0)/capture/step-start at target_ms! */
static int live_advance_to(live_sched_t *s, uint32_t target_ms)
{
    uint32_t cur_t = ui_tick_get();
    if(target_ms <= cur_t) return 0;

    if(!s->cur_t_settled) {
        live_settle_now(s);
    }
    if(live_process_milestones(s) != 0) return -1;

    for(;;) {
        cur_t = ui_tick_get();
        if(cur_t >= target_ms) return 0;

        uint32_t next_stop = target_ms;
        if(s->next_tick_t > cur_t && s->next_tick_t < next_stop) next_stop = s->next_tick_t;
        if(s->step_count > 0 && !s->baseline_captured && s->init_target > cur_t && s->init_target < next_stop) {
            next_stop = s->init_target;
        }
        if(s->phase != LP_IDLE && s->phase_rem > 0u) {
            uint32_t g_stop = (s->phase_rem > UINT32_MAX - cur_t) ? UINT32_MAX : (cur_t + s->phase_rem);
            if(g_stop < next_stop) next_stop = g_stop;
        }

        uint32_t delta = next_stop - cur_t;
        if(delta > 0u) {
            ui_advance_ms(delta);
            if(s->phase != LP_IDLE) {
                s->phase_rem = (delta >= s->phase_rem) ? 0u : (s->phase_rem - delta);
            }
            s->cur_t_settled = 0;
            s->refreshed_at_cur = 0;
        }

        cur_t = ui_tick_get();
        if(cur_t >= target_ms) {
            /* Pause at target_ms BEFORE settling timers/capture/next step so
             * the next step's t == target_ms set/push applies first (P0-1). */
            return 0;
        }
        live_settle_now(s);
        if(live_process_milestones(s) != 0) return -1;
    }
}

static int live_finish_all(live_sched_t *s, int has_sim_duration, uint32_t sim_duration_ms,
                           int step_count, uint32_t warmup_ms)
{
    if(!s->cur_t_settled) {
        live_settle_now(s);
    }
    else if(ui_tick_get() == 0u) {
        ui_timers_run();
        ui_tick(0u);
        s->refreshed_at_cur = 1;
    }
    if(live_process_milestones(s) != 0) return -1;

    while(s->step_count > 0 && (!s->baseline_captured || s->next_step_idx < s->step_count)) {
        uint32_t cur_t = ui_tick_get();
        uint32_t next_stop = UINT32_MAX;
        if(!s->baseline_captured && s->init_target > cur_t) next_stop = s->init_target;
        if(s->phase != LP_IDLE && s->phase_rem > 0u) {
            uint32_t g_stop = (s->phase_rem > UINT32_MAX - cur_t) ? UINT32_MAX : (cur_t + s->phase_rem);
            if(g_stop < next_stop) next_stop = g_stop;
        }
        if(s->next_tick_t > cur_t && s->next_tick_t < next_stop) next_stop = s->next_tick_t;
        if(next_stop == UINT32_MAX || next_stop <= cur_t) {
            if(live_process_milestones(s) != 0) return -1;
            continue;
        }
        uint32_t delta = next_stop - cur_t;
        ui_advance_ms(delta);
        if(s->phase != LP_IDLE) {
            s->phase_rem = (delta >= s->phase_rem) ? 0u : (s->phase_rem - delta);
        }
        s->cur_t_settled = 0;
        s->refreshed_at_cur = 0;
        live_settle_now(s);
        if(live_process_milestones(s) != 0) return -1;
    }

    uint32_t final_target = 0u;
    if(has_sim_duration && ui_tick_get() < sim_duration_ms) final_target = sim_duration_ms;
    else if(step_count == 0 && !has_sim_duration && ui_tick_get() < warmup_ms) final_target = warmup_ms;

    while(ui_tick_get() < final_target) {
        uint32_t cur_t = ui_tick_get();
        uint32_t next_stop = final_target;
        if(s->next_tick_t > cur_t && s->next_tick_t < next_stop) next_stop = s->next_tick_t;
        ui_advance_ms(next_stop - cur_t);
        s->cur_t_settled = 0;
        s->refreshed_at_cur = 0;
        live_settle_now(s);
    }

    if(!s->refreshed_at_cur) {
        ui_tick(0u);
        s->refreshed_at_cur = 1;
    }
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
        else if(strcmp(argv[i], "--sim-live") == 0) {
            g_sim_live = 1;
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
    if(g_sim_live && sim_trace_path) {
        fprintf(stderr, "--sim-live and --sim-trace cannot be used together\n");
        return 2;
    }
    if(g_sim_live && pages_path) {
        fprintf(stderr, "--sim-live cannot be used with --list-pages\n");
        return 2;
    }
    if(pages_path) return list_pages(pages_path);

    ui_mock_coverage_reset();

    if(page >= 0 && ui_set_page(page) != 0) {
        fprintf(stderr, "unknown page %d (no ui_page_* contract, or index out of range)\n", page);
        return 3;
    }

    if(mock_path && ui_mock_load_file(mock_path) != 0) {
        fprintf(stderr, "cannot load mock file: %s\n", mock_path);
        return 2;
    }

    if(sim_trace_path) {
        if(ui_sim_load_file(sim_trace_path) != 0) {
            const char *sim_err = ui_sim_last_error();
            fprintf(stderr, "cannot load sim trace: %s\n", (sim_err && sim_err[0]) ? sim_err : sim_trace_path);
            ui_mock_clear();
            return 2;
        }
        if(!has_tick_flag && ui_sim_has_tick()) tick_ms = ui_sim_tick_ms();
        if(!has_sim_duration && ui_sim_has_duration()) {
            sim_duration_ms = ui_sim_duration_ms();
            has_sim_duration = 1;
        }
    }
    ui_sim_set_tick_ms((uint32_t)tick_ms);

    /* Apply t==0 simulation events before ui_attach() so initial UI setup sees
     * t=0 set overrides and initial queued messages. In --sim-live mode,
     * ui_attach() is deferred until Node sends {"cmd":"init",...} (P0-1). */
    if(ui_sim_is_loaded()) ui_sim_apply_due(0u);

    srand(seed);

    if(!g_sim_live) {
        if(ui_attach(LVGLUI_WIDTH, LVGLUI_HEIGHT) != 0) {
            fprintf(stderr, "ui_attach failed\n");
            ui_sim_clear();
            ui_mock_clear();
            return 1;
        }
        if(ui_sim_is_loaded()) ui_set_sim_hook(ui_sim_tick_hook);
        if(ui_sim_is_loaded() || has_sim_duration || has_tick_flag || has_sim_init_ms) {
            ui_set_tick_ms(ui_sim_tick_ms());
            ui_set_advance_fn(ui_sim_advance_by);
        }
        if(scroll_spec && ui_scroll(scroll_spec) != 0) {
            fprintf(stderr, "scroll failed: %s\n", scroll_spec);
            ui_set_advance_fn(NULL);
            ui_sim_clear();
            ui_detach();
            ui_mock_clear();
            return 2;
        }
    }

    size_t live_events = 0u;
    size_t live_set_ops = 0u;
    size_t live_push_ops = 0u;
    size_t live_emitted_total = 0u;

    if(g_sim_live) {
        uint32_t warmup_ms = (frames > 0) ? (uint32_t)frames * (uint32_t)ui_sim_tick_ms() : 0u;
        uint32_t init_target = has_sim_init_ms ? sim_init_ms : warmup_ms;
        if(!has_sim_init_ms && step_count == 0 && has_sim_duration) {
            init_target = frames_explicit
                ? (sim_duration_ms > warmup_ms ? sim_duration_ms : warmup_ms)
                : sim_duration_ms;
        }
        live_sched_t sched;
        memset(&sched, 0, sizeof(sched));
        sched.steps = steps;
        sched.step_count = step_count;
        sched.step_out = step_out;
        sched.init_target = init_target;
        sched.tick_step = (uint32_t)(ui_sim_tick_ms() > 0 ? ui_sim_tick_ms() : FRAME_MS);
        sched.next_tick_t = sched.tick_step;
        sched.cur_t_settled = 1;
        sched.refreshed_at_cur = 1;
        int live_attached = 0;

        /* Leading newline ensures UI printf without trailing '\n' cannot glue
         * onto LVGLUI_LIVE_RES and deadlock the bridge (P0-3). */
        fputs("\n" LIVE_RES_PREFIX "{\"ready\":true,\"t\":0}\n", stdout);
        fflush(stdout);

        char *line_buf = NULL;
        size_t line_cap = 0u;
        int got_finish = 0;
        for(;;) {
            int is_eof = 0;
            int too_long = 0;
            int rc = live_read_line(stdin, &line_buf, &line_cap, &is_eof, &too_long);
            if(rc < 0) {
                fprintf(stderr, "%s\n", too_long
                        ? "sim-live: input line exceeds maximum allowed bytes"
                        : "sim-live: failed to read command line from stdin");
                free(line_buf);
                ui_set_advance_fn(NULL);
                if(live_attached) ui_detach();
                ui_mock_clear();
                return 1;
            }
            if(is_eof) {
                fprintf(stderr, "sim-live: unexpected EOF before finish command\n");
                free(line_buf);
                ui_set_advance_fn(NULL);
                if(live_attached) ui_detach();
                ui_mock_clear();
                return 1;
            }
            if(line_buf[0] == '\0') continue;

            int cmd_kind = LIVE_CMD_STEP;
            uint32_t target_t = ui_tick_get();
            char parse_err[256];
            parse_err[0] = '\0';
            int prc = live_parse_cmd_line(line_buf, ui_tick_get(), &cmd_kind, &target_t,
                                          &live_events, &live_set_ops, &live_push_ops,
                                          parse_err, sizeof(parse_err));
            if(prc != 0) {
                fprintf(stderr, "%s\n", parse_err[0] ? parse_err : "sim-live: malformed JSON command on stdin");
                free(line_buf);
                ui_set_advance_fn(NULL);
                if(live_attached) ui_detach();
                ui_mock_clear();
                return 1;
            }
            if(cmd_kind == LIVE_CMD_INIT || (!live_attached && (cmd_kind == LIVE_CMD_STEP || cmd_kind == LIVE_CMD_FINISH))) {
                if(!live_attached) {
                    if(ui_attach(LVGLUI_WIDTH, LVGLUI_HEIGHT) != 0) {
                        fprintf(stderr, "ui_attach failed\n");
                        free(line_buf);
                        ui_mock_clear();
                        return 1;
                    }
                    live_attached = 1;
                    ui_set_tick_ms(ui_sim_tick_ms());
                    ui_set_advance_fn(ui_sim_advance_by);
                    if(scroll_spec && ui_scroll(scroll_spec) != 0) {
                        fprintf(stderr, "scroll failed: %s\n", scroll_spec);
                        free(line_buf);
                        ui_set_advance_fn(NULL);
                        ui_detach();
                        ui_mock_clear();
                        return 2;
                    }
                    sched.cur_t_settled = (init_target == 0u) ? 0 : 1;
                    sched.refreshed_at_cur = 1;
                }
                if(cmd_kind == LIVE_CMD_INIT) {
                    fprintf(stdout, "\n" LIVE_RES_PREFIX "{\"ok\":true,\"t\":%u,\"events\":",
                            (unsigned)ui_tick_get());
                    live_write_emitted_array(stdout, &live_emitted_total);
                    fputs("}\n", stdout);
                    fflush(stdout);
                    continue;
                }
            }
            if(cmd_kind == LIVE_CMD_FINISH) {
                if(live_finish_all(&sched, has_sim_duration, sim_duration_ms, step_count, warmup_ms) != 0) {
                    fprintf(stderr, "%s\n", sched.err_msg[0] ? sched.err_msg : "sim-live: gesture failed");
                    free(line_buf);
                    ui_set_advance_fn(NULL);
                    if(live_attached) ui_detach();
                    ui_mock_clear();
                    return 1;
                }
                fprintf(stdout, "\n" LIVE_RES_PREFIX "{\"done\":true,\"t\":%u,\"events\":",
                        (unsigned)ui_tick_get());
                live_write_emitted_array(stdout, &live_emitted_total);
                fprintf(stdout, ",\"emittedTotal\":%zu,\"emittedDropped\":%zu}\n",
                        live_emitted_total, ui_mock_emit_dropped());
                fflush(stdout);
                got_finish = 1;
                break;
            }
            if(target_t > ui_tick_get()) {
                if(live_advance_to(&sched, target_t) != 0) {
                    fprintf(stderr, "%s\n", sched.err_msg[0] ? sched.err_msg : "sim-live: step failed");
                    free(line_buf);
                    ui_set_advance_fn(NULL);
                    if(live_attached) ui_detach();
                    ui_mock_clear();
                    return 1;
                }
            }
            fprintf(stdout, "\n" LIVE_RES_PREFIX "{\"ok\":true,\"t\":%u,\"events\":",
                    (unsigned)ui_tick_get());
            live_write_emitted_array(stdout, &live_emitted_total);
            fputs("}\n", stdout);
            fflush(stdout);
        }
        free(line_buf);
        if(!got_finish) {
            ui_set_advance_fn(NULL);
            if(live_attached) ui_detach();
            ui_mock_clear();
            return 1;
        }
    }
    else if(!ui_sim_is_loaded() && !has_sim_duration && !has_tick_flag && !has_sim_init_ms) {
        /* Exact v1.4.1 default loop for bit-identical determinism. */
        for(int i = 0; i < frames; ++i) ui_tick(FRAME_MS);
    }
    else {
        uint32_t warmup_ms = (frames > 0) ? (uint32_t)frames * (uint32_t)ui_sim_tick_ms() : 0u;
        uint32_t init_target = has_sim_init_ms ? sim_init_ms : warmup_ms;
        if(!has_sim_init_ms && step_count == 0 && has_sim_duration) {
            init_target = frames_explicit
                ? (sim_duration_ms > warmup_ms ? sim_duration_ms : warmup_ms)
                : sim_duration_ms;
        }
        if(init_target == 0u) {
            ui_sim_apply_due(0u);
            ui_timers_run();
            ui_tick(0u);
        }
        else {
            ui_sim_advance_to(init_target);
        }
    }
    if(!g_sim_live && step_count > 0) {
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
    for(int i = 0; !g_sim_live && i < step_count; ++i) {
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
                if(ui_sim_is_loaded() || ui_sim_tick_ms() != FRAME_MS) tick_advance(step->wait_ms);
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
                /* Keep accumulated simulation coverage across mid-timeline clears. */
                ui_mock_clear_keep_coverage();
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

    if(!g_sim_live && step_count > 0 && has_sim_duration && ui_tick_get() < sim_duration_ms) {
        ui_sim_advance_to(sim_duration_ms);
    }

    /* One machine-readable line for the renderer's meta.json; harmless when
       the UI uses an allocator without a monitor (nothing is printed).
       Leading '\n' isolates every line from UI printf without trailing '\n'. */
    {
        char membuf[192];
        if(ui_mem_info(membuf, (int)sizeof(membuf)) == 0) printf("\n%s\n", membuf);
    }
    printf("\nseed %u\n", (unsigned)seed);
    printf("\nvt %u\n", (unsigned)ui_tick_get());
    if(g_sim_live) {
        printf("\nsim events=%zu set=%zu push=%zu dropped=%u remaining=%d\n",
               live_events, live_set_ops, live_push_ops,
               (unsigned)ui_mock_msg_dropped(), ui_mock_msg_count());
        fputc('\n', stdout);
        ui_mock_dump_coverage_json(stdout);
    }
    else if(ui_sim_is_loaded()) {
        size_t ev_count = 0, set_ops = 0, push_ops = 0;
        ui_sim_get_stats(&ev_count, &set_ops, &push_ops);
        printf("\nsim events=%zu set=%zu push=%zu dropped=%u remaining=%d\n",
               ev_count, set_ops, push_ops,
               (unsigned)ui_mock_msg_dropped(), ui_mock_msg_count());
        fputc('\n', stdout);
        ui_mock_dump_coverage_json(stdout);
        dump_sim_emit_json(stdout);
    }
    ui_set_advance_fn(NULL);
    ui_sim_clear();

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
        printf("\n%d %d %u %s\n", w, h, ver, raw);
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