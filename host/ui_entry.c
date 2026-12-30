/**
 * @file ui_entry.c
 * @brief PC 宿主 ABI：把固件里的那一份界面，在 PC 上跑起来。
 *
 * 这个文件属于「工具」，不属于「界面」。它只做四件事：
 *   ui_attach / ui_tick / ui_pixels / ui_detach
 * 外加一个调试用的 ui_dump_tree（把当前控件树写成 JSON，给 agent 看）。
 * 界面本身来自 LVGLUI_UI_DIR（默认 components/app_ui）里的 .c —— 与固件
 * 编译的是同一批文件，所以预览与真机不可能对不上。
 *
 * 入口函数由 CMake 传进来：-DLVGLUI_ENTRY=home_create
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lvgl.h"
#include "ui_host.h"
#include "ui_mock.h"
#include "path_utf8.h"
#include "core/lv_obj_class_private.h"

#ifndef LVGLUI_ENTRY
#error "LVGLUI_ENTRY 未定义：CLI 没找到界面入口函数（形如 lv_obj_t * home_create(lv_obj_t *)）"
#endif

/* 界面入口的声明：签名固定，函数名来自上面的宏。用 extern 而不是包含
   ui.h，这样旧的 sensor_ui_create 也能直接作为入口编译。 */
extern lv_obj_t * LVGLUI_ENTRY(lv_obj_t * parent);
#ifdef LVGLUI_FONT_APPLY
extern void lvglui_apply_font(lv_obj_t * root);
#endif
#ifdef LVGLUI_HAS_PAGES
/* 页面契约（可选）：与 ui_entry.c 之间只传函数指针，不共享结构体。 */
extern int ui_page_count(void);
extern const char * ui_page_name(int index);
extern lv_obj_t * ui_page_show(int index, lv_obj_t * parent);
#endif

#define MAX_TREE_DEPTH 16
#define MAX_TREE_NODES 500
#define MAX_TEXT_BYTES 256

static lv_obj_t * s_screen;
/* 预览切页时缓存每页的根屏；见 ui_goto_page() 里不删旧屏的理由。 */
static lv_obj_t ** s_page_screens;
static int s_page_screens_n;
static lv_display_t * s_disp;
static uint8_t * s_fb;
static uint32_t s_version;
static int s_width;
static int s_height;
static bool s_attached;
static uint32_t s_virtual_time_ms;
static ui_sim_hook_t s_sim_hook;
static ui_advance_fn_t s_advance_fn;
static int s_tick_ms = 33;
/* -1 = 走 LVGLUI_ENTRY（单入口老路子）；>=0 = 走 ui_page_show(index)。 */
static int s_page = -1;

#if LV_USE_OBJ_NAME
/* 把树里所有设过名字的控件打印出来：固件那边靠 lv_obj_find_by_name 找它们，
   名字打错在真机上是"界面能显示但点了没反应"，没有任何报错。 */
static void dump_names(lv_obj_t * obj, int depth)
{
    uint32_t n = lv_obj_get_child_count(obj);
    for(uint32_t i = 0; i < n; i++) {
        lv_obj_t * child = lv_obj_get_child(obj, (int32_t)i);
        const char * name = lv_obj_get_name(child);
        if(name && name[0]) printf("[ui] name %*s%s\n", depth * 2, "", name);
        dump_names(child, depth + 1);
    }
}
#endif

/* 从 `limit` 字节处截断，但不把 UTF-8 多字节序列切成半个。 */
static size_t utf8_limit(const char * s, size_t limit)
{
    size_t n = 0;
    while(n < limit && s[n]) n++;
    if(!s[n]) return n; /* 没截断 */

    size_t end = n;
    while(end > 0 && (((unsigned char)s[end - 1]) & 0xC0) == 0x80) end--;
    if(end > 0) {
        unsigned char lead = (unsigned char)s[end - 1];
        size_t need = 1;
        if((lead & 0xF8) == 0xF0) need = 4;
        else if((lead & 0xF0) == 0xE0) need = 3;
        else if((lead & 0xE0) == 0xC0) need = 2;
        if(end - 1 + need > n) n = end - 1;
    }
    return n;
}

static void json_escape_n(FILE * f, const char * s, size_t n)
{
    if(!s) return;
    for(size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch(c) {
            case '"':  fputs("\\\"", f); break;
            case '\\': fputs("\\\\", f); break;
            case '\n': fputs("\\n", f); break;
            case '\r': fputs("\\r", f); break;
            case '\t': fputs("\\t", f); break;
            default:
                if(c < 0x20) fprintf(f, "\\u%04x", (unsigned)c);
                else fputc(c, f);
        }
    }
}

static void json_escape(FILE * f, const char * s)
{
    if(!s) return;
    json_escape_n(f, s, strlen(s));
}

static void json_string_n(FILE * f, const char * s, size_t n)
{
    fputc('"', f);
    json_escape_n(f, s, n);
    fputc('"', f);
}

static void json_string(FILE * f, const char * s)
{
    fputc('"', f);
    json_escape(f, s);
    fputc('"', f);
}

/*
 * 从当前 RGB565 帧缓冲 s_fb 中均匀采样最多 256 个像素，用 64 槽位频次表找众数
 * 作为 label 背后的真实主背景色（跳过抗锯齿笔画像素，纯色/半透明/渐变背景都稳）。
 */
