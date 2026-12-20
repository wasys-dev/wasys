import assert from "node:assert/strict";
import test from "node:test";

import {
	parseOciImageConfig,
	planOciContainerBoot,
	pullOciImage,
	selectOciPlatformDescriptor,
} from "../src/node.ts";

// Multi-arch index offering both amd64 and arm64, like a real registry index.
const indexJson = JSON.stringify({
	schemaVersion: 2,
	mediaType: "application/vnd.oci.image.index.v1+json",
	manifests: [
		{
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			digest: "sha256:x64",
			size: 100,
			platform: { os: "linux", architecture: "amd64" },
		},
		{
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			digest: "sha256:arm64",
			size: 100,
			platform: { os: "linux", architecture: "arm64" },
		},
	],
});

function makeManifestJson(digestRef: string) {
	return JSON.stringify({
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: `sha256:cfg-${digestRef}`, size: 50 },
		layers: [
			{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: `sha256:layer-${digestRef}`, size: 1024 },
		],
	});
}

// Single-layer tar with one tiny file (uncompressed, as referenced above).
function oneFileTar(): Uint8Array {
	const enc = new TextEncoder();
	const blocks: Uint8Array[] = [];
	const hdr = new Uint8Array(512);
	hdr.set(enc.encode("etc/os-release"), 0);
	hdr.set(enc.encode("0000755\0"), 100);
	const data = enc.encode("ID=test\n");
	hdr.set(data.byteLength.toString(8).padStart(11, "0") + "\0", 124);
	hdr.set(enc.encode("ustar\0"), 257);
	let sum = 0;
	for (let i = 0; i < 512; i++) sum += hdr[i]!;
	hdr.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
	blocks.push(hdr, new Uint8Array(Math.ceil(data.byteLength / 512) * 512).fill(0).map((_, i) => data[i] ?? 0));
	blocks.push(new Uint8Array(1024));
	const out = new Uint8Array(blocks.reduce((a, b) => a + b.byteLength, 0));
	let off = 0;
	for (const b of blocks) {
		out.set(b, off);
		off += b.byteLength;
	}
	return out;
}

function mockRegistryFetch(requestedDigests: string[]): typeof globalThis.fetch {
	const cfgFor = (digest: string) =>
		JSON.stringify({
			architecture: digest === "sha256:arm64" ? "arm64" : "amd64",
			os: "linux",
			config: { Entrypoint: ["/bin/sh"], Cmd: ["-c", "echo ok"] },
		});
	return async (input) => {
		const url = String(input);
		if (url.endsWith("/manifests/3.21")) return new Response(indexJson, { status: 200 });
		for (const d of ["x64", "arm64"]) {
			if (url.endsWith(`/manifests/sha256:${d}`)) return new Response(makeManifestJson(d), { status: 200 });
		}
		const cfgMatch = /\/blobs\/(sha256:cfg-(x64|arm64))$/.exec(url);
		if (cfgMatch) return new Response(cfgFor(cfgMatch[1]!.replace("sha256:cfg-", "sha256:")), { status: 200 });
		const layerMatch = /\/blobs\/(sha256:layer-(x64|arm64))$/.exec(url);
		if (layerMatch) {
			requestedDigests.push(layerMatch[1]!);
			return new Response(oneFileTar(), { status: 200 });
		}
		return new Response("not found", { status: 404 });
	};
}

test("OCI: omitting arch defaults the multi-arch pull to amd64/x86_64", async () => {
	const requestedLayers: string[] = [];
	const pulled = await pullOciImage("alpine:3.21", { fetch: mockRegistryFetch(requestedLayers) });
	assert.equal(pulled.plan.guestArch, "x86_64");
	assert.ok(requestedLayers.includes("sha256:layer-x64"), `expected amd64 layer pull, got ${requestedLayers}`);
	assert.ok(!requestedLayers.includes("sha256:layer-arm64"), "arm64 layer must not be pulled by default");
});

test("OCI: explicit arch:'arm64' pulls and plans the arm64 image", async () => {
	const requestedLayers: string[] = [];
	const pulled = await pullOciImage("alpine:3.21", { arch: "arm64", fetch: mockRegistryFetch(requestedLayers) });
	assert.equal(pulled.plan.guestArch, "arm64");
	assert.ok(requestedLayers.includes("sha256:layer-arm64"), `expected arm64 layer pull, got ${requestedLayers}`);
});

test("OCI: selectOciPlatformDescriptor defaults to amd64 when no preferred arch", () => {
	const index = JSON.parse(indexJson);
	assert.equal(selectOciPlatformDescriptor(index)?.digest, "sha256:x64");
	assert.equal(selectOciPlatformDescriptor(index, "x86_64")?.digest, "sha256:x64");
	assert.equal(selectOciPlatformDescriptor(index, "arm64")?.digest, "sha256:arm64");
});

test("OCI: planOciContainerBoot defaults guestArch to x86_64 for amd64 configs and honors explicit overrides", () => {
	const amd64 = parseOciImageConfig(JSON.stringify({ architecture: "amd64", os: "linux", config: { Cmd: ["sh"] } }));
	assert.equal(planOciContainerBoot(amd64).guestArch, "x86_64");
	const arm64 = parseOciImageConfig(JSON.stringify({ architecture: "aarch64", os: "linux", config: { Cmd: ["sh"] } }));
	assert.equal(planOciContainerBoot(arm64).guestArch, "arm64");
	assert.equal(planOciContainerBoot(arm64, { arch: "x86_64" }).guestArch, "x86_64");
	assert.equal(planOciContainerBoot(amd64, { arch: "arm64" }).guestArch, "arm64");
});
