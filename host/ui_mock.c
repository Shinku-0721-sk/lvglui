/**
 * @file ui_mock.c
 * Pure C11 zero-dependency flat JSON KV store and fixed-capacity ring-buffer
 * message queue for runtime ui_port mock data and virtual-clock simulation.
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
    int is_int;
    int64_t int_val;
    double num_val;
    int bool_val;
    char str_val[UI_MOCK_MAX_STR + 1];
} mock_entry_t;

static mock_entry_t s_entries[UI_MOCK_MAX_ENTRIES];
static int s_count = 0;

/* Fixed-capacity ring buffer (zero heap allocation). */
static ui_mock_msg_t s_queue[UI_MOCK_QUEUE_CAP];
static int s_q_head = 0;
static int s_q_tail = 0;
static int s_q_count = 0;
static uint32_t s_q_dropped = 0;

/* Fixed-capacity outbound command ring buffer (zero heap allocation). */
static ui_mock_emit_event_t s_emit_queue[UI_MOCK_EMIT_CAP];
static size_t s_emit_head = 0u;
static size_t s_emit_tail = 0u;
static size_t s_emit_count = 0u;
static size_t s_emit_dropped = 0u;
static uint32_t (*s_clock_fn)(void) = NULL;

/* ---- runtime access coverage tracking (fixed capacity, zero heap) -------- */
#define UI_MOCK_COV_STR_MAX 64

typedef struct {
    char items[UI_MOCK_COV_CAP][UI_MOCK_COV_STR_MAX + 1];
    int count;
    int truncated;
} cov_set_t;

static cov_set_t s_accessed_keys;
static cov_set_t s_defined_keys;
static cov_set_t s_sim_defined_keys;
static cov_set_t s_sim_defined_topics;
static cov_set_t s_accessed_topics;
static cov_set_t s_consumed_topics;
static cov_set_t s_emitted_topics;

void ui_mock_coverage_reset(void)
{
    memset(&s_accessed_keys, 0, sizeof(s_accessed_keys));
    memset(&s_defined_keys, 0, sizeof(s_defined_keys));
    memset(&s_sim_defined_keys, 0, sizeof(s_sim_defined_keys));
    memset(&s_sim_defined_topics, 0, sizeof(s_sim_defined_topics));
    memset(&s_accessed_topics, 0, sizeof(s_accessed_topics));
    memset(&s_consumed_topics, 0, sizeof(s_consumed_topics));
    memset(&s_emitted_topics, 0, sizeof(s_emitted_topics));
}

static int cov_set_contains(const cov_set_t * set, const char * value)
{
    if(!set || !value) return 0;
    for(int i = 0; i < set->count; i++) {
        if(strcmp(set->items[i], value) == 0) return 1;
    }
    return 0;
}

static void cov_set_append(cov_set_t * set, const char * value)
{
    if(!set || !value) return;
    if(set->count >= UI_MOCK_COV_CAP) {
        set->truncated = 1;
        return;
    }
    size_t len = strlen(value);
    if(len > UI_MOCK_COV_STR_MAX) len = UI_MOCK_COV_STR_MAX;
    memcpy(set->items[set->count], value, len);
    set->items[set->count][len] = '\0';
    set->count++;
}

static void cov_set_add(cov_set_t * set, const char * value)
{
    if(!set || !value || !value[0]) return;
    char norm[UI_MOCK_COV_STR_MAX + 1];
    size_t len = strlen(value);
    if(len > UI_MOCK_COV_STR_MAX) len = UI_MOCK_COV_STR_MAX;
    memcpy(norm, value, len);
    norm[len] = '\0';
    if(cov_set_contains(set, norm)) return;
    cov_set_append(set, norm);
}

static int cov_cmp_str(const void * a, const void * b)
{
    return strcmp((const char *)a, (const char *)b);
}

static void cov_derive_missing(const cov_set_t * accessed, const cov_set_t * defined, cov_set_t * out)
{
    memset(out, 0, sizeof(*out));
    for(int i = 0; i < accessed->count; i++) {
        if(!cov_set_contains(defined, accessed->items[i])) cov_set_append(out, accessed->items[i]);
    }
    if(out->count > 1) {
        qsort(out->items, (size_t)out->count, sizeof(out->items[0]), cov_cmp_str);
    }
}