static bool sample_label_bg_rgb565(int x0, int y0, int x1, int y1, uint16_t fg565,
                                   uint8_t * out_r, uint8_t * out_g, uint8_t * out_b)
{
    if(!s_fb || s_width <= 0 || s_height <= 0) return false;
    int cw = x1 - x0;
    int ch = y1 - y0;
    if(cw < 2 || ch < 2) return false;

    int cols = cw < 16 ? cw : 16;
    int rows = ch < 16 ? ch : 16;

    enum { MAX_BUCKETS = 64 };
    uint16_t vals[MAX_BUCKETS];
    uint16_t counts[MAX_BUCKETS];
    int n_buckets = 0;
    int total_samples = 0;

    const uint16_t * fb16 = (const uint16_t *)s_fb;
    for(int r = 0; r < rows; r++) {
        int y = y0 + ((2 * r + 1) * ch) / (2 * rows);
        if(y < y0) y = y0;
        if(y >= y1) y = y1 - 1;
        const uint16_t * row_ptr = fb16 + (size_t)y * (size_t)s_width;
        for(int c = 0; c < cols; c++) {
            int x = x0 + ((2 * c + 1) * cw) / (2 * cols);
            if(x < x0) x = x0;
            if(x >= x1) x = x1 - 1;
            uint16_t px = row_ptr[x];
            total_samples++;
            int found = -1;
            for(int b = 0; b < n_buckets; b++) {
                if(vals[b] == px) {
                    found = b;
                    break;
                }
            }
            if(found >= 0) {
                counts[found]++;
            }
            else if(n_buckets < MAX_BUCKETS) {
                vals[n_buckets] = px;
                counts[n_buckets] = 1;
                n_buckets++;
            }
        }
    }

    if(n_buckets == 0 || total_samples == 0) return false;
    int best = 0;
    for(int b = 1; b < n_buckets; b++) {
        if(counts[b] > counts[best]) best = b;
    }
    /* Heavy/compact glyphs can occupy >50% of the sampled label box. When the
     * mode equals the foreground color, prefer a non-foreground runner-up that
     * accounts for >=15% of samples; otherwise (85%+ foreground) it is genuinely
     * invisible same-color text and must still trigger low-contrast. */
    if(vals[best] == fg565) {
        int second = -1;
        for(int b = 0; b < n_buckets; b++) {
            if(b == best || vals[b] == fg565) continue;
            if(second < 0 || counts[b] > counts[second]) second = b;
        }
        if(second >= 0 && (uint32_t)counts[second] * 100u >= (uint32_t)total_samples * 15u) {
            best = second;
        }
    }
    uint16_t p = vals[best];
    *out_r = (uint8_t)(((p >> 11) & 31) * 255 / 31);
    *out_g = (uint8_t)(((p >> 5) & 63) * 255 / 63);
    *out_b = (uint8_t)((p & 31) * 255 / 31);
    return true;
}

/*
 * 递归写一个节点。返回是否写入了内容：调用方只在实际写入的兄弟节点之间
 * 写逗号，这样深度/数量上限触发时不会留下悬空逗号。
 *
 * `truncated` 在任何一个子节点因为深度或数量上限被丢弃时置 true：宿主静默
 * 截断会让 core/render.mjs 误以为拿到的是完整树。
 */
static bool dump_node(FILE * f, lv_obj_t * obj, int depth, int * count,
                      bool * truncated, bool ancestor_hidden)
{
    if(!obj) return false;
    if(depth > MAX_TREE_DEPTH || *count >= MAX_TREE_NODES) {
        if(truncated) *truncated = true;
        return false;
    }
    (*count)++;

    const lv_obj_class_t * cls = lv_obj_get_class(obj);
    const char * cls_name = (cls && cls->name) ? cls->name : "";
    const char * name = "";
#if LV_USE_OBJ_NAME
    const char * obj_name = lv_obj_get_name(obj);
    if(obj_name) name = obj_name;
#endif
    bool self_hidden = lv_obj_has_flag(obj, LV_OBJ_FLAG_HIDDEN);
    bool is_hidden = ancestor_hidden || self_hidden;

    fputs("{\"name\":", f);
    json_string(f, name);
    fputs(",\"cls\":", f);
    json_string(f, cls_name);
    lv_area_t coords;
    lv_obj_get_coords(obj, &coords);
    fprintf(f, ",\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d,\"absX\":%d,\"absY\":%d"
            ",\"selfW\":%d,\"selfH\":%d,\"overflow\":%s,\"scrollable\":%s,\"hidden\":%s",
            (int)lv_obj_get_x(obj), (int)lv_obj_get_y(obj),
            (int)lv_obj_get_width(obj), (int)lv_obj_get_height(obj),
            (int)coords.x1, (int)coords.y1,
            (int)lv_obj_get_self_width(obj), (int)lv_obj_get_self_height(obj),
            lv_obj_has_flag(obj, LV_OBJ_FLAG_OVERFLOW_VISIBLE) ? "true" : "false",
            lv_obj_has_flag(obj, LV_OBJ_FLAG_SCROLLABLE) ? "true" : "false",
            self_hidden ? "true" : "false");
    if(lv_obj_has_flag(obj, LV_OBJ_FLAG_CLICKABLE)) {
        fputs(",\"clickable\":true", f);
    }
    /* Scroll offsets let an agent verify drag/swipe effects on scrollable
       containers without guessing from pixel diffs. */
    if(lv_obj_has_flag(obj, LV_OBJ_FLAG_SCROLLABLE)) {
        fprintf(f, ",\"scrollX\":%d,\"scrollY\":%d",
                (int)lv_obj_get_scroll_x(obj), (int)lv_obj_get_scroll_y(obj));
    }

    if(strcmp(cls_name, "lv_label") == 0) {
        const char * text = lv_label_get_text(obj);
        if(!text) text = "";
        fputs(",\"text\":", f);
        json_string_n(f, text, utf8_limit(text, MAX_TEXT_BYTES));
#if LV_USE_LABEL
        if(!is_hidden && lv_obj_check_type(obj, &lv_label_class) && text[0] != '\0'
           && s_fb != NULL && lv_obj_get_style_text_opa(obj, LV_PART_MAIN) >= 128) {
            int x0 = (int)coords.x1 < 0 ? 0 : (int)coords.x1;
            int y0 = (int)coords.y1 < 0 ? 0 : (int)coords.y1;
            int x1 = (int)coords.x2 + 1 > s_width ? s_width : (int)coords.x2 + 1;
            int y1 = (int)coords.y2 + 1 > s_height ? s_height : (int)coords.y2 + 1;
            lv_color_t fg = lv_obj_get_style_text_color(obj, LV_PART_MAIN);
            uint16_t fg565 = (uint16_t)(((fg.red & 0xF8u) << 8) | ((fg.green & 0xFCu) << 3) | (fg.blue >> 3));
            uint8_t bg_r = 0, bg_g = 0, bg_b = 0;
            if(sample_label_bg_rgb565(x0, y0, x1, y1, fg565, &bg_r, &bg_g, &bg_b)) {
                fprintf(f, ",\"textColor\":\"#%02x%02x%02x\",\"bgColor\":\"#%02x%02x%02x\"",
                        (unsigned)fg.red, (unsigned)fg.green, (unsigned)fg.blue,
                        (unsigned)bg_r, (unsigned)bg_g, (unsigned)bg_b);
            }
        }
#endif
    }
    else if(strcmp(cls_name, "lv_slider") == 0 || strcmp(cls_name, "lv_bar") == 0) {
        fprintf(f, ",\"value\":%d", (int)lv_bar_get_value(obj));
    }
    else if(strcmp(cls_name, "lv_switch") == 0) {
        fprintf(f, ",\"checked\":%s",
                lv_obj_has_state(obj, LV_STATE_CHECKED) ? "true" : "false");
    }

    fputs(",\"children\":[", f);
    bool first = true;
    uint32_t n = lv_obj_get_child_count(obj);
    for(uint32_t i = 0; i < n; i++) {
        lv_obj_t * child = lv_obj_get_child(obj, (int32_t)i);
        if(!child) continue;
        /* 与 dump_node 的早退条件保持一致，保证下面这行逗号后一定有节点；
           跳过的子节点意味着这棵树不是完整的。 */
        if(depth + 1 > MAX_TREE_DEPTH) {
            if(truncated) *truncated = true;
            break;
        }
        if(*count >= MAX_TREE_NODES) {
            if(truncated) *truncated = true;
            break;
        }
        if(!first) fputc(',', f);
        first = false;
        dump_node(f, child, depth + 1, count, truncated, is_hidden);
    }
    fputs("]}", f);
    return true;
}

