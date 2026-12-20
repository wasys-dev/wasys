import assert from "node:assert/strict";
import test from "node:test";

import { parseCliArgs } from "../src/cli.ts";
import { parseImageReference, parseOciImageConfig, parseOciManifest, pullOciImage } from "../src/node.ts";

// ---- OCI manifest / config parsing ----

test("parseOciManifest rejects non-JSON bodies with a clean error (no raw SyntaxError)", () => {
	assert.throws(() => parseOciManifest("<html>502 Bad Gateway</html>"), /Invalid OCI manifest: body is not valid JSON/);
	assert.throws(() => parseOciManifest(""), /Invalid OCI manifest: body is not valid JSON/);
	assert.throws(() => parseOciManifest('{"schemaVersion":2,"config":{}}'), /Invalid OCI manifest/); // layers missing
	assert.throws(() => parseOciManifest('{"schemaVersion":2,"config":{},"layers":"x"}'), /Invalid OCI manifest/); // layers not array
});

test("parseOciImageConfig rejects non-JSON bodies with a clean error", () => {
	assert.throws(() => parseOciImageConfig("oops{"), /Invalid OCI image config: body is not valid JSON/);
});

test("parseImageReference handles empty refs, digests, custom registries, and docker hub defaults", () => {
	assert.throws(() => parseImageReference("   "), /must be non-empty/);
	const digested = parseImageReference("alpine@sha256:abc");
	assert.equal(digested.isDigest, true);
	assert.equal(digested.reference, "sha256:abc");
	assert.equal(digested.repository, "library/alpine");
	const reg = parseImageReference("localhost:5000/my/img:v1");
	assert.equal(reg.registry, "localhost:5000");
	assert.equal(reg.repository, "my/img");
	assert.equal(reg.reference, "v1");
	const hub = parseImageReference("ubuntu");
	assert.equal(hub.registry, "registry-1.docker.io");
	assert.equal(hub.repository, "library/ubuntu");
	assert.equal(hub.reference, "latest");
});

function registryMock(responses: Array<{ match: RegExp; status: number; body: string; contentType?: string }>) {
	return (async (input: RequestInfo | URL) => {
		const url = String(input);
		for (const r of responses) {
			if (r.match.test(url)) {
				return new Response(r.body, {
					status: r.status,
					headers: { "content-type": r.contentType ?? "application/json" },
				});
			}
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
}

test("pullOciImage surfaces HTTP 404/500 as registry request failures (no raw JSON crash)", async () => {
	await assert.rejects(
		() => pullOciImage("alpine:3.21", { fetch: registryMock([{ match: /\/manifests\//, status: 404, body: '{"errors":[]}' }]) }),
		/OCI registry request failed \(404\)/,
	);
	await assert.rejects(
		() => pullOciImage("alpine:3.21", { fetch: registryMock([{ match: /\/manifests\//, status: 500, body: "boom" }]) }),
		/OCI registry request failed \(500\)/,
	);
});

test("pullOciImage reports non-JSON manifest bodies cleanly instead of a raw SyntaxError", async () => {
	await assert.rejects(
		() =>
			pullOciImage("alpine:3.21", {
				fetch: registryMock([{ match: /\/manifests\//, status: 200, body: "<html>rate limited</html>" }]),
			}),
		/Registry returned non-JSON manifest for alpine:3.21/,
	);
});

test("pullOciImage fails cleanly when the config blob is missing (404 on blobs)", async () => {
	const manifestJson = JSON.stringify({
		schemaVersion: 2,
		config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: "sha256:cfg", size: 10 },
		layers: [],
	});
	await assert.rejects(
		() =>
			pullOciImage("alpine:3.21", {
				fetch: registryMock([
					{ match: /\/manifests\/3\.21$/, status: 200, body: manifestJson },
					{ match: /\/blobs\//, status: 404, body: "nope" },
				]),
			}),
		/OCI registry request failed \(404\)/,
	);
});

// ---- CLI arg parsing edges ----

test("CLI rejects unknown flags, missing values, and malformed numeric specs", () => {
	assert.throws(() => parseCliArgs(["--nope"]), /Unknown option: --nope/);
	assert.throws(() => parseCliArgs(["--distro"]), /Missing value for --distro/);
	assert.throws(() => parseCliArgs(["--memory", "abc"]), /Invalid --memory/);
	assert.throws(() => parseCliArgs(["--memory", "0"]), /Invalid --memory/);
	assert.throws(() => parseCliArgs(["--cpus", "1.5"]), /Invalid --cpus/);
	assert.throws(() => parseCliArgs(["--timeout", "-1"]), /Invalid --timeout/);
	assert.throws(() => parseCliArgs(["--size", "big"]), /Invalid --size/);
});

test("CLI --mount validates <host:guest[:ro]> specs", () => {
	assert.throws(() => parseCliArgs(["--mount", "onlyhost"]), /Invalid --mount 'onlyhost'/);
	assert.throws(() => parseCliArgs(["--mount", ":guest"]), /Invalid --mount/);
	assert.throws(() => parseCliArgs(["--mount", "host:"]), /Invalid --mount/);
	assert.throws(() => parseCliArgs(["--mount", "host:guest:rw"]), /Invalid --mount mode 'rw', expected 'ro'/);
	const ok = parseCliArgs(["--mount", "/host:/guest:ro", "--mount", "/h2:/g2"]);
	assert.deepEqual(ok.mounts, [
		{ host: "/host", guest: "/guest", readOnly: true },
		{ host: "/h2", guest: "/g2", readOnly: false },
	]);
});

test("CLI x86_64 default arch preserved across --distro and --oci paths with explicit arm64 override", () => {
	const distro = parseCliArgs(["--distro", "alpine"]);
	assert.equal(distro.arch, undefined, "arch stays unset so the x86_64 default applies downstream");
	const oci = parseCliArgs(["--oci", "alpine:latest"]);
	assert.equal(oci.oci, "alpine:latest");
	assert.equal(oci.arch, undefined, "no explicit arch: downstream kernel options default to x86_64");
	const arm = parseCliArgs(["--oci", "alpine:latest", "--arch", "aarch64"]);
	assert.equal(arm.arch, "aarch64");
});
