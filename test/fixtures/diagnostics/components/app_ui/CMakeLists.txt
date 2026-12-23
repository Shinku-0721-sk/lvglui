# Test fixture UI component exercising M12 static visual & layout diagnostics:
# low-contrast, overlap, tiny-target, duplicate-name, and zero-false-positive
# controls (blue+white button, dark+white label, hidden low-contrast label).
idf_component_register(
  SRCS "src/ui.c"
  INCLUDE_DIRS "include"
  REQUIRES lvgl
)
