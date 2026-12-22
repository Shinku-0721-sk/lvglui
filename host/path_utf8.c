/**
 * @file path_utf8.c
 * See path_utf8.h. Kept in one small translation unit so shot.exe, ui.dll and
 * the preview window cannot drift apart on how they open a path.
 */
#include "path_utf8.h"

#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

int lvglui_utf8_to_wide(const char * src, wchar_t * dst, int cap)
{
    int n;
    if(!src || !dst || cap <= 0) return -1;
    n = MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, cap);
    if(n <= 0) {
        dst[0] = 0;
        return -1;
    }
    return 0;
}

int lvglui_wide_to_utf8(const wchar_t * src, char * dst, int cap)
{
    int n;
    if(!src || !dst || cap <= 0) return -1;
    n = WideCharToMultiByte(CP_UTF8, 0, src, -1, dst, cap, NULL, NULL);
    if(n <= 0) {
        dst[0] = 0;
        return -1;
    }
    return 0;
}

FILE * lvglui_fopen_utf8(const char * path, const wchar_t * mode)
{
    wchar_t * wide;
    int n;
    FILE * f;

    if(!path || !path[0] || !mode) return NULL;
    n = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
    if(n <= 0) return NULL;
    wide = (wchar_t *)malloc((size_t)n * sizeof(*wide));
    if(!wide) return NULL;
    if(MultiByteToWideChar(CP_UTF8, 0, path, -1, wide, n) <= 0) {
        free(wide);
        return NULL;
    }
    f = _wfopen(wide, mode);
    free(wide);
    return f;
}

#else

/* POSIX paths are bytes and fopen() takes UTF-8 as-is; only the mode has to
   lose its wchar_t type. */
FILE * lvglui_fopen_utf8(const char * path, const wchar_t * mode)
{
    char narrow[8];
    size_t i;

    if(!path || !mode) return NULL;
    for(i = 0; i + 1 < sizeof(narrow) && mode[i]; ++i) narrow[i] = (char)mode[i];
    narrow[i] = 0;
    return fopen(path, narrow);
}

#endif
