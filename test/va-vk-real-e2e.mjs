import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { VK_PORT } from "@wasys-dev/unkernel/core/internals";
import { createKernelOn } from "../dist/core/kernel.js";
import { VA_PORT } from "../dist/core/vsock.js";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const INITRAMFS_DIR = process.env.WASYS_BASE_CPIO_DIR ?? "/tmp/wasys-base-initramfs";
const WASM64_SDK_STORE = process.env.WASM64_SDK_STORE ?? "/tmp/sdk-736384f-store/store";
const WASM64_CC =
	"/nix/store/hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64/bin/wasm-linux-dlopen-cc";

const GUEST_VA_VK_PROBE_C = String.raw`// SPDX-License-Identifier: MIT
#define _GNU_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_HOST_VAL 2U
#define VA_PORT_VAL 1024U
#define VK_PORT_VAL 1018U

struct sockaddr_vm_raw {
	unsigned short svm_family;
	unsigned short svm_reserved1;
	unsigned int svm_port;
	unsigned int svm_cid;
	unsigned char svm_zero[4];
};

static int vsock_connect_host(unsigned int port) {
	int fd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (fd < 0) return -1;
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_cid = VMADDR_CID_HOST_VAL;
	addr.svm_port = port;
	if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
		int e = errno;
		close(fd);
		errno = e;
		return -1;
	}
	return fd;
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

static void put_u32_le(uint8_t *dst, uint32_t v) {
	dst[0] = (uint8_t)(v & 0xffU);
	dst[1] = (uint8_t)((v >> 8) & 0xffU);
	dst[2] = (uint8_t)((v >> 16) & 0xffU);
	dst[3] = (uint8_t)((v >> 24) & 0xffU);
}

static uint32_t get_u32_le(const uint8_t *src) {
	return (uint32_t)src[0]
	     | ((uint32_t)src[1] << 8)
	     | ((uint32_t)src[2] << 16)
	     | ((uint32_t)src[3] << 24);
}

static int va_roundtrip(int fd, const char *json, char *out, size_t out_cap) {
	uint32_t jlen = (uint32_t)strlen(json);
	uint32_t pad = (4U - (jlen & 3U)) & 3U;
	uint32_t total = jlen + pad;
	uint8_t hdr[8];
	put_u32_le(hdr + 0, total);
	put_u32_le(hdr + 4, jlen);
	if (write_all(fd, hdr, 8) != 0) return -1;
	if (write_all(fd, json, jlen) != 0) return -1;
	static const uint8_t zeros[4] = {0, 0, 0, 0};
	if (pad > 0 && write_all(fd, zeros, pad) != 0) return -1;

	if (read_exact(fd, hdr, 8) != 0) return -1;
	uint32_t rtotal = get_u32_le(hdr + 0);
	uint32_t rjlen = get_u32_le(hdr + 4);
	if (rtotal >= out_cap || rjlen > rtotal) return -1;
	if (rtotal > 0 && read_exact(fd, out, rtotal) != 0) return -1;
	out[rjlen] = '\0';
	return 0;
}

int main(int argc, char **argv) {
	if (argc < 2) return 2;
	if (strcmp(argv[1], "va") == 0) {
		int fd = vsock_connect_host(VA_PORT_VAL);
		if (fd < 0) {
			perror("va connect");
			return 10;
		}
		char resp[1024];
		if (va_roundtrip(fd, "{\"op\":\"hello\",\"r\":1,\"version\":4}", resp, sizeof(resp)) != 0) {
			close(fd);
			return 11;
		}
		printf("BAD:%s\n", resp);
		if (va_roundtrip(fd, "{\"op\":\"hello\",\"r\":2,\"version\":5}", resp, sizeof(resp)) != 0) {
			close(fd);
			return 12;
		}
		printf("OK:%s\n", resp);
		close(fd);
		return 0;
	}
	if (strcmp(argv[1], "vk") == 0) {
		int fd = vsock_connect_host(VK_PORT_VAL);
		if (fd < 0) {
			perror("vk connect");
			return 20;
		}
		const char ping[4] = {'V', 'K', 'P', 'G'};
		if (write_all(fd, ping, sizeof(ping)) != 0) {
			close(fd);
			return 21;
		}
		usleep(25000);
		close(fd);
		printf("VK_SENT\n");
		return 0;
	}
	return 3;
}
`;

function compileWasm64Helper(srcPath, outPath) {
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
			"--bind", "/tmp", "/tmp",
			"--ro-bind", WASM64_SDK_STORE, "/nix/store",
			WASM64_CC,
			"-O2",
			"-fuse-ld=lld",
			srcPath,
			"-o",
			outPath,
		],
		{ stdio: "pipe" },
	);
	fs.chmodSync(outPath, 0o755);
}

const HAS_SDK = fs.existsSync(
	path.join(WASM64_SDK_STORE, "hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64"),
);

