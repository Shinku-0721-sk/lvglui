// Headless real ui.dll pointer interaction integration test.
// Compiles a temporary UI project (ui.dll + preview.exe + shot.exe) through
// buildHost() and a tiny console-only Win32 probe executable (NO window is
// created or shown) that dynamically LoadLibraryW("ui.dll") and exercises
// ui_pointer_event across exports, ultra-fast click, switch toggle, long press,
// slider drag + edge clamping, list drag scrolling, and hot-reload mid-press
// detach/attach recovery.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { loadContext } from '../../core/context.mjs';
import { writeLvConf } from '../../core/kconfig.mjs';
import { findToolchain } from '../../core/toolchain.mjs';
import { buildHost } from '../../core/build.mjs';
import { resolveLvgl } from './helpers/fixture.mjs';

const EXPECTED_EXPORTS = [
  'ui_attach',
  'ui_tick',
  'ui_pixels',
  'ui_detach',
  'ui_page_total',
  'ui_page_name_at',
  'ui_set_page',
  'ui_page_index',
  'ui_goto_page',
  'ui_scroll',
  'ui_wheel',
  'ui_pointer_event',
  'ui_key_event',
  'ui_encoder_event',
  'ui_mem_info',
  'ui_mock_load_file',
  'ui_mock_clear',
  'ui_mock_emit_int',
  'ui_mock_emit_double',
  'ui_mock_emit_bool',
  'ui_mock_emit_str',
  'ui_sim_load_file',
  'ui_sim_clear',
  'ui_sim_reset',
  'ui_sim_step_to',
  'ui_sim_get_info',
  'ui_sim_set_tick_ms',
  'ui_sim_apply_live_json',
  'ui_mock_emit_drain_json',
];

