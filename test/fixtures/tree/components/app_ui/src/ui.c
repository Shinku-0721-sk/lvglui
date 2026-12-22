#include "ui.h"

/* A control tree that exceeds both host dump caps on purpose:
 *   - the 20-deep chain trips MAX_TREE_DEPTH (16), and
 *   - the 520 siblings push the node count past MAX_TREE_NODES (500).
 * The integration test asserts that tree.json says "truncated": true and that
 * the emitted node count stops at the cap instead of lying about completeness.
 * LV_MEM_SIZE is raised in sdkconfig so the fixture fits in the builtin heap. */
#define CHAIN_DEPTH 20
#define EXTRA_LEAVES 520

lv_obj_t *ui_start(lv_obj_t *parent)
{
    lv_obj_t *root = parent;
    if(root == NULL) root = lv_obj_create(NULL);

    lv_obj_t *node = root;
    for(int i = 0; i < CHAIN_DEPTH; i++) {
        node = lv_obj_create(node);
        lv_obj_set_size(node, 10, 10);
    }

    for(int i = 0; i < EXTRA_LEAVES; i++) {
        lv_obj_t *leaf = lv_label_create(root);
        lv_label_set_text(leaf, "leaf");
    }

    if(parent == NULL) lv_screen_load(root);
    return root;
}
