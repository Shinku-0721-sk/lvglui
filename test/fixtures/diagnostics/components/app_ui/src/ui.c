#include "ui.h"

#if LV_USE_OBJ_NAME
#define NAME_OBJ(obj, n) lv_obj_set_name((obj), (n))
#else
#define NAME_OBJ(obj, n) ((void)0)
#endif

lv_obj_t *ui_start(lv_obj_t *parent)
{
    lv_obj_t *root = parent;
    if(root == NULL) root = lv_obj_create(NULL);

    lv_obj_set_style_bg_color(root, lv_color_hex(0x181818), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    lv_obj_set_style_pad_all(root, 0, 0);
    lv_obj_set_style_border_width(root, 0, 0);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);

    /* 1. Low-contrast dark-on-dark label (MUST trigger [low-contrast]). */
    lv_obj_t *lbl_low = lv_label_create(root);
    lv_label_set_text(lbl_low, "Invisible");
    lv_obj_set_style_text_color(lbl_low, lv_color_hex(0x222222), 0);
    lv_obj_set_pos(lbl_low, 12, 12);
    NAME_OBJ(lbl_low, "lbl_low");

    /* 2. LVGL blue button with white text (contrast ~3.12 >= 2.5, NO warning). */
    lv_obj_t *btn_blue = lv_button_create(root);
    lv_obj_set_size(btn_blue, 120, 32);
    lv_obj_set_pos(btn_blue, 12, 44);
    lv_obj_set_style_bg_color(btn_blue, lv_color_hex(0x2196f3), 0);
    lv_obj_set_style_bg_opa(btn_blue, LV_OPA_COVER, 0);
    NAME_OBJ(btn_blue, "btn_blue");
    lv_obj_t *lbl_blue_ok = lv_label_create(btn_blue);
    lv_label_set_text(lbl_blue_ok, "OK Blue");
    lv_obj_set_style_text_color(lbl_blue_ok, lv_color_hex(0xffffff), 0);
    lv_obj_center(lbl_blue_ok);
    NAME_OBJ(lbl_blue_ok, "lbl_blue_ok");

    /* 3. White text on dark background (high contrast, NO warning). */
    lv_obj_t *lbl_white_ok = lv_label_create(root);
    lv_label_set_text(lbl_white_ok, "Readable");
    lv_obj_set_style_text_color(lbl_white_ok, lv_color_hex(0xffffff), 0);
    lv_obj_set_pos(lbl_white_ok, 12, 88);
    NAME_OBJ(lbl_white_ok, "lbl_white_ok");

    /* 4. Two overlapping clickable buttons (MUST trigger [overlap]). */
    lv_obj_t *ov_a = lv_button_create(root);
    lv_obj_set_size(ov_a, 80, 36);
    lv_obj_set_pos(ov_a, 12, 120);
    lv_obj_set_style_bg_color(ov_a, lv_color_hex(0x2196f3), 0);
    NAME_OBJ(ov_a, "ov_a");

    lv_obj_t *ov_b = lv_button_create(root);
    lv_obj_set_size(ov_b, 80, 36);
    lv_obj_set_pos(ov_b, 40, 130);
    lv_obj_set_style_bg_color(ov_b, lv_color_hex(0x1976d2), 0);
    NAME_OBJ(ov_b, "ov_b");

    /* 5. Tiny 12x12 clickable button (MUST trigger [tiny-target]). */
    lv_obj_t *btn_tiny = lv_button_create(root);
    lv_obj_set_size(btn_tiny, 12, 12);
    lv_obj_set_pos(btn_tiny, 12, 184);
    lv_obj_set_style_bg_color(btn_tiny, lv_color_hex(0x2196f3), 0);
    NAME_OBJ(btn_tiny, "btn_tiny");

    /* 6. Duplicate @dup_btn on the same screen (MUST trigger [duplicate-name]). */
    lv_obj_t *dup_1 = lv_button_create(root);
    lv_obj_set_size(dup_1, 80, 32);
    lv_obj_set_pos(dup_1, 12, 216);
    lv_obj_set_style_bg_color(dup_1, lv_color_hex(0x2196f3), 0);
    NAME_OBJ(dup_1, "dup_btn");

    lv_obj_t *dup_2 = lv_button_create(root);
    lv_obj_set_size(dup_2, 80, 32);
    lv_obj_set_pos(dup_2, 110, 216);
    lv_obj_set_style_bg_color(dup_2, lv_color_hex(0x2196f3), 0);
    NAME_OBJ(dup_2, "dup_btn");

    /* 7. Hidden dark-on-dark label (MUST NOT export colors or warn). */
    lv_obj_t *lbl_hidden = lv_label_create(root);
    lv_label_set_text(lbl_hidden, "Hidden");
    lv_obj_set_style_text_color(lbl_hidden, lv_color_hex(0x181818), 0);
    lv_obj_set_pos(lbl_hidden, 12, 268);
    lv_obj_add_flag(lbl_hidden, LV_OBJ_FLAG_HIDDEN);
    NAME_OBJ(lbl_hidden, "lbl_hidden");

    if(parent == NULL) lv_screen_load(root);
    return root;
}
