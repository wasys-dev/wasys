/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

/* Keep requests alive together, then inspect descriptors inherited at exec. */
int main(void) {
	struct timespec delay = { .tv_nsec = 150000000 };
	while (nanosleep(&delay, &delay) < 0 && errno == EINTR) {}
	int leaks = 0;
	for (int fd = 3; fd < 256; fd++) {
		char path[64], target[512];
		snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
		ssize_t n = readlink(path, target, sizeof(target) - 1);
		if (n < 0) continue;
		target[n] = '\0';
		/* The guest runtime itself may retain /proc; it is present in
		 * isolated executions as well as concurrent ones. */
		if (strcmp(target, "/proc") == 0) continue;
		printf("FD_LEAK %d %s\n", fd, target);
		leaks++;
	}
	if (!leaks) puts("FD_OK");
	return leaks ? 1 : 0;
}
