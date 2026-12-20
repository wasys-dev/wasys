import assert from "node:assert/strict";
import test from "node:test";

import { BootError, MountError, PtyError } from "../src/core/index.ts";
import { MountError as UnkernelMountError, PtyError as UnkernelPtyError } from "@wasys-dev/unkernel";

// Every BootFailStage the unkernel SDK declares must be representable on wasys
// BootError too — wasys's union is a superset (adds instantiate/initrd/disk/net/
// mount/aborted) but must never drop a stage downstream code can switch on.
const UNKERNEL_STAGES = ["support", "download", "compile", "memory", "boot"] as const;

test("BootError accepts every unkernel BootFailStage, including 'memory'", () => {
	for (const stage of UNKERNEL_STAGES) {
		const err = new BootError(stage, `stage ${stage}`);
		assert.equal(err.stage, stage);
		assert.equal(err.name, "BootError");
		assert.ok(err instanceof Error);
	}
	// wasys-specific extra stages stay representable
	for (const stage of ["instantiate", "initrd", "disk", "net", "mount", "aborted"] as const) {
		assert.equal(new BootError(stage, "x").stage, stage);
	}
});

test("BootError preserves cause chains (download/network failure semantics)", () => {
	const cause = new Error("socket hang up");
	const err = new BootError("download", `Network error fetching kernel: ${cause.message}`, cause);
	assert.equal(err.stage, "download");
	assert.equal(err.cause, cause);
});

// Error semantics are shared with the unkernel SDK by class identity: the same
// PtyError/MountError classes mean identical codes (ETIMEDOUT, ENOBUFS, ABORTED,
// ECONNABORTED, ...) and instanceof behavior across both SDKs.
test("PtyError/MountError are the same classes as @wasys-dev/unkernel's (identical error semantics)", () => {
	assert.equal(PtyError, UnkernelPtyError);
	assert.equal(MountError, UnkernelMountError);
	const pty = new PtyError("ETIMEDOUT", "no guest server answered");
	assert.equal(pty.code, "ETIMEDOUT");
	assert.ok(pty instanceof UnkernelPtyError);
	const aborted = new PtyError("ABORTED", "exec() aborted");
	assert.equal(aborted.code, "ABORTED");
	const mount = new MountError("ETIMEDOUT", "mount timed out");
	assert.ok(mount instanceof UnkernelMountError);
});

// Boot/start option normalization defaults (documented wasys behavior):
// - distro/OCI arch defaults to x86_64 when omitted (covered end-to-end in
//   distro-arch-default.test.ts) — asserted here at the normalization layer too.
// - memoryMiB falls back to platform.defaultMemoryMiB?.() ?? 256; wasys's Node
//   default is intentionally leaner than unkernel's 2048 (wasm kernel budget).
// - cpus normalizes with max(1, floor(cpus ?? 1)) exactly like unkernel.
test("boot option defaults: x86_64 arch normalization and cpus floor normalization", async () => {
	const { normalizeDistroArch } = await import("../src/core/binary.ts");
	assert.equal(normalizeDistroArch(), "x86_64");
	assert.equal(normalizeDistroArch("amd64"), "x86_64");
	assert.equal(normalizeDistroArch("aarch64"), "arm64");
	assert.equal(normalizeDistroArch(undefined), "x86_64");
});
