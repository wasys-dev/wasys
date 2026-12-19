#!/usr/bin/env node
/**
 * Builds a pure-userland `wasys` base initramfs (wafex + static busybox + kwtty-compatible AF_VSOCK agent)
 * into `/tmp/wasys-base-initramfs/wasys-base-x86_64.cpio` for `createKernel()` E2E verification.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const DEFAULT_ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const DEFAULT_BUSYBOX = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";
const DEFAULT_OUT = process.env.WASYS_BASE_CPIO_OUT ?? "/tmp/wasys-base-initramfs/wasys-base-x86_64.cpio";

const BUSYBOX_APPLETS = [
	"sh", "ash", "ls", "cat", "echo", "uname", "mount", "umount", "sync",
	"mkdir", "rm", "rmdir", "cp", "mv", "ps", "sleep", "poweroff", "halt",
	"true", "false", "env", "pwd", "head", "tail", "wc", "grep", "sed",
	"awk", "ip", "ifconfig", "chmod", "chown", "touch", "ln", "which",
	"id", "whoami", "printf", "test", "[", "readlink", "realpath", "tr",
];

const WASYS_INIT_C = String.raw`#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_ANY_VAL 0xffffffffU
#define TTY_PORT 1022

#define TTY_OPEN 1
#define TTY_DATA 2
#define TTY_RESIZE 3
#define TTY_EXIT 4
#define TTY_ERROR 5
#define TTY_SIGNAL 6
#define TTY_EOF 7
#define TTY_STDERR 8
#define TTY_OPENED 1

#define TTY_OPT_TERM 1
#define TTY_OPT_ENV 2
#define TTY_OPT_ARG 3
#define TTY_OPT_CWD 4
#define TTY_OPT_PIPES 5
#define TTY_OPT_CONNECT 6
#define TTY_OPT_USER 7

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

static int write_all(int fd, const void *buf, size_t len) {
	const uint8_t *p = (const uint8_t *)buf;
	size_t off = 0;
	while (off < len) {
		ssize_t n = write(fd, p + off, len - off);
		if (n < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (n == 0) return -1;
		off += (size_t)n;
	}
	return 0;
}

static int read_all(int fd, void *buf, size_t len) {
	uint8_t *p = (uint8_t *)buf;
	size_t off = 0;
	while (off < len) {
		ssize_t n = read(fd, p + off, len - off);
		if (n < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (n == 0) return -1;
		off += (size_t)n;
	}
	return 0;
}

static int send_frame(int fd, uint8_t type, const void *payload, uint16_t len) {
	uint8_t hdr[4];
	hdr[0] = type;
	hdr[1] = 0;
	hdr[2] = (uint8_t)(len & 0xff);
	hdr[3] = (uint8_t)((len >> 8) & 0xff);
	if (write_all(fd, hdr, 4) != 0) return -1;
	if (len > 0 && write_all(fd, payload, len) != 0) return -1;
	return 0;
}

static void send_error(int fd, const char *msg) {
	size_t n = strlen(msg);
	if (n > 255) n = 255;
	send_frame(fd, TTY_ERROR, msg, (uint16_t)n);
}

static void bring_up_loopback(void) {
	int s = socket(AF_INET, SOCK_DGRAM, 0);
	if (s < 0) return;
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, "lo", IFNAMSIZ - 1);
	struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
	sin->sin_family = AF_INET;
	sin->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	ioctl(s, SIOCSIFADDR, &ifr);
	if (ioctl(s, SIOCGIFFLAGS, &ifr) == 0) {
		ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
		ioctl(s, SIOCSIFFLAGS, &ifr);
	}
	close(s);
}

static void relay_tcp_connect(int cfd, uint16_t port) {
	int tfd = socket(AF_INET, SOCK_STREAM, 0);
	if (tfd < 0) {
		send_error(cfd, "ECONNREFUSED: socket failed");
		close(cfd);
		return;
	}
	struct sockaddr_in addr;
	memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_port = htons(port);
	addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	if (connect(tfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		char msg[128];
		const char *ename = errno == ECONNREFUSED ? "ECONNREFUSED" : "EIO";
		snprintf(msg, sizeof(msg), "%s: connect 127.0.0.1:%u: %s", ename, (unsigned)port, strerror(errno));
		send_error(cfd, msg);
		close(tfd);
		close(cfd);
		return;
	}
	uint8_t opened[14];
	memset(opened, 0, sizeof(opened));
	opened[0] = 1; // version = 1
	opened[2] = 3; // TTY_FEATURE_PIPES (1) | TTY_FEATURE_CONNECT (2)
	opened[10] = 0xff; opened[11] = 0xff; opened[12] = 0xff; opened[13] = 0xff;
	if (send_frame(cfd, TTY_OPENED, opened, sizeof(opened)) != 0) {
		close(tfd);
		close(cfd);
		return;
	}
	int c_in_open = 1, t_in_open = 1;
	while (c_in_open || t_in_open) {
		struct pollfd pfds[2];
		int nfds = 0;
		int idx_c = -1, idx_t = -1;
		if (c_in_open) {
			idx_c = nfds;
			pfds[nfds].fd = cfd;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		if (t_in_open) {
			idx_t = nfds;
			pfds[nfds].fd = tfd;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		if (poll(pfds, nfds, 100) < 0) {
			if (errno == EINTR) continue;
			break;
		}
		if (idx_c >= 0 && (pfds[idx_c].revents & (POLLIN | POLLHUP | POLLERR))) {
			uint8_t buf[4096];
			ssize_t n = read(cfd, buf, sizeof(buf));
			if (n > 0) {
				if (write_all(tfd, buf, (size_t)n) != 0) break;
			} else {
				c_in_open = 0;
				shutdown(tfd, SHUT_WR);
			}
		}
		if (idx_t >= 0 && (pfds[idx_t].revents & (POLLIN | POLLHUP | POLLERR))) {
			uint8_t buf[4096];
			ssize_t n = read(tfd, buf, sizeof(buf));
			if (n > 0) {
				if (write_all(cfd, buf, (size_t)n) != 0) break;
			} else {
				t_in_open = 0;
				shutdown(cfd, SHUT_WR);
			}
		}
	}
	close(tfd);
	close(cfd);
}

static void handle_client(int cfd) {
	uint8_t hdr[4];
	if (read_all(cfd, hdr, 4) != 0) {
		close(cfd);
		return;
	}
	uint8_t ftype = hdr[0];
	uint16_t flen = (uint16_t)(hdr[2] | (hdr[3] << 8));
	if (ftype != TTY_OPEN || flen < 10) {
		send_error(cfd, "expected OPEN frame");
		close(cfd);
		return;
	}
	uint8_t *payload = (uint8_t *)malloc(flen + 1);
	if (!payload || read_all(cfd, payload, flen) != 0) {
		free(payload);
		close(cfd);
		return;
	}
	uint16_t rows = (uint16_t)(payload[2] | (payload[3] << 8));
	uint16_t cols = (uint16_t)(payload[4] | (payload[5] << 8));
	if (rows == 0) rows = 24;
	if (cols == 0) cols = 80;

	char *argv_buf[64];
	int argc = 0;
	char *env_buf[64];
	int envc = 0;
	char cwd[512] = "";
	char term[128] = "xterm-256color";
	int use_pipes = 0;
	uint16_t connect_port = 0;

	size_t pos = 10;
	while (pos + 3 <= flen) {
		uint8_t tag = payload[pos] & 0x7f;
		uint16_t tlen = (uint16_t)(payload[pos + 1] | (payload[pos + 2] << 8));
		pos += 3;
		if (pos + tlen > flen) break;
		if (tag == TTY_OPT_ARG && argc < 63) {
			char *s = (char *)malloc(tlen + 1);
			memcpy(s, payload + pos, tlen);
			s[tlen] = 0;
			argv_buf[argc++] = s;
		} else if (tag == TTY_OPT_ENV && envc < 60) {
			char *s = (char *)malloc(tlen + 1);
			memcpy(s, payload + pos, tlen);
			s[tlen] = 0;
			env_buf[envc++] = s;
		} else if (tag == TTY_OPT_CWD && tlen < sizeof(cwd)) {
			memcpy(cwd, payload + pos, tlen);
			cwd[tlen] = 0;
		} else if (tag == TTY_OPT_TERM && tlen < sizeof(term)) {
			memcpy(term, payload + pos, tlen);
			term[tlen] = 0;
		} else if (tag == TTY_OPT_PIPES) {
			use_pipes = 1;
		} else if (tag == TTY_OPT_CONNECT && tlen >= 2) {
			connect_port = (uint16_t)(payload[pos] | (payload[pos + 1] << 8));
		}
		pos += tlen;
	}
	free(payload);

	if (connect_port > 0) {
		for (int i = 0; i < argc; i++) free(argv_buf[i]);
		for (int i = 0; i < envc; i++) free(env_buf[i]);
		relay_tcp_connect(cfd, connect_port);
		return;
	}

	if (argc == 0) {
		argv_buf[argc++] = strdup("/bin/sh");
	}
	argv_buf[argc] = NULL;

	int in_pipe[2] = {-1, -1};
	int out_pipe[2] = {-1, -1};
	int err_pipe[2] = {-1, -1};
	int pty_master = -1;
	int pty_slave = -1;

	if (use_pipes) {
		if (pipe(in_pipe) != 0 || pipe(out_pipe) != 0 || pipe(err_pipe) != 0) {
			send_error(cfd, "pipe failed");
			close(cfd);
			return;
		}
	} else {
		struct winsize ws = {rows, cols, 0, 0};
		if (openpty(&pty_master, &pty_slave, NULL, NULL, &ws) != 0) {
			send_error(cfd, "openpty failed");
			close(cfd);
			return;
		}
	}

	pid_t pid = fork();
	if (pid < 0) {
		send_error(cfd, "fork failed");
		close(cfd);
		return;
	}
	if (pid == 0) {
		if (cwd[0]) {
			if (chdir(cwd) != 0) _exit(127);
		}
		setenv("PATH", "/bin:/usr/bin:/sbin:/usr/sbin", 1);
		if (!use_pipes) {
			setenv("TERM", term, 1);
		}
		for (int i = 0; i < envc; i++) {
			putenv(env_buf[i]);
		}
		if (use_pipes) {
			dup2(in_pipe[0], STDIN_FILENO);
			dup2(out_pipe[1], STDOUT_FILENO);
			dup2(err_pipe[1], STDERR_FILENO);
			close(in_pipe[0]); close(in_pipe[1]);
			close(out_pipe[0]); close(out_pipe[1]);
			close(err_pipe[0]); close(err_pipe[1]);
		} else {
			setsid();
			ioctl(pty_slave, TIOCSCTTY, 0);
			dup2(pty_slave, STDIN_FILENO);
			dup2(pty_slave, STDOUT_FILENO);
			dup2(pty_slave, STDERR_FILENO);
			if (pty_slave > 2) close(pty_slave);
			close(pty_master);
		}
		close(cfd);
		execvp(argv_buf[0], argv_buf);
		fprintf(stderr, "exec %s: %s\n", argv_buf[0], strerror(errno));
		_exit(127);
	}

	if (use_pipes) {
		close(in_pipe[0]);
		close(out_pipe[1]);
		close(err_pipe[1]);
	} else {
		close(pty_slave);
	}

	uint8_t opened[14];
	memset(opened, 0, sizeof(opened));
	opened[0] = 1; // version = 1
	opened[2] = 3; // features = TTY_FEATURE_PIPES (1) | TTY_FEATURE_CONNECT (2)
	uint32_t upid = (uint32_t)pid;
	opened[6] = (uint8_t)(upid & 0xff);
	opened[7] = (uint8_t)((upid >> 8) & 0xff);
	opened[8] = (uint8_t)((upid >> 16) & 0xff);
	opened[9] = (uint8_t)((upid >> 24) & 0xff);
	opened[10] = 0xff; opened[11] = 0xff; opened[12] = 0xff; opened[13] = 0xff;
	if (send_frame(cfd, TTY_OPENED, opened, sizeof(opened)) != 0) {
		close(cfd);
		return;
	}

	int fd_out = use_pipes ? out_pipe[0] : pty_master;
	int fd_err = use_pipes ? err_pipe[0] : -1;
	int fd_in = use_pipes ? in_pipe[1] : pty_master;

	uint8_t rxbuf[8192];
	size_t rxoff = 0;
	int sock_eof = 0;
	int status = 0;
	int child_done = 0;

	while (fd_out >= 0 || fd_err >= 0) {
		struct pollfd pfds[3];
		int nfds = 0;
		int idx_sock = -1, idx_out = -1, idx_err = -1;
		if (!sock_eof) {
			idx_sock = nfds;
			pfds[nfds].fd = cfd;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		if (fd_out >= 0) {
			idx_out = nfds;
			pfds[nfds].fd = fd_out;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		if (fd_err >= 0) {
			idx_err = nfds;
			pfds[nfds].fd = fd_err;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		int pr = poll(pfds, nfds, 50);
		if (pr < 0 && errno == EINTR) continue;

		if (idx_out >= 0 && (pfds[idx_out].revents & (POLLIN | POLLHUP | POLLERR))) {
			uint8_t obuf[4096];
			ssize_t n = read(fd_out, obuf, sizeof(obuf));
			if (n > 0) {
				send_frame(cfd, TTY_DATA, obuf, (uint16_t)n);
			} else {
				close(fd_out);
				fd_out = -1;
				if (!use_pipes) fd_in = -1;
			}
		}
		if (idx_err >= 0 && (pfds[idx_err].revents & (POLLIN | POLLHUP | POLLERR))) {
			uint8_t ebuf[4096];
			ssize_t n = read(fd_err, ebuf, sizeof(ebuf));
			if (n > 0) {
				send_frame(cfd, TTY_STDERR, ebuf, (uint16_t)n);
			} else {
				close(fd_err);
				fd_err = -1;
			}
		}
		if (idx_sock >= 0 && (pfds[idx_sock].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(cfd, rxbuf + rxoff, sizeof(rxbuf) - rxoff);
			if (n <= 0) {
				sock_eof = 1;
				if (use_pipes && fd_in >= 0) {
					close(fd_in);
					fd_in = -1;
				}
			} else {
				rxoff += (size_t)n;
				size_t p = 0;
				while (p + 4 <= rxoff) {
					uint8_t t = rxbuf[p];
					uint16_t l = (uint16_t)(rxbuf[p + 2] | (rxbuf[p + 3] << 8));
					if (p + 4 + l > rxoff) break;
					const uint8_t *pl = rxbuf + p + 4;
					if (t == TTY_DATA && l > 0 && fd_in >= 0) {
						write_all(fd_in, pl, l);
					} else if (t == TTY_EOF && use_pipes && fd_in >= 0) {
						close(fd_in);
						fd_in = -1;
					} else if (t == TTY_RESIZE && !use_pipes && l >= 4 && fd_in >= 0) {
						struct winsize ws;
						ws.ws_row = (uint16_t)(pl[0] | (pl[1] << 8));
						ws.ws_col = (uint16_t)(pl[2] | (pl[3] << 8));
						ws.ws_xpixel = 0;
						ws.ws_ypixel = 0;
						ioctl(fd_in, TIOCSWINSZ, &ws);
					} else if (t == TTY_SIGNAL && l > 0) {
						kill(pid, SIGTERM);
					}
					p += 4 + l;
				}
				if (p > 0) {
					memmove(rxbuf, rxbuf + p, rxoff - p);
					rxoff -= p;
				}
			}
		}
		if (!child_done) {
			pid_t w = waitpid(pid, &status, WNOHANG);
			if (w == pid) child_done = 1;
		}
	}

	if (!child_done) {
		waitpid(pid, &status, 0);
	}
	uint8_t ex[3] = {0, 0, 0};
	if (WIFEXITED(status)) {
		ex[0] = 0;
		ex[1] = (uint8_t)WEXITSTATUS(status);
	} else if (WIFSIGNALED(status)) {
		ex[0] = 1;
		ex[1] = (uint8_t)WTERMSIG(status);
	}
	send_frame(cfd, TTY_EXIT, ex, 3);
	close(cfd);
	for (int i = 0; i < argc; i++) free(argv_buf[i]);
	for (int i = 0; i < envc; i++) free(env_buf[i]);
}

int main(void) {
	mkdir("/proc", 0755);
	mkdir("/sys", 0755);
	mkdir("/dev", 0755);
	mkdir("/dev/pts", 0755);
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	mkdir("/run", 0755);
	mkdir("/tmp", 01777);

	mount("proc", "/proc", "proc", 0, NULL);
	mount("sysfs", "/sys", "sysfs", 0, NULL);
	mount("devpts", "/dev/pts", "devpts", 0, NULL);
	mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL);
	bring_up_loopback();

	int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (lfd < 0) {
		perror("vsock socket");
		return 1;
	}
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = TTY_PORT;
	addr.svm_cid = VMADDR_CID_ANY_VAL;
	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		perror("vsock bind");
		return 2;
	}
	if (listen(lfd, 16) != 0) {
		perror("vsock listen");
		return 3;
	}

	printf("WASYS_BASE_READY\n");
	fflush(stdout);

	for (;;) {
		while (waitpid(-1, NULL, WNOHANG) > 0) {}
		int cfd = accept(lfd, NULL, NULL);
		if (cfd < 0) {
			if (errno == EINTR) continue;
			break;
		}
		pid_t worker = fork();
		if (worker == 0) {
			close(lfd);
			handle_client(cfd);
			_exit(0);
		}
		close(cfd);
	}
	close(lfd);
	return 0;
}
`;

const WASYS_HTTPD_C = String.raw`#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
	int port = argc > 1 ? atoi(argv[1]) : 18080;
	int lfd = socket(AF_INET, SOCK_STREAM, 0);
	if (lfd < 0) return 1;
	int one = 1;
	setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
	struct sockaddr_in addr;
	memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_port = htons((uint16_t)port);
	addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) return 2;
	if (listen(lfd, 8) != 0) return 3;
	printf("HTTPD_LISTENING:%d\n", port);
	fflush(stdout);
	const char *resp = "HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nWASYS_HTTP_OK";
	for (int i = 0; i < 4; i++) {
		int cfd = accept(lfd, NULL, NULL);
		if (cfd < 0) break;
		char req[512];
		read(cfd, req, sizeof(req));
		write(cfd, resp, strlen(resp));
		close(cfd);
	}
	close(lfd);
	return 0;
}
`;

export async function buildBaseInitramfs(opts = {}) {
	const rootfsTemplate = opts.rootfsTemplate ?? DEFAULT_ROOTFS_TEMPLATE;
	const busyboxPath = opts.busyboxPath ?? DEFAULT_BUSYBOX;
	const outPath = opts.outPath ?? DEFAULT_OUT;

	if (!fs.existsSync(rootfsTemplate)) {
		throw new Error(`rootfs template not found: ${rootfsTemplate}`);
	}
	if (!fs.existsSync(busyboxPath)) {
		throw new Error(`busybox binary not found: ${busyboxPath}`);
	}

	const outDir = path.dirname(outPath);
	const workDir = path.join(outDir, "work");
	const rootfsDir = path.join(workDir, "rootfs");
	await fsp.rm(workDir, { recursive: true, force: true });
	await fsp.mkdir(outDir, { recursive: true });
	await fsp.cp(rootfsTemplate, rootfsDir, { recursive: true });

	const binDir = path.join(rootfsDir, "bin");
	await fsp.mkdir(binDir, { recursive: true });
	await fsp.copyFile(busyboxPath, path.join(binDir, "busybox"));
	await fsp.chmod(path.join(binDir, "busybox"), 0o755);
	for (const applet of BUSYBOX_APPLETS) {
		const linkPath = path.join(binDir, applet);
		try {
			await fsp.unlink(linkPath);
		} catch {}
		await fsp.symlink("busybox", linkPath);
	}

	const initSrc = path.join(workDir, "wasys-init.c");
	const initBin = path.join(rootfsDir, "x86-write-exit.elf");
	await fsp.writeFile(initSrc, WASYS_INIT_C, "utf8");
	execFileSync("gcc", ["-O2", "-static-pie", initSrc, "-o", initBin], { stdio: "pipe" });

	const httpdSrc = path.join(workDir, "wasys-test-httpd.c");
	const httpdBin = path.join(binDir, "wasys-test-httpd");
	await fsp.writeFile(httpdSrc, WASYS_HTTPD_C, "utf8");
	execFileSync("gcc", ["-O2", "-static-pie", httpdSrc, "-o", httpdBin], { stdio: "pipe" });

	await fsp.writeFile(path.join(rootfsDir, ".fex-test-binfmt-misc"), "", "utf8");

	execFileSync(
		"sh",
		["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${outPath}"`],
		{ stdio: "pipe" },
	);
	return outPath;
}

if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(process.argv[1])}`).href) {
	const out = await buildBaseInitramfs();
	const st = await fsp.stat(out);
	console.log(`Built ${out} (${st.size} bytes)`);
}
