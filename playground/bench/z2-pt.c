// SPDX-License-Identifier: MIT
// Tiny static x86-64 ptrace fault & spin-PC catcher for node:26-alpine diagnostics.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/syscall.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef PTRACE_O_TRACECLONE
#define PTRACE_O_TRACECLONE 0x00000008
#endif
#ifndef PTRACE_O_TRACEEXIT
#define PTRACE_O_TRACEEXIT 0x00000040
#endif
#ifndef PTRACE_EVENT_CLONE
#define PTRACE_EVENT_CLONE 3
#endif
#ifndef PTRACE_EVENT_EXIT
#define PTRACE_EVENT_EXIT 6
#endif
#ifndef __WALL
#define __WALL 0x40000000
#endif

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)ts.tv_nsec / 1000000ULL;
}

static const char *sig_name(int s) {
    switch (s) {
        case SIGSEGV: return "SIGSEGV";
        case SIGILL:  return "SIGILL";
        case SIGBUS:  return "SIGBUS";
        case SIGFPE:  return "SIGFPE";
        case SIGABRT: return "SIGABRT";
        case SIGTRAP: return "SIGTRAP";
        case SIGSTOP: return "SIGSTOP";
        case SIGKILL: return "SIGKILL";
        default:      return "SIG?";
    }
}

static int read_mem_byte(pid_t pid, uint64_t addr, uint8_t *out) {
    uint64_t aligned = addr & ~7ULL;
    unsigned shift = (unsigned)((addr & 7ULL) * 8ULL);
    errno = 0;
    long w = ptrace(PTRACE_PEEKDATA, pid, (void *)(uintptr_t)aligned, 0);
    if (w == -1 && errno != 0) return -1;
    *out = (uint8_t)(((uint64_t)w >> shift) & 0xffULL);
    return 0;
}

static void dump_maps_match(pid_t pid, uint64_t addr) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/maps", (int)pid);
    FILE *f = fopen(path, "r");
    if (!f) {
        printf("MAPS_ERR errno=%d\n", errno);
        return;
    }
    char line[512];
    int printed = 0;
    while (fgets(line, sizeof(line), f)) {
        unsigned long long s = 0, e = 0, off = 0;
        if (sscanf(line, "%llx-%llx %*4s %llx", &s, &e, &off) == 3) {
            if (addr >= s && addr < e) {
                size_t l = strlen(line);
                if (l && line[l - 1] == '\n') line[l - 1] = 0;
                printf("MAP_MATCH addr=0x%llx file_off=0x%llx line=%s\n",
                       (unsigned long long)addr,
                       (unsigned long long)(addr - s + off),
                       line);
                printed = 1;
                break;
            }
        }
    }
    if (!printed) {
        printf("MAP_MATCH addr=0x%llx NONE\n", (unsigned long long)addr);
    }
    fclose(f);
}

static void dump_bytes_at(pid_t pid, uint64_t rip, int before, int after) {
    printf("BYTES_AT_RIP rip=0x%llx rel=%+d..%+d hex=",
           (unsigned long long)rip, -before, after - 1);
    for (int i = -before; i < after; i++) {
        uint8_t b = 0;
        if (read_mem_byte(pid, (uint64_t)((int64_t)rip + i), &b) == 0) {
            printf("%02x", b);
        } else {
            printf("??");
        }
    }
    printf("\n");
}

