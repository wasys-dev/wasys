import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemFs, createKernel, nodeFs } from "../dist/node.js";

test("MemFs supports read/write/mkdir/readdir/stat/rename/unlink", () => {
	const mfs = new MemFs({ "/etc/hostname": "wasys\n" });
	assert.equal(new TextDecoder().decode(mfs.readFile("/etc/hostname")), "wasys\n");
	mfs.mkdir("/var/log", { recursive: true });
	mfs.writeFile("/var/log/app.log", new TextEncoder().encode("ok"));
	assert.deepEqual(mfs.readdir("/var/log"), ["app.log"]);
	assert.equal(mfs.stat("/var/log/app.log").size, 2);
	mfs.rename("/var/log/app.log", "/var/log/app2.log");
	assert.deepEqual(mfs.readdir("/var/log"), ["app2.log"]);
	mfs.unlink("/var/log/app2.log");
	assert.deepEqual(mfs.readdir("/var/log"), []);
});

test("nodeFs enforces root containment and mounts on KernelInstance", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-nodefs-"));
	try {
		fs.writeFileSync(path.join(tmpDir, "hello.txt"), "world");
		const nfs = nodeFs(tmpDir);
		const vm = await createKernel({
			arch: "arm64",
			mounts: { "/mnt/host": nfs },
		});
		assert.equal(vm.mounts.has("/mnt/host"), true);
		const data = await nfs.readFile("/hello.txt");
		assert.equal(new TextDecoder().decode(data), "world");
		await assert.rejects(async () => nfs.readFile("/../../etc/passwd"), /EACCES/);
		await vm.umount("/mnt/host");
		assert.equal(vm.mounts.has("/mnt/host"), false);
		await vm.stop();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
