#include "ui_pages.h"
#include "lifecycle_config.h"

#include <stdio.h>

/* Two pages: A ("a") owns a periodic timer, B ("b") observes the counter that
 * timer increments. A is destroyed for real by a click, B stays alive.
 *
 * Ownership rules that keep the fixture free of dangling pointers:
 *   - A's timer callback never touches a page-A object through a pointer that
 *     page A's LV_EVENT_DELETE could have released; it nulls that pointer in
 *     the same callback that (optionally) deletes the timer.
 *   - The only objects the callback can reach afterwards belong to page B,
 *     which is never destroyed, and page B clears those pointers in its own
 *     LV_EVENT_DELETE.
 */
#define TICK_PERIOD_MS 10

static struct {
    uint32_t ticks;           /* advanced by page A's periodic timer */
    lv_timer_t *a_timer;      /* page A's timer; stays alive in the defect variant */
    lv_obj_t *a_count_label;  /* page A owned; NULLed when page A is deleted */
    lv_obj_t *b_ticks_label;  /* page B owned; NULLed when page B is deleted */
    lv_obj_t *b_owner_label;  /* page B owned; NULLed when page B is deleted */
    bool a_deleted;           /* set by page A's LV_EVENT_DELETE */
} s_state;

static const struct {
    const char *name;
    uint32_t bg;
} s_pages[] = {
    { "a", 0xCC2222 },
    { "b", 0x2244CC },
};

/* Recompute both page-B readouts from the shared state. Called by page B's own
 * timer and by page A's delete callback, both of which only touch B objects. */
static void b_refresh(void)
{
    char buf[32];
    if(s_state.b_ticks_label) {
        snprintf(buf, sizeof(buf), "ticks=%lu", (unsigned long)s_state.ticks);
        lv_label_set_text(s_state.b_ticks_label, buf);
    }
    if(s_state.b_owner_label) {
        lv_label_set_text(s_state.b_owner_label, s_state.a_deleted ? "a=gone" : "a=alive");
    }
}

static void a_tick_cb(lv_timer_t *timer)
{
    LV_UNUSED(timer);
    s_state.ticks++;
    /* Page A's own readout exists only while page A is alive; the delete
     * callback clears the pointer before the object memory is freed. */
    if(s_state.a_count_label) {
        char buf[32];
        snprintf(buf, sizeof(buf), "ticks=%lu", (unsigned long)s_state.ticks);
        lv_label_set_text(s_state.a_count_label, buf);
    }
}

static void b_tick_cb(lv_timer_t *timer)
{
    LV_UNUSED(timer);
    b_refresh();
}

static void a_delete_cb(lv_event_t *event)
{
    LV_UNUSED(event);
    s_state.a_deleted = true;
    s_state.a_count_label = NULL;   /* page A is going away */
    b_refresh();                    /* safe: page B owns these labels */
#if LIFECYCLE_CLEANUP
    if(s_state.a_timer) {
        lv_timer_delete(s_state.a_timer);
        s_state.a_timer = NULL;
    }
#endif
}

static void b_delete_cb(lv_event_t *event)
{
    LV_UNUSED(event);
    s_state.b_ticks_label = NULL;
    s_state.b_owner_label = NULL;
}

static lv_obj_t *make_label(lv_obj_t *root, const char *text, const char *name, int y)
{
    lv_obj_t *label = lv_label_create(root);
    lv_label_set_text(label, text);
    lv_obj_align(label, LV_ALIGN_TOP_MID, 0, y);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(label, name);
#else
    LV_UNUSED(name);
#endif
    return label;
}

/* Click handler: build and load page B, then destroy page A for real.
 * The deletion is asynchronous so page A is not freed while the button's own
 * event is still on the dispatch stack; LVGL then runs the real
 * lv_obj_delete() path (and therefore LV_EVENT_DELETE) on the next tick. */
static void a_goto_cb(lv_event_t *event)
{
    lv_obj_t *button = lv_event_get_current_target_obj(event);
    lv_obj_t *a_root = lv_obj_get_parent(button);
    if(a_root == NULL) return;

    ui_page_show(1, NULL);          /* creates page B and loads it */
    lv_obj_delete_async(a_root);    /* real delete path for page A */
}

static lv_obj_t *page_a_create(void)
{
    lv_obj_t *root = lv_obj_create(NULL);
    lv_obj_set_style_bg_color(root, lv_color_hex(s_pages[0].bg), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    make_label(root, "A", "a.title", 16);
    s_state.a_count_label = make_label(root, "ticks=0", "a.count", 56);

    lv_obj_t *button = lv_obj_create(root);
    lv_obj_set_size(button, 120, 44);
    lv_obj_align(button, LV_ALIGN_TOP_MID, 0, 236);
    lv_obj_add_flag(button, LV_OBJ_FLAG_CLICKABLE);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(button, "a.goto");
#endif
    make_label(button, "go B", "a.goto.text", 10);

    lv_obj_add_event_cb(button, a_goto_cb, LV_EVENT_CLICKED, NULL);
    lv_obj_add_event_cb(root, a_delete_cb, LV_EVENT_DELETE, NULL);

    /* The timer runs from the moment page A exists. */
    if(s_state.a_timer == NULL) {
        s_state.a_timer = lv_timer_create(a_tick_cb, TICK_PERIOD_MS, NULL);
    }
    return root;
}

static lv_obj_t *page_b_create(void)
{
    lv_obj_t *root = lv_obj_create(NULL);
    lv_obj_set_style_bg_color(root, lv_color_hex(s_pages[1].bg), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    make_label(root, "B", "b.title", 16);
    s_state.b_owner_label = make_label(root, "a=alive", "b.owner", 56);
    s_state.b_ticks_label = make_label(root, "ticks=0", "b.ticks", 96);
    lv_obj_add_event_cb(root, b_delete_cb, LV_EVENT_DELETE, NULL);

    lv_timer_create(b_tick_cb, TICK_PERIOD_MS, NULL);
    b_refresh();
    return root;
}

int ui_page_count(void)
{
    return (int)(sizeof(s_pages) / sizeof(s_pages[0]));
}

const char *ui_page_name(int index)
{
    if(index < 0 || index >= ui_page_count()) return NULL;
    return s_pages[index].name;
}

lv_obj_t *ui_page_show(int index, lv_obj_t *parent)
{
    if(index < 0 || index >= ui_page_count()) return NULL;
    if(parent != NULL) return NULL; /* this fixture only builds screens */

    lv_obj_t *root = index == 0 ? page_a_create() : page_b_create();
    lv_screen_load(root);
    return root;
}
