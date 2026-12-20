/* SPDX-License-Identifier: MIT */
/* Standalone process regression: compile as an executable and invoke by path. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t received_signal;

static void on_usr1(int signal_number)
{
	received_signal = signal_number;
}

static int wait_for_signal(int use_sigsuspend)
{
	sigset_t blocked, previous;
	struct sigaction action = { .sa_handler = on_usr1 };
	sigemptyset(&blocked);
	sigaddset(&blocked, SIGUSR1);
	sigemptyset(&action.sa_mask);
	if (sigprocmask(SIG_BLOCK, &blocked, &previous) || sigdelset(&previous, SIGUSR1) ||
	    sigaction(SIGUSR1, &action, NULL)) return 2;
	if (!use_sigsuspend && sigprocmask(SIG_UNBLOCK, &blocked, NULL)) return 2;
	if (dprintf(STDOUT_FILENO, "READY %ld\n", (long)getpid()) < 0) return 3;
	while (!received_signal) {
		if (use_sigsuspend) {
			errno = 0;
			if (sigsuspend(&previous) != -1 || errno != EINTR) {
				dprintf(STDOUT_FILENO, "sigsuspend failed: errno=%d\n", errno);
				return 5;
			}
		}
		else {
			/* A bounded sleep avoids a check/pause race if delivery occurs
			 * immediately after the flag was checked. */
			struct timespec delay = { .tv_nsec = 10000000 };
			nanosleep(&delay, NULL);
		}
	}
	return received_signal == SIGUSR1 ? 42 : 4;
}

static void check(int ok, const char *what)
{
	if (!ok) {
		fprintf(stderr, "process-pipe-reap: %s (errno=%d: %s)\n", what, errno, strerror(errno));
		exit(1);
	}
}

static ssize_t read_retry(int fd, void *buf, size_t size)
{
	ssize_t n;
	do n = read(fd, buf, size); while (n < 0 && errno == EINTR);
	return n;
}

static void reap(pid_t child, int *status)
{
	pid_t result;
	do result = waitpid(child, status, 0); while (result < 0 && errno == EINTR);
	check(result == child, "waitpid");
	errno = 0;
	check(waitpid(child, status, WNOHANG) == -1 && errno == ECHILD, "reap exactly once");
}

int main(int argc, char **argv)
{
	if (argc == 2 && !strcmp(argv[1], "--wait")) return wait_for_signal(0);
	if (argc == 2 && !strcmp(argv[1], "--sigsuspend")) return wait_for_signal(1);
	/* Diagnostic helpers use the guest's own procfs and kill syscall. */
	if (argc == 3 && !strcmp(argv[1], "--inspect")) {
		char filename[128], line[512];
		snprintf(filename, sizeof(filename), "/proc/%ld/status", strtol(argv[2], NULL, 10));
		FILE *f = fopen(filename, "r");
		if (!f) return 1;
		while (fgets(line, sizeof(line), f))
			if (!strncmp(line, "State:", 6) || !strncmp(line, "Sig", 3) ||
			    !strncmp(line, "ShdPnd:", 7)) fputs(line, stdout);
		fclose(f);
		return 0;
	}
	if (argc == 4 && !strcmp(argv[1], "--send"))
		return kill((pid_t)strtol(argv[2], NULL, 10), (int)strtol(argv[3], NULL, 10)) != 0;
	if (argc == 2 && !strcmp(argv[1], "--child")) {
		if (write(STDOUT_FILENO, "exec", 4) != 4) _exit(2);
		_exit(7);
	}
	for (int i = 0; i < 32; i++) {
		int p[2], status;
		char buf[4];
		check(pipe2(p, O_CLOEXEC) == 0, "pipe2");
		pid_t child = fork();
		check(child >= 0, "fork");
		if (!child) {
			close(p[0]);
			if (dup2(p[1], STDOUT_FILENO) < 0) _exit(3);
			close(p[1]);
			execl(argv[0], argv[0], "--child", (char *)NULL);
			_exit(4);
		}
		check(close(p[1]) == 0, "close writer");
		size_t received = 0;
		while (received < sizeof(buf)) {
			ssize_t n = read_retry(p[0], buf + received, sizeof(buf) - received);
			check(n > 0, "read exec output");
			received += n;
		}
		check(!memcmp(buf, "exec", sizeof(buf)), "exec output");
		check(read_retry(p[0], buf, 1) == 0, "pipe EOF");
		check(close(p[0]) == 0, "close reader");
		reap(child, &status);
		check(WIFEXITED(status) && WEXITSTATUS(status) == 7, "exit status");

		check(pipe2(p, O_CLOEXEC) == 0, "signal readiness pipe");
		child = fork();
		check(child >= 0, "fork signal child");
		if (!child) {
			close(p[0]);
			if (write(p[1], "R", 1) != 1) _exit(5);
			for (;;) pause();
		}
		check(close(p[1]) == 0 && read_retry(p[0], buf, 1) == 1 && buf[0] == 'R', "child ready");
		check(close(p[0]) == 0 && kill(child, SIGTERM) == 0, "signal child");
		reap(child, &status);
		check(WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM, "signal status");
	}
	/* A failed exec must leave the child able to report errno and exit; the
	 * parent must still reap it and be able to launch another process. */
	int p[2], status, error = 0;
	check(pipe2(p, O_CLOEXEC) == 0, "exec error pipe");
	pid_t child = fork();
	check(child >= 0, "fork failed exec child");
	if (!child) {
		close(p[0]);
		execl("/wasys-nonexistent-process-test-image", "missing", (char *)NULL);
		int failure = errno;
		if (write(p[1], &failure, sizeof(failure)) != sizeof(failure)) _exit(2);
		_exit(8);
	}
	check(close(p[1]) == 0, "close exec error writer");
	check(read_retry(p[0], &error, sizeof(error)) == sizeof(error) && error == ENOENT,
	      "report exec ENOENT");
	check(close(p[0]) == 0, "close exec error reader");
	reap(child, &status);
	check(WIFEXITED(status) && WEXITSTATUS(status) == 8, "failed exec exit status");
	puts("process-pipe-reap: 32 exec/pipe and signal/reap cycles passed");
	return 0;
}
