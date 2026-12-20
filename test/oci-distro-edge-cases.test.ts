import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { DistroFetchError, fetchDistroFrom } from "../src/node/distro-fetch.ts";
import { extractTarLayerToFs, MemFs, pullOciImage } from "../src/node.ts";

// ---- helpers ----

/** Minimal ustar archive of text files: entries as [name, body] pairs. */
function tarOf(entries: Array<[name: string, body: string]>): Uint8Array {
	const blocks: Uint8Array[] = [];
	for (const [name, body] of entries) {
		const header = new Uint8Array(512);
		header.set(new TextEncoder().encode(name.slice(0, 100)), 0);
		header.set(new TextEncoder().encode(`${body.length.toString(8).padStart(11, "0")}0`), 124);
		header.set(new TextEncoder().encode("0"), 156); // typeflag: regular file
		header.set(new TextEncoder().encode("ustar\0"), 257);
		blocks.push(header);
		const payload = new Uint8Array(Math.ceil(body.length / 512) * 512);
		payload.set(new TextEncoder().encode(body));
		blocks.push(payload);
	}
	const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
	let at = 0;
	for (const b of blocks) { out.set(b, at); at += b.length; }
	return out;
}

const sha256 = (data: string) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

const CONFIG = JSON.stringify({ architecture: "arm64", os: "linux", config: { Cmd: ["echo", "hi"] } });
const LAYER = tarOf([["/hello.txt", "hello"]]);
const LAYER_TEXT = Buffer.from(LAYER).toString("latin1");

/** Registry serving an index -> manifest -> config/layer, with optional digest lies. */
function layerRegistryMock(opts: { badLayerDigest?: boolean; badConfigDigest?: boolean } = {}) {
	const layerDigest = opts.badLayerDigest ? "sha256:" + "0".repeat(64) : sha256(LAYER_TEXT);
	const configDigest = opts.badConfigDigest ? "sha256:" + "0".repeat(64) : sha256(CONFIG);
	const manifest = JSON.stringify({
		schemaVersion: 2,
		config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: configDigest, size: CONFIG.length },
		layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: layerDigest, size: LAYER.length }],
	});
	const index = JSON.stringify({
		schemaVersion: 2,
		manifests: [
			{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha256(manifest), size: manifest.length, platform: { os: "linux", architecture: "arm64" } },
			{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha256(manifest), size: manifest.length, platform: { os: "linux", architecture: "amd64" } },
		],
	});
	const manifestDigest = sha256(manifest);
	return (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith("/manifests/latest")) return new Response(index, { status: 200 });
		if (url.endsWith(`/manifests/${manifestDigest}`)) return new Response(manifest, { status: 200 });
		if (url.endsWith(`/blobs/${configDigest}`)) return new Response(CONFIG, { status: 200 });
		if (url.endsWith(`/blobs/${layerDigest}`)) return new Response(LAYER_TEXT, { status: 200 });
		return new Response("nope", { status: 404 });
	}) as typeof fetch;
}

// ---- extractTarLayerToFs: path traversal ----

test("tar layer entries with .. components stay under the guest root", () => {
	const fs = new MemFs();
	const tar = tarOf([
		["../../etc/escape", "bad"],
		["opt/../../etc/ok.txt", "fine"],
	]);
	const { filesExtracted } = extractTarLayerToFs(tar, fs);
	assert.equal(filesExtracted, 2);
	// ".." components are stripped (not resolved), so "opt/../../etc/ok.txt"
	// lands at /opt/etc/ok.txt — nothing can climb above the guest root.
	const text = (p: string) => new TextDecoder().decode(fs.readFile(p)).replace(/\0+$/, "");
	assert.equal(text("/etc/escape"), "bad");
	assert.equal(text("/opt/etc/ok.txt"), "fine");
});

// ---- pullOciImage: platform selection & digest verification ----

test("pullOciImage honors an explicit arch option", async () => {
	const pulled = await pullOciImage("example.com/img:latest", { fetch: layerRegistryMock(), arch: "arm64" });
	assert.equal(pulled.plan.guestArch, "arm64");
	assert.deepEqual(pulled.plan.argv, ["echo", "hi"]);
});

test("pullOciImage defaults to the amd64 index entry; the boot plan still follows the image config", async () => {
	const urls: string[] = [];
	const inner = layerRegistryMock();
	const mock = (async (input: RequestInfo | URL, init?: RequestInit) => {
		urls.push(String(input));
		return inner(input, init);
	}) as typeof fetch;
	const pulled = await pullOciImage("example.com/img:latest", { fetch: mock });
	// The index defaults to amd64, but the pulled manifest's config says arm64:
	// the plan follows the config architecture, as before.
	assert.equal(pulled.plan.guestArch, "arm64");
	assert.ok(urls.some((u) => u.includes("/blobs/")), "config and layer fetched");
});

test("pullOciImage rejects a layer whose bytes do not match its digest", async () => {
	await assert.rejects(
		() => pullOciImage("example.com/img:latest", { fetch: layerRegistryMock({ badLayerDigest: true }) }),
		/layer content digest mismatch/,
	);
});

test("pullOciImage rejects a config blob whose bytes do not match its digest", async () => {
	await assert.rejects(
		() => pullOciImage("example.com/img:latest", { fetch: layerRegistryMock({ badConfigDigest: true }) }),
		/image config content digest mismatch/,
	);
});

// ---- distro-fetch: corrupt cached index fallback ----

test("fetchDistroFrom reports a corrupt cached index as a DistroFetchError (no raw SyntaxError)", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "wd-root-"));
	const cache = mkdtempSync(path.join(tmpdir(), "wd-cache-"));
	writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
	const base = "http://127.0.0.1:1/no-such-release/";
	const tag = `url-${createHash("sha256").update(base).digest("hex").slice(0, 12)}`;
	const dir = path.join(cache, tag);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "distros.json"), "{ not json at all");
	try {
		await assert.rejects(
			() => fetchDistroFrom(root, "alpine", { releaseUrl: base, cacheDir: cache }),
			(e: unknown) =>
				e instanceof DistroFetchError &&
				(e as DistroFetchError).offline &&
				/cannot use the cached copy of distros\.json/.test((e as Error).message),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(cache, { recursive: true, force: true });
	}
});