static void dump_regs(pid_t pid, const char *tag) {
    struct user_regs_struct r;
    memset(&r, 0, sizeof(r));
    if (ptrace(PTRACE_GETREGS, pid, 0, &r) != 0) {
        printf("%s GETREGS_ERR errno=%d\n", tag, errno);
        return;
    }
    printf("%s rip=0x%llx rsp=0x%llx rbp=0x%llx eflags=0x%llx\n",
           tag,
           (unsigned long long)r.rip,
           (unsigned long long)r.rsp,
           (unsigned long long)r.rbp,
           (unsigned long long)r.eflags);
    printf("  rax=0x%llx rbx=0x%llx rcx=0x%llx rdx=0x%llx rsi=0x%llx rdi=0x%llx\n",
           (unsigned long long)r.rax, (unsigned long long)r.rbx,
           (unsigned long long)r.rcx, (unsigned long long)r.rdx,
           (unsigned long long)r.rsi, (unsigned long long)r.rdi);
    printf("  r8=0x%llx r9=0x%llx r10=0x%llx r11=0x%llx r12=0x%llx r13=0x%llx r14=0x%llx r15=0x%llx\n",
           (unsigned long long)r.r8, (unsigned long long)r.r9,
           (unsigned long long)r.r10, (unsigned long long)r.r11,
           (unsigned long long)r.r12, (unsigned long long)r.r13,
           (unsigned long long)r.r14, (unsigned long long)r.r15);
    printf("  fs_base=0x%llx gs_base=0x%llx\n",
           (unsigned long long)r.fs_base, (unsigned long long)r.gs_base);
    dump_bytes_at(pid, (uint64_t)r.rip, 16, 48);
    dump_maps_match(pid, (uint64_t)r.rip);
    printf("STACK_TOP");
    for (int i = 0; i < 8; i++) {
        errno = 0;
        long w = ptrace(PTRACE_PEEKDATA, pid, (void *)(uintptr_t)(r.rsp + (uint64_t)i * 8ULL), 0);
        if (w == -1 && errno != 0) { printf(" [+%d]=ERR", i * 8); break; }
        printf(" [+%d]=0x%llx", i * 8, (unsigned long long)(uint64_t)w);
    }
    printf("\n");
}

static void dump_qwords(pid_t pid, const char *tag, uint64_t addr, int count) {
    printf("%s base=0x%llx\n", tag, (unsigned long long)addr);
    for (int i = 0; i < count; i++) {
        uint64_t a = addr + (uint64_t)i * 8ULL;
        errno = 0;
        long w = ptrace(PTRACE_PEEKDATA, pid, (void *)(uintptr_t)a, 0);
        if (w == -1 && errno != 0) {
            printf("  [%02x] ERR(%d)\n", i * 8, errno);
            break;
        }
        printf("  [+0x%02x @ 0x%llx] = 0x%016llx\n", i * 8, (unsigned long long)a, (unsigned long long)(uint64_t)w);
    }
}

static void dump_v8_ascii(pid_t pid, const char *tag, uint64_t tagged) {
    if ((tagged & 1ULL) == 0 || tagged < 0x10000ULL) {
        printf("%s tagged=0x%llx (not heap obj)\n", tag, (unsigned long long)tagged);
        return;
    }
    uint64_t obj = tagged - 1ULL;
    printf("%s tagged=0x%llx ", tag, (unsigned long long)tagged);
    dump_qwords(pid, "OBJ", obj, 5);
    printf("%s_ASCII=", tag);
    for (int i = 0; i < 48; i++) {
        uint8_t b = 0;
        if (read_mem_byte(pid, obj + (uint64_t)i, &b) != 0) break;
        putchar((b >= 32 && b < 127) ? (int)b : '.');
    }
    printf("\n");
}

static uint64_t peek_u64(pid_t pid, uint64_t addr, int *ok) {
    errno = 0;
    long w = ptrace(PTRACE_PEEKDATA, pid, (void *)(uintptr_t)addr, 0);
    if (w == -1 && errno != 0) { *ok = 0; return 0; }
    *ok = 1;
    return (uint64_t)w;
}

