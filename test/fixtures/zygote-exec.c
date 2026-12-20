// SPDX-License-Identifier: MIT
#define _GNU_SOURCE
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef IMAGE
#error Define IMAGE to identify the guest executable
#endif

static volatile sig_atomic_t seen;
static void on_signal(int sig) { seen = sig; }

int main(int argc, char **argv) {
	printf("%d %s\n", (int)getpid(), IMAGE);
	fflush(stdout);
	if (argc < 2) return 0;
	if (!strcmp(argv[1], "brk")) {
		void *start = sbrk(0);
		if (sbrk(131072) != start) return 101;
		memset(start, 0x5a, 131072);
		printf("%p\n", start);
		return 0;
	}
	if (!strcmp(argv[1], "handler")) {
		if (signal(SIGUSR1, on_signal) == SIG_ERR) return 102;
		raise(SIGUSR1);
		return seen != SIGUSR1;
	}
	if (!strcmp(argv[1], "ignore")) {
		return signal(SIGTERM, SIG_IGN) == SIG_ERR;
	}
	if (!strcmp(argv[1], "term")) {
		raise(SIGTERM);
		return 103;
	}
	if (!strcmp(argv[1], "kill")) {
		kill(getpid(), SIGKILL);
		return 104;
	}
	return atoi(argv[1]);
}