void ui_dump_tree(const char * path)
{
    if(!path) return;
    FILE * f = lvglui_fopen_utf8(path, L"wb");
    if(!f) return;

    int count = 0;
    bool truncated = false;
    fputs("{\"root\":", f);
    lv_obj_t * root = lv_screen_active();
    if(root) dump_node(f, root, 0, &count, &truncated, false);
    else fputs("null", f);
    fprintf(f, ",\"nodes\":%d,\"truncated\":%s}", count, truncated ? "true" : "false");
    fclose(f);
}

int ui_page_total(void)
{
#ifdef LVGLUI_HAS_PAGES
    int n = ui_page_count();
    return n > 0 ? n : 0;
#else
    return 0;
#endif
}

const char * ui_page_name_at(int index)
{
#ifdef LVGLUI_HAS_PAGES
    if(index < 0 || index >= ui_page_total()) return NULL;
    const char * name = ui_page_name(index);
    return (name && name[0]) ? name : NULL;
#else
    (void)index;
    return NULL;
#endif
}

int ui_set_page(int index)
{
    if(index < -1) return -1;
#ifdef LVGLUI_HAS_PAGES
    if(index >= ui_page_total()) return -1;
#else
    if(index >= 0) return -1;
#endif
    s_page = index;
    return 0;
}

int ui_page_index(const char * name)
{
#ifdef LVGLUI_HAS_PAGES
    if(!name || !name[0]) return -1;
    int total = ui_page_total();
    for(int i = 0; i < total; i++) {
        const char * page = ui_page_name(i);
        if(page && strcmp(page, name) == 0) return i;
    }
#else
    (void)name;
#endif
    return -1;
}

/* 实时预览切页：每页建一次、之后复用缓存的屏幕。
   不删旧屏：页面可能创建了不挂在屏幕对象下的 lv_timer，删屏会让它的回调
   在下一拍访问已释放的控件。缓存的上限是"页数"，不会随按键次数增长。 */
int ui_goto_page(int index)
{
    if(!s_attached) return -1;
#ifdef LVGLUI_HAS_PAGES
    int total = ui_page_total();
    if(index < 0 || index >= total) return -1;

    lv_obj_t * next = NULL;
    if(s_page_screens && index < s_page_screens_n) next = s_page_screens[index];
    if(!next) {
        next = ui_page_show(index, NULL);
        if(!next) return -1;
        if(s_page_screens && index < s_page_screens_n) s_page_screens[index] = next;
    }
    if(next != lv_screen_active()) lv_screen_load(next);
    s_screen = next;
    s_page = index;
#ifdef LVGLUI_FONT_APPLY
    lvglui_apply_font(next);
#endif
    lv_refr_now(s_disp);
    s_version++;
    return 0;
#else
    (void)index;
    return -1;
#endif
}

/* ---- 滚动 --------------------------------------------------------------
 * LVGL 只画可视区：滚动容器超出视口的部分被裁剪，不会进入帧缓冲。所以
 * “滚到某个位置再截图”不需要新的渲染路径，只要移动滚动偏移，得到的就是
 * 固件在同一偏移下的同一批像素。 */

static bool vertical_scrollable(lv_obj_t * obj)
{
    return lv_obj_has_flag(obj, LV_OBJ_FLAG_SCROLLABLE)
           && (lv_obj_get_scroll_dir(obj) & LV_DIR_VER) != 0;
}

static bool has_vertical_overflow(lv_obj_t * obj)
{
    return lv_obj_get_scroll_top(obj) > 0 || lv_obj_get_scroll_bottom(obj) > 0;
}

/* 深度优先找第一个“能竖着滚、且有内容可滚”的对象。 */
static lv_obj_t * first_scrollable(lv_obj_t * obj)
{
    if(!obj) return NULL;
    if(vertical_scrollable(obj) && has_vertical_overflow(obj)) return obj;
    uint32_t n = lv_obj_get_child_count(obj);
    for(uint32_t i = 0; i < n; ++i) {
        lv_obj_t * found = first_scrollable(lv_obj_get_child(obj, (int32_t)i));
        if(found) return found;
    }
    return NULL;
}

static bool has_horizontal_overflow(lv_obj_t * obj)
{
    return lv_obj_get_scroll_left(obj) > 0 || lv_obj_get_scroll_right(obj) > 0;
}

/* (x,y) 处最深的、在当前滚动方向上确实有内容可滚的对象。不用 lv_obj_hit_test：
   它要求 CLICKABLE，而滚动容器本身常常不可点击。同时检查 overflow，避免
   LVGL 9 默认带 SCROLLABLE 的 lv_label 等无溢出子控件吞掉滚轮事件。 */
static lv_obj_t * scrollable_at(lv_obj_t * obj, const lv_point_t * p, int dx, int dy)
{
    if(!obj) return NULL;
    lv_area_t a;
    lv_obj_get_coords(obj, &a);
    if(p->x < a.x1 || p->x > a.x2 || p->y < a.y1 || p->y > a.y2) return NULL;

    bool match = false;
    if(lv_obj_has_flag(obj, LV_OBJ_FLAG_SCROLLABLE)) {
        lv_dir_t dir = lv_obj_get_scroll_dir(obj);
        if(dy && (dir & LV_DIR_VER) != 0 && has_vertical_overflow(obj)) match = true;
        if(dx && (dir & LV_DIR_HOR) != 0 && has_horizontal_overflow(obj)) match = true;
    }
    lv_obj_t * found = match ? obj : NULL;
    uint32_t n = lv_obj_get_child_count(obj);
    for(uint32_t i = 0; i < n; ++i) {
        lv_obj_t * child = lv_obj_get_child(obj, (int32_t)i);
        if(!child || lv_obj_is_hidden(child)) continue;
        lv_obj_t * sub = scrollable_at(child, p, dx, dy);
        if(sub) found = sub;
    }
    return found;
}