const TEST_UI_C = `#include "lvgl.h"
#include "ui.h"

static int s_clicks;
static int s_longs;
static lv_obj_t * s_click_swatch;
static lv_obj_t * s_switch_swatch;
static lv_obj_t * s_hold_swatch;
static lv_obj_t * s_slider_swatch;
static lv_obj_t * s_scroll_swatch;
static lv_obj_t * s_scr2_scroll_swatch;

static lv_obj_t * make_swatch(lv_obj_t * parent, int x, int y)
{
    lv_obj_t * o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_pos(o, x, y);
    lv_obj_set_size(o, 16, 16);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(o, lv_color_make(0, 0, 0), 0);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_CLICKABLE);
    return o;
}

static void on_scr2_scroll(lv_event_t * e)
{
    lv_obj_t * list = lv_event_get_target_obj(e);
    int sy = (int)lv_obj_get_scroll_y(list);
    if(sy < 0) sy = 0;
    if(sy > 1023) sy = 1023;
    lv_obj_set_style_bg_color(s_scr2_scroll_swatch,
        lv_color_make(((sy >> 5) & 31) << 3, 0, (sy & 31) << 3), 0);
}

static void on_switch_screen_auto_del(lv_event_t * e)
{
    LV_UNUSED(e);
    lv_obj_t * scr2 = lv_obj_create(NULL);
    lv_obj_set_style_pad_all(scr2, 0, 0);
    lv_obj_set_style_bg_color(scr2, lv_color_make(0, 0, 0), 0);
    lv_obj_set_style_bg_opa(scr2, LV_OPA_COVER, 0);
    lv_obj_remove_flag(scr2, LV_OBJ_FLAG_SCROLLABLE);

    lv_obj_t * list2 = lv_obj_create(scr2);
    lv_obj_set_pos(list2, 10, 20);
    lv_obj_set_size(list2, 200, 200);
    lv_obj_set_style_pad_all(list2, 0, 0);
    lv_obj_set_style_pad_row(list2, 0, 0);
    lv_obj_set_flex_flow(list2, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_scroll_dir(list2, LV_DIR_VER);
    lv_obj_add_event_cb(list2, on_scr2_scroll, LV_EVENT_SCROLL, NULL);
    lv_obj_set_name(list2, "list_scr2");
    for(int i = 0; i < 16; i++) {
        lv_obj_t * row = lv_obj_create(list2);
        lv_obj_set_size(row, lv_pct(100), 40);
        lv_obj_remove_flag(row, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_t * lbl = lv_label_create(row);
        lv_label_set_text_fmt(lbl, "s2 row %d", i);
        lv_obj_center(lbl);
    }

    s_scr2_scroll_swatch = make_swatch(scr2, 124, 300);
    /* auto_del=true frees the initial screen that ui_attach cached in s_screen. */
    lv_screen_load_anim(scr2, LV_SCR_LOAD_ANIM_NONE, 0, 0, true);
}

static void on_click(lv_event_t * e)
{
    LV_UNUSED(e);
    s_clicks++;
    lv_obj_set_style_bg_color(s_click_swatch, lv_color_make((s_clicks & 31) << 3, 0, 0), 0);
}

static void on_switch(lv_event_t * e)
{
    lv_obj_t * sw = lv_event_get_target_obj(e);
    bool checked = lv_obj_has_state(sw, LV_STATE_CHECKED);
    lv_obj_set_style_bg_color(s_switch_swatch,
        checked ? lv_color_make(0, 252, 0) : lv_color_make(0, 0, 0), 0);
}

static void on_long_press(lv_event_t * e)
{
    LV_UNUSED(e);
    s_longs++;
    lv_obj_set_style_bg_color(s_hold_swatch, lv_color_make(0, 0, (s_longs & 31) << 3), 0);
}

static void on_slider(lv_event_t * e)
{
    lv_obj_t * sl = lv_event_get_target_obj(e);
    int v = (int)lv_slider_get_value(sl);
    if(v < 0) v = 0;
    if(v > 100) v = 100;
    lv_obj_set_style_bg_color(s_slider_swatch,
        lv_color_make(((v >> 2) & 31) << 3, 0, (v & 3) << 3), 0);
}

static void on_scroll(lv_event_t * e)
{
    lv_obj_t * list = lv_event_get_target_obj(e);
    int sy = (int)lv_obj_get_scroll_y(list);
    if(sy < 0) sy = 0;
    if(sy > 1023) sy = 1023;
    lv_obj_set_style_bg_color(s_scroll_swatch,
        lv_color_make(((sy >> 5) & 31) << 3, 0, (sy & 31) << 3), 0);
}

lv_obj_t * ui_start(lv_obj_t * parent)
{
    s_clicks = 0;
    s_longs = 0;

    lv_obj_t * root = parent ? parent : lv_obj_create(NULL);
    lv_obj_set_style_pad_all(root, 0, 0);
    lv_obj_set_style_bg_color(root, lv_color_make(0, 0, 0), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    /* Button at (10, 10, 80x36), center (50, 28) */
    lv_obj_t * btn = lv_button_create(root);
    lv_obj_set_pos(btn, 10, 10);
    lv_obj_set_size(btn, 80, 36);
    lv_obj_add_event_cb(btn, on_click, LV_EVENT_CLICKED, NULL);
    lv_obj_set_name(btn, "btn_click");

    /* Switch at (110, 14, 60x30), center (140, 29) */
    lv_obj_t * sw = lv_switch_create(root);
    lv_obj_set_pos(sw, 110, 14);
    lv_obj_set_size(sw, 60, 30);
    lv_obj_add_event_cb(sw, on_switch, LV_EVENT_VALUE_CHANGED, NULL);
    lv_obj_set_name(sw, "sw_toggle");

    /* Hold button at (10, 60, 80x36), center (50, 78) */
    lv_obj_t * hold = lv_button_create(root);
    lv_obj_set_pos(hold, 10, 60);
    lv_obj_set_size(hold, 80, 36);
    lv_obj_add_event_cb(hold, on_long_press, LV_EVENT_LONG_PRESSED, NULL);
    lv_obj_set_name(hold, "btn_hold");

    /* Button at (100, 60, 80x36), center (140, 78): loads scr2 with auto_del=true */
    lv_obj_t * next_btn = lv_button_create(root);
    lv_obj_set_pos(next_btn, 100, 60);
    lv_obj_set_size(next_btn, 80, 36);
    lv_obj_add_event_cb(next_btn, on_switch_screen_auto_del, LV_EVENT_CLICKED, NULL);
    lv_obj_set_name(next_btn, "btn_next_scr");

    /* Horizontal slider at (10, 110, 200x20), y center = 120 */
    lv_obj_t * slider = lv_slider_create(root);
    lv_obj_set_pos(slider, 10, 110);
    lv_obj_set_size(slider, 200, 20);
    lv_slider_set_range(slider, 0, 100);
    lv_slider_set_value(slider, 0, LV_ANIM_OFF);
    lv_obj_set_style_pad_all(slider, 0, LV_PART_MAIN);
    lv_obj_add_event_cb(slider, on_slider, LV_EVENT_VALUE_CHANGED, NULL);
    lv_obj_set_name(slider, "slider_val");

    /* Vertical scroll list at (10, 150, 200x120) */
    lv_obj_t * list = lv_obj_create(root);
    lv_obj_set_pos(list, 10, 150);
    lv_obj_set_size(list, 200, 120);
    lv_obj_set_style_pad_all(list, 0, 0);
    lv_obj_set_style_pad_row(list, 0, 0);
    lv_obj_set_flex_flow(list, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_scroll_dir(list, LV_DIR_VER);
    lv_obj_add_event_cb(list, on_scroll, LV_EVENT_SCROLL, NULL);
    lv_obj_set_name(list, "scroll_list");
    for(int i = 0; i < 12; i++) {
        lv_obj_t * row = lv_obj_create(list);
        lv_obj_set_size(row, lv_pct(100), 40);
        lv_obj_remove_flag(row, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_t * lbl = lv_label_create(row);
        lv_label_set_text_fmt(lbl, "row %d", i);
        lv_obj_center(lbl);
    }

    s_click_swatch  = make_swatch(root, 4,   300);
    s_switch_swatch = make_swatch(root, 28,  300);
    s_hold_swatch   = make_swatch(root, 52,  300);
    s_slider_swatch = make_swatch(root, 76,  300);
    s_scroll_swatch = make_swatch(root, 100, 300);
    lv_obj_set_name(s_click_swatch, "swatch_click");
    s_scr2_scroll_swatch = NULL;

    if(!parent) lv_screen_load(root);
    return root;
}
`;

