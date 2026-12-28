// SPDX-License-Identifier: MIT
// Freestanding Linux x86-64 PID 1. No shell (or libc) required in the image.
#include <asm/unistd.h>
#include <linux/reboot.h>
#include <linux/sockios.h>
#include <net/if.h>
#include <sys/socket.h>
#define sys(n,a,b,c,d,e,f) call(__NR_##n,(long)(a),(long)(b),(long)(c),(long)(d),(long)(e),(long)(f))
static long call(long n, long a, long b, long c, long d, long e, long f) {
    register long r10 asm("r10") = d;
    register long r8 asm("r8") = e;
    register long r9 asm("r9") = f;
    asm volatile("syscall" : "+a"(n) : "D"(a), "S"(b), "d"(c),
                 "r"(r10), "r"(r8), "r"(r9) : "rcx", "r11", "memory");
    return n;
}
static unsigned length(const char *s) {
    unsigned i = 0;
    while (s[i]) i++;
    return i;
}
static void put(const char *s) {
    sys(write, 1, s, length(s), 0, 0, 0);
}
static void poweroff(void) __attribute__((noreturn));
static void poweroff(void) {
    sys(reboot, LINUX_REBOOT_MAGIC1, LINUX_REBOOT_MAGIC2, LINUX_REBOOT_CMD_POWER_OFF, 0, 0, 0);
    for (;;) sys(pause, 0, 0, 0, 0, 0, 0);
}
static void fail(const char *s) {
    put("WASYS_ERROR=");
    put(s);
    put("\n");
    poweroff();
}
static void mountfs(char *type, char *path) {
    if (sys(mount, type, path, type, 0, 0, 0)) fail(path);
}

// Only the VM's loopback device. No host-facing interface or route.
static void loopback(void) {
    struct ifreq req = {.ifr_name = "lo"};
    long fd = sys(socket, AF_INET, SOCK_DGRAM, 0, 0, 0, 0);
    if (fd < 0 || sys(ioctl, fd, SIOCGIFFLAGS, &req, 0, 0, 0) ||
        !(req.ifr_flags & IFF_LOOPBACK)) fail("loopback status");
    if (!(req.ifr_flags & IFF_UP)) {
        req.ifr_flags |= IFF_UP;
        if (sys(ioctl, fd, SIOCSIFFLAGS, &req, 0, 0, 0)) fail("loopback setup");
    }
    sys(close, fd, 0, 0, 0, 0, 0);
}

static char buf[65536], *argv[256], *envp[256], filename[4096];
static unsigned cursor = 2, end;
static char *field(void) {
    unsigned start = cursor;
    while (cursor < end && buf[cursor]) ++cursor;
    if (cursor++ >= end) fail("truncated config");
    return buf + start;
}
static void execute(char *path) {
    for (char *p = argv[0]; *p; p++) {
        if (*p != '/') continue;
        sys(execve, argv[0], argv, envp, 0, 0, 0);
        return;
    }
    while (path) {
        unsigned i = 0;
        while (path[i] && path[i] != ':') i++;
        if (i + length(argv[0]) + 2 <= sizeof(filename)) {
            unsigned n = 0;
            while (n < i) { filename[n] = path[n]; ++n; }
            if (n) filename[n++] = '/';
            for (char *p = argv[0]; *p; ++p) filename[n++] = *p;
            filename[n] = 0;
            sys(execve, filename, argv, envp, 0, 0, 0);
        }
        path = path[i] ? path + i + 1 : 0;
    }
}
__attribute__((force_align_arg_pointer)) void _start(void) {
    long fd = sys(openat, -100, "/config", 0, 0, 0, 0);
    if (fd < 0) fail("missing config");
    for (;;) {
        long n = sys(read, fd, buf + end, sizeof(buf) - end, 0, 0, 0);
        if (n < 0) fail("config read");
        if (!n) break;
        end += n;
    }
    sys(close, fd, 0, 0, 0, 0, 0);
    char *cwd = field(), *path = 0;
    for (unsigned i = 0; i < (unsigned char)buf[0]; ++i) argv[i] = field();
    for (unsigned i = 0; i < (unsigned char)buf[1]; ++i) {
        char *s = envp[i] = field();
        if (s[0]=='P' && s[1]=='A' && s[2]=='T' && s[3]=='H' && s[4]=='=') path = s + 5;
    }
    if (!argv[0] || !*argv[0] || cursor != end) fail("invalid config");
    mountfs("devtmpfs", "/dev");
    if (sys(mount, "/dev/wda", "/root", "erofs", 1, 0, 0)) fail("EROFS mount");
    if (sys(chroot, "/root", 0, 0, 0, 0, 0) || sys(chdir, "/", 0, 0, 0, 0, 0)) fail("chroot");
    mountfs("devtmpfs", "/dev");
    mountfs("proc", "/proc");
    mountfs("sysfs", "/sys");
    mountfs("tmpfs", "/tmp");
    loopback();
    if (sys(chdir, cwd, 0, 0, 0, 0, 0)) fail("working directory");
    put("WASYS_READY\n");
    long child = sys(fork, 0, 0, 0, 0, 0, 0);
    if (child == 0) {
        execute(path);
        put("Cannot execute image entry point\n");
        sys(exit_group, 127, 0, 0, 0, 0, 0);
    }
    int status = 0;
    if (child < 0 || sys(wait4, child, &status, 0, 0, 0, 0) != child) fail("child process");
    unsigned code = status & 127 ? 128 + (status & 127) : (status >> 8) & 255;
    char digits[4] = {0};
    int pos = 3;
    do { digits[--pos] = '0' + code % 10; code /= 10; } while (code);
    put("\nWASYS_EXIT=");
    put(digits + pos);
    put("\n");
    poweroff();
}
