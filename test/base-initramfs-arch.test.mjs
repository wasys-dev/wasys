import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
	assertInitramfsArch, baseInitramfsCacheKey, isCachedCpioFresh, normalizeBaseArch, packReproducibleCpio, readInitramfsEntries,
} from "../scripts/build-base-initramfs.mjs";
import { appendBenchToCpio, resolveCpio } from "./bench-vs-unkernel.mjs";

function entry(name, data, mode) {
	const nameBytes = Buffer.from(name + "\0");
	const header = Buffer.alloc(110, 0x30);
	header.write("070701");
	const fields = [1, mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, nameBytes.length, 0];
	fields.forEach((v, i) => header.write(v.toString(16).padStart(8, "0"), 6 + i * 8));
	const pad = (n) => Buffer.alloc((4 - n % 4) % 4);
	return Buffer.concat([header, nameBytes, pad(110 + nameBytes.length), data, pad(data.length)]);
}

function elf(machine) {
	const b = Buffer.alloc(64);
	b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
	b.writeUInt16LE(machine, 18);
	return b;
}

function archive(machine, benchMachine = machine) {
	return Buffer.concat([
		entry("./bin/true", Buffer.from("busybox"), 0xa1ff),
		entry("./bin/echo", Buffer.from("/bin/busybox"), 0xa1ff),
		entry("./bin/busybox", elf(machine), 0x81ed),
		...(benchMachine === null ? [] : [entry("./bin/cpu50m", elf(benchMachine), 0x81ed)]),
		entry("TRAILER!!!", Buffer.alloc(0), 0),
	]);
}

function stampCache(file, options) {
	const imageHash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
	fs.writeFileSync(`${file}.meta.json`, JSON.stringify({ key: baseInitramfsCacheKey(options), imageHash }));
}

test("architecture aliases and invalid values", () => {
	assert.equal(normalizeBaseArch("aarch64"), "arm64");
	assert.equal(normalizeBaseArch("amd64"), "x86_64");
	assert.throws(() => normalizeBaseArch("riscv64"), /Unsupported/);
});

test("resolve final applet symlinks and check every requested ELF", () => {
	const required = ["/bin/true", "/bin/echo", "/bin/cpu50m"];
	assert.equal(assertInitramfsArch(archive(183), "arm64", required), true);
	assert.equal(assertInitramfsArch(gzipSync(archive(62)), "x86_64", required), true);
	assert.throws(() => assertInitramfsArch(archive(183, 62), "arm64", required), /cpu50m/);
	assert.throws(() => assertInitramfsArch(archive(62), "arm64"), /Wrong ELF/);
});

test("reject duplicate paths and concatenated archives", () => {
	const duplicate = Buffer.concat([
		entry("./bin/true", elf(62), 0x81ed),
		entry("bin/true", elf(183), 0x81ed),
		entry("TRAILER!!!", Buffer.alloc(0), 0),
	]);
	assert.throws(() => readInitramfsEntries(duplicate), /duplicate/);
	assert.throws(() => readInitramfsEntries(Buffer.concat([archive(62), archive(183)])), /after newc trailer/);
});

