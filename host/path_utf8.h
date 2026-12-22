/**
 * @file path_utf8.h
 * UTF-8 path helpers shared by the Windows host targets.
 *
 * The Node CLI hands every path to the host as UTF-8. The CRT's fopen()
 * interprets a narrow path in the process ANSI code page (CP1252 on an English
 * Windows, CP936 on a Chinese one), so a project under a directory name outside
 * that code page silently fails to open. Converting to UTF-16 and calling
 * _wfopen() goes through the Unicode Win32 layer instead.
 */
#ifndef LVGLUI_PATH_UTF8_H
#define LVGLUI_PATH_UTF8_H

#include <stdio.h>
#include <wchar.h>

#ifdef __cplusplus
extern "C" {
#endif

/* fopen() for a UTF-8 path. On Windows: MultiByteToWideChar + _wfopen. */
FILE * lvglui_fopen_utf8(const char * path, const wchar_t * mode);

#if defined(_WIN32)
/* UTF-8 <-> UTF-16 conversion. Returns 0 on success, -1 when the input does
   not fit or is not valid for the requested code page. */
int lvglui_utf8_to_wide(const char * src, wchar_t * dst, int cap);
int lvglui_wide_to_utf8(const wchar_t * src, char * dst, int cap);
#endif

#ifdef __cplusplus
}
#endif

#endif /* LVGLUI_PATH_UTF8_H */
