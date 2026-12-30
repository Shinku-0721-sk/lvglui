/**
 * @file preview_main.c
 * A live window for one LVGL UI, with save-driven hot reload.
 *
 * Architecture (chosen so hot reload is safe):
 *   preview.exe  -> window, message loop, timing, file watching. Knows no LVGL.
 *   ui.dll       -> LVGL + your ui_entry.c. Unloaded and reloaded on every save,
 *                   which throws away the entire engine state at once.
 *
 * Everything project-specific comes from the command line; the shell never
 * guesses paths from its own location:
 *
 *   --dll       <buildDir>/ui.dll
 *   --project   <project root>          (for lvglui.json / sdkconfig)
 *   --ui-dir    <UI source dir>         (recursive .c/.h fingerprint)
 *   --build-dir <buildDir>              (build.cmd, build.log, ui_live_N.dll)
 *   --build-cmd <buildDir>/build.cmd
 *   --width N --height N
 *   --topmost                           (optional; Ctrl+Alt+T toggles it)
 *   --watch <path>                      (optional, repeated)
 *
 * Builds run asynchronously: saving a file starts `cmd.exe /c ...` and the
 * window keeps painting the old UI until the new ui.dll loads. A failed build
 * keeps the old DLL and reports it in the title bar.
 */
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0600
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <wchar.h>
#include "ui_host.h"

#define DEFAULT_W       240
#define DEFAULT_H       320
#define PATH_CAP        4096
#define MAX_WATCH       16
#define BUILD_POLL_MS   33
#define FILE_POLL_MS    50
#define DEBOUNCE_MS     100
#define SIM_TIMER_ID    1
#define SIM_TIMER_MS    16
#define SIM_TITLE_MS    100
#define SIM_MIN_SPEED   0.25
#define SIM_MAX_SPEED   10.0
#define SIM_DEFAULT_DURATION_MS 5000u
#define SIM_MAX_DURATION_MS     600000u
#define LIVE_REQ_PREFIX         "LVGLUI_PREVIEW_REQ "
#define LIVE_MAX_LINE_BYTES     (4u * 1024u * 1024u)
#define LIVE_EMIT_BUF_CAP       (256u * 1024u)
#define LIVE_INBOX_CAP          32u

static HWND    g_hwnd;
static HMODULE g_dll;
static int     g_w = DEFAULT_W, g_h = DEFAULT_H;

static int                    (*p_attach)(int, int);
static int                    (*p_tick)(uint32_t);
static const void *           (*p_pixels)(int *, int *, uint32_t *);
static void                   (*p_detach)(void);
static int                    (*p_page_total)(void);
static const char *           (*p_page_name)(int);
static int                    (*p_page_index)(const char *);
static int                    (*p_set_page)(int);
static int                    (*p_goto_page)(int);
static int                    (*p_scroll)(int, int, int, int);
static int                    (*p_pointer)(int, int, int);
static int                    (*p_key)(uint32_t, int);
static int                    (*p_encoder)(int, int);
static int                    (*p_mem)(char *, int);
static int                    (*p_mock_load)(const char *);
static void                   (*p_mock_clear)(void);
static int                    (*p_mock_emit_drain_json)(char *, size_t, size_t *, size_t *);
static int                    (*p_sim_load)(const char *);
static void                   (*p_sim_clear)(void);
static void                   (*p_sim_reset)(void);
static int                    (*p_sim_step_to)(uint32_t);
static int                    (*p_sim_get_info)(uint32_t *, uint32_t *, uint32_t *, uint32_t *, uint32_t *);
static void                   (*p_sim_set_tick_ms)(uint32_t);
static int                    (*p_sim_apply_live_json)(const char *);

static int      g_ptr_down;
static int      g_ptr_dirty;
static int      g_ptr_last_x;
static int      g_ptr_last_y;
static int      g_enc_down;
static uint32_t g_key_down;
static WPARAM   g_key_vk;
static int      g_round_mask;
static int      g_win_dragging;
static POINT g_win_drag_start;
static POINT g_win_origin;

/* Page navigation (optional ui_page_* contract). g_page_index -1 means the
 * entry function chose the screen; names are kept in UTF-8 for the ABI. */
static wchar_t g_page_request[128];    /* --page: a page name or a 1-based page number */
static int     g_page_index = -1;
static char    g_page_name[64];
static int     g_page_total;

/* ---- paths ---------------------------------------------------------- */
static wchar_t g_dll_src[PATH_CAP];    /* --dll: ui.dll the build writes   */
static wchar_t g_project[PATH_CAP];    /* --project                        */
static wchar_t g_ui_dir[PATH_CAP];     /* --ui-dir                         */
static wchar_t g_build_dir[PATH_CAP];  /* --build-dir                      */
static wchar_t g_build_cmd[PATH_CAP];  /* --build-cmd                      */
static wchar_t g_log_path[PATH_CAP];   /* <build-dir>\build.log            */
static wchar_t g_live_path[PATH_CAP];  /* currently loaded ui_live_N.dll   */
static wchar_t g_watch[MAX_WATCH][PATH_CAP];
static int     g_watch_count;
static wchar_t g_mock_file[PATH_CAP];  /* --mock-file: JSON KV overrides   */
static char    g_mock_file_utf8[PATH_CAP];
static unsigned long long g_mock_stamp;
static unsigned long long g_mock_pending_stamp;
static int     g_mock_stamp_valid;
static int     g_mock_change_pending;
static int     g_mock_init_failed;
static int     g_mock_init_retries;
static int     g_mock_reload_retries;
static DWORD   g_mock_change_tick;
static wchar_t g_sim_trace[PATH_CAP];  /* --sim-trace: lvglui-sim-v1 JSON  */
static char    g_sim_trace_utf8[PATH_CAP * 4];
static unsigned long long g_sim_stamp;
static unsigned long long g_sim_pending_stamp;
static int     g_sim_stamp_valid;
static int     g_sim_change_pending;
static int     g_sim_init_failed;
static int     g_sim_init_retries;
static int     g_sim_reload_retries;
static DWORD   g_sim_change_tick;
static int     g_sim_active;
static int     g_sim_paused;
static int     g_sim_done;
static int     g_sim_loop;
static int     g_sim_tick_override;
static uint32_t g_sim_tick_ms = 33u;
static uint32_t g_sim_vt_ms;
static uint32_t g_sim_duration_ms;
static double  g_sim_speed = 1.0;
static double  g_sim_accum_ms;
static ULONGLONG g_sim_last_wall;
static ULONGLONG g_sim_last_title_ms;
static unsigned g_live_seq;

/* ---- live bidirectional simulation (--sim-live) --------------------- */
static int              g_sim_live;
static int              g_sim_duration_override;
static int              g_sim_error;
static int              g_live_attached;
static int              g_live_in_flight;
static int              g_live_await_init;
static int              g_live_eof;
static volatile LONG    g_live_stopping;
static int              g_live_cs_init;
static CRITICAL_SECTION g_live_cs;
static HANDLE           g_live_thread;
static uint32_t         g_live_gen;
static char            *g_live_inbox[LIVE_INBOX_CAP];
static size_t           g_live_inbox_head;
static size_t           g_live_inbox_tail;
static size_t           g_live_inbox_count;
static char            *g_live_emit_buf;
static char             g_live_reader_err[256];
static int              g_live_has_reader_err;
static int              g_live_eof_handled;

/* rebuild acceleration: one captured VS environment, then plain cmake */
static wchar_t g_cmake[PATH_CAP];       /* --cmake: cmake.exe                */
static wchar_t g_vcvars[PATH_CAP];      /* --vcvars: vcvars64.bat            */
static wchar_t g_vsenv_path[PATH_CAP];  /* <build-dir>\vsenv.txt             */
static wchar_t g_fast_cmd_path[PATH_CAP]; /* <build-dir>\build-fast.cmd      */
static wchar_t g_fast_build_cmd[PATH_CAP]; /* --fast-build: build-ui.cmd     */
static int     g_env_ready;
static int     g_build_used_fast;
static int     g_fast_fallback_done;
static HANDLE  g_env_proc;              /* background vcvars capture         */
static DWORD   g_env_pid;
static DWORD   g_build_started;

/* window quality-of-life */
static wchar_t g_pos_path[PATH_CAP];    /* <build-dir>\preview-window.txt    */
static wchar_t g_dbg_path[PATH_CAP];    /* <build-dir>\preview-debug.log     */
static int     g_debug;

/* always-on-top: --topmost pins it from the start, Ctrl+Alt+T toggles it while
 * the window is open, and the last state is remembered with the position. */
static int     g_topmost;
static int     g_topmost_forced;
static int     g_hotkey_ok;
static wchar_t g_title_state[128] = L"starting";

static char g_fp[32];                  /* last fingerprint we reacted to   */
static char g_build_fp[32];            /* sources the running build sees   */
static HANDLE g_build_proc;
static DWORD  g_build_pid;
static int    g_building;

/* Cross-process build lock, shared with the Node CLI/MCP tooling. A directory
 * is the lock: CreateDirectoryW is atomic, and the owner file lets a waiting
 * process say who is holding it. Preview and a terminal build used to write
 * CMakeCache/Ninja state at the same time, which surfaces as a confusing
 * "failed recompaction: Permission denied". */
static wchar_t g_build_lock_dir[PATH_CAP];
static int     g_build_lock_held;
static int    g_change_pending;
static DWORD  g_change_tick;
static unsigned long long g_loaded_stamp;

static void      *g_dib_bits;
static BITMAPINFO g_bmi;
static HBITMAP    g_dib;

/* ---- small path helpers --------------------------------------------- */
static int set_wstr(wchar_t *dst, size_t cap, const wchar_t *src)
{
    size_t n;
    if(!dst || !src || cap == 0) return -1;
    n = wcslen(src);
    if(n >= cap) return -1;
    memcpy(dst, src, (n + 1) * sizeof(wchar_t));
    return 0;
}

/* Page names cross the ABI as UTF-8 C strings; the window needs them for the
 * title bar, so keep the conversion in one place. */
static int utf8_to_wide(const char *src, wchar_t *dst, int cap)
{
    int n;
    if(!src || !dst || cap <= 0) return 0;
    n = MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, cap);
    if(n <= 0) dst[0] = 0;
    return n > 0 ? n - 1 : 0;
}

static int wide_to_utf8(const wchar_t *src, char *dst, int cap)
{
    int n;
    if(!src || !dst || cap <= 0) return 0;
    n = WideCharToMultiByte(CP_UTF8, 0, src, -1, dst, cap, NULL, NULL);
    if(n <= 0) dst[0] = 0;
    return n > 0 ? n - 1 : 0;
}

static int join_path(wchar_t *out, const wchar_t *a, const wchar_t *b)
{
    size_t n;
    const wchar_t *sep;
    if(!a[0]) return set_wstr(out, PATH_CAP, b);
    n = wcslen(a);
    sep = (a[n - 1] == L'\\' || a[n - 1] == L'/') ? L"" : L"\\";
    return swprintf(out, PATH_CAP, L"%ls%ls%ls", a, sep, b) < 0 ? -1 : 0;
}

static void dir_of(const wchar_t *file, wchar_t *out)
{
    wchar_t *slash;
    wchar_t *fwd;
    if(set_wstr(out, PATH_CAP, file) != 0) {
        out[0] = 0;
        return;
    }
    slash = wcsrchr(out, L'\\');
    fwd = wcsrchr(out, L'/');
    if(fwd > slash) slash = fwd;
    if(slash) *slash = 0;
}

/* ---- diagnostics ------------------------------------------------------ */
/* Only written when LVGLUI_PREVIEW_DEBUG is set. It exists to answer one
 * question on a machine we cannot see: which mouse messages did the window
 * actually receive? */
static void dbg(const char *fmt, ...)
{
    va_list ap;
    FILE *f;

    if(!g_debug || !g_dbg_path[0]) return;
    f = _wfopen(g_dbg_path, L"a");
    if(!f) return;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
}

/* ---- window position -------------------------------------------------- */
static void save_window_pos(void)
{
    RECT r;
    FILE *f;

    if(!g_hwnd || !g_pos_path[0]) return;
    if(!GetWindowRect(g_hwnd, &r)) return;
    f = _wfopen(g_pos_path, L"w");
    if(!f) return;
    fprintf(f, "%ld %ld %d\n", (long)r.left, (long)r.top, g_topmost);
    fclose(f);
}

static int load_window_pos(int *x, int *y, int *topmost)
{
    FILE *f;
    long a, b;
    int t = 0;
    POINT corner;

    if(!g_pos_path[0]) return -1;
    f = _wfopen(g_pos_path, L"r");
    if(!f) return -1;
    if(fscanf(f, "%ld %ld %d", &a, &b, &t) < 2) { fclose(f); return -1; }
    fclose(f);

    corner.x = (LONG)a + 32;
    corner.y = (LONG)b + 16;
    if(!MonitorFromPoint(corner, MONITOR_DEFAULTTONULL)) return -1;
    *x = (int)a;
    *y = (int)b;
    if(topmost) *topmost = t != 0;
    return 0;
}

/* ---- cached Visual Studio environment ---------------------------------
 * build.cmd spends ~1.3s inside vcvars64.bat and another ~0.3s re-running
 * CMake before ninja does anything. Both costs are per save and both are
 * avoidable: capture the environment vcvars produces once, then replay it
 * from a generated batch file, so a rebuild is just "cmd -> cmake --build".
 * The environment is replayed as text rather than as a CreateProcess block
 * because a custom lpEnvironment is rejected in some sandboxed contexts. */
static int capture_vsenv(void)
{
    wchar_t cmd[PATH_CAP * 3];
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    DWORD code = 1;

    if(!g_vsenv_path[0] || !g_vcvars[0]) return -1;
    DeleteFileW(g_vsenv_path);
    /* cmd /u makes `set` write UTF-16LE, which keeps non-ASCII paths intact */
    if(swprintf(cmd, PATH_CAP * 3,
                L"cmd.exe /u /c \"\"%ls\" >nul && set > \"%ls\"\"",
                g_vcvars, g_vsenv_path) < 0) {
        return -1;
    }
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    memset(&pi, 0, sizeof(pi));
    if(!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                       NULL, g_build_dir, &si, &pi)) {
        return -1;
    }
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, 60 * 1000);
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    return code == 0 ? 0 : -1;
}

static int env_cmp(const void *a, const void *b)
{
    return _wcsicmp(*(const wchar_t *const *)a, *(const wchar_t *const *)b);
}

/* Batch files are read in the OEM code page, so anything outside printable
 * ASCII could be mangled. Writing it anyway would hand cmd a corrupt PATH;
 * skippable values are dropped, toolchain-critical ones abort the fast path. */
static int is_ascii(const wchar_t *s)
{
    for(; *s; ++s) {
        if(*s < 0x20 || *s > 0x7e) return 0;
    }
    return 1;
}

/* `set "K=V"` with % doubled, so cmd cannot expand anything inside a value. */
static int put_raw(FILE *f, const wchar_t *s)
{
    for(; *s; ++s) fputc((int)*s, f);
    return 0;
}

static int put_ascii(FILE *f, const wchar_t *s)
{
    if(!is_ascii(s)) return -1;
    return put_raw(f, s);
}

/* `set "K=V"` with % doubled, so cmd cannot expand anything inside a value.
 * Values containing double quotes are skipped so batch syntax stays valid. */
static int put_assign(FILE *f, const wchar_t *pair)
{
    const wchar_t *p;

    if(!is_ascii(pair) || wcschr(pair, L'"') != NULL) return -1;
    fputs("set \"", f);
    for(p = pair; *p; ++p) {
        if(*p == L'%') fputc('%', f);   /* keep cmd from expanding a value */
        fputc((int)*p, f);
    }
    fputs("\"\r\n", f);
    return 0;
}

