// SPDX-License-Identifier: MIT
// Tiny musl LD_PRELOAD SA_SIGINFO fault catcher (fallback if ptrace is unavailable).
#define _GNU_SOURCE
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ucontext.h>
#include <unistd.h>

static void safe_write(const char *s) {
    (void)write(2, s, strlen(s));
}

static void on_sig(int sig, siginfo_t *si, void *uctx) {
    ucontext_t *uc = (ucontext_t *)uctx;
    unsigned long long rip = (unsigned long long)uc->uc_mcontext.gregs[REG_RIP];
    unsigned long long rsp = (unsigned long long)uc->uc_mcontext.gregs[REG_RSP];
    unsigned long long rbp = (unsigned long long)uc->uc_mcontext.gregs[REG_RBP];
    unsigned long long rax = (unsigned long long)uc->uc_mcontext.gregs[REG_RAX];
    unsigned long long rbx = (unsigned long long)uc->uc_mcontext.gregs[REG_RBX];
    unsigned long long rcx = (unsigned long long)uc->uc_mcontext.gregs[REG_RCX];
    unsigned long long rdx = (unsigned long long)uc->uc_mcontext.gregs[REG_RDX];
    unsigned long long rsi = (unsigned long long)uc->uc_mcontext.gregs[REG_RSI];
    unsigned long long rdi = (unsigned long long)uc->uc_mcontext.gregs[REG_RDI];
    unsigned long long addr = (unsigned long long)(uintptr_t)(si ? si->si_addr : 0);
    int code = si ? si->si_code : 0;

    char buf[1024];
    int n = snprintf(buf, sizeof(buf),
        "\n[LIBTRAP_FAULT sig=%d code=%d addr=0x%llx]\n"
        "REGS rip=0x%llx rsp=0x%llx rbp=0x%llx rax=0x%llx rbx=0x%llx rcx=0x%llx rdx=0x%llx rsi=0x%llx rdi=0x%llx\n",
        sig, code, addr, rip, rsp, rbp, rax, rbx, rcx, rdx, rsi, rdi);
    if (n > 0) (void)write(2, buf, (size_t)n);

    // Best-effort dump of maps line matching rip & si_addr
    int fd = open("/proc/self/maps", O_RDONLY);
    if (fd >= 0) {
        char mbuf[4096];
        ssize_t r = read(fd, mbuf, sizeof(mbuf) - 1);
        close(fd);
        if (r > 0) {
            mbuf[r] = 0;
            char *p = mbuf;
            while (*p) {
                char *nl = strchr(p, '\n');
                if (nl) *nl = 0;
                unsigned long long s = 0, e = 0, off = 0;
                if (sscanf(p, "%llx-%llx %*4s %llx", &s, &e, &off) == 3) {
                    if (rip >= s && rip < e) {
                        int m = snprintf(buf, sizeof(buf), "MAP_RIP file_off=0x%llx %s\n", rip - s + off, p);
                        if (m > 0) (void)write(2, buf, (size_t)m);
                    }
                    if (addr && addr >= s && addr < e) {
                        int m = snprintf(buf, sizeof(buf), "MAP_ADDR file_off=0x%llx %s\n", addr - s + off, p);
                        if (m > 0) (void)write(2, buf, (size_t)m);
                    }
                }
                if (!nl) break;
                p = nl + 1;
            }
        }
    }
    safe_write("[LIBTRAP_END]\n");
    _exit(128 + sig);
}

__attribute__((constructor)) static void libtrap_init(void) {
    static char alt[65536];
    stack_t ss = { .ss_sp = alt, .ss_size = sizeof(alt), .ss_flags = 0 };
    sigaltstack(&ss, NULL);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = on_sig;
    sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
    sigaction(SIGSEGV, &sa, NULL);
    sigaction(SIGILL, &sa, NULL);
    sigaction(SIGBUS, &sa, NULL);
    sigaction(SIGFPE, &sa, NULL);
    sigaction(SIGABRT, &sa, NULL);
    safe_write("[LIBTRAP_ARMED]\n");
}