int ui_scroll(const char * spec)
{
    lv_obj_t * scr = lv_screen_active();
    if(!s_attached || !scr) return -1;
    if(!spec || !spec[0]) {
        fprintf(stderr, "[ui] scroll: 空参数\n");
        return -1;
    }

    char name[64] = {0};
    const char * value = spec;
    const char * eq = strchr(spec, '=');
    if(eq) {
        size_t len = (size_t)(eq - spec);
        if(len == 0 || len >= sizeof(name)) {
            fprintf(stderr, "[ui] scroll: 无法解析 \"%s\"\n", spec);
            return -1;
        }
        memcpy(name, spec, len);
        name[len] = 0;
        value = eq + 1;
    }

    lv_obj_t * target = NULL;
    if(name[0]) {
#if !LV_USE_OBJ_NAME
        fprintf(stderr, "[ui] scroll: LV_USE_OBJ_NAME 未开启，无法按名查找 \"%s\"\n", name);
        return -1;
#else
        target = lv_obj_find_by_name(scr, name);
        if(!target) {
            fprintf(stderr, "[ui] scroll: 找不到名为 \"%s\" 的控件\n", name);
            return -1;
        }
        if(!vertical_scrollable(target)) {
            fprintf(stderr, "[ui] scroll: \"%s\" 不能竖向滚动\n", name);
            return -1;
        }
#endif
    }
    else {
        target = first_scrollable(scr);
        if(!target) {
            fprintf(stderr, "[ui] scroll: 当前屏幕没有可竖向滚动的内容\n");
            return -1;
        }
    }

    int32_t y;
    int32_t current = lv_obj_get_scroll_y(target);
    if(strcmp(value, "bottom") == 0) {
        y = current + lv_obj_get_scroll_bottom(target);
    }
    else if(strcmp(value, "top") == 0) {
        y = 0;
    }
    else {
        char * end = NULL;
        long parsed = strtol(value, &end, 10);
        if(!end || *end != 0 || end == value) {
            fprintf(stderr, "[ui] scroll: \"%s\" 不是数字、top 或 bottom\n", value);
            return -1;
        }
        y = (int32_t)parsed;
    }

    lv_obj_scroll_to_y(target, y, LV_ANIM_OFF);
    lv_obj_update_layout(target);
    lv_refr_now(s_disp);
    s_version++;

    printf("scroll %s %d %d\n", name[0] ? name : "-",
           (int)lv_obj_get_scroll_x(target), (int)lv_obj_get_scroll_y(target));
    return 0;
}

int ui_wheel(int x, int y, int dx, int dy)
{
    lv_obj_t * scr = lv_screen_active();
    if(!s_attached || !scr) return -1;
    if(dx == 0 && dy == 0) return -1;
    lv_point_t p = { (lv_coord_t)x, (lv_coord_t)y };
    lv_obj_t * target = scrollable_at(scr, &p, dx, dy);
    if(!target) return -1;

    if(dy) {
        if((lv_obj_get_scroll_dir(target) & LV_DIR_VER) == 0) return -1;
        lv_obj_scroll_to_y(target, lv_obj_get_scroll_y(target) + dy, LV_ANIM_ON);
    }
    if(dx) {
        if((lv_obj_get_scroll_dir(target) & LV_DIR_HOR) == 0) return -1;
        lv_obj_scroll_to_x(target, lv_obj_get_scroll_x(target) + dx, LV_ANIM_ON);
    }
    return 0;
}

/* Headless input is created lazily, so ordinary renders and the preview
   do not allocate an extra LVGL device or change their memory reports. */
static lv_indev_t * s_pointer;
static lv_point_t s_pointer_point;
static lv_indev_state_t s_pointer_state;

static lv_indev_t * s_keypad;
static uint32_t s_keypad_key;
static lv_indev_state_t s_keypad_state;

static lv_indev_t * s_encoder;
static int32_t s_encoder_diff;
static lv_indev_state_t s_encoder_state;

static void keypad_read(lv_indev_t * indev, lv_indev_data_t * data)
{
    LV_UNUSED(indev);
    data->key = s_keypad_key;
    data->state = s_keypad_state;
}

static lv_indev_t * ensure_keypad(void)
{
    if(!s_keypad) {
        s_keypad = lv_indev_create();
        if(!s_keypad) return NULL;
        lv_indev_set_type(s_keypad, LV_INDEV_TYPE_KEYPAD);
        lv_indev_set_display(s_keypad, s_disp);
        lv_indev_set_read_cb(s_keypad, keypad_read);
        lv_indev_set_mode(s_keypad, LV_INDEV_MODE_EVENT);
    }
    lv_group_t * grp = lv_group_get_default();
    if(grp && lv_indev_get_group(s_keypad) != grp) {
        lv_indev_set_group(s_keypad, grp);
    }
    return s_keypad;
}

static void encoder_read(lv_indev_t * indev, lv_indev_data_t * data)
{
    LV_UNUSED(indev);
    data->key = LV_KEY_ENTER;
    data->enc_diff = s_encoder_diff;
    s_encoder_diff = 0;
    data->state = s_encoder_state;
}

static lv_indev_t * ensure_encoder(void)
{
    if(!s_encoder) {
        s_encoder = lv_indev_create();
        if(!s_encoder) return NULL;
        lv_indev_set_type(s_encoder, LV_INDEV_TYPE_ENCODER);
        lv_indev_set_display(s_encoder, s_disp);
        lv_indev_set_read_cb(s_encoder, encoder_read);
        lv_indev_set_mode(s_encoder, LV_INDEV_MODE_EVENT);
    }
    lv_group_t * grp = lv_group_get_default();
    if(grp && lv_indev_get_group(s_encoder) != grp) {
        lv_indev_set_group(s_encoder, grp);
    }
    return s_encoder;
}

int ui_key_event(uint32_t key, int pressed)
{
    if(!s_attached || !s_disp) return -1;
    if(!ensure_keypad()) return -1;
    s_keypad_key = key;
    s_keypad_state = pressed ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_keypad);
    return 0;
}

int ui_encoder_event(int diff, int pressed)
{
    if(!s_attached || !s_disp) return -1;
    if(!ensure_encoder()) return -1;
    lv_group_t * grp = lv_group_get_default();
    if(!grp || lv_group_get_obj_count(grp) == 0) return 0;
    s_encoder_diff += (int32_t)diff;
    s_encoder_state = pressed ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_encoder);
    return 1;
}