static void cov_write_json_string(FILE * out, const char * s)
{
    fputc('"', out);
    if(s) {
        for(const unsigned char * p = (const unsigned char *)s; *p; p++) {
            unsigned char c = *p;
            switch(c) {
                case '"':  fputs("\\\"", out); break;
                case '\\': fputs("\\\\", out); break;
                case '\n': fputs("\\n", out); break;
                case '\r': fputs("\\r", out); break;
                case '\t': fputs("\\t", out); break;
                default:
                    if(c < 0x20u) fprintf(out, "\\u%04x", (unsigned int)c);
                    else fputc((int)c, out);
                    break;
            }
        }
    }
    fputc('"', out);
}

static void cov_write_json_array(FILE * out, const cov_set_t * set)
{
    fputc('[', out);
    for(int i = 0; i < set->count; i++) {
        if(i > 0) fputc(',', out);
        cov_write_json_string(out, set->items[i]);
    }
    fputc(']', out);
}

void ui_mock_dump_coverage_json(FILE * out)
{
    if(!out) return;
    cov_set_t missing_keys;
    cov_set_t unused_keys;
    cov_set_t missing_topics;
    cov_set_t unused_topics;

    cov_derive_missing(&s_accessed_keys, &s_defined_keys, &missing_keys);
    cov_derive_missing(&s_sim_defined_keys, &s_accessed_keys, &unused_keys);
    cov_derive_missing(&s_accessed_topics, &s_sim_defined_topics, &missing_topics);

    memset(&unused_topics, 0, sizeof(unused_topics));
    for(int i = 0; i < s_sim_defined_topics.count; i++) {
        const char * topic = s_sim_defined_topics.items[i];
        if(!cov_set_contains(&s_accessed_topics, topic) && !cov_set_contains(&s_consumed_topics, topic)) {
            cov_set_append(&unused_topics, topic);
        }
    }
    if(unused_topics.count > 1) {
        qsort(unused_topics.items, (size_t)unused_topics.count, sizeof(unused_topics.items[0]), cov_cmp_str);
    }

    /* Sort the directly-reported sets in place for deterministic output. */
    if(s_accessed_keys.count > 1) {
        qsort(s_accessed_keys.items, (size_t)s_accessed_keys.count, sizeof(s_accessed_keys.items[0]), cov_cmp_str);
    }
    if(s_accessed_topics.count > 1) {
        qsort(s_accessed_topics.items, (size_t)s_accessed_topics.count, sizeof(s_accessed_topics.items[0]), cov_cmp_str);
    }
    if(s_emitted_topics.count > 1) {
        qsort(s_emitted_topics.items, (size_t)s_emitted_topics.count, sizeof(s_emitted_topics.items[0]), cov_cmp_str);
    }

    fputs("sim_cov {\"accessedKeys\":", out);
    cov_write_json_array(out, &s_accessed_keys);
    fputs(",\"missingKeys\":", out);
    cov_write_json_array(out, &missing_keys);
    fputs(",\"unusedKeys\":", out);
    cov_write_json_array(out, &unused_keys);
    fputs(",\"accessedTopics\":", out);
    cov_write_json_array(out, &s_accessed_topics);
    fputs(",\"missingTopics\":", out);
    cov_write_json_array(out, &missing_topics);
    fputs(",\"unusedTopics\":", out);
    cov_write_json_array(out, &unused_topics);
    fputs(",\"emittedTopics\":", out);
    cov_write_json_array(out, &s_emitted_topics);
    {
        int any_truncated = s_accessed_keys.truncated || s_defined_keys.truncated
            || s_sim_defined_keys.truncated || s_sim_defined_topics.truncated
            || s_accessed_topics.truncated || s_consumed_topics.truncated
            || s_emitted_topics.truncated
            || missing_keys.truncated || unused_keys.truncated
            || missing_topics.truncated || unused_topics.truncated;
        if(any_truncated) {
            int first = 1;
            fputs(",\"truncated\":true,\"truncatedSets\":[", out);
#define EMIT_TRUNC_SET(cond, name) do { \
    if(cond) { \
        if(!first) fputc(',', out); \
        fputs("\"" name "\"", out); \
        first = 0; \
    } \
} while(0)
            EMIT_TRUNC_SET(s_accessed_keys.truncated, "accessedKeys");
            EMIT_TRUNC_SET(s_defined_keys.truncated, "definedKeys");
            EMIT_TRUNC_SET(s_sim_defined_keys.truncated, "simDefinedKeys");
            EMIT_TRUNC_SET(s_sim_defined_topics.truncated, "definedTopics");
            EMIT_TRUNC_SET(s_accessed_topics.truncated, "accessedTopics");
            EMIT_TRUNC_SET(s_consumed_topics.truncated, "consumedTopics");
            EMIT_TRUNC_SET(s_emitted_topics.truncated, "emittedTopics");
            EMIT_TRUNC_SET(missing_keys.truncated, "missingKeys");
            EMIT_TRUNC_SET(unused_keys.truncated, "unusedKeys");
            EMIT_TRUNC_SET(missing_topics.truncated, "missingTopics");
            EMIT_TRUNC_SET(unused_topics.truncated, "unusedTopics");
#undef EMIT_TRUNC_SET
            fputc(']', out);
        }
    }
    fputs("}\n", out);
}

