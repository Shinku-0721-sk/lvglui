# Test fixture UI component: builds a tree that deliberately exceeds both host
# caps (MAX_TREE_DEPTH and MAX_TREE_NODES) so the integration test can prove
# tree.json reports "truncated": true instead of silently dropping nodes.
idf_component_register(
  SRCS "src/ui.c"
  INCLUDE_DIRS "include"
  REQUIRES lvgl
)
