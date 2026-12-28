// SPDX-License-Identifier: MIT
// Diagnostic interposition only. The original Ruby binary remains unchanged.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef unsigned long value_t;
static value_t last_class, last_id;
static const void *last_entry;
static unsigned long calls;

const void *rb_method_entry_at(value_t klass, value_t id) {
    static const void *(*next)(value_t, value_t);
    if (!next) {
        next = dlsym(RTLD_NEXT, "rb_method_entry_at");
        if (!next) _exit(125);
        write(2, "METHOD_PROBE_ACTIVE\n", 20);
    }
    const void *entry = next(klass, id);
    last_class = klass;
    last_id = id;
    last_entry = entry;
    ++calls;
    return entry;
}

__attribute__((noreturn))
void rb_bug(const char *fmt, ...) {
    static void (*next)(const char *, ...);
    const char *(*id2name)(value_t) = dlsym(RTLD_NEXT, "rb_id2name");
    value_t *integer = dlsym(RTLD_NEXT, "rb_cInteger");
    value_t *floating = dlsym(RTLD_NEXT, "rb_cFloat");
    char msg[1024], line[512];
    va_list args;
    va_start(args, fmt);
    vsnprintf(msg, sizeof(msg), fmt, args);
    va_end(args);
    const char *name = (id2name && last_id) ? id2name(last_id) : "?";
    int n = snprintf(line, sizeof(line),
        "METHOD_PROBE_BUG calls=%lu class=%#lx id=%#lx name=%s entry=%p integer=%d float=%d\n",
        calls, last_class, last_id, name ? name : "?", last_entry,
        integer && *integer == last_class, floating && *floating == last_class);
    if (n > 0) write(2, line, (size_t)n < sizeof(line) ? (size_t)n : sizeof(line)-1);
    next = dlsym(RTLD_NEXT, "rb_bug");
    if (next) next("%s", msg);
    abort();
}