void ui_mock_queue_clear(void)
{
    memset(s_queue, 0, sizeof(s_queue));
    s_q_head = 0;
    s_q_tail = 0;
    s_q_count = 0;
    s_q_dropped = 0;
}

void ui_mock_emit_clear(void)
{
    memset(s_emit_queue, 0, sizeof(s_emit_queue));
    s_emit_head = 0u;
    s_emit_tail = 0u;
    s_emit_count = 0u;
    s_emit_dropped = 0u;
}

void ui_mock_clear_keep_coverage(void)
{
    memset(s_entries, 0, sizeof(s_entries));
    s_count = 0;
    ui_mock_queue_clear();
}

void ui_mock_clear(void)
{
    memset(s_entries, 0, sizeof(s_entries));
    s_count = 0;
    ui_mock_queue_clear();
    ui_mock_emit_clear();
    ui_mock_coverage_reset();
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
    size_t len = strlen(key);
    if(len == 0 || len > UI_MOCK_MAX_KEY) return NULL;
    for(int i = 0; i < *count; i++) {
        if(strcmp(table[i].key, key) == 0) return &table[i];
    }
    if(*count >= UI_MOCK_MAX_ENTRIES) return NULL;
    mock_entry_t * slot = &table[(*count)++];
    memcpy(slot->key, key, len);
    slot->key[len] = '\0';
    return slot;
}

static int valid_mock_key(const char * key)
{
    if(!key || !key[0]) return 0;
    size_t len = strlen(key);
    return len > 0 && len <= UI_MOCK_MAX_KEY;
}