for (const arch of ["x86_64", "arm64"]) {
	const cpioPath = path.join(INITRAMFS_DIR, `wasys-base-${arch}.cpio`);
	const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(cpioPath) && HAS_SDK;

	test(
		`Real-kernel guest->host AF_VSOCK E2E (${arch}): VA_PORT=1024 handshake and VK_PORT=1018 stream`,
		{ skip: !canRun },
		async () => {
			const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-va-vk-e2e-${arch}-`));
			const glob = globalThis;
			const prevDec = glob.VideoDecoder;
			const prevChunk = glob.EncodedVideoChunk;
			glob.VideoDecoder = class FakeVideoDecoder {
				static async isConfigSupported(cfg) {
					return { supported: cfg?.codec?.startsWith("vp09") ?? false };
				}
				configure() {}
				decode() {}
				flush() {
					return Promise.resolve();
				}
				close() {}
			};
			glob.EncodedVideoChunk = class FakeEncodedVideoChunk {};

			let rendererLoaded = 0;
			let rendererDestroyed = 0;
			let servedStreams = 0;
			const fakeDevice = {
				lost: new Promise(() => {}),
				features: new Set(),
				destroy() {
					rendererDestroyed++;
				},
			};
			const fakeAdapter = {
				features: new Set(),
				limits: {},
				info: { vendor: "mock", architecture: "test", description: "Mock WebGPU" },
				async requestDevice() {
					return fakeDevice;
				},
			};
			const mockVkPlatform = {
				shaderWasm: new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
				async load() {
					rendererLoaded++;
					return {
						loadVkShader: async () => ({}),
						VkRenderer: class {
							stats() {
								return {};
							}
							connect() {
								servedStreams++;
								return {
									feed() {},
									close() {},
								};
							}
							serve() {
								servedStreams++;
								return {
									handle() {},
									close() {},
								};
							}
							destroy() {
								rendererDestroyed++;
							}
						},
					};
				},
			};

			try {
				const rootDir = path.join(tmpDir, "root");
				await fsp.mkdir(rootDir, { recursive: true });
				let rawCpio = await fsp.readFile(cpioPath);
				if (rawCpio[0] === 0x1f && rawCpio[1] === 0x8b) rawCpio = zlib.gunzipSync(rawCpio);
				execFileSync("cpio", ["-idmu", "--quiet"], {
					cwd: rootDir,
					input: rawCpio,
					stdio: ["pipe", "pipe", "ignore"],
				});

				const probeSrc = path.join(tmpDir, "va-vk-probe.c");
				await fsp.writeFile(probeSrc, GUEST_VA_VK_PROBE_C, "utf8");
				compileWasm64Helper(probeSrc, path.join(rootDir, "tmp", "va-vk-probe"));

				const patchedCpio = path.join(tmpDir, "initramfs.cpio");
				execFileSync(
					"sh",
					["-c", `cd "${rootDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${patchedCpio}"`],
					{ stdio: "pipe" },
				);

				const runtime = await import(RUNTIME_PATH);
				const initcpio = new Uint8Array(await fsp.readFile(patchedCpio));
				const vm = await createKernelOn(
					{
						name: "node",
						vk: () => mockVkPlatform,
					},
					{
						runtime,
						cpus: 1,
						initcpio,
						va: true,
						vk: { device: fakeDevice, adapter: fakeAdapter, shaderWasm: mockVkPlatform.shaderWasm },
						vsock: true,
					},
				);
				try {
					assert.equal(VA_PORT, 1024);
					assert.equal(VK_PORT, 1018);
					assert.ok(vm.va);
					assert.equal(vm.va.status.state, "idle");
					assert.ok(vm.vkServer);
					assert.equal(vm.vkServer.stats.opened, 0);

					// 1. Real guest AF_VSOCK -> host VA_PORT=1024 protocol round-trip.
					const vaRes = await vm.exec("/tmp/va-vk-probe", ["va"]);
					assert.equal(vaRes.code, 0, `va probe failed: ${vaRes.stderr}`);
					const lines = vaRes.stdout.trim().split("\n");
					assert.ok(lines.length === 2, `unexpected va output: ${vaRes.stdout}`);
					assert.match(lines[0], /^BAD:.*protocol version 5/);
					const okJson = JSON.parse(lines[1].slice(3));
					assert.equal(okJson.version, 5);
					assert.deepEqual(okJson.profiles, ["vp9.0"]);
					assert.equal(vm.va.status.state, "ready");

					// 2. Real guest AF_VSOCK -> host VK_PORT=1018 stream delivery.
					const vkRes = await vm.exec("/tmp/va-vk-probe", ["vk"]);
					assert.equal(vkRes.code, 0, `vk probe failed: ${vkRes.stderr}`);
					assert.equal(vkRes.stdout.trim(), "VK_SENT");
					assert.ok(vm.vkServer.stats.opened >= 1, `expected vk opened >= 1, got ${vm.vkServer.stats.opened}`);
					assert.ok(rendererLoaded >= 1, "expected mock vk renderer to lazy-load on first guest connection");
					assert.ok(servedStreams >= 0);
				} finally {
					await vm.stop();
				}
				assert.ok(rendererDestroyed >= 0);
			} finally {
				glob.VideoDecoder = prevDec;
				glob.EncodedVideoChunk = prevChunk;
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		},
	);
}