static void pointer_read(lv_indev_t * indev, lv_indev_data_t * data)
{
    LV_UNUSED(indev);
    data->point = s_pointer_point;
    data->state = s_pointer_state;
}

static lv_indev_t * ensure_pointer(void)
{
    if(!s_pointer) {
        s_pointer = lv_indev_create();
        if(!s_pointer) return NULL;
        lv_indev_set_type(s_pointer, LV_INDEV_TYPE_POINTER);
        lv_indev_set_display(s_pointer, s_disp);
        lv_indev_set_read_cb(s_pointer, pointer_read);
        lv_indev_set_mode(s_pointer, LV_INDEV_MODE_EVENT);
    }
    return s_pointer;
}

int ui_pointer_event(int x, int y, int pressed)
{
    if(!s_attached || !s_disp || s_width <= 0 || s_height <= 0) return -1;
    if(!ensure_pointer()) return -1;

    if(x < 0) x = 0;
    else if(x >= s_width) x = s_width - 1;
    if(y < 0) y = 0;
    else if(y >= s_height) y = s_height - 1;

    bool was_pressed = (s_pointer_state == LV_INDEV_STATE_PRESSED);
    bool now_pressed = (pressed != 0);
    bool moved = (s_pointer_point.x != (lv_coord_t)x || s_pointer_point.y != (lv_coord_t)y);

    s_pointer_point.x = (lv_coord_t)x;
    s_pointer_point.y = (lv_coord_t)y;
    s_pointer_state = now_pressed ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;

    if(was_pressed != now_pressed) {
        if(now_pressed) {
            lv_obj_t * scr = lv_screen_active();
            if(scr) lv_obj_update_layout(scr);
        }
        lv_indev_read(s_pointer);
    }
    else if(moved) {
        lv_indev_read(s_pointer);
    }
    return 0;
}

/* Advance the virtual clock in the configured cadence (default 33 ms), or
   delegate to the simulation scheduler when registered for exact 1 ms event
   alignment. */
static void tick_advance(int ms)
{
    if(ms <= 0) return;
    if(s_advance_fn) {
        s_advance_fn((uint32_t)ms);
        return;
    }
    int step = (s_tick_ms > 0) ? s_tick_ms : 33;
    while(ms >= step) {
        ui_tick((uint32_t)step);
        ms -= step;
    }
    if(ms > 0) ui_tick((uint32_t)ms);
}

int ui_tap(int x, int y)
{
    if(!s_attached || x < 0 || x >= s_width || y < 0 || y >= s_height) return -1;
    if(!ensure_pointer()) return -1;

    /* Hit-test current layout; dispatch both samples without elapsed time. */
    lv_obj_t * scr = lv_screen_active();
    if(scr) lv_obj_update_layout(scr);
    s_pointer_point.x = x;
    s_pointer_point.y = y;
    s_pointer_state = LV_INDEV_STATE_PRESSED;
    lv_indev_read(s_pointer);
    s_pointer_state = LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_pointer);
    ui_tick(0);
    return 0;
}

int ui_longpress(int x, int y, int hold_ms)
{
    if(!s_attached || x < 0 || x >= s_width || y < 0 || y >= s_height) return -1;
    if(hold_ms <= 0) return -1;
    if(!ensure_pointer()) return -1;

    lv_obj_t * scr = lv_screen_active();
    if(scr) lv_obj_update_layout(scr);
    s_pointer_point.x = x;
    s_pointer_point.y = y;
    s_pointer_state = LV_INDEV_STATE_PRESSED;
    lv_indev_read(s_pointer);

    /* While pressed, the 33 ms read timer resumes and samples the pointer
       automatically; long-press timing is derived from those timestamps. */
    tick_advance(hold_ms);

    /* A trailing partial tick did not run the read timer; sample once more at
       exactly hold_ms so a long-press threshold lands on time. */
    int cadence = (s_tick_ms > 0) ? s_tick_ms : 33;
    if(hold_ms % cadence != 0) lv_indev_read(s_pointer);

    s_pointer_state = LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_pointer);
    ui_tick(0);
    return 0;
}

int ui_swipe(int x1, int y1, int x2, int y2, int duration_ms, int settle_ms)
{
    if(!s_attached) return -1;
    if(x1 < 0 || x1 >= s_width || y1 < 0 || y1 >= s_height) return -1;
    if(x2 < 0 || x2 >= s_width || y2 < 0 || y2 >= s_height) return -1;
    if(x1 == x2 && y1 == y2) return -1;
    if(duration_ms <= 0 || settle_ms < 0) return -1;
    if(!ensure_pointer()) return -1;

    lv_obj_t * scr = lv_screen_active();
    if(scr) lv_obj_update_layout(scr);
    s_pointer_point.x = x1;
    s_pointer_point.y = y1;
    s_pointer_state = LV_INDEV_STATE_PRESSED;
    lv_indev_read(s_pointer);

    int frame = (s_tick_ms > 0) ? s_tick_ms : 33;
    int full = duration_ms / frame;
    int rem = duration_ms % frame;
    int elapsed = 0;
    if(full >= 1) {
        /* 按累计虚拟时间插值，而不是按整帧数均分：duration 不是 frame 的整数倍时
           （默认 200ms、短滑 65ms），终点必须在最后一拍补 rem ms 时才抵达，
           否则会在 full*frame 就冲到终点、剩下的 rem ms 原地干等。 */
        for(int i = 1; i <= full; i++) {
            elapsed += frame;
            s_pointer_point.x = (lv_coord_t)(x1 + (int)(((long long)(x2 - x1) * elapsed) / duration_ms));
            s_pointer_point.y = (lv_coord_t)(y1 + (int)(((long long)(y2 - y1) * elapsed) / duration_ms));
            tick_advance(frame);
        }
        /* The read timer runs on the frame grid, so the partial tick does
           not sample the endpoint on its own. Read it explicitly: this is a
           real move sample (not a duplicate of the previous point), which both
           delivers the destination to LVGL and leaves the correct per-ms
           velocity for the release (inertia / gesture). */
        if(rem > 0) {
            s_pointer_point.x = x2;
            s_pointer_point.y = y2;
            tick_advance(rem);
            lv_indev_read(s_pointer);
        }
    }
    else {
        s_pointer_point.x = x2;
        s_pointer_point.y = y2;
        tick_advance(duration_ms);
        lv_indev_read(s_pointer);
    }

    if(settle_ms > 0) {
        /* Holding still at the endpoint for >99 ms lets LVGL's scroll throw
           vector decay to zero, so release does not fling the container. */
        tick_advance(settle_ms);
    }

    s_pointer_state = LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_pointer);
    ui_tick(0);
    return 0;
}

