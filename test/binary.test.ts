import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel, detectBinaryArch, fetchDistro } from "../dist/node.js";

function makeElfHeader(eiClass: number, eMachine: number): Uint8Array {
	const buf = new Uint8Array(64);
	buf[0] = 0x7f;
	buf[1] = 0x45; // E
	buf[2] = 0x4c; // L
	buf[3] = 0x46; // F
	buf[4] = eiClass;
	buf[5] = 1; // little-endian
	buf[18] = eMachine & 0xff;
	buf[19] = (eMachine >> 8) & 0xff;
	return buf;
}

test("detectBinaryArch identifies Wasm and all 6 ELF architectures automatically", () => {
	assert.equal(detectBinaryArch(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])), "wasm");
	assert.equal(detectBinaryArch(makeElfHeader(2, 62)), "x86_64");
	assert.equal(detectBinaryArch(makeElfHeader(1, 3)), "x86_32");
	assert.equal(detectBinaryArch(makeElfHeader(2, 183)), "arm64");
	assert.equal(detectBinaryArch(makeElfHeader(1, 40)), "arm32");
	assert.equal(detectBinaryArch(makeElfHeader(2, 243)), "riscv64");
	assert.equal(detectBinaryArch(makeElfHeader(1, 243)), "riscv32");
	assert.equal(detectBinaryArch(new Uint8Array([1, 2, 3, 4])), "unknown");
});

test("fetchDistro defaults to x86_64 and supports optional arch selection", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-distro-test-"));
	try {
		const alpineDefault = path.join(tmpDir, "alpine.erofs");
		const alpineArm64 = path.join(tmpDir, "alpine-arm64.erofs");
		fs.writeFileSync(alpineDefault, "erofs-x86_64");
		fs.writeFileSync(alpineArm64, "erofs-arm64");

		const d1 = await fetchDistro("alpine", { cacheDir: tmpDir });
		assert.equal(d1.name, "alpine");
		assert.equal(d1.arch, "x86_64");
		assert.equal(d1.path, alpineDefault);

		const d2 = await fetchDistro("alpine", { arch: "arm64", cacheDir: tmpDir });
		assert.equal(d2.arch, "arm64");
		assert.equal(d2.path, alpineArm64);

		const vm = await createKernel({ distro: d2 });
		assert.deepEqual(vm.distro, { name: "alpine", source: alpineArm64, arch: "arm64" });
		await vm.stop();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