test("a fresh cache is rejected when its architecture or bench differs", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-arch-test-"));
	try {
		const p = path.join(dir, "base.cpio");
		const rootfsTemplate = path.join(dir, "rootfs");
		fs.mkdirSync(rootfsTemplate);
		fs.writeFileSync(p, archive(183, 62));
		assert.equal(isCachedCpioFresh(p, [rootfsTemplate], "arm64"), false, "unstamped cache");
		stampCache(p, { arch: "arm64", rootfsTemplate });
		assert.equal(isCachedCpioFresh(p, [rootfsTemplate], "arm64"), true);
		assert.equal(isCachedCpioFresh(p, [rootfsTemplate], "x86_64"), false);
		assert.equal(isCachedCpioFresh(p, [rootfsTemplate], "arm64", ["/bin/cpu50m"]), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("base resolution rejects swapped architecture caches in both directions", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-cache-swap-"));
	try {
		const rootfsTemplate = path.join(dir, "rootfs");
		fs.mkdirSync(rootfsTemplate);
		const x86 = path.join(dir, "base-x86_64.cpio");
		const arm = path.join(dir, "base-arm64.cpio");
		fs.writeFileSync(x86, archive(62, null));
		fs.writeFileSync(arm, archive(183, null));
		stampCache(x86, { arch: "x86_64", rootfsTemplate });
		stampCache(arm, { arch: "arm64", rootfsTemplate });
		for (const [arch, wrong, expected] of [["arm64", x86, arm], ["x86_64", arm, x86]]) {
			const result = await resolveCpio(arch, { baseCandidate: wrong, workDir: dir, rootfsTemplate });
			assert.equal(result.cpioPath, expected);
			assert.equal(result.built, false);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("cache keys include BusyBox content and path, tools selection, SDK and rootfs contents", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-key-"));
	try {
		const rootfsTemplate = path.join(dir, "rootfs");
		fs.mkdirSync(rootfsTemplate);
		const a = path.join(dir, "bb-a"), b = path.join(dir, "bb-b");
		fs.writeFileSync(a, elf(183));
		fs.writeFileSync(b, elf(183));
		const opts = { arch: "arm64", rootfsTemplate, wasm64SdkStore: path.join(dir, "sdk-a") };
		const key = baseInitramfsCacheKey({ ...opts, busyboxPath: a });
		assert.notEqual(key, baseInitramfsCacheKey({ ...opts, busyboxPath: b }));
		assert.notEqual(key, baseInitramfsCacheKey({ ...opts, busyboxPath: a, wasm64SdkStore: path.join(dir, "sdk-b") }));
		fs.writeFileSync(a, Buffer.concat([elf(183), Buffer.from("changed")]));
		assert.notEqual(key, baseInitramfsCacheKey({ ...opts, busyboxPath: a }));
		const updated = baseInitramfsCacheKey({ ...opts, busyboxPath: a });
		fs.writeFileSync(path.join(rootfsTemplate, "config"), "new");
		assert.notEqual(updated, baseInitramfsCacheKey({ ...opts, busyboxPath: a }));
		assert.notEqual(key, baseInitramfsCacheKey({ ...opts, busyboxPath: "" }));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("SDK cache keys resolve Nix links only inside the selected store", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-sdk-key-"));
	try {
		const rootfsTemplate = path.join(dir, "rootfs");
		const sdk = path.join(dir, "store");
		const sdkPackage = "hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64";
		const bin = path.join(sdk, sdkPackage, "bin");
		const wrapperDir = path.join(sdk, "wrapper", "bin");
		fs.mkdirSync(rootfsTemplate);
		fs.mkdirSync(bin, { recursive: true });
		fs.mkdirSync(wrapperDir, { recursive: true });
		fs.mkdirSync(path.join(sdk, "config"));
		const wrapper = path.join(wrapperDir, "compiler");
		const config = path.join(sdk, "config", "driver.cfg");
		fs.symlinkSync("/nix/store/wrapper/bin", path.join(sdk, "wrapper-bin"));
		fs.symlinkSync("/nix/store/wrapper-bin/compiler", path.join(bin, "wasm-linux-dlopen-cc"));
		fs.writeFileSync(wrapper, "#!/bin/sh\nexec clang '--config=/nix/store/config/driver.cfg' \"$@\"\n");
		fs.writeFileSync(config, "target-a");
		const opts = { arch: "arm64", rootfsTemplate, wasm64SdkStore: sdk, busyboxPath: "" };
		const key = () => baseInitramfsCacheKey(opts);
		const original = key();
		fs.writeFileSync(path.join(sdk, "unrelated"), "ignored");
		assert.equal(key(), original);
		fs.writeFileSync(config, "target-b");
		const configChanged = key();
		assert.notEqual(configChanged, original);
		fs.appendFileSync(wrapper, "# changed\n");
		assert.notEqual(key(), configChanged);
		fs.unlinkSync(path.join(sdk, "wrapper-bin"));
		fs.symlinkSync("wrapper/bin", path.join(sdk, "wrapper-bin"));
		assert.doesNotThrow(key);
		fs.unlinkSync(path.join(sdk, "wrapper-bin"));
		fs.symlinkSync(dir, path.join(sdk, "wrapper-bin"));
		assert.throws(key, /escapes selected store/);
		fs.unlinkSync(path.join(sdk, "wrapper-bin"));
		fs.symlinkSync("../../", path.join(sdk, "wrapper-bin"));
		assert.throws(key, /escapes selected store/);
		fs.unlinkSync(path.join(sdk, "wrapper-bin"));
		fs.symlinkSync("/nix/store/wrapper-bin", path.join(sdk, "wrapper-bin"));
		assert.throws(key, /Too many SDK symlinks/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("newc packing normalizes order, ownership, modes and timestamps", {
	skip: spawnSync("cpio", ["--version"]).status !== 0 || spawnSync("gzip", ["--version"]).status !== 0,
}, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-newc-"));
	try {
		const outputs = [];
		for (const [index, order] of [["z", "a"], ["a", "z"]].entries()) {
			const root = path.join(dir, `root-${index}`);
			fs.mkdirSync(root);
			fs.mkdirSync(path.join(root, "tmp"));
			for (const name of order) {
				const file = path.join(root, name);
				fs.writeFileSync(file, name);
				fs.chmodSync(file, index ? 0o700 : 0o755);
				fs.utimesSync(file, 100 + index, 100 + index);
			}
			fs.symlinkSync("a", path.join(root, "link"));
			const out = path.join(dir, `image-${index}`);
			packReproducibleCpio(root, out);
			const bytes = fs.readFileSync(out);
			outputs.push(bytes);
			let pos = 0;
			const names = [];
			while (pos + 110 <= bytes.length) {
				const field = (n) => parseInt(bytes.toString("ascii", pos + 6 + 8 * n, pos + 14 + 8 * n), 16);
				const mode = field(1), size = field(6), namesize = field(11);
				const name = bytes.toString("utf8", pos + 110, pos + 110 + namesize - 1);
				assert.equal(field(2), 0);
				assert.equal(field(3), 0);
				assert.equal(field(5), 0);
				if (name === "TRAILER!!!") break;
				names.push(name);
				if (name === "a" || name === "z") assert.equal(mode, 0o100755);
				if (name === "tmp") assert.equal(mode, 0o041777);
				if (name === "link") assert.equal(mode, 0o120777);
				const dataStart = Math.ceil((pos + 110 + namesize) / 4) * 4;
				pos = Math.ceil((dataStart + size) / 4) * 4;
			}
			assert.deepEqual(names, [".", "a", "link", "tmp", "z"]);
			packReproducibleCpio(root, `${out}.gz`, true);
		}
		assert.deepEqual(outputs[0], outputs[1]);
		assert.deepEqual(fs.readFileSync(path.join(dir, "image-0.gz")), fs.readFileSync(path.join(dir, "image-1.gz")));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("bench splice validates inputs, invalidates stale output and rejects collisions", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-splice-"));
	const names = ["cpu50m", "crc4m", "memcpy64m", "fsrw", "pipe4m"];
	try {
		const base = path.join(dir, "base.cpio");
		const bins = path.join(dir, "bins");
		fs.mkdirSync(bins);
		fs.writeFileSync(base, gzipSync(archive(183, null)));
		for (const name of names) fs.writeFileSync(path.join(bins, name), elf(183));
		const opts = { workDir: dir, reuse: true };
		const output = await appendBenchToCpio("arm64", base, bins, opts);
		const required = ["/bin/true", "/bin/echo", ...names.map((n) => `/bin/${n}`)];
		assertInitramfsArch(fs.readFileSync(output), "arm64", required);
		fs.writeFileSync(output, "corrupt");
		await appendBenchToCpio("arm64", base, bins, opts);
		assertInitramfsArch(fs.readFileSync(output), "arm64", required);
		fs.writeFileSync(path.join(bins, "pipe4m"), elf(62));
		await assert.rejects(appendBenchToCpio("arm64", base, bins, opts), /pipe4m/);
		fs.writeFileSync(path.join(bins, "pipe4m"), elf(183));
		fs.writeFileSync(base, archive(183));
		await assert.rejects(appendBenchToCpio("arm64", base, bins, opts), /already contains bin\/cpu50m/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
