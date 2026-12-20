import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AssetError, AssetResolver } from "@wasys-dev/core";
import { MemFs } from "../src/core/index.ts";
import { adaptFsToKernelFS, adaptHostFsToVirtioFS } from "../src/core/runtime-adapter.ts";
import { createNodeHostFs } from "../src/node.ts";

// ---- nodeFs (createNodeHostFs): symlink escape & readOnly ----

test("createNodeHostFs blocks symlink escapes outside the root for read/stat/openRead", async () => {
	const root = mkdtempSync(join(tmpdir(), "wasys-hostfs-"));
	try {
		writeFileSync(join(root, "inside.txt"), "ok");
		symlinkSync("/etc/hostname", join(root, "escape.txt"));
		symlinkSync("../outside", join(root, "dangling-escape"));
		const hostFs = createNodeHostFs(root);
		await assert.rejects(() => hostFs.readFile("/escape.txt"), /EACCES/);
		await assert.rejects(() => hostFs.readRange("/escape.txt", 0, 4), /EACCES/);
		// lstat (followFinal=false) reports the symlink itself without following it
		const st = await hostFs.stat("/escape.txt");
		assert.equal(st.type, "symlink");
		await assert.rejects(() => hostFs.readFile("/dangling-escape"), /EACCES/);
		// path traversal via .. escapes are refused outright
		await assert.rejects(() => hostFs.readFile("/../etc/hostname"), /EACCES/);
		// a symlink fully inside root resolves fine
		symlinkSync("inside.txt", join(root, "inside-link"));
		assert.equal(new TextDecoder().decode(await hostFs.readFile("/inside-link")), "ok");
	} finally {
		try { unlinkSync(join(root, "inside-link")); } catch {}
		rmSync(root, { recursive: true, force: true });
	}
});