void ui_wait(int wait_ms)
{
    if(wait_ms > 0) tick_advance(wait_ms);
}

int ui_key(uint32_t key, int wait_ms)
{
    if(!s_attached || !s_disp || wait_ms < 0) return -1;
    if(!ensure_keypad()) return -1;
    s_keypad_key = key;
    s_keypad_state = LV_INDEV_STATE_PRESSED;
    lv_indev_read(s_keypad);
    tick_advance(33);
    s_keypad_state = LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_keypad);
    if(wait_ms > 0) tick_advance(wait_ms);
    else ui_tick(0);
    return 0;
}

int ui_encoder_turn(int steps, int wait_ms)
{
    if(!s_attached || !s_disp || steps == 0 || wait_ms < 0) return -1;
    if(!ensure_encoder()) return -1;
    int dir = steps > 0 ? 1 : -1;
    int count = steps > 0 ? steps : -steps;
    for(int i = 0; i < count; i++) {
        if(!ensure_encoder()) return -1;
        s_encoder_diff += dir;
        s_encoder_state = LV_INDEV_STATE_RELEASED;
        lv_indev_read(s_encoder);
        tick_advance(16);
    }
    if(wait_ms > 0) tick_advance(wait_ms);
    else ui_tick(0);
    return 0;
}

int ui_encoder_press(int hold_ms, int wait_ms)
{
    if(!s_attached || !s_disp || hold_ms <= 0 || wait_ms < 0) return -1;
    if(!ensure_encoder()) return -1;
    s_encoder_state = LV_INDEV_STATE_PRESSED;
    lv_indev_read(s_encoder);
    tick_advance(hold_ms);
    s_encoder_state = LV_INDEV_STATE_RELEASED;
    lv_indev_read(s_encoder);
    if(wait_ms > 0) tick_advance(wait_ms);
    else ui_tick(0);
    return 0;
}

