// SPDX-License-Identifier: MIT
#define _GNU_SOURCE
#include <sys/random.h>
#include <sys/types.h>

int
main(void)
{
    unsigned char bytes[24];
    return getrandom(bytes, sizeof(bytes), GRND_NONBLOCK) == (ssize_t)sizeof(bytes)
        ? 0 : 1;
}
