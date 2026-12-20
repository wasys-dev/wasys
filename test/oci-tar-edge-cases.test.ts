import assert from "node:assert/strict";
import test from "node:test";

import { extractTarLayerToFs, MemFs } from "../src/node.ts";

function headerBytes(opts: { name?: string; sizeField?: string; typeFlag?: string; linkName?: string }): Uint8Array {
	const h = new Uint8Array(512);
	if (opts.name) h.set(new TextEncoder().encode(opts.name.slice(0, 100)), 0);
	if (opts.sizeField) h.set(new TextEncoder().encode(opts.sizeField), 124);
	if (opts.typeFlag) h.set(new TextEncoder().encode(opts.typeFlag), 156);
	if (opts.linkName) h.set(new TextEncoder().encode(opts.linkName.slice(0, 100)), 157);
	h.set(new TextEncoder().encode("ustar\0"), 257);
	return h;
}

test("a corrupt negative octal size field terminates extraction instead of looping forever", () => {
	const fs = new MemFs();
	// "-00000000001" parses as -1 in base 8; the old code moved the cursor
	// backwards by 512 bytes and spun forever.
	const tar = new Uint8Array([...headerBytes({ name: "x", sizeField: "-00000000001", typeFlag: "0" }), ...new Uint8Array(512)]);
	const { filesExtracted } = extractTarLayerToFs(tar, fs);
	assert.equal(filesExtracted, 0, "corrupt header must not extract a file");
});

test("a garbage (non-octal) size field is treated as an empty entry, not a crash", () => {
	const fs = new MemFs();
	const tar = new Uint8Array([...headerBytes({ name: "y", sizeField: "zzzzzzzzzzzz", typeFlag: "0" }), ...new Uint8Array(512)]);
	assert.doesNotThrow(() => extractTarLayerToFs(tar, fs));
});

test("truncated tar stream (header without payload) extracts nothing and returns cleanly", () => {
	const fs = new MemFs();
	const header = headerBytes({ name: "big.bin", sizeField: "00000010000", typeFlag: "0" }); // claims 4096 bytes
	assert.doesNotThrow(() => extractTarLayerToFs(header, fs)); // no payload blocks follow
	assert.equal(fs.stat("/big.bin").size, 0, "clamped payload yields an empty file");
});

test("symlink entries store the link target as file content and never escape the root", () => {
	const fs = new MemFs();
	const tar = new Uint8Array([
		...headerBytes({ name: "etc/evil", typeFlag: "2", linkName: "/../../etc/shadow" }),
	]);
	const { filesExtracted } = extractTarLayerToFs(tar, fs);
	assert.equal(filesExtracted, 1);
	const data = new TextDecoder().decode(fs.readFile("/etc/evil"));
	assert.equal(data, "/../../etc/shadow", "the target is inert data, not a live link");
	// Nothing outside /etc was created.
	assert.throws(() => fs.stat("/shadow"));
});

test("hardlink entries (typeflag 1) are skipped without corrupting the archive walk", () => {
	const fs = new MemFs();
	const entry = (name: string, type: string, body = "") => {
		const out = new Uint8Array(1024);
		out.set(headerBytes({ name, typeFlag: type, sizeField: body.length.toString(8).padStart(11, "0") + "0" }));
		if (body) out.set(new TextEncoder().encode(body), 512);
		return out;
	};
	const tar = new Uint8Array([...entry("a", "0", "real"), ...entry("b", "1", "")]);
	const { filesExtracted } = extractTarLayerToFs(tar, fs);
	assert.equal(filesExtracted, 1, "only the regular file extracts");
	assert.equal(new TextDecoder().decode(fs.readFile("/a")).replace(/\0+$/, ""), "real");
});
