import assert from "node:assert/strict";
import test from "node:test";

import { HostFsBridge } from "../src/core/host-fs.ts";
import { MemFs } from "../src/core/fs.ts";

function setup() {
	const mfs = new MemFs();
	mfs.writeFile("/hello.txt", new TextEncoder().encode("world"));
	const bridge = new HostFsBridge();
	bridge.mount("/mnt", mfs, { readOnly: false });
	return { mfs, bridge };
}

test("unknown and missing ops return EINVAL instead of an undefined response", async () => {
	const { bridge } = setup();
	for (const req of [{ op: "bogus" }, {} as never, { op: 42 } as never]) {
		const res = await bridge.dispatch(req as never);
		assert.ok(res, "dispatch must always answer");
		assert.equal(res.ok, false);
		assert.equal(res.code, "EINVAL");
	}
});

test("read/write/mkdir/unlink round-trip through the bridge", async () => {
	const { bridge, mfs } = setup();
	const write = await bridge.dispatch({ op: "write", path: "/mnt/new.txt", data: new TextEncoder().encode("hi") });
	assert.equal(write.ok, true);
	assert.equal(new TextDecoder().decode(mfs.readFile("/new.txt")), "hi");
	const read = await bridge.dispatch({ op: "read", path: "/mnt/new.txt" });
	assert.equal(new TextDecoder().decode(read.data!), "hi");
	const stat = await bridge.dispatch({ op: "stat", path: "/mnt/new.txt" });
	assert.equal(stat.stat!.size, 2);
	const list = await bridge.dispatch({ op: "readdir", path: "/mnt" });
	assert.ok(list.entries!.includes("new.txt"));
	const unlink = await bridge.dispatch({ op: "unlink", path: "/mnt/new.txt" });
	assert.equal(unlink.ok, true);
	assert.throws(() => mfs.stat("/new.txt"), /ENOENT/);
});

test("write/unlink on a read-only mount answer EROFS; errors map to their errno codes", async () => {
	const mfs = new MemFs();
	mfs.writeFile("/f.txt", new TextEncoder().encode("x"));
	const bridge = new HostFsBridge();
	bridge.mount("/ro", mfs, { readOnly: true });
	const w = await bridge.dispatch({ op: "write", path: "/ro/other.txt", data: new Uint8Array(1) });
	assert.equal(w.code, "EROFS");
	const u = await bridge.dispatch({ op: "unlink", path: "/ro/f.txt" });
	assert.equal(u.code, "EROFS");
	// Reading is still fine.
	const r = await bridge.dispatch({ op: "read", path: "/ro/f.txt" });
	assert.equal(new TextDecoder().decode(r.data!), "x");
	// A path outside any mount answers ENOENT.
	const miss = await bridge.dispatch({ op: "stat", path: "/nowhere/f.txt" });
	assert.equal(miss.code, "ENOENT");
	// Reading a directory maps EISDIR through cleanly.
	const dir = await bridge.dispatch({ op: "read", path: "/ro" });
	assert.equal(dir.code, "EISDIR");
});

test("cross-mount rename answers EXDEV; same-mount rename works", async () => {
	const a = new MemFs(), b = new MemFs();
	a.writeFile("/one.txt", new TextEncoder().encode("1"));
	b.writeFile("/two.txt", new TextEncoder().encode("2"));
	const bridge = new HostFsBridge();
	bridge.mount("/a", a);
	bridge.mount("/b", b);
	const xdev = await bridge.dispatch({ op: "rename", oldPath: "/a/one.txt", newPath: "/b/two.txt" });
	assert.equal(xdev.code, "EXDEV");
	const same = await bridge.dispatch({ op: "rename", oldPath: "/a/one.txt", newPath: "/a/renamed.txt" });
	assert.equal(same.ok, true);
	assert.throws(() => a.stat("/one.txt"), /ENOENT/);
	assert.ok(a.stat("/renamed.txt"));
});

// ---- runner.ts binfmt/plan sanity ----

test("planBinaryExecution routes wasm directly and cross-arch ELFs through FEX", async () => {
	const { planBinaryExecution } = await import("../src/core/runner.ts");
	const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
	const planWasm = planBinaryExecution(wasm, "/tmp/mod.wasm", ["--x"]);
	assert.equal(planWasm.format, "wasm");
	assert.equal(planWasm.needsEmulation, false);
	assert.deepEqual(planWasm.argv, ["/tmp/mod.wasm", "--x"]);

	const elf = new Uint8Array(20);
	elf.set([0x7f, 0x45, 0x4c, 0x46], 0);
	elf[4] = 2; elf[5] = 1; elf[18] = 0x3e;
	const planElf = planBinaryExecution(elf, "/bin/app", ["-v"]);
	assert.equal(planElf.format, "x86_64");
	assert.equal(planElf.needsEmulation, true);
	assert.equal(planElf.interpreterPath, "/FEX");
	assert.deepEqual(planElf.argv, ["/FEX", "--", "/bin/app", "-v"]);

	// binfmt_misc marks the rule handled natively.
	const planBinfmt = planBinaryExecution(elf, "/bin/app", [], { binfmtMisc: true });
	// binfmt_misc routes through the guest's registered interpreter, so the
	// plan still flags emulation but adds no host-side interpreter prefix.
	assert.equal(planBinfmt.needsEmulation, true);
	assert.equal(planBinfmt.interpreterPath, undefined);
});

test("binfmt rules are well-formed and register riscv64/riscv32 distinctly", async () => {
	const { buildAllBinfmtMiscRules } = await import("../src/core/runner.ts");
	const rules = buildAllBinfmtMiscRules();
	assert.equal(rules.length, 6);
	const rv = rules.filter((r) => r.arch === "riscv64" || r.arch === "riscv32");
	assert.equal(rv.length, 2);
	assert.notEqual(rv[0]!.magic, rv[1]!.magic, "32/64-bit RISC-V differ by EI_CLASS");
	for (const rule of rules) {
		assert.ok(rule.registration.startsWith(`:${rule.name}:M:0:`));
		const magicLen = rule.magic.replace(/\\x[0-9a-f]{2}/gi, "Z").length;
		const maskLen = rule.mask.replace(/\\x[0-9a-f]{2}/gi, "Z").length;
		assert.equal(magicLen, 20, `${rule.arch} magic covers 20 bytes`);
		assert.equal(maskLen, 20, `${rule.arch} mask covers 20 bytes`);
	}
});