static void dump_insert_helper_ctx(pid_t tid, pid_t main_pid) {
    struct user_regs_struct r;
    memset(&r, 0, sizeof(r));
    if (ptrace(PTRACE_GETREGS, tid, 0, &r) != 0) return;

    // 1. Frame-pointer backtrace
    uint64_t fp = (uint64_t)r.rbp;
    printf("=== BT_START ===\n");
    for (int i = 0; i < 20 && fp > 0x1000ULL; i++) {
        int ok1 = 0, ok2 = 0;
        uint64_t next_fp = peek_u64(tid, fp, &ok1);
        uint64_t ret = peek_u64(tid, fp + 8ULL, &ok2);
        if (!ok1 || !ok2) break;
        printf("BT[%d] fp=0x%llx ret=0x%llx ", i, (unsigned long long)fp, (unsigned long long)ret);
        dump_maps_match(main_pid, ret);
        if (next_fp <= fp || next_fp - fp > 0x100000ULL) break;
        fp = next_fp;
    }
    printf("=== BT_END ===\n");

    // 2. InsertHelper locals (from disassembly of 0x122d550..0x122dc5b):
    //    [rbp-0x58] = DirectHandle<Name> name
    //    [rbp-0x60] = DirectHandle<Map> map
    //    [rbp-0x68] = DirectHandle<Map> target
    int ok = 0;
    uint64_t h_name = peek_u64(tid, (uint64_t)r.rbp - 0x58ULL, &ok);
    uint64_t name = ok ? peek_u64(tid, h_name, &ok) : 0;
    if (ok) dump_v8_ascii(tid, "NAME", name);

    uint64_t h_map = peek_u64(tid, (uint64_t)r.rbp - 0x60ULL, &ok);
    uint64_t map = ok ? peek_u64(tid, h_map, &ok) : 0;
    if (ok && (map & 1ULL)) {
        printf("MAP tagged=0x%llx\n", (unsigned long long)map);
        uint64_t desc = peek_u64(tid, map - 1ULL + 0x28ULL, &ok);
        if (ok && (desc & 1ULL)) {
            printf("MAP_DESC tagged=0x%llx\n", (unsigned long long)desc);
            dump_qwords(tid, "MAP_DESC_DATA", desc - 1ULL, 24);
        }
    }

    uint64_t h_tgt = peek_u64(tid, (uint64_t)r.rbp - 0x68ULL, &ok);
    uint64_t tgt = ok ? peek_u64(tid, h_tgt, &ok) : 0;
    if (ok && (tgt & 1ULL)) {
        printf("TGT tagged=0x%llx\n", (unsigned long long)tgt);
        uint64_t desc = peek_u64(tid, tgt - 1ULL + 0x28ULL, &ok);
        if (ok && (desc & 1ULL)) {
            printf("TGT_DESC tagged=0x%llx\n", (unsigned long long)desc);
            dump_qwords(tid, "TGT_DESC_DATA", desc - 1ULL, 24);
        }
    }

    // Also inspect rsi (the Name* compared against rdi at 122dc58)
    dump_v8_ascii(tid, "RSI_NAME", (uint64_t)r.rsi);
}

static void dump_fault(pid_t tid, pid_t main_pid, int sig) {
    printf("[PT_FAULT tid=%d sig=%d name=%s]\n", (int)tid, sig, sig_name(sig));
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    if (ptrace(PTRACE_GETSIGINFO, tid, 0, &si) == 0) {
        printf("SIGINFO signo=%d errno=%d code=%d addr=0x%llx\n",
               si.si_signo, si.si_errno, si.si_code,
               (unsigned long long)(uintptr_t)si.si_addr);
        if (si.si_addr) dump_maps_match(main_pid, (uint64_t)(uintptr_t)si.si_addr);
    } else {
        printf("SIGINFO_ERR errno=%d\n", errno);
    }
    dump_regs(tid, "FAULT_REGS");
    dump_insert_helper_ctx(tid, main_pid);
    fflush(stdout);
}

