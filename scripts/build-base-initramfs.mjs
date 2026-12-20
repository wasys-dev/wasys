#!/usr/bin/env node
/**
 * Builds a pure-userland `wasys` base initramfs (wafex + static busybox + kwtty-compatible AF_VSOCK agent)
 * for createKernel() verification. Use --release to omit test programs and require the Wasm SDK and BusyBox.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export const DEFAULT_ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? path.join(os.tmpdir(), "wafex-arm64-new-run-work", "rootfs");
const DEFAULT_BUSYBOX = "/usr/bin/busybox";

const DEFAULT_WASM64_SDK_STORE = path.join(os.tmpdir(), "sdk-736384f-store", "store");
const WASM64_DLOPEN_CC =
	"/nix/store/hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64/bin/wasm-linux-dlopen-cc";

const BUSYBOX_APPLETS = [
	"sh", "ash", "ls", "cat", "echo", "uname", "mount", "umount", "sync",
	"mkdir", "rm", "rmdir", "cp", "mv", "ps", "sleep", "poweroff", "halt",
	"true", "false", "env", "pwd", "head", "tail", "wc", "grep", "sed",
	"awk", "ip", "ifconfig", "chmod", "chown", "touch", "ln", "which",
	"id", "whoami", "printf", "test", "[", "readlink", "realpath", "tr", "stty",
	"seq", "nc", "usleep", "uniq", "stat", "dd", "sha256sum", "yes", "wget", "udhcpc",
	"basename", "cut", "dirname", "find", "mktemp", "sort", "tee",
	"xargs", "tar", "gzip", "gunzip", "xz", "unzip", "chroot",
	"hostname", "mknod", "nsenter", "setsid", "unshare", "date", "df",
	"du", "free", "kill", "timeout", "tty",
];

const WASYS_AGENT_C = String.raw`#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <pty.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define AF_VSOCK_VAL 40
#define VMADDR_CID_ANY_VAL 0xffffffffU
#define VMADDR_CID_HOST_VAL 2U
#define TTY_PORT 1022
#define CMD_PORT 1020

#define TTY_OPEN 1
#define TTY_DATA 2
#define TTY_RESIZE 3
#define TTY_EXIT 4

#define WFZG_MAGIC 0x57465A47U /* "WFZG" */
#define WFZG_VERSION 1U
#define WFZG_MAX_PAYLOAD_BYTES (256U * 1024U)
#define WFZG_MAX_FDS 16U
#define WFZG_MAX_ARGS 4096U

struct wfzg_req_header {
	uint32_t magic;
	uint32_t version;
	uint32_t argc;
	uint32_t envp_count;
	uint32_t cwd_len;
	uint32_t fd_count;
	uint32_t payload_bytes;
	uint32_t reserved;
};
_Static_assert(sizeof(struct wfzg_req_header) == 32, "wfzg_req_header size");

struct wfzg_resp {
	int32_t status;
	int32_t exit_code;
	int32_t child_pid;
	uint32_t reserved;
};
_Static_assert(sizeof(struct wfzg_resp) == 16, "wfzg_resp size");

static int wfzg_send_all(int fd, const uint8_t *data, size_t size) {
	size_t written = 0;
	while (written < size) {
		ssize_t n = send(fd, data + written, size - written, MSG_NOSIGNAL);
		if (n < 0 && errno == EINTR) continue;
		if (n <= 0) return -1;
		written += (size_t)n;
	}
	return 0;
}

static int wfzg_is_zygote_env(const char *entry) {
	return strncmp(entry, "WAFEX_ZYGOTE_SOCKET=", 20) == 0 ||
	       strncmp(entry, "WAFEX_ZYGOTE_ROLE=", 18) == 0 ||
	       strncmp(entry, "WAFEX_ZYGOTE_INPROC=", 20) == 0 ||
	       strncmp(entry, "WAFEX_ZYGOTE_PROF=", 18) == 0;
}

/*
 * Direct WFZG v1 client: connects to WAFEX_ZYGOTE_SOCKET, sends (cwd, argv,
 * filtered envp, [stdin_fd, stdout_fd, stderr_fd]) over AF_UNIX + SCM_RIGHTS,
 * and returns the connected socket fd (>= 0) on success so the caller can
 * stream stdio while waiting for struct wfzg_resp. Returns -1 before anything
 * is committed if the socket is unavailable or payload serialization fails so
 * the caller can fall back transparently to posix_spawn.
 */
static pid_t g_zygote_pid = -1;
static volatile int g_zygote_boot_done = 0;

static const char *wfzg_resolve_exec_path(const char *prog, char *const *envp,
                                          char *out, size_t out_cap) {
	if (!prog || !prog[0]) return NULL;
	if (strchr(prog, '/') != NULL) return prog;
	const char *path_env = NULL;
	if (envp) {
		for (int i = 0; envp[i] != NULL; i++) {
			if (strncmp(envp[i], "PATH=", 5) == 0) {
				path_env = envp[i] + 5;
				break;
			}
		}
	}
	if (!path_env || !path_env[0]) path_env = getenv("PATH");
	if (!path_env || !path_env[0]) path_env = "/bin:/usr/bin";

	size_t plen = strlen(prog);
	const char *p = path_env;
	for (;;) {
		const char *sep = strchr(p, ':');
		size_t dlen = sep ? (size_t)(sep - p) : strlen(p);
		const char *dir = dlen ? p : ".";
		size_t eff_dlen = dlen ? dlen : 1;
		int need_slash = (dir[eff_dlen - 1] != '/');
		if (eff_dlen + (size_t)need_slash + plen + 1 <= out_cap) {
			memcpy(out, dir, eff_dlen);
			size_t pos = eff_dlen;
			if (need_slash) out[pos++] = '/';
			memcpy(out + pos, prog, plen + 1);
			if (access(out, X_OK) == 0) return out;
		}
		if (!sep) break;
		p = sep + 1;
	}
	return NULL;
}

static int wfzg_try_send(const char *sock_path, const char *cwd,
                         int argc, char *const *argv, char *const *envp,
                         int stdin_fd, int stdout_fd, int stderr_fd) {
	if (!sock_path || !sock_path[0] || argc <= 0 || (uint32_t)argc > WFZG_MAX_ARGS) {
		return -1;
	}
	char resolved_buf[1024];
	const char *argv0 = wfzg_resolve_exec_path(argv[0], envp, resolved_buf, sizeof(resolved_buf));
	if (!argv0) {
		return -1;
	}
	struct sockaddr_un addr;
	memset(&addr, 0, sizeof(addr));
	size_t path_len = strlen(sock_path);
	if (path_len == 0 || path_len >= sizeof(addr.sun_path)) {
		return -1;
	}
	addr.sun_family = AF_UNIX;
	memcpy(addr.sun_path, sock_path, path_len + 1);

	const char *use_cwd = (cwd && cwd[0]) ? cwd : "/";
	size_t cwd_len = strlen(use_cwd);
	size_t payload_bytes = cwd_len;
	for (int i = 0; i < argc; i++) {
		const char *arg = (i == 0) ? argv0 : argv[i];
		size_t al = strlen(arg) + 1;
		if (al > WFZG_MAX_PAYLOAD_BYTES || payload_bytes > WFZG_MAX_PAYLOAD_BYTES - al) {
			return -1;
		}
		payload_bytes += al;
	}
	uint32_t envc = 0;
	if (envp) {
		for (int i = 0; envp[i] != NULL; i++) {
			if (wfzg_is_zygote_env(envp[i])) continue;
			if (envc >= WFZG_MAX_ARGS) return -1;
			size_t el = strlen(envp[i]) + 1;
			if (el > WFZG_MAX_PAYLOAD_BYTES || payload_bytes > WFZG_MAX_PAYLOAD_BYTES - el) {
				return -1;
			}
			payload_bytes += el;
			envc++;
		}
	}

	uint8_t *payload = (uint8_t *)malloc(payload_bytes ? payload_bytes : 1);
	if (!payload) return -1;
	size_t pos = 0;
	memcpy(payload + pos, use_cwd, cwd_len);
	pos += cwd_len;
	for (int i = 0; i < argc; i++) {
		const char *arg = (i == 0) ? argv0 : argv[i];
		size_t al = strlen(arg) + 1;
		memcpy(payload + pos, arg, al);
		pos += al;
	}
	if (envp) {
		for (int i = 0; envp[i] != NULL; i++) {
			if (wfzg_is_zygote_env(envp[i])) continue;
			size_t el = strlen(envp[i]) + 1;
			memcpy(payload + pos, envp[i], el);
			pos += el;
		}
	}

	int zfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (zfd < 0) {
		free(payload);
		return -1;
	}
	if (connect(zfd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
		close(zfd);
		free(payload);
		return -1;
	}

	struct wfzg_req_header hdr;
	hdr.magic = WFZG_MAGIC;
	hdr.version = WFZG_VERSION;
	hdr.argc = (uint32_t)argc;
	hdr.envp_count = envc;
	hdr.cwd_len = (uint32_t)cwd_len;
	hdr.fd_count = 3;
	hdr.payload_bytes = (uint32_t)payload_bytes;
	hdr.reserved = 0;

	int fds[3] = { stdin_fd, stdout_fd, stderr_fd };
	struct iovec iov;
	iov.iov_base = &hdr;
	iov.iov_len = sizeof(hdr);

	uint8_t cmsg_buf[CMSG_SPACE(sizeof(int) * WFZG_MAX_FDS)];
	memset(cmsg_buf, 0, sizeof(cmsg_buf));
	struct msghdr msg;
	memset(&msg, 0, sizeof(msg));
	msg.msg_iov = &iov;
	msg.msg_iovlen = 1;
	msg.msg_control = cmsg_buf;
	msg.msg_controllen = CMSG_SPACE(sizeof(fds));
	struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
	cmsg->cmsg_level = SOL_SOCKET;
	cmsg->cmsg_type = SCM_RIGHTS;
	cmsg->cmsg_len = CMSG_LEN(sizeof(fds));
	memcpy(CMSG_DATA(cmsg), fds, sizeof(fds));

	ssize_t sn = -1;
	for (;;) {
		sn = sendmsg(zfd, &msg, MSG_NOSIGNAL);
		if (sn < 0 && errno == EINTR) continue;
		break;
	}
	if (sn != (ssize_t)sizeof(hdr) || (payload_bytes > 0 && wfzg_send_all(zfd, payload, payload_bytes) != 0)) {
		close(zfd);
		free(payload);
		return -1;
	}
	free(payload);
	return zfd;
}

static int wfzg_status_from_resp(const struct wfzg_resp *resp) {
	if (!resp || resp->status != 0) return (1 << 8);
	if (resp->exit_code >= 128 && resp->exit_code < 192) {
		return (resp->exit_code - 128) & 0x7f;
	}
	return (resp->exit_code & 0xff) << 8;
}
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
#define TTY_OPT_DETACH 8
#define TTY_OPT_ATTACH 9
#define TTY_OPT_REPLAY 10

#define TTY_FEATURE_PIPES 1
#define TTY_FEATURE_CONNECT 2
#define TTY_FEATURE_DETACH 8
#define TTY_FEATURES_ALL (TTY_FEATURE_PIPES | TTY_FEATURE_CONNECT | TTY_FEATURE_DETACH)

#define CMD_START 1
#define CMD_DATA 2
#define CMD_EXIT 4
#define CMD_ERROR 5
#define CMD_EOF 7
#define CMD_STDERR 8
#define CMD_STDIN 9
#define CMD_ARG 10
#define CMD_ENV 11

#define CMD_SHM_READ 0x40
#define CMD_SHM_WRITE 0x41
#define CMD_SHM_STAT 0x42
#define CMD_SHM_UNLINK 0x43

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
	if (len == 0) {
		return write_all(fd, hdr, 4);
	}
	if (len <= 16384) {
		uint8_t frame[4 + 16384];
		memcpy(frame, hdr, 4);
		memcpy(frame + 4, payload, len);
		return write_all(fd, frame, 4 + (size_t)len);
	}
	/* Single gather-write syscall for >16 KiB frames (zero extra stack). */
	struct iovec iov[2];
	iov[0].iov_base = hdr;
	iov[0].iov_len = 4;
	iov[1].iov_base = (void *)payload;
	iov[1].iov_len = len;
	int idx = 0;
	while (idx < 2) {
		ssize_t n = writev(fd, &iov[idx], 2 - idx);
		if (n < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (n == 0) return -1;
		size_t rem = (size_t)n;
		while (idx < 2 && rem >= iov[idx].iov_len) {
			rem -= iov[idx].iov_len;
			idx++;
		}
		if (idx < 2 && rem > 0) {
			iov[idx].iov_base = (uint8_t *)iov[idx].iov_base + rem;
			iov[idx].iov_len -= rem;
		}
	}
	return 0;
}

static void send_error(int fd, const char *msg) {
	size_t n = strlen(msg);
	if (n > 255) n = 255;
	send_frame(fd, TTY_ERROR, msg, (uint16_t)n);
}

static void ensure_symlink(const char *target, const char *linkpath) {
	struct stat st;
	if (lstat(linkpath, &st) != 0) {
		symlink(target, linkpath);
	}
}

static void register_binfmt_rule(const char *rule) {
	int fd = open("/proc/sys/fs/binfmt_misc/register", O_WRONLY);
	if (fd < 0) return;
	write(fd, rule, strlen(rule));
	close(fd);
}

static void bring_up_loopback(void) {
	int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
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
	int tfd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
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
	opened[2] = TTY_FEATURES_ALL;
	opened[10] = 0xff; opened[11] = 0xff; opened[12] = 0xff; opened[13] = 0xff;
	if (send_frame(cfd, TTY_OPENED, opened, sizeof(opened)) != 0) {
		close(tfd);
		close(cfd);
		return;
	}
	int cfl = fcntl(cfd, F_GETFL, 0);
	if (cfl >= 0) fcntl(cfd, F_SETFL, cfl | O_NONBLOCK);
	int tfl = fcntl(tfd, F_GETFL, 0);
	if (tfl >= 0) fcntl(tfd, F_SETFL, tfl | O_NONBLOCK);

	const size_t BUF_CAP = 65536;
	uint8_t *c2t = (uint8_t *)malloc(BUF_CAP);
	uint8_t *t2c = (uint8_t *)malloc(BUF_CAP);
	if (!c2t || !t2c) {
		free(c2t);
		free(t2c);
		close(tfd);
		close(cfd);
		return;
	}
	size_t c2t_off = 0, c2t_len = 0;
	size_t t2c_off = 0, t2c_len = 0;
	int c_in_open = 1, t_in_open = 1;
	int t_shut_wr = 0, c_shut_wr = 0;
	while ((c_in_open || c2t_off < c2t_len) || (t_in_open || t2c_off < t2c_len)) {
		if (!c_in_open && c2t_off == c2t_len && !t_shut_wr) {
			shutdown(tfd, SHUT_WR);
			t_shut_wr = 1;
		}
		if (!t_in_open && t2c_off == t2c_len && !c_shut_wr) {
			shutdown(cfd, SHUT_WR);
			c_shut_wr = 1;
		}
		struct pollfd pfds[2];
		int nfds = 0;
		int idx_c = nfds;
		pfds[nfds].fd = cfd;
		pfds[nfds].events = (short)((c_in_open && c2t_len == 0 ? POLLIN : 0) | (t2c_off < t2c_len ? POLLOUT : 0));
		pfds[nfds].revents = 0;
		nfds++;

		int idx_t = -1;
		if (t_in_open || c2t_off < c2t_len) {
			idx_t = nfds;
			pfds[nfds].fd = tfd;
			pfds[nfds].events = (short)((t_in_open && t2c_len == 0 ? POLLIN : 0) | (c2t_off < c2t_len ? POLLOUT : 0));
			pfds[nfds].revents = 0;
			nfds++;
		}
		int pr = poll(pfds, nfds, 250);
		if (pr < 0) {
			if (errno == EINTR) continue;
			break;
		}
		if (pr == 0) {
			if (!c_in_open && c2t_off == c2t_len) {
				int so_err = 0;
				socklen_t slen = sizeof(so_err);
				if (getsockopt(cfd, SOL_SOCKET, SO_ERROR, &so_err, &slen) != 0 || so_err != 0) break;
				ssize_t probe = send(cfd, "", 0, MSG_NOSIGNAL);
				if (probe < 0 && (errno == EPIPE || errno == ECONNRESET || errno == ESHUTDOWN)) break;
			}
			continue;
		}
		if (pfds[idx_c].revents & POLLERR) {
			break;
		}
		if ((pfds[idx_c].revents & POLLHUP) && !c_in_open && c2t_off == c2t_len) {
			break;
		}
		if (c_in_open && c2t_len == 0 && (pfds[idx_c].revents & (POLLIN | POLLHUP))) {
			ssize_t n = read(cfd, c2t, BUF_CAP);
			if (n > 0) {
				c2t_off = 0;
				c2t_len = (size_t)n;
			} else if (n == 0) {
				c_in_open = 0;
			} else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
				c_in_open = 0;
			}
		}
		if (t2c_off < t2c_len && (pfds[idx_c].revents & POLLOUT)) {
			ssize_t n = write(cfd, t2c + t2c_off, t2c_len - t2c_off);
			if (n > 0) {
				t2c_off += (size_t)n;
				if (t2c_off == t2c_len) {
					t2c_off = 0;
					t2c_len = 0;
				}
			} else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
				break;
			}
		}
		if (idx_t >= 0) {
			if (t_in_open && t2c_len == 0 && (pfds[idx_t].revents & (POLLIN | POLLHUP | POLLERR))) {
				ssize_t n = read(tfd, t2c, BUF_CAP);
				if (n > 0) {
					t2c_off = 0;
					t2c_len = (size_t)n;
				} else if (n == 0) {
					t_in_open = 0;
				} else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
					t_in_open = 0;
				}
			}
			if (c2t_off < c2t_len && (pfds[idx_t].revents & (POLLOUT | POLLERR | POLLHUP))) {
				ssize_t n = write(tfd, c2t + c2t_off, c2t_len - c2t_off);
				if (n > 0) {
					c2t_off += (size_t)n;
					if (c2t_off == c2t_len) {
						c2t_off = 0;
						c2t_len = 0;
					}
				} else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
					break;
				}
			}
		}
	}
	free(c2t);
	free(t2c);
	close(tfd);
	close(cfd);
}

static pthread_mutex_t spawn_lock = PTHREAD_MUTEX_INITIALIZER;

/* openpty() does not atomically set CLOEXEC on both descriptors. Opening
 * them individually prevents concurrent spawns from inheriting either end. */
static int openpty_cloexec(int *master, int *slave, const struct winsize *ws) {
	int m = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
	if (m < 0) return -1;
	char name[128];
	if (grantpt(m) != 0 || unlockpt(m) != 0 || ptsname_r(m, name, sizeof(name)) != 0) {
		int saved = errno;
		close(m);
		errno = saved;
		return -1;
	}
	int s = open(name, O_RDWR | O_NOCTTY | O_CLOEXEC);
	if (s < 0) {
		int saved = errno;
		close(m);
		errno = saved;
		return -1;
	}
	if (ws) ioctl(m, TIOCSWINSZ, ws);
	*master = m;
	*slave = s;
	return 0;
}
static pthread_mutex_t cmd_sync_lock = PTHREAD_MUTEX_INITIALIZER;

static int cmd_sync(int argc, char **argv);

static int detect_inproc_cmd(const char *cmd, char *prog_out, size_t prog_sz) {
	if (!cmd || !cmd[0]) return 0;
	if (strcmp(cmd, "kwbox") == 0 || strcmp(cmd, "/usr/bin/kwbox") == 0 ||
	    strcmp(cmd, "/bin/kwbox") == 0 || strcmp(cmd, "/usr/bin/wasys-agent") == 0) {
		snprintf(prog_out, prog_sz, "kwbox");
		return 1;
	}
	if (strncmp(cmd, "/run/kw/bin/", 12) == 0 && cmd[12] != '\0' && strchr(cmd + 12, '/') == NULL) {
		struct stat st;
		pthread_mutex_lock(&cmd_sync_lock);
		int ok = (lstat(cmd, &st) == 0);
		pthread_mutex_unlock(&cmd_sync_lock);
		if (ok) {
			snprintf(prog_out, prog_sz, "%s", cmd + 12);
			return 2;
		}
		return 0;
	}
	if (strchr(cmd, '/') == NULL) {
		char p[512];
		struct stat st;
		snprintf(p, sizeof(p), "/run/kw/bin/%s", cmd);
		pthread_mutex_lock(&cmd_sync_lock);
		int ok = (lstat(p, &st) == 0);
		pthread_mutex_unlock(&cmd_sync_lock);
		if (ok) {
			snprintf(prog_out, prog_sz, "%s", cmd);
			return 2;
		}
	}
	return 0;
}