static int copy_bounded_str(char * dst, size_t dst_cap, const char * src, size_t max_len)
{
    if(!dst || dst_cap == 0 || !src) return -1;
    size_t len = strlen(src);
    if(len > max_len || len >= dst_cap) return -1;
    if(len > 0) memcpy(dst, src, len);
    dst[len] = '\0';
    return 0;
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

static int parse_json_number(const char ** pp, double * out_num, int * out_is_int, int64_t * out_int,
                             char * out_str, size_t max_bytes)
{
    const char * start = *pp;
    const char * p = start;
    int has_frac_or_exp = 0;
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
        has_frac_or_exp = 1;
        p++;
        if(*p < '0' || *p > '9') return -1;
        while(*p >= '0' && *p <= '9') p++;
    }
    if(*p == 'e' || *p == 'E') {
        has_frac_or_exp = 1;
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

    *out_is_int = 0;
    *out_int = 0;
    if(!has_frac_or_exp) {
        errno = 0;
        char * iend = NULL;
        long long iv = strtoll(tmp, &iend, 10);
        if(iend == tmp + raw_len && errno != ERANGE) {
            *out_is_int = 1;
            *out_int = (int64_t)iv;
        }
    }

    *out_num = val;
    int written = *out_is_int
        ? snprintf(out_str, max_bytes + 1, "%lld", (long long)*out_int)
        : snprintf(out_str, max_bytes + 1, "%.15g", val);
    if(written < 0 || (size_t)written > max_bytes) return -1;
    *pp = p;
    return 0;
}

static int ui_mock_load_file_impl(const char * utf8_path, int merge)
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
            temp.int_val = 1;
            temp.is_int = 1;
            strcpy(temp.str_val, "true");
            p += 4;
        }
        else if(strncmp(p, "false", 5) == 0 && (p[5] == ',' || p[5] == '}' || isspace((unsigned char)p[5]))) {
            temp.type = MOCK_TYPE_BOOL;
            temp.bool_val = 0;
            temp.num_val = 0.0;
            temp.int_val = 0;
            temp.is_int = 1;
            strcpy(temp.str_val, "false");
            p += 5;
        }
        else if(*p == '-' || (*p >= '0' && *p <= '9')) {
            temp.type = MOCK_TYPE_NUM;
            if(parse_json_number(&p, &temp.num_val, &temp.is_int, &temp.int_val,
                                 temp.str_val, UI_MOCK_MAX_STR) != 0) goto fail;
            temp.bool_val = temp.num_val != 0.0 ? 1 : 0;
        }
        else {
            goto fail;
        }

        mock_entry_t * slot = get_or_alloc_entry(next_entries, &next_count, key);
        if(!slot) goto fail;
        slot->type = temp.type;
        slot->is_int = temp.is_int;
        slot->int_val = temp.int_val;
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
    if(merge) {
        mock_entry_t * merged = (mock_entry_t *)calloc(UI_MOCK_MAX_ENTRIES, sizeof(mock_entry_t));
        if(!merged) goto fail;
        int merged_count = s_count;
        if(s_count > 0) {
            memcpy(merged, s_entries, (size_t)s_count * sizeof(mock_entry_t));
        }
        for(int i = 0; i < next_count; i++) {
            mock_entry_t * slot = get_or_alloc_entry(merged, &merged_count, next_entries[i].key);
            if(!slot) {
                free(merged);
                goto fail;
            }
            slot->type = next_entries[i].type;
            slot->is_int = next_entries[i].is_int;
            slot->int_val = next_entries[i].int_val;
            slot->num_val = next_entries[i].num_val;
            slot->bool_val = next_entries[i].bool_val;
            memcpy(slot->str_val, next_entries[i].str_val, sizeof(slot->str_val));
        }
        memcpy(s_entries, merged, (size_t)merged_count * sizeof(mock_entry_t));
        if(merged_count < UI_MOCK_MAX_ENTRIES) {
            memset(s_entries + merged_count, 0,
                   (size_t)(UI_MOCK_MAX_ENTRIES - merged_count) * sizeof(mock_entry_t));
        }
        s_count = merged_count;
        free(merged);
    }
    else {
        if(next_count > 0) {
            memcpy(s_entries, next_entries, (size_t)next_count * sizeof(mock_entry_t));
        }
        if(next_count < UI_MOCK_MAX_ENTRIES) {
            memset(s_entries + next_count, 0,
                   (size_t)(UI_MOCK_MAX_ENTRIES - next_count) * sizeof(mock_entry_t));
        }
        s_count = next_count;
    }
    for(int i = 0; i < next_count; i++) {
        cov_set_add(&s_defined_keys, next_entries[i].key);
    }
    free(next_entries);
    free(buf);
    return 0;

fail:
    free(next_entries);
    free(buf);
    return -1;
}

int ui_mock_load_file(const char * utf8_path)
{
    return ui_mock_load_file_impl(utf8_path, 0);
}

int ui_mock_merge_file(const char * utf8_path)
{
    return ui_mock_load_file_impl(utf8_path, 1);
}

int ui_mock_set_int(const char * key, int64_t v)
{
    if(!valid_mock_key(key)) return -1;
    mock_entry_t * slot = get_or_alloc_entry(s_entries, &s_count, key);
    if(!slot) return -1;
    slot->type = MOCK_TYPE_NUM;
    slot->is_int = 1;
    slot->int_val = v;
    slot->num_val = (double)v;
    slot->bool_val = v != 0 ? 1 : 0;
    snprintf(slot->str_val, sizeof(slot->str_val), "%lld", (long long)v);
    slot->str_val[UI_MOCK_MAX_STR] = '\0';
    cov_set_add(&s_defined_keys, key);
    cov_set_add(&s_sim_defined_keys, key);
    return 0;
}

int ui_mock_set_double(const char * key, double v)
{
    if(!valid_mock_key(key) || !isfinite(v)) return -1;
    if(v == 0.0) v = 0.0;
    mock_entry_t * slot = get_or_alloc_entry(s_entries, &s_count, key);
    if(!slot) return -1;
    slot->type = MOCK_TYPE_NUM;
    slot->is_int = 0;
    slot->int_val = 0;
    slot->num_val = v;
    slot->bool_val = v != 0.0 ? 1 : 0;
    snprintf(slot->str_val, sizeof(slot->str_val), "%.15g", v);
    slot->str_val[UI_MOCK_MAX_STR] = '\0';
    cov_set_add(&s_defined_keys, key);
    cov_set_add(&s_sim_defined_keys, key);
    return 0;
}

