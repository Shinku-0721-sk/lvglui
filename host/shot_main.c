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
 *
 * `--page N` renders one page of the optional ui_page_* contract;
 * `--scroll` moves the page's scroll offset before the frames are sampled,
 * so the PNG shows the same visible viewport the firmware shows at that
 * offset. `--list-pages` only writes the page names (one per line, render
 * order) and exits. Multi-page rendering runs one process per page: each run
 * gets a fresh LVGL engine, so no state leaks between pages.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "ui_host.h"
#include "png_write.h"

#define FRAME_MS 33
#define MAX_TAPS 32
#define MAX_WAIT_MS (10000 * FRAME_MS)

typedef struct {
    int x, y, wait_ms;
} tap_t;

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

static int read_tap(const char *spec, tap_t *tap)
{
    return read_number(&spec, LVGLUI_WIDTH - 1, ',', &tap->x)
        && read_number(&spec, LVGLUI_HEIGHT - 1, ',', &tap->y)
        && read_number(&spec, MAX_WAIT_MS, '\0', &tap->wait_ms);
}

static int write_raw(const char *path, const void *pixels, int w, int h)
{
    FILE *f = fopen(path, "wb");
    if(!f) return -1;
    size_t n = (size_t)w * (size_t)h * 2u;
    size_t written = fwrite(pixels, 1, n, f);
    int closed = fclose(f);
    return written == n && closed == 0 ? 0 : -1;
}

static int capture_tap(const char *dir, int step)
{
    /* Space for "/32.bin" or "/32.json" plus NUL. */
    size_t cap = strlen(dir) + 10;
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
    FILE * f = fopen(path, "wb");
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

int main(int argc, char **argv)
{
    const char *out = "preview.png";
    const char *raw = NULL;
    const char *tree_path = NULL;
    const char *pages_path = NULL;
    const char *scroll_spec = NULL;
    const char *tap_out = NULL;
    tap_t taps[MAX_TAPS];
    int tap_count = 0, total_wait = 0;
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
            if(i + 1 >= argc || tap_count >= MAX_TAPS || !read_tap(argv[++i], &taps[tap_count])) {
                fprintf(stderr, "invalid tap %d: expected in-bounds x,y,waitMs\n", tap_count + 1);
                return 2;
            }
            total_wait += taps[tap_count++].wait_ms;
            if(total_wait > MAX_WAIT_MS) {
                fprintf(stderr, "tap wait exceeds %d ms in total\n", MAX_WAIT_MS);
                return 2;
            }
        }
        else if(strcmp(argv[i], "--tap-out") == 0) {
            if(i + 1 >= argc || argv[i + 1][0] == '\0') return 2;
            tap_out = argv[++i];
        }
    }

    if((tap_count > 0) != (tap_out != NULL) || (tap_count > 0 && pages_path)) {
        fprintf(stderr, "--tap and --tap-out must be used together, without --list-pages\n");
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
    for(int i = 0; i < tap_count; ++i) {
        if(ui_tap(taps[i].x, taps[i].y) != 0) {
            fprintf(stderr, "cannot inject tap %d\n", i + 1);
            ui_detach();
            return 1;
        }
        int remaining = taps[i].wait_ms;
        while(remaining >= FRAME_MS) {
            ui_tick(FRAME_MS);
            remaining -= FRAME_MS;
        }
        if(remaining > 0) ui_tick((uint32_t)remaining);
        if(capture_tap(tap_out, i + 1) != 0) {
            fprintf(stderr, "cannot write tap %d framebuffer\n", i + 1);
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