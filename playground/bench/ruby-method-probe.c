// SPDX-License-Identifier: MIT
// Capture the caller state before Ruby's rb_bug prologue modifies registers.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((constructor)) static void loaded(void) {
    write(2, "METHOD_PROBE_ACTIVE\n", 20);
}

// Stack layout: rax, rcx, rdx, rsi, rdi, r8, r9, r10, r11,
// rbx, rbp, r12, r13, r14, r15, return address.
__attribute__((used, noinline, noreturn))
void probe_bug(const char *fmt, const unsigned long *r) {
    Dl_info info = {0};
    char line[1024];
    dladdr((void *)r[15], &info);
    unsigned long pc = r[15] - (unsigned long)info.dli_fbase;
    int n = snprintf(line, sizeof(line),
        "METHOD_PROBE_BUG module=%s pc=%#lx rax=%#lx rcx=%#lx rdx=%#lx "
        "rsi=%#lx rdi=%#lx r8=%#lx r9=%#lx r10=%#lx r11=%#lx "
        "rbx=%#lx rbp=%#lx r12=%#lx r13=%#lx r14=%#lx r15=%#lx\n",
        info.dli_fname ? info.dli_fname : "?", pc, r[0], r[1], r[2],
        r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11],
        r[12], r[13], r[14]);
    if (n > 0) write(2, line, (size_t)n < sizeof(line) ? (size_t)n : sizeof(line)-1);
    void (*next)(const char *, ...) = dlsym(RTLD_NEXT, "rb_bug");
    if (next && strcmp(fmt, "undefined optimized method: %s") == 0)
        next(fmt, (const char *)r[3]);
    if (next) next("Ruby probe intercepted unexpected bug: %s", fmt);
    abort();
}

__attribute__((naked, noreturn))
void rb_bug(const char *fmt, ...) {
    __asm__ volatile(
        "push %r15\n\t" "push %r14\n\t" "push %r13\n\t" "push %r12\n\t"
        "push %rbp\n\t" "push %rbx\n\t" "push %r11\n\t" "push %r10\n\t"
        "push %r9\n\t"  "push %r8\n\t"  "push %rdi\n\t" "push %rsi\n\t"
        "push %rdx\n\t" "push %rcx\n\t" "push %rax\n\t"
        "mov %rsp, %rsi\n\t" "call probe_bug\n\t" "ud2\n\t");
}
