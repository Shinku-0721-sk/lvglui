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
 *            [--scroll <y>|<name>=<y>|<...>=bottom]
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
#include <limits.h>
#include <wchar.h>
#include "ui_host.h"
#include "png_write.h"
#include "path_utf8.h"

#define FRAME_MS 33
#define MAX_STEPS 32
#define MAX_WAIT_MS (10000 * FRAME_MS)
#define DRAG_SETTLE_MS (4 * FRAME_MS)
#define MAX_TARGET_NAME 64

enum {
    STEP_TAP = 0,
    STEP_LONGPRESS,
    STEP_SWIPE,
    STEP_DRAG,
    STEP_WAIT,
};

typedef struct {
    int type;
    int named;
    char target[MAX_TARGET_NAME + 1];
    int dir;
    int is_drag_pct;
    int percent;
    int x1, y1, x2, y2;
    int hold_ms;
    int duration_ms;
    int wait_ms;
} step_t;

static const char *step_type_name(int type)
{
    switch(type) {
        case STEP_TAP:       return "tap";
        case STEP_LONGPRESS: return "longpress";
        case STEP_SWIPE:     return "swipe";
        case STEP_DRAG:      return "drag";
        case STEP_WAIT:      return "wait";
        default:             return "unknown";
    }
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
    else return 0;
    *spec = comma + 1;
    return 1;
}

static int read_gesture(const char *spec, step_t *step)
{
    memset(step, 0, sizeof(*step));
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
        default:
            return step->wait_ms;
    }
}

static void tick_advance(int ms)
{
    while(ms >= FRAME_MS) {
        ui_tick(FRAME_MS);
        ms -= FRAME_MS;
    }
    if(ms > 0) ui_tick((uint32_t)ms);
}

static int write_raw(const char *path, const void *pixels, int w, int h)
{
    FILE *f = lvglui_fopen_utf8(path, L"wb");
    if(!f) return -1;
    size_t n = (size_t)w * (size_t)h * 2u;
    size_t written = fwrite(pixels, 1, n, f);
    int closed = fclose(f);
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
    step_t steps[MAX_STEPS];
    int step_count = 0, total_wait = 0;
    int frames = 12;
    int page = -1;

    for(int i = 1; i < argc; ++i) {
        if(strcmp(argv[i], "--out") == 0 && i + 1 < argc) out = argv[++i];
        else if(strcmp(argv[i], "--raw") == 0 && i + 1 < argc) raw = argv[++i];
        else if(strcmp(argv[i], "--tree") == 0 && i + 1 < argc) tree_path = argv[++i];
        else if(strcmp(argv[i], "--frames") == 0 && i + 1 < argc) frames = atoi(argv[++i]);
        else if(strcmp(argv[i], "--page") == 0 && i + 1 < argc) page = atoi(argv[++i]);
        else if(strcmp(argv[i], "--list-pages") == 0 && i + 1 < argc) pages_path = argv[++i];
        else if(strcmp(argv[i], "--scroll") == 0 && i + 1 < argc) scroll_spec = argv[++i];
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
                        "wait,waitMs\n", step_count + 1);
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

    if(ui_attach(LVGLUI_WIDTH, LVGLUI_HEIGHT) != 0) {
        fprintf(stderr, "ui_attach failed\n");
        return 1;
    }
    if(scroll_spec && ui_scroll(scroll_spec) != 0) {
        fprintf(stderr, "scroll failed: %s\n", scroll_spec);
        ui_detach();
        return 2;
    }
    for(int i = 0; i < frames; ++i) ui_tick(FRAME_MS);
    if(step_count > 0) {
        /* Baseline snapshot (step 0) lives only in the private scratch dir so
           the renderer can compute an accurate Step 1 diff without polluting
           out/taps/ with an extra PNG. */
        if(capture_tap(step_out, 0, NULL, NULL) != 0) {
            fprintf(stderr, "cannot write initial baseline framebuffer\n");
            ui_detach();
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
                ui_wait(step->wait_ms);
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
            return 1;
        }
        if(capture_tap(step_out, i + 1, step, &coords) != 0) {
            fprintf(stderr, "cannot write step %d framebuffer\n", i + 1);
            ui_detach();
            return 1;
        }
    }

    /* One machine-readable line for the renderer's meta.json; harmless when
       the UI uses an allocator without a monitor (nothing is printed). */
    {
        char membuf[192];
        if(ui_mem_info(membuf, (int)sizeof(membuf)) == 0) printf("%s\n", membuf);
    }

    if(tree_path) ui_dump_tree(tree_path);

    int w = 0, h = 0;
    unsigned int ver = 0;
    const void *px = ui_pixels(&w, &h, &ver);
    if(!px) { fprintf(stderr, "no framebuffer\n"); return 1; }

    if(raw) {
        /* Raw RGB565 dump: lets the Node CLI do a proper (small) PNG. */
        if(write_raw(raw, px, w, h) != 0) {
            fprintf(stderr, "cannot write %s\n", raw);
            ui_detach();
            return 1;
        }
        printf("%d %d %u %s\n", w, h, ver, raw);
        ui_detach();
        return 0;
    }

    if(png_write_rgb565(out, (const unsigned char *)px, w, h) != 0) {
        fprintf(stderr, "cannot write %s\n", out);
        return 1;
    }
    printf("rendered %dx%d (%u repaints) -> %s\n", w, h, ver, out);
    ui_detach();
    return 0;
}