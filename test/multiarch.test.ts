import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel, shutdownMultiArchServers } from "../dist/node.js";

test("wasys executes a real ARM64 Linux ELF on Wasm64 JIT", async (t) => {
	const wafexBin = path.resolve(process.cwd(), "..", "fex-wasm-jit", "build-host", "wafex-multiarch");
	if (!fs.existsSync(wafexBin)) {
		t.skip("wafex-multiarch not built");
		return;
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-arm64-test-"));
	try {
		const srcPath = path.join(tmpDir, "hello.c");
		const elfPath = path.join(tmpDir, "hello.elf");
		fs.writeFileSync(
			srcPath,
			`
typedef unsigned long size_t;
static long sys_write(int fd, const void *buf, size_t n) {
  register long x0 __asm__("x0") = fd;
  register long x1 __asm__("x1") = (long)buf;
  register long x2 __asm__("x2") = (long)n;
  register long x8 __asm__("x8") = 64;
  __asm__ volatile("svc #0" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x8) : "memory");
  return x0;
}
__attribute__((noreturn)) static void sys_exit(int code) {
  register long x0 __asm__("x0") = code;
  register long x8 __asm__("x8") = 93;
  __asm__ volatile("svc #0" :: "r"(x0), "r"(x8));
  __builtin_unreachable();
}
void _start(void) {
  const char msg[] = "hello-from-wasys-arm64\\n";
  sys_write(1, msg, sizeof(msg) - 1);
  sys_exit(42);
}
`,
		);
		execFileSync("aarch64-linux-gnu-gcc", ["-O2", "-nostdlib", "-static", srcPath, "-o", elfPath]);

		const vm = await createKernel({ arch: "arm64", multiArch: { compilerPath: wafexBin } });
		const res = await vm.exec(elfPath);
		assert.equal(res.code, 42);
		assert.equal(res.stdout, "hello-from-wasys-arm64\n");
		await vm.stop();
		shutdownMultiArchServers();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