int main(int argc, char **argv, char **envp) {
    if (argc < 2) {
        fprintf(stderr, "usage: pt <prog> [args...]\n");
        return 2;
    }
    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);

    pid_t pid = fork();
    if (pid < 0) {
        printf("PT_FORK_ERR errno=%d\n", errno);
        return 11;
    }
    if (pid == 0) {
        if (ptrace(PTRACE_TRACEME, 0, 0, 0) != 0) {
            printf("PT_TRACEME_ERR errno=%d\n", errno);
            _exit(12);
        }
        execve(argv[1], &argv[1], envp);
        printf("PT_EXEC_ERR errno=%d path=%s\n", errno, argv[1]);
        _exit(13);
    }

    printf("PT_START pid=%d prog=%s\n", (int)pid, argv[1]);
    int status = 0;
    pid_t w = waitpid(pid, &status, 0);
    if (w < 0) {
        printf("PT_INIT_WAIT_ERR errno=%d\n", errno);
        return 14;
    }
    if (!WIFSTOPPED(status)) {
        printf("PT_INIT_NOT_STOPPED status=0x%x\n", status);
        return 15;
    }
    long opt_rc = ptrace(PTRACE_SETOPTIONS, pid, 0,
                         (void *)(long)(PTRACE_O_TRACECLONE | PTRACE_O_TRACEEXIT));
    printf("PT_ATTACHED sig=%d setopt_rc=%ld setopt_errno=%d\n",
           WSTOPSIG(status), opt_rc, opt_rc ? errno : 0);
    ptrace(PTRACE_CONT, pid, 0, 0);

    uint64_t t0 = now_ms();
    uint64_t next_sample = t0 + 20000ULL;
    int samples = 0;
    const int max_samples = 6;
    const uint64_t max_ms = 80000ULL;
    int main_exited = 0;
    int exit_rc = 0;
    int saw_fault = 0;

    while (!main_exited) {
        uint64_t now = now_ms();
        if (now - t0 >= max_ms) {
            printf("PT_TIMEOUT elapsed=%llums\n", (unsigned long long)(now - t0));
            kill(pid, SIGKILL);
            exit_rc = 124;
            break;
        }
        if (samples < max_samples && now >= next_sample) {
            samples++;
            next_sample = now + 5000ULL;
            printf("[PT_REQ_SAMPLE #%d t=%llums]\n", samples, (unsigned long long)(now - t0));
            syscall(SYS_tgkill, pid, pid, SIGSTOP);
        }
        pid_t tid = waitpid(-1, &status, __WALL | WNOHANG);
        if (tid == 0) {
            struct timespec sl = {0, 100000000L};
            nanosleep(&sl, NULL);
            continue;
        }
        if (tid < 0) {
            if (errno == EINTR) continue;
            printf("PT_WAIT_END errno=%d\n", errno);
            break;
        }
        if (WIFEXITED(status)) {
            int c = WEXITSTATUS(status);
            printf("[PT_EXITED tid=%d code=%d t=%llums]\n",
                   (int)tid, c, (unsigned long long)(now_ms() - t0));
            if (tid == pid) { main_exited = 1; exit_rc = c; }
            continue;
        }
        if (WIFSIGNALED(status)) {
            int s = WTERMSIG(status);
            printf("[PT_SIGNALED tid=%d sig=%d name=%s t=%llums]\n",
                   (int)tid, s, sig_name(s), (unsigned long long)(now_ms() - t0));
            if (tid == pid) { main_exited = 1; exit_rc = 128 + s; }
            continue;
        }
        if (WIFSTOPPED(status)) {
            int sig = WSTOPSIG(status);
            int evt = (status >> 16) & 0xffff;
            if (evt == PTRACE_EVENT_CLONE) {
                unsigned long new_tid = 0;
                ptrace(PTRACE_GETEVENTMSG, tid, 0, &new_tid);
                printf("[PT_CLONE tid=%d new=%lu t=%llums]\n",
                       (int)tid, new_tid, (unsigned long long)(now_ms() - t0));
                ptrace(PTRACE_CONT, tid, 0, 0);
                continue;
            }
            if (evt == PTRACE_EVENT_EXIT) {
                unsigned long msg = 0;
                ptrace(PTRACE_GETEVENTMSG, tid, 0, &msg);
                printf("[PT_EVENT_EXIT tid=%d status=0x%lx t=%llums]\n",
                       (int)tid, msg, (unsigned long long)(now_ms() - t0));
                ptrace(PTRACE_CONT, tid, 0, 0);
                continue;
            }
            if (sig == SIGSTOP && tid == pid) {
                char tag[64];
                snprintf(tag, sizeof(tag), "SPIN_SAMPLE#%d t=%llums tid=%d",
                         samples, (unsigned long long)(now_ms() - t0), (int)tid);
                dump_regs(tid, tag);
                ptrace(PTRACE_CONT, tid, 0, 0);
                continue;
            }
            if (sig == SIGSEGV || sig == SIGILL || sig == SIGBUS || sig == SIGFPE || sig == SIGABRT) {
                dump_fault(tid, pid, sig);
                saw_fault = 1;
                exit_rc = 128 + sig;
                kill(pid, SIGKILL);
                break;
            }
            if (sig == SIGTRAP) {
                ptrace(PTRACE_CONT, tid, 0, 0);
                continue;
            }
            printf("[PT_FWD_SIG tid=%d sig=%d]\n", (int)tid, sig);
            ptrace(PTRACE_CONT, tid, 0, (void *)(long)sig);
        }
    }
    printf("PT_DONE saw_fault=%d exit_rc=%d elapsed=%llums\n",
           saw_fault, exit_rc, (unsigned long long)(now_ms() - t0));
    return exit_rc;
}