static int write_fast_cmd(void)
{
    FILE *in, *out;
    long bytes;
    unsigned char *raw;
    wchar_t *text, *cursor;
    wchar_t **items;
    int count = 0, cap = 0, i, status = 0;

    if(!g_vsenv_path[0] || !g_fast_cmd_path[0] || !g_cmake[0]) return -1;

    in = _wfopen(g_vsenv_path, L"rb");
    if(!in) return -1;
    fseek(in, 0, SEEK_END);
    bytes = ftell(in);
    fseek(in, 0, SEEK_SET);
    if(bytes <= 4 || bytes > 4 * 1024 * 1024) { fclose(in); return -1; }
    raw = (unsigned char *)malloc((size_t)bytes);
    if(!raw) { fclose(in); return -1; }
    if(fread(raw, 1, (size_t)bytes, in) != (size_t)bytes) {
        free(raw);
        fclose(in);
        return -1;
    }
    fclose(in);

    {
        size_t off = (bytes >= 2 && raw[0] == 0xFF && raw[1] == 0xFE) ? 2 : 0;
        size_t len = ((size_t)bytes - off) / 2;
        text = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
        if(!text) { free(raw); return -1; }
        memcpy(text, raw + off, len * sizeof(wchar_t));
        text[len] = 0;
    }
    free(raw);

    items = (wchar_t **)malloc(256 * sizeof(*items));
    if(!items) { free(text); return -1; }
    cap = 256;
    cursor = text;
    while(*cursor) {
        wchar_t *nl = wcschr(cursor, L'\n');
        size_t len;
        if(nl) *nl = 0;
        len = wcslen(cursor);
        while(len && cursor[len - 1] == L'\r') cursor[--len] = 0;
        if(len && cursor[0] != L'=') {
            int skip = 0;
            const wchar_t *eq = wcschr(cursor, L'=');
            if(eq) {
                size_t name = (size_t)(eq - cursor);
                /* the per-build temp dir is ours, not vcvars's */
                if(name == 3 && !_wcsnicmp(cursor, L"TMP", 3)) skip = 1;
                if(name == 4 && !_wcsnicmp(cursor, L"TEMP", 4)) skip = 1;
            }
            if(!skip) {
                if(count == cap) {
                    wchar_t **grown = (wchar_t **)realloc(items, (size_t)(cap * 2) * sizeof(*items));
                    if(!grown) { status = -1; break; }
                    items = grown;
                    cap *= 2;
                }
                items[count++] = cursor;
            }
        }
        if(!nl) break;
        cursor = nl + 1;
    }

    out = status == 0 ? _wfopen(g_fast_cmd_path, L"wb") : NULL;
    if(!out) {
        free(items);
        free(text);
        return -1;
    }

    qsort(items, (size_t)count, sizeof(*items), env_cmp);
    fputs("@echo off\r\nsetlocal\r\n", out);

    {
        wchar_t tmpdir[PATH_CAP + 8];
        if(status == 0 && join_path(tmpdir, g_build_dir, L"tmp") == 0) {
            CreateDirectoryW(tmpdir, NULL);
            if(put_ascii(out, L"set \"TMP=") != 0 || put_ascii(out, tmpdir) != 0) status = -1;
            else fputs("\"\r\n", out);
            if(status == 0) {
                if(put_ascii(out, L"set \"TEMP=") != 0 || put_ascii(out, tmpdir) != 0) status = -1;
                else fputs("\"\r\n", out);
            }
        }
    }

    for(i = 0; i < count && status == 0; ++i) {
        if(!is_ascii(items[i]) || wcschr(items[i], L'"') != NULL) {
            /* e.g. some IDE's VM_OPTIONS pointing into a non-ASCII folder or
             * carrying quotes. Harmless to skip, except PATH/INCLUDE/LIB. */
            const wchar_t *eq = wcschr(items[i], L'=');
            size_t name = eq ? (size_t)(eq - items[i]) : 0;
            int critical = (name == 4 && !_wcsnicmp(items[i], L"PATH", 4))
                        || (name == 7 && !_wcsnicmp(items[i], L"INCLUDE", 7))
                        || (name == 7 && !_wcsnicmp(items[i], L"LIBPATH", 7))
                        || (name == 3 && !_wcsnicmp(items[i], L"LIB", 3));
            if(critical) status = -1;
            continue;
        }
        if(put_assign(out, items[i]) != 0) status = -1;
    }

    if(status == 0) {
        fputs("\"", out);
        if(put_ascii(out, g_cmake) != 0) status = -1;
    }
    if(status == 0) {
        fputs("\" --build \"", out);
        if(put_ascii(out, g_build_dir) != 0) status = -1;
    }
    if(status == 0) {
        fputs("\" --target ui\r\n", out);
    }
    if(status == 0) fputs("exit /b %ERRORLEVEL%\r\n", out);
    fclose(out);

    if(status == 0) {
        g_env_ready = 1;
    }
    else {
        DeleteFileW(g_fast_cmd_path);
    }
    free(items);
    free(text);
    return status;
}

static int ensure_vsenv(void)
{
    WIN32_FILE_ATTRIBUTE_DATA va, vb;
    int stale = 1;

    if(g_env_ready) return 0;
    if(!g_vcvars[0] || !g_vsenv_path[0]) return -1;
    if(g_env_proc) return -1;   /* capture still running; use the slow path */
    if(GetFileAttributesExW(g_vsenv_path, GetFileExInfoStandard, &va) &&
       GetFileAttributesExW(g_vcvars, GetFileExInfoStandard, &vb)) {
        stale = CompareFileTime(&va.ftLastWriteTime, &vb.ftLastWriteTime) < 0;
    }
    if(stale && capture_vsenv() != 0) return -1;
    return write_fast_cmd();
}

static void start_env_capture(void)
{
    wchar_t cmd[PATH_CAP * 3];
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;

    if(!g_cmake[0] || !g_vcvars[0] || !g_vsenv_path[0]) return;
    if(swprintf(cmd, PATH_CAP * 3,
                L"cmd.exe /u /c \"\"%ls\" >nul && set > \"%ls\"\"",
                g_vcvars, g_vsenv_path) < 0) {
        return;
    }
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    memset(&pi, 0, sizeof(pi));
    if(!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                       NULL, g_build_dir, &si, &pi)) {
        return;
    }
    CloseHandle(pi.hThread);
    g_env_proc = pi.hProcess;
    g_env_pid = pi.dwProcessId;
}

static void poll_env_capture(void)
{
    DWORD code = 1;

    if(!g_env_proc) return;
    if(WaitForSingleObject(g_env_proc, 0) != WAIT_OBJECT_0) return;
    GetExitCodeProcess(g_env_proc, &code);
    CloseHandle(g_env_proc);
    g_env_proc = NULL;
    g_env_pid = 0;
    if(code == 0 && write_fast_cmd() == 0) {
        printf("[host] build environment cached - later rebuilds skip vcvars\n");
    }
}

/* Stop a background cmd.exe and everything it started (cmake -> ninja -> cl,
 * not to mention the vcvars probe). Closing the window must never leave those
 * writing into the build directory while the lock is being released: a
 * concurrent cmake/ninja is exactly what corrupts .ninja_deps/CMakeCache.txt.
 * taskkill /T walks the child tree; TerminateProcess is the fallback when
 * taskkill is unavailable or refuses. The caller owns the handle. */
static void stop_process_tree(HANDLE proc, DWORD pid, DWORD wait_ms)
{
    wchar_t cmd[PATH_CAP + 64];
    wchar_t exe[PATH_CAP];
    wchar_t sys[PATH_CAP];
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    UINT sys_len;

    if(!proc) return;
    if(WaitForSingleObject(proc, 0) == WAIT_OBJECT_0) return;

    /* Absolute path: never let a taskkill.exe planted in the build directory
     * be picked up by CreateProcess's search order. */
    sys_len = GetSystemDirectoryW(sys, PATH_CAP);
    if(pid != 0 && sys_len > 0 && sys_len < PATH_CAP
       && join_path(exe, sys, L"taskkill.exe") == 0
       && swprintf(cmd, PATH_CAP + 64, L"\"%ls\" /T /F /PID %lu",
                   exe, (unsigned long)pid) > 0) {
        memset(&si, 0, sizeof(si));
        si.cb = sizeof(si);
        memset(&pi, 0, sizeof(pi));
        if(CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                          NULL, NULL, &si, &pi)) {
            CloseHandle(pi.hThread);
            WaitForSingleObject(pi.hProcess, wait_ms);
            CloseHandle(pi.hProcess);
        }
    }
    if(WaitForSingleObject(proc, wait_ms) != WAIT_OBJECT_0) {
        TerminateProcess(proc, 1);
        WaitForSingleObject(proc, wait_ms);
    }
}

static void usage(void)
{
    fprintf(stderr,
            "usage: preview.exe --dll <ui.dll> --build-cmd <build.cmd>\n"
            "                   [--project <root>] [--ui-dir <dir>] [--build-dir <dir>]\n"
            "                   [--fast-build <build-ui.cmd>] [--cmake <exe>] [--vcvars <bat>]\n"
            "                   [--width <n>] [--height <n>] [--topmost] [--round] [--page <name>]\n"
            "                   [--mock-file <json>] [--sim-trace <json> | --sim-live]\n"
            "                   [--sim-duration <0..600000>] [--tick-ms <1..33>]\n"
            "                   [--sim-speed <0.25..10>] [--sim-loop] [--watch <path>]...\n");
}

/* ---- fingerprint ----------------------------------------------------- */
/* FNV-1a over the relevant files' paths, mtimes and sizes. A recursive
 * walk is required because the UI may live in nested directories. */
static void fp_add(unsigned long long *h, const void *data, size_t n)
{
    const unsigned char *p = (const unsigned char *)data;
    size_t i;
    for(i = 0; i < n; ++i) {
        *h ^= p[i];
        *h *= 1099511628211ULL;
    }
}

static void fp_add_text(unsigned long long *h, const wchar_t *text)
{
    fp_add(h, text, wcslen(text) * sizeof(wchar_t));
}

static void fp_add_stat(unsigned long long *h, const wchar_t *path)
{
    WIN32_FILE_ATTRIBUTE_DATA fa;
    fp_add_text(h, path);
    if(GetFileAttributesExW(path, GetFileExInfoStandard, &fa)) {
        fp_add(h, &fa.ftLastWriteTime, sizeof(FILETIME));
        fp_add(h, &fa.nFileSizeHigh, sizeof(DWORD));
        fp_add(h, &fa.nFileSizeLow, sizeof(DWORD));
    }
    else {
        unsigned char missing = 0;
        fp_add(h, &missing, 1);
    }
}

