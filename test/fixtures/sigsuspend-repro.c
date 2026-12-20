/* SPDX-License-Identifier: MIT */
/* Minimal guest reproducer: block a signal, queue it, then atomically unblock. */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

static volatile sig_atomic_t seen;
static volatile sig_atomic_t handler_blocked_usr2 = -1;
static void handler(int sig)
{
	sigset_t mask;
	if (sigprocmask(SIG_SETMASK, NULL, &mask) == 0)
		handler_blocked_usr2 = sigismember(&mask, SIGUSR2);
	seen = sig;
}

int main(void)
{
	sigset_t blocked, temporary, restored, pending;
	struct sigaction action = { .sa_handler = handler };
	sigemptyset(&action.sa_mask);
	sigemptyset(&blocked);
	sigaddset(&blocked, SIGUSR1);
	sigaddset(&blocked, SIGUSR2);
	sigemptyset(&temporary);
	if (sigaction(SIGUSR1, &action, NULL) || sigprocmask(SIG_BLOCK, &blocked, NULL) ||
	    kill(getpid(), SIGUSR1)) return 2;
	errno = 0;
	int result = sigsuspend(&temporary);
	int error = errno;
	if (sigprocmask(SIG_SETMASK, NULL, &restored) || sigpending(&pending)) return 2;
	int restored_usr1 = sigismember(&restored, SIGUSR1);
	int restored_usr2 = sigismember(&restored, SIGUSR2);
	int pending_usr1 = sigismember(&pending, SIGUSR1);
	printf("sigsuspend: result=%d errno=%d seen=%d handler_blocked_usr2=%d restored=%d,%d pending=%d\n",
	       result, error, (int)seen, (int)handler_blocked_usr2, restored_usr1, restored_usr2, pending_usr1);
	return !(result == -1 && error == EINTR && seen == SIGUSR1 && handler_blocked_usr2 == 0 &&
	         restored_usr1 == 1 && restored_usr2 == 1 && pending_usr1 == 0);
}
