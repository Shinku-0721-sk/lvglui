/**
 * @file ui_mock.c
 * Pure C11 zero-dependency flat JSON KV store for runtime ui_port mock data.
 *
 * Uses lvglui_fopen_utf8() so non-ASCII (e.g. Chinese) file paths work on
 * Windows regardless of the process ANSI code page.
 */
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ui_host.h"
#include "ui_mock.h"
#include "path_utf8.h"

#define UI_MOCK_MAX_FILE_BYTES (1024u * 1024u)

typedef enum {
    MOCK_TYPE_NUM = 0,
    MOCK_TYPE_BOOL = 1,
    MOCK_TYPE_STR = 2
} mock_type_t;

typedef struct {
    char key[UI_MOCK_MAX_KEY + 1];
    mock_type_t type;
    double num_val;
    int bool_val;
    char str_val[UI_MOCK_MAX_STR + 1];
} mock_entry_t;

static mock_entry_t s_entries[UI_MOCK_MAX_ENTRIES];
static int s_count = 0;

void ui_mock_clear(void)
{
    memset(s_entries, 0, sizeof(s_entries));
    s_count = 0;
}

static const mock_entry_t * find_entry(const char * key)
{
    if(!key || !key[0]) return NULL;
    for(int i = 0; i < s_count; i++) {
        if(strcmp(s_entries[i].key, key) == 0) return &s_entries[i];
    }
    return NULL;
}

static mock_entry_t * get_or_alloc_entry(mock_entry_t * table, int * count, const char * key)
{
    for(int i = 0; i < *count; i++) {
        if(strcmp(table[i].key, key) == 0) return &table[i];
    }
    if(*count >= UI_MOCK_MAX_ENTRIES) return NULL;
    mock_entry_t * slot = &table[(*count)++];
    size_t len = strlen(key);
    memcpy(slot->key, key, len + 1);
    return slot;
}

