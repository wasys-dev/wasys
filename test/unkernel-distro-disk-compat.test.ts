import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	BlockFileDisk,
	DistroDisk,
	FileBase,
	checkSupportAsync,
	distroSpecOf,
	openBlockDisk,
	probeDistro,
	readAt,
	readOnlySpec,
} from "../src/node.ts";
import {
	DATA_DISK_FENCE,
	DATA_DISK_NAME,
	WEB_MEMORY_FALLBACK_MIB,
	autoMemoryMiBInfo,
	dataDiskStore,
	fencedIdentity,
	isFencedIdentity,
} from "../src/web.ts";

test("Unkernel MIT distro probing, specs, and BlockFileDisk/FileBase I/O", async () => {
	// Synthetic EROFS superblock at offset 1024 (magic 0xe0f5e1e2 LE)
	const head = new Uint8Array(4096);
	const dv = new DataView(head.buffer);
	dv.setUint32(1024, 0xe0f5e1e2, true);
	// UUID at 1024 + 48 (16 bytes) and volume name at 1024 + 64
	head[1024 + 48] = 0xab;
	head.set(new TextEncoder().encode("kwroot"), 1024 + 64);
	const probed = probeDistro(head);
	assert.ok(probed);
	assert.equal(probed.fs, "erofs");
	assert.equal(probed.label, "kwroot");

	const spec = readOnlySpec(distroSpecOf("https://example.com/alpine.erofs"));
	assert.equal(spec.kind, "http");
	assert.equal(spec.readOnly, true);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-disk-"));
	try {
		const imgPath = path.join(tmpDir, "disk.img");
		await fs.writeFile(imgPath, new Uint8Array(8192).fill(0x3c));
		const disk = await openBlockDisk(imgPath, { readOnly: true });
		assert.equal(disk.size, 8192);
		const buf = new Uint8Array(64);
		await disk.read(0, [buf]);
		assert.equal(buf[0], 0x3c);
		(disk as BlockFileDisk).close();

		const base = new FileBase(imgPath);
		const b2 = base.read(16, 32);
		assert.equal(b2[0], 0x3c);
		base.close();

		const fh = await fs.open(imgPath, "r");
		try {
			const r = new Uint8Array(8);
			assert.equal(readAt(fh.fd, r, 0), 8);
			assert.equal(r[0], 0x3c);
		} finally {
			await fh.close();
		}
		assert.equal(typeof DistroDisk, "function");
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Unkernel MIT support check, web disk helpers, and web memory auto-sizing", async () => {
	const report = await checkSupportAsync();
	assert.equal(typeof report.ok, "boolean");
	assert.equal(typeof report.memory64, "boolean");

	assert.equal(DATA_DISK_NAME, "kwdata");
	const fenced = fencedIdentity("id-1");
	assert.equal(fenced, `id-1${DATA_DISK_FENCE}`);
	assert.equal(isFencedIdentity(fenced), true);
	const ds = dataDiskStore(1024 * 1024);
	assert.ok(ds.identity.length > 0);
	await ds.store.close?.();

	assert.ok(WEB_MEMORY_FALLBACK_MIB.length > 0);
	const mem = autoMemoryMiBInfo();
	assert.ok(mem.mib > 0);
});
