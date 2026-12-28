// Tool-side host sources that make up the preview launcher and headless
// renderer. Kept in a dependency-free module so both preview.mjs (launcher
// staleness) and buildstamp.mjs (Fast Skip fingerprint) share one list without
// creating an import cycle through build.mjs.

export const LAUNCHER_SOURCES = [
  'CMakeLists.txt',
  'host/preview_main.c',
  'host/ui_entry.c',
  'host/ui_host.h',
  'host/ui_mock.c',
  'host/ui_mock.h',
  'host/ui_sim.c',
  'host/ui_sim.h',
  'host/shot_main.c',
  'host/png_write.c',
  'host/png_write.h',
  'host/path_utf8.c',
  'host/path_utf8.h',
  'host/ui.def',
];