const PROBE_C = `#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

typedef int (*fn_attach)(int, int);
typedef int (*fn_tick)(uint32_t);
typedef const void *(*fn_pixels)(int *, int *, uint32_t *);
typedef void (*fn_detach)(void);
typedef int (*fn_pointer)(int, int, int);
typedef int (*fn_wheel)(int, int, int, int);
typedef int (*fn_scroll)(const char *);
typedef int (*fn_sim_load)(const char *);
typedef void (*fn_sim_clear)(void);
typedef void (*fn_sim_reset)(void);
typedef int (*fn_sim_step_to)(uint32_t);
typedef int (*fn_sim_get_info)(uint32_t *, uint32_t *, uint32_t *, uint32_t *, uint32_t *);
typedef void (*fn_sim_set_tick_ms)(uint32_t);

static uint16_t sample_px(fn_pixels pixels, int x, int y)
{
    int w = 0, h = 0;
    uint32_t ver = 0;
    const uint16_t *fb = (const uint16_t *)pixels(&w, &h, &ver);
    if(!fb || x < 0 || x >= w || y < 0 || y >= h) return 0;
    return fb[y * w + x];
}

static int read_clicks(fn_pixels pixels)
{
    uint16_t p = sample_px(pixels, 12, 308);
    return (p >> 11) & 0x1F;
}

static int read_switch(fn_pixels pixels)
{
    uint16_t p = sample_px(pixels, 36, 308);
    return ((p >> 5) & 0x3F) >= 60 ? 1 : 0;
}

static int read_longs(fn_pixels pixels)
{
    uint16_t p = sample_px(pixels, 60, 308);
    return p & 0x1F;
}

static int read_slider(fn_pixels pixels)
{
    uint16_t p = sample_px(pixels, 84, 308);
    int r5 = (p >> 11) & 0x1F;
    int b5 = p & 0x1F;
    return (r5 << 2) | b5;
}

static int read_scroll_y(fn_pixels pixels)
{
    uint16_t p = sample_px(pixels, 108, 308);
    int r5 = (p >> 11) & 0x1F;
    int b5 = p & 0x1F;
    return (r5 << 5) | b5;
}

static int read_scr2_scroll_y(fn_pixels pixels)
{
    uint16_t p = sample_px(pixels, 132, 308);
    int r5 = (p >> 11) & 0x1F;
    int b5 = p & 0x1F;
    return (r5 << 5) | b5;
}

static int fail(const char *msg, int code)
{
    fprintf(stderr, "FAIL: %s (code=%d)\\n", msg, code);
    return code;
}

int wmain(int argc, wchar_t **argv)
{
    if(argc < 2) return fail("missing dll path", 2);
    HMODULE dll = LoadLibraryW(argv[1]);
    if(!dll) return fail("LoadLibraryW failed", (int)GetLastError());

    static const char *const k_exports[] = {
        "ui_attach", "ui_tick", "ui_pixels", "ui_detach",
        "ui_page_total", "ui_page_name_at", "ui_set_page", "ui_page_index",
        "ui_goto_page", "ui_scroll", "ui_wheel", "ui_pointer_event",
        "ui_key_event", "ui_encoder_event", "ui_mem_info",
        "ui_mock_load_file", "ui_mock_clear",
        "ui_mock_emit_int", "ui_mock_emit_double",
        "ui_mock_emit_bool", "ui_mock_emit_str",
        "ui_sim_load_file", "ui_sim_clear", "ui_sim_reset",
        "ui_sim_step_to", "ui_sim_get_info", "ui_sim_set_tick_ms"
    };
    for(size_t i = 0; i < sizeof(k_exports) / sizeof(k_exports[0]); i++) {
        if(!GetProcAddress(dll, k_exports[i])) {
            fprintf(stderr, "FAIL: missing export %s\\n", k_exports[i]);
            FreeLibrary(dll);
            return 3;
        }
    }

    fn_attach attach = (fn_attach)GetProcAddress(dll, "ui_attach");
    fn_tick tick = (fn_tick)GetProcAddress(dll, "ui_tick");
    fn_pixels pixels = (fn_pixels)GetProcAddress(dll, "ui_pixels");
    fn_detach detach = (fn_detach)GetProcAddress(dll, "ui_detach");
    fn_pointer pointer = (fn_pointer)GetProcAddress(dll, "ui_pointer_event");
    fn_wheel wheel = (fn_wheel)GetProcAddress(dll, "ui_wheel");
    fn_scroll scroll = (fn_scroll)GetProcAddress(dll, "ui_scroll");
    fn_sim_load sim_load = (fn_sim_load)GetProcAddress(dll, "ui_sim_load_file");
    fn_sim_clear sim_clear = (fn_sim_clear)GetProcAddress(dll, "ui_sim_clear");
    fn_sim_reset sim_reset = (fn_sim_reset)GetProcAddress(dll, "ui_sim_reset");
    fn_sim_step_to sim_step_to = (fn_sim_step_to)GetProcAddress(dll, "ui_sim_step_to");
    fn_sim_get_info sim_get_info = (fn_sim_get_info)GetProcAddress(dll, "ui_sim_get_info");
    fn_sim_set_tick_ms sim_set_tick_ms = (fn_sim_set_tick_ms)GetProcAddress(dll, "ui_sim_set_tick_ms");

    /* Before attach, ui_pointer_event must fail cleanly with negative value. */
    if(pointer(0, 0, 0) >= 0) return fail("ui_pointer_event succeeded before attach", 4);

    if(attach(240, 320) != 0) return fail("ui_attach failed", 5);
    for(int i = 0; i < 4; i++) tick(33);

    /* 1. Ultra-fast click (0ms between press and release) on button and switch. */
    if(pointer(50, 28, 1) != 0) return fail("fast click down failed", 6);
    if(pointer(50, 28, 0) != 0) return fail("fast click up failed", 7);
    tick(33);
    int clicks1 = read_clicks(pixels);
    if(clicks1 != 1) {
        fprintf(stderr, "FAIL: expected clicks=1 after fast click, got %d\\n", clicks1);
        return 8;
    }

    if(pointer(140, 29, 1) != 0) return fail("switch click down failed", 9);
    if(pointer(140, 29, 0) != 0) return fail("switch click up failed", 10);
    tick(33);
    int sw1 = read_switch(pixels);
    if(sw1 != 1) {
        fprintf(stderr, "FAIL: expected switch checked=1 after fast click, got %d\\n", sw1);
        return 11;
    }

    /* 2. Long press (>= 600ms held). */
    if(pointer(50, 78, 1) != 0) return fail("longpress down failed", 12);
    for(int elapsed = 0; elapsed < 660; elapsed += 33) {
        tick(33);
    }
    if(pointer(50, 78, 0) != 0) return fail("longpress up failed", 13);
    tick(33);
    int longs1 = read_longs(pixels);
    if(longs1 != 1) {
        fprintf(stderr, "FAIL: expected longs=1 after long press, got %d\\n", longs1);
        return 14;
    }

    /* 3. Slider drag across multiple steps to ~75%, then clamp past right edge to 100%. */
    if(pointer(15, 120, 1) != 0) return fail("slider down failed", 15);
    for(int x = 35; x <= 160; x += 25) {
        if(pointer(x, 120, 1) != 0) return fail("slider move failed", 16);
        tick(33);
    }
    if(pointer(160, 120, 0) != 0) return fail("slider up failed", 17);
    tick(33);
    int slider75 = read_slider(pixels);
    if(slider75 < 65 || slider75 > 85) {
        fprintf(stderr, "FAIL: expected slider near 75, got %d\\n", slider75);
        return 18;
    }

    if(pointer(160, 120, 1) != 0) return fail("slider clamp down failed", 19);
    if(pointer(320, 120, 1) != 0) return fail("slider clamp move failed", 20);
    tick(33);
    if(pointer(320, 120, 0) != 0) return fail("slider clamp up failed", 21);
    tick(33);
    int slider100 = read_slider(pixels);
    if(slider100 != 100) {
        fprintf(stderr, "FAIL: expected slider clamped to 100, got %d\\n", slider100);
        return 22;
    }

    /* 4. Drag scrollable list upward to scroll down (scrollY > 0). */
    if(pointer(100, 240, 1) != 0) return fail("scroll down failed", 23);
    for(int y = 220; y >= 155; y -= 13) {
        if(pointer(100, y, 1) != 0) return fail("scroll move failed", 24);
        tick(33);
    }
    if(pointer(100, 155, 0) != 0) return fail("scroll up failed", 25);
    tick(33);
    int scroll_rel = read_scroll_y(pixels);
    if(scroll_rel <= 0) {
        fprintf(stderr, "FAIL: expected scrollY > 0 after drag, got %d\\n", scroll_rel);
        return 26;
    }
    for(int i = 0; i < 6; i++) tick(33);
    int scroll_after = read_scroll_y(pixels);

    /* 5. Hot-reload safety: detach while pressed, re-attach, verify no stuck press. */
    if(pointer(50, 28, 1) != 0) return fail("reload press down failed", 27);
    detach();
    if(pointer(50, 28, 0) >= 0) return fail("ui_pointer_event succeeded after detach", 28);
    if(attach(240, 320) != 0) return fail("re-attach failed", 29);
    for(int i = 0; i < 3; i++) tick(33);
    int clicks_after_reload = read_clicks(pixels);
    if(clicks_after_reload != 0) {
        fprintf(stderr, "FAIL: stuck press fired after reload, clicks=%d\\n", clicks_after_reload);
        return 30;
    }
    if(pointer(50, 28, 1) != 0 || pointer(50, 28, 0) != 0) return fail("post-reload click failed", 31);
    tick(33);
    int clicks_post_reload = read_clicks(pixels);
    if(clicks_post_reload != 1) {
        fprintf(stderr, "FAIL: expected clicks=1 after post-reload click, got %d\\n", clicks_post_reload);
        return 32;
    }

    /* 6. P0-2: Switch screen via button click with auto_del=true destroying old s_screen,
          then call ui_wheel and ui_scroll on the new screen (must not UAF/crash). */
    if(pointer(140, 78, 1) != 0 || pointer(140, 78, 0) != 0) return fail("switch screen click failed", 33);
    for(int i = 0; i < 6; i++) tick(33);
    if(wheel(100, 120, 0, 80) != 0) return fail("ui_wheel after auto_del screen switch failed", 34);
    for(int i = 0; i < 12; i++) tick(33);
    int scr2_wheel = read_scr2_scroll_y(pixels);
    if(scr2_wheel <= 0) {
        fprintf(stderr, "FAIL: expected scr2 wheel scrollY > 0, got %d\\n", scr2_wheel);
        return 35;
    }
    if(scroll("list_scr2=160") != 0) return fail("ui_scroll after auto_del screen switch failed", 36);
    tick(33);
    int scr2_scroll = read_scr2_scroll_y(pixels);
    if(scr2_scroll < 150 || scr2_scroll > 170) {
        fprintf(stderr, "FAIL: expected scr2 scrollY near 160, got %d\\n", scr2_scroll);
        return 37;
    }

    detach();
    /* 7. M25a: exercise ui_sim_* ABI headlessly against an optional trace arg. */
    if(argc >= 3) {
        char trace_utf8[2048];
        if(WideCharToMultiByte(CP_UTF8, 0, argv[2], -1, trace_utf8, (int)sizeof(trace_utf8), NULL, NULL) <= 0) {
            return fail("trace path UTF-8 conversion failed", 38);
        }
        if(sim_step_to(0u) >= 0) return fail("ui_sim_step_to succeeded before load", 39);
        if(sim_load(trace_utf8) != 0) return fail("ui_sim_load_file failed", 40);
        /* Atomic load failure must keep the previously loaded valid trace intact. */
        if(sim_load("Z:\\definitely_missing_sim_trace.json") == 0) return fail("missing trace unexpectedly loaded", 41);
        uint32_t cur = 0, dur = 0, tms = 0, evs = 0, drop = 0;
        if(sim_get_info(&cur, &dur, &tms, &evs, &drop) != 0 || dur != 100u || tms != 16u || evs != 2u) {
            fprintf(stderr, "FAIL: unexpected ui_sim_get_info cur=%u dur=%u tms=%u evs=%u\\n", cur, dur, tms, evs);
            return 42;
        }
        /* M25c P0-1: stepping forward while detached must fail immediately instead of looping. */
        if(sim_step_to(50u) != -1) return fail("ui_sim_step_to(50) while detached did not return -1", 48);
        /* M25c P1-2: ui_sim_set_tick_ms overrides tickMs cleanly. */
        sim_set_tick_ms(10u);
        if(sim_get_info(&cur, &dur, &tms, &evs, &drop) != 0 || tms != 10u) {
            fprintf(stderr, "FAIL: expected tms==10 after ui_sim_set_tick_ms(10), got %u\\n", tms);
            return 49;
        }
        sim_set_tick_ms(16u);
        if(attach(240, 320) != 0) return fail("sim attach failed", 43);
        if(sim_step_to(50u) != 1) return fail("expected ui_sim_step_to(50)==1", 44);
        if(sim_step_to(100u) != 0) return fail("expected ui_sim_step_to(100)==0", 45);
        if(sim_get_info(&cur, &dur, &tms, &evs, &drop) != 0 || cur != 100u) {
            fprintf(stderr, "FAIL: expected cur==100 after step_to(100), got %u\\n", cur);
            return 46;
        }
        sim_reset();
        detach();
        /* M25c P0-1: after detach, stepping forward must fail immediately instead of looping. */
        if(sim_step_to(50u) != -1) return fail("ui_sim_step_to(50) after detach did not return -1", 50);
        sim_clear();
        if(sim_get_info(&cur, &dur, &tms, &evs, &drop) == 0) return fail("ui_sim_get_info succeeded after clear", 47);
    }
    FreeLibrary(dll);
    printf("OK exports=23 clicks=%d switch=%d longs=%d slider75=%d slider100=%d scrollRel=%d scrollAfter=%d postReloadClicks=%d scr2Wheel=%d scr2Scroll=%d\\n",
           clicks1, sw1, longs1, slider75, slider100, scroll_rel, scroll_after, clicks_post_reload, scr2_wheel, scr2_scroll);
    return 0;
}
`;