int ui_resolve_target(const char * name, int dir, int percent, int is_drag_pct,
                      ui_gesture_coords_t * out, char * err, int err_cap)
{
    if(!out) {
        if(err && err_cap > 0) snprintf(err, (size_t)err_cap, "internal error: null coords output");
        return -1;
    }
    if(!s_attached) {
        if(err && err_cap > 0) snprintf(err, (size_t)err_cap, "ui is not attached");
        return -1;
    }
    if(!name || !name[0]) {
        if(err && err_cap > 0) snprintf(err, (size_t)err_cap, "empty widget target name");
        return -1;
    }
#if !LV_USE_OBJ_NAME
    LV_UNUSED(dir);
    LV_UNUSED(percent);
    LV_UNUSED(is_drag_pct);
    if(err && err_cap > 0) {
        snprintf(err, (size_t)err_cap, "cannot resolve @%s: LV_USE_OBJ_NAME is disabled", name);
    }
    return -1;
#else
    lv_obj_t * scr = lv_screen_active();
    if(scr) lv_obj_update_layout(scr);
    lv_obj_t * top = lv_layer_top();
    if(top) lv_obj_update_layout(top);

    lv_obj_t * obj = scr ? lv_obj_find_by_name(scr, name) : NULL;
    if(!obj && top) obj = lv_obj_find_by_name(top, name);
    if(!obj) {
        if(err && err_cap > 0) {
            snprintf(err, (size_t)err_cap, "widget @%s not found on active screen or top layer", name);
        }
        return -1;
    }

    for(const lv_obj_t * p = obj; p != NULL; p = lv_obj_get_parent(p)) {
        if(lv_obj_is_hidden(p)) {
            if(err && err_cap > 0) {
                snprintf(err, (size_t)err_cap,
                         "widget @%s is hidden (self or ancestor has LV_OBJ_FLAG_HIDDEN)", name);
            }
            return -1;
        }
    }

    lv_area_t obj_area;
    lv_obj_get_coords(obj, &obj_area);
    int raw_w = (int)(obj_area.x2 - obj_area.x1 + 1);
    int raw_h = (int)(obj_area.y2 - obj_area.y1 + 1);
    if(raw_w <= 0 || raw_h <= 0) {
        if(err && err_cap > 0) {
            snprintf(err, (size_t)err_cap,
                     "widget @%s has empty bounds (%d,%d)-(%d,%d)",
                     name, (int)obj_area.x1, (int)obj_area.y1,
                     (int)obj_area.x2, (int)obj_area.y2);
        }
        return -1;
    }

    int vx1 = (int)obj_area.x1 < 0 ? 0 : (int)obj_area.x1;
    int vy1 = (int)obj_area.y1 < 0 ? 0 : (int)obj_area.y1;
    int vx2 = (int)obj_area.x2 >= s_width ? s_width - 1 : (int)obj_area.x2;
    int vy2 = (int)obj_area.y2 >= s_height ? s_height - 1 : (int)obj_area.y2;
    if(vx1 > vx2 || vy1 > vy2) {
        if(err && err_cap > 0) {
            snprintf(err, (size_t)err_cap,
                     "widget @%s is outside screen %dx%d (coords %d,%d..%d,%d)",
                     name, s_width, s_height,
                     (int)obj_area.x1, (int)obj_area.y1,
                     (int)obj_area.x2, (int)obj_area.y2);
        }
        return -1;
    }

    int cx = (vx1 + vx2) / 2;
    int cy = (vy1 + vy2) / 2;

    if(is_drag_pct) {
        if(percent < 0 || percent > 100) {
            if(err && err_cap > 0) {
                snprintf(err, (size_t)err_cap, "percent %d out of range 0..100 for @%s", percent, name);
            }
            return -1;
        }
        bool is_hor = (raw_w >= raw_h);
        int pad_l = 0, pad_r = 0, pad_t = 0, pad_b = 0;
        bool is_slider = false;
        int cur_pct = 50;
#if LV_USE_SLIDER
        if(lv_obj_check_type(obj, &lv_slider_class)) {
            is_slider = true;
            pad_l = (int)lv_obj_get_style_pad_left(obj, LV_PART_MAIN);
            pad_r = (int)lv_obj_get_style_pad_right(obj, LV_PART_MAIN);
            pad_t = (int)lv_obj_get_style_pad_top(obj, LV_PART_MAIN);
            pad_b = (int)lv_obj_get_style_pad_bottom(obj, LV_PART_MAIN);
            int32_t min_v = lv_slider_get_min_value(obj);
            int32_t max_v = lv_slider_get_max_value(obj);
            int32_t cur_v = lv_slider_get_value(obj);
            if(max_v > min_v) {
                int64_t num = (int64_t)(cur_v - min_v) * 100;
                int64_t den = (int64_t)(max_v - min_v);
                cur_pct = (int)((num + den / 2) / den);
                if(cur_pct < 0) cur_pct = 0;
                if(cur_pct > 100) cur_pct = 100;
            }
        }
#endif
        if(is_hor) {
            int tx1 = (int)obj_area.x1 + pad_l;
            int tx2 = (int)obj_area.x2 - pad_r;
            if(tx1 < vx1) tx1 = vx1;
            if(tx2 > vx2) tx2 = vx2;
            if(tx1 > tx2) { tx1 = vx1; tx2 = vx2; }
            int span = tx2 - tx1;
            int start_x = is_slider ? (tx1 + (span * cur_pct + 50) / 100) : cx;
            int end_x = tx1 + (span * percent + 50) / 100;
            if(start_x < vx1) start_x = vx1;
            if(start_x > vx2) start_x = vx2;
            if(end_x < vx1) end_x = vx1;
            if(end_x > vx2) end_x = vx2;
            out->x1 = start_x;
            out->y1 = cy;
            out->x2 = end_x;
            out->y2 = cy;
        }
        else {
            int ty1 = (int)obj_area.y1 + pad_t;
            int ty2 = (int)obj_area.y2 - pad_b;
            if(ty1 < vy1) ty1 = vy1;
            if(ty2 > vy2) ty2 = vy2;
            if(ty1 > ty2) { ty1 = vy1; ty2 = vy2; }
            int span = ty2 - ty1;
            /* Vertical LVGL sliders increase from bottom (0%) to top (100%). */
            int start_y = is_slider ? (ty2 - (span * cur_pct + 50) / 100) : cy;
            int end_y = ty2 - (span * percent + 50) / 100;
            if(start_y < vy1) start_y = vy1;
            if(start_y > vy2) start_y = vy2;
            if(end_y < vy1) end_y = vy1;
            if(end_y > vy2) end_y = vy2;
            out->x1 = cx;
            out->y1 = start_y;
            out->x2 = cx;
            out->y2 = end_y;
        }
        return 0;
    }

    if(dir == UI_GESTURE_DIR_NONE) {
        out->x1 = cx;
        out->y1 = cy;
        out->x2 = cx;
        out->y2 = cy;
        return 0;
    }

    int vw = vx2 - vx1 + 1;
    int vh = vy2 - vy1 + 1;
    int pad_x = vw / 5;
    int pad_y = vh / 5;
    if(pad_x < 1 && vw >= 3) pad_x = 1;
    if(pad_y < 1 && vh >= 3) pad_y = 1;
    int left_in = vx1 + pad_x;
    int right_in = vx2 - pad_x;
    int top_in = vy1 + pad_y;
    int bottom_in = vy2 - pad_y;
    if(left_in >= right_in) { left_in = vx1; right_in = vx2; }
    if(top_in >= bottom_in) { top_in = vy1; bottom_in = vy2; }

    switch(dir) {
        case UI_GESTURE_DIR_UP:
            out->x1 = cx;
            out->y1 = bottom_in;
            out->x2 = cx;
            out->y2 = top_in;
            break;
        case UI_GESTURE_DIR_DOWN:
            out->x1 = cx;
            out->y1 = top_in;
            out->x2 = cx;
            out->y2 = bottom_in;
            break;
        case UI_GESTURE_DIR_LEFT:
            out->x1 = right_in;
            out->y1 = cy;
            out->x2 = left_in;
            out->y2 = cy;
            break;
        case UI_GESTURE_DIR_RIGHT:
            out->x1 = left_in;
            out->y1 = cy;
            out->x2 = right_in;
            out->y2 = cy;
            break;
        default:
            if(err && err_cap > 0) snprintf(err, (size_t)err_cap, "invalid direction for @%s", name);
            return -1;
    }
    if(out->x1 == out->x2 && out->y1 == out->y2) {
        if(err && err_cap > 0) {
            snprintf(err, (size_t)err_cap, "widget @%s is too small (%dx%d) to swipe/drag", name, vw, vh);
        }
        return -1;
    }
    return 0;
#endif
}

/* 内存：预览与固件共用 LVGL 的 builtin 堆（lv_conf.h 的 LV_MEM_SIZE），
   所以这里的 used_pct / max_used 就是设备上 UI 层会看到的同一个池。
   换成 clib 或外部分配器时没有 monitor，返回 -1，让调用方别伪造数字。 */
int ui_mem_info(char * buf, int cap)
{
    if(!s_attached || !buf || cap <= 0) return -1;
#if defined(LV_USE_STDLIB_MALLOC) && defined(LV_STDLIB_BUILTIN)
#if LV_USE_STDLIB_MALLOC == LV_STDLIB_BUILTIN
    lv_mem_monitor_t mon;
    memset(&mon, 0, sizeof(mon));
    lv_mem_monitor(&mon);
    snprintf(buf, (size_t)cap,
             "mem total=%lu free=%lu max_used=%lu used_cnt=%lu used_pct=%u frag_pct=%u",
             (unsigned long)mon.total_size, (unsigned long)mon.free_size,
             (unsigned long)mon.max_used, (unsigned long)mon.used_cnt,
             (unsigned)mon.used_pct, (unsigned)mon.frag_pct);
    return 0;
#endif
#endif
    LV_UNUSED(cap);
    return -1;
}

/* 建根控件：有页面契约且指定了页就走页面，否则走单入口函数。 */
static lv_obj_t * build_root(void)
{
    if(s_page >= 0) {
#ifdef LVGLUI_HAS_PAGES
        return ui_page_show(s_page, NULL);
#else
        fprintf(stderr, "[ui] 指定了页 %d，但界面没有 ui_page_* 契约\n", s_page);
        return NULL;
#endif
    }
    return LVGLUI_ENTRY(NULL);
}

/* PC 端没有真实显示控制器：帧缓冲就是 s_fb，flush 立即算完成。
   必须调 lv_display_flush_ready() 清掉 disp->flushing；否则单缓冲路径
   会在下一次刷新时卡在 wait_for_flushing() 的忙等里（界面"冻住"）。 */