static int str_eq_ci(const char * a, const char * b)
{
    while(*a && *b) {
        if(tolower((unsigned char)*a) != tolower((unsigned char)*b)) return 0;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

static void skip_ws(const char ** pp)
{
    const char * p = *pp;
    while(*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    *pp = p;
}

static int hex_val(char c)
{
    if(c >= '0' && c <= '9') return c - '0';
    if(c >= 'a' && c <= 'f') return c - 'a' + 10;
    if(c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int parse_hex4(const char ** pp, uint32_t * out)
{
    const char * p = *pp;
    uint32_t v = 0;
    for(int i = 0; i < 4; i++) {
        int h = hex_val(p[i]);
        if(h < 0) return -1;
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    *pp = p + 4;
    return 0;
}

static int append_utf8(char * out, size_t max_bytes, size_t * len, uint32_t cp)
{
    char enc[4];
    size_t n = 0;
    if(cp == 0 || cp > 0x10FFFFu) return -1;
    if(cp <= 0x7Fu) {
        enc[0] = (char)cp;
        n = 1;
    }
    else if(cp <= 0x7FFu) {
        enc[0] = (char)(0xC0u | (cp >> 6));
        enc[1] = (char)(0x80u | (cp & 0x3Fu));
        n = 2;
    }
    else if(cp <= 0xFFFFu) {
        enc[0] = (char)(0xE0u | (cp >> 12));
        enc[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[2] = (char)(0x80u | (cp & 0x3Fu));
        n = 3;
    }
    else {
        enc[0] = (char)(0xF0u | (cp >> 18));
        enc[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        enc[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        enc[3] = (char)(0x80u | (cp & 0x3Fu));
        n = 4;
    }
    if(*len + n > max_bytes) return -1;
    memcpy(out + *len, enc, n);
    *len += n;
    return 0;
}

static int parse_json_string(const char ** pp, char * out, size_t max_bytes)
{
    const char * p = *pp;
    size_t len = 0;
    if(*p != '"') return -1;
    p++;
    while(*p != '\0' && *p != '"') {
        unsigned char c = (unsigned char)*p++;
        if(c < 0x20u) return -1;
        if(c == '\\') {
            char esc = *p++;
            switch(esc) {
                case '"':  c = '"';  break;
                case '\\': c = '\\'; break;
                case '/':  c = '/';  break;
                case 'b':  c = '\b'; break;
                case 'f':  c = '\f'; break;
                case 'n':  c = '\n'; break;
                case 'r':  c = '\r'; break;
                case 't':  c = '\t'; break;
                case 'u': {
                    uint32_t cp = 0;
                    if(parse_hex4(&p, &cp) != 0) return -1;
                    if(cp >= 0xD800u && cp <= 0xDBFFu) {
                        uint32_t lo = 0;
                        if(p[0] != '\\' || p[1] != 'u') return -1;
                        p += 2;
                        if(parse_hex4(&p, &lo) != 0) return -1;
                        if(lo < 0xDC00u || lo > 0xDFFFu) return -1;
                        cp = 0x10000u + (((cp - 0xD800u) << 10) | (lo - 0xDC00u));
                    }
                    else if(cp >= 0xDC00u && cp <= 0xDFFFu) {
                        return -1;
                    }
                    if(append_utf8(out, max_bytes, &len, cp) != 0) return -1;
                    continue;
                }
                default:
                    return -1;
            }
        }
        if(len + 1 > max_bytes) return -1;
        out[len++] = (char)c;
    }
    if(*p != '"') return -1;
    out[len] = '\0';
    *pp = p + 1;
    return 0;
}

static int parse_json_number(const char ** pp, double * out_num, char * out_str, size_t max_bytes)
{
    const char * start = *pp;
    const char * p = start;
    if(*p == '-') p++;
    if(*p == '0') {
        p++;
    }
    else if(*p >= '1' && *p <= '9') {
        while(*p >= '0' && *p <= '9') p++;
    }
    else {
        return -1;
    }
    if(*p == '.') {
        p++;
        if(*p < '0' || *p > '9') return -1;
        while(*p >= '0' && *p <= '9') p++;
    }
    if(*p == 'e' || *p == 'E') {
        p++;
        if(*p == '+' || *p == '-') p++;
        if(*p < '0' || *p > '9') return -1;
        while(*p >= '0' && *p <= '9') p++;
    }

    size_t raw_len = (size_t)(p - start);
    if(raw_len == 0 || raw_len > 64) return -1;
    char tmp[65];
    memcpy(tmp, start, raw_len);
    tmp[raw_len] = '\0';

    errno = 0;
    char * end = NULL;
    double val = strtod(tmp, &end);
    if(end != tmp + raw_len || errno == ERANGE || !isfinite(val)) return -1;
    if(val == 0.0) val = 0.0;

    *out_num = val;
    int written = snprintf(out_str, max_bytes + 1, "%.15g", val);
    if(written < 0 || (size_t)written > max_bytes) return -1;
    *pp = p;
    return 0;
}

int ui_mock_load_file(const char * utf8_path)
{
    if(!utf8_path || !utf8_path[0]) return -1;

    FILE * f = lvglui_fopen_utf8(utf8_path, L"rb");
    if(!f) return -1;

    size_t cap = 4096;
    size_t size = 0;
    char * buf = (char *)malloc(cap + 1);
    if(!buf) {
        fclose(f);
        return -1;
    }
    for(;;) {
        if(size == cap) {
            if(cap >= UI_MOCK_MAX_FILE_BYTES) {
                /* Accept files of exact UI_MOCK_MAX_FILE_BYTES (1 MiB). */
                int extra = fgetc(f);
                if(extra == EOF && !ferror(f)) break;
                free(buf);
                fclose(f);
                return -1;
            }
            size_t next = cap * 2;
            if(next > UI_MOCK_MAX_FILE_BYTES) next = UI_MOCK_MAX_FILE_BYTES;
            char * grown = (char *)realloc(buf, next + 1);
            if(!grown) {
                free(buf);
                fclose(f);
                return -1;
            }
            buf = grown;
            cap = next;
        }
        size_t got = fread(buf + size, 1, cap - size, f);
        size += got;
        if(got == 0) {
            if(ferror(f)) {
                free(buf);
                fclose(f);
                return -1;
            }
            break;
        }
    }
    fclose(f);

    if(memchr(buf, '\0', size) != NULL) {
        free(buf);
        return -1;
    }
    buf[size] = '\0';

    /* Parse completely into a temporary table and commit atomically only on
     * success so a broken file never wipes previously loaded mock data. */
    mock_entry_t * next_entries = (mock_entry_t *)calloc(UI_MOCK_MAX_ENTRIES, sizeof(mock_entry_t));
    if(!next_entries) {
        free(buf);
        return -1;
    }
    int next_count = 0;

    const char * p = buf;
    /* Strip optional UTF-8 BOM. */
    if(size >= 3 && (unsigned char)p[0] == 0xEFu && (unsigned char)p[1] == 0xBBu && (unsigned char)p[2] == 0xBFu) {
        p += 3;
    }

    skip_ws(&p);
    if(*p != '{') goto fail;
    p++;
    skip_ws(&p);

    if(*p == '}') {
        p++;
        skip_ws(&p);
        if(*p != '\0') goto fail;
        goto commit;
    }

    for(;;) {
        char key[UI_MOCK_MAX_KEY + 1];
        if(parse_json_string(&p, key, UI_MOCK_MAX_KEY) != 0 || key[0] == '\0') goto fail;
        skip_ws(&p);
        if(*p != ':') goto fail;
        p++;
        skip_ws(&p);

        mock_entry_t temp;
        memset(&temp, 0, sizeof(temp));
        if(*p == '"') {
            temp.type = MOCK_TYPE_STR;
            if(parse_json_string(&p, temp.str_val, UI_MOCK_MAX_STR) != 0) goto fail;
        }
        else if(strncmp(p, "true", 4) == 0 && (p[4] == ',' || p[4] == '}' || isspace((unsigned char)p[4]))) {
            temp.type = MOCK_TYPE_BOOL;
            temp.bool_val = 1;
            temp.num_val = 1.0;
            strcpy(temp.str_val, "true");
            p += 4;
        }
        else if(strncmp(p, "false", 5) == 0 && (p[5] == ',' || p[5] == '}' || isspace((unsigned char)p[5]))) {
            temp.type = MOCK_TYPE_BOOL;
            temp.bool_val = 0;
            temp.num_val = 0.0;
            strcpy(temp.str_val, "false");
            p += 5;
        }
        else if(*p == '-' || (*p >= '0' && *p <= '9')) {
            temp.type = MOCK_TYPE_NUM;
            if(parse_json_number(&p, &temp.num_val, temp.str_val, UI_MOCK_MAX_STR) != 0) goto fail;
            temp.bool_val = temp.num_val != 0.0 ? 1 : 0;
        }
        else {
            goto fail;
        }

        mock_entry_t * slot = get_or_alloc_entry(next_entries, &next_count, key);
        if(!slot) goto fail;
        slot->type = temp.type;
        slot->num_val = temp.num_val;
        slot->bool_val = temp.bool_val;
        memcpy(slot->str_val, temp.str_val, sizeof(slot->str_val));

        skip_ws(&p);
        if(*p == ',') {
            p++;
            skip_ws(&p);
            if(*p == '}') goto fail;
            continue;
        }
        if(*p == '}') {
            p++;
            break;
        }
        goto fail;
    }

    skip_ws(&p);
    if(*p != '\0') goto fail;

commit:
    if(next_count > 0) {
        memcpy(s_entries, next_entries, (size_t)next_count * sizeof(mock_entry_t));
    }
    if(next_count < UI_MOCK_MAX_ENTRIES) {
        memset(s_entries + next_count, 0,
               (size_t)(UI_MOCK_MAX_ENTRIES - next_count) * sizeof(mock_entry_t));
    }
    s_count = next_count;
    free(next_entries);
    free(buf);
    return 0;

fail:
    free(next_entries);
    free(buf);
    return -1;
}

int lvglui_mock_has(const char * key)
{
    return find_entry(key) != NULL ? 1 : 0;
}

double lvglui_mock_num(const char * key, double fallback)
{
    const mock_entry_t * e = find_entry(key);
    if(!e) return fallback;
    if(e->type == MOCK_TYPE_NUM) return e->num_val;
    if(e->type == MOCK_TYPE_BOOL) return e->bool_val ? 1.0 : 0.0;
    if(e->str_val[0] == '\0' || isspace((unsigned char)e->str_val[0])) return fallback;
    errno = 0;
    char * end = NULL;
    double v = strtod(e->str_val, &end);
    if(end != e->str_val && *end == '\0' && errno != ERANGE && isfinite(v)) return v;
    return fallback;
}

int lvglui_mock_bool(const char * key, int fallback)
{
    const mock_entry_t * e = find_entry(key);
    if(!e) return fallback;
    if(e->type == MOCK_TYPE_BOOL) return e->bool_val ? 1 : 0;
    if(e->type == MOCK_TYPE_NUM) return e->num_val != 0.0 ? 1 : 0;
    if(str_eq_ci(e->str_val, "true") || strcmp(e->str_val, "1") == 0 || str_eq_ci(e->str_val, "yes")) return 1;
    if(str_eq_ci(e->str_val, "false") || strcmp(e->str_val, "0") == 0 || str_eq_ci(e->str_val, "no")) return 0;
    return fallback;
}

const char * lvglui_mock_str(const char * key, const char * fallback)
{
    const mock_entry_t * e = find_entry(key);
    if(!e) return fallback;
    return e->str_val;
}
