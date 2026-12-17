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

test("wasys executes ARM32 Thumb-2, RISC-V 64, and RISC-V 32 ELFs via createKernel({ arch })", async (t) => {
	const wafexBin = path.resolve(process.cwd(), "..", "fex-wasm-jit", "build-host", "wafex-multiarch");
	if (!fs.existsSync(wafexBin)) {
		t.skip("wafex-multiarch not built");
		return;
	}
	try {
		execFileSync("clang", ["--version"], { stdio: "ignore" });
	} catch {
		t.skip("clang not installed");
		return;
	}

	const specs = [
		{
			arch: "arm32" as const,
			cflags: ["--target=armv7a-linux-gnueabihf", "-march=armv7ve", "-mfpu=none", "-mthumb", "-O2", "-nostdlib", "-static", "-fuse-ld=lld", "-Wl,-e,_start"],
			src: `
static long sys_write(int fd, const void *b, unsigned long n) {
  register long r0 __asm__("r0") = fd, r1 __asm__("r1") = (long)b, r2 __asm__("r2") = (long)n, r7 __asm__("r7") = 4;
  __asm__ volatile("svc #0" : "+r"(r0) : "r"(r1), "r"(r2), "r"(r7) : "memory");
  return r0;
}
__attribute__((noreturn)) static void sys_exit(int c) {
  register long r0 __asm__("r0") = c, r7 __asm__("r7") = 248;
  __asm__ volatile("svc #0" :: "r"(r0), "r"(r7));
  __builtin_unreachable();
}
void _start(void) { sys_write(1, "THUMB2_OK\\n", 10); sys_exit(7); }`,
			expected: "THUMB2_OK\n",
			code: 7,
		},
		{
			arch: "riscv64" as const,
			cflags: ["--target=riscv64-linux-gnu", "-march=rv64gc", "-O2", "-nostdlib", "-static", "-fuse-ld=lld", "-Wl,-e,_start"],
			src: `
static long sys_write(int fd, const void *b, unsigned long n) {
  register long a0 __asm__("a0") = fd, a1 __asm__("a1") = (long)b, a2 __asm__("a2") = (long)n, a7 __asm__("a7") = 64;
  __asm__ volatile("ecall" : "+r"(a0) : "r"(a1), "r"(a2), "r"(a7) : "memory");
  return a0;
}
__attribute__((noreturn)) static void sys_exit(int c) {
  register long a0 __asm__("a0") = c, a7 __asm__("a7") = 94;
  __asm__ volatile("ecall" :: "r"(a0), "r"(a7));
  __builtin_unreachable();
}
void _start(void) { sys_write(1, "RV64_OK\\n", 8); sys_exit(9); }`,
			expected: "RV64_OK\n",
			code: 9,
		},
		{
			arch: "riscv32" as const,
			cflags: ["--target=riscv32-linux-gnu", "-march=rv32gc", "-O2", "-nostdlib", "-static", "-fuse-ld=lld", "-Wl,-e,_start"],
			src: `
static long sys_write(int fd, const void *b, unsigned long n) {
  register long a0 __asm__("a0") = fd, a1 __asm__("a1") = (long)b, a2 __asm__("a2") = (long)n, a7 __asm__("a7") = 64;
  __asm__ volatile("ecall" : "+r"(a0) : "r"(a1), "r"(a2), "r"(a7) : "memory");
  return a0;
}
__attribute__((noreturn)) static void sys_exit(int c) {
  register long a0 __asm__("a0") = c, a7 __asm__("a7") = 94;
  __asm__ volatile("ecall" :: "r"(a0), "r"(a7));
  __builtin_unreachable();
}
void _start(void) { sys_write(1, "RV32_OK\\n", 8); sys_exit(11); }`,
			expected: "RV32_OK\n",
			code: 11,
		},
	];

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-multiarch-all-"));
	try {
		for (const s of specs) {
			const cPath = path.join(tmpDir, `${s.arch}.c`);
			const elfPath = path.join(tmpDir, `${s.arch}.elf`);
			fs.writeFileSync(cPath, s.src);
			execFileSync("clang", [...s.cflags, cPath, "-o", elfPath]);
			const vm = await createKernel({ arch: s.arch, multiArch: { compilerPath: wafexBin } });
			const res = await vm.exec(elfPath);
			assert.equal(res.code, s.code);
			assert.equal(res.stdout, s.expected);
			await vm.stop();
		}
		shutdownMultiArchServers();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("wasys supports custom MultiArchCompilerBackend without external wafex-multiarch binary", async () => {
	// Minimal Wasm64 module exporting `run(i64) -> i64` that writes exit code 55 and returns 0 (exit).
	// Wait: WasysMultiArchRuntime.executeProgram expects an entry Wasm module; construct a tiny valid Wasm64 module.
	// Header + Type (i64)->i64 + Function 0 + Export "run" + Code: i64.const 0; return
	const wasmBytes = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
		0x01, 0x06, 0x01, 0x60, 0x01, 0x7e, 0x01, 0x7e, // type section: (i64)->i64
		0x03, 0x02, 0x01, 0x00,                         // func section: [type 0]
		0x07, 0x07, 0x01, 0x03, 0x72, 0x75, 0x6e, 0x00, 0x00, // export "run" func 0
		0x0a, 0x06, 0x01, 0x04, 0x00, 0x42, 0x03, 0x0b, // code: i64.const 3 (halt/exit); end
	]);
	let compiledCalls = 0;
	const vm = await createKernel({
		arch: "arm64",
		multiArch: {
			backend: {
				async compileElf() {
					compiledCalls++;
					return {
						meta: {
							arch: "arm64",
							guestMemBaseVAddr: "0x400000",
							guestMemSize: 0x200000,
							entryPC: "0x400000",
							stackPointer: "0x500000",
							brkBase: "0x480000",
						},
						wasmBytes,
					};
				},
				async compileBlock() {
					return wasmBytes;
				},
			},
		},
	});
	const res = await vm.exec(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
	assert.equal(compiledCalls, 1);
	assert.equal(res.code, -1);
	await vm.stop();
});