int ui_mock_set_bool(const char * key, int v)
{
    if(!valid_mock_key(key)) return -1;
    mock_entry_t * slot = get_or_alloc_entry(s_entries, &s_count, key);
    if(!slot) return -1;
    int b = v != 0 ? 1 : 0;
    slot->type = MOCK_TYPE_BOOL;
    slot->is_int = 1;
    slot->int_val = b;
    slot->num_val = b ? 1.0 : 0.0;
    slot->bool_val = b;
    strcpy(slot->str_val, b ? "true" : "false");
    cov_set_add(&s_defined_keys, key);
    cov_set_add(&s_sim_defined_keys, key);
    return 0;
}

int ui_mock_set_str(const char * key, const char * v)
{
    if(!valid_mock_key(key) || !v) return -1;
    if(strlen(v) > UI_MOCK_MAX_STR) return -1;
    mock_entry_t * slot = get_or_alloc_entry(s_entries, &s_count, key);
    if(!slot) return -1;
    slot->type = MOCK_TYPE_STR;
    slot->is_int = 0;
    slot->int_val = 0;
    slot->num_val = 0.0;
    slot->bool_val = 0;
    copy_bounded_str(slot->str_val, sizeof(slot->str_val), v, UI_MOCK_MAX_STR);
    cov_set_add(&s_defined_keys, key);
    cov_set_add(&s_sim_defined_keys, key);
    return 0;
}

int lvglui_mock_has(const char * key)
{
    cov_set_add(&s_accessed_keys, key);
    return find_entry(key) != NULL ? 1 : 0;
}

double lvglui_mock_num(const char * key, double fallback)
{
    cov_set_add(&s_accessed_keys, key);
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
    cov_set_add(&s_accessed_keys, key);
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
    cov_set_add(&s_accessed_keys, key);
    const mock_entry_t * e = find_entry(key);
    if(!e) return fallback;
    return e->str_val;
}

int ui_mock_has(const char * key)
{
    return lvglui_mock_has(key);
}

int ui_mock_has_key_silent(const char * key)
{
    return find_entry(key) != NULL ? 1 : 0;
}

int ui_mock_entry_count(void)
{
    return s_count;
}

int64_t ui_mock_get_int(const char * key, int64_t fallback)
{
    cov_set_add(&s_accessed_keys, key);
    const mock_entry_t * e = find_entry(key);
    if(!e) return fallback;
    if(e->type == MOCK_TYPE_NUM) {
        if(e->is_int) return e->int_val;
        if(isfinite(e->num_val) && e->num_val >= (double)INT64_MIN && e->num_val <= 9223372036854775000.0) {
            return (int64_t)e->num_val;
        }
        return fallback;
    }
    if(e->type == MOCK_TYPE_BOOL) return e->bool_val ? 1 : 0;
    if(e->str_val[0] == '\0' || isspace((unsigned char)e->str_val[0])) return fallback;
    errno = 0;
    char * end = NULL;
    long long v = strtoll(e->str_val, &end, 10);
    if(end != e->str_val && *end == '\0' && errno != ERANGE) return (int64_t)v;
    return fallback;
}

double ui_mock_get_double(const char * key, double fallback)
{
    return lvglui_mock_num(key, fallback);
}

int ui_mock_get_bool(const char * key, int fallback)
{
    return lvglui_mock_bool(key, fallback);
}

const char * ui_mock_get_str(const char * key, const char * fallback)
{
    return lvglui_mock_str(key, fallback);
}

/* ---- fixed-capacity ring buffer message queue -------------------------- */

static int push_msg_prepare(uint32_t time_ms, const char * topic, ui_mock_val_type_t type, ui_mock_msg_t * out)
{
    if(!topic || !topic[0]) return -1;
    if(strlen(topic) > UI_MOCK_TOPIC_MAX) return -1;
    if(s_q_count >= UI_MOCK_QUEUE_CAP) {
        cov_set_add(&s_sim_defined_topics, topic);
        s_q_dropped++;
        return -1;
    }
    memset(out, 0, sizeof(*out));
    out->time_ms = time_ms;
    copy_bounded_str(out->topic, sizeof(out->topic), topic, UI_MOCK_TOPIC_MAX);
    out->type = type;
    return 0;
}

static void push_msg_commit(const ui_mock_msg_t * msg)
{
    s_queue[s_q_tail] = *msg;
    s_q_tail = (s_q_tail + 1) % UI_MOCK_QUEUE_CAP;
    s_q_count++;
    cov_set_add(&s_sim_defined_topics, msg->topic);
}

