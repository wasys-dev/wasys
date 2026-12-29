// SPDX-License-Identifier: MIT
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/random.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <string.h>
#include <unistd.h>

static int
write_all(int fd, const char *data, size_t size)
{
    while (size > 0) {
        ssize_t written = write(fd, data, size);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return -1;
        data += written;
        size -= (size_t)written;
    }
    return 0;
}

ssize_t
getrandom(void *buffer, size_t length, unsigned int flags)
{
    static int replay_used;
    const char *replay_hex = getenv("C3_GETRANDOM_REPLAY_HEX");
    ssize_t result;

    if (replay_hex != NULL && !replay_used) {
        replay_used = 1;
        const char *expected_flags_text = getenv("C3_GETRANDOM_REPLAY_FLAGS");
        char *flags_end = NULL;
        unsigned long expected_flags = expected_flags_text == NULL
            ? ~0UL : strtoul(expected_flags_text, &flags_end, 10);
        size_t hex_length = strlen(replay_hex);
        if (expected_flags_text == NULL || flags_end == expected_flags_text || *flags_end != '\0' ||
            expected_flags != flags || length > SIZE_MAX / 2 || hex_length != length * 2) {
            const char *status_path = getenv("C3_GETRANDOM_REPLAY_STATUS");
            if (status_path != NULL) {
                int status_fd = open(status_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                if (status_fd >= 0) {
                    (void)write_all(status_fd, "mismatch\n", 9);
                    close(status_fd);
                }
            }
            errno = EIO;
            return -1;
        }
        static const char digits[] = "0123456789abcdef";
        unsigned char *bytes = buffer;
        for (size_t i = 0; i < length; i++) {
            const char hi = replay_hex[i * 2];
            const char lo = replay_hex[i * 2 + 1];
            const char *hi_pos = strchr(digits, hi);
            const char *lo_pos = strchr(digits, lo);
            if (hi_pos == NULL || lo_pos == NULL) {
                const char *status_path = getenv("C3_GETRANDOM_REPLAY_STATUS");
                if (status_path != NULL) {
                    int status_fd = open(status_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    if (status_fd >= 0) {
                        (void)write_all(status_fd, "mismatch\n", 9);
                        close(status_fd);
                    }
                }
                errno = EIO;
                return -1;
            }
            bytes[i] = (unsigned char)(((hi_pos - digits) << 4) | (lo_pos - digits));
        }
        result = (ssize_t)length;
        const char *status_path = getenv("C3_GETRANDOM_REPLAY_STATUS");
        if (status_path != NULL) {
            int status_fd = open(status_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
            if (status_fd >= 0) {
                (void)write_all(status_fd, "matched\n", 8);
                close(status_fd);
            }
        }
    }
    else {
        result = (ssize_t)syscall(SYS_getrandom, buffer, length, flags);
    }
    const char *path = getenv("C3_GETRANDOM_LOG");
    if (result <= 0 || path == NULL) return result;

    size_t hex_length = (size_t)result * 2;
    size_t record_length = hex_length + 96;
    char *record = malloc(record_length);
    if (record == NULL) return result;

    int head = snprintf(record, record_length, "len=%zu flags=%u ret=%zd hex=", length, flags, result);
    if (head < 0 || (size_t)head + hex_length + 1 >= record_length) {
        free(record);
        return result;
    }
    static const char digits[] = "0123456789abcdef";
    const unsigned char *bytes = buffer;
    for (ssize_t i = 0; i < result; i++) {
        record[head + i * 2] = digits[bytes[i] >> 4];
        record[head + i * 2 + 1] = digits[bytes[i] & 15];
    }
    size_t total = (size_t)head + hex_length;
    record[total++] = '\n';

    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    if (fd >= 0) {
        (void)write_all(fd, record, total);
        close(fd);
    }
    free(record);
    return result;
}
