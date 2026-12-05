/*
 * Test fixture UI component. The host build compiles exactly these sources, so
 * they must not depend on anything beyond LVGL and the ui_port header.
 */
idf_component_register(
  SRCS "src/ui.c" "src/ui_pages.c" "src/ui_port_stub.c"
  INCLUDE_DIRS "include"
  REQUIRES lvgl
)