static void fp_walk(unsigned long long *h, const wchar_t *dir)
{
    wchar_t pattern[PATH_CAP];
    WIN32_FIND_DATAW fd;
    HANDLE found;

    if(swprintf(pattern, PATH_CAP, L"%ls\\*", dir) < 0) return;
    found = FindFirstFileW(pattern, &fd);
    if(found == INVALID_HANDLE_VALUE) return;

    do {
        wchar_t full[PATH_CAP];
        const wchar_t *ext;
        if(!wcscmp(fd.cFileName, L".") || !wcscmp(fd.cFileName, L"..")) continue;
        if(join_path(full, dir, fd.cFileName) != 0) continue;

        if(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            if(!(fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) fp_walk(h, full);
            continue;
        }

        ext = wcsrchr(fd.cFileName, L'.');
        if(!ext || (_wcsicmp(ext, L".c") != 0 && _wcsicmp(ext, L".h") != 0)) continue;

        fp_add_text(h, full);
        fp_add(h, &fd.ftLastWriteTime, sizeof(FILETIME));
        fp_add(h, &fd.nFileSizeHigh, sizeof(DWORD));
        fp_add(h, &fd.nFileSizeLow, sizeof(DWORD));
    } while(FindNextFileW(found, &fd));
    FindClose(found);
}

static void src_fingerprint(char *out, size_t n)
{
    unsigned long long h = 1469598103934665603ULL;
    int i;

    if(g_ui_dir[0]) {
        fp_add_text(&h, L"ui");
        fp_walk(&h, g_ui_dir);
    }
    if(g_project[0]) {
        wchar_t p[PATH_CAP];
        if(join_path(p, g_project, L"lvglui.json") == 0) fp_add_stat(&h, p);
        if(join_path(p, g_project, L"sdkconfig") == 0) fp_add_stat(&h, p);
    }
    for(i = 0; i < g_watch_count; ++i) {
        DWORD attr = GetFileAttributesW(g_watch[i]);
        fp_add_text(&h, g_watch[i]);
        if(attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) {
            fp_walk(&h, g_watch[i]);
        }
        else {
            fp_add_stat(&h, g_watch[i]);
        }
    }
    if(n) snprintf(out, n, "%016llx", h);
}

static unsigned long long dll_stamp(void)
{
    WIN32_FILE_ATTRIBUTE_DATA fa;
    if(!GetFileAttributesExW(g_dll_src, GetFileExInfoStandard, &fa)) return 0;
    return ((unsigned long long)fa.ftLastWriteTime.dwHighDateTime << 32)
           | fa.ftLastWriteTime.dwLowDateTime;
}

static unsigned long long mock_stamp(void)
{
    unsigned long long h = 1469598103934665603ULL;
    if(!g_mock_file[0]) return 0;
    fp_add_stat(&h, g_mock_file);
    return h;
}

static unsigned long long sim_stamp(void)
{
    unsigned long long h = 1469598103934665603ULL;
    if(!g_sim_trace[0]) return 0;
    fp_add_stat(&h, g_sim_trace);
    return h;
}

static void format_sim_suffix(wchar_t *out, size_t cap)
{
    wchar_t spd[24];
    const wchar_t *state;
    double cur_s;
    double dur_s;
    double rounded;

    if(!out || cap == 0) return;
    out[0] = 0;
    if(!g_sim_active) return;

    if(g_sim_live && g_sim_error) {
        swprintf(out, cap, L" \u00b7 LVGLUI \u00b7 LIVE SIM ERR \u00b7 Ctrl+R RETRY");
        return;
    }

    cur_s = (double)g_sim_vt_ms / 1000.0;
    dur_s = (double)g_sim_duration_ms / 1000.0;
    rounded = floor(g_sim_speed + 0.5);
    if(fabs(g_sim_speed - rounded) < 0.001) {
        swprintf(spd, 24, L"%.0f", rounded);
    }
    else {
        swprintf(spd, 24, L"%.2g", g_sim_speed);
    }
    if(g_sim_done) state = L"DONE";
    else if(g_sim_paused) state = L"PAUSED";
    else state = L"PLAY";

    swprintf(out, cap, L" \u00b7 SIM %.1f/%.1fs \u00b7 %lsx \u00b7 %ls%ls",
             cur_s, dur_s, spd, state, g_sim_loop ? L" \u00b7 LOOP" : L"");
}

/* ---- title ----------------------------------------------------------- */
static void set_title(const wchar_t *state)
{
    wchar_t title[512];
    wchar_t page[96] = L"";
    wchar_t sim_buf[128] = L"";
    wchar_t label[64];
    if(state) {
        lstrcpynW(g_title_state, state, 128);
    }
    if(g_page_total > 1) {
        if(g_page_index >= 0) {
            swprintf(page, 96, L" \u00b7 %d/%d", g_page_index + 1, g_page_total);
        }
        else {
            swprintf(page, 96, L" \u00b7 %dp", g_page_total);
        }
    }
    if(g_sim_active && wcsncmp(g_title_state, L"building", 8) != 0) {
        format_sim_suffix(sim_buf, sizeof(sim_buf) / sizeof(sim_buf[0]));
    }
    if(wcsncmp(g_title_state, L"building", 8) == 0) {
        if(g_page_total > 1) {
            swprintf(title, 512, L"%ls%ls%ls",
                     g_title_state, page, g_topmost ? L" [top]" : L"");
        }
        else {
            swprintf(title, 512, L"%ls \u00b7 %dx%d%ls",
                     g_title_state, g_w, g_h, g_topmost ? L" [top]" : L"");
        }
    }
    else {
        label[0] = 0;
        if(g_page_total > 1 && g_page_index >= 0 && g_page_name[0]) {
            utf8_to_wide(g_page_name, label, 64);
        }
        swprintf(title, 512, L"%ls%ls \u00b7 %dx%d%ls%ls%ls%ls",
                 g_title_state, page, g_w, g_h,
                 label[0] ? L" \u00b7 " : L"", label,
                 sim_buf,
                 g_topmost ? L" [top]" : L"");
    }
    if(g_hwnd) SetWindowTextW(g_hwnd, title);
}

static void update_sim_title(int force)
{
    ULONGLONG now;
    if(!g_sim_active) return;
    now = GetTickCount64();
    if(!force && now - g_sim_last_title_ms < SIM_TITLE_MS) return;
    g_sim_last_title_ms = now;
    set_title(NULL);
}

/* ---- always-on-top --------------------------------------------------- */
static void apply_topmost(void)
{
    if(!g_hwnd) return;
    SetWindowPos(g_hwnd, g_topmost ? HWND_TOPMOST : HWND_NOTOPMOST,
                 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    set_title(NULL);
}

/* ---- page navigation -------------------------------------------------- */
/* The CLI spawns preview.exe with stdio ignored, so the heap line would only
   be visible when the binary is started by hand. Keep a copy next to the build
   artifacts as well - it is the same LVGL pool the firmware uses. */
static void log_memory(void)
{
    char membuf[192];
    if(!p_mem || p_mem(membuf, (int)sizeof(membuf)) != 0) return;

    printf("[host] %s\n", membuf);
    fflush(stdout);

    if(g_build_dir[0]) {
        wchar_t path[PATH_CAP];
        if(swprintf(path, PATH_CAP, L"%ls\\preview-mem.log", g_build_dir) > 0) {
            FILE * f = _wfopen(path, L"a");
            if(f) {
                SYSTEMTIME st;
                GetLocalTime(&st);
                fprintf(f, "%04d-%02d-%02d %02d:%02d:%02d %s\n",
                        st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, membuf);
                fclose(f);
            }
        }
    }
}

static void release_pointer(void);
static void release_inputs(void);

static void goto_page(int index)
{
    const char *name;
    if(!p_goto_page || g_page_total <= 0) return;
    if(index < 0 || index >= g_page_total) return;
    release_pointer();
    release_inputs();
    if(p_goto_page(index) != 0) return;
    log_memory();

    g_page_index = index;
    name = p_page_name ? p_page_name(index) : NULL;
    if(name && name[0]) snprintf(g_page_name, sizeof(g_page_name), "%s", name);
    else g_page_name[0] = 0;

    InvalidateRect(g_hwnd, NULL, FALSE);
    set_title(NULL);
}

static void step_page(int delta)
{
    int next;
    if(g_page_total <= 1) return;
    if(g_page_index < 0) next = delta > 0 ? 0 : g_page_total - 1;
    else next = (g_page_index + delta + g_page_total) % g_page_total;
    goto_page(next);
}

/* ---- pointer & window drag helpers ----------------------------------- */
static void release_pointer(void)
{
    if(!g_ptr_down) return;
    g_ptr_down = 0;
    g_ptr_dirty = 0;
    if(p_pointer) p_pointer(g_ptr_last_x, g_ptr_last_y, 0);
    if(g_hwnd && GetCapture() == g_hwnd) ReleaseCapture();
    if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
}

static void release_inputs(void)
{
    if(g_key_down) {
        uint32_t k = g_key_down;
        g_key_down = 0;
        g_key_vk = 0;
        if(p_key) p_key(k, 0);
    }
    if(g_enc_down) {
        g_enc_down = 0;
        if(p_encoder) p_encoder(0, 0);
        if(g_hwnd && GetCapture() == g_hwnd) ReleaseCapture();
    }
}

static uint32_t map_preview_key(WPARAM wp, int alt_down, int shift_down)
{
    if(alt_down) {
        switch(wp) {
            case VK_UP:    return UI_KEY_UP;
            case VK_DOWN:  return UI_KEY_DOWN;
            case VK_LEFT:  return UI_KEY_LEFT;
            case VK_RIGHT: return UI_KEY_RIGHT;
            default:       return 0;
        }
    }
    switch(wp) {
        case VK_RETURN: return UI_KEY_ENTER;
        case VK_TAB:    return shift_down ? UI_KEY_PREV : UI_KEY_NEXT;
        case VK_BACK:   return UI_KEY_BACKSPACE;
        case VK_DELETE: return UI_KEY_DEL;
        default:        return 0;
    }
}

static void refresh_now(HWND hwnd)
{
    if(p_tick) p_tick(0);
    if(hwnd) InvalidateRect(hwnd, NULL, FALSE);
}

static void start_window_drag(HWND hwnd)
{
    RECT wr;
    if(g_ptr_down || g_enc_down || g_win_dragging) return;
    if(!GetWindowRect(hwnd, &wr)) return;
    if(!GetCursorPos(&g_win_drag_start)) return;
    g_win_origin.x = wr.left;
    g_win_origin.y = wr.top;
    g_win_dragging = 1;
    SetCapture(hwnd);
}

static void update_window_drag(HWND hwnd)
{
    POINT cur;
    if(!g_win_dragging || !GetCursorPos(&cur)) return;
    SetWindowPos(hwnd, NULL,
                 g_win_origin.x + (cur.x - g_win_drag_start.x),
                 g_win_origin.y + (cur.y - g_win_drag_start.y),
                 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
}

static void end_window_drag(void)
{
    if(!g_win_dragging) return;
    g_win_dragging = 0;
    if(g_hwnd && GetCapture() == g_hwnd) ReleaseCapture();
    save_window_pos();
}

/* ---- live bidirectional stdin reader thread & JSON framing ----------- */
static void live_send_raw(const char *json)
{
    if(!g_sim_live || !json) return;
    fputs("\n" LIVE_REQ_PREFIX, stdout);
    fputs(json, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static int live_ready_to_run(void)
{
    return (g_live_thread != NULL && p_sim_apply_live_json != NULL && p_mock_emit_drain_json != NULL) ? 1 : 0;
}

static void live_inbox_clear_locked(void)
{
    for(size_t i = 0u; i < g_live_inbox_count; ++i) {
        size_t idx = (g_live_inbox_head + i) % LIVE_INBOX_CAP;
        free(g_live_inbox[idx]);
        g_live_inbox[idx] = NULL;
    }
    g_live_inbox_head = 0u;
    g_live_inbox_tail = 0u;
    g_live_inbox_count = 0u;
}

static char *live_inbox_pop_locked(void)
{
    if(g_live_inbox_count == 0u) return NULL;
    char *line = g_live_inbox[g_live_inbox_head];
    g_live_inbox[g_live_inbox_head] = NULL;
    g_live_inbox_head = (g_live_inbox_head + 1u) % LIVE_INBOX_CAP;
    g_live_inbox_count--;
    return line;
}

static void live_next_gen(void)
{
    g_live_gen++;
    if(g_live_gen == 0u) g_live_gen = 1u;
}

static void live_send_ready(void)
{
    char req[64];
    live_next_gen();
    g_live_await_init = 1;
    g_live_in_flight = 1;
    g_sim_error = 0;
    g_sim_done = 0;
    g_sim_vt_ms = 0u;
    g_sim_accum_ms = 0.0;
    snprintf(req, sizeof(req), "{\"req\":\"ready\",\"gen\":%u}", (unsigned)g_live_gen);
    live_send_raw(req);
}

static void live_send_restart(void)
{
    char req[64];
    live_next_gen();
    g_live_await_init = 1;
    g_live_in_flight = 1;
    g_sim_error = 0;
    g_sim_done = 0;
    g_sim_vt_ms = 0u;
    g_sim_accum_ms = 0.0;
    g_sim_last_wall = GetTickCount64();
    if(g_live_cs_init) {
        EnterCriticalSection(&g_live_cs);
        live_inbox_clear_locked();
        g_live_has_reader_err = 0;
        g_live_reader_err[0] = '\0';
        LeaveCriticalSection(&g_live_cs);
    }
    snprintf(req, sizeof(req), "{\"req\":\"restart\",\"gen\":%u}", (unsigned)g_live_gen);
    live_send_raw(req);
    if(g_hwnd) set_title(L"restarting sim...");
}

static void live_send_step(uint32_t target_ms, uint32_t dt_ms)
{
    const char *events_json = "[]";
    size_t ev_count = 0u;
    size_t ev_dropped = 0u;
    if(g_live_emit_buf && p_mock_emit_drain_json) {
        int rc = p_mock_emit_drain_json(g_live_emit_buf, LIVE_EMIT_BUF_CAP, &ev_count, &ev_dropped);
        if(rc == 0 || rc == -2) {
            events_json = g_live_emit_buf;
        }
    }
    fprintf(stdout, "\n" LIVE_REQ_PREFIX "{\"req\":\"step\",\"gen\":%u,\"t\":%u,\"dt\":%u,\"events\":%s}\n",
            (unsigned)g_live_gen, (unsigned)target_ms, (unsigned)dt_ms, events_json);
    fflush(stdout);
    g_live_in_flight = 1;
}

static void live_publish_line(const char *line, size_t len)
{
    char *copy = (char *)malloc(len + 1u);
    if(!copy) return;
    if(len > 0u) memcpy(copy, line, len);
    copy[len] = '\0';
    EnterCriticalSection(&g_live_cs);
    if(g_live_inbox_count >= LIVE_INBOX_CAP) {
        free(g_live_inbox[g_live_inbox_head]);
        g_live_inbox[g_live_inbox_head] = NULL;
        g_live_inbox_head = (g_live_inbox_head + 1u) % LIVE_INBOX_CAP;
        g_live_inbox_count--;
    }
    g_live_inbox[g_live_inbox_tail] = copy;
    g_live_inbox_tail = (g_live_inbox_tail + 1u) % LIVE_INBOX_CAP;
    g_live_inbox_count++;
    LeaveCriticalSection(&g_live_cs);
}

static DWORD WINAPI live_reader_thread(LPVOID param)
{
    HANDLE h_in = GetStdHandle(STD_INPUT_HANDLE);
    char chunk[4096];
    size_t cap = 4096u;
    size_t len = 0u;
    int discarding = 0;
    char *line = (char *)malloc(cap);
    (void)param;

    if(!line || h_in == INVALID_HANDLE_VALUE || h_in == NULL) {
        free(line);
        EnterCriticalSection(&g_live_cs);
        g_live_eof = 1;
        LeaveCriticalSection(&g_live_cs);
        return 0;
    }

    for(;;) {
        DWORD nread = 0;
        if(InterlockedCompareExchange(&g_live_stopping, 0, 0) != 0) break;
        if(!ReadFile(h_in, chunk, (DWORD)sizeof(chunk), &nread, NULL) || nread == 0) {
            break;
        }
        for(DWORD i = 0; i < nread; ++i) {
            char c = chunk[i];
            if(c == '\n') {
                if(discarding) {
                    discarding = 0;
                    len = 0u;
                    continue;
                }
                while(len > 0u && line[len - 1u] == '\r') len--;
                if(len > 0u) {
                    live_publish_line(line, len);
                }
                len = 0u;
                continue;
            }
            if(discarding) continue;
            if(len + 1u >= cap) {
                if(cap >= LIVE_MAX_LINE_BYTES) {
                    discarding = 1;
                    len = 0u;
                    EnterCriticalSection(&g_live_cs);
                    g_live_has_reader_err = 1;
                    snprintf(g_live_reader_err, sizeof(g_live_reader_err),
                             "live bridge response exceeds %u bytes", LIVE_MAX_LINE_BYTES);
                    LeaveCriticalSection(&g_live_cs);
                    continue;
                }
                size_t next_cap = cap * 2u;
                if(next_cap > LIVE_MAX_LINE_BYTES) next_cap = LIVE_MAX_LINE_BYTES;
                char *grown = (char *)realloc(line, next_cap);
                if(!grown) {
                    discarding = 1;
                    len = 0u;
                    EnterCriticalSection(&g_live_cs);
                    g_live_has_reader_err = 1;
                    snprintf(g_live_reader_err, sizeof(g_live_reader_err),
                             "out of memory reading live bridge line");
                    LeaveCriticalSection(&g_live_cs);
                    continue;
                }
                line = grown;
                cap = next_cap;
            }
            line[len++] = c;
        }
    }

    if(!discarding && len > 0u && InterlockedCompareExchange(&g_live_stopping, 0, 0) == 0) {
        while(len > 0u && line[len - 1u] == '\r') len--;
        if(len > 0u) live_publish_line(line, len);
    }

    free(line);
    EnterCriticalSection(&g_live_cs);
    g_live_eof = 1;
    LeaveCriticalSection(&g_live_cs);
    return 0;
}

static int start_live_reader(void)
{
    if(!g_sim_live) return 0;
    if(!g_live_cs_init) {
        InitializeCriticalSection(&g_live_cs);
        g_live_cs_init = 1;
    }
    if(!g_live_emit_buf) {
        g_live_emit_buf = (char *)malloc(LIVE_EMIT_BUF_CAP);
        if(!g_live_emit_buf) return -1;
    }
    g_live_eof = 0;
    g_live_eof_handled = 0;
    InterlockedExchange(&g_live_stopping, 0);
    g_live_thread = CreateThread(NULL, 0, live_reader_thread, NULL, 0, NULL);
    return g_live_thread ? 0 : -1;
}

static void stop_live_reader(void)
{
    int thread_exited = 1;
    if(g_live_thread) {
        typedef BOOL (WINAPI *cancel_sync_fn)(HANDLE);
        HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
        cancel_sync_fn p_cancel = k32
            ? (cancel_sync_fn)GetProcAddress(k32, "CancelSynchronousIo")
            : NULL;
        InterlockedExchange(&g_live_stopping, 1);
        /* Close stdout first so the bridge sees EOF and closes our stdin pipe. */
        fflush(stdout);
        fclose(stdout);
        thread_exited = 0;
        for(int attempt = 0; attempt < 10; ++attempt) {
            if(p_cancel) p_cancel(g_live_thread);
            DWORD wr = WaitForSingleObject(g_live_thread, 50);
            if(wr == WAIT_OBJECT_0) {
                thread_exited = 1;
                break;
            }
        }
        CloseHandle(g_live_thread);
        g_live_thread = NULL;
    }
    /* Only destroy the critical section and shared buffers after confirming
     * the reader thread has exited; otherwise let process exit reclaim them
     * to avoid EnterCriticalSection UAF. */
    if(thread_exited) {
        if(g_live_cs_init) {
            EnterCriticalSection(&g_live_cs);
            live_inbox_clear_locked();
            LeaveCriticalSection(&g_live_cs);
            DeleteCriticalSection(&g_live_cs);
            g_live_cs_init = 0;
        }
        free(g_live_emit_buf);
        g_live_emit_buf = NULL;
    }
}

/* Minimal JSON envelope parser for bridge commands:
 *   {"cmd":"init","durationMs":5000,"set":{...},"push":[...]}
 *   {"cmd":"step","t":200,"done":false,"set":{...},"push":[...]}
 *   {"cmd":"sim_error","message":"..."}
 */
typedef struct {
    char cmd[24];
    int has_gen;
    uint32_t gen;
    int has_duration;
    uint32_t duration_ms;
    int has_t;
    uint32_t t_ms;
    int done;
    char message[256];
} live_cmd_t;

static void live_skip_ws(const char **pp)
{
    const char *p = *pp;
    while(*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    *pp = p;
}

static int live_parse_str(const char **pp, char *out, size_t cap)
{
    const char *p = *pp;
    size_t n = 0u;
    if(*p != '"' || cap == 0u) return -1;
    p++;
    while(*p != '\0' && *p != '"') {
        char c = *p++;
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
                case 'u':
                    if(!p[0] || !p[1] || !p[2] || !p[3]) return -1;
                    p += 4;
                    c = '?';
                    break;
                default:
                    return -1;
            }
        }
        if(n + 1u < cap) out[n++] = c;
    }
    if(*p != '"') return -1;
    out[n] = '\0';
    *pp = p + 1;
    return 0;
}

static int live_parse_u32(const char **pp, uint32_t *out)
{
    const char *p = *pp;
    unsigned long long v = 0ULL;
    if(*p < '0' || *p > '9') return -1;
    while(*p >= '0' && *p <= '9') {
        v = v * 10ULL + (unsigned long long)(*p - '0');
        if(v > 0xFFFFFFFFULL) return -1;
        p++;
    }
    *out = (uint32_t)v;
    *pp = p;
    return 0;
}

static int live_parse_bool(const char **pp, int *out)
{
    const char *p = *pp;
    if(strncmp(p, "true", 4) == 0) { *out = 1; *pp = p + 4; return 0; }
    if(strncmp(p, "false", 5) == 0) { *out = 0; *pp = p + 5; return 0; }
    return -1;
}

static int live_skip_json_value(const char **pp)
{
    const char *p = *pp;
    live_skip_ws(&p);
    if(*p == '"') {
        p++;
        while(*p != '\0' && *p != '"') {
            if(*p == '\\') {
                p++;
                if(*p == '\0') return -1;
            }
            p++;
        }
        if(*p != '"') return -1;
        *pp = p + 1;
        return 0;
    }
    if(*p == '{' || *p == '[') {
        int depth = 0;
        do {
            if(*p == '"') {
                if(live_skip_json_value(&p) != 0) return -1;
                continue;
            }
            if(*p == '{' || *p == '[') depth++;
            else if(*p == '}' || *p == ']') depth--;
            if(*p == '\0') return -1;
            p++;
        } while(depth > 0);
        *pp = p;
        return 0;
    }
    while(*p != '\0' && *p != ',' && *p != '}' && *p != ']'
          && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') {
        p++;
    }
    if(p == *pp) return -1;
    *pp = p;
    return 0;
}

static int live_parse_cmd(const char *line, live_cmd_t *out, char **out_payload)
{
    const char *p = line;
    const char *set_start = NULL, *set_end = NULL;
    const char *push_start = NULL, *push_end = NULL;
    memset(out, 0, sizeof(*out));
    *out_payload = NULL;
    live_skip_ws(&p);
    if(*p != '{') return -1;
    p++;
    live_skip_ws(&p);
    if(*p == '}') return -1;

    for(;;) {
        char key[32];
        if(live_parse_str(&p, key, sizeof(key)) != 0) return -1;
        live_skip_ws(&p);
        if(*p != ':') return -1;
        p++;
        live_skip_ws(&p);
        if(strcmp(key, "cmd") == 0) {
            if(live_parse_str(&p, out->cmd, sizeof(out->cmd)) != 0) return -1;
        }
        else if(strcmp(key, "gen") == 0) {
            if(live_parse_u32(&p, &out->gen) != 0) return -1;
            out->has_gen = 1;
        }
        else if(strcmp(key, "durationMs") == 0) {
            if(live_parse_u32(&p, &out->duration_ms) != 0) return -1;
            out->has_duration = 1;
        }
        else if(strcmp(key, "t") == 0) {
            if(live_parse_u32(&p, &out->t_ms) != 0) return -1;
            out->has_t = 1;
        }
        else if(strcmp(key, "done") == 0) {
            if(live_parse_bool(&p, &out->done) != 0) return -1;
        }
        else if(strcmp(key, "message") == 0) {
            if(live_parse_str(&p, out->message, sizeof(out->message)) != 0) return -1;
        }
        else if(strcmp(key, "set") == 0) {
            set_start = p;
            if(live_skip_json_value(&p) != 0) return -1;
            set_end = p;
        }
        else if(strcmp(key, "push") == 0) {
            push_start = p;
            if(live_skip_json_value(&p) != 0) return -1;
            push_end = p;
        }
        else {
            if(live_skip_json_value(&p) != 0) return -1;
        }
        live_skip_ws(&p);
        if(*p == ',') { p++; live_skip_ws(&p); continue; }
        if(*p == '}') { p++; break; }
        return -1;
    }

    size_t set_len = (set_start && set_end) ? (size_t)(set_end - set_start) : 0u;
    size_t push_len = (push_start && push_end) ? (size_t)(push_end - push_start) : 0u;
    size_t cap = 32u + set_len + push_len;
    char *payload = (char *)malloc(cap);
    if(!payload) return -1;
    size_t pos = 0u;
    payload[pos++] = '{';
    if(set_len > 0u) {
        memcpy(payload + pos, "\"set\":", 6u);
        pos += 6u;
        memcpy(payload + pos, set_start, set_len);
        pos += set_len;
    }
    if(push_len > 0u) {
        if(set_len > 0u) payload[pos++] = ',';
        memcpy(payload + pos, "\"push\":", 7u);
        pos += 7u;
        memcpy(payload + pos, push_start, push_len);
        pos += push_len;
    }
    payload[pos++] = '}';
    payload[pos] = '\0';
    *out_payload = payload;
    return out->cmd[0] ? 0 : -1;
}

static void live_fallback_attach(void)
{
    if(g_live_attached || !g_dll || !p_attach) return;
    if(g_mock_file_utf8[0] && p_mock_load) {
        (void)p_mock_load(g_mock_file_utf8);
    }
    if(g_page_index >= 0 && p_set_page) p_set_page(g_page_index);
    if(p_attach(g_w, g_h) == 0) {
        g_live_attached = 1;
        if(p_tick) p_tick(0u);
        if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
    }
}

/* ---- DLL lifecycle --------------------------------------------------- */
static void unload_ui(void)
{
    release_pointer();
    release_inputs();
    if(g_dll) {
        if(p_detach && (!g_sim_live || g_live_attached)) p_detach();
        if(p_sim_clear) p_sim_clear();
        if(p_mock_clear) p_mock_clear();
        FreeLibrary(g_dll);
        g_dll = NULL;
        p_attach = NULL; p_tick = NULL; p_pixels = NULL; p_detach = NULL;
        p_page_total = NULL; p_page_name = NULL; p_page_index = NULL;
        p_set_page = NULL; p_goto_page = NULL; p_scroll = NULL; p_pointer = NULL;
        p_key = NULL; p_encoder = NULL;
        p_mem = NULL;
        p_mock_load = NULL; p_mock_clear = NULL; p_mock_emit_drain_json = NULL;
        p_sim_load = NULL; p_sim_clear = NULL; p_sim_reset = NULL;
        p_sim_step_to = NULL; p_sim_get_info = NULL; p_sim_set_tick_ms = NULL;
        p_sim_apply_live_json = NULL;
        g_live_attached = 0;
        g_sim_active = 0;
        g_page_total = 0;
    }
    if(g_live_path[0]) {
        DeleteFileW(g_live_path);
        g_live_path[0] = 0;
    }
}

/* Copy ui.dll to a private ui_live_N.dll, load it and attach. The old DLL is
 * only touched after the new one is fully working; any failure leaves it in
 * place so the window keeps showing the last good UI. */
static int load_ui(void)
{
    wchar_t live[PATH_CAP];
    HMODULE lib;
    int (*attach)(int, int);
    int (*tick)(uint32_t);
    const void *(*pixels)(int *, int *, uint32_t *);
    void (*detach)(void);
    DWORD err;
    int total = 0;
    int initial = 0;
    int requested = -1;

    if(!g_dll_src[0] || !g_build_dir[0]) return -1;
    swprintf(live, PATH_CAP, L"%ls\\ui_live_%u.dll", g_build_dir, ++g_live_seq);

    if(!CopyFileW(g_dll_src, live, FALSE)) {
        err = GetLastError();
        printf("[host] cannot copy %ls (err %lu)\n", g_dll_src, err);
        if(err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION) {
            return -3;
        }
        return -1;
    }

    lib = LoadLibraryW(live);
    if(!lib) {
        err = GetLastError();
        printf("[host] LoadLibrary failed for %ls (err %lu)\n", live, err);
        DeleteFileW(live);
        return -1;
    }

    attach = (int (*)(int, int))            GetProcAddress(lib, "ui_attach");
    tick   = (int (*)(uint32_t))            GetProcAddress(lib, "ui_tick");
    pixels = (const void *(*)(int *, int *, uint32_t *))GetProcAddress(lib, "ui_pixels");
    detach = (void (*)(void))               GetProcAddress(lib, "ui_detach");
    if(!attach || !tick || !pixels || !detach) {
        printf("[host] ui.dll is missing its exports\n");
        FreeLibrary(lib);
        DeleteFileW(live);
        return -1;
    }

    int (*page_total)(void);
    const char *(*page_name)(int);
    int (*page_index_fn)(const char *);
    int (*set_page)(int);
    int (*goto_page_fn)(int);
    int (*scroll)(int, int, int, int);
    int (*pointer)(int, int, int);
    int (*key_fn)(uint32_t, int);
    int (*encoder_fn)(int, int);
    int (*mem)(char *, int);
    int (*mock_load)(const char *);
    void (*mock_clear)(void);
    int (*mock_emit_drain_json)(char *, size_t, size_t *, size_t *);
    int (*sim_load)(const char *);
    void (*sim_clear)(void);
    void (*sim_reset)(void);
    int (*sim_step_to)(uint32_t);
    int (*sim_get_info)(uint32_t *, uint32_t *, uint32_t *, uint32_t *, uint32_t *);
    void (*sim_set_tick_ms)(uint32_t);
    int (*sim_apply_live_json)(const char *);
    int sim_has_exports = 0;
    int sim_init_ok = 1;
    int sim_loaded_here = 0;
    int mock_loaded_here = 0;
    /* The page, input and sim exports are optional: an older ui.dll built
       without them simply omits those features and keeps working without crashing. */
    page_total    = (int (*)(void))               GetProcAddress(lib, "ui_page_total");
    page_name     = (const char *(*)(int))        GetProcAddress(lib, "ui_page_name_at");
    page_index_fn = (int (*)(const char *))       GetProcAddress(lib, "ui_page_index");
    set_page      = (int (*)(int))                GetProcAddress(lib, "ui_set_page");
    goto_page_fn  = (int (*)(int))                GetProcAddress(lib, "ui_goto_page");
    scroll        = (int (*)(int, int, int, int)) GetProcAddress(lib, "ui_wheel");
    pointer       = (int (*)(int, int, int))      GetProcAddress(lib, "ui_pointer_event");
    key_fn        = (int (*)(uint32_t, int))      GetProcAddress(lib, "ui_key_event");
    encoder_fn    = (int (*)(int, int))           GetProcAddress(lib, "ui_encoder_event");
    mem           = (int (*)(char *, int))        GetProcAddress(lib, "ui_mem_info");
    mock_load     = (int (*)(const char *))       GetProcAddress(lib, "ui_mock_load_file");
    mock_clear    = (void (*)(void))              GetProcAddress(lib, "ui_mock_clear");
    mock_emit_drain_json = (int (*)(char *, size_t, size_t *, size_t *))GetProcAddress(lib, "ui_mock_emit_drain_json");
    sim_load      = (int (*)(const char *))       GetProcAddress(lib, "ui_sim_load_file");
    sim_clear     = (void (*)(void))              GetProcAddress(lib, "ui_sim_clear");
    sim_reset     = (void (*)(void))              GetProcAddress(lib, "ui_sim_reset");
    sim_step_to   = (int (*)(uint32_t))           GetProcAddress(lib, "ui_sim_step_to");
    sim_get_info  = (int (*)(uint32_t *, uint32_t *, uint32_t *, uint32_t *, uint32_t *))GetProcAddress(lib, "ui_sim_get_info");
    sim_set_tick_ms = (void (*)(uint32_t))        GetProcAddress(lib, "ui_sim_set_tick_ms");
    sim_apply_live_json = (int (*)(const char *)) GetProcAddress(lib, "ui_sim_apply_live_json");
    sim_has_exports = (sim_load && sim_clear && sim_reset && sim_step_to && sim_get_info) ? 1 : 0;

    /* Resolve the page before attach so the very first screen is the one the
       user asked for; on hot reload the page they are looking at wins. */
    total = page_total ? page_total() : 0;
    initial = (g_dll == NULL);
    requested = -1;
    if(g_page_request[0]) {
        if(total > 0) {
            wchar_t *end = NULL;
            long numeric = wcstol(g_page_request, &end, 10);
            /* Numbers follow the title and the 1-9 keys: page 2 means index 1. */
            if(end && *end == 0 && end != g_page_request) {
                requested = (numeric >= 1 && numeric <= total) ? (int)numeric - 1 : -1;
            }
            else {
                char name[160];
                wide_to_utf8(g_page_request, name, sizeof(name));
                requested = page_index_fn ? page_index_fn(name) : -1;
            }
        }
    }
    else if(g_page_index >= 0 && total > 0) {
        if(g_page_name[0] && page_index_fn) requested = page_index_fn(g_page_name);
        if(requested < 0 && g_page_index < total) requested = g_page_index;
    }

    if(g_page_request[0] && (requested < 0 || requested >= total)) {
        int i;
        printf("[host] unknown page \"%ls\" - this UI has %d page(s)\n",
               g_page_request, total);
        for(i = 0; i < total; ++i) {
            const char *name = page_name ? page_name(i) : NULL;
            printf("  [%d] %s\n", i, name ? name : "?");
        }
        /* A typo on the command line is a hard error; a page that vanished
           during a hot reload falls back to the entry screen instead. */
        if(initial) {
            wchar_t state[128];
            swprintf(state, 128, L"unknown page \"%ls\"", g_page_request);
            for(i = 0; i < total; ++i) {
                const char *pname = page_name ? page_name(i) : NULL;
                if(pname && pname[0]) {
                    wchar_t wide_name[32];
                    utf8_to_wide(pname, wide_name, 32);
                    wcsncat(state, i ? L", " : L": ", 127 - wcslen(state));
                    wcsncat(state, wide_name, 127 - wcslen(state));
                }
            }
            if(total == 0) {
                wcsncat(state, L" - this UI has no pages", 127 - wcslen(state));
            }
            set_title(state);
            FreeLibrary(lib);
            DeleteFileW(live);
            return -2;
        }
        requested = -1;
    }
    if(requested >= 0 && set_page) set_page(requested);

    int mock_init_ok = 1;
    if(g_mock_file_utf8[0] && mock_load) {
        if(mock_load(g_mock_file_utf8) != 0) {
            mock_init_ok = 0;
            fprintf(stderr, "[host] failed to load mock file %ls; will retry\n", g_mock_file);
        }
        else {
            mock_loaded_here = 1;
        }
    }

    if(!g_sim_live && g_sim_trace_utf8[0]) {
        if(!sim_has_exports) {
            fprintf(stderr, "[host] ui.dll does not export ui_sim_*; running without live simulation\n");
            sim_init_ok = 0;
        }
        else if(sim_load(g_sim_trace_utf8) != 0) {
            sim_init_ok = 0;
            fprintf(stderr, "[host] failed to load sim trace %ls; will retry\n", g_sim_trace);
        }
        else {
            sim_loaded_here = 1;
            if(g_sim_tick_override && sim_set_tick_ms) {
                sim_set_tick_ms(g_sim_tick_ms);
            }
            /* Apply t=0 set/push events before attach() sees initial state. */
            (void)sim_step_to(0u);
        }
    }

    if(g_sim_live) {
        /* Delay ui_attach() until bridge delivers t=0 init payload. */
        int live_has_exports = (sim_apply_live_json && mock_emit_drain_json && mock_clear && sim_clear) ? 1 : 0;
        release_pointer();
        release_inputs();
        if(g_dll) {
            if(p_detach && g_live_attached) p_detach();
            if(p_sim_clear) p_sim_clear();
            if(p_mock_clear) p_mock_clear();
            FreeLibrary(g_dll);
        }
        if(g_live_path[0]) DeleteFileW(g_live_path);

        set_wstr(g_live_path, PATH_CAP, live);
        g_dll = lib;
        p_attach = attach;
        p_tick = tick;
        p_pixels = pixels;
        p_detach = detach;
        p_page_total = page_total;
        p_page_name = page_name;
        p_page_index = page_index_fn;
        p_set_page = set_page;
        p_goto_page = goto_page_fn;
        p_scroll = scroll;
        p_pointer = pointer;
        p_key = key_fn;
        p_encoder = encoder_fn;
        p_mem = mem;
        p_mock_load = mock_load;
        p_mock_clear = mock_clear;
        p_mock_emit_drain_json = mock_emit_drain_json;
        p_sim_load = sim_load;
        p_sim_clear = sim_clear;
        p_sim_reset = sim_reset;
        p_sim_step_to = sim_step_to;
        p_sim_get_info = sim_get_info;
        p_sim_set_tick_ms = sim_set_tick_ms;
        p_sim_apply_live_json = sim_apply_live_json;
        g_live_attached = 0;
        g_page_total = total;
        if(requested >= 0) {
            const char *name = page_name ? page_name(requested) : NULL;
            g_page_index = requested;
            if(name && name[0]) snprintf(g_page_name, sizeof(g_page_name), "%s", name);
            else g_page_name[0] = 0;
        }
        else if(total > 0) {
            const char *name = page_name ? page_name(0) : NULL;
            g_page_index = 0;
            if(name && name[0]) snprintf(g_page_name, sizeof(g_page_name), "%s", name);
            else g_page_name[0] = 0;
        }
        else {
            g_page_index = -1;
            g_page_name[0] = 0;
        }
        g_loaded_stamp = dll_stamp();
        if(g_mock_file[0]) {
            g_mock_stamp = mock_stamp();
            g_mock_stamp_valid = 1;
            g_mock_change_pending = 0;
            g_mock_init_failed = mock_init_ok ? 0 : 1;
            g_mock_init_retries = 0;
            if(g_mock_init_failed) {
                g_mock_pending_stamp = g_mock_stamp;
                g_mock_change_tick = GetTickCount();
            }
        }
        g_sim_active = 1;
        g_sim_paused = 0;
        g_sim_done = 0;
        if(!live_has_exports || g_live_thread == NULL) {
            fprintf(stderr, "[host] live sim unavailable (missing exports or reader thread)\n");
            g_sim_error = 1;
            g_live_await_init = 0;
            g_live_in_flight = 0;
            live_fallback_attach();
            set_title(L"ready");
        }
        else if(initial) {
            live_send_ready();
        }
        else {
            live_send_restart();
        }
        InvalidateRect(g_hwnd, NULL, FALSE);
        return 0;
    }

    if(attach(g_w, g_h) != 0) {
        printf("[host] ui_attach failed; keeping the previous UI\n");
        if(sim_loaded_here && sim_clear) sim_clear();
        if(mock_loaded_here && mock_clear) mock_clear();
        FreeLibrary(lib);
        DeleteFileW(live);
        return -1;
    }
    if(sim_loaded_here) {
        tick(0u);
    }

    g_page_total = total;
    if(requested >= 0) {
        const char *name = page_name ? page_name(requested) : NULL;
        g_page_index = requested;
        if(name && name[0]) snprintf(g_page_name, sizeof(g_page_name), "%s", name);
        else g_page_name[0] = 0;
    }
    else if(total > 0) {
        /* 模板工程的入口屏就是第 0 页（ui_start -> ui_page_show(0)）；把它
           当作当前页，第一次按 → 才会去第 1 页，而不是把首页重建一遍。 */
        const char *name = page_name ? page_name(0) : NULL;
        g_page_index = 0;
        if(name && name[0]) snprintf(g_page_name, sizeof(g_page_name), "%s", name);
        else g_page_name[0] = 0;
    }
    else {
        g_page_index = -1;
        g_page_name[0] = 0;
    }

    /* The new engine is up. Release any active pointer/key/encoder press and
       tear the old one down before swapping pointers. */
    release_pointer();
    release_inputs();
    if(g_dll) {
        if(p_detach) p_detach();
        if(p_sim_clear) p_sim_clear();
        if(p_mock_clear) p_mock_clear();
        FreeLibrary(g_dll);
    }
    if(g_live_path[0]) DeleteFileW(g_live_path);

    set_wstr(g_live_path, PATH_CAP, live);
    g_dll = lib;
    p_attach = attach;
    p_tick = tick;
    p_pixels = pixels;
    p_detach = detach;
    p_page_total = page_total;
    p_page_name = page_name;
    p_page_index = page_index_fn;
    p_set_page = set_page;
    p_goto_page = goto_page_fn;
    p_scroll = scroll;
    p_pointer = pointer;
    p_key = key_fn;
    p_encoder = encoder_fn;
    p_mem = mem;
    p_mock_load = mock_load;
    p_mock_clear = mock_clear;
    p_mock_emit_drain_json = mock_emit_drain_json;
    p_sim_load = sim_load;
    p_sim_clear = sim_clear;
    p_sim_reset = sim_reset;
    p_sim_step_to = sim_step_to;
    p_sim_get_info = sim_get_info;
    p_sim_set_tick_ms = sim_set_tick_ms;
    p_sim_apply_live_json = sim_apply_live_json;
    g_live_attached = 1;
    if(g_sim_trace[0]) {
        g_sim_stamp = sim_stamp();
        g_sim_stamp_valid = 1;
        g_sim_change_pending = 0;
        if(sim_loaded_here) {
            uint32_t cur = 0u, dur = 0u, tms = 33u, evs = 0u, drop = 0u;
            g_sim_active = 1;
            g_sim_paused = 0;
            g_sim_done = 0;
            g_sim_vt_ms = 0u;
            g_sim_duration_ms = 0u;
            g_sim_accum_ms = 0.0;
            g_sim_last_wall = GetTickCount64();
            g_sim_last_title_ms = 0ULL;
            g_sim_init_failed = 0;
            g_sim_init_retries = 0;
            if(p_sim_get_info && p_sim_get_info(&cur, &dur, &tms, &evs, &drop) == 0) {
                g_sim_vt_ms = cur;
                g_sim_duration_ms = dur;
                if(!g_sim_tick_override && tms >= 1u && tms <= 33u) {
                    g_sim_tick_ms = tms;
                }
            }
        }
        else {
            g_sim_active = 0;
            if(sim_has_exports && !sim_init_ok) {
                g_sim_init_failed = 1;
                g_sim_init_retries = 0;
                g_sim_pending_stamp = g_sim_stamp;
                g_sim_change_tick = GetTickCount();
            }
            else {
                g_sim_init_failed = 0;
            }
        }
    }
    else {
        g_sim_active = 0;
    }
    log_memory();
    g_loaded_stamp = dll_stamp();
    if(g_mock_file[0]) {
        g_mock_stamp = mock_stamp();
        g_mock_stamp_valid = 1;
        g_mock_change_pending = 0;
        if(mock_init_ok) {
            g_mock_init_failed = 0;
            g_mock_init_retries = 0;
        }
        else {
            /* Keep track of the failed initial load so poll_files performs
               bounded retries (or retries immediately on any file change)
               instead of locking in the failed state as loaded. */
            g_mock_init_failed = 1;
            g_mock_init_retries = 0;
            g_mock_pending_stamp = g_mock_stamp;
            g_mock_change_tick = GetTickCount();
        }
    }
    InvalidateRect(g_hwnd, NULL, FALSE);
    return 0;
}

/* ---- cross-process build lock ---------------------------------------- */
static void build_lock_dir(wchar_t *out, size_t cap)
{
    swprintf(out, cap, L"%ls\\.build-lock", g_build_dir);
}

static int build_lock_owner_pid(void)
{
    wchar_t path[PATH_CAP];
    char buf[256];
    FILE *f;
    char *p;
    size_t n;

    build_lock_dir(path, PATH_CAP);
    if(wcslen(path) + 12 >= PATH_CAP) return 0;
    wcsncat(path, L"\\owner.json", PATH_CAP - wcslen(path));
    f = _wfopen(path, L"rb");
    if(!f) return 0;
    n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = 0;
    p = strstr(buf, "\"pid\"");
    if(!p) return 0;
    p = strchr(p, ':');
    if(!p) return 0;
    return atoi(p + 1);
}

static unsigned long long build_lock_age_ms(void)
{
    WIN32_FILE_ATTRIBUTE_DATA fad;
    FILETIME now;
    ULARGE_INTEGER a, b;

    if(!GetFileAttributesExW(g_build_lock_dir, GetFileExInfoStandard, &fad)) return 0;
    GetSystemTimeAsFileTime(&now);
    a.LowPart = fad.ftLastWriteTime.dwLowDateTime;
    a.HighPart = fad.ftLastWriteTime.dwHighDateTime;
    b.LowPart = now.dwLowDateTime;
    b.HighPart = now.dwHighDateTime;
    if(b.QuadPart <= a.QuadPart) return 0;
    return (b.QuadPart - a.QuadPart) / 10000ULL;
}

static int process_is_alive(DWORD pid)
{
    HANDLE h;
    DWORD code = 0;
    int alive;
    if(pid == 0) return 0;
    h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if(!h) return GetLastError() == ERROR_ACCESS_DENIED ? 1 : 0;
    alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
    CloseHandle(h);
    return alive;
}

static int build_lock_exists(void)
{
    wchar_t dir[PATH_CAP];
    build_lock_dir(dir, PATH_CAP);
    return GetFileAttributesW(dir) != INVALID_FILE_ATTRIBUTES;
}

static void release_build_lock(void)
{
    wchar_t owner[PATH_CAP];
    if(!g_build_lock_held) return;
    build_lock_dir(g_build_lock_dir, PATH_CAP);
    swprintf(owner, PATH_CAP, L"%ls\\owner.json", g_build_lock_dir);
    DeleteFileW(owner);
    RemoveDirectoryW(g_build_lock_dir);
    g_build_lock_held = 0;
}

static int try_acquire_build_lock(void)
{
    wchar_t owner[PATH_CAP];
    FILE *f;

    if(g_build_lock_held) return 1;
    build_lock_dir(g_build_lock_dir, PATH_CAP);
    if(!CreateDirectoryW(g_build_lock_dir, NULL)) {
        DWORD err = GetLastError();
        int pid = build_lock_owner_pid();
        if(err != ERROR_ALREADY_EXISTS) return 0;
        if(pid != 0 && process_is_alive((DWORD)pid)) return 0;
        /* No owner file yet means the creator may be between mkdir and the
           owner write; give it a few seconds before treating it as stale. */
        if(pid == 0 && build_lock_age_ms() < 10000ULL) return 0;
        /* Owner died without releasing: reclaim the directory. */
        swprintf(owner, PATH_CAP, L"%ls\\owner.json", g_build_lock_dir);
        DeleteFileW(owner);
        RemoveDirectoryW(g_build_lock_dir);
        if(!CreateDirectoryW(g_build_lock_dir, NULL)) return 0;
    }
    swprintf(owner, PATH_CAP, L"%ls\\owner.json", g_build_lock_dir);
    f = _wfopen(owner, L"wb");
    if(f) {
        fprintf(f, "{\"pid\":%lu,\"purpose\":\"preview\",\"startedAt\":\"%lu\"}\n",
                (unsigned long)GetCurrentProcessId(), (unsigned long)GetTickCount());
        fclose(f);
    }
    g_build_lock_held = 1;
    return 1;
}

/* ---- asynchronous rebuild -------------------------------------------- */
static int spawn_build_locked(const char *fp, int force_full)
{
    wchar_t cmd[PATH_CAP * 2 + 64];
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    int fast = 0;
    const wchar_t *fast_path = NULL;

    if(!force_full) {
        if(g_fast_build_cmd[0] && GetFileAttributesW(g_fast_build_cmd) != INVALID_FILE_ATTRIBUTES) {
            fast_path = g_fast_build_cmd;
        }
        else if((g_env_ready || ensure_vsenv() == 0) && g_fast_cmd_path[0] != 0) {
            fast_path = g_fast_cmd_path;
        }
    }
    if(fast_path) {
        fast = swprintf(cmd, PATH_CAP * 2 + 64,
                        L"cmd.exe /c \"\"%ls\" > \"%ls\" 2>&1\"",
                        fast_path, g_log_path) >= 0;
    }
    /* One /c command line: cmd.exe /c ""<build-cmd>" > "<build-dir>\build.log" 2>&1"
     * The doubled opening quote and single closing quote are what cmd expects
     * when the executable path itself is quoted. */
    if(!fast && swprintf(cmd, PATH_CAP * 2 + 64,
                L"cmd.exe /c \"\"%ls\" > \"%ls\" 2>&1\"",
                g_build_cmd, g_log_path) < 0) {
        printf("[host] build command is too long\n");
        /* The lock was taken above; returning without releasing it would
         * block every other build for the full stale-lock timeout. */
        release_build_lock();
        set_title(L"build failed (see build.log)");
        return -1;
    }

    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    memset(&pi, 0, sizeof(pi));
    if(!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW,
                       NULL, g_build_dir, &si, &pi)) {
        printf("[host] cannot start build (err %lu)\n", GetLastError());
        release_build_lock();
        set_title(L"build failed (see build.log)");
        return -1;
    }

    CloseHandle(pi.hThread);
    g_build_proc = pi.hProcess;
    g_build_pid = pi.dwProcessId;
    g_building = 1;
    g_build_used_fast = fast;
    if(force_full) g_fast_fallback_done = 1;
    g_change_pending = 0;
    g_build_started = GetTickCount();
    snprintf(g_build_fp, sizeof(g_build_fp), "%s", fp);
    set_title(L"building...");
    if(force_full) {
        printf("[host] retrying with full build.cmd...\n");
    }
    else {
        printf("\n[host] change detected, rebuilding...\n");
    }
    return 0;
}

static int start_build(const char *fp)
{
    if(g_building) return 0;

    CreateDirectoryW(g_build_dir, NULL);
    if(!try_acquire_build_lock()) return 0;
    g_fast_fallback_done = 0;
    return spawn_build_locked(fp, 0);
}

static void finish_build(void)
{
    DWORD code = 1;
    char now[32];

    if(!g_build_proc) {
        g_building = 0;
        g_build_pid = 0;
        release_build_lock();
        return;
    }
    GetExitCodeProcess(g_build_proc, &code);
    CloseHandle(g_build_proc);
    g_build_proc = NULL;
    g_build_pid = 0;
    g_building = 0;
    if(g_build_started) {
        printf("[host] build took %lu ms\n",
               (unsigned long)(GetTickCount() - g_build_started));
        g_build_started = 0;
    }

    if(code != 0 && g_build_used_fast && !g_fast_fallback_done) {
        printf("[host] fast build exited %lu; falling back to full build.cmd once\n",
               (unsigned long)code);
        if(spawn_build_locked(g_build_fp, 1) == 0) {
            return;
        }
        /* spawn_build_locked already released the lock and updated title. */
        snprintf(g_fp, sizeof(g_fp), "%s", g_build_fp);
        g_change_pending = 0;
        return;
    }

    release_build_lock();

    src_fingerprint(now, sizeof(now));
    if(code == 0) {
        int loaded = load_ui();
        if(loaded == 0) {
            if(!(g_sim_live && g_live_await_init)) set_title(L"ready");
            printf("[host] reloaded ok\n");
        }
        else if(loaded == -3) {
            /* Transient sharing/lock violation: keep g_loaded_stamp untouched
             * so poll_files retries automatically on the next tick. */
            printf("[host] ui.dll temporarily locked; will retry reload\n");
        }
        else {
            printf("[host] new ui.dll could not be loaded; keeping the previous UI\n");
            /* Remember the bad stamp so poll_files does not retry it every
             * 100ms. The next source build or external rebuild changes the
             * stamp and gets a fresh attempt. */
            g_loaded_stamp = dll_stamp();
            set_title(L"reload failed (see build.log)");
        }
    }
    else {
        printf("[host] BUILD FAILED - keeping the previous UI (see %ls)\n", g_log_path);
        set_title(L"build failed (see build.log)");
    }

    /* Treat the sources this build saw as the new baseline even on failure,
     * otherwise a broken save would retrigger the same build forever. */
    snprintf(g_fp, sizeof(g_fp), "%s", g_build_fp);
    g_change_pending = 0;
    if(strcmp(now, g_build_fp) != 0) {
        /* The user saved again during the build; debounce a fresh rebuild. */
        g_change_pending = 1;
        g_change_tick = GetTickCount();
    }
}

static void sync_sim_info(void)
{
    if(!p_sim_get_info) return;
    uint32_t cur = 0u, dur = 0u, tms = 33u, evs = 0u, drop = 0u;
    if(p_sim_get_info(&cur, &dur, &tms, &evs, &drop) == 0) {
        g_sim_vt_ms = cur;
        g_sim_duration_ms = dur;
        if(!g_sim_tick_override && tms >= 1u && tms <= 33u) {
            g_sim_tick_ms = tms;
        }
    }
}

static void restart_sim(void)
{
    if(g_sim_live) {
        if(!g_dll || !p_attach || !p_detach) return;
        if(!live_ready_to_run()) {
            g_sim_error = 1;
            g_live_await_init = 0;
            g_live_in_flight = 0;
            set_title(L"ready");
            return;
        }
        release_pointer();
        release_inputs();
        if(g_live_attached) {
            p_detach();
            g_live_attached = 0;
        }
        if(p_sim_clear) p_sim_clear();
        if(p_mock_clear) p_mock_clear();
        live_send_restart();
        return;
    }
    if(!g_sim_active || !g_dll || !p_detach || !p_attach || !p_sim_reset || !p_sim_step_to) return;
    release_pointer();
    release_inputs();
    p_detach();
    if(p_mock_clear) p_mock_clear();
    if(g_mock_file_utf8[0] && p_mock_load) {
        if(p_mock_load(g_mock_file_utf8) != 0) {
            fprintf(stderr, "[host] failed to reload mock file %ls during sim restart\n", g_mock_file);
        }
    }
    p_sim_reset();
    if(g_page_index >= 0 && p_set_page) p_set_page(g_page_index);
    (void)p_sim_step_to(0u);
    if(p_attach(g_w, g_h) != 0) {
        fprintf(stderr, "[host] ui_attach failed during sim restart\n");
        g_sim_done = 1;
        set_title(L"sim restart failed");
        return;
    }
    if(p_tick) p_tick(0u);
    g_sim_vt_ms = 0u;
    g_sim_accum_ms = 0.0;
    g_sim_done = 0;
    g_sim_last_wall = GetTickCount64();
    sync_sim_info();
    if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
    update_sim_title(1);
}

static int reload_sim(void)
{
    if(!g_sim_trace_utf8[0] || !g_dll || !p_sim_load || !p_sim_reset || !p_sim_step_to || !p_attach || !p_detach) {
        return -1;
    }
    printf("[host] sim trace changed, reloading (no rebuild)\n");
    /* Parse atomically before tearing down the live UI so partial/invalid saves
     * preserve the running trace and visible frame. */
    if(p_sim_load(g_sim_trace_utf8) != 0) {
        printf("[host] sim reload failed; keeping previous trace (will retry)\n");
        return -1;
    }
    if(g_sim_tick_override && p_sim_set_tick_ms) {
        p_sim_set_tick_ms(g_sim_tick_ms);
    }
    release_pointer();
    release_inputs();
    p_detach();
    if(p_mock_clear) p_mock_clear();
    if(g_mock_file_utf8[0] && p_mock_load) {
        if(p_mock_load(g_mock_file_utf8) != 0) {
            fprintf(stderr, "[host] failed to reload mock file %ls during sim reload\n", g_mock_file);
        }
    }
    if(g_page_index >= 0 && p_set_page) p_set_page(g_page_index);
    (void)p_sim_step_to(0u);
    if(p_attach(g_w, g_h) != 0) {
        fprintf(stderr, "[host] ui_attach failed after sim reload; waiting for trace change\n");
        g_sim_active = 0;
        set_title(L"sim reload failed");
        return -2;
    }
    if(p_tick) p_tick(0u);
    g_sim_active = 1;
    g_sim_paused = 0;
    g_sim_done = 0;
    g_sim_vt_ms = 0u;
    g_sim_accum_ms = 0.0;
    g_sim_last_wall = GetTickCount64();
    sync_sim_info();
    log_memory();
    if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
    set_title(L"ready");
    return 0;
}

static void poll_live_inbox(void)
{
    int reader_err = 0;
    char reader_err_msg[256];
    int eof = 0;

    if(!g_sim_live || !g_live_cs_init) return;

    for(size_t drained = 0u; drained < LIVE_INBOX_CAP; ++drained) {
        char *line = NULL;
        EnterCriticalSection(&g_live_cs);
        line = live_inbox_pop_locked();
        if(g_live_has_reader_err) {
            reader_err = 1;
            snprintf(reader_err_msg, sizeof(reader_err_msg), "%s", g_live_reader_err);
            g_live_has_reader_err = 0;
            g_live_reader_err[0] = '\0';
        }
        eof = g_live_eof;
        LeaveCriticalSection(&g_live_cs);

        if(reader_err) {
            reader_err = 0;
            fprintf(stderr, "[host] %s\n", reader_err_msg);
            g_sim_error = 1;
            g_live_in_flight = 0;
            g_live_await_init = 0;
            set_title(L"ready");
        }

        if(!line) break;

        live_cmd_t cmd;
        char *payload = NULL;
        if(live_parse_cmd(line, &cmd, &payload) != 0) {
            fprintf(stderr, "[host] malformed live bridge command\n");
            g_sim_error = 1;
            g_live_in_flight = 0;
            g_live_await_init = 0;
            set_title(L"ready");
            free(payload);
            free(line);
            continue;
        }

        /* Discard stale responses belonging to an earlier ready/restart gen. */
        if(!cmd.has_gen || cmd.gen != g_live_gen) {
            free(payload);
            free(line);
            continue;
        }

        if(strcmp(cmd.cmd, "init") == 0) {
            if(!g_dll || !p_attach || !p_detach || !live_ready_to_run()) {
                g_sim_error = 1;
                g_live_await_init = 0;
                g_live_in_flight = 0;
                live_fallback_attach();
                set_title(L"ready");
            }
            else {
                release_pointer();
                release_inputs();
                if(g_live_attached) {
                    p_detach();
                    g_live_attached = 0;
                }
                if(p_sim_clear) p_sim_clear();
                if(p_mock_clear) p_mock_clear();
                if(g_mock_file_utf8[0] && p_mock_load) {
                    if(p_mock_load(g_mock_file_utf8) != 0) {
                        fprintf(stderr, "[host] failed to load mock file %ls during live init\n", g_mock_file);
                    }
                }
                if(payload && p_sim_apply_live_json(payload) != 0) {
                    fprintf(stderr, "[host] ui_sim_apply_live_json failed on init\n");
                    g_sim_error = 1;
                }
                else {
                    g_sim_error = 0;
                }
                if(g_page_index >= 0 && p_set_page) p_set_page(g_page_index);
                if(p_attach(g_w, g_h) == 0) {
                    g_live_attached = 1;
                    if(p_tick) p_tick(0u);
                }
                else {
                    fprintf(stderr, "[host] ui_attach failed during live init\n");
                    g_sim_error = 1;
                }
                if(cmd.has_duration) g_sim_duration_ms = cmd.duration_ms;
                g_sim_vt_ms = 0u;
                g_sim_accum_ms = 0.0;
                g_sim_last_wall = GetTickCount64();
                g_live_await_init = 0;
                g_live_in_flight = 0;
                g_sim_done = cmd.done ? 1 : 0;
                if(g_live_attached) log_memory();
                if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
                set_title(L"ready");
            }
        }
        else if(strcmp(cmd.cmd, "step") == 0) {
            if(!g_live_await_init && g_live_attached && live_ready_to_run()) {
                uint32_t target = cmd.has_t ? cmd.t_ms : g_sim_vt_ms;
                uint32_t delta;
                uint32_t step = (g_sim_tick_ms >= 1u) ? g_sim_tick_ms : 33u;
                int chunks = 0;
                g_live_in_flight = 0;
                /* Enforce monotonic virtual clock. */
                if(target < g_sim_vt_ms) target = g_sim_vt_ms;
                delta = target - g_sim_vt_ms;
                /* Advance clock to target BEFORE applying target's set/push so
                 * push timestamps match target and data is not exposed early. */
                while(delta > step && chunks < 64) {
                    if(p_tick) p_tick(step);
                    delta -= step;
                    chunks++;
                }
                if(delta > 0u) {
                    if(p_tick) p_tick(delta);
                }
                g_sim_vt_ms = target;
                if(payload && p_sim_apply_live_json(payload) != 0) {
                    fprintf(stderr, "[host] ui_sim_apply_live_json failed on step\n");
                    g_sim_error = 1;
                    set_title(L"ready");
                }
                else {
                    if(p_tick) p_tick(0u);
                    if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
                    if(cmd.done) {
                        if(g_sim_loop && g_sim_duration_ms > 0u) {
                            free(payload);
                            free(line);
                            restart_sim();
                            return;
                        }
                        g_sim_done = 1;
                        update_sim_title(1);
                    }
                    else {
                        update_sim_title(0);
                    }
                }
            }
        }
        else if(strcmp(cmd.cmd, "sim_error") == 0) {
            fprintf(stderr, "[host] live sim error: %s\n", cmd.message[0] ? cmd.message : "unknown");
            g_sim_error = 1;
            g_live_in_flight = 0;
            g_live_await_init = 0;
            live_fallback_attach();
            set_title(L"ready");
        }
        free(payload);
        free(line);
    }

    if(eof && !g_live_eof_handled) {
        g_live_eof_handled = 1;
        g_sim_error = 1;
        g_live_in_flight = 0;
        g_live_await_init = 0;
        live_fallback_attach();
        set_title(L"ready");
    }
}

static void sim_on_timer(void)
{
    ULONGLONG now;
    ULONGLONG raw_dt;
    uint32_t advance;
    uint32_t target;
    int rc;

    if(g_sim_live) {
        poll_live_inbox();
        if(!g_sim_active || !g_live_attached || g_building) return;
        now = GetTickCount64();
        if(g_sim_last_wall == 0ULL) {
            g_sim_last_wall = now;
            return;
        }
        raw_dt = now - g_sim_last_wall;
        g_sim_last_wall = now;
        if(raw_dt > 100ULL) raw_dt = 100ULL;
        if(g_sim_paused || g_sim_done || g_sim_error || g_live_in_flight || g_live_await_init) return;

        g_sim_accum_ms += (double)raw_dt * g_sim_speed;
        advance = (uint32_t)g_sim_accum_ms;
        if(advance == 0u) return;
        g_sim_accum_ms -= (double)advance;

        if(advance >= g_sim_duration_ms || g_sim_vt_ms >= g_sim_duration_ms - advance) {
            target = g_sim_duration_ms;
        }
        else {
            target = g_sim_vt_ms + advance;
        }
        live_send_step(target, target > g_sim_vt_ms ? target - g_sim_vt_ms : 0u);
        return;
    }

    if(!g_sim_active || !p_sim_step_to || g_building) return;
    now = GetTickCount64();
    if(g_sim_last_wall == 0ULL) {
        g_sim_last_wall = now;
        return;
    }
    raw_dt = now - g_sim_last_wall;
    g_sim_last_wall = now;
    if(raw_dt > 100ULL) raw_dt = 100ULL;
    if(g_sim_paused || g_sim_done) return;

    g_sim_accum_ms += (double)raw_dt * g_sim_speed;
    advance = (uint32_t)g_sim_accum_ms;
    if(advance == 0u) return;
    g_sim_accum_ms -= (double)advance;

    if(advance >= g_sim_duration_ms || g_sim_vt_ms >= g_sim_duration_ms - advance) {
        target = g_sim_duration_ms;
    }
    else {
        target = g_sim_vt_ms + advance;
    }
    rc = p_sim_step_to(target);
    if(rc < 0) {
        g_sim_done = 1;
        update_sim_title(1);
        return;
    }
    g_sim_vt_ms = target;
    if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
    if(rc == 0 || target >= g_sim_duration_ms) {
        if(g_sim_loop && g_sim_duration_ms > 0u) {
            restart_sim();
            return;
        }
        g_sim_done = 1;
        update_sim_title(1);
        return;
    }
    update_sim_title(0);
}

static int reload_mock(void)
{
    if(!g_mock_file_utf8[0] || !g_dll || !p_mock_load || !p_attach || !p_detach) return -1;
    printf("[host] mock file changed, reloading data (no rebuild)\n");
    /* Parse into ui_mock's temporary table before tearing down the live UI:
     * a partial/locked save keeps both existing mock data and the visible UI
     * intact and lets poll_files retry on the next tick. */
    if(p_mock_load(g_mock_file_utf8) != 0) {
        printf("[host] mock reload failed; keeping previous data (will retry)\n");
        return -1;
    }
    if(g_sim_live) {
        restart_sim();
        return 0;
    }
    release_pointer();
    release_inputs();
    p_detach();
    if(g_sim_active && p_sim_reset && p_sim_step_to) {
        if(p_mock_clear) {
            p_mock_clear();
            if(p_mock_load(g_mock_file_utf8) != 0) {
                fprintf(stderr, "[host] mock reload failed after clearing queue\n");
            }
        }
        p_sim_reset();
        (void)p_sim_step_to(0u);
    }
    if(g_page_index >= 0 && p_set_page) p_set_page(g_page_index);
    if(p_attach(g_w, g_h) != 0) {
        fprintf(stderr, "[host] ui_attach failed after mock reload; waiting for mock file change\n");
        g_sim_done = 1;
        g_sim_active = 0;
        set_title(L"mock reload failed");
        return -2;
    }
    if(g_sim_active) {
        g_sim_vt_ms = 0u;
        g_sim_accum_ms = 0.0;
        g_sim_done = 0;
        g_sim_last_wall = GetTickCount64();
        sync_sim_info();
    }
    log_memory();
    refresh_now(g_hwnd);
    set_title(L"ready");
    return 0;
}

static void poll_files(void)
{
    char now[32];
    DWORD tick;

    if(g_building) return;
    src_fingerprint(now, sizeof(now));

    if(strcmp(now, g_fp) != 0) {
        tick = GetTickCount();
        if(!g_change_pending) {
            g_change_pending = 1;
            g_change_tick = tick;
        }
        else if(tick - g_change_tick >= DEBOUNCE_MS) {
            g_change_pending = 0;
            if(start_build(now) != 0) {
                /* Never loop on a build that cannot even start. */
                snprintf(g_fp, sizeof(g_fp), "%s", now);
            }
        }
        return;
    }

    g_change_pending = 0;

    /* Someone else rebuilt ui.dll (terminal, CI, the agent): swap it in
     * without invoking the compiler ourselves. Wait while .build-lock is held. */
    {
        unsigned long long stamp = dll_stamp();
        if(stamp && stamp != g_loaded_stamp) {
            int loaded;
            if(build_lock_exists()) return;
            printf("[host] new ui.dll detected, reloading\n");
            loaded = load_ui();
            if(loaded == 0) {
                if(!(g_sim_live && g_live_await_init)) set_title(L"ready");
                printf("[host] reloaded ok\n");
            }
            else if(loaded == -3) {
                printf("[host] ui.dll temporarily locked; will retry reload\n");
            }
            else {
                printf("[host] ui.dll reload failed; keeping the previous UI\n");
                g_loaded_stamp = stamp;
                set_title(L"reload failed (see build.log)");
            }
        }
    }

    if(g_mock_file[0] && g_dll && p_mock_load) {
        unsigned long long mstamp = mock_stamp();
        if(!g_mock_stamp_valid) {
            g_mock_stamp = mstamp;
            g_mock_stamp_valid = 1;
            g_mock_change_pending = 0;
        }
        else if(mstamp != g_mock_stamp) {
            DWORD mtick = GetTickCount();
            if(!g_mock_change_pending || mstamp != g_mock_pending_stamp) {
                g_mock_change_pending = 1;
                g_mock_pending_stamp = mstamp;
                g_mock_change_tick = mtick;
                g_mock_reload_retries = 0;
            }
            else if(mtick - g_mock_change_tick >= DEBOUNCE_MS) {
                int r = reload_mock();
                if(r == 0 || r == -2) {
                    g_mock_change_pending = 0;
                    g_mock_stamp = mstamp;
                    g_mock_init_failed = 0;
                    g_mock_init_retries = 0;
                    g_mock_reload_retries = 0;
                }
                else {
                    g_mock_reload_retries++;
                    g_mock_change_tick = mtick;
                    if(g_mock_reload_retries >= 3) {
                        fprintf(stderr, "[host] mock reload failed after %d retries; waiting for mock file change\n",
                                g_mock_reload_retries);
                        g_mock_change_pending = 0;
                        g_mock_stamp = mstamp;
                        g_mock_init_failed = 0;
                        g_mock_reload_retries = 0;
                    }
                }
            }
        }
        else if(g_mock_init_failed) {
            DWORD mtick = GetTickCount();
            if(mtick - g_mock_change_tick >= DEBOUNCE_MS * 3) {
                int r = reload_mock();
                if(r == 0 || r == -2) {
                    g_mock_stamp = mstamp;
                    g_mock_init_failed = 0;
                    g_mock_init_retries = 0;
                }
                else {
                    g_mock_init_retries++;
                    g_mock_change_tick = mtick;
                    if(g_mock_init_retries >= 3) {
                        fprintf(stderr, "[host] initial mock load failed after %d retries; waiting for mock file change\n",
                                g_mock_init_retries);
                        g_mock_init_failed = 0;
                    }
                }
            }
        }
        else {
            g_mock_change_pending = 0;
        }
    }

    if(g_sim_trace[0] && g_dll && p_sim_load && p_sim_reset && p_sim_step_to) {
        unsigned long long sstamp = sim_stamp();
        if(!g_sim_stamp_valid) {
            g_sim_stamp = sstamp;
            g_sim_stamp_valid = 1;
            g_sim_change_pending = 0;
        }
        else if(sstamp != g_sim_stamp) {
            DWORD stick = GetTickCount();
            if(!g_sim_change_pending || sstamp != g_sim_pending_stamp) {
                g_sim_change_pending = 1;
                g_sim_pending_stamp = sstamp;
                g_sim_change_tick = stick;
                g_sim_reload_retries = 0;
            }
            else if(stick - g_sim_change_tick >= DEBOUNCE_MS) {
                int r = reload_sim();
                if(r == 0 || r == -2) {
                    g_sim_change_pending = 0;
                    g_sim_stamp = sstamp;
                    g_sim_init_failed = 0;
                    g_sim_init_retries = 0;
                    g_sim_reload_retries = 0;
                }
                else {
                    g_sim_reload_retries++;
                    g_sim_change_tick = stick;
                    if(g_sim_reload_retries >= 3) {
                        fprintf(stderr, "[host] sim reload failed after %d retries; waiting for trace file change\n",
                                g_sim_reload_retries);
                        g_sim_change_pending = 0;
                        g_sim_stamp = sstamp;
                        g_sim_init_failed = 0;
                        g_sim_reload_retries = 0;
                    }
                }
            }
        }
        else if(g_sim_init_failed) {
            DWORD stick = GetTickCount();
            if(stick - g_sim_change_tick >= DEBOUNCE_MS * 3) {
                int r = reload_sim();
                if(r == 0 || r == -2) {
                    g_sim_stamp = sstamp;
                    g_sim_init_failed = 0;
                    g_sim_init_retries = 0;
                }
                else {
                    g_sim_init_retries++;
                    g_sim_change_tick = stick;
                    if(g_sim_init_retries >= 3) {
                        fprintf(stderr, "[host] initial sim load failed after %d retries; waiting for trace file change\n",
                                g_sim_init_retries);
                        g_sim_init_failed = 0;
                    }
                }
            }
        }
        else {
            g_sim_change_pending = 0;
        }
    }
}

/* ---- painting & coordinate mapping ----------------------------------- */
static int get_paint_rect(HWND hwnd, int fb_w, int fb_h,
                          int *out_x, int *out_y, int *out_w, int *out_h)
{
    RECT rc;
    int cw, ch, dw, dh;
    if(!hwnd || fb_w <= 0 || fb_h <= 0) return -1;
    if(!GetClientRect(hwnd, &rc)) return -1;
    cw = rc.right - rc.left;
    ch = rc.bottom - rc.top;
    if(cw <= 0 || ch <= 0) return -1;

    if((long long)cw * fb_h <= (long long)ch * fb_w) {
        dw = cw;
        dh = (int)(((long long)cw * fb_h + fb_w / 2) / fb_w);
    }
    else {
        dh = ch;
        dw = (int)(((long long)ch * fb_w + fb_h / 2) / fb_h);
    }
    if(dw < 1) dw = 1;
    if(dh < 1) dh = 1;

    *out_x = (cw - dw) / 2;
    *out_y = (ch - dh) / 2;
    *out_w = dw;
    *out_h = dh;
    return 0;
}

static int client_to_lvgl(HWND hwnd, int cx, int cy, int clamp, int *lx, int *ly)
{
    int dx, dy, dw, dh;
    int rx, ry, x, y;
    if(!lx || !ly || g_w <= 0 || g_h <= 0) return 0;
    if(get_paint_rect(hwnd, g_w, g_h, &dx, &dy, &dw, &dh) != 0) return 0;

    rx = cx - dx;
    ry = cy - dy;
    if(!clamp && (rx < 0 || rx >= dw || ry < 0 || ry >= dh)) return 0;

    if(rx < 0) rx = 0;
    else if(rx >= dw) rx = dw - 1;
    if(ry < 0) ry = 0;
    else if(ry >= dh) ry = dh - 1;

    x = (int)(((long long)rx * g_w) / dw);
    y = (int)(((long long)ry * g_h) / dh);
    if(x < 0) x = 0;
    else if(x >= g_w) x = g_w - 1;
    if(y < 0) y = 0;
    else if(y >= g_h) y = g_h - 1;

    *lx = x;
    *ly = y;
    return 1;
}

static void paint(HWND hwnd)
{
    PAINTSTRUCT ps;
    HDC hdc = BeginPaint(hwnd, &ps);
    RECT rc;
    int dx = 0, dy = 0, dw = 0, dh = 0;
    int w = g_w, h = g_h;
    int drawn = 0;

    GetClientRect(hwnd, &rc);
    if(p_pixels) {
        uint32_t ver = 0;
        const uint16_t *px = (const uint16_t *)p_pixels(&w, &h, &ver);
        if(px && g_dib_bits && get_paint_rect(hwnd, w, h, &dx, &dy, &dw, &dh) == 0) {
            uint32_t *dst = (uint32_t *)g_dib_bits;
            for(int i = 0; i < w * h; ++i) {
                uint16_t p = px[i];
                uint32_t r = (p >> 11) & 0x1F, g = (p >> 5) & 0x3F, b = p & 0x1F;
                r = (r << 3) | (r >> 2);
                g = (g << 2) | (g >> 4);
                b = (b << 3) | (b >> 2);
                dst[i] = 0xFF000000u | (r << 16) | (g << 8) | b;
            }
            SetStretchBltMode(hdc, COLORONCOLOR);
            StretchDIBits(hdc, dx, dy, dw, dh, 0, 0, w, h,
                          g_dib_bits, &g_bmi, DIB_RGB_COLORS, SRCCOPY);
            drawn = 1;
        }
    }

    if(!drawn) {
        FillRect(hdc, &rc, (HBRUSH)GetStockObject(BLACK_BRUSH));
    }
    else {
        HBRUSH bg = (HBRUSH)GetStockObject(BLACK_BRUSH);
        if(dy > 0) {
            RECT top = { rc.left, rc.top, rc.right, dy };
            FillRect(hdc, &top, bg);
        }
        if(dy + dh < rc.bottom) {
            RECT bot = { rc.left, dy + dh, rc.right, rc.bottom };
            FillRect(hdc, &bot, bg);
        }
        if(dx > 0) {
            RECT left = { rc.left, dy, dx, dy + dh };
            FillRect(hdc, &left, bg);
        }
        if(dx + dw < rc.right) {
            RECT right = { dx + dw, dy, rc.right, dy + dh };
            FillRect(hdc, &right, bg);
        }
        if(g_round_mask && dw > 0 && dh > 0) {
            HRGN rect_rgn = CreateRectRgn(dx, dy, dx + dw, dy + dh);
            HRGN ellip_rgn = CreateEllipticRgn(dx, dy, dx + dw + 1, dy + dh + 1);
            HRGN mask_rgn = CreateRectRgn(0, 0, 0, 0);
            if(rect_rgn && ellip_rgn && mask_rgn) {
                CombineRgn(mask_rgn, rect_rgn, ellip_rgn, RGN_DIFF);
                FillRgn(hdc, mask_rgn, bg);
            }
            if(mask_rgn) DeleteObject(mask_rgn);
            if(ellip_rgn) DeleteObject(ellip_rgn);
            if(rect_rgn) DeleteObject(rect_rgn);

            HPEN pen = CreatePen(PS_SOLID, 1, RGB(58, 63, 71));
            if(pen) {
                HGDIOBJ old_pen = SelectObject(hdc, pen);
                HGDIOBJ old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
                Ellipse(hdc, dx, dy, dx + dw, dy + dh);
                SelectObject(hdc, old_brush);
                SelectObject(hdc, old_pen);
                DeleteObject(pen);
            }
        }
    }
    EndPaint(hwnd, &ps);
}

static LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch(msg) {
        case WM_PAINT:  paint(hwnd); return 0;
        case WM_ERASEBKGND: return 1;
        case WM_SIZE:
            InvalidateRect(hwnd, NULL, FALSE);
            return 0;
        case WM_TIMER:
            if(wp == SIM_TIMER_ID) {
                sim_on_timer();
                return 0;
            }
            break;
        case WM_DESTROY:
            KillTimer(hwnd, SIM_TIMER_ID);
            save_window_pos();
            PostQuitMessage(0);
            return 0;
        case WM_EXITSIZEMOVE: save_window_pos(); break;
        case WM_NCLBUTTONDOWN: case WM_NCLBUTTONUP:
        case WM_ENTERSIZEMOVE: case WM_MOVING: case WM_SIZING:
            dbg("msg=0x%04X wp=%llu lp=%lld cursor=%ld,%ld",
                msg, (unsigned long long)wp, (long long)lp,
                (long)(short)LOWORD(lp), (long)(short)HIWORD(lp));
            break;
        case WM_LBUTTONDOWN: {
            int cx = (int)(short)LOWORD(lp);
            int cy = (int)(short)HIWORD(lp);
            int lx, ly;
            dbg("msg=0x%04X wp=%llu lp=%lld cursor=%d,%d",
                msg, (unsigned long long)wp, (long long)lp, cx, cy);
            if(g_win_dragging) return 0;
            if(GetKeyState(VK_MENU) & 0x8000) {
                start_window_drag(hwnd);
                return 0;
            }
            if((GetKeyState(VK_SHIFT) & 0x8000) && p_encoder) {
                g_enc_down = 1;
                SetCapture(hwnd);
                p_encoder(0, 1);
                refresh_now(hwnd);
                return 0;
            }
            if(p_pointer && client_to_lvgl(hwnd, cx, cy, 0, &lx, &ly)) {
                g_ptr_down = 1;
                g_ptr_dirty = 0;
                g_ptr_last_x = lx;
                g_ptr_last_y = ly;
                SetCapture(hwnd);
                p_pointer(lx, ly, 1);
                refresh_now(hwnd);
            }
            return 0;
        }
        case WM_MOUSEMOVE: {
            int cx = (int)(short)LOWORD(lp);
            int cy = (int)(short)HIWORD(lp);
            int lx, ly;
            if(g_win_dragging) {
                update_window_drag(hwnd);
                return 0;
            }
            if(g_ptr_down) {
                if(p_pointer && client_to_lvgl(hwnd, cx, cy, 1, &lx, &ly)) {
                    g_ptr_last_x = lx;
                    g_ptr_last_y = ly;
                    p_pointer(lx, ly, 1);
                    g_ptr_dirty = 1;
                }
                return 0;
            }
            if(p_pointer && client_to_lvgl(hwnd, cx, cy, 0, &lx, &ly)) {
                g_ptr_last_x = lx;
                g_ptr_last_y = ly;
                p_pointer(lx, ly, 0);
            }
            return 0;
        }
        case WM_LBUTTONUP: {
            int cx = (int)(short)LOWORD(lp);
            int cy = (int)(short)HIWORD(lp);
            int lx, ly;
            dbg("msg=0x%04X wp=%llu lp=%lld cursor=%d,%d",
                msg, (unsigned long long)wp, (long long)lp, cx, cy);
            if(g_win_dragging) {
                end_window_drag();
                return 0;
            }
            if(g_enc_down) {
                g_enc_down = 0;
                if(p_encoder) p_encoder(0, 0);
                if(GetCapture() == hwnd) ReleaseCapture();
                refresh_now(hwnd);
                return 0;
            }
            if(g_ptr_down) {
                if(client_to_lvgl(hwnd, cx, cy, 1, &lx, &ly)) {
                    g_ptr_last_x = lx;
                    g_ptr_last_y = ly;
                }
                g_ptr_down = 0;
                g_ptr_dirty = 0;
                if(p_pointer) p_pointer(g_ptr_last_x, g_ptr_last_y, 0);
                if(GetCapture() == hwnd) ReleaseCapture();
                refresh_now(hwnd);
            }
            return 0;
        }
        case WM_RBUTTONDOWN:
        case WM_MBUTTONDOWN:
            start_window_drag(hwnd);
            return 0;
        case WM_RBUTTONUP:
        case WM_MBUTTONUP:
            end_window_drag();
            return 0;
        case WM_CAPTURECHANGED:
            if((HWND)lp != hwnd) {
                release_pointer();
                release_inputs();
                if(g_win_dragging) {
                    g_win_dragging = 0;
                    save_window_pos();
                }
            }
            return 0;
        case WM_KILLFOCUS:
        case WM_CANCELMODE:
            release_pointer();
            release_inputs();
            end_window_drag();
            break;
        case WM_MOUSEWHEEL: {
            /* Shift+wheel emulates encoder rotation when ui.dll exports
             * ui_encoder_event; otherwise fall back to horizontal scroll. */
            POINT pt;
            int lx, ly;
            int delta = GET_WHEEL_DELTA_WPARAM(wp);
            int notches = delta / WHEEL_DELTA;
            if(notches == 0) notches = delta > 0 ? 1 : -1;
            if((wp & MK_SHIFT) && p_encoder) {
                int step_dir = notches > 0 ? 1 : -1;
                int count = notches > 0 ? notches : -notches;
                int consumed = 0;
                for(int i = 0; i < count; i++) {
                    if(p_encoder(step_dir, 0) > 0) consumed = 1;
                }
                if(consumed) {
                    refresh_now(hwnd);
                    return 0;
                }
            }
            pt.x = (short)LOWORD(lp);
            pt.y = (short)HIWORD(lp);
            ScreenToClient(hwnd, &pt);
            if(p_scroll && client_to_lvgl(hwnd, pt.x, pt.y, 0, &lx, &ly)) {
                int step = 40;
                if(wp & MK_SHIFT) p_scroll(lx, ly, -notches * step, 0);
                else p_scroll(lx, ly, 0, -notches * step);
                refresh_now(hwnd);
            }
            return 0;
        }
        case WM_KEYDOWN:
        case WM_SYSKEYDOWN: {
            int alt_down = (msg == WM_SYSKEYDOWN) || ((GetKeyState(VK_MENU) & 0x8000) != 0);
            int ctrl_down = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
            int shift_down = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
            if(g_sim_active && msg == WM_KEYDOWN && ctrl_down && !alt_down) {
                static const double k_speeds[] = { 0.25, 0.5, 1.0, 2.0, 5.0, 10.0 };
                const int k_speed_count = (int)(sizeof(k_speeds) / sizeof(k_speeds[0]));
                if(wp == 'P') {
                    if(lp & 0x40000000) return 0;
                    if(g_sim_done) {
                        restart_sim();
                        g_sim_paused = 0;
                    }
                    else {
                        g_sim_paused = !g_sim_paused;
                        g_sim_accum_ms = 0.0;
                        g_sim_last_wall = GetTickCount64();
                    }
                    update_sim_title(1);
                    return 0;
                }
                if(wp == 'R') {
                    if(lp & 0x40000000) return 0;
                    g_sim_paused = 0;
                    restart_sim();
                    return 0;
                }
                if(wp == VK_OEM_PERIOD) {
                    g_sim_paused = 1;
                    g_sim_accum_ms = 0.0;
                    g_sim_last_wall = GetTickCount64();
                    if(g_sim_live) {
                        if(!g_sim_done && !g_sim_error && !g_live_in_flight && !g_live_await_init
                           && g_live_attached && g_sim_vt_ms < g_sim_duration_ms) {
                            uint32_t step = (g_sim_tick_ms >= 1u) ? g_sim_tick_ms : 33u;
                            uint32_t target = (step >= g_sim_duration_ms || g_sim_vt_ms >= g_sim_duration_ms - step)
                                ? g_sim_duration_ms
                                : g_sim_vt_ms + step;
                            live_send_step(target, target > g_sim_vt_ms ? target - g_sim_vt_ms : 0u);
                        }
                        update_sim_title(1);
                        return 0;
                    }
                    if(!g_sim_done && g_sim_vt_ms < g_sim_duration_ms && p_sim_step_to) {
                        uint32_t step = (g_sim_tick_ms >= 1u) ? g_sim_tick_ms : 33u;
                        uint32_t target = (step >= g_sim_duration_ms || g_sim_vt_ms >= g_sim_duration_ms - step)
                            ? g_sim_duration_ms
                            : g_sim_vt_ms + step;
                        int rc = p_sim_step_to(target);
                        if(rc < 0) {
                            g_sim_done = 1;
                        }
                        else {
                            g_sim_vt_ms = target;
                            if(rc == 0 || target >= g_sim_duration_ms) g_sim_done = 1;
                        }
                        if(g_hwnd) InvalidateRect(g_hwnd, NULL, FALSE);
                    }
                    update_sim_title(1);
                    return 0;
                }
                if(wp == VK_OEM_4) {
                    if(lp & 0x40000000) return 0;
                    double next = g_sim_speed;
                    for(int i = k_speed_count - 1; i >= 0; --i) {
                        if(k_speeds[i] < g_sim_speed - 0.001) {
                            next = k_speeds[i];
                            break;
                        }
                    }
                    g_sim_speed = next;
                    g_sim_accum_ms = 0.0;
                    update_sim_title(1);
                    return 0;
                }
                if(wp == VK_OEM_6) {
                    if(lp & 0x40000000) return 0;
                    double next = g_sim_speed;
                    for(int i = 0; i < k_speed_count; ++i) {
                        if(k_speeds[i] > g_sim_speed + 0.001) {
                            next = k_speeds[i];
                            break;
                        }
                    }
                    g_sim_speed = next;
                    g_sim_accum_ms = 0.0;
                    update_sim_title(1);
                    return 0;
                }
                if(wp == 'L') {
                    if(lp & 0x40000000) return 0;
                    g_sim_loop = !g_sim_loop;
                    update_sim_title(1);
                    return 0;
                }
            }
            if(msg == WM_KEYDOWN && wp == VK_ESCAPE) {
                PostQuitMessage(0);
                return 0;
            }
            if(msg == WM_SYSKEYDOWN && wp == VK_F4) break;
            uint32_t k = map_preview_key(wp, alt_down, shift_down);
            if(k != 0) {
                if(p_key) {
                    if(g_key_down && g_key_vk != wp) {
                        p_key(g_key_down, 0);
                    }
                    g_key_down = k;
                    g_key_vk = wp;
                    p_key(k, 1);
                    refresh_now(hwnd);
                }
                return 0;
            }
            if(msg == WM_KEYDOWN && !alt_down) {
                if(wp == VK_NEXT || wp == VK_RIGHT) step_page(1);
                else if(wp == VK_PRIOR || wp == VK_LEFT) step_page(-1);
                else if(wp >= '1' && wp <= '9') goto_page((int)(wp - '1'));
                return 0;
            }
            break;
        }
        case WM_KEYUP:
        case WM_SYSKEYUP: {
            if(g_key_down != 0 && wp == g_key_vk) {
                uint32_t k = g_key_down;
                g_key_down = 0;
                g_key_vk = 0;
                if(p_key) {
                    p_key(k, 0);
                    refresh_now(hwnd);
                }
                return 0;
            }
            break;
        }
        case WM_HOTKEY:
            /* Ctrl+Alt+T: pin/unpin without restarting the preview. */
            if(wp == 1) {
                g_topmost = !g_topmost;
                apply_topmost();
            }
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static void make_dib(void)
{
    g_bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    g_bmi.bmiHeader.biWidth = g_w;
    g_bmi.bmiHeader.biHeight = -g_h;      /* top-down */
    g_bmi.bmiHeader.biPlanes = 1;
    g_bmi.bmiHeader.biBitCount = 32;
    g_bmi.bmiHeader.biCompression = BI_RGB;

    HDC screen = GetDC(NULL);
    g_dib = CreateDIBSection(screen, &g_bmi, DIB_RGB_COLORS, &g_dib_bits, NULL, 0);
    ReleaseDC(NULL, screen);
}

static int parse_wide_int_range(const wchar_t *s, int min_v, int max_v, int *out)
{
    wchar_t *end = NULL;
    long v;
    if(!s || *s < L'0' || *s > L'9') return 0;
    errno = 0;
    v = wcstol(s, &end, 10);
    if(errno == ERANGE || !end || *end != 0 || v < min_v || v > max_v) return 0;
    *out = (int)v;
    return 1;
}

static int parse_wide_double_range(const wchar_t *s, double min_v, double max_v, double *out)
{
    wchar_t *end = NULL;
    double v;
    if(!s || !*s || (*s == L' ' || *s == L'\t')) return 0;
    errno = 0;
    v = wcstod(s, &end);
    if(errno == ERANGE || !end || *end != 0 || !isfinite(v) || v < min_v || v > max_v) return 0;
    *out = v;
    return 1;
}

/* ---- entry ----------------------------------------------------------- */
static int parse_args(int argc, wchar_t **argv)
{
    int i;
    for(i = 1; i < argc; ++i) {
        const wchar_t *a = argv[i];
        if(!wcscmp(a, L"--dll")) {
            if(++i >= argc || set_wstr(g_dll_src, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--project")) {
            if(++i >= argc || set_wstr(g_project, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--ui-dir")) {
            if(++i >= argc || set_wstr(g_ui_dir, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--build-dir")) {
            if(++i >= argc || set_wstr(g_build_dir, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--build-cmd")) {
            if(++i >= argc || set_wstr(g_build_cmd, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--fast-build")) {
            if(++i >= argc || set_wstr(g_fast_build_cmd, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--cmake")) {
            if(++i >= argc || set_wstr(g_cmake, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--vcvars")) {
            if(++i >= argc || set_wstr(g_vcvars, PATH_CAP, argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--width")) {
            int value;
            if(++i >= argc) return 2;
            value = _wtoi(argv[i]);
            if(value <= 0 || value > 10000) return 2;
            g_w = value;
        }
        else if(!wcscmp(a, L"--height")) {
            int value;
            if(++i >= argc) return 2;
            value = _wtoi(argv[i]);
            if(value <= 0 || value > 10000) return 2;
            g_h = value;
        }
        else if(!wcscmp(a, L"--topmost")) {
            g_topmost = 1;
            g_topmost_forced = 1;
        }
        else if(!wcscmp(a, L"--round")) {
            g_round_mask = 1;
        }
        else if(!wcscmp(a, L"--page")) {
            if(++i >= argc || set_wstr(g_page_request, sizeof(g_page_request) / sizeof(g_page_request[0]), argv[i]) != 0) return 2;
        }
        else if(!wcscmp(a, L"--watch")) {
            if(++i >= argc || g_watch_count >= MAX_WATCH) return 2;
            if(set_wstr(g_watch[g_watch_count], PATH_CAP, argv[i]) != 0) return 2;
            g_watch_count++;
        }
        else if(!wcscmp(a, L"--mock-file")) {
            if(++i >= argc || !argv[i][0] || set_wstr(g_mock_file, PATH_CAP, argv[i]) != 0) return 2;
            if(wide_to_utf8(g_mock_file, g_mock_file_utf8, (int)sizeof(g_mock_file_utf8)) <= 0) return 2;
        }
        else if(!wcscmp(a, L"--sim-trace")) {
            if(++i >= argc || !argv[i][0] || set_wstr(g_sim_trace, PATH_CAP, argv[i]) != 0) {
                fprintf(stderr, "[host] invalid --sim-trace: expected non-empty path\n");
                return 2;
            }
            if(wide_to_utf8(g_sim_trace, g_sim_trace_utf8, (int)sizeof(g_sim_trace_utf8)) <= 0) {
                fprintf(stderr, "[host] invalid --sim-trace: UTF-8 conversion failed\n");
                return 2;
            }
        }
        else if(!wcscmp(a, L"--sim-live")) {
            g_sim_live = 1;
        }
        else if(!wcscmp(a, L"--sim-duration")) {
            int val = 0;
            if(++i >= argc || !parse_wide_int_range(argv[i], 0, (int)SIM_MAX_DURATION_MS, &val)) {
                fprintf(stderr, "[host] invalid --sim-duration: expected integer 0..%u\n", SIM_MAX_DURATION_MS);
                return 2;
            }
            g_sim_duration_override = 1;
            g_sim_duration_ms = (uint32_t)val;
        }
        else if(!wcscmp(a, L"--tick-ms")) {
            int val = 0;
            if(++i >= argc || !parse_wide_int_range(argv[i], 1, 33, &val)) {
                fprintf(stderr, "[host] invalid --tick-ms: expected integer 1..33\n");
                return 2;
            }
            g_sim_tick_override = 1;
            g_sim_tick_ms = (uint32_t)val;
        }
        else if(!wcscmp(a, L"--sim-speed")) {
            double spd = 1.0;
            if(++i >= argc || !parse_wide_double_range(argv[i], SIM_MIN_SPEED, SIM_MAX_SPEED, &spd)) {
                fprintf(stderr, "[host] invalid --sim-speed: expected number %.2f..%.1f\n",
                        SIM_MIN_SPEED, SIM_MAX_SPEED);
                return 2;
            }
            g_sim_speed = spd;
        }
        else if(!wcscmp(a, L"--sim-loop")) {
            g_sim_loop = 1;
        }
        else {
            return 2;
        }
    }

    if(g_sim_live && g_sim_trace[0]) {
        fprintf(stderr, "[host] --sim-live and --sim-trace are mutually exclusive\n");
        return 2;
    }
    if(g_sim_live && !g_sim_duration_override) {
        g_sim_duration_ms = SIM_DEFAULT_DURATION_MS;
    }
    if(!g_dll_src[0] || !g_build_cmd[0]) return 2;
    if(!g_build_dir[0]) {
        dir_of(g_dll_src, g_build_dir);
        if(!g_build_dir[0]) return 2;
    }
    if(join_path(g_log_path, g_build_dir, L"build.log") != 0) return 2;
    return 0;
}

int wmain(int argc, wchar_t **argv)
{
    if(parse_args(argc, argv) != 0) {
        usage();
        return 2;
    }

    setvbuf(stdout, NULL, _IONBF, 0);   /* keep the log readable while running */

    join_path(g_vsenv_path, g_build_dir, L"vsenv.txt");
    join_path(g_fast_cmd_path, g_build_dir, L"build-fast.cmd");
    if(!g_fast_build_cmd[0] && !g_vcvars[0]) {
        wchar_t fallback_ui_cmd[PATH_CAP];
        if(join_path(fallback_ui_cmd, g_build_dir, L"build-ui.cmd") == 0
           && GetFileAttributesW(fallback_ui_cmd) != INVALID_FILE_ATTRIBUTES) {
            set_wstr(g_fast_build_cmd, PATH_CAP, fallback_ui_cmd);
        }
    }
    join_path(g_pos_path, g_build_dir, L"preview-window.txt");
    join_path(g_dbg_path, g_build_dir, L"preview-debug.log");
    g_debug = _wgetenv(L"LVGLUI_PREVIEW_DEBUG") != NULL;

    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    {
        BOOL (WINAPI *set_ctx)(HANDLE) = user32
            ? (BOOL (WINAPI *)(HANDLE))GetProcAddress(user32, "SetProcessDpiAwarenessContext")
            : NULL;
        /* Per-monitor v2 keeps the framebuffer at 1:1 pixels on scaled
         * desktops; older Windows keeps the coarse system-aware mode. */
        if(!set_ctx || !set_ctx((HANDLE)-4)) SetProcessDPIAware();
    }
    make_dib();

    WNDCLASSEXW wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = wnd_proc;
    wc.hInstance = GetModuleHandleW(NULL);
    wc.lpszClassName = L"LVGLPreviewHost";
    wc.hCursor = LoadCursor(NULL, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
    RegisterClassExW(&wc);

    RECT rc = { 0, 0, g_w, g_h };
    AdjustWindowRect(&rc, WS_OVERLAPPEDWINDOW, FALSE);
    g_hwnd = CreateWindowExW(0, L"LVGLPreviewHost", L"LVGL Preview",
                             WS_OVERLAPPEDWINDOW,
                             CW_USEDEFAULT, CW_USEDEFAULT,
                             rc.right - rc.left, rc.bottom - rc.top,
                             NULL, NULL, wc.hInstance, NULL);
    if(!g_hwnd) {
        fprintf(stderr, "[host] cannot create the preview window (err %lu)\n", GetLastError());
        unload_ui();
        return 1;
    }
    /* Re-adjust window size for the monitor's actual DPI so scaled desktops
     * (150%/200%) get a 1:1 client area without title-bar clipping. */
    {
        UINT (WINAPI *get_dpi)(HWND) = user32
            ? (UINT (WINAPI *)(HWND))GetProcAddress(user32, "GetDpiForWindow")
            : NULL;
        BOOL (WINAPI *adjust_dpi)(LPRECT, DWORD, BOOL, DWORD, UINT) = user32
            ? (BOOL (WINAPI *)(LPRECT, DWORD, BOOL, DWORD, UINT))GetProcAddress(user32, "AdjustWindowRectExForDpi")
            : NULL;
        if(get_dpi && adjust_dpi) {
            UINT dpi = get_dpi(g_hwnd);
            RECT adj = { 0, 0, g_w, g_h };
            if(dpi > 0 && adjust_dpi(&adj, WS_OVERLAPPEDWINDOW, FALSE, 0, dpi)) {
                SetWindowPos(g_hwnd, NULL, 0, 0,
                             adj.right - adj.left, adj.bottom - adj.top,
                             SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
            }
        }
    }
    ShowWindow(g_hwnd, SW_SHOW);
    {
        RECT work, wr;
        int ww, wh, x, y;
        int remembered_topmost = 0;
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
        GetWindowRect(g_hwnd, &wr);
        ww = wr.right - wr.left;
        wh = wr.bottom - wr.top;
        /* Reopen where the user left it; only fall back to centering when
         * there is no remembered position (or it belongs to a monitor that
         * is no longer there). The remembered pin state is only used when
         * --topmost was not given on the command line. */
        if(load_window_pos(&x, &y, &remembered_topmost) != 0) {
            x = work.left + (work.right - work.left - ww) / 2;
            y = work.top + (work.bottom - work.top - wh) / 2;
        }
        else if(!g_topmost_forced) {
            g_topmost = remembered_topmost;
        }
        SetWindowPos(g_hwnd, HWND_TOP, x, y, 0, 0, SWP_NOSIZE | SWP_SHOWWINDOW);
    }
    SetForegroundWindow(g_hwnd);
    BringWindowToTop(g_hwnd);

    if(g_topmost) apply_topmost();
    g_hotkey_ok = RegisterHotKey(g_hwnd, 1, MOD_CONTROL | MOD_ALT, (UINT)'T');
    if(!g_hotkey_ok) {
        fprintf(stderr, "[host] cannot register Ctrl+Alt+T (err %lu)\n", GetLastError());
    }

    src_fingerprint(g_fp, sizeof(g_fp));
    if(g_sim_live && start_live_reader() != 0) {
        fprintf(stderr, "[host] failed to start live simulation stdin reader thread\n");
        g_sim_error = 1;
    }
    {
        int load = load_ui();
        if(load == -3) {
            printf("[host] initial ui.dll temporarily locked; will retry reload\n");
            set_title(L"reloading...");
        }
        else if(load != 0) {
            printf("[host] initial ui.dll load failed - fix the build then save again\n");
            /* Do not hot-loop on an unloadable ui.dll; wait for a changed stamp. */
            g_loaded_stamp = dll_stamp();
            /* -2 means load_ui already put a precise "unknown page" title up. */
            if(load != -2) set_title(L"reload failed (see build.log)");
        }
        else {
            set_title(g_sim_live ? (g_sim_error ? L"ready" : L"connecting sim...") : L"ready");
        }
    }

    /* Capture the VS environment in the background so the first save after
     * startup already rebuilds without vcvars. Non-MSVC toolchains (MinGW GCC,
     * Clang, zig cc) pass no --vcvars and invoke cmake --build directly. */
    if(g_vcvars[0]) {
        start_env_capture();
    }

    if(g_sim_trace[0] || g_sim_live) {
        SetTimer(g_hwnd, SIM_TIMER_ID, SIM_TIMER_MS, NULL);
    }

    LARGE_INTEGER freq, prev;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&prev);

    DWORD last_build_poll = 0;
    DWORD last_file_poll = 0;
    MSG msg;
    for(;;) {
        while(PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
            if(msg.message == WM_QUIT) goto done;
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        if(g_ptr_dirty) {
            g_ptr_dirty = 0;
            refresh_now(g_hwnd);
        }

        LARGE_INTEGER now;
        QueryPerformanceCounter(&now);
        uint32_t ms = (uint32_t)((now.QuadPart - prev.QuadPart) * 1000 / freq.QuadPart);
        prev = now;
        if(ms && !g_sim_active) {
            if(p_tick && p_tick(ms)) InvalidateRect(g_hwnd, NULL, FALSE);
        }

        DWORD tick = GetTickCount();
        if(g_building) {
            if(tick - last_build_poll >= BUILD_POLL_MS) {
                last_build_poll = tick;
                if(g_build_proc && WaitForSingleObject(g_build_proc, 0) == WAIT_OBJECT_0) {
                    finish_build();
                }
            }
        }
        else if(tick - last_file_poll >= FILE_POLL_MS) {
            last_file_poll = tick;
            poll_files();
        }
        poll_env_capture();
        Sleep(g_ptr_down ? 8 : 16);
    }
done:
    if(g_hwnd) KillTimer(g_hwnd, SIM_TIMER_ID);
    g_building = 0;
    /* Kill the compiler before releasing the lock: it must not keep writing
     * .ninja_deps / CMakeCache.txt after the directory is handed to someone
     * else. Both handles are also closed here, including a still-running
     * background vcvars capture. */
    if(g_build_proc) {
        stop_process_tree(g_build_proc, g_build_pid, 5000);
        CloseHandle(g_build_proc);
        g_build_proc = NULL;
        g_build_pid = 0;
    }
    if(g_env_proc) {
        stop_process_tree(g_env_proc, g_env_pid, 5000);
        CloseHandle(g_env_proc);
        g_env_proc = NULL;
        g_env_pid = 0;
    }
    release_build_lock();
    unload_ui();
    stop_live_reader();
    return 0;
}
