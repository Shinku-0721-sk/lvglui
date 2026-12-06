# Lifecycle fixture UI: page A owns a periodic timer, page B observes it. The
# host build compiles exactly these sources; they depend only on LVGL plus the
# ui_port header, like the basic fixture.
idf_component_register(
  SRCS "src/ui.c" "src/ui_pages.c" "src/ui_port_stub.c"
  INCLUDE_DIRS "include"
  REQUIRES lvgl
)
