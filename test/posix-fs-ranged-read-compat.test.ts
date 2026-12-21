// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { adaptPosixFsToHostFs } from "../src/core/fs.ts";
import { FsError, type Fs, type FsOpenFlags } from "../src/core/posix-fs.ts";

function fixture() {
	const size = 1 << 20;
	const opens: FsOpenFlags[] = [];
	const reads: [number, number][] = [];
	let closes = 0;
	const fs: Fs = {
		getattr: () => ({ type: "file", size }),
		readdir: () => [],
		open(path, flags) {
			opens.push(flags);
			return {
				read(offset, length) {
					reads.push([offset, length]);
					if (path === "/error") throw new FsError("EIO");
					return new Uint8Array(Math.min(512, length, Math.max(0, size - offset)));
				},
				close() { closes++; },
			};
		},
	};
	return { host: adaptPosixFsToHostFs(fs), opens, reads, size, closes: () => closes };
}

test("POSIX range reads issue one request and preserve short reads and EOF", async () => {
	const { host, opens, reads, size, closes } = fixture();
	assert.equal((await host.readRange!("/image", 0, 0)).length, 0);
	assert.equal(opens.length, 0);
	assert.equal((await host.readRange!("/image", 4096, 4096)).length, 512);
	assert.equal((await host.readRange!("/image", size, 4096)).length, 0);
	assert.deepEqual(reads, [[4096, 4096], [size, 4096]]);
	assert.equal(closes(), 2);
	await assert.rejects(async () => host.readRange!("/error", 0, 1), { code: "EIO" });
	assert.equal(closes(), 3);
});

test("POSIX mounts keep a single handle until release and reject reads after close", async () => {
	const { host, opens, reads, closes } = fixture();
	const reader = await host.openRead!("/image");
	await reader.read(2048, 512);
	await reader.read(0, 128);
	assert.deepEqual(opens, [{ read: true, write: false, truncate: false, append: false }]);
	assert.equal(closes(), 0);
	await reader.close();
	await reader.close();
	assert.equal(closes(), 1);
	await assert.rejects(async () => reader.read(1024, 1), { code: "EBADF" });
	assert.deepEqual(reads, [[2048, 512], [0, 128]]);
});