static void send_tty_opened(int cfd, pid_t pid) {
	uint8_t opened[14];
	memset(opened, 0, sizeof(opened));
	opened[0] = 1; // version = 1
	opened[2] = TTY_FEATURES_ALL;
	uint32_t upid = (uint32_t)pid;
	opened[6] = (uint8_t)(upid & 0xff);
	opened[7] = (uint8_t)((upid >> 8) & 0xff);
	opened[8] = (uint8_t)((upid >> 16) & 0xff);
	opened[9] = (uint8_t)((upid >> 24) & 0xff);
	opened[10] = 0xff; opened[11] = 0xff; opened[12] = 0xff; opened[13] = 0xff;
	send_frame(cfd, TTY_OPENED, opened, sizeof(opened));
}

static void send_tty_opened_attach(int cfd, pid_t pid, uint32_t pts, uint32_t replay_bytes) {
	uint8_t opened[18];
	memset(opened, 0, sizeof(opened));
	opened[0] = 1;
	opened[2] = TTY_FEATURES_ALL;
	uint32_t upid = (uint32_t)pid;
	memcpy(opened + 6, &upid, 4);
	memcpy(opened + 10, &pts, 4);
	memcpy(opened + 14, &replay_bytes, 4);
	send_frame(cfd, TTY_OPENED, opened, sizeof(opened));
}

#define MAX_DETACH_SESSIONS 16
#define REPLAY_RING_CAP 16384

struct detach_session {
	int in_use;
	char id[65];
	pid_t pid;
	uint32_t pts;
	int pty_master;
	int cfd;
	int wake_pipe[2];
	uint32_t detach_timeout_ms;
	uint8_t replay_ring[REPLAY_RING_CAP];
	size_t replay_head;
	size_t replay_len;
	int exited;
	uint8_t exit_kind;
	uint8_t exit_code;
};

static struct detach_session detach_sessions[MAX_DETACH_SESSIONS];
static pthread_mutex_t detach_lock = PTHREAD_MUTEX_INITIALIZER;

static uint64_t monotonic_ms(void) {
	struct timespec ts;
	if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
	return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static void replay_append(struct detach_session *s, const uint8_t *data, size_t len) {
	if (!s || !data || len == 0) return;
	if (len >= REPLAY_RING_CAP) {
		data += (len - REPLAY_RING_CAP);
		len = REPLAY_RING_CAP;
		memcpy(s->replay_ring, data, len);
		s->replay_head = 0;
		s->replay_len = REPLAY_RING_CAP;
		return;
	}
	for (size_t i = 0; i < len; i++) {
		size_t pos = (s->replay_head + s->replay_len) % REPLAY_RING_CAP;
		if (s->replay_len == REPLAY_RING_CAP) {
			s->replay_ring[s->replay_head] = data[i];
			s->replay_head = (s->replay_head + 1) % REPLAY_RING_CAP;
		} else {
			s->replay_ring[pos] = data[i];
			s->replay_len++;
		}
	}
}

static void replay_send(int cfd, const struct detach_session *s) {
	if (!s || s->replay_len == 0) return;
	size_t sent = 0;
	while (sent < s->replay_len) {
		size_t idx = (s->replay_head + sent) % REPLAY_RING_CAP;
		size_t contig = REPLAY_RING_CAP - idx;
		size_t rem = s->replay_len - sent;
		size_t chunk = rem < contig ? rem : contig;
		if (chunk > 4096) chunk = 4096;
		if (send_frame(cfd, TTY_DATA, s->replay_ring + idx, (uint16_t)chunk) != 0) break;
		sent += chunk;
	}
}

static int parse_signal_name(const uint8_t *name, size_t len) {
	struct sig_entry { const char *n; int sig; };
	static const struct sig_entry table[] = {
		{"HUP", SIGHUP}, {"INT", SIGINT}, {"QUIT", SIGQUIT}, {"ILL", SIGILL},
		{"TRAP", SIGTRAP}, {"ABRT", SIGABRT}, {"BUS", SIGBUS}, {"FPE", SIGFPE},
		{"KILL", SIGKILL}, {"USR1", SIGUSR1}, {"SEGV", SIGSEGV}, {"USR2", SIGUSR2},
		{"PIPE", SIGPIPE}, {"ALRM", SIGALRM}, {"TERM", SIGTERM}, {"CHLD", SIGCHLD},
		{"CONT", SIGCONT}, {"STOP", SIGSTOP}, {"TSTP", SIGTSTP}, {"TTIN", SIGTTIN},
		{"TTOU", SIGTTOU}, {"URG", SIGURG}, {"XCPU", SIGXCPU}, {"XFSZ", SIGXFSZ},
		{"VTALRM", SIGVTALRM}, {"PROF", SIGPROF}, {"WINCH", SIGWINCH}, {"IO", SIGIO},
		{"PWR", SIGPWR}, {"SYS", SIGSYS},
	};
	if (!name || len == 0) return SIGTERM;
	if (len > 3 && memcmp(name, "SIG", 3) == 0) {
		name += 3;
		len -= 3;
	}
	for (size_t i = 0; i < sizeof(table) / sizeof(table[0]); i++) {
		if (strlen(table[i].n) == len && memcmp(name, table[i].n, len) == 0) {
			return table[i].sig;
		}
	}
	return SIGTERM;
}

static void send_tty_exit(int cfd, uint8_t kind, uint8_t code) {
	uint8_t ex[3] = {kind, code, 0};
	send_frame(cfd, TTY_EXIT, ex, 3);
}

static void handle_inproc_kwcmd(int cfd, const char *prog, int argc, char **argv,
                                int envc, char **env_buf, const char *cwd,
                                const char *term, uint16_t rows, uint16_t cols, int use_pipes);

static void mkdir_p(const char *dir);

static int is_proc_mountpoint(const char *dst) {
	FILE *f = fopen("/proc/mounts", "re");
	if (!f) return 0;
	char line[2048];
	int found = 0;
	while (fgets(line, sizeof(line), f)) {
		char *sp1 = strchr(line, ' ');
		if (!sp1) continue;
		char *mp = sp1 + 1;
		char *sp2 = strchr(mp, ' ');
		if (!sp2) continue;
		*sp2 = '\0';
		if (strcmp(mp, dst) == 0) {
			found = 1;
			break;
		}
	}
	fclose(f);
	return found;
}

static const char *mount_err_name(int e) {
	switch (e) {
		case EBUSY: return "EBUSY";
		case ENOTDIR: return "ENOTDIR";
		case ENOENT: return "ENOENT";
		case EACCES: return "EACCES";
		case EINVAL: return "EINVAL";
		default: return "EIO";
	}
}

static pthread_mutex_t dyn_mount_lock = PTHREAD_MUTEX_INITIALIZER;
static int dyn_mount_done = 0;

static void ensure_wasys_dyn_mounted(void) {
	pthread_mutex_lock(&dyn_mount_lock);
	if (!dyn_mount_done) {
		mkdir_p("/run/wasys/mounts");
		if (mount("wasys_dyn", "/run/wasys/mounts", "virtiofs", 0, NULL) == 0 || errno == EBUSY) {
			dyn_mount_done = 1;
		}
	}
	pthread_mutex_unlock(&dyn_mount_lock);
}

static void handle_inproc_kwbox(int cfd, int argc, char **argv, int envc, char **env_buf,
                                const char *cwd, const char *term, uint16_t rows, uint16_t cols,
                                int use_pipes) {
	if (argc >= 4 && strcmp(argv[1], "cmd") == 0 && strcmp(argv[2], "run") == 0) {
		handle_inproc_kwcmd(cfd, argv[3], argc - 3, argv + 3, envc, env_buf, cwd, term, rows, cols, use_pipes);
		return;
	}
	send_tty_opened(cfd, getpid());
	int ec = 1;
	if (argc >= 3 && strcmp(argv[1], "cmd") == 0 && strcmp(argv[2], "sync") == 0) {
		ec = cmd_sync(argc - 3, argv + 3);
	} else if (argc >= 2 && strcmp(argv[1], "sync") == 0) {
		sync();
		ec = 0;
	} else if (argc >= 2 && strcmp(argv[1], "poweroff") == 0) {
		sync();
		reboot(RB_POWER_OFF);
		ec = 0;
	} else if (argc >= 5 && strcmp(argv[1], "mount") == 0) {
		const char *slot = argv[2];
		const char *dst = argv[3];
		const char *mode = argv[4];
		char errmsg[512] = "";
		if (is_proc_mountpoint(dst)) {
			snprintf(errmsg, sizeof(errmsg), "EBUSY: %s is already a mount point\n", dst);
		} else {
			struct stat st;
			if (lstat(dst, &st) == 0 && !S_ISDIR(st.st_mode)) {
				snprintf(errmsg, sizeof(errmsg), "ENOTDIR: %s is not a directory\n", dst);
			} else {
				ensure_wasys_dyn_mounted();
				mkdir_p(dst);
				char src[512];
				snprintf(src, sizeof(src), "/run/wasys/mounts/%s", slot);
				if (mount(src, dst, NULL, MS_BIND, NULL) != 0) {
					int e = errno;
					snprintf(errmsg, sizeof(errmsg), "%s: mount %s: %s\n", mount_err_name(e), dst, strerror(e));
				} else {
					if (strcmp(mode, "ro") == 0) {
						mount(NULL, dst, NULL, MS_BIND | MS_REMOUNT | MS_RDONLY, NULL);
					}
					ec = 0;
				}
			}
		}
		if (ec != 0 && errmsg[0]) {
			send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, errmsg, (uint16_t)strlen(errmsg));
		}
	} else if (argc >= 3 && strcmp(argv[1], "umount") == 0) {
		const char *dst = argv[2];
		if (umount2(dst, 0) == 0) {
			ec = 0;
		} else {
			int e = errno;
			char errmsg[512];
			snprintf(errmsg, sizeof(errmsg), "%s: umount %s: %s\n", mount_err_name(e), dst, strerror(e));
			send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, errmsg, (uint16_t)strlen(errmsg));
		}
	}
	send_tty_exit(cfd, 0, (uint8_t)ec);
	shutdown(cfd, SHUT_WR);
	close(cfd);
}