int ui_mock_push_int(uint32_t time_ms, const char * topic, int64_t v)
{
    ui_mock_msg_t msg;
    if(push_msg_prepare(time_ms, topic, UI_MOCK_VAL_INT, &msg) != 0) return -1;
    msg.i_val = v;
    msg.d_val = (double)v;
    msg.b_val = v != 0 ? 1 : 0;
    snprintf(msg.s_val, sizeof(msg.s_val), "%lld", (long long)v);
    msg.s_val[UI_MOCK_MSG_STR_MAX] = '\0';
    push_msg_commit(&msg);
    return 0;
}

int ui_mock_push_double(uint32_t time_ms, const char * topic, double v)
{
    if(!isfinite(v)) return -1;
    if(v == 0.0) v = 0.0;
    ui_mock_msg_t msg;
    if(push_msg_prepare(time_ms, topic, UI_MOCK_VAL_DOUBLE, &msg) != 0) return -1;
    msg.d_val = v;
    msg.i_val = (v >= (double)INT64_MIN && v <= 9223372036854775000.0) ? (int64_t)v : 0;
    msg.b_val = v != 0.0 ? 1 : 0;
    snprintf(msg.s_val, sizeof(msg.s_val), "%.15g", v);
    msg.s_val[UI_MOCK_MSG_STR_MAX] = '\0';
    push_msg_commit(&msg);
    return 0;
}

int ui_mock_push_bool(uint32_t time_ms, const char * topic, int v)
{
    ui_mock_msg_t msg;
    if(push_msg_prepare(time_ms, topic, UI_MOCK_VAL_BOOL, &msg) != 0) return -1;
    int b = v != 0 ? 1 : 0;
    msg.b_val = b;
    msg.i_val = b;
    msg.d_val = b ? 1.0 : 0.0;
    strcpy(msg.s_val, b ? "true" : "false");
    push_msg_commit(&msg);
    return 0;
}

int ui_mock_push_str(uint32_t time_ms, const char * topic, const char * v)
{
    if(!v || strlen(v) > UI_MOCK_MSG_STR_MAX) return -1;
    ui_mock_msg_t msg;
    if(push_msg_prepare(time_ms, topic, UI_MOCK_VAL_STR, &msg) != 0) return -1;
    copy_bounded_str(msg.s_val, sizeof(msg.s_val), v, UI_MOCK_MSG_STR_MAX);
    push_msg_commit(&msg);
    return 0;
}

int ui_mock_pop_msg(ui_mock_msg_t * out)
{
    if(!out || s_q_count <= 0) return 0;
    *out = s_queue[s_q_head];
    cov_set_add(&s_consumed_topics, out->topic);
    s_queue[s_q_head].topic[0] = '\0';
    s_queue[s_q_head].s_val[0] = '\0';
    s_q_head = (s_q_head + 1) % UI_MOCK_QUEUE_CAP;
    s_q_count--;
    return 1;
}

int ui_mock_pop_msg_by_topic(const char * topic, ui_mock_msg_t * out)
{
    if(topic && topic[0]) cov_set_add(&s_accessed_topics, topic);
    if(!topic || !topic[0] || !out || s_q_count <= 0) return 0;
    int match_offset = -1;
    for(int i = 0; i < s_q_count; i++) {
        int idx = (s_q_head + i) % UI_MOCK_QUEUE_CAP;
        if(strcmp(s_queue[idx].topic, topic) == 0) {
            match_offset = i;
            break;
        }
    }
    if(match_offset < 0) return 0;
    int match_idx = (s_q_head + match_offset) % UI_MOCK_QUEUE_CAP;
    *out = s_queue[match_idx];
    cov_set_add(&s_consumed_topics, out->topic);
    for(int i = match_offset; i < s_q_count - 1; i++) {
        int dst = (s_q_head + i) % UI_MOCK_QUEUE_CAP;
        int src = (s_q_head + i + 1) % UI_MOCK_QUEUE_CAP;
        s_queue[dst] = s_queue[src];
    }
    s_q_tail = (s_q_tail - 1 + UI_MOCK_QUEUE_CAP) % UI_MOCK_QUEUE_CAP;
    s_queue[s_q_tail].topic[0] = '\0';
    s_queue[s_q_tail].s_val[0] = '\0';
    s_q_count--;
    return 1;
}

int ui_mock_msg_count(void)
{
    return s_q_count;
}

uint32_t ui_mock_msg_dropped(void)
{
    return s_q_dropped;
}

/* ---- fixed-capacity outbound command ring buffer ----------------------- */

void ui_mock_set_clock(uint32_t (*fn)(void))
{
    s_clock_fn = fn;
}