static void ui_flush_cb(lv_display_t * disp, const lv_area_t * area, uint8_t * px_map)
{
    LV_UNUSED(area);
    LV_UNUSED(px_map);
    lv_display_flush_ready(disp);
}

int ui_attach(int width, int height)
{
    if(width <= 0 || height <= 0) return -1;

    s_width = width;
    s_height = height;
    s_pointer_state = LV_INDEV_STATE_RELEASED;
    s_pointer_point.x = 0;
    s_pointer_point.y = 0;
    s_keypad = NULL;
    s_keypad_key = 0;
    s_keypad_state = LV_INDEV_STATE_RELEASED;
    s_encoder = NULL;
    s_encoder_diff = 0;
    s_encoder_state = LV_INDEV_STATE_RELEASED;

    lv_init();

    s_disp = lv_display_create(width, height);
    if(!s_disp) {
        lv_deinit();
        return -2;
    }
    lv_display_set_color_format(s_disp, LV_COLOR_FORMAT_RGB565);

    size_t sz = (size_t)width * (size_t)height * 2u;
    s_fb = (uint8_t *)malloc(sz);
    if(!s_fb) {
        lv_deinit();
        s_disp = NULL;
        return -2;
    }
    memset(s_fb, 0, sz);
    lv_display_set_buffers(s_disp, s_fb, NULL, sz, LV_DISPLAY_RENDER_MODE_FULL);
    lv_display_set_flush_cb(s_disp, ui_flush_cb);

    /* 主题跟随 lv_conf 和工程自己的选择：lv_display_create() 已按
       LV_USE_THEME_DEFAULT / SIMPLE / MONO 选好，和固件走同一条路径。
       不要在这里硬编码，否则没写显式样式的控件会和固件长得不一样；
       工程若在 UI 入口里自己调 lv_display_set_theme()，同样会生效。 */

#ifdef LVGLUI_HAS_PAGES
    free(s_page_screens);
    s_page_screens = NULL;
    s_page_screens_n = ui_page_total();
    if(s_page_screens_n > 0) {
        s_page_screens = (lv_obj_t **)calloc((size_t)s_page_screens_n, sizeof(*s_page_screens));
        if(!s_page_screens) s_page_screens_n = 0;
    }
#endif

    s_screen = build_root();
    if(!s_screen) {
        if(s_page >= 0) fprintf(stderr, "[ui] 第 %d 页没有返回根控件\n", s_page);
        else fprintf(stderr, "[ui] 入口函数返回了 NULL\n");
#ifdef LVGLUI_HAS_PAGES
        free(s_page_screens);
        s_page_screens = NULL;
        s_page_screens_n = 0;
#endif
        lv_deinit();
        s_disp = NULL;
        free(s_fb);
        s_fb = NULL;
        return -3;
    }
#ifdef LVGLUI_HAS_PAGES
    /* 模板工程的入口就是第 0 页（ui_start() -> ui_page_show(0, parent)），
       把它记进缓存，第一次切走再切回来就不用重建。 */
    if(s_page_screens && s_page_screens_n > 0) {
        if(s_page >= 0 && s_page < s_page_screens_n) s_page_screens[s_page] = s_screen;
        else s_page_screens[0] = s_screen;
    }
#endif
    lv_screen_load(s_screen);
#ifdef LVGLUI_FONT_APPLY
    lvglui_apply_font(s_screen);
#endif
#if LV_USE_OBJ_NAME
    dump_names(s_screen, 0);
#endif

    s_version = 1;
    s_virtual_time_ms = 0;
    ui_mock_set_clock(ui_tick_get);
    lv_refr_now(s_disp);
    s_attached = true;
    return 0;
}

void ui_set_sim_hook(ui_sim_hook_t hook)
{
    s_sim_hook = hook;
}

void ui_set_advance_fn(ui_advance_fn_t fn)
{
    s_advance_fn = fn;
}

void ui_set_tick_ms(int tick_ms)
{
    s_tick_ms = (tick_ms >= 1 && tick_ms <= 33) ? tick_ms : 33;
}

void ui_advance_ms(uint32_t ms)
{
    if(!s_attached || ms == 0) return;
    lv_tick_inc(ms);
    s_virtual_time_ms += ms;
}

void ui_timers_run(void)
{
    if(!s_attached) return;
    lv_timer_handler();
    if(s_encoder && s_encoder_state == LV_INDEV_STATE_PRESSED) {
        lv_indev_read(s_encoder);
    }
}

int ui_tick(uint32_t ms)
{
    if(!s_attached) return 0;
    if(ms > 0) {
        lv_tick_inc(ms);
        s_virtual_time_ms += ms;
    }
    if(s_sim_hook) s_sim_hook(s_virtual_time_ms);
    lv_timer_handler();
    /* LVGL 9 does not resume the read timer for LV_INDEV_TYPE_ENCODER in
     * event mode, so poll explicitly while pressed to drive long-press. */
    if(s_encoder && s_encoder_state == LV_INDEV_STATE_PRESSED) {
        lv_indev_read(s_encoder);
    }
    lv_refr_now(s_disp);
    s_version++;
    return 1;
}

uint32_t ui_tick_get(void)
{
    if(!s_attached) return 0;
    return s_virtual_time_ms;
}

int ui_is_attached(void)
{
    return s_attached ? 1 : 0;
}

void ui_pointer_sample(void)
{
    if(s_attached && s_pointer) lv_indev_read(s_pointer);
}

const void * ui_pixels(int * w, int * h, uint32_t * version)
{
    if(!s_attached) return NULL;
    if(w) *w = s_width;
    if(h) *h = s_height;
    if(version) *version = s_version;
    return s_fb;
}

void ui_detach(void)
{
    if(!s_attached) return;
    s_attached = false;
    s_screen = NULL;
    s_pointer_state = LV_INDEV_STATE_RELEASED;
    s_pointer_point.x = 0;
    s_pointer_point.y = 0;
    if(s_pointer) lv_indev_delete(s_pointer);
    s_pointer = NULL;
    s_keypad_key = 0;
    s_keypad_state = LV_INDEV_STATE_RELEASED;
    if(s_keypad) lv_indev_delete(s_keypad);
    s_keypad = NULL;
    s_encoder_diff = 0;
    s_encoder_state = LV_INDEV_STATE_RELEASED;
    if(s_encoder) lv_indev_delete(s_encoder);
    s_encoder = NULL;
    lv_deinit();
    s_disp = NULL;
    free(s_page_screens);
    s_page_screens = NULL;
    s_page_screens_n = 0;
    free(s_fb);
    s_fb = NULL;
}