static void handle_inproc_kwcmd(int cfd, const char *prog, int argc, char **argv,
                                int envc, char **env_buf, const char *cwd,
                                const char *term, uint16_t rows, uint16_t cols, int use_pipes) {
	send_tty_opened(cfd, getpid());

	int cmd_fd = socket(AF_VSOCK_VAL, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (cmd_fd < 0) {
		send_tty_exit(cfd, 0, 127);
		close(cfd);
		return;
	}
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = CMD_PORT;
	addr.svm_cid = VMADDR_CID_HOST_VAL;
	if (connect(cmd_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		close(cmd_fd);
		send_tty_exit(cfd, 0, 127);
		close(cfd);
		return;
	}

	send_frame(cmd_fd, CMD_ARG, prog, (uint16_t)strlen(prog));
	for (int i = 1; i < argc; i++) {
		size_t alen = strlen(argv[i]);
		if (alen <= 65535) send_frame(cmd_fd, CMD_ARG, argv[i], (uint16_t)alen);
	}
	static const char *const base_env[] = {
		"PATH=/run/kw/bin:/bin:/usr/bin:/sbin:/usr/sbin",
		"HOME=/root",
		"TMPDIR=/tmp",
		"XDG_RUNTIME_DIR=/run",
	};
	for (size_t i = 0; i < sizeof(base_env) / sizeof(base_env[0]); i++) {
		send_frame(cmd_fd, CMD_ENV, base_env[i], (uint16_t)strlen(base_env[i]));
	}
	if (!use_pipes && term && term[0]) {
		char term_env[140];
		snprintf(term_env, sizeof(term_env), "TERM=%s", term);
		send_frame(cmd_fd, CMD_ENV, term_env, (uint16_t)strlen(term_env));
	}
	for (int i = 0; i < envc; i++) {
		size_t elen = strlen(env_buf[i]);
		if (elen <= 65535) send_frame(cmd_fd, CMD_ENV, env_buf[i], (uint16_t)elen);
	}

	const char *eff_cwd = (cwd && cwd[0]) ? cwd : "/";
	size_t cwdlen = strlen(eff_cwd);
	if (cwdlen > 511) cwdlen = 511;
	uint8_t start[20 + 512];
	memset(start, 0, 20);
	start[0] = 1; // version = 1
	uint16_t ttys = use_pipes ? 0 : 7;
	uint16_t r_val = use_pipes ? 0 : rows;
	uint16_t c_val = use_pipes ? 0 : cols;
	memcpy(start + 2, &ttys, 2);
	memcpy(start + 4, &r_val, 2);
	memcpy(start + 6, &c_val, 2);
	uint32_t pid = (uint32_t)getpid();
	uint32_t uid = (uint32_t)getuid();
	uint32_t gid = (uint32_t)getgid();
	memcpy(start + 8, &pid, 4);
	memcpy(start + 12, &uid, 4);
	memcpy(start + 16, &gid, 4);
	memcpy(start + 20, eff_cwd, cwdlen);
	send_frame(cmd_fd, CMD_START, start, (uint16_t)(20 + cwdlen));

	uint8_t *tty_rx = (uint8_t *)malloc(70000);
	uint8_t *cmd_rx = (uint8_t *)malloc(70000);
	uint8_t *stdin_buf = NULL;
	size_t tty_off = 0, cmd_off = 0;
	size_t stdin_len = 0, stdin_cap = 0, stdin_off = 0;
	int sock_eof = 0;
	int stdin_eof = 0;
	int cmd_stdin_requested = 0;
	uint8_t exit_kind = 0, exit_code = 0;

	if (!tty_rx || !cmd_rx) {
		free(tty_rx);
		free(cmd_rx);
		close(cmd_fd);
		send_tty_exit(cfd, 0, 127);
		close(cfd);
		return;
	}

	int done = 0;
	while (!done) {
		struct pollfd pfds[2];
		int nfds = 0;
		int idx_sock = -1, idx_cmd = -1;
		if (!sock_eof) {
			idx_sock = nfds;
			pfds[nfds].fd = cfd;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		idx_cmd = nfds;
		pfds[nfds].fd = cmd_fd;
		pfds[nfds].events = POLLIN;
		nfds++;

		int pr = poll(pfds, nfds, 50);
		if (pr < 0 && errno == EINTR) continue;

		if (idx_sock >= 0 && (pfds[idx_sock].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(cfd, tty_rx + tty_off, 70000 - tty_off);
			if (n <= 0) {
				sock_eof = 1;
				stdin_eof = 1;
			} else {
				tty_off += (size_t)n;
				size_t p = 0;
				while (p + 4 <= tty_off) {
					uint8_t t = tty_rx[p];
					uint16_t l = (uint16_t)(tty_rx[p + 2] | (tty_rx[p + 3] << 8));
					if (p + 4 + l > tty_off) break;
					const uint8_t *pl = tty_rx + p + 4;
					if (t == TTY_DATA && l > 0) {
						size_t avail = stdin_len - stdin_off;
						if (stdin_off > 0 && avail > 0) {
							memmove(stdin_buf, stdin_buf + stdin_off, avail);
						}
						stdin_off = 0;
						stdin_len = avail;
						if (stdin_len + l > stdin_cap) {
							size_t ncap = stdin_cap ? stdin_cap * 2 : 16384;
							while (ncap < stdin_len + l) ncap *= 2;
							uint8_t *nb = (uint8_t *)realloc(stdin_buf, ncap);
							if (nb) {
								stdin_buf = nb;
								stdin_cap = ncap;
							}
						}
						if (stdin_buf && stdin_len + l <= stdin_cap) {
							memcpy(stdin_buf + stdin_len, pl, l);
							stdin_len += l;
						}
					} else if (t == TTY_EOF) {
						stdin_eof = 1;
					} else if (t == TTY_SIGNAL && l > 0) {
						exit_kind = 1;
						exit_code = SIGTERM;
						done = 1;
						break;
					}
					p += 4 + l;
				}
				if (p > 0) {
					memmove(tty_rx, tty_rx + p, tty_off - p);
					tty_off -= p;
				}
			}
		}

		if (!done && idx_cmd >= 0 && (pfds[idx_cmd].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(cmd_fd, cmd_rx + cmd_off, 70000 - cmd_off);
			if (n <= 0) {
				done = 1;
			} else {
				cmd_off += (size_t)n;
				size_t p = 0;
				while (p + 4 <= cmd_off) {
					uint8_t t = cmd_rx[p];
					uint16_t l = (uint16_t)(cmd_rx[p + 2] | (cmd_rx[p + 3] << 8));
					if (p + 4 + l > cmd_off) break;
					const uint8_t *pl = cmd_rx + p + 4;
					if (t == CMD_DATA && l > 0) {
						send_frame(cfd, TTY_DATA, pl, l);
					} else if (t == CMD_STDERR && l > 0) {
						send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, pl, l);
					} else if (t == CMD_STDIN) {
						cmd_stdin_requested = 1;
					} else if (t == CMD_ERROR) {
						send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, prog, (uint16_t)strlen(prog));
						send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, ": ", 2);
						if (l > 0) send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, pl, l);
						send_frame(cfd, use_pipes ? TTY_STDERR : TTY_DATA, "\n", 1);
						exit_kind = 0;
						exit_code = 127;
						done = 1;
						break;
					} else if (t == CMD_EXIT && l >= 2) {
						exit_kind = pl[0] ? 1 : 0;
						if (exit_kind && l > 2) {
							exit_code = (uint8_t)parse_signal_name(pl + 2, l - 2);
						} else {
							exit_code = pl[1];
						}
						done = 1;
						break;
					}
					p += 4 + l;
				}
				if (p > 0) {
					memmove(cmd_rx, cmd_rx + p, cmd_off - p);
					cmd_off -= p;
				}
			}
		}

		if (!done && cmd_stdin_requested) {
			if (stdin_off < stdin_len) {
				size_t avail = stdin_len - stdin_off;
				uint16_t chunk = (uint16_t)(avail > 65532 ? 65532 : avail);
				send_frame(cmd_fd, CMD_DATA, stdin_buf + stdin_off, chunk);
				stdin_off += chunk;
				if (stdin_off == stdin_len) {
					stdin_off = 0;
					stdin_len = 0;
				}
				cmd_stdin_requested = 0;
			} else if (stdin_eof) {
				send_frame(cmd_fd, CMD_EOF, NULL, 0);
				cmd_stdin_requested = 0;
			}
		}
	}

	free(stdin_buf);
	free(cmd_rx);
	free(tty_rx);
	close(cmd_fd);
	send_tty_exit(cfd, exit_kind, exit_code);
	shutdown(cfd, SHUT_WR);
	close(cfd);
}

static int shm_build_path(const uint8_t *name, size_t nlen, char *out, size_t cap) {
	if (nlen == 0 || nlen > 200 || nlen + 10 > cap) return -EINVAL;
	if (nlen == 1 && name[0] == '.') return -EINVAL;
	if (nlen == 2 && name[0] == '.' && name[1] == '.') return -EINVAL;
	for (size_t i = 0; i < nlen; i++) {
		if (name[i] == '/' || name[i] == '\0') return -EINVAL;
	}
	memcpy(out, "/dev/shm/", 9);
	memcpy(out + 9, name, nlen);
	out[9 + nlen] = '\0';
	return 0;
}

static void put_u32_le(uint8_t *b, uint32_t v) {
	b[0] = (uint8_t)(v & 0xff);
	b[1] = (uint8_t)((v >> 8) & 0xff);
	b[2] = (uint8_t)((v >> 16) & 0xff);
	b[3] = (uint8_t)((v >> 24) & 0xff);
}

static void put_u64_le(uint8_t *b, uint64_t v) {
	put_u32_le(b, (uint32_t)(v & 0xffffffffu));
	put_u32_le(b + 4, (uint32_t)(v >> 32));
}

static void handle_shm_op(int cfd, uint8_t ftype, uint16_t flen) {
	uint8_t *payload = flen > 0 ? (uint8_t *)malloc(flen + 1) : NULL;
	if (flen > 0 && (!payload || read_all(cfd, payload, flen) != 0)) {
		free(payload);
		close(cfd);
		return;
	}
	char path[256];
	uint8_t status_buf[13];
	if (ftype == CMD_SHM_READ) {
		int prc = shm_build_path(payload, flen, path, sizeof(path));
		free(payload);
		if (prc != 0) {
			put_u32_le(status_buf, (uint32_t)prc);
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		int fd = open(path, O_RDONLY | O_CLOEXEC);
		if (fd < 0) {
			put_u32_le(status_buf, (uint32_t)(-errno));
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		struct stat st;
		if (fstat(fd, &st) != 0) {
			int err = errno;
			close(fd);
			put_u32_le(status_buf, (uint32_t)(-err));
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		if (S_ISDIR(st.st_mode)) {
			close(fd);
			put_u32_le(status_buf, (uint32_t)(-EISDIR));
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		uint64_t fsize = st.st_size > 0 ? (uint64_t)st.st_size : 0;
		put_u32_le(status_buf, 0);
		put_u64_le(status_buf + 4, fsize);
		write_all(cfd, status_buf, 12);
		uint8_t *buf = (uint8_t *)malloc(65536);
		if (buf) {
			for (;;) {
				ssize_t n = read(fd, buf, 65536);
				if (n < 0 && errno == EINTR) continue;
				if (n <= 0) break;
				if (write_all(cfd, buf, (size_t)n) != 0) break;
			}
			free(buf);
		}
		close(fd);
	} else if (ftype == CMD_SHM_WRITE) {
		if (flen < 9) {
			free(payload);
			put_u32_le(status_buf, (uint32_t)(-EINVAL));
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		uint16_t mode = (uint16_t)(payload[0] | (payload[1] << 8));
		uint16_t flags = (uint16_t)(payload[2] | (payload[3] << 8));
		uint32_t data_len = (uint32_t)payload[4] | ((uint32_t)payload[5] << 8) |
			((uint32_t)payload[6] << 16) | ((uint32_t)payload[7] << 24);
		int prc = shm_build_path(payload + 8, (size_t)flen - 8, path, sizeof(path));
		free(payload);
		if (prc != 0) {
			put_u32_le(status_buf, (uint32_t)prc);
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		int oflags = O_WRONLY | O_CREAT | ((flags & 1) ? O_EXCL : O_TRUNC);
		mode_t create_mode = mode ? (mode_t)mode : (mode_t)0666;
		int fd = open(path, oflags | O_CLOEXEC, create_mode);
		if (fd < 0) {
			put_u32_le(status_buf, (uint32_t)(-errno));
			write_all(cfd, status_buf, 4);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		if (mode != 0) fchmod(fd, (mode_t)mode);
		uint32_t remaining = data_len;
		int werr = 0;
		uint8_t *buf = remaining > 0 ? (uint8_t *)malloc(65536) : NULL;
		if (remaining > 0 && !buf) {
			werr = ENOMEM;
		} else {
			while (remaining > 0) {
				size_t chunk = remaining > 65536 ? 65536 : remaining;
				if (read_all(cfd, buf, chunk) != 0) {
					werr = EIO;
					break;
				}
				if (write_all(fd, buf, chunk) != 0) {
					werr = errno ? errno : EIO;
					break;
				}
				remaining -= (uint32_t)chunk;
			}
		}
		free(buf);
		close(fd);
		put_u32_le(status_buf, werr ? (uint32_t)(-werr) : 0);
		write_all(cfd, status_buf, 4);
	} else if (ftype == CMD_SHM_STAT) {
		int prc = shm_build_path(payload, flen, path, sizeof(path));
		free(payload);
		memset(status_buf, 0, 13);
		if (prc != 0) {
			put_u32_le(status_buf, (uint32_t)prc);
		} else {
			struct stat st;
			if (stat(path, &st) != 0) {
				put_u32_le(status_buf, (uint32_t)(-errno));
			} else {
				put_u32_le(status_buf, 0);
				int is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
				put_u64_le(status_buf + 4, is_dir ? 0 : (st.st_size > 0 ? (uint64_t)st.st_size : 0));
				status_buf[12] = (uint8_t)is_dir;
			}
		}
		write_all(cfd, status_buf, 13);
	} else if (ftype == CMD_SHM_UNLINK) {
		int prc = shm_build_path(payload, flen, path, sizeof(path));
		free(payload);
		if (prc != 0) {
			put_u32_le(status_buf, (uint32_t)prc);
		} else if (unlink(path) != 0) {
			put_u32_le(status_buf, (uint32_t)(-errno));
		} else {
			put_u32_le(status_buf, 0);
		}
		write_all(cfd, status_buf, 4);
	} else {
		free(payload);
	}
	shutdown(cfd, SHUT_WR);
	close(cfd);
}

static void dispatch_client(int cfd);

static void handle_client_ex(int cfd, int inline_lfd) {
	uint8_t hdr[4];
	if (read_all(cfd, hdr, 4) != 0) {
		fprintf(stderr, "wasys-agent: read_all hdr failed errno=%d\n", errno);
		close(cfd);
		return;
	}
	uint8_t ftype = hdr[0];
	uint16_t flen = (uint16_t)(hdr[2] | (hdr[3] << 8));
	if (ftype == CMD_SHM_READ || ftype == CMD_SHM_WRITE ||
	    ftype == CMD_SHM_STAT || ftype == CMD_SHM_UNLINK) {
		handle_shm_op(cfd, ftype, flen);
		return;
	}
	if (ftype != TTY_OPEN || flen < 10) {
		send_error(cfd, "expected OPEN frame");
		close(cfd);
		return;
	}
	uint8_t *payload = (uint8_t *)malloc(flen + 1);
	if (!payload || read_all(cfd, payload, flen) != 0) {
		fprintf(stderr, "wasys-agent: read_all payload failed errno=%d\n", errno);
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
	char user[128] = "";
	int use_pipes = 0;
	uint16_t connect_port = 0;
	char detach_id[65] = "";
	uint32_t detach_timeout_ms = 60000;
	char attach_id[65] = "";
	int want_replay = 0;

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
		} else if (tag == TTY_OPT_DETACH && tlen >= 5 && tlen - 4 < sizeof(detach_id)) {
			uint32_t tm = 0;
			memcpy(&tm, payload + pos, 4);
			detach_timeout_ms = tm > 0 ? tm : 60000;
			memcpy(detach_id, payload + pos + 4, tlen - 4);
			detach_id[tlen - 4] = 0;
		} else if (tag == TTY_OPT_ATTACH && tlen >= 1 && tlen < sizeof(attach_id)) {
			memcpy(attach_id, payload + pos, tlen);
			attach_id[tlen] = 0;
		} else if (tag == TTY_OPT_REPLAY) {
			want_replay = 1;
		} else if (tag == TTY_OPT_USER && tlen < sizeof(user)) {
			memcpy(user, payload + pos, tlen);
			user[tlen] = 0;
		}
		pos += tlen;
	}
	free(payload);

	if (attach_id[0] != '\0') {
		for (int i = 0; i < argc; i++) free(argv_buf[i]);
		for (int i = 0; i < envc; i++) free(env_buf[i]);
		pthread_mutex_lock(&detach_lock);
		struct detach_session *found = NULL;
		for (int i = 0; i < MAX_DETACH_SESSIONS; i++) {
			if (detach_sessions[i].in_use && strcmp(detach_sessions[i].id, attach_id) == 0) {
				found = &detach_sessions[i];
				break;
			}
		}
		if (!found) {
			pthread_mutex_unlock(&detach_lock);
			send_error(cfd, "ENOENT: no such session");
			shutdown(cfd, SHUT_WR);
			close(cfd);
			return;
		}
		if (found->cfd >= 0) {
			shutdown(found->cfd, SHUT_RDWR);
			close(found->cfd);
			found->cfd = -1;
		}
		if (found->pty_master >= 0) {
			struct winsize ws = {rows, cols, 0, 0};
			ioctl(found->pty_master, TIOCSWINSZ, &ws);
		}
		uint32_t rbytes = want_replay ? (uint32_t)found->replay_len : 0;
		send_tty_opened_attach(cfd, found->pid, found->pts, rbytes);
		if (want_replay && found->replay_len > 0) {
			replay_send(cfd, found);
		}
		if (found->exited) {
			send_tty_exit(cfd, found->exit_kind, found->exit_code);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			if (found->wake_pipe[0] >= 0) close(found->wake_pipe[0]);
			if (found->wake_pipe[1] >= 0) close(found->wake_pipe[1]);
			found->in_use = 0;
		} else {
			found->cfd = cfd;
			uint8_t b = 1;
			if (found->wake_pipe[1] >= 0) write(found->wake_pipe[1], &b, 1);
		}
		pthread_mutex_unlock(&detach_lock);
		return;
	}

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

	char inproc_prog[256];
	int inproc_kind = detect_inproc_cmd(argv_buf[0], inproc_prog, sizeof(inproc_prog));
	if (inproc_kind == 1 && !(argc >= 2 && strcmp(argv_buf[1], "vsock") == 0)) {
		handle_inproc_kwbox(cfd, argc, argv_buf, envc, env_buf, cwd, term, rows, cols, use_pipes);
		for (int i = 0; i < argc; i++) free(argv_buf[i]);
		for (int i = 0; i < envc; i++) free(env_buf[i]);
		return;
	}
	if (inproc_kind == 2) {
		handle_inproc_kwcmd(cfd, inproc_prog, argc, argv_buf, envc, env_buf, cwd, term, rows, cols, use_pipes);
		for (int i = 0; i < argc; i++) free(argv_buf[i]);
		for (int i = 0; i < envc; i++) free(env_buf[i]);
		return;
	}

	if (user[0] != '\0' && strcmp(user, "root") != 0 && strcmp(user, "0") != 0) {
		struct passwd *pw = getpwnam(user);
		if (!pw) {
			char emsg[256];
			snprintf(emsg, sizeof(emsg), "no user %s", user);
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
	}

	if (cwd[0] != '\0') {
		struct stat cst;
		if (stat(cwd, &cst) != 0) {
			char emsg[600];
			snprintf(emsg, sizeof(emsg), "chdir %s: %s", cwd, strerror(errno));
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
		if (!S_ISDIR(cst.st_mode)) {
			char emsg[600];
			snprintf(emsg, sizeof(emsg), "chdir %s: %s", cwd, strerror(ENOTDIR));
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
		if (access(cwd, X_OK) != 0) {
			char emsg[600];
			snprintf(emsg, sizeof(emsg), "chdir %s: %s", cwd, strerror(errno));
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
	}

	int has_slash = (strchr(argv_buf[0], '/') != NULL);
	if (has_slash) {
		struct stat est;
		if (stat(argv_buf[0], &est) != 0) {
			char emsg[600];
			snprintf(emsg, sizeof(emsg), "exec %s: %s", argv_buf[0], strerror(errno));
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
		int exec_denied = S_ISDIR(est.st_mode);
		int ecode = EACCES;
		if (!exec_denied) {
			if (geteuid() == 0) {
				if ((est.st_mode & 0111) == 0) exec_denied = 1;
			} else if (access(argv_buf[0], X_OK) != 0) {
				exec_denied = 1;
				ecode = errno;
			}
		}
		if (exec_denied) {
			char emsg[600];
			snprintf(emsg, sizeof(emsg), "exec %s: %s", argv_buf[0], strerror(ecode));
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
	}

	int in_pipe[2] = {-1, -1};
	int out_pipe[2] = {-1, -1};
	int err_pipe[2] = {-1, -1};
	int pty_master = -1;
	int pty_slave = -1;

	if (use_pipes) {
		if (pipe2(in_pipe, O_CLOEXEC) != 0 || pipe2(out_pipe, O_CLOEXEC) != 0 ||
		    pipe2(err_pipe, O_CLOEXEC) != 0) {
			if (in_pipe[0] >= 0) { close(in_pipe[0]); close(in_pipe[1]); }
			if (out_pipe[0] >= 0) { close(out_pipe[0]); close(out_pipe[1]); }
			if (err_pipe[0] >= 0) { close(err_pipe[0]); close(err_pipe[1]); }
			send_error(cfd, "pipe failed");
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
#ifdef F_SETPIPE_SZ
		fcntl(in_pipe[1], F_SETPIPE_SZ, 1024 * 1024);
		fcntl(out_pipe[0], F_SETPIPE_SZ, 1024 * 1024);
		fcntl(err_pipe[0], F_SETPIPE_SZ, 1024 * 1024);
#endif
	} else {
		struct winsize ws = {rows, cols, 0, 0};
		if (openpty_cloexec(&pty_master, &pty_slave, &ws) != 0) {
			send_error(cfd, "openpty failed");
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
	}

	pid_t pid = -1;
	int zygote_fd = -1;
	uint8_t zygote_resp_buf[sizeof(struct wfzg_resp)];
	size_t zygote_resp_off = 0;

	char *child_env[80];
	int cenvc = 0;
	child_env[cenvc++] = "PATH=/run/kw/bin:/bin:/usr/bin:/sbin:/usr/sbin";
	child_env[cenvc++] = "HOME=/root";
	child_env[cenvc++] = "TMPDIR=/tmp";
	child_env[cenvc++] = "XDG_RUNTIME_DIR=/run";
	char term_env[140];
	if (!use_pipes) {
		snprintf(term_env, sizeof(term_env), "TERM=%s", term);
		child_env[cenvc++] = term_env;
	}
	char block_cache_env[512];
	int has_block_cache_override = 0;
	for (int i = 0; i < envc; i++) {
		if (strncmp(env_buf[i], "WAFEX_PERSISTENT_BLOCK_CACHE_DIR=", 33) == 0) {
			has_block_cache_override = 1;
			break;
		}
	}
	if (!has_block_cache_override && cenvc < 79) {
		const char *bcache_dir = getenv("WAFEX_PERSISTENT_BLOCK_CACHE_DIR");
		if (bcache_dir && bcache_dir[0]) {
			int bn = snprintf(block_cache_env, sizeof(block_cache_env), "WAFEX_PERSISTENT_BLOCK_CACHE_DIR=%s", bcache_dir);
			if (bn > 0 && (size_t)bn < sizeof(block_cache_env)) {
				child_env[cenvc++] = block_cache_env;
			}
		}
	}
	for (int i = 0; i < envc && cenvc < 79; i++) {
		child_env[cenvc++] = env_buf[i];
	}
	child_env[cenvc] = NULL;

	if (use_pipes && detach_id[0] == '\0') {
		const char *zsock = getenv("WAFEX_ZYGOTE_SOCKET");
		if (zsock && zsock[0]) {
			zygote_fd = wfzg_try_send(zsock, cwd, argc, argv_buf, child_env,
			                          in_pipe[0], out_pipe[1], err_pipe[1]);
			if (zygote_fd < 0 && !g_zygote_boot_done && g_zygote_pid > 0) {
				// Avoid spawning a second cold /FEX while the just-launched zygote is
				// still initializing its listening socket.
				uint64_t deadline_ms = monotonic_ms() + 1000;
				while (zygote_fd < 0 && kill(g_zygote_pid, 0) == 0 && monotonic_ms() < deadline_ms) {
					usleep(2000);
					zygote_fd = wfzg_try_send(zsock, cwd, argc, argv_buf, child_env,
					                          in_pipe[0], out_pipe[1], err_pipe[1]);
				}
				g_zygote_boot_done = 1;
			} else if (zygote_fd >= 0) {
				g_zygote_boot_done = 1;
			}
			if (zygote_fd >= 0) {
				int zfl = fcntl(zygote_fd, F_GETFL, 0);
				if (zfl >= 0) fcntl(zygote_fd, F_SETFL, zfl | O_NONBLOCK);
			}
		}
	}

	int sp_rc = 0;
	if (zygote_fd < 0) {
		posix_spawn_file_actions_t fa;
		posix_spawnattr_t attr;
		posix_spawn_file_actions_init(&fa);
		posix_spawnattr_init(&attr);

		if (cwd[0]) {
			posix_spawn_file_actions_addchdir_np(&fa, cwd);
		}
		if (use_pipes) {
			posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP);
			posix_spawnattr_setpgroup(&attr, 0);
			posix_spawn_file_actions_adddup2(&fa, in_pipe[0], STDIN_FILENO);
			posix_spawn_file_actions_adddup2(&fa, out_pipe[1], STDOUT_FILENO);
			posix_spawn_file_actions_adddup2(&fa, err_pipe[1], STDERR_FILENO);
			/* Original pipe ends close on exec; 0..2 are reserved at startup. */
		} else {
			char slave_name[64] = "";
			int ptn = -1;
			if (ioctl(pty_master, TIOCGPTN, &ptn) == 0 && ptn >= 0) {
				snprintf(slave_name, sizeof(slave_name), "/dev/pts/%d", ptn);
			} else if (ptsname_r(pty_master, slave_name, sizeof(slave_name)) != 0) {
				slave_name[0] = '\0';
			}
			posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID);
			if (slave_name[0]) {
				posix_spawn_file_actions_addopen(&fa, STDIN_FILENO, slave_name, O_RDWR, 0);
				posix_spawn_file_actions_adddup2(&fa, STDIN_FILENO, STDOUT_FILENO);
				posix_spawn_file_actions_adddup2(&fa, STDIN_FILENO, STDERR_FILENO);
			} else {
				posix_spawn_file_actions_adddup2(&fa, pty_slave, STDIN_FILENO);
				posix_spawn_file_actions_adddup2(&fa, pty_slave, STDOUT_FILENO);
				posix_spawn_file_actions_adddup2(&fa, pty_slave, STDERR_FILENO);
			}
			if (pty_slave > 2) posix_spawn_file_actions_addclose(&fa, pty_slave);
			posix_spawn_file_actions_addclose(&fa, pty_master);
		}
		posix_spawn_file_actions_addclose(&fa, cfd);

		for (int attempt = 0; attempt < 20; attempt++) {
			pthread_mutex_lock(&spawn_lock);
			sp_rc = has_slash
				? posix_spawn(&pid, argv_buf[0], &fa, &attr, argv_buf, child_env)
				: posix_spawnp(&pid, argv_buf[0], &fa, &attr, argv_buf, child_env);
			pthread_mutex_unlock(&spawn_lock);
			if (sp_rc == 0 && pid > 0) break;
			if (sp_rc != EAGAIN && sp_rc != EOPNOTSUPP) break;
			usleep(attempt < 4 ? 5000 : (attempt < 10 ? 10000 : 20000));
		}
		posix_spawn_file_actions_destroy(&fa);
		posix_spawnattr_destroy(&attr);
		if (sp_rc != 0 || pid <= 0) {
			char emsg[256];
			snprintf(emsg, sizeof(emsg), "exec %s: %s", argv_buf[0], strerror(sp_rc ? sp_rc : errno));
			send_error(cfd, emsg);
			shutdown(cfd, SHUT_WR);
			if (use_pipes) {
				close(in_pipe[0]); close(in_pipe[1]);
				close(out_pipe[0]); close(out_pipe[1]);
				close(err_pipe[0]); close(err_pipe[1]);
			} else {
				close(pty_master);
				close(pty_slave);
			}
			close(cfd);
			for (int i = 0; i < argc; i++) free(argv_buf[i]);
			for (int i = 0; i < envc; i++) free(env_buf[i]);
			return;
		}
	}

	if (use_pipes) {
		close(in_pipe[0]);
		close(out_pipe[1]);
		close(err_pipe[1]);
		int ofl = fcntl(out_pipe[0], F_GETFL, 0);
		if (ofl >= 0) fcntl(out_pipe[0], F_SETFL, ofl | O_NONBLOCK);
		int efl = fcntl(err_pipe[0], F_GETFL, 0);
		if (efl >= 0) fcntl(err_pipe[0], F_SETFL, efl | O_NONBLOCK);
	} else {
		close(pty_slave);
	}

	uint32_t pts_num = 0xffffffffU;
	if (!use_pipes) {
		int ptn = -1;
		if (ioctl(pty_master, TIOCGPTN, &ptn) == 0 && ptn >= 0) {
			pts_num = (uint32_t)ptn;
		}
	}

	struct detach_session *dsess = NULL;
	if (!use_pipes && detach_id[0] != '\0') {
		pthread_mutex_lock(&detach_lock);
		for (int i = 0; i < MAX_DETACH_SESSIONS; i++) {
			if (!detach_sessions[i].in_use) {
				dsess = &detach_sessions[i];
				memset(dsess, 0, sizeof(*dsess));
				dsess->in_use = 1;
				snprintf(dsess->id, sizeof(dsess->id), "%s", detach_id);
				dsess->pid = pid;
				dsess->pts = pts_num;
				dsess->pty_master = pty_master;
				dsess->cfd = cfd;
				dsess->detach_timeout_ms = detach_timeout_ms;
				dsess->wake_pipe[0] = -1;
				dsess->wake_pipe[1] = -1;
				if (pipe2(dsess->wake_pipe, O_NONBLOCK | O_CLOEXEC) != 0) {
					dsess->in_use = 0;
					dsess = NULL;
				}
				break;
			}
		}
		pthread_mutex_unlock(&detach_lock);
	}

	uint8_t opened[14];
	memset(opened, 0, sizeof(opened));
	opened[0] = 1; // version = 1
	opened[2] = TTY_FEATURES_ALL;
	uint32_t upid = pid > 0 ? (uint32_t)pid : 0U;
	opened[6] = (uint8_t)(upid & 0xff);
	opened[7] = (uint8_t)((upid >> 8) & 0xff);
	opened[8] = (uint8_t)((upid >> 16) & 0xff);
	opened[9] = (uint8_t)((upid >> 24) & 0xff);
	memcpy(opened + 10, &pts_num, 4);
	if (send_frame(cfd, TTY_OPENED, opened, sizeof(opened)) != 0) {
		if (dsess) {
			pthread_mutex_lock(&detach_lock);
			if (dsess->wake_pipe[0] >= 0) close(dsess->wake_pipe[0]);
			if (dsess->wake_pipe[1] >= 0) close(dsess->wake_pipe[1]);
			dsess->in_use = 0;
			pthread_mutex_unlock(&detach_lock);
		}
		if (zygote_fd >= 0) close(zygote_fd);
		close(cfd);
		return;
	}

	int fd_out = use_pipes ? out_pipe[0] : pty_master;
	int fd_err = use_pipes ? err_pipe[0] : -1;
	int fd_in = use_pipes ? in_pipe[1] : pty_master;
	if (use_pipes && fd_in >= 0) {
		int fl = fcntl(fd_in, F_GETFL, 0);
		if (fl >= 0) fcntl(fd_in, F_SETFL, fl | O_NONBLOCK);
	}
	int cur_cfd = cfd;
	uint64_t detached_at_ms = 0;

	const size_t FRAME_MAX = 65531;
	const size_t RX_CAP = 524288;
	uint8_t *io_frame = (uint8_t *)malloc(4 + FRAME_MAX);
	uint8_t *rxbuf = (uint8_t *)malloc(RX_CAP);
	size_t rxoff = 0;
	size_t stdin_pending_off = 0;
	int stdin_blocked = 0;
	int sock_eof = 0;
	int status = 0;
	int child_done = 0;
	int pg_killed = 0;
	if (!io_frame || !rxbuf) {
		free(io_frame);
		free(rxbuf);
		send_error(cfd, "oom");
		shutdown(cfd, SHUT_WR);
		close(cfd);
		if (use_pipes) {
			if (fd_in >= 0) close(fd_in);
			if (fd_out >= 0) close(fd_out);
			if (fd_err >= 0) close(fd_err);
		} else if (fd_out >= 0) {
			close(fd_out);
		}
		for (int i = 0; i < argc; i++) free(argv_buf[i]);
		for (int i = 0; i < envc; i++) free(env_buf[i]);
		return;
	}

	while (fd_out >= 0 || fd_err >= 0) {
		struct pollfd pfds[7];
		int nfds = 0;
		int idx_sock = -1, idx_out = -1, idx_err = -1, idx_wake = -1, idx_in = -1, idx_zygote = -1, idx_lfd = -1;
		if (cur_cfd >= 0 && !sock_eof && rxoff < RX_CAP && !stdin_blocked) {
			idx_sock = nfds;
			pfds[nfds].fd = cur_cfd;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		if (use_pipes && stdin_blocked && fd_in >= 0) {
			idx_in = nfds;
			pfds[nfds].fd = fd_in;
			pfds[nfds].events = POLLOUT;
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
		if (dsess && dsess->wake_pipe[0] >= 0) {
			idx_wake = nfds;
			pfds[nfds].fd = dsess->wake_pipe[0];
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		if (zygote_fd >= 0) {
			idx_zygote = nfds;
			pfds[nfds].fd = zygote_fd;
			pfds[nfds].events = POLLIN | POLLHUP | POLLERR;
			nfds++;
		}
		if (inline_lfd >= 0) {
			idx_lfd = nfds;
			pfds[nfds].fd = inline_lfd;
			pfds[nfds].events = POLLIN;
			nfds++;
		}
		int pr = poll(pfds, nfds, 50);
		if (pr < 0 && errno == EINTR) continue;

		if (idx_lfd >= 0 && (pfds[idx_lfd].revents & POLLIN)) {
			int nfd = accept4(inline_lfd, NULL, NULL, SOCK_CLOEXEC);
			if (nfd >= 0) dispatch_client(nfd);
		}

		if (idx_wake >= 0 && (pfds[idx_wake].revents & POLLIN)) {
			uint8_t wbuf[32];
			while (read(dsess->wake_pipe[0], wbuf, sizeof(wbuf)) > 0) {}
			pthread_mutex_lock(&detach_lock);
			cur_cfd = dsess->cfd;
			pthread_mutex_unlock(&detach_lock);
			rxoff = 0;
			sock_eof = 0;
			detached_at_ms = 0;
		}

		if (idx_out >= 0 && (pfds[idx_out].revents & (POLLIN | POLLHUP | POLLERR))) {
			int max_reads = use_pipes ? 16 : 1;
			for (int ri = 0; ri < max_reads && fd_out >= 0; ri++) {
				ssize_t n = read(fd_out, io_frame + 4, FRAME_MAX);
				if (n > 0) {
					if (dsess) {
						pthread_mutex_lock(&detach_lock);
						replay_append(dsess, io_frame + 4, (size_t)n);
						cur_cfd = dsess->cfd;
						pthread_mutex_unlock(&detach_lock);
					}
					if (cur_cfd >= 0) {
						io_frame[0] = TTY_DATA;
						io_frame[1] = 0;
						io_frame[2] = (uint8_t)(n & 0xff);
						io_frame[3] = (uint8_t)((n >> 8) & 0xff);
						write_all(cur_cfd, io_frame, 4 + (size_t)n);
					}
					if ((size_t)n < FRAME_MAX) break;
				} else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
					break;
				} else if (n < 0 && errno == EINTR) {
					continue;
				} else {
					close(fd_out);
					fd_out = -1;
					if (!use_pipes) fd_in = -1;
					break;
				}
			}
		}
		if (idx_err >= 0 && (pfds[idx_err].revents & (POLLIN | POLLHUP | POLLERR))) {
			int max_reads = use_pipes ? 16 : 1;
			for (int ri = 0; ri < max_reads && fd_err >= 0; ri++) {
				ssize_t n = read(fd_err, io_frame + 4, FRAME_MAX);
				if (n > 0) {
					if (cur_cfd >= 0) {
						io_frame[0] = TTY_STDERR;
						io_frame[1] = 0;
						io_frame[2] = (uint8_t)(n & 0xff);
						io_frame[3] = (uint8_t)((n >> 8) & 0xff);
						write_all(cur_cfd, io_frame, 4 + (size_t)n);
					}
					if ((size_t)n < FRAME_MAX) break;
				} else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
					break;
				} else if (n < 0 && errno == EINTR) {
					continue;
				} else {
					close(fd_err);
					fd_err = -1;
					break;
				}
			}
		}
		if (idx_sock >= 0 && (pfds[idx_sock].revents & (POLLIN | POLLHUP | POLLERR))) {
			int max_sreads = use_pipes ? 16 : 1;
			for (int ri = 0; ri < max_sreads && rxoff < RX_CAP; ri++) {
				ssize_t n = (ri == 0)
					? read(cur_cfd, rxbuf + rxoff, RX_CAP - rxoff)
					: recv(cur_cfd, rxbuf + rxoff, RX_CAP - rxoff, MSG_DONTWAIT);
				if (n > 0) {
					rxoff += (size_t)n;
					continue;
				}
				if (n < 0 && errno == EINTR) continue;
				if (ri > 0 && n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
				if (dsess) {
					pthread_mutex_lock(&detach_lock);
					if (dsess->cfd == cur_cfd) {
						close(cur_cfd);
						dsess->cfd = -1;
					}
					cur_cfd = dsess->cfd;
					pthread_mutex_unlock(&detach_lock);
					if (cur_cfd < 0) {
						detached_at_ms = monotonic_ms();
						sock_eof = 0;
						rxoff = 0;
						stdin_pending_off = 0;
						stdin_blocked = 0;
					}
				} else {
					sock_eof = 1;
					if (use_pipes && fd_in >= 0 && rxoff == 0) {
						close(fd_in);
						fd_in = -1;
					} else if (!use_pipes && fd_out >= 0) {
						close(fd_out);
						fd_out = -1;
						fd_in = -1;
					}
					if (!child_done) {
						pg_killed = 1;
						if (pid > 0 && kill(-pid, SIGHUP) != 0 && errno == ESRCH) {
							if (pid > 0) kill(pid, SIGHUP);
						}
					}
				}
				break;
			}
		}
		if (rxoff > 0 && (!stdin_blocked || (idx_in >= 0 && (pfds[idx_in].revents & (POLLOUT | POLLERR | POLLHUP))))) {
			stdin_blocked = 0;
			size_t p = 0;
			while (p + 4 <= rxoff) {
				uint8_t t = rxbuf[p];
				uint16_t l = (uint16_t)(rxbuf[p + 2] | (rxbuf[p + 3] << 8));
				if (p + 4 + l > rxoff) break;
				const uint8_t *pl = rxbuf + p + 4;
				if (t == TTY_DATA && l > 0 && fd_in >= 0) {
					if (use_pipes) {
						while (stdin_pending_off < l) {
							ssize_t wn = write(fd_in, pl + stdin_pending_off, l - stdin_pending_off);
							if (wn < 0) {
								if (errno == EINTR) continue;
								if (errno == EAGAIN || errno == EWOULDBLOCK) {
									stdin_blocked = 1;
									break;
								}
								close(fd_in);
								fd_in = -1;
								stdin_pending_off = 0;
								break;
							}
							if (wn == 0) break;
							stdin_pending_off += (size_t)wn;
						}
						if (stdin_blocked) break;
						stdin_pending_off = 0;
					} else {
						write_all(fd_in, pl, l);
					}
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
					int sig = parse_signal_name(pl, l);
					if (pid > 0 && kill(-pid, sig) != 0 && errno == ESRCH) {
						kill(pid, sig);
					}
				}
				p += 4 + l;
			}
			if (p > 0) {
				memmove(rxbuf, rxbuf + p, rxoff - p);
				rxoff -= p;
			}
			if (sock_eof && use_pipes && fd_in >= 0 && rxoff == 0) {
				close(fd_in);
				fd_in = -1;
			}
		}
		if (dsess && cur_cfd < 0 && detached_at_ms > 0) {
			uint64_t now = monotonic_ms();
			if (now >= detached_at_ms && now - detached_at_ms >= dsess->detach_timeout_ms) {
				if (pid > 0) kill(pid, SIGHUP);
				break;
			}
		}
		if (idx_zygote >= 0 && (pfds[idx_zygote].revents & (POLLIN | POLLHUP | POLLERR))) {
			while (zygote_resp_off < sizeof(zygote_resp_buf)) {
				ssize_t zn = recv(zygote_fd, zygote_resp_buf + zygote_resp_off, sizeof(zygote_resp_buf) - zygote_resp_off, 0);
				if (zn > 0) {
					zygote_resp_off += (size_t)zn;
				} else if (zn < 0 && errno == EINTR) {
					continue;
				} else if (zn < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
					break;
				} else {
					close(zygote_fd);
					zygote_fd = -1;
					status = (1 << 8);
					child_done = 1;
					break;
				}
			}
			if (zygote_fd >= 0 && zygote_resp_off == sizeof(zygote_resp_buf)) {
				struct wfzg_resp zresp;
				memcpy(&zresp, zygote_resp_buf, sizeof(zresp));
				status = wfzg_status_from_resp(&zresp);
				close(zygote_fd);
				zygote_fd = -1;
				child_done = 1;
			}
		}
		if (!child_done && pid > 0) {
			pid_t w = waitpid(pid, &status, WNOHANG);
			if (w == pid) child_done = 1;
		}
		if (use_pipes && pid <= 0 && child_done && zygote_fd < 0) {
			/* Zygote RPC completed (or server closed the socket). Drain any
			 * buffered stdout/stderr non-blockingly and break so a lingering
			 * writer fd in the server process can never hang handle_client(). */
			if (fd_out >= 0) {
				for (;;) {
					ssize_t dn = read(fd_out, io_frame + 4, FRAME_MAX);
					if (dn > 0) {
						if (cur_cfd >= 0) {
							io_frame[0] = TTY_DATA;
							io_frame[1] = 0;
							io_frame[2] = (uint8_t)(dn & 0xff);
							io_frame[3] = (uint8_t)((dn >> 8) & 0xff);
							write_all(cur_cfd, io_frame, 4 + (size_t)dn);
						}
					} else if (dn < 0 && errno == EINTR) {
						continue;
					} else {
						break;
					}
				}
				close(fd_out);
				fd_out = -1;
			}
			if (fd_err >= 0) {
				for (;;) {
					ssize_t dn = read(fd_err, io_frame + 4, FRAME_MAX);
					if (dn > 0) {
						if (cur_cfd >= 0) {
							io_frame[0] = TTY_STDERR;
							io_frame[1] = 0;
							io_frame[2] = (uint8_t)(dn & 0xff);
							io_frame[3] = (uint8_t)((dn >> 8) & 0xff);
							write_all(cur_cfd, io_frame, 4 + (size_t)dn);
						}
					} else if (dn < 0 && errno == EINTR) {
						continue;
					} else {
						break;
					}
				}
				close(fd_err);
				fd_err = -1;
			}
			break;
		}
		if (!use_pipes && child_done && fd_out >= 0) {
			size_t drained = 0;
			while (drained < 65536) {
				struct pollfd dp = { .fd = fd_out, .events = POLLIN };
				if (poll(&dp, 1, 0) <= 0 || !(dp.revents & POLLIN)) break;
				uint8_t dbuf[4096];
				ssize_t dn = read(fd_out, dbuf, sizeof(dbuf));
				if (dn <= 0) break;
				if (dsess) {
					pthread_mutex_lock(&detach_lock);
					replay_append(dsess, dbuf, (size_t)dn);
					cur_cfd = dsess->cfd;
					pthread_mutex_unlock(&detach_lock);
				}
				if (cur_cfd >= 0) {
					send_frame(cur_cfd, TTY_DATA, dbuf, (uint16_t)dn);
				}
				drained += (size_t)dn;
			}
			close(fd_out);
			fd_out = -1;
			fd_in = -1;
			if (pid > 0) kill(-pid, SIGHUP);
		}
	}

	if (!child_done) {
		if (zygote_fd >= 0) {
			while (zygote_resp_off < sizeof(zygote_resp_buf)) {
				ssize_t zn = recv(zygote_fd, zygote_resp_buf + zygote_resp_off, sizeof(zygote_resp_buf) - zygote_resp_off, 0);
				if (zn > 0) {
					zygote_resp_off += (size_t)zn;
				} else if (zn < 0 && errno == EINTR) {
					continue;
				} else if (zn < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
					struct pollfd zpf = { zygote_fd, POLLIN | POLLHUP | POLLERR, 0 };
					poll(&zpf, 1, 100);
					continue;
				} else {
					status = (1 << 8);
					break;
				}
			}
			if (zygote_resp_off == sizeof(zygote_resp_buf)) {
				struct wfzg_resp zresp;
				memcpy(&zresp, zygote_resp_buf, sizeof(zresp));
				status = wfzg_status_from_resp(&zresp);
			}
			close(zygote_fd);
			zygote_fd = -1;
			child_done = 1;
		} else if (pid > 0) {
			waitpid(pid, &status, 0);
		}
	}
	if (pid > 0) {
		if (use_pipes) {
			while (waitpid(-pid, NULL, pg_killed ? 0 : WNOHANG) > 0 || (pg_killed && errno == EINTR)) {}
		} else {
			while (waitpid(-pid, NULL, WNOHANG) > 0) {}
		}
	}
	uint8_t ex[3] = {0, 0, 0};
	if (WIFEXITED(status)) {
		ex[0] = 0;
		ex[1] = (uint8_t)WEXITSTATUS(status);
	} else if (WIFSIGNALED(status)) {
		ex[0] = 1;
		ex[1] = (uint8_t)WTERMSIG(status);
	}
	if (dsess) {
		pthread_mutex_lock(&detach_lock);
		dsess->exited = 1;
		dsess->exit_kind = ex[0];
		dsess->exit_code = ex[1];
		cur_cfd = dsess->cfd;
		if (cur_cfd >= 0) {
			send_frame(cur_cfd, TTY_EXIT, ex, 3);
			shutdown(cur_cfd, SHUT_WR);
			close(cur_cfd);
			dsess->cfd = -1;
		}
		if (dsess->wake_pipe[0] >= 0) close(dsess->wake_pipe[0]);
		if (dsess->wake_pipe[1] >= 0) close(dsess->wake_pipe[1]);
		dsess->in_use = 0;
		pthread_mutex_unlock(&detach_lock);
	} else {
		send_frame(cur_cfd, TTY_EXIT, ex, 3);
		shutdown(cur_cfd, SHUT_WR);
		close(cur_cfd);
	}
	free(io_frame);
	free(rxbuf);
	for (int i = 0; i < argc; i++) free(argv_buf[i]);
	for (int i = 0; i < envc; i++) free(env_buf[i]);
}

#define WASYS_POOL_SIZE 8
#define WASYS_POOL_QUEUE_CAP 64

static int pool_q[WASYS_POOL_QUEUE_CAP];
static int pool_head = 0;
static int pool_tail = 0;
static int pool_count = 0;
static int pool_busy = 0;
static int pool_total = 0;
static pthread_mutex_t pool_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t pool_cond = PTHREAD_COND_INITIALIZER;

static void handle_client(int cfd) {
	handle_client_ex(cfd, -1);
}

static void *pool_worker(void *arg) {
	(void)arg;
	for (;;) {
		pthread_mutex_lock(&pool_lock);
		while (pool_count == 0) {
			pthread_cond_wait(&pool_cond, &pool_lock);
		}
		int cfd = pool_q[pool_head];
		pool_head = (pool_head + 1) % WASYS_POOL_QUEUE_CAP;
		pool_count--;
		pool_busy++;
		pthread_mutex_unlock(&pool_lock);

		handle_client(cfd);

		pthread_mutex_lock(&pool_lock);
		pool_busy--;
		pthread_mutex_unlock(&pool_lock);
	}
	return NULL;
}

static void *client_thread(void *arg) {
	int cfd = (int)(intptr_t)arg;
	handle_client(cfd);
	return NULL;
}

static void dispatch_client(int cfd) {
	int dispatched = 0;
	int spawn_pool = 0;
	pthread_mutex_lock(&pool_lock);
	if (pool_busy + pool_count < pool_total && pool_count < WASYS_POOL_QUEUE_CAP) {
		pool_q[pool_tail] = cfd;
		pool_tail = (pool_tail + 1) % WASYS_POOL_QUEUE_CAP;
		pool_count++;
		pthread_cond_signal(&pool_cond);
		dispatched = 1;
	} else if (pool_total < WASYS_POOL_SIZE && pool_count < WASYS_POOL_QUEUE_CAP) {
		pool_q[pool_tail] = cfd;
		pool_tail = (pool_tail + 1) % WASYS_POOL_QUEUE_CAP;
		pool_count++;
		pool_total++;
		spawn_pool = 1;
		dispatched = 1;
	}
	pthread_mutex_unlock(&pool_lock);
	if (spawn_pool) {
		pthread_t th;
		pthread_attr_t pattr;
		pthread_attr_init(&pattr);
		pthread_attr_setdetachstate(&pattr, PTHREAD_CREATE_DETACHED);
		pthread_attr_setstacksize(&pattr, 256 * 1024);
		int prc = pthread_create(&th, &pattr, pool_worker, NULL);
		pthread_attr_destroy(&pattr);
		if (prc != 0) {
			int need_fallback = 0;
			pthread_mutex_lock(&pool_lock);
			pool_total--;
			if (pool_total > 0) {
				pthread_cond_signal(&pool_cond);
			} else {
				need_fallback = 1;
				// Remove the queued cfd if no pool worker exists yet.
				if (pool_count > 0) {
					pool_tail = (pool_tail + WASYS_POOL_QUEUE_CAP - 1) % WASYS_POOL_QUEUE_CAP;
					pool_count--;
				}
			}
			pthread_mutex_unlock(&pool_lock);
			fprintf(stderr, "wasys-agent: lazy pool pthread_create failed rc=%d\n", prc);
			if (need_fallback) {
				handle_client(cfd);
			}
		}
	}
	if (!dispatched) {
		pthread_t th;
		pthread_attr_t pattr;
		pthread_attr_init(&pattr);
		pthread_attr_setdetachstate(&pattr, PTHREAD_CREATE_DETACHED);
		pthread_attr_setstacksize(&pattr, 256 * 1024);
		int prc = pthread_create(&th, &pattr, client_thread, (void *)(intptr_t)cfd);
		pthread_attr_destroy(&pattr);
		if (prc != 0) {
			fprintf(stderr, "wasys-agent: pthread_create failed rc=%d\n", prc);
			close(cfd);
		}
	}
}

static void mkdir_p(const char *path) {
	char tmp[512];
	snprintf(tmp, sizeof(tmp), "%s", path);
	size_t len = strlen(tmp);
	if (len == 0) return;
	if (tmp[len - 1] == '/') tmp[len - 1] = '\0';
	for (char *p = tmp + 1; *p; p++) {
		if (*p == '/') {
			*p = '\0';
			mkdir(tmp, 0755);
			*p = '/';
		}
	}
	mkdir(tmp, 0755);
}

static void mount_wasys_virtiofs(void) {
	int fd = open("/proc/cmdline", O_RDONLY);
	if (fd < 0) {
		return;
	}
	char cmdline[4096];
	ssize_t n = read(fd, cmdline, sizeof(cmdline) - 1);
	close(fd);
	if (n <= 0) {
		return;
	}
	cmdline[n] = '\0';
	char *key = strstr(cmdline, "wasys.mounts=");
	if (!key) {
		return;
	}
	char *list = key + 13;
	char *end = list;
	while (*end && *end != ' ' && *end != '\t' && *end != '\n' && *end != '\r') end++;
	*end = '\0';

	char *saveptr = NULL;
	for (char *tok = strtok_r(list, ",", &saveptr); tok; tok = strtok_r(NULL, ",", &saveptr)) {
		char *c1 = strchr(tok, ':');
		if (!c1) continue;
		*c1 = '\0';
		char *c2 = strchr(c1 + 1, ':');
		if (!c2) continue;
		*c2 = '\0';
		const char *tag = tok;
		const char *mpath = c1 + 1;
		const char *mode = c2 + 1;
		if (!tag[0] || !mpath[0]) continue;
		mkdir_p(mpath);
		unsigned long flags = (strcmp(mode, "ro") == 0) ? MS_RDONLY : 0;
		mount(tag, mpath, "virtiofs", flags, NULL);
	}
}
static int cmdline_has_token(const char *token) {
	int fd = open("/proc/cmdline", O_RDONLY | O_CLOEXEC);
	if (fd < 0) return 0;
	char buf[4096];
	ssize_t n = read(fd, buf, sizeof(buf) - 1);
	close(fd);
	if (n <= 0) return 0;
	buf[n] = '\0';
	size_t tlen = strlen(token);
	const char *p = buf;
	while (*p) {
		while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
		const char *start = p;
		while (*p && *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') p++;
		if ((size_t)(p - start) == tlen && memcmp(start, token, tlen) == 0) {
			return 1;
		}
	}
	return 0;
}

/*
 * Optional resident FEX zygote server (gated on WASYS_FEX_ZYGOTE=1 or kernel
 * cmdline wasys.zygote=1). When disabled or when no FEX binary is present, this
 * is a zero-cost no-op. When enabled, spawns a background server listening on
 * WAFEX_ZYGOTE_SOCKET (default /run/wafex.sock) and exports that path so
 * handle_client()'s WFZG v1 client reuses it transparently (falling back to
 * posix_spawn until the socket is ready).
 */
static void maybe_start_fex_zygote(void) {
	const char *ev = getenv("WASYS_FEX_ZYGOTE");
	int fork_mode = (ev && strcmp(ev, "fork") == 0) || cmdline_has_token("wasys.zygote=fork");
	int enabled = fork_mode || (ev && ev[0] == '1' && ev[1] == '\0') || cmdline_has_token("wasys.zygote=1");
	if (!enabled) return;

	const char *fex_bin = NULL;
	if (access("/usr/bin/FEX", X_OK) == 0) {
		fex_bin = "/usr/bin/FEX";
	} else if (access("/FEX", X_OK) == 0) {
		fex_bin = "/FEX";
	} else {
		return;
	}

	const char *sock = getenv("WAFEX_ZYGOTE_SOCKET");
	if (!sock || !sock[0]) sock = "/run/wafex.sock";
	mkdir("/run", 0755);

	char sock_env[256];
	int sn = snprintf(sock_env, sizeof(sock_env), "WAFEX_ZYGOTE_SOCKET=%s", sock);
	if (sn <= 0 || (size_t)sn >= sizeof(sock_env)) return;

	const char *prof_ev = getenv("WAFEX_ZYGOTE_PROF");
	int prof_enabled = (prof_ev && prof_ev[0] == '1' && prof_ev[1] == '\0') || cmdline_has_token("wasys.zygote_prof=1");

	char *zenv[100];
	int zenvc = 0;
	const int zenv_max = (int)(sizeof(zenv) / sizeof(zenv[0])) - 5;
	if (environ) {
		for (int i = 0; environ[i] != NULL && zenvc < zenv_max; i++) {
			if (wfzg_is_zygote_env(environ[i])) continue;
			zenv[zenvc++] = environ[i];
		}
	}
	zenv[zenvc++] = sock_env;
	zenv[zenvc++] = "WAFEX_ZYGOTE_ROLE=server";
	zenv[zenvc++] = fork_mode ? "WAFEX_ZYGOTE_INPROC=0" : "WAFEX_ZYGOTE_INPROC=1";
	if (prof_enabled) zenv[zenvc++] = "WAFEX_ZYGOTE_PROF=1";
	zenv[zenvc] = NULL;

	const char *seed_elf = "/bin/true";
	if (access(seed_elf, R_OK) != 0) {
		if (access("/bin/echo", R_OK) == 0) seed_elf = "/bin/echo";
		else if (access("/bin/sh", R_OK) == 0) seed_elf = "/bin/sh";
	}
	char *zargv[3] = { (char *)fex_bin, (char *)seed_elf, NULL };

	pid_t zpid = -1;
	pthread_mutex_lock(&spawn_lock);
	int rc = posix_spawn(&zpid, fex_bin, NULL, NULL, zargv, zenv);
	pthread_mutex_unlock(&spawn_lock);
	if (rc == 0 && zpid > 0) {
		g_zygote_pid = zpid;
		setenv("WAFEX_ZYGOTE_SOCKET", sock, 1);
	}
}

static void sigusr2_poweroff_handler(int sig) {
	(void)sig;
	sync();
	reboot(RB_POWER_OFF);
}

/* Reserve standard descriptors before starting any workers. Otherwise a pipe,
 * socket or PTY may occupy 0..2 and spawn actions can close a newly mapped
 * standard stream. */
static int ensure_standard_fds(void) {
	for (int fd = 0; fd <= 2; fd++) {
		if (fcntl(fd, F_GETFD) >= 0) continue;
		if (errno != EBADF) return -1;
		int n = open("/dev/null", O_RDWR | O_CLOEXEC);
		if (n < 0) return -1;
		if (n == fd) {
			if (fcntl(n, F_SETFD, 0) < 0) { close(n); return -1; }
		} else {
			int rc = dup2(n, fd);
			close(n);
			if (rc < 0) return -1;
		}
	}
	return 0;
}

static int run_init(void) {
	signal(SIGPIPE, SIG_IGN);
	signal(SIGUSR2, sigusr2_poweroff_handler);
	setenv("PATH", "/run/kw/bin:/bin:/usr/bin:/sbin:/usr/sbin", 1);
	mkdir("/dev", 0755);
	mkdir("/proc", 0755);
	mkdir("/sys", 0755);
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	mkdir("/run", 0755);
	mkdir("/run/kw", 0755);
	mkdir("/run/kw/bin", 0755);
	mkdir("/root", 0755);
	mkdir("/tmp", 01777);

	mount("devtmpfs", "/dev", "devtmpfs", 0, NULL);
	if (ensure_standard_fds() != 0) return 1;
	mkdir("/dev/pts", 0755);
	mkdir("/dev/shm", 01777);
	if (mount("devpts", "/dev/pts", "devpts", 0, "newinstance,ptmxmode=0666") != 0) {
		mount("devpts", "/dev/pts", "devpts", 0, NULL);
	}
	ensure_symlink("pts/ptmx", "/dev/ptmx");
	ensure_symlink("/proc/self/fd", "/dev/fd");
	ensure_symlink("/proc/self/fd/0", "/dev/stdin");
	ensure_symlink("/proc/self/fd/1", "/dev/stdout");
	ensure_symlink("/proc/self/fd/2", "/dev/stderr");

	mount("proc", "/proc", "proc", 0, NULL);
	mount("sysfs", "/sys", "sysfs", 0, NULL);
	mount_wasys_virtiofs();
	mount("binfmt_misc", "/proc/sys/fs/binfmt_misc", "binfmt_misc", 0, NULL);
	register_binfmt_rule(":wafex-x86_64:M:0:\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00:\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff:/FEX:OPF");
	register_binfmt_rule(":wafex-arm64:M:0:\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\xb7\\x00:\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff:/FEX:OPF");
	register_binfmt_rule(":wafex-riscv64:M:0:\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\xf3\\x00:\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff:/FEX:OPF");
	/* Match by .wasm extension so native extensionless wasm64 Linux binaries
	 * (/usr/bin/wasys-agent, /usr/bin/wasys-wasi, /FEX) stay handled by binfmt_wasm. */
	register_binfmt_rule(":wasi:E::wasm::/usr/bin/wasys-wasi:OPF");
	bring_up_loopback();

	int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM | SOCK_CLOEXEC, 0);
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
	if (listen(lfd, 64) != 0) {
		perror("vsock listen");
		return 3;
	}

	// Emit WASYS_BASE_READY immediately (~4.6 ms after /init entry); pool workers
	// spawn lazily on first accept() so cold boot never stalls on eager pthread_create.
	// Optional FEX zygote launches asynchronously right after WASYS_BASE_READY so it
	// boots in parallel with host-side vm.exec() setup without delaying ready.
	printf("WASYS_BASE_READY\n");
	fflush(stdout);
	maybe_start_fex_zygote();

	for (;;) {
		int cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
		if (cfd < 0) {
			if (errno == EINTR) continue;
			break;
		}
		int try_inline = 0;
		pthread_mutex_lock(&pool_lock);
		try_inline = (pool_total == 0);
		pthread_mutex_unlock(&pool_lock);
		if (try_inline) {
			struct pollfd lp = { .fd = lfd, .events = POLLIN };
			if (poll(&lp, 1, 0) <= 0) {
				handle_client_ex(cfd, lfd);
				continue;
			}
		}
		dispatch_client(cfd);
	}
	close(lfd);
	return 0;
}

static int cmd_sync(int argc, char **argv) {
	pthread_mutex_lock(&cmd_sync_lock);
	mkdir("/run", 0755);
	mkdir("/run/kw", 0755);
	mkdir("/run/kw/bin", 0755);
	DIR *d = opendir("/run/kw/bin");
	if (d) {
		struct dirent *ent;
		while ((ent = readdir(d)) != NULL) {
			if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
			char p[512];
			snprintf(p, sizeof(p), "/run/kw/bin/%s", ent->d_name);
			unlink(p);
		}
		closedir(d);
	}
	for (int i = 0; i < argc; i++) {
		char p[512];
		snprintf(p, sizeof(p), "/run/kw/bin/%s", argv[i]);
		symlink("/usr/bin/kwbox", p);
	}
	pthread_mutex_unlock(&cmd_sync_lock);
	return 0;
}

static int run_kwcmd(const char *name, int argc, char **argv) {
	signal(SIGPIPE, SIG_IGN);
	int fd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (fd < 0) return 127;
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = CMD_PORT;
	addr.svm_cid = VMADDR_CID_HOST_VAL;
	if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		close(fd);
		return 127;
	}
	send_frame(fd, CMD_ARG, name, (uint16_t)strlen(name));
	for (int i = 1; i < argc; i++) {
		send_frame(fd, CMD_ARG, argv[i], (uint16_t)strlen(argv[i]));
	}
	if (environ) {
		for (char **e = environ; *e; e++) {
			size_t l = strlen(*e);
			if (l <= 65535) send_frame(fd, CMD_ENV, *e, (uint16_t)l);
		}
	}
	char cwd[512] = "/";
	if (!getcwd(cwd, sizeof(cwd))) strcpy(cwd, "/");
	size_t cwdlen = strlen(cwd);
	uint8_t start[20 + 512];
	memset(start, 0, 20);
	start[0] = 1; // version = 1
	uint16_t ttys = (isatty(STDIN_FILENO) ? 1 : 0) | (isatty(STDOUT_FILENO) ? 2 : 0) | (isatty(STDERR_FILENO) ? 4 : 0);
	uint16_t rows = 0, cols = 0;
	for (int tfd = 0; tfd <= 2; tfd++) {
		if (isatty(tfd)) {
			struct winsize ws;
			if (ioctl(tfd, TIOCGWINSZ, &ws) == 0) {
				rows = ws.ws_row;
				cols = ws.ws_col;
			}
			break;
		}
	}
	memcpy(start + 2, &ttys, 2);
	memcpy(start + 4, &rows, 2);
	memcpy(start + 6, &cols, 2);
	uint32_t pid = (uint32_t)getpid();
	uint32_t uid = (uint32_t)getuid();
	uint32_t gid = (uint32_t)getgid();
	memcpy(start + 8, &pid, 4);
	memcpy(start + 12, &uid, 4);
	memcpy(start + 16, &gid, 4);
	memcpy(start + 20, cwd, cwdlen);
	send_frame(fd, CMD_START, start, (uint16_t)(20 + cwdlen));

	uint8_t rxbuf[32768];
	size_t rxoff = 0;
	const size_t ibuf_cap = 65532;
	uint8_t *ibuf = (uint8_t *)malloc(ibuf_cap);
	uint8_t ibuf_fallback[16384];
	uint8_t *stdin_chunk = ibuf ? ibuf : ibuf_fallback;
	size_t stdin_chunk_cap = ibuf ? ibuf_cap : sizeof(ibuf_fallback);
	int exit_code = 0;
	for (;;) {
		ssize_t n = read(fd, rxbuf + rxoff, sizeof(rxbuf) - rxoff);
		if (n <= 0) break;
		rxoff += (size_t)n;
		size_t p = 0;
		while (p + 4 <= rxoff) {
			uint8_t t = rxbuf[p];
			uint16_t l = (uint16_t)(rxbuf[p + 2] | (rxbuf[p + 3] << 8));
			if (p + 4 + l > rxoff) break;
			const uint8_t *pl = rxbuf + p + 4;
			if (t == CMD_DATA && l > 0) {
				if (write_all(STDOUT_FILENO, pl, l) != 0) {
					free(ibuf);
					close(fd);
					return 0;
				}
			} else if (t == CMD_STDERR && l > 0) {
				write_all(STDERR_FILENO, pl, l);
			} else if (t == CMD_STDIN) {
				ssize_t ir = read(STDIN_FILENO, stdin_chunk, stdin_chunk_cap);
				if (ir > 0) send_frame(fd, CMD_DATA, stdin_chunk, (uint16_t)ir);
				else send_frame(fd, CMD_EOF, NULL, 0);
			} else if (t == CMD_ERROR) {
				write_all(STDERR_FILENO, name, strlen(name));
				write_all(STDERR_FILENO, ": ", 2);
				write_all(STDERR_FILENO, pl, l);
				write_all(STDERR_FILENO, "\n", 1);
				free(ibuf);
				close(fd);
				return 127;
			} else if (t == CMD_EXIT && l >= 2) {
				if (pl[0] == 1) {
					int sig = (l > 2) ? parse_signal_name(pl + 2, l - 2) : (int)pl[1];
					free(ibuf);
					close(fd);
					signal(sig, SIG_DFL);
					raise(sig);
					_exit(128 + sig);
				}
				exit_code = pl[1];
				free(ibuf);
				close(fd);
				return exit_code;
			}
			p += 4 + l;
		}
		if (p > 0) {
			memmove(rxbuf, rxbuf + p, rxoff - p);
			rxoff -= p;
		}
	}
	free(ibuf);
	close(fd);
	return exit_code;
}

static int relay_stdio_vsock(int sfd) {
	signal(SIGPIPE, SIG_IGN);
	int sfl = fcntl(sfd, F_GETFL, 0);
	if (sfl >= 0) fcntl(sfd, F_SETFL, sfl | O_NONBLOCK);

	const size_t BUF_CAP = 65536;
	uint8_t *in2s = (uint8_t *)malloc(BUF_CAP);
	uint8_t *s2out = (uint8_t *)malloc(BUF_CAP);
	if (!in2s || !s2out) {
		free(in2s);
		free(s2out);
		return 1;
	}
	size_t in2s_off = 0, in2s_len = 0;
	size_t s2out_off = 0, s2out_len = 0;
	int in_open = 1, s_in_open = 1;
	int s_shut_wr = 0;
	int rc = 0;

	while ((s_in_open || s2out_off < s2out_len) || (in_open && !s_shut_wr)) {
		if (!in_open && in2s_off == in2s_len && !s_shut_wr) {
			shutdown(sfd, SHUT_WR);
			s_shut_wr = 1;
		}
		struct pollfd pfds[3];
		int nfds = 0;
		int idx_in = -1, idx_out = -1, idx_s = -1;
		if (in_open && in2s_len == 0 && !s_shut_wr) {
			idx_in = nfds;
			pfds[nfds].fd = STDIN_FILENO;
			pfds[nfds].events = POLLIN;
			pfds[nfds].revents = 0;
			nfds++;
		}
		if (s2out_off < s2out_len) {
			idx_out = nfds;
			pfds[nfds].fd = STDOUT_FILENO;
			pfds[nfds].events = POLLOUT;
			pfds[nfds].revents = 0;
			nfds++;
		}
		idx_s = nfds;
		pfds[nfds].fd = sfd;
		pfds[nfds].events = (short)((s_in_open && s2out_len == 0 ? POLLIN : 0) | (in2s_off < in2s_len ? POLLOUT : 0));
		pfds[nfds].revents = 0;
		nfds++;

		int pr = poll(pfds, nfds, 250);
		if (pr < 0) {
			if (errno == EINTR) continue;
			rc = 1;
			break;
		}
		if (idx_in >= 0 && in_open && in2s_off == in2s_len && (pfds[idx_in].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(STDIN_FILENO, in2s, BUF_CAP);
			if (n > 0) {
				in2s_off = 0;
				in2s_len = (size_t)n;
			} else {
				in_open = 0;
			}
		}
		if (in2s_off < in2s_len && (pfds[idx_s].revents & (POLLOUT | POLLERR | POLLHUP))) {
			ssize_t n = send(sfd, in2s + in2s_off, in2s_len - in2s_off, MSG_NOSIGNAL);
			if (n > 0) {
				in2s_off += (size_t)n;
				if (in2s_off == in2s_len) {
					in2s_off = 0;
					in2s_len = 0;
				}
			} else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
				fprintf(stderr, "kwvsock: send: %s\n", strerror(errno));
				rc = 1;
				break;
			}
		}
		if (s_in_open && s2out_len == 0 && (pfds[idx_s].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(sfd, s2out, BUF_CAP);
			if (n > 0) {
				s2out_off = 0;
				s2out_len = (size_t)n;
			} else if (n == 0) {
				s_in_open = 0;
			} else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
				if (in_open) {
					fprintf(stderr, "kwvsock: send: %s\n", strerror(errno));
					rc = 1;
				}
				s_in_open = 0;
				break;
			}
		}
		if (idx_out >= 0 && s2out_off < s2out_len && (pfds[idx_out].revents & (POLLOUT | POLLERR | POLLHUP))) {
			ssize_t n = write(STDOUT_FILENO, s2out + s2out_off, s2out_len - s2out_off);
			if (n > 0) {
				s2out_off += (size_t)n;
				if (s2out_off == s2out_len) {
					s2out_off = 0;
					s2out_len = 0;
				}
			} else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
				rc = 1;
				break;
			}
		}
		if (!s_in_open && s2out_off == s2out_len && !in_open && in2s_off == in2s_len) {
			break;
		}
	}
	free(in2s);
	free(s2out);
	return rc;
}

static int cmd_vsock(int argc, char **argv) {
	if (argc < 2) {
		fprintf(stderr, "kwvsock: usage: kwbox vsock <connect|listen> <port>\n");
		return 1;
	}
	const char *sub = argv[0];
	unsigned long p = strtoul(argv[1], NULL, 10);
	if (p == 0 || p > 0xffffffffUL) {
		fprintf(stderr, "kwvsock: invalid port %s\n", argv[1]);
		return 1;
	}
	uint32_t port = (uint32_t)p;
	if (strcmp(sub, "connect") == 0) {
		int sfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
		if (sfd < 0) {
			fprintf(stderr, "kwvsock: socket: %s\n", strerror(errno));
			return 1;
		}
		struct sockaddr_vm_raw addr;
		memset(&addr, 0, sizeof(addr));
		addr.svm_family = AF_VSOCK_VAL;
		addr.svm_port = port;
		addr.svm_cid = VMADDR_CID_HOST_VAL;
		if (connect(sfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
			fprintf(stderr, "kwvsock: connect: %s\n", strerror(errno));
			close(sfd);
			return 1;
		}
		int rc = relay_stdio_vsock(sfd);
		close(sfd);
		return rc;
	}
	if (strcmp(sub, "listen") == 0) {
		int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
		if (lfd < 0) {
			fprintf(stderr, "kwvsock: socket: %s\n", strerror(errno));
			return 1;
		}
		struct sockaddr_vm_raw addr;
		memset(&addr, 0, sizeof(addr));
		addr.svm_family = AF_VSOCK_VAL;
		addr.svm_port = port;
		addr.svm_cid = VMADDR_CID_ANY_VAL;
		if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(lfd, 1) != 0) {
			fprintf(stderr, "kwvsock: listen: %s\n", strerror(errno));
			close(lfd);
			return 1;
		}
		fprintf(stderr, "kwvsock: listening on port %u\n", (unsigned)port);
		fflush(stderr);
		int cfd = accept(lfd, NULL, NULL);
		close(lfd);
		if (cfd < 0) {
			fprintf(stderr, "kwvsock: accept: %s\n", strerror(errno));
			return 1;
		}
		int rc = relay_stdio_vsock(cfd);
		close(cfd);
		return rc;
	}
	fprintf(stderr, "kwvsock: unknown subcommand %s\n", sub);
	return 1;
}

int main(int argc, char **argv) {
	const char *prog = (argc > 0 && argv[0]) ? strrchr(argv[0], '/') : NULL;
	prog = prog ? prog + 1 : ((argc > 0 && argv[0]) ? argv[0] : "init");
	if (strcmp(prog, "init") == 0 || strcmp(prog, "x86-write-exit.elf") == 0 || getpid() == 1) {
		return run_init();
	}
	if (strcmp(prog, "poweroff") == 0) {
		sync();
		reboot(RB_POWER_OFF);
		return 0;
	}
	if (strcmp(prog, "kwbox") == 0) {
		if (argc >= 2 && strcmp(argv[1], "vsock") == 0) {
			return cmd_vsock(argc - 2, argv + 2);
		}
		if (argc >= 3 && strcmp(argv[1], "cmd") == 0 && strcmp(argv[2], "sync") == 0) {
			return cmd_sync(argc - 3, argv + 3);
		}
		if (argc >= 4 && strcmp(argv[1], "cmd") == 0 && strcmp(argv[2], "run") == 0) {
			return run_kwcmd(argv[3], argc - 3, argv + 3);
		}
		if (argc >= 2 && strcmp(argv[1], "sync") == 0) {
			sync();
			return 0;
		}
		if (argc >= 2 && strcmp(argv[1], "poweroff") == 0) {
			sync();
			reboot(RB_POWER_OFF);
			return 0;
		}
		return 1;
	}
	return run_kwcmd(prog, argc, argv);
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

const WASYS_ARM64_TOOLS_C = String.raw`#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/utsname.h>
#include <unistd.h>

int main(int argc, char **argv) {
	const char *prog = strrchr(argv[0], '/');
	prog = prog ? prog + 1 : argv[0];
	if (strcmp(prog, "echo") == 0) {
		for (int i = 1; i < argc; i++) {
			if (i > 1) putchar(' ');
			fputs(argv[i], stdout);
		}
		putchar('\n');
		return 0;
	}
	if (strcmp(prog, "uname") == 0) {
		struct utsname u;
		if (uname(&u) != 0) return 1;
		printf("%s %s %s %s %s\n", u.sysname, u.nodename, u.release, u.version, u.machine);
		return 0;
	}
	if (strcmp(prog, "cat") == 0) {
		static char buf[65536];
		if (argc < 2) {
			ssize_t n;
			while ((n = read(STDIN_FILENO, buf, sizeof(buf))) > 0) {
				ssize_t off = 0;
				while (off < n) {
					ssize_t w = write(STDOUT_FILENO, buf + off, (size_t)(n - off));
					if (w <= 0) return 1;
					off += w;
				}
			}
			return n < 0 ? 1 : 0;
		}
		for (int i = 1; i < argc; i++) {
			int fd = open(argv[i], O_RDONLY);
			if (fd < 0) return 1;
			ssize_t n;
			while ((n = read(fd, buf, sizeof(buf))) > 0) {
				ssize_t off = 0;
				while (off < n) {
					ssize_t w = write(STDOUT_FILENO, buf + off, (size_t)(n - off));
					if (w <= 0) { close(fd); return 1; }
					off += w;
				}
			}
			close(fd);
			if (n < 0) return 1;
		}
		return 0;
	}
	if (strcmp(prog, "false") == 0) return 1;
	if (strcmp(prog, "true") == 0) return 0;
	if (strcmp(prog, "pwd") == 0) {
		char cwd[512];
		if (getcwd(cwd, sizeof(cwd))) printf("%s\n", cwd);
		return 0;
	}
	if (strcmp(prog, "stty") == 0) {
		struct winsize ws = {0};
		if (ioctl(STDIN_FILENO, TIOCGWINSZ, &ws) != 0) return 1;
		printf("%u %u\n", ws.ws_row, ws.ws_col);
		return 0;
	}
	return 127;
}
`;

const WASYS_ARM64_PROC_TEST_C = String.raw`#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/wait.h>
#include <unistd.h>

static __thread int tls_val = 7;
static volatile sig_atomic_t sig_got = 0;

static void sigusr1_handler(int sig, siginfo_t *si, void *uc) {
	(void)si;
	(void)uc;
	sig_got = sig;
}

static void *thread_fn(void *arg) {
	int add = (int)(intptr_t)arg;
	tls_val += add;
	return (void *)(intptr_t)tls_val;
}

int main(int argc, char **argv) {
	int with_signal = (argc > 1 && strcmp(argv[1], "--with-signal") == 0);
	int pfd[2];
	if (pipe2(pfd, O_CLOEXEC) != 0) return 10;
	pid_t pid = fork();
	if (pid < 0) return 11;
	if (pid == 0) {
		close(pfd[0]);
		const char *msg = "ARM64_FORK_OK";
		write(pfd[1], msg, strlen(msg));
		close(pfd[1]);
		_exit(42);
	}
	close(pfd[1]);
	char buf[32] = {0};
	ssize_t n = read(pfd[0], buf, sizeof(buf) - 1);
	close(pfd[0]);
	int st = 0;
	if (waitpid(pid, &st, 0) != pid) return 12;
	if (!WIFEXITED(st) || WEXITSTATUS(st) != 42 || n <= 0 || strcmp(buf, "ARM64_FORK_OK") != 0) return 13;

	pid_t epid = fork();
	if (epid < 0) return 20;
	if (epid == 0) {
		execl("/bin/echo", "echo", "ARM64_EXEC_OK", NULL);
		_exit(127);
	}
	if (waitpid(epid, &st, 0) != epid || !WIFEXITED(st) || WEXITSTATUS(st) != 0) return 21;

	pthread_t th;
	if (pthread_create(&th, NULL, thread_fn, (void *)(intptr_t)35) != 0) return 30;
	void *ret = NULL;
	if (pthread_join(th, &ret) != 0 || (int)(intptr_t)ret != 42 || tls_val != 7) return 31;

	int ep = epoll_create1(EPOLL_CLOEXEC);
	int ev = eventfd(1, EFD_NONBLOCK | EFD_CLOEXEC);
	if (ep < 0 || ev < 0) return 40;
	struct epoll_event e = { .events = EPOLLIN, .data.fd = ev };
	if (epoll_ctl(ep, EPOLL_CTL_ADD, ev, &e) != 0) return 41;
	struct epoll_event out[2];
	if (epoll_wait(ep, out, 2, 1000) != 1 || out[0].data.fd != ev) return 42;
	close(ev);
	close(ep);

	if (with_signal) {
		struct sigaction sa;
		memset(&sa, 0, sizeof(sa));
		sa.sa_sigaction = sigusr1_handler;
		sa.sa_flags = SA_SIGINFO;
		if (sigaction(SIGUSR1, &sa, NULL) != 0) return 50;
		if (raise(SIGUSR1) != 0) return 51;
		if (sig_got != SIGUSR1) return 52;
		printf("ARM64_SIG_OK\n");
	}

	printf("ARM64_PROC_ALL_OK\n");
	return 0;
}
`;

export function shouldIncludeRootfsEntry(entryPath) {
	const base = path.basename(entryPath);
	return !/(\.bak($|[._-])|\.tmp$|\.orig$)/i.test(base);
}

// Byte order is independent of the host locale and directory enumeration order.
function listRootfsEntries(root) {
	const result = [];
	function visit(rel) {
		const full = rel === "." ? root : path.join(root, rel);
		const stat = fs.lstatSync(full);
		result.push({ rel, full, stat });
		if (stat.isDirectory()) {
			for (const name of fs.readdirSync(full)) {
				if (shouldIncludeRootfsEntry(name)) visit(rel === "." ? name : `${rel}/${name}`);
			}
		}
	}
	visit(".");
	return result.sort((a, b) => a.rel === "." ? -1 : b.rel === "." ? 1 : Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
}

function packedPermissions(rel, stat) {
	if (stat.isSymbolicLink()) return 0o777;
	if (stat.isDirectory()) {
		if (rel === "tmp" || rel === "var/tmp") return 0o1777;
		if (rel === "root" || rel.startsWith("root/")) return 0o700;
		return 0o755;
	}
	if (stat.isFile()) {
		if (rel === "etc/shadow" || rel === "etc/gshadow" || rel.startsWith("root/")) return stat.mode & 0o111 ? 0o700 : 0o600;
		return stat.mode & 0o111 ? 0o755 : 0o644;
	}
	throw new Error(`Unsupported rootfs entry: ${rel}`);
}

// Normalize only the private build copy. GNU cpio supplies stable inode numbers.
export function packReproducibleCpio(root, output, compress = false) {
	const entries = listRootfsEntries(root);
	for (const { rel, full, stat } of entries) {
		const mode = packedPermissions(rel, stat);
		if (stat.isSymbolicLink()) fs.lutimesSync(full, 0, 0);
		else {
			fs.chmodSync(full, mode);
			fs.utimesSync(full, 0, 0);
		}
	}
	const names = Buffer.from(entries.map(({ rel }) => rel === "." ? ".\0" : `./${rel}\0`).join(""));
	const fd = fs.openSync(output, "w");
	try {
		execFileSync("cpio", ["--null", "-o", "--format=newc", "--quiet", "--reproducible", "--owner=0:0"], {
			input: names, cwd: root, stdio: ["pipe", fd, "pipe"],
		});
	} finally {
		fs.closeSync(fd);
	}
	if (compress) {
		const compressed = `${output}.gz`;
		const inFd = fs.openSync(output, "r"), outFd = fs.openSync(compressed, "w");
		try {
			execFileSync("gzip", ["-n", "-1", "-c"], { stdio: [inFd, outFd, "pipe"] });
		} finally {
			fs.closeSync(inFd);
			fs.closeSync(outFd);
		}
		fs.renameSync(compressed, output);
	}
}

function hashFile(file) {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Resolve Nix's logical /nix/store paths inside the selected store. Never
// follow an absolute store link on the host or leave the selected store.
function resolveSdkFile(store, logicalPath) {
	let root;
	try {
		root = fs.realpathSync(store);
	} catch (err) {
		if (err.code === "ENOENT") return null;
		throw err;
	}
	const prefix = "/nix/store/";
	if (!logicalPath.startsWith(prefix)) throw new Error("Expected a Nix store path");
	let parts = logicalPath.slice(prefix.length).split("/");
	let current = root;
	let links = 0;
	while (parts.length) {
		const part = parts.shift();
		if (!part || part === ".") continue;
		if (part === "..") {
			if (current === root) throw new Error("SDK link escapes selected store");
			current = path.dirname(current);
			continue;
		}
		const next = path.join(current, part);
		let stat;
		try {
			stat = fs.lstatSync(next);
		} catch (err) {
			if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
			throw err;
		}
		if (stat.isSymbolicLink()) {
			if (++links > 40) throw new Error("Too many SDK symlinks");
			const target = fs.readlinkSync(next);
			if (path.isAbsolute(target)) {
				if (!target.startsWith(prefix)) throw new Error("SDK link escapes selected store");
				current = root;
				parts = [...target.slice(prefix.length).split("/"), ...parts];
			} else {
				parts = [...target.split("/"), ...parts];
			}
		} else {
			current = next;
		}
	}
	if (!fs.lstatSync(current).isFile()) throw new Error("SDK input is not a file");
	return { file: current, relative: path.relative(root, current) };
}

// Include content and resolved input locations so changing a selected tool or
// SDK cannot reuse an image built with a different configuration.
export function baseInitramfsCacheKey(opts = {}) {
	const arch = normalizeBaseArch(opts.arch ?? process.env.WASYS_ARCH ?? "x86_64");
	const root = path.resolve(opts.rootfsTemplate ?? DEFAULT_ROOTFS_TEMPLATE);
	const busybox = opts.busyboxPath ?? (arch === "arm64" ? process.env.WASYS_ARM64_BUSYBOX : process.env.WASYS_BUSYBOX ?? DEFAULT_BUSYBOX);
	const sdk = path.resolve(opts.wasm64SdkStore ?? process.env.WASYS_WASM64_SDK_STORE ?? DEFAULT_WASM64_SDK_STORE);
	const hash = createHash("sha256");
	const add = (value) => {
		const data = Buffer.from(String(value));
		hash.update(`${data.length}:`);
		hash.update(data);
	};
	add("wasys-newc-v1");
	add(opts.release ? "release" : "test");
	add(hashFile(new URL(import.meta.url)));
	add(arch);
	add(resolveCompressOption(opts) ? "gzip" : "raw");
	add(root);
	for (const { rel, full, stat } of listRootfsEntries(root)) {
		add(rel);
		add(stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : "unsupported");
		add(packedPermissions(rel, stat));
		if (stat.isSymbolicLink()) add(fs.readlinkSync(full));
		else if (stat.isFile()) add(hashFile(full));
	}
	add(busybox ? path.resolve(busybox) : "tools");
	if (busybox) add(hashFile(busybox));
	add(sdk);
	const sdkCompiler = resolveSdkFile(sdk, WASM64_DLOPEN_CC);
	if (sdkCompiler) {
		add(sdkCompiler.relative);
		const wrapper = fs.readFileSync(sdkCompiler.file);
		add(createHash("sha256").update(wrapper).digest("hex"));
		// The SDK wrapper may reference a separate clang config. Hash that
		// selected file without walking the store closure.
		const config = wrapper.subarray(0, 2).toString() === "#!"
			? wrapper.toString().match(/--config=(\/nix\/store\/[^\s"'\x60]+)/)?.[1] : undefined;
		if (config) {
			const sdkConfig = resolveSdkFile(sdk, config);
			add(config);
			add(sdkConfig ? sdkConfig.relative : "no-sdk-config");
			if (sdkConfig) add(hashFile(sdkConfig.file));
		}
	} else {
		add("no-sdk-compiler");
	}
	const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
	const ccPath = (process.env.PATH ?? "").split(path.delimiter).map((dir) => path.resolve(dir, cc)).find((p) => fs.existsSync(p));
	add(ccPath ?? "no-compiler");
	if (ccPath) add(hashFile(ccPath));
	return hash.digest("hex");
}

export function normalizeBaseArch(value = process.env.WASYS_ARCH ?? "x86_64") {
	if (value === "x86_64" || value === "x64" || value === "amd64") return "x86_64";
	if (value === "arm64" || value === "aarch64") return "arm64";
	throw new Error(`Unsupported WASYS_ARCH: ${value}`);
}

// Read newc entries without extracting symlinks onto the host filesystem.
export function readInitramfsEntries(bytes) {
	let buf = Buffer.from(bytes);
	if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
	const entries = new Map();
	let pos = 0;
	while (pos + 110 <= buf.length) {
		if (buf.toString("ascii", pos, pos + 6) !== "070701") throw new Error("Invalid newc header");
		const field = (n) => {
			const hex = buf.toString("ascii", pos + 6 + n * 8, pos + 14 + n * 8);
			if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new Error("Invalid newc field");
			return parseInt(hex, 16);
		};
		const mode = field(1), size = field(6), namesize = field(11);
		const nameStart = pos + 110, dataStart = Math.ceil((nameStart + namesize) / 4) * 4;
		const end = Math.ceil((dataStart + size) / 4) * 4;
		if (!namesize || end > buf.length || buf[nameStart + namesize - 1] !== 0) throw new Error("Truncated newc entry");
		const raw = buf.toString("utf8", nameStart, nameStart + namesize - 1);
		if (raw === "TRAILER!!!") {
			if (size !== 0 || buf.subarray(end).some((byte) => byte !== 0)) throw new Error("Unexpected data after newc trailer");
			return entries;
		}
		const name = path.posix.normalize(raw).replace(/^\.\//, "");
		if (!raw || raw.includes("\0") || raw.split("/").includes("..") || name.startsWith("/") || name === ".." || name.startsWith("../") || entries.has(name)) {
			throw new Error(`Unsafe or duplicate newc entry: ${raw}`);
		}
		entries.set(name, { mode, data: buf.subarray(dataStart, dataStart + size) });
		pos = end;
	}
	throw new Error("Missing newc trailer");
}

export function assertElfArch(data, arch, label = "ELF") {
	const expected = normalizeBaseArch(arch) === "arm64" ? 183 : 62;
	if (data.length < 20 || !data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
		data[4] !== 2 || data[5] !== 1 || data.readUInt16LE(18) !== expected) {
		throw new Error(`Wrong ELF architecture: ${label} (expected ${arch})`);
	}
	return true;
}

export function assertInitramfsArch(bytes, arch, requiredElfs = ["/bin/true", "/bin/echo"]) {
	normalizeBaseArch(arch);
	const entries = readInitramfsEntries(bytes);
	for (const requested of requiredElfs) {
		let name = path.posix.normalize(requested).replace(/^\//, "");
		let entry;
		for (let hops = 0; hops < 40; hops++) {
			entry = entries.get(name);
			if (!entry || (entry.mode & 0xf000) !== 0xa000) break;
			const target = entry.data.toString("utf8");
			name = path.posix.normalize(target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(name), target));
			if (name.startsWith("../") || name === "..") throw new Error(`Invalid symlink: ${requested}`);
		}
		if (!entry || (entry.mode & 0xf000) !== 0x8000 || !(entry.mode & 0o111)) throw new Error(`Missing executable: ${requested}`);
		assertElfArch(entry.data, arch, requested);
	}
	return true;
}

// The optional architecture check is required when a cache may be shared by architectures.
export function isCachedCpioFresh(cpioPath, inputPaths = [], arch, requiredElfs, cacheOptions = {}) {
	let cpioMtimeMs;
	try {
		cpioMtimeMs = fs.statSync(cpioPath).mtimeMs;
	} catch {
		return false;
	}
	for (const p of inputPaths) {
		if (!p) continue;
		try {
			if (fs.statSync(p).mtimeMs > cpioMtimeMs) return false;
		} catch {
			// Optional input absent: ignore.
		}
	}
	if (arch !== undefined) {
		try {
			const meta = JSON.parse(fs.readFileSync(`${cpioPath}.meta.json`, "utf8"));
			let rootfsTemplate = cacheOptions.rootfsTemplate;
			if (!rootfsTemplate && inputPaths[0]) {
				try { if (fs.statSync(inputPaths[0]).isDirectory()) rootfsTemplate = inputPaths[0]; } catch {}
			}
			if (meta.key !== baseInitramfsCacheKey({ ...cacheOptions, rootfsTemplate, arch })) return false;
			const image = fs.readFileSync(cpioPath);
			if (meta.imageHash !== createHash("sha256").update(image).digest("hex")) return false;
			assertInitramfsArch(image, arch, requiredElfs);
		} catch {
			return false;
		}
	}
	return true;
}

const WASYS_WASI_C = String.raw`// SPDX-License-Identifier: MIT
/*
 * Minimal pure-MIT guest trampoline for WASI programs (protocol v3) executed
 * by the host over AF_VSOCK CID 2 port 1021 (vm.wasi / wasi-exec.ts).
 *
 * Supports: OP_START (1), OP_MODULE (4), OP_DATA (5), OP_END (6),
 *           OP_EXIT (3), OP_REPLY (2), and core stdio/filesystem ops:
 *           R_READ (16), R_PREAD (17), R_WRITE (18), R_PWRITE (19),
 *           R_SEEK (20), R_CLOSE (21), R_FSTAT (22), R_FDSTAT (23),
 *           R_SETFL (24), R_OPENAT (25), R_STATAT (26), R_READDIR (27),
 *           R_MKDIRAT (28), R_UNLINKAT (29), R_RENAMEAT (30),
 *           R_READLINKAT (31), R_FTRUNCATE (33), R_FSYNC (34), R_RENUMBER (38).
 * Unsupported ops reply cleanly with Linux ENOSYS.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define AF_VSOCK_VAL 40
#define VMADDR_CID_HOST_VAL 2U
#define WASI_EXEC_PORT 1021U

#define WASI_PROTOCOL_VERSION 3U
#define WASI_TOKEN_BYTES 16U
#define IDENTITY_BYTES 40U
#define CHUNK_MAX (256U * 1024U)
#define MAX_FRAME (64U * 1024U * 1024U)

#define OP_START  1U
#define OP_REPLY  2U
#define OP_EXIT   3U
#define OP_MODULE 4U
#define OP_DATA   5U
#define OP_END    6U

#define R_READ       16U
#define R_PREAD      17U
#define R_WRITE      18U
#define R_PWRITE     19U
#define R_SEEK       20U
#define R_CLOSE      21U
#define R_FSTAT      22U
#define R_FDSTAT     23U
#define R_SETFL      24U
#define R_OPENAT     25U
#define R_STATAT     26U
#define R_READDIR    27U
#define R_MKDIRAT    28U
#define R_UNLINKAT   29U
#define R_RENAMEAT   30U
#define R_READLINKAT 31U
#define R_FTRUNCATE  33U
#define R_FSYNC      34U
#define R_RENUMBER   38U

struct sockaddr_vm_raw {
	unsigned short svm_family;
	unsigned short svm_reserved1;
	unsigned int svm_port;
	unsigned int svm_cid;
	unsigned char svm_zero[4];
};

static void put_u32_le(uint8_t *dst, uint32_t v) {
	dst[0] = (uint8_t)(v & 0xffU);
	dst[1] = (uint8_t)((v >> 8) & 0xffU);
	dst[2] = (uint8_t)((v >> 16) & 0xffU);
	dst[3] = (uint8_t)((v >> 24) & 0xffU);
}

static void put_u64_le(uint8_t *dst, uint64_t v) {
	for (int i = 0; i < 8; i++) {
		dst[i] = (uint8_t)((v >> (i * 8)) & 0xffU);
	}
}

static uint32_t get_u32_le(const uint8_t *src) {
	return (uint32_t)src[0]
	     | ((uint32_t)src[1] << 8)
	     | ((uint32_t)src[2] << 16)
	     | ((uint32_t)src[3] << 24);
}

static uint64_t get_u64_le(const uint8_t *src) {
	uint64_t v = 0;
	for (int i = 0; i < 8; i++) {
		v |= (uint64_t)src[i] << (i * 8);
	}
	return v;
}

static char *dup_path_bytes(const uint8_t *src, uint32_t len) {
	char *p = (char *)malloc((size_t)len + 1U);
	if (!p) return NULL;
	if (len > 0) memcpy(p, src, len);
	p[len] = '\0';
	return p;
}

static uint8_t wasi_dirent_type(unsigned char d_type) {
	switch (d_type) {
	case DT_BLK:  return 1;
	case DT_CHR:  return 2;
	case DT_DIR:  return 3;
	case DT_REG:  return 4;
	case DT_SOCK: return 6;
	case DT_LNK:  return 7;
	default:      return 0;
	}
}

static uint64_t now_ns(clockid_t clk) {
	struct timespec ts;
	if (clock_gettime(clk, &ts) != 0) return 0;
	return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static void fill_identity(const struct stat *st, uint8_t out[IDENTITY_BYTES]) {
	put_u64_le(out + 0, (uint64_t)st->st_size);
	put_u64_le(out + 8, (uint64_t)st->st_dev);
	put_u64_le(out + 16, (uint64_t)st->st_ino);
	put_u64_le(out + 24, (uint64_t)st->st_mtim.tv_sec);
	put_u64_le(out + 32, (uint64_t)st->st_mtim.tv_nsec);
}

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

static int read_exact(int fd, void *buf, size_t len) {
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

static int send_frame(int sfd, uint32_t op, const void *payload, uint32_t len) {
	uint8_t hdr[8];
	put_u32_le(hdr + 0, op);
	put_u32_le(hdr + 4, len);
	if (write_all(sfd, hdr, sizeof(hdr)) != 0) return -1;
	if (len > 0 && payload != NULL) {
		if (write_all(sfd, payload, len) != 0) return -1;
	}
	return 0;
}

static int send_reply(int sfd, uint32_t err, const void *data, uint32_t data_len) {
	uint8_t hdr[12];
	put_u32_le(hdr + 0, OP_REPLY);
	put_u32_le(hdr + 4, 4U + data_len);
	put_u32_le(hdr + 8, err);
	if (write_all(sfd, hdr, sizeof(hdr)) != 0) return -1;
	if (data_len > 0 && data != NULL) {
		if (write_all(sfd, data, data_len) != 0) return -1;
	}
	return 0;
}

static int send_start_frame(int sfd, const uint8_t identity[IDENTITY_BYTES],
                            int w_argc, char *const *w_argv) {
	int envc = 0;
	if (environ) {
		while (environ[envc] != NULL) envc++;
	}
	size_t total = 16U + IDENTITY_BYTES + 8U + 16U;
	for (int i = 0; i < w_argc; i++) total += 4U + strlen(w_argv[i]);
	for (int i = 0; i < envc; i++) total += 4U + strlen(environ[i]);
	total += 4U + 4U + 1U; /* one preopen: fd=3, "/" */
	if (total > MAX_FRAME) return -1;

	uint8_t *buf = (uint8_t *)malloc(total);
	if (!buf) return -1;
	size_t at = 0;
	put_u32_le(buf + at, WASI_PROTOCOL_VERSION); at += 4;
	put_u32_le(buf + at, (uint32_t)w_argc);      at += 4;
	put_u32_le(buf + at, (uint32_t)envc);        at += 4;
	put_u32_le(buf + at, 1U);                    at += 4;
	memcpy(buf + at, identity, IDENTITY_BYTES);  at += IDENTITY_BYTES;
	put_u64_le(buf + at, 0ULL);                  at += 8; /* flags */
	put_u64_le(buf + at, now_ns(CLOCK_REALTIME));  at += 8;
	put_u64_le(buf + at, now_ns(CLOCK_MONOTONIC)); at += 8;
	for (int i = 0; i < w_argc; i++) {
		uint32_t n = (uint32_t)strlen(w_argv[i]);
		put_u32_le(buf + at, n); at += 4;
		memcpy(buf + at, w_argv[i], n); at += n;
	}
	for (int i = 0; i < envc; i++) {
		uint32_t n = (uint32_t)strlen(environ[i]);
		put_u32_le(buf + at, n); at += 4;
		memcpy(buf + at, environ[i], n); at += n;
	}
	put_u32_le(buf + at, 3U); at += 4;
	put_u32_le(buf + at, 1U); at += 4;
	buf[at++] = '/';

	int rc = send_frame(sfd, OP_START, buf, (uint32_t)at);
	free(buf);
	return rc;
}

static int send_module(int sfd, int mfd, const uint8_t start_id[IDENTITY_BYTES]) {
	uint8_t *chunk = (uint8_t *)malloc(CHUNK_MAX);
	if (!chunk) return -1;
	if (lseek(mfd, 0, SEEK_SET) < 0) {
		free(chunk);
		return -1;
	}
	for (;;) {
		ssize_t n = read(mfd, chunk, CHUNK_MAX);
		if (n < 0) {
			if (errno == EINTR) continue;
			free(chunk);
			return -1;
		}
		if (n == 0) break;
		if (send_frame(sfd, OP_DATA, chunk, (uint32_t)n) != 0) {
			free(chunk);
			return -1;
		}
	}
	free(chunk);
	uint8_t end_pl[IDENTITY_BYTES + 8U];
	struct stat st;
	if (fstat(mfd, &st) == 0) {
		fill_identity(&st, end_pl);
	} else {
		memcpy(end_pl, start_id, IDENTITY_BYTES);
	}
	put_u64_le(end_pl + IDENTITY_BYTES, 0ULL);
	return send_frame(sfd, OP_END, end_pl, sizeof(end_pl));
}

static void pack_linux_stat(const struct stat *st, uint8_t out[60]) {
	put_u64_le(out + 0,  (uint64_t)st->st_dev);
	put_u64_le(out + 8,  (uint64_t)st->st_ino);
	put_u64_le(out + 16, (uint64_t)st->st_nlink);
	put_u64_le(out + 24, (uint64_t)st->st_size);
	put_u64_le(out + 32, (uint64_t)st->st_atim.tv_sec * 1000000000ULL + (uint64_t)st->st_atim.tv_nsec);
	put_u64_le(out + 40, (uint64_t)st->st_mtim.tv_sec * 1000000000ULL + (uint64_t)st->st_mtim.tv_nsec);
	put_u64_le(out + 48, (uint64_t)st->st_ctim.tv_sec * 1000000000ULL + (uint64_t)st->st_ctim.tv_nsec);
	put_u32_le(out + 56, (uint32_t)st->st_mode);
}

int main(int argc, char **argv) {
	if (argc < 2) {
		write_all(STDERR_FILENO, "wasys-wasi: missing .wasm path\n", 31);
		return 126;
	}
	const char *path = argv[1];
	char *fallback_argv[1] = { argv[1] };
	int w_argc;
	char *const *w_argv;
	if (argc >= 3) {
		w_argc = argc - 2;
		w_argv = &argv[2];
	} else {
		w_argc = 1;
		w_argv = fallback_argv;
	}

	int mfd = open(path, O_RDONLY | O_CLOEXEC);
	if (mfd < 0) {
		perror("wasys-wasi: open");
		return 126;
	}
	struct stat mst;
	if (fstat(mfd, &mst) != 0) {
		close(mfd);
		return 126;
	}
	uint8_t identity[IDENTITY_BYTES];
	fill_identity(&mst, identity);

	int raw_sfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (raw_sfd < 0) {
		perror("wasys-wasi: vsock");
		close(mfd);
		return 126;
	}
	/* Keep the host control socket out of guest WASI fd range (0..63). */
	int sfd = fcntl(raw_sfd, F_DUPFD_CLOEXEC, 64);
	close(raw_sfd);
	if (sfd < 0) {
		close(mfd);
		return 126;
	}
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_cid = VMADDR_CID_HOST_VAL;
	addr.svm_port = WASI_EXEC_PORT;
	if (connect(sfd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
		perror("wasys-wasi: connect");
		close(sfd);
		close(mfd);
		return 126;
	}

	if (send_start_frame(sfd, identity, w_argc, w_argv) != 0) {
		close(sfd);
		close(mfd);
		return 126;
	}

	uint8_t hdr[8];
	if (read_exact(sfd, hdr, sizeof(hdr)) != 0) {
		close(sfd);
		close(mfd);
		return 126;
	}
	uint32_t op = get_u32_le(hdr);
	uint32_t len = get_u32_le(hdr + 4);
	if (op == OP_EXIT) {
		uint32_t code = 126;
		if (len >= 4 && len <= MAX_FRAME) {
			uint8_t *ep = (uint8_t *)malloc(len);
			if (ep && read_exact(sfd, ep, len) == 0) {
				code = get_u32_le(ep);
				if (len > 4) write_all(STDERR_FILENO, ep + 4, len - 4);
			}
			free(ep);
		}
		close(sfd);
		close(mfd);
		return (int)code;
	}
	if (op != OP_MODULE || len != 4U + WASI_TOKEN_BYTES) {
		close(sfd);
		close(mfd);
		return 126;
	}
	uint8_t mod_pl[4U + WASI_TOKEN_BYTES];
	if (read_exact(sfd, mod_pl, sizeof(mod_pl)) != 0) {
		close(sfd);
		close(mfd);
		return 126;
	}
	uint32_t want = get_u32_le(mod_pl);
	if (want != 0 && send_module(sfd, mfd, identity) != 0) {
		close(sfd);
		close(mfd);
		return 126;
	}
	close(mfd);

	int root_fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
	if (root_fd >= 0 && root_fd != 3) {
		dup2(root_fd, 3);
		close(root_fd);
	}

	uint8_t *io_buf = (uint8_t *)malloc(CHUNK_MAX);
	if (!io_buf) {
		close(sfd);
		return 126;
	}

	int exit_code = 126;
	for (;;) {
		if (read_exact(sfd, hdr, sizeof(hdr)) != 0) break;
		op = get_u32_le(hdr);
		len = get_u32_le(hdr + 4);
		if (len > MAX_FRAME) break;
		uint8_t *pl = len > 0 ? (uint8_t *)malloc(len) : NULL;
		if (len > 0 && (!pl || read_exact(sfd, pl, len) != 0)) {
			free(pl);
			break;
		}

		if (op == OP_EXIT) {
			exit_code = (len >= 4) ? (int)get_u32_le(pl) : 0;
			if (len > 4) write_all(STDERR_FILENO, pl + 4, len - 4);
			free(pl);
			break;
		} else if (op == R_READ && len >= 8) {
			int fd = (int)get_u32_le(pl);
			uint32_t want_n = get_u32_le(pl + 4);
			if (want_n > CHUNK_MAX) want_n = CHUNK_MAX;
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else {
				ssize_t n = read(fd, io_buf, want_n);
				if (n < 0) send_reply(sfd, (uint32_t)errno, NULL, 0);
				else send_reply(sfd, 0, io_buf, (uint32_t)n);
			}
		} else if (op == R_PREAD && len >= 16) {
			int fd = (int)get_u32_le(pl);
			uint32_t want_n = get_u32_le(pl + 4);
			off_t off = (off_t)get_u64_le(pl + 8);
			if (want_n > CHUNK_MAX) want_n = CHUNK_MAX;
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else {
				ssize_t n = pread(fd, io_buf, want_n, off);
				if (n < 0) send_reply(sfd, (uint32_t)errno, NULL, 0);
				else send_reply(sfd, 0, io_buf, (uint32_t)n);
			}
		} else if (op == R_WRITE && len >= 4) {
			int fd = (int)get_u32_le(pl);
			uint32_t nbytes = len - 4U;
			uint8_t res[4];
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (nbytes == 0) {
				put_u32_le(res, 0);
				send_reply(sfd, 0, res, sizeof(res));
			} else {
				ssize_t wn = write(fd, pl + 4, nbytes);
				if (wn < 0) {
					send_reply(sfd, (uint32_t)errno, NULL, 0);
				} else {
					put_u32_le(res, (uint32_t)wn);
					send_reply(sfd, 0, res, sizeof(res));
				}
			}
		} else if (op == R_PWRITE && len >= 12) {
			int fd = (int)get_u32_le(pl);
			off_t off = (off_t)get_u64_le(pl + 4);
			uint32_t nbytes = len - 12U;
			uint8_t res[4];
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (nbytes == 0) {
				put_u32_le(res, 0);
				send_reply(sfd, 0, res, sizeof(res));
			} else {
				ssize_t wn = pwrite(fd, pl + 12, nbytes, off);
				if (wn < 0) {
					send_reply(sfd, (uint32_t)errno, NULL, 0);
				} else {
					put_u32_le(res, (uint32_t)wn);
					send_reply(sfd, 0, res, sizeof(res));
				}
			}
		} else if (op == R_SEEK && len >= 16) {
			int fd = (int)get_u32_le(pl);
			int whence = (int)get_u32_le(pl + 4);
			off_t off = (off_t)(int64_t)get_u64_le(pl + 8);
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else {
				off_t pos = lseek(fd, off, whence);
				if (pos < 0) {
					send_reply(sfd, (uint32_t)errno, NULL, 0);
				} else {
					uint8_t res[8];
					put_u64_le(res, (uint64_t)pos);
					send_reply(sfd, 0, res, sizeof(res));
				}
			}
		} else if (op == R_CLOSE && len >= 4) {
			int fd = (int)get_u32_le(pl);
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (close(fd) != 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				send_reply(sfd, 0, NULL, 0);
			}
		} else if (op == R_FSTAT && len >= 4) {
			int fd = (int)get_u32_le(pl);
			struct stat st;
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (fstat(fd, &st) != 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				uint8_t out[60];
				pack_linux_stat(&st, out);
				send_reply(sfd, 0, out, sizeof(out));
			}
		} else if (op == R_FDSTAT && len >= 4) {
			int fd = (int)get_u32_le(pl);
			struct stat st;
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (fstat(fd, &st) != 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				int fl = fcntl(fd, F_GETFL, 0);
				if (fl < 0) fl = 0;
				uint32_t tty = isatty(fd) ? 1U : 0U;
				int sotype = 0;
				socklen_t solen = sizeof(sotype);
				if (S_ISSOCK(st.st_mode)) {
					if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &sotype, &solen) != 0) sotype = 0;
				}
				uint8_t out[16];
				put_u32_le(out + 0, (uint32_t)st.st_mode);
				put_u32_le(out + 4, (uint32_t)fl);
				put_u32_le(out + 8, tty);
				put_u32_le(out + 12, (uint32_t)sotype);
				send_reply(sfd, 0, out, sizeof(out));
			}
		} else if (op == R_SETFL && len >= 8) {
			int fd = (int)get_u32_le(pl);
			int fl = (int)get_u32_le(pl + 4);
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (fcntl(fd, F_SETFL, fl) != 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				send_reply(sfd, 0, NULL, 0);
			}
		} else if (op == R_OPENAT && len >= 8) {
			int dirfd = (int)get_u32_le(pl);
			int flags = (int)get_u32_le(pl + 4);
			char *rel = dup_path_bytes(pl + 8, len - 8U);
			if (!rel) {
				send_reply(sfd, ENOMEM, NULL, 0);
			} else if (dirfd == sfd) {
				free(rel);
				send_reply(sfd, EBADF, NULL, 0);
			} else {
				int newfd = openat(dirfd, rel[0] ? rel : ".", flags | O_CLOEXEC, 0666);
				int err = (newfd < 0) ? errno : 0;
				free(rel);
				if (newfd < 0) {
					send_reply(sfd, (uint32_t)err, NULL, 0);
				} else {
					uint8_t res[4];
					put_u32_le(res, (uint32_t)newfd);
					send_reply(sfd, 0, res, sizeof(res));
				}
			}
		} else if (op == R_STATAT && len >= 8) {
			int dirfd = (int)get_u32_le(pl);
			int flags = (int)get_u32_le(pl + 4);
			char *rel = dup_path_bytes(pl + 8, len - 8U);
			struct stat st;
			if (!rel) {
				send_reply(sfd, ENOMEM, NULL, 0);
			} else if (dirfd == sfd) {
				free(rel);
				send_reply(sfd, EBADF, NULL, 0);
			} else if (fstatat(dirfd, rel[0] ? rel : ".", &st, flags) != 0) {
				int err = errno;
				free(rel);
				send_reply(sfd, (uint32_t)err, NULL, 0);
			} else {
				free(rel);
				uint8_t out[60];
				pack_linux_stat(&st, out);
				send_reply(sfd, 0, out, sizeof(out));
			}
		} else if (op == R_READDIR && len >= 16) {
			int fd = (int)get_u32_le(pl);
			uint32_t max_len = get_u32_le(pl + 4);
			uint64_t cookie = get_u64_le(pl + 8);
			if (max_len > CHUNK_MAX) max_len = CHUNK_MAX;
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else {
				int dupfd = fcntl(fd, F_DUPFD_CLOEXEC, 65);
				DIR *dir = (dupfd >= 0) ? fdopendir(dupfd) : NULL;
				if (!dir) {
					int err = errno;
					if (dupfd >= 0) close(dupfd);
					send_reply(sfd, (uint32_t)err, NULL, 0);
				} else {
					if (cookie == 0) rewinddir(dir);
					else seekdir(dir, (long)cookie);
					uint32_t used = 0;
					struct dirent *de;
					while (used < max_len && (de = readdir(dir)) != NULL) {
						size_t nlen = strlen(de->d_name);
						long next_pos = telldir(dir);
						uint8_t hdr24[24];
						put_u64_le(hdr24 + 0, (uint64_t)(next_pos >= 0 ? next_pos : 0));
						put_u64_le(hdr24 + 8, (uint64_t)de->d_ino);
						put_u32_le(hdr24 + 16, (uint32_t)nlen);
						hdr24[20] = wasi_dirent_type(de->d_type);
						hdr24[21] = 0; hdr24[22] = 0; hdr24[23] = 0;
						uint32_t take_h = (uint32_t)(max_len - used < 24U ? max_len - used : 24U);
						memcpy(io_buf + used, hdr24, take_h);
						used += take_h;
						if (used < max_len && nlen > 0) {
							uint32_t take_n = (uint32_t)(max_len - used < nlen ? max_len - used : nlen);
							memcpy(io_buf + used, de->d_name, take_n);
							used += take_n;
						}
					}
					closedir(dir);
					send_reply(sfd, 0, io_buf, used);
				}
			}
		} else if (op == R_MKDIRAT && len >= 4) {
			int dirfd = (int)get_u32_le(pl);
			char *rel = dup_path_bytes(pl + 4, len - 4U);
			if (!rel) {
				send_reply(sfd, ENOMEM, NULL, 0);
			} else if (dirfd == sfd) {
				free(rel);
				send_reply(sfd, EBADF, NULL, 0);
			} else if (mkdirat(dirfd, rel, 0777) != 0) {
				int err = errno;
				free(rel);
				send_reply(sfd, (uint32_t)err, NULL, 0);
			} else {
				free(rel);
				send_reply(sfd, 0, NULL, 0);
			}
		} else if (op == R_UNLINKAT && len >= 8) {
			int dirfd = (int)get_u32_le(pl);
			int flags = (int)get_u32_le(pl + 4);
			char *rel = dup_path_bytes(pl + 8, len - 8U);
			if (!rel) {
				send_reply(sfd, ENOMEM, NULL, 0);
			} else if (dirfd == sfd) {
				free(rel);
				send_reply(sfd, EBADF, NULL, 0);
			} else if (unlinkat(dirfd, rel, flags) != 0) {
				int err = errno;
				free(rel);
				send_reply(sfd, (uint32_t)err, NULL, 0);
			} else {
				free(rel);
				send_reply(sfd, 0, NULL, 0);
			}
		} else if (op == R_RENAMEAT && len >= 16) {
			int oldfd = (int)get_u32_le(pl);
			int newfd = (int)get_u32_le(pl + 4);
			uint32_t olen = get_u32_le(pl + 8);
			if (12U + olen + 4U > len) {
				send_reply(sfd, EINVAL, NULL, 0);
			} else {
				uint32_t nlen = get_u32_le(pl + 12U + olen);
				if (16U + olen + nlen > len) {
					send_reply(sfd, EINVAL, NULL, 0);
				} else if (oldfd == sfd || newfd == sfd) {
					send_reply(sfd, EBADF, NULL, 0);
				} else {
					char *oldp = dup_path_bytes(pl + 12U, olen);
					char *newp = dup_path_bytes(pl + 16U + olen, nlen);
					if (!oldp || !newp) {
						free(oldp); free(newp);
						send_reply(sfd, ENOMEM, NULL, 0);
					} else if (renameat(oldfd, oldp, newfd, newp) != 0) {
						int err = errno;
						free(oldp); free(newp);
						send_reply(sfd, (uint32_t)err, NULL, 0);
					} else {
						free(oldp); free(newp);
						send_reply(sfd, 0, NULL, 0);
					}
				}
			}
		} else if (op == R_READLINKAT && len >= 4) {
			int dirfd = (int)get_u32_le(pl);
			char *rel = dup_path_bytes(pl + 4, len - 4U);
			if (!rel) {
				send_reply(sfd, ENOMEM, NULL, 0);
			} else if (dirfd == sfd) {
				free(rel);
				send_reply(sfd, EBADF, NULL, 0);
			} else {
				ssize_t n = readlinkat(dirfd, rel, (char *)io_buf, CHUNK_MAX);
				int err = (n < 0) ? errno : 0;
				free(rel);
				if (n < 0) send_reply(sfd, (uint32_t)err, NULL, 0);
				else send_reply(sfd, 0, io_buf, (uint32_t)n);
			}
		} else if (op == R_FTRUNCATE && len >= 12) {
			int fd = (int)get_u32_le(pl);
			off_t sz = (off_t)get_u64_le(pl + 4);
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (ftruncate(fd, sz) != 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				send_reply(sfd, 0, NULL, 0);
			}
		} else if (op == R_FSYNC && len >= 8) {
			int fd = (int)get_u32_le(pl);
			uint32_t datasync = get_u32_le(pl + 4);
			if (fd == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if ((datasync ? fdatasync(fd) : fsync(fd)) != 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				send_reply(sfd, 0, NULL, 0);
			}
		} else if (op == R_RENUMBER && len >= 8) {
			int from = (int)get_u32_le(pl);
			int to = (int)get_u32_le(pl + 4);
			if (from == sfd || to == sfd) {
				send_reply(sfd, EBADF, NULL, 0);
			} else if (from == to) {
				send_reply(sfd, 0, NULL, 0);
			} else if (dup2(from, to) < 0) {
				send_reply(sfd, (uint32_t)errno, NULL, 0);
			} else {
				close(from);
				send_reply(sfd, 0, NULL, 0);
			}
		} else {
			send_reply(sfd, ENOSYS, NULL, 0);
		}
		free(pl);
	}

	free(io_buf);
	close(sfd);
	return exit_code;
}
`;

export async function buildBaseInitramfs(opts = {}) {
	const arch = normalizeBaseArch(opts.arch ?? process.env.WASYS_ARCH ?? "x86_64");
	const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
	const rootfsTemplate = opts.rootfsTemplate ?? DEFAULT_ROOTFS_TEMPLATE;
	// A native host BusyBox is generally x86_64. Never reuse it for arm64.
	const busyboxPath = opts.busyboxPath ?? (arch === "arm64" ? process.env.WASYS_ARM64_BUSYBOX : process.env.WASYS_BUSYBOX ?? DEFAULT_BUSYBOX);
	const envOut = process.env.WASYS_BASE_CPIO_OUT;
	const armEnvOut = (p) => {
		const dir = path.dirname(p), base = path.basename(p);
		const name = base.includes("x86_64") ? base.replace("x86_64", "arm64")
			: /\.cpio(?:\.gz)?$/.test(base) ? base.replace(/(\.cpio(?:\.gz)?)$/, "-arm64$1") : `${base}-arm64`;
		return path.join(dir, name);
	};
	const outPath =
		opts.outPath ??
		(envOut
			? arch === "arm64" ? armEnvOut(envOut) : envOut
			: path.join(os.tmpdir(), "wasys-base-initramfs", `wasys-base-${arch}.cpio`));

	if (!fs.existsSync(rootfsTemplate)) {
		throw new Error(`rootfs template not found: ${rootfsTemplate}`);
	}
	if (busyboxPath) {
		assertElfArch(await fsp.readFile(busyboxPath), arch, "busybox");
	}
	const cacheOptions = { ...opts, arch, rootfsTemplate };
	const cacheKey = baseInitramfsCacheKey(cacheOptions);

	const outDir = path.dirname(outPath);
	await fsp.mkdir(outDir, { recursive: true });
	const workDir = await fsp.mkdtemp(path.join(outDir, `work-${arch}-`));
	const rootfsDir = path.join(workDir, "rootfs");
	try {
	await fsp.cp(rootfsTemplate, rootfsDir, {
		recursive: true,
		verbatimSymlinks: true,
		filter: shouldIncludeRootfsEntry,
	});

	const binDir = path.join(rootfsDir, "bin");
	const usrBinDir = path.join(rootfsDir, "usr", "bin");
	// Never follow template symlinks while writing generated files on the host.
	for (const dir of [binDir, path.join(rootfsDir, "usr"), usrBinDir]) {
		try {
			if (!(await fsp.lstat(dir)).isDirectory()) throw new Error(`Expected directory: ${dir}`);
		} catch (err) {
			if (err.code !== "ENOENT") throw err;
			await fsp.mkdir(dir);
		}
	}
	const clear = async (p) => fsp.rm(p, { force: true });

	if (busyboxPath) {
		await clear(path.join(binDir, "busybox"));
		await fsp.copyFile(busyboxPath, path.join(binDir, "busybox"));
		await fsp.chmod(path.join(binDir, "busybox"), 0o755);
		for (const applet of BUSYBOX_APPLETS) {
			const linkPath = path.join(binDir, applet);
			try {
				await fsp.unlink(linkPath);
			} catch {}
			await fsp.symlink("busybox", linkPath);
		}
	} else {
		const toolsSrc = path.join(workDir, "wasys-arm64-tools.c");
		const toolsBin = path.join(binDir, "wasys-tools");
		await clear(toolsBin);
		await fsp.writeFile(toolsSrc, WASYS_ARM64_TOOLS_C, "utf8");
		execFileSync(cc, ["-O2", "-static-pie", toolsSrc, "-o", toolsBin], { stdio: "pipe" });
		for (const applet of ["echo", "cat", "uname", "false", "true", "pwd", "stty"]) {
			const linkPath = path.join(binDir, applet);
			try {
				await fsp.unlink(linkPath);
			} catch {}
			await fsp.symlink("wasys-tools", linkPath);
		}
	}
	if (!opts.release) {
		if (arch === "arm64") {
			const procTestSrc = path.join(workDir, "wasys-arm64-proc-test.c");
			const procTestBin = path.join(binDir, "wasys-arm64-proc-test");
			await clear(procTestBin);
			await fsp.writeFile(procTestSrc, WASYS_ARM64_PROC_TEST_C, "utf8");
			execFileSync(cc, ["-O2", "-static-pie", "-pthread", procTestSrc, "-o", procTestBin], { stdio: "pipe" });
		}

		const httpdSrc = path.join(workDir, "wasys-test-httpd.c");
		const httpdBin = path.join(binDir, "wasys-test-httpd");
		await clear(httpdBin);
		await fsp.writeFile(httpdSrc, WASYS_HTTPD_C, "utf8");
		execFileSync(cc, ["-O2", "-static-pie", httpdSrc, "-o", httpdBin], { stdio: "pipe" });
	}

	const wasm64SdkStore = opts.wasm64SdkStore ?? process.env.WASYS_WASM64_SDK_STORE ?? DEFAULT_WASM64_SDK_STORE;
	const hasWasm64Sdk =
		fs.existsSync(path.join(wasm64SdkStore, "hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64"));

	if (opts.release && (!busyboxPath || !hasWasm64Sdk)) {
		throw new Error("Release images require a matching BusyBox and the Wasm64 SDK");
	}
	if (hasWasm64Sdk) {
		const agentSrc = path.join(workDir, "wasys-agent.c");
		const agentBin = path.join(usrBinDir, "wasys-agent");
		await clear(agentBin);
		await fsp.writeFile(agentSrc, WASYS_AGENT_C, "utf8");
		execFileSync(
			"bwrap",
			[
				"--tmpfs", "/",
				"--ro-bind", "/usr", "/usr",
				"--ro-bind", "/lib", "/lib",
				"--ro-bind", "/lib64", "/lib64",
				"--ro-bind", "/bin", "/bin",
				"--ro-bind", "/etc", "/etc",
				"--dev", "/dev",
				"--proc", "/proc",
				"--tmpfs", "/tmp",
				"--bind", workDir, "/work",
				"--ro-bind", wasm64SdkStore, "/nix/store",
				WASM64_DLOPEN_CC,
				"-O2",
				"-fuse-ld=lld",
				"/work/wasys-agent.c",
				"-o",
				"/work/rootfs/usr/bin/wasys-agent",
			],
			{ stdio: "pipe" },
		);
		await fsp.chmod(agentBin, 0o755);

		const wasiSrc = path.join(workDir, "wasys-wasi.c");
		const wasiBin = path.join(usrBinDir, "wasys-wasi");
		await clear(wasiBin);
		await fsp.writeFile(wasiSrc, WASYS_WASI_C, "utf8");
		execFileSync(
			"bwrap",
			[
				"--tmpfs", "/",
				"--ro-bind", "/usr", "/usr",
				"--ro-bind", "/lib", "/lib",
				"--ro-bind", "/lib64", "/lib64",
				"--ro-bind", "/bin", "/bin",
				"--ro-bind", "/etc", "/etc",
				"--dev", "/dev",
				"--proc", "/proc",
				"--tmpfs", "/tmp",
				"--bind", workDir, "/work",
				"--ro-bind", wasm64SdkStore, "/nix/store",
				WASM64_DLOPEN_CC,
				"-O2",
				"-fuse-ld=lld",
				"/work/wasys-wasi.c",
				"-o",
				"/work/rootfs/usr/bin/wasys-wasi",
			],
			{ stdio: "pipe" },
		);
		await fsp.chmod(wasiBin, 0o755);

		for (const p of [path.join(rootfsDir, "init"), path.join(usrBinDir, "kwbox"), path.join(binDir, "kwbox"), path.join(binDir, "poweroff")]) {
			try {
				await fsp.unlink(p);
			} catch {}
			await fsp.symlink("/usr/bin/wasys-agent", p);
		}
		for (const leftover of ["x86-write-exit.elf", ".fex-test-binfmt-misc", ".fex-test-arguments"]) {
			await fsp.rm(path.join(rootfsDir, leftover), { force: true });
		}
	} else {
		const agentSrc = path.join(workDir, "wasys-agent.c");
		const initName = arch === "arm64" ? "arm64-write-exit.elf" : "x86-write-exit.elf";
		const initBin = path.join(rootfsDir, initName);
		await clear(initBin);
		await fsp.writeFile(agentSrc, WASYS_AGENT_C, "utf8");
		execFileSync(cc, ["-O2", "-static-pie", agentSrc, "-o", initBin], { stdio: "pipe" });
		const wasiSrc = path.join(workDir, "wasys-wasi.c");
		const wasiBin = path.join(usrBinDir, "wasys-wasi");
		await clear(wasiBin);
		await fsp.writeFile(wasiSrc, WASYS_WASI_C, "utf8");
		execFileSync(cc, ["-O2", "-static-pie", wasiSrc, "-o", wasiBin], { stdio: "pipe" });
		await fsp.chmod(wasiBin, 0o755);
		await fsp.rm(path.join(rootfsDir, "init"), { force: true });
		await fsp.symlink(`/${initName}`, path.join(rootfsDir, "init"));
		try {
			await fsp.unlink(path.join(usrBinDir, "kwbox"));
		} catch {}
		await fsp.symlink(`/${initName}`, path.join(usrBinDir, "kwbox"));
		try {
			await fsp.unlink(path.join(binDir, "kwbox"));
		} catch {}
		await fsp.symlink("/usr/bin/kwbox", path.join(binDir, "kwbox"));
		if (arch === "x86_64") {
			await fsp.writeFile(path.join(rootfsDir, ".fex-test-binfmt-misc"), "", "utf8");
		}
	}

	// Default local builds to raw (uncompressed) CPIO to skip guest-Wasm
	// single-threaded gunzip (~45-46 ms faster initramfs unpack; -52 to -74 ms
	// to WASYS_BASE_READY). Opt into gzip -1 for CDN/HTTP distribution via
	// --gzip, opts.gzip = true, or WASYS_BASE_CPIO_GZIP=1.
	const compress = resolveCompressOption(opts);
	const packed = path.join(workDir, "image.cpio");
	packReproducibleCpio(rootfsDir, packed, compress);
	assertInitramfsArch(await fsp.readFile(packed), arch);
	if (baseInitramfsCacheKey(cacheOptions) !== cacheKey) throw new Error("Initramfs inputs changed during build");
	const metaPath = path.join(workDir, "image.meta.json");
	await fsp.writeFile(metaPath, JSON.stringify({ key: cacheKey, imageHash: hashFile(packed) }));
	await fsp.rename(packed, outPath);
	await fsp.rename(metaPath, `${outPath}.meta.json`);
	return outPath;
	} finally {
		await fsp.rm(workDir, { recursive: true, force: true });
	}
}

function resolveCompressOption(opts = {}) {
	const cliArgs = process.argv.slice(2);
	const envRaw = process.env.WASYS_BASE_CPIO_RAW === "1" || cliArgs.includes("--raw");
	const envGzip =
		cliArgs.includes("--gzip") ||
		process.env.WASYS_BASE_CPIO_GZIP === "1" ||
		process.env.WASYS_BASE_CPIO_COMPRESS === "1";
	return opts.gzip ?? opts.compress ?? (!envRaw && envGzip);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
	const out = await buildBaseInitramfs({ release: process.argv.includes("--release") });
	const st = await fsp.stat(out);
	const mode = resolveCompressOption() ? "gzip" : "raw";
	console.log(`Built ${out} (${st.size} bytes, ${mode})`);
}