static size_t emit_utf8_limit(const char * s, size_t limit)
{
    size_t n = 0u;
    while(n < limit && s[n] != '\0') n++;
    if(s[n] == '\0') return n;
    size_t end = n;
    while(end > 0u && (((unsigned char)s[end - 1u]) & 0xC0u) == 0x80u) end--;
    if(end > 0u) {
        unsigned char lead = (unsigned char)s[end - 1u];
        size_t need = 1u;
        if((lead & 0xF8u) == 0xF0u) need = 4u;
        else if((lead & 0xF0u) == 0xE0u) need = 3u;
        else if((lead & 0xE0u) == 0xC0u) need = 2u;
        if(end - 1u + need > n) n = end - 1u;
    }
    return n;
}

static int emit_prepare(const char * topic, ui_mock_val_type_t type, ui_mock_emit_event_t * out)
{
    if(!topic || !topic[0]) return -1;
    size_t len = strlen(topic);
    if(len > UI_MOCK_TOPIC_MAX || len >= sizeof(out->topic)) return -1;
    if(s_emit_count >= UI_MOCK_EMIT_CAP) {
        cov_set_add(&s_emitted_topics, topic);
        s_emit_dropped++;
        return -1;
    }
    memset(out, 0, sizeof(*out));
    out->t_ms = s_clock_fn ? s_clock_fn() : 0u;
    memcpy(out->topic, topic, len);
    out->topic[len] = '\0';
    out->type = type;
    return 0;
}

static void emit_commit(const ui_mock_emit_event_t * ev)
{
    s_emit_queue[s_emit_tail] = *ev;
    s_emit_tail = (s_emit_tail + 1u) % UI_MOCK_EMIT_CAP;
    s_emit_count++;
    cov_set_add(&s_emitted_topics, ev->topic);
}

int ui_mock_emit_int(const char * topic, int64_t val)
{
    ui_mock_emit_event_t ev;
    if(emit_prepare(topic, UI_MOCK_VAL_INT, &ev) != 0) return -1;
    ev.i_val = val;
    ev.d_val = (double)val;
    ev.b_val = val != 0 ? 1 : 0;
    snprintf(ev.s_val, sizeof(ev.s_val), "%lld", (long long)val);
    ev.s_val[UI_MOCK_MSG_STR_MAX] = '\0';
    emit_commit(&ev);
    return 0;
}

int ui_mock_emit_double(const char * topic, double val)
{
    if(!isfinite(val)) return -1;
    if(val == 0.0) val = 0.0;
    ui_mock_emit_event_t ev;
    if(emit_prepare(topic, UI_MOCK_VAL_DOUBLE, &ev) != 0) return -1;
    ev.d_val = val;
    ev.i_val = (val >= (double)INT64_MIN && val <= 9223372036854775000.0) ? (int64_t)val : 0;
    ev.b_val = val != 0.0 ? 1 : 0;
    snprintf(ev.s_val, sizeof(ev.s_val), "%.15g", val);
    ev.s_val[UI_MOCK_MSG_STR_MAX] = '\0';
    emit_commit(&ev);
    return 0;
}

int ui_mock_emit_bool(const char * topic, int val)
{
    ui_mock_emit_event_t ev;
    if(emit_prepare(topic, UI_MOCK_VAL_BOOL, &ev) != 0) return -1;
    int b = val != 0 ? 1 : 0;
    ev.b_val = b;
    ev.i_val = b;
    ev.d_val = b ? 1.0 : 0.0;
    strcpy(ev.s_val, b ? "true" : "false");
    emit_commit(&ev);
    return 0;
}

int ui_mock_emit_str(const char * topic, const char * val)
{
    if(!val) return -1;
    ui_mock_emit_event_t ev;
    if(emit_prepare(topic, UI_MOCK_VAL_STR, &ev) != 0) return -1;
    size_t len = emit_utf8_limit(val, UI_MOCK_MSG_STR_MAX);
    if(len > 0u) memcpy(ev.s_val, val, len);
    ev.s_val[len] = '\0';
    emit_commit(&ev);
    return 0;
}

int ui_mock_emit_pop(ui_mock_emit_event_t * out)
{
    if(!out || s_emit_count == 0u) return 0;
    *out = s_emit_queue[s_emit_head];
    s_emit_queue[s_emit_head].topic[0] = '\0';
    s_emit_queue[s_emit_head].s_val[0] = '\0';
    s_emit_head = (s_emit_head + 1u) % UI_MOCK_EMIT_CAP;
    s_emit_count--;
    return 1;
}