function createTempProject(tmpDir, lvglDir) {
  const idfDir = path.join(tmpDir, 'idf');
  const projectDir = path.join(tmpDir, 'project');
  const appUiDir = path.join(projectDir, 'components', 'app_ui');
  fs.mkdirSync(path.join(idfDir, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(idfDir, 'components', 'esp_common', 'include'), { recursive: true });
  fs.writeFileSync(path.join(idfDir, 'tools', 'idf.py'), '');
  fs.writeFileSync(
    path.join(idfDir, 'components', 'esp_common', 'include', 'esp_idf_version.h'),
    '#define ESP_IDF_VERSION_MAJOR 6\n#define ESP_IDF_VERSION_MINOR 1\n#define ESP_IDF_VERSION_PATCH 0\n',
  );

  fs.mkdirSync(path.join(appUiDir, 'include'), { recursive: true });
  fs.mkdirSync(path.join(appUiDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'main'), { recursive: true });

  fs.writeFileSync(
    path.join(projectDir, 'CMakeLists.txt'),
    'cmake_minimum_required(VERSION 3.16)\nproject(pointer_probe)\n',
  );
  fs.writeFileSync(
    path.join(projectDir, 'sdkconfig'),
    'CONFIG_LV_USE_OBJ_NAME=y\nCONFIG_LV_USE_SLIDER=y\nCONFIG_LV_USE_SWITCH=y\nCONFIG_LV_USE_BUTTON=y\nCONFIG_LV_USE_LABEL=y\n',
  );
  fs.writeFileSync(path.join(projectDir, 'main', 'app_main.c'), 'void app_main(void) {}\n');
  fs.writeFileSync(path.join(appUiDir, 'CMakeLists.txt'), 'idf_component_register(SRCS "src/ui.c" INCLUDE_DIRS "include")\n');
  fs.writeFileSync(path.join(appUiDir, 'include', 'ui.h'), '#pragma once\n#include "lvgl.h"\nlv_obj_t * ui_start(lv_obj_t * parent);\n');
  fs.writeFileSync(path.join(appUiDir, 'src', 'ui.c'), TEST_UI_C);
  fs.writeFileSync(
    path.join(projectDir, 'lvglui.json'),
    JSON.stringify({
      schema: 1,
      idfPath: idfDir,
      lvglDir,
      uiDir: 'components/app_ui',
      entry: 'ui_start',
      display: { width: 240, height: 320, colorDepth: 16 },
      build: { dir: '.lvglui/build' },
    }, null, 2),
  );
  return projectDir;
}

function compileProbe(tc, probeC, probeExe, tmpDir) {
  if (tc.kind === 'msvc') {
    const cmdFile = path.join(tmpDir, 'build-probe.cmd');
    const script = [
      '@echo off',
      `call "${tc.vcvars}" >nul || exit /b 1`,
      `cl /nologo /O2 /Fe:"${probeExe}" "${probeC}"`,
      '',
    ].join('\r\n');
    fs.writeFileSync(cmdFile, script, 'ascii');
    const res = spawnSync('cmd.exe', ['/c', cmdFile], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `MSVC probe compile failed:\n${res.stdout}\n${res.stderr}`);
    return;
  }

  const args = ['-O2', '-municode', '-o', probeExe, probeC];
  if (tc.kind === 'gcc') args.push('-static-libgcc', '-static');
  const res = spawnSync(tc.cc, args, {
    cwd: tmpDir,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, `${tc.kind} probe compile failed:\n${res.stdout}\n${res.stderr}`);
}

function checkNoMinGwDllDeps(tc, binaries) {
  if (tc.kind !== 'gcc') return;
  const objdump = path.join(path.dirname(tc.cc), 'objdump.exe');
  if (!fs.existsSync(objdump)) return;
  for (const bin of binaries) {
    const res = spawnSync(objdump, ['-p', bin], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `objdump failed on ${bin}: ${res.stderr}`);
    const dlls = [...res.stdout.matchAll(/DLL Name:\s*(\S+)/gi)].map((m) => m[1]);
    const external = dlls.filter((name) => /libgcc|libwinpthread|libstdc\+\+|mingw/i.test(name));
    assert.deepEqual(external, [], `${path.basename(bin)} has external MinGW DLL dependencies: ${external.join(', ')}`);
  }
}

const lvgl = resolveLvgl();

test('ui.dll exports ui_pointer_event and handles click, longpress, drag, scroll and reload headlessly', {
  skip: process.platform !== 'win32' ? 'Win32 ui.dll probe is Windows-only' : lvgl.skip,
  timeout: 15 * 60 * 1000,
}, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvglui-preview-ptr-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const projectDir = createTempProject(tmpDir, lvgl.dir);
  const ctx = loadContext({ projectDir });
  assert.ok(ctx.ok, `loadContext failed:\n${ctx.problems.join('\n')}`);
  writeLvConf({ sdkconfig: ctx.sdkconfig, lvglDir: ctx.lvgl.dir, out: ctx.lvConfPath });

  const tc = findToolchain({ root: ctx.root, config: ctx.config, idf: ctx.idf, env: process.env });
  if (!tc.ok) {
    const message = `toolchain unavailable: ${tc.problems.join('; ')}`;
    if (process.env.LVGLUI_TEST_REQUIRE === '1') assert.fail(message);
    t.skip(message);
    return;
  }

  const build = buildHost({
    ...ctx,
    toolchain: {
      kind: tc.kind,
      cc: tc.cc,
      ar: tc.ar,
      vcvars: tc.vcvars,
      cmake: tc.cmake,
      ninja: tc.ninja,
      version: tc.version,
      target: tc.target,
    },
  });
  if (!build.ok) {
    let log = build.stderr;
    try {
      log = fs.readFileSync(build.logPath, 'utf8');
    } catch {
      // fall back to captured stderr
    }
    assert.fail(`buildHost failed (exit ${build.exitCode}):\n${log.slice(-4000)}`);
  }

  const dllPath = path.join(ctx.buildDir, 'ui.dll');
  const previewExe = path.join(ctx.buildDir, 'preview.exe');
  const shotExe = path.join(ctx.buildDir, 'shot.exe');
  assert.ok(fs.existsSync(dllPath), 'ui.dll was not built');
  assert.ok(fs.existsSync(previewExe), 'preview.exe was not built');
  assert.ok(fs.existsSync(shotExe), 'shot.exe was not built');

  // Verify GCC binaries carry zero external MinGW runtime DLL dependencies.
  checkNoMinGwDllDeps(tc, [dllPath, previewExe, shotExe]);

  // Compile and run headless probe without any window and with clean System32 PATH.
  const probeC = path.join(tmpDir, 'probe.c');
  const probeExe = path.join(tmpDir, 'probe.exe');
  fs.writeFileSync(probeC, PROBE_C, 'ascii');
  compileProbe(tc, probeC, probeExe, tmpDir);

  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const cleanEnv = {
    ...process.env,
    PATH: `${path.join(sysRoot, 'System32')};${sysRoot}`,
  };
  const tracePath = path.join(tmpDir, 'probe-sim-trace.json');
  fs.writeFileSync(tracePath, JSON.stringify({
    protocol: 'lvglui-sim-v1',
    durationMs: 100,
    tickMs: 16,
    events: [
      { t: 0, set: { temp: 21.5 }, push: [{ topic: 'pulse', value: 10 }] },
      { t: 60, set: { temp: 24.0 }, push: [{ topic: 'pulse', value: 20 }] },
    ],
  }), 'utf8');

  const run = spawnSync(probeExe, [dllPath, tracePath], {
    cwd: tmpDir,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(
    run.status,
    0,
    `headless ui.dll probe failed (status ${run.status}):\nstdout: ${run.stdout}\nstderr: ${run.stderr}`,
  );
  const lastLine = String(run.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).at(-1);
  assert.match(
    lastLine,
    /^OK exports=23 clicks=1 switch=1 longs=1 slider75=\d+ slider100=100 scrollRel=[1-9]\d* scrollAfter=\d+ postReloadClicks=1 scr2Wheel=[1-9]\d* scr2Scroll=\d+$/,
    `unexpected probe output: ${JSON.stringify(run.stdout)}`,
  );

  // M25a: headless preview.exe invalid-arg checks (must exit 2 BEFORE CreateWindowExW; zero GUI popup).
  for (const badArgs of [
    ['--sim-speed', '99'],
    ['--sim-speed', '0.1'],
    ['--tick-ms', '0'],
    ['--tick-ms', '34'],
  ]) {
    const pv = spawnSync(previewExe, badArgs, {
      cwd: tmpDir,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(
      pv.status,
      2,
      `preview.exe ${badArgs.join(' ')} expected exit 2, got ${pv.status}\nstdout: ${pv.stdout}\nstderr: ${pv.stderr}`,
    );
    assert.ok(String(pv.stderr ?? '').trim().length > 0, `expected stderr message for preview.exe ${badArgs.join(' ')}`);
  }
  const scrollMatch = lastLine.match(/scrollRel=(\d+)\s+scrollAfter=(\d+)/);
  assert.ok(scrollMatch && Number(scrollMatch[2]) > Number(scrollMatch[1]),
    `expected scroll inertia to continue after release: ${lastLine}`);

  // P1-8 (C side): verify shot.exe's ui_dump_tree exports "clickable":true only for clickable widgets.
  const rawPath = path.join(ctx.buildDir, '.ptr-probe.bin');
  const treePath = path.join(tmpDir, 'tree.json');
  const shotRun = spawnSync(
    shotExe,
    ['--raw', rawPath, '--frames', '2', '--tree', treePath],
    { cwd: tmpDir, env: cleanEnv, encoding: 'utf8', timeout: 60_000, windowsHide: true },
  );
  assert.equal(shotRun.status, 0, `shot.exe tree dump failed:\n${shotRun.stdout}\n${shotRun.stderr}`);
  const tree = JSON.parse(fs.readFileSync(treePath, 'utf8'));
  const findNode = (node, name) => {
    if (!node || typeof node !== 'object') return null;
    if (node.name === name) return node;
    for (const child of Array.isArray(node.children) ? node.children : []) {
      const hit = findNode(child, name);
      if (hit) return hit;
    }
    return null;
  };
  for (const clickableName of ['btn_click', 'sw_toggle', 'btn_hold', 'btn_next_scr']) {
    const node = findNode(tree.root, clickableName);
    assert.ok(node, `missing node ${clickableName} in tree.json`);
    assert.equal(node.clickable, true, `${clickableName} must export clickable:true`);
  }
  const swatchNode = findNode(tree.root, 'swatch_click');
  assert.ok(swatchNode, 'missing swatch_click in tree.json');
  assert.equal(Object.hasOwn(swatchNode, 'clickable'), false, 'non-clickable swatch must omit clickable');

  // Double-check host/ui.def matches our checked export list.
  const defText = fs.readFileSync(path.resolve(import.meta.dirname, '../../host/ui.def'), 'utf8');
  const defExports = defText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('LIBRARY') && !line.startsWith('EXPORTS') && !line.startsWith(';'));
  assert.deepEqual(defExports, EXPECTED_EXPORTS);
});
