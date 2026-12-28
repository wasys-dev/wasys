// SPDX-License-Identifier: MIT
// Relay a fixed Xvfb XWD screen to the Linux framebuffer, translating the
// absolute evdev tablet into XTEST input. No browser-side X protocol.
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <X11/Xlib.h>
#include <X11/extensions/XTest.h>

enum { W = 640, H = 400, SIZE = W * H * 4 };

static void fail(const char *message) {
    perror(message);
    exit(1);
}
static int event_fd(const char *path) {
    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) fail(path);
    return fd;
}
static void drain(Display *display, int fd) {
    static int x, y, moved;
    struct input_event events[32];
    ssize_t bytes = read(fd, events, sizeof events);
    if (bytes < 0 && (errno == EAGAIN || errno == EINTR)) return;
    if (bytes <= 0) fail("evdev read");
    for (int i = 0; i < bytes / (int)sizeof *events; i++) {
        const struct input_event e = events[i];
        if (e.type == EV_ABS) {
            if (e.code == ABS_X) x = e.value * (W - 1) / 32767;
            if (e.code == ABS_Y) y = e.value * (H - 1) / 32767;
            moved = 1;
        } else if (e.type == EV_SYN && moved) {
            XTestFakeMotionEvent(display, 0, x, y, 0);
            moved = 0;
        } else if (e.type == EV_KEY) {
            int b = e.code == BTN_LEFT ? 1 : e.code == BTN_MIDDLE ? 2 : e.code == BTN_RIGHT ? 3 : 0;
            if (b) XTestFakeButtonEvent(display, b, e.value != 0, 0);
            else if (e.code > 0 && e.code < 248)
                XTestFakeKeyEvent(display, e.code + 8, e.value != 0, 0);
        }
    }
    XFlush(display);
}
static long millis(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
int main(void) {
    Display *display = XOpenDisplay(NULL);
    int ev, err, maj, min;
    if (!display || !XTestQueryExtension(display, &ev, &err, &maj, &min)) {
        fputs("XTEST unavailable\n", stderr);
        return 1;
    }
    int file = open("/tmp/frames/Xvfb_screen0", O_RDONLY);
    uint32_t header[25];
    struct stat st;
    if (file < 0 || fstat(file, &st) || read(file, header, sizeof header) != sizeof header)
        fail("XWD header");
    for (int i = 0; i < 25; i++) header[i] = ntohl(header[i]);
    off_t offset = (off_t)header[0] + (off_t)header[19] * 12;
    if (header[1] != 7 || header[2] != 2 || header[3] != 24 || header[4] != W ||
        header[5] != H || header[7] != 0 || header[11] != 32 || header[12] != W * 4 ||
        header[14] != 0xff0000 || header[15] != 0xff00 || header[16] != 0xff ||
        offset + SIZE != st.st_size) {
        fprintf(stderr, "Unexpected XWD layout (%ld, %ld)\n", (long)offset, (long)st.st_size);
        return 1;
    }
    struct pollfd events[] = {
        { .fd = event_fd("/dev/input/event2"), .events = POLLIN },
        { .fd = event_fd("/dev/input/event0"), .events = POLLIN },
    };
    int fb = open("/dev/fb0", O_RDWR);
    struct fb_var_screeninfo mode;
    struct fb_fix_screeninfo info;
    if (fb < 0 || ioctl(fb, FBIOGET_VSCREENINFO, &mode) || ioctl(fb, FBIOGET_FSCREENINFO, &info))
        fail("fb0 mode");
    if (mode.xres != W || mode.yres != H || mode.bits_per_pixel != 32 ||
        info.line_length != W*4 || mode.red.offset != 16 || mode.blue.offset != 0) return 1;
    unsigned char *pixels = mmap(NULL, SIZE, PROT_WRITE | PROT_READ, MAP_SHARED, fb, 0);
    if (pixels == MAP_FAILED) fail("fb0 mmap");
    long next = 0;
    puts("X_DISPLAY");
    fflush(stdout);
    for (;;) {
        long now = millis();
        if (now >= next) {
            if (pread(file, pixels, SIZE, offset) != SIZE) fail("XWD frame");
            next = now + 80;
        }
        if (poll(events, 2, next - now) < 0 && errno != EINTR) fail("poll");
        for (int i = 0; i < 2; i++) {
            if (events[i].revents & (POLLHUP | POLLERR | POLLNVAL)) return 1;
            if (events[i].revents & POLLIN) drain(display, events[i].fd);
        }
    }
}