typedef struct {
    char * buf;
    size_t cap;
    size_t pos;
    int overflow;
} emit_buf_t;

static void emit_buf_putc(emit_buf_t * eb, char c)
{
    if(eb->overflow) return;
    if(eb->pos >= eb->cap - 2u) {
        eb->overflow = 1;
        return;
    }
    eb->buf[eb->pos++] = c;
}

static void emit_buf_puts(emit_buf_t * eb, const char * s)
{
    if(!s) return;
    while(*s != '\0' && !eb->overflow) {
        emit_buf_putc(eb, *s++);
    }
}

static void emit_buf_json_str(emit_buf_t * eb, const char * s)
{
    emit_buf_putc(eb, '"');
    if(s) {
        for(const unsigned char * p = (const unsigned char *)s; *p != '\0' && !eb->overflow; ++p) {
            unsigned char c = *p;
            switch(c) {
                case '"':  emit_buf_puts(eb, "\\\""); break;
                case '\\': emit_buf_puts(eb, "\\\\"); break;
                case '\b': emit_buf_puts(eb, "\\b");  break;
                case '\f': emit_buf_puts(eb, "\\f");  break;
                case '\n': emit_buf_puts(eb, "\\n");  break;
                case '\r': emit_buf_puts(eb, "\\r");  break;
                case '\t': emit_buf_puts(eb, "\\t");  break;
                default:
                    if(c < 0x20u) {
                        char esc[8];
                        snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
                        emit_buf_puts(eb, esc);
                    }
                    else {
                        emit_buf_putc(eb, (char)c);
                    }
                    break;
            }
        }
    }
    emit_buf_putc(eb, '"');
}

int ui_mock_emit_drain_json(char * buf, size_t cap, size_t * out_count, size_t * out_dropped)
{
    if(out_count) *out_count = 0u;
    if(out_dropped) *out_dropped = s_emit_dropped;
    if(!buf || cap < 3u) return -1;

    emit_buf_t eb;
    eb.buf = buf;
    eb.cap = cap;
    eb.pos = 0u;
    eb.overflow = 0;

    emit_buf_putc(&eb, '[');

    size_t drained = 0u;
    int truncated = 0;
    while(s_emit_count > 0u) {
        const ui_mock_emit_event_t * ev = &s_emit_queue[s_emit_head];
        size_t saved_pos = eb.pos;
        eb.overflow = 0;

        if(drained > 0u) emit_buf_putc(&eb, ',');
        char head[32];
        snprintf(head, sizeof(head), "{\"t\":%u,\"topic\":", (unsigned)ev->t_ms);
        emit_buf_puts(&eb, head);
        emit_buf_json_str(&eb, ev->topic);
        emit_buf_puts(&eb, ",\"value\":");
        switch(ev->type) {
            case UI_MOCK_VAL_INT: {
                char num[32];
                snprintf(num, sizeof(num), "%lld", (long long)ev->i_val);
                emit_buf_puts(&eb, num);
                break;
            }
            case UI_MOCK_VAL_DOUBLE: {
                char num[64];
                if(isfinite(ev->d_val)) {
                    double dv = ev->d_val == 0.0 ? 0.0 : ev->d_val;
                    snprintf(num, sizeof(num), "%.15g", dv);
                }
                else {
                    strcpy(num, "0");
                }
                emit_buf_puts(&eb, num);
                break;
            }
            case UI_MOCK_VAL_BOOL:
                emit_buf_puts(&eb, ev->b_val ? "true" : "false");
                break;
            case UI_MOCK_VAL_STR:
            default:
                emit_buf_json_str(&eb, ev->s_val);
                break;
            }
        emit_buf_putc(&eb, '}');

        if(eb.overflow) {
            eb.pos = saved_pos;
            truncated = 1;
            break;
        }

        s_emit_queue[s_emit_head].topic[0] = '\0';
        s_emit_queue[s_emit_head].s_val[0] = '\0';
        s_emit_head = (s_emit_head + 1u) % UI_MOCK_EMIT_CAP;
        s_emit_count--;
        drained++;
    }

    buf[eb.pos++] = ']';
    buf[eb.pos] = '\0';
    if(out_count) *out_count = drained;
    if(out_dropped) *out_dropped = s_emit_dropped;
    return truncated ? -2 : 0;
}

size_t ui_mock_emit_count(void)
{
    return s_emit_count;
}

size_t ui_mock_emit_dropped(void)
{
    return s_emit_dropped;
}
