// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { BootError } from "../src/core/load.ts";
import { nodeDistroSpec, nodePlatform, nodeReadFile } from "../src/node.ts";
import { webPlatform } from "../src/web.ts";

test("nodeReadFile reads paths and file: URLs, ignores http(s), and annotates missing bundled kernel", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "wasys-plat-"));
	try {
		const filePath = path.join(dir, "sample.bin");
		writeFileSync(filePath, Uint8Array.from([1, 2, 3, 4]));
		const bundledPath = path.join(dir, "vmlinux.wasm");
		const read = nodeReadFile(bundledPath);

		assert.deepEqual(await read(filePath), Uint8Array.from([1, 2, 3, 4]));
		assert.deepEqual(await read(pathToFileURL(filePath)), Uint8Array.from([1, 2, 3, 4]));
		assert.equal(read("https://example.com/vmlinux.wasm"), undefined);
		assert.equal(read(new URL("https://example.com/vmlinux.wasm")), undefined);

		await assert.rejects(
			() => Promise.resolve(read(bundledPath)),
			(err: unknown) =>
				err instanceof BootError &&
				err.stage === "download" &&
				err.message.includes("bundled kernel is missing"),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("nodeDistroSpec maps local paths, file: URLs, and http(s) URLs and rejects unknown schemes", () => {
	assert.deepEqual(nodeDistroSpec("/tmp/alpine.ext4"), {
		kind: "file",
		path: "/tmp/alpine.ext4",
		readOnly: true,
	});
	const fileUrl = pathToFileURL("/tmp/debian.ext4");
	assert.deepEqual(nodeDistroSpec(fileUrl), {
		kind: "file",
		path: "/tmp/debian.ext4",
		readOnly: true,
	});
	assert.deepEqual(nodeDistroSpec("https://cdn.example.com/rootfs.erofs"), {
		kind: "http",
		url: "https://cdn.example.com/rootfs.erofs",
		readOnly: true,
	});
	assert.throws(
		() => nodeDistroSpec("ftp://example.com/rootfs.erofs"),
		(err: unknown) => err instanceof BootError && err.stage === "boot",
	);
});

test("nodePlatform and webPlatform expose aligned Platform contracts", () => {
	const kernelUrl = pathToFileURL("/tmp/vmlinux.wasm");
	const np = nodePlatform(kernelUrl);
	assert.equal(np.name, "node");
	assert.equal(np.defaultKernel().href, kernelUrl.href);
	assert.ok(np.absoluteUrl("rootfs.img").startsWith("file://"));
	assert.equal(typeof np.spawnWorker, "function");
	assert.equal(typeof np.spawnCpu, "function");
	assert.equal(typeof np.spawnSampler, "function");
	assert.equal(typeof np.tailscale, "function");

	const webKernel = new URL("https://app.example.com/vmlinux.wasm");
	const wp = webPlatform(webKernel);
	assert.equal(wp.name, "web");
	assert.equal(wp.defaultKernel().href, webKernel.href);
	assert.ok(wp.defaultMemoryMiB() >= 256);
	assert.deepEqual(wp.defaultMemoryFallbackMiB, [256]);
	assert.deepEqual(wp.distroSpec("/images/alpine.erofs"), {
		kind: "http",
		url: "https://localhost/images/alpine.erofs",
		readOnly: true,
	});
});
