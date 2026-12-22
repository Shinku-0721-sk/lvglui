# Gestures fixture UI component: exercises headless longpress, swipe, drag and
# wait. It only depends on LVGL and the ui_port header, like a real UI.
idf_component_register(
  SRCS "src/ui.c" "src/ui_port_stub.c"
  INCLUDE_DIRS "include"
  REQUIRES lvgl
)
