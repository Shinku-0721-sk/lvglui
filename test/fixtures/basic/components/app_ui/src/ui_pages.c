#include "ui_pages.h"

/* One entry per page: stable name, solid background color and label title.
 * The array order is the render order and the page index order. */
static const struct {
    const char *name;
    uint32_t bg;
    const char *title;
} s_pages[] = {
    { "home", 0xCC2222, "home.title" },
    { "settings", 0x2244CC, "settings.title" },
};

static void apply_settings(lv_timer_t *timer)
{
    lv_label_set_text(lv_timer_get_user_data(timer), "applied");
}

static void toggle_settings(lv_event_t *event)
{
    lv_obj_t *label = lv_event_get_target_obj(event);
    lv_label_set_text(label, "clicked");
    lv_timer_t *timer = lv_timer_create(apply_settings, 60, label);
    lv_timer_set_repeat_count(timer, 1);
}

static lv_obj_t *page_create(lv_obj_t *root, uint32_t bg, const char *text, const char *title)
{
    lv_obj_set_style_bg_color(root, lv_color_hex(bg), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);

    lv_obj_t *label = lv_label_create(root);
    lv_label_set_text(label, text);
    lv_obj_center(label);
#if LV_USE_OBJ_NAME
    lv_obj_set_name(label, title);
#else
    LV_UNUSED(title);
#endif
    return label;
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

    lv_obj_t *root = parent;
    if(root == NULL) root = lv_obj_create(NULL);

    lv_obj_t *label = page_create(root, s_pages[index].bg, s_pages[index].name, s_pages[index].title);
    if(index == 1) {
        lv_obj_add_flag(label, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_event_cb(label, toggle_settings, LV_EVENT_CLICKED, NULL);
    }

    if(parent == NULL) lv_screen_load(root);
    return root;
}