test("createNodeHostFs refuses symlink creation whose target escapes the root", async () => {
	const root = mkdtempSync(join(tmpdir(), "wasys-hostfs-link-"));
	try {
		const hostFs = createNodeHostFs(root);
		await assert.rejects(() => hostFs.symlink("/etc/passwd", "/evil"), /EACCES/);
		await assert.rejects(() => hostFs.symlink("../../outside", "/evil2"), /EACCES/);
		await hostFs.symlink("inside.txt", "/ok-link");
		assert.equal(await hostFs.readlink("/ok-link"), "inside.txt");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createNodeHostFs readOnly mount enforces EROFS on every mutator", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "wasys-hostfs-ro-"));
	try {
		writeFileSync(join(root, "f.txt"), "data");
		mkdirSync(join(root, "d"));
		const hostFs = createNodeHostFs(root, { readOnly: true });
		const mutators: Array<[string, () => Promise<unknown>]> = [
			["writeFile", () => hostFs.writeFile("/new.txt", new Uint8Array([1]))],
			["writeRange", () => hostFs.writeRange("/f.txt", 0, new Uint8Array([1]))],
			["mkdir", () => hostFs.mkdir("/newdir")],
			["unlink", () => hostFs.unlink("/f.txt")],
			["rename", () => hostFs.rename("/f.txt", "/g.txt")],
			["symlink", () => hostFs.symlink("f.txt", "/link")],
		];
		for (const [name, op] of mutators) {
			await assert.rejects(op, /EROFS/, `${name} must refuse with EROFS`);
		}
		// reads still work
		assert.equal(new TextDecoder().decode(await hostFs.readFile("/f.txt")), "data");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---- adaptHostFsToVirtioFS: errno mapping & read-only mutator safety ----

const ERRNO: Record<string, number> = { EROFS: 30, EISDIR: 21, ENOTDIR: 20, ENOENT: 2, EACCES: 13, ENOTEMPTY: 39 };
class FakeFSError extends Error {
	errno: number;
	code: string;
	constructor(code: string, message?: string) {
		super(message ?? code);
		this.code = code;
		this.errno = ERRNO[code] ?? 5;
	}
}

test("adaptHostFsToVirtioFS maps MemFs errnos to POSIX FSError codes", async () => {
	const mfs = new MemFs({ "/dir/inner.txt": "i", "/f.txt": "f" });
	const vfs = adaptHostFsToVirtioFS(mfs, false, FakeFSError);
	// getattr on a missing node maps to ENOENT/2
	await assert.rejects(
		async () => vfs.getattr({ path: "/nope" }),
		(err: FakeFSError) => {
			assert.equal(err.code, "ENOENT");
			assert.equal(err.errno, 2);
			return true;
		},
	);
	// mkdir over an existing file maps to ENOTDIR/20 (from MemFs)
	await assert.rejects(
		() => vfs.mkdir!(vfs.root, "f.txt"),
		(err: FakeFSError) => err.code === "ENOTDIR",
	);
});

test("adaptHostFsToVirtioFS readOnly mutators throw clean EROFS (not TypeError)", async () => {
	const vfs = adaptHostFsToVirtioFS(new MemFs({ "/f.txt": "x" }), true, FakeFSError);
	const ops: Array<[string, () => Promise<unknown>]> = [
		["mkdir", () => vfs.mkdir!(vfs.root, "d")],
		["unlink", () => vfs.unlink!(vfs.root, "f.txt")],
		["rmdir", () => vfs.rmdir!(vfs.root, "d")],
		["create", () => vfs.create!(vfs.root, "n")],
		["write", () => vfs.write!(vfs.root, { path: "/f.txt" } as never, 0n, new Uint8Array([1]))],
		["setattr", () => vfs.setattr!(vfs.root, { size: 1n })],
		["symlink", () => vfs.symlink!(vfs.root, "l", "t")],
	];
	for (const [name, op] of ops) {
		await assert.rejects(
			op,
			(err: FakeFSError) => {
				assert.equal(err.code, "EROFS", `${name} must map to EROFS`);
				assert.equal(err.errno, 30);
				return true;
			},
			`${name} must not leak a raw TypeError`,
		);
	}
	// the underlying file is untouched
	const strFs = adaptFsToKernelFS(new MemFs({ "/f.txt": "x" }), true);
	const st = await strFs.getattr("/f.txt");
	assert.equal(st.size, 1n);
});

// ---- AssetResolver: corrupt SHA-256 / HTTP 500 ----

test("AssetResolver rejects corrupt downloads with AssetError('checksum')", async () => {
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		verifySha256: true,
		manifest: { "wasys-kernel": { sha256: "deadbeef".repeat(8) } },
		fetch: (async () => new Response(new Uint8Array([1, 2, 3, 4]).buffer, { status: 200 })) as typeof fetch,
	});
	await assert.rejects(
		() => resolver.resolveBytes("wasys-kernel"),
		(err: unknown) => {
			assert.ok(err instanceof AssetError);
			assert.equal((err as AssetError).code, "checksum");
			return true;
		},
	);
});

test("AssetResolver accepts downloads whose SHA-256 matches the manifest", async () => {
	const { createHash } = await import("node:crypto");
	const bytes = new Uint8Array([9, 8, 7, 6]);
	const sha = createHash("sha256").update(bytes).digest("hex");
	const resolver = new AssetResolver({
		verifySha256: true,
		manifest: { "virgl-wasm": { sha256: sha } },
		fetch: (async () => new Response(bytes.buffer, { status: 200 })) as typeof fetch,
	});
	const got = await resolver.resolveBytes("virgl-wasm");
	assert.deepEqual(new Uint8Array(got.bytes), bytes);
});

test("AssetResolver maps HTTP 500 to AssetError('download') naming the asset and status", async () => {
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		offline: false,
		fetch: (async () => new Response("boom", { status: 500 })) as typeof fetch,
	});
	await assert.rejects(
		() => resolver.resolveBytes("naga-wasm"),
		(err: unknown) => {
			assert.ok(err instanceof AssetError);
			assert.equal((err as AssetError).code, "download");
			assert.ok(String((err as AssetError).message).includes("500"));
			return true;
		},
	);
});

test("AssetResolver honors a valid custom manifest patch and exposes it via describeAssets", () => {
	const resolver = new AssetResolver({
		baseUrl: "https://mirror.example.test/x/",
		manifest: { "wasys-kernel": { filename: "custom-kernel.wasm" } },
	});
	const desc = resolver.describeAssets().find((d) => d.kind === "wasys-kernel")!;
	assert.equal(desc.filename, "custom-kernel.wasm");
	assert.equal(desc.resolvedUrl, "https://mirror.example.test/x/custom-kernel.wasm");
});
