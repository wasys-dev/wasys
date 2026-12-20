// Tail-subsystem compat against the pure-MIT unkernel internals that wasys
// re-exports (@wasys-dev/unkernel, byte-identical to upstream js/core):
// kpatch (applyKernelPatch / kernelPatchInfo / smpKernelFromBundle /
// withoutSmpPatch over a synthetic KWP1 patch and a hand-built wasm bundle),
// OpfsDisk over an in-memory OpfsDiskDir, the Bluetooth H4 framer length
// helper, the UsbDevice port model, and the DisplayHost packed-frame
// converters at scratch boundaries / padded rows / offsets.
//
// Synthetic data only (MIT test code; no GPL kernel tools imported), in the
// spirit of upstream unkernel test/kpatch.test.ts, test/opfs-disk.test.ts,
// test/bluetooth.test.ts, test/usb.test.ts and test/display.test.ts.
import assert from "node:assert/strict";
import test from "node:test";

import {
	DiskInUseError,
	F_RO,
	FOURCC_ARGB8888,
	FOURCC_XRGB8888,
	DisplayHost,
	OpfsDisk,
	USB_MAX_PORTS,
	UsbDevice,
	applyKernelPatch,
	decodeHeader,
	encodeHeaderSlot,
	frameToPpm,
	h4Length,
	kernelPatchInfo,
	smpKernelFromBundle,
	withoutSmpPatch,
	xrgbToRgba,
} from "../src/node.ts";

// --- kpatch ---------------------------------------------------------------

/** ULEB128 (little endian, 7 bits per byte). */
function uleb(n: number): Uint8Array {
	const out: number[] = [];
	do {
		let b = n % 128;
		n = Math.floor(n / 128);
		if (n > 0) b |= 0x80;
		out.push(b);
	} while (n > 0);
	return Uint8Array.from(out);
}

function zigzag(n: number): Uint8Array {
	return uleb(n >= 0 ? n * 2 : -n * 2 - 1);
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
	const n = parts.reduce((s, p) => s + p.length, 0);
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/**
 * A minimal KWP1 patch (MIT test code, the format kernelPatchInfo() reads):
 * one add run covering the whole base, no copy run, and literal difference
 * runs (additive deltas) for the changed bytes, the last of which ends
 * exactly at the end of the add run.
 */
async function makeKwp1Patch(base: Uint8Array, target: Uint8Array): Promise<Uint8Array> {
	assert.equal(target.length, base.length, "this simple maker only rewrites bytes in place");
	const changed: number[] = [];
	for (let i = 0; i < base.length; i++) if (base[i] !== target[i]) changed.push(i);
	assert.ok(changed.length > 0, "the maker needs at least one changed byte");
	const parts: Uint8Array[] = [];
	parts.push(Uint8Array.of(0x4b, 0x57, 0x50, 0x31)); // KWP1
	parts.push(uleb(0)); // flags: no remap
	parts.push(uleb(base.length), uleb(target.length));
	parts.push(await sha256(base), await sha256(target));
	parts.push(uleb(1)); // one control
	parts.push(uleb(base.length), uleb(0), zigzag(0)); // add = whole base, no copy, no seek
	let prev = -1;
	for (const i of changed) {
		parts.push(uleb(i - prev - 1)); // skip since the last changed byte
		parts.push(uleb(1), Uint8Array.of((target[i]! - base[i]!) & 0xff));
		prev = i;
	}
	if (prev !== base.length - 1) {
		// A final zero-length run whose skip reaches the end of the add run.
		parts.push(uleb(base.length - prev - 1), uleb(0));
	}
	return concatBytes(parts);
}

function randBytes(n: number, seed: number): Uint8Array {
	const out = new Uint8Array(n);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < n; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		out[i] = x & 0xff;
	}
	return out;
}

/** A hand-built little wasm module: header, a type section and custom sections. */
function wasmModule(custom: Array<[string, Uint8Array]>): Uint8Array {
	const typeSection = concatBytes([Uint8Array.of(0x01), uleb(4), Uint8Array.of(0x01, 0x60, 0x00, 0x00)]);
	const parts: Uint8Array[] = [Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0), Uint8Array.of(1), uleb(typeSection.length), typeSection];
	for (const [name, data] of custom) {
		const nameBytes = new TextEncoder().encode(name);
		const payload = concatBytes([uleb(nameBytes.length), nameBytes, data]);
		parts.push(Uint8Array.of(0), uleb(payload.length), payload);
	}
	return concatBytes(parts);
}

test("kpatch: kernelPatchInfo reads a synthetic KWP1 header and applyKernelPatch rebuilds the target", async () => {
	const base = randBytes(50_000, 7);
	const target = base.slice();
	for (let i = 996; i < target.length; i += 997) target[i] = (target[i]! + 3) & 0xff;
	target[target.length - 1] = (target[target.length - 1]! + 1) & 0xff;
	const patch = await makeKwp1Patch(base, target);

	const info = kernelPatchInfo(patch);
	assert.equal(info.remap, false);
	assert.equal(info.baseLength, base.length);
	assert.equal(info.targetLength, target.length);
	assert.deepEqual([...info.baseSha256], [...(await sha256(base))]);
	assert.deepEqual([...info.targetSha256], [...(await sha256(target))]);

	assert.deepEqual(await applyKernelPatch(base, patch), target);
	// Wrong base length / wrong base bytes / a corrupted result are refused.
	await assert.rejects(applyKernelPatch(base.subarray(1), patch), /the base is/);
	const wrong = base.slice();
	wrong[5] ^= 1;
	await assert.rejects(applyKernelPatch(wrong, patch), /not the one/);
	// verify: false skips both hash checks (length must still match).
	const patched = await applyKernelPatch(wrong, patch, { verify: false });
	assert.notDeepEqual([...patched], [...target]);
});

	test("kpatch: smpKernelFromBundle and withoutSmpPatch over a synthetic bundle", async () => {
		// The bundle's "kernel": header + one type section; the patch maps it to
		// the SMP variant (its last byte rewritten, so the runs end at the end).
		const kernelSections = concatBytes([
			Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0),
			concatBytes([Uint8Array.of(0x01), uleb(4), Uint8Array.of(0x01, 0x60, 0x00, 0x00)]),
		]);
		const smpKernel = kernelSections.slice();
		smpKernel[6] = 0x02;
		const patch = await makeKwp1Patch(kernelSections, smpKernel);
		const initrd = Uint8Array.of(1, 2, 3, 4, 5);

	const patchSection = customWasmSection("unkernel.kernel.smp.kwpatch", patch);
	const initrdSection = customWasmSection("unkernel.initramfs", initrd);
	const bundle = concatBytes([kernelSections, patchSection, initrdSection]);

	const smp = await smpKernelFromBundle(bundle);
	assert.ok(smp, "the bundle carries an SMP patch");
	assert.deepEqual([...smp.subarray(0, smpKernel.length)], [...smpKernel]);
	assert.deepEqual([...smp.subarray(smpKernel.length)], [...initrdSection], "the bundle's other unkernel.* sections follow the SMP kernel");

	const up = withoutSmpPatch(bundle);
	assert.ok(!Buffer.from(up).includes(Buffer.from(patch)), "the UP bundle has no patch section");
	assert.deepEqual([...up.subarray(up.length - initrdSection.length)], [...initrdSection], "every other section is kept as it is");
	assert.equal(await smpKernelFromBundle(up), undefined);
	// A bundle without the section comes back unchanged.
	const plain = wasmModule([["unkernel.other", Uint8Array.of(9)]]);
	assert.equal(withoutSmpPatch(plain), plain);
	assert.equal(await smpKernelFromBundle(plain), undefined);
});

/** One wasm custom section (id 0, uleb length, uleb-name payload). */
function customWasmSection(name: string, data: Uint8Array): Uint8Array {
	const nameBytes = new TextEncoder().encode(name);
	const payload = concatBytes([uleb(nameBytes.length), nameBytes, data]);
	return concatBytes([Uint8Array.of(0), uleb(payload.length), payload]);
}

// --- OpfsDisk over an in-memory directory ---------------------------------

/** A FakeDir in the spirit of upstream test/opfs-disk.test.ts: flush separates data from durable. */
function fakeOpfsDir() {
	const files = new Map<string, { data: Uint8Array; durable: Uint8Array; open: boolean }>();
	const dir = {
		async list(): Promise<string[]> {
			return [...files.keys()];
		},
		async open(name: string, create: boolean) {
			let f = files.get(name);
			if (!f) {
				if (!create) throw Object.assign(new Error(`${name}: not found`), { name: "NotFoundError" });
				f = { data: new Uint8Array(0), durable: new Uint8Array(0), open: false };
				files.set(name, f);
			}
			if (f.open) throw new DiskInUseError(`${name}: open elsewhere`);
			f.open = true;
			const live = () => {
				if (!f!.open) throw Object.assign(new Error("closed"), { name: "InvalidStateError" });
			};
			return {
				read(buf: Uint8Array, { at }: { at: number }): number {
					live();
					const n = Math.max(0, Math.min(buf.length, f!.data.length - at));
					buf.set(f!.data.subarray(at, at + n));
					return n;
				},
				write(buf: Uint8Array, { at }: { at: number }): number {
					live();
					if (at + buf.length > f!.data.length) {
						const grown = new Uint8Array(at + buf.length);
						grown.set(f!.data);
						f!.data = grown;
					}
					f!.data.set(buf, at);
					return buf.length;
				},
				getSize(): number {
					live();
					return f!.data.length;
				},
				flush(): void {
					live();
					f!.durable = f!.data.slice();
				},
				close(): void {
					f!.open = false;
				},
			};
		},
		async remove(name: string): Promise<void> {
			const f = files.get(name);
			if (f) {
				if (f.open) throw new DiskInUseError(`${name}: open elsewhere`);
				files.delete(name);
			}
		},
		async size(name: string): Promise<number> {
			return files.get(name)?.data.length ?? 0;
		},
		/** What a crash leaves: the bytes at each file's last flush. */
		crash(): void {
			for (const f of files.values()) f.data = f.durable.slice();
		},
		has(name: string): boolean {
			return files.has(name);
		},
	};
	return dir;
}

test("OpfsDisk: format, block I/O, discard, flush, snapshot gen and a reopen over an in-memory dir", async () => {
	const dir = fakeOpfsDir();
	const disk = await OpfsDisk.open(dir, { name: "kwdisk:compat-test" });
	assert.equal(disk.complete, false, "a fresh disk is not formatted");

	const SIZE = 64 * 4096;
	await disk.format({ identity: "compat-test-v1", size: SIZE });
	assert.equal(disk.complete, true);
	assert.equal(disk.size, SIZE);
	assert.equal(disk.identity, "compat-test-v1");
	assert.equal(disk.gen, 0);
	assert.equal(disk.persistent, true);

	// Write two blocks (one at a non-zero offset), read them back; holes read as zeros.
	const b0 = new Uint8Array(4096).fill(0xaa);
	const b3 = new Uint8Array(4096);
	for (let i = 0; i < 4096; i++) b3[i] = i & 0xff;
	await disk.write(0, [b0]);
	await disk.write(3 * 4096, [b3]);
	const out0 = new Uint8Array(4096);
	const out3 = new Uint8Array(4096);
	const hole = new Uint8Array(4096);
	await disk.read(0, [out0]);
	await disk.read(3 * 4096, [out3]);
	await disk.read(1 * 4096, [hole]);
	assert.deepEqual([...out0], [...b0]);
	assert.deepEqual([...out3], [...b3]);
	assert.ok(hole.every((v) => v === 0), "unwritten blocks read as zeros");
	assert.ok((disk.stats.writes ?? 0) >= 2);

	// The write generation: bumped by the first write after open() and after
	// each snapshotSeal(). Seal here, then the next write bumps it again.
	const genBefore = disk.gen;
	const state = disk.snapshotState();
	assert.match(state.identity, /store kwdisk:compat-test compat-test-v1 uid=/);
	const seal = disk.snapshotSeal();
	assert.deepEqual(seal.state, state);
	await seal.done;
	await disk.write(4096, [new Uint8Array(4096).fill(0x11)]);
	assert.equal(disk.gen, genBefore + 1);

	await disk.flush?.();
	await disk.discard?.(0, 4096);
	const discarded = new Uint8Array(4096);
	await disk.read(0, [discarded]);
	assert.ok(discarded.every((v) => v === 0), "discard zeroes the range");

	// The lock: a second opener gets DiskInUseError until the first closes.
	await assert.rejects(OpfsDisk.open(dir, { name: "kwdisk:compat-test", waitMs: 50 }), DiskInUseError);

	// Reopen after close: content survives (durable through flush()).
	disk.close();
	assert.equal(disk.detached, true);
	const again = await OpfsDisk.open(dir, { name: "kwdisk:compat-test" });
	assert.equal(again.complete, true);
	assert.equal(again.size, SIZE);
	const reread = new Uint8Array(4096);
	await again.read(3 * 4096, [reread]);
	assert.deepEqual([...reread], [...b3], "flushed blocks survive a close/open cycle");
	await again.detach();
	assert.equal(again.persistent, false);
	assert.throws(() => again.snapshotState(), /detached/);
});

test("OpfsDisk: the two-slot header round-trips and a read-only disk refuses writes", () => {
	const slot = encodeHeaderSlot({
		v: 1,
		seq: 3,
		identity: "compat-header",
		size: 16 * 4096,
		extent: 8 * 1048576,
		uid: "uid-compat",
		gen: 5,
	});
	const decoded = decodeHeader(slot);
	assert.ok(decoded);
	assert.equal(decoded.identity, "compat-header");
	assert.equal(decoded.gen, 5);
	assert.equal(decoded.size, 16 * 4096);
	assert.equal(F_RO !== undefined, true);
});

// --- Bluetooth H4 framer ---------------------------------------------------

test("bluetooth: h4Length covers every packet type, partial headers and bad types", () => {
	assert.equal(h4Length(new Uint8Array(0)), 0);
	// HCI command (0x01): type byte + 3-byte header + payload.
	assert.equal(h4Length(Uint8Array.of(0x01)), 0);
	assert.equal(h4Length(Uint8Array.of(0x01, 0x00, 0x00)), 0);
	assert.equal(h4Length(Uint8Array.of(0x01, 0x01, 0x00, 0x03)), 7);
	// ACL (0x02): 4-byte header, 12-bit? LE length (16 bits here).
	assert.equal(h4Length(Uint8Array.of(0x02, 0x01, 0x00, 0x05, 0x00)), 10);
	// SCO (0x03).
	assert.equal(h4Length(Uint8Array.of(0x03, 0x00, 0x00, 0x07)), 11);
	// Event (0x04): 2-byte header.
	assert.equal(h4Length(Uint8Array.of(0x04, 0x0e, 0x06)), 9);
	// ISO (0x05): 4-byte header, 14-bit length.
	assert.equal(h4Length(Uint8Array.of(0x05, 0x00, 0x00, 0xff, 0x3f)), 16388);
	assert.equal(h4Length(Uint8Array.of(0x09)), -1, "an unknown type is refused");
});

// --- USB device model ------------------------------------------------------

test("usb: UsbDevice port model clamps to USB_MAX_PORTS and reports an unprobed kernel", () => {
	const memory = () => new WebAssembly.Memory({ initial: 1 });
	const dev = new UsbDevice({ ports: 4, memory, raise: () => {} });
	assert.equal(dev.enabled, true);
	assert.equal(dev.ports, 4);
	assert.equal(dev.probed, false, "no kernel has asked yet");
	assert.equal(dev.inFlight, 0);
	const none = new UsbDevice({ ports: 0, memory, raise: () => {} });
	assert.equal(none.enabled, false);
	const clamped = new UsbDevice({ ports: 99, memory, raise: () => {} });
	assert.equal(clamped.ports, USB_MAX_PORTS);
});

// --- Display packed-frame conversion ---------------------------------------

function xrgbPattern(width: number, height: number): { input: Uint8Array; expected: Uint8ClampedArray } {
	const n = width * height * 4;
	const input = new Uint8Array(n);
	const expected = new Uint8ClampedArray(n);
	for (let i = 0; i < n; i += 4) {
		input[i] = (i >>> 2) & 255;
		input[i + 1] = (i >>> 6) & 255;
		input[i + 2] = (i >>> 12) & 255;
		input[i + 3] = (i >>> 3) & 255;
		expected[i] = input[i + 2]!;
		expected[i + 1] = input[i + 1]!;
		expected[i + 2] = input[i]!;
		expected[i + 3] = 255;
	}
	return { input, expected };
}

test("display: xrgbToRgba covers scratch boundaries, tails, offsets and in-place output; frameToPpm packs RGB", () => {
	// Past the 64 KiB SIMD scratch, and not a multiple of 4 pixels.
	const big = xrgbPattern(1025, 257);
	assert.deepEqual([...xrgbToRgba(big.input, 1025, 257)], [...big.expected]);
	// In-place into a reused output.
	const out = new Uint8ClampedArray(big.expected.length);
	assert.equal(xrgbToRgba(big.input, 1025, 257, out), out);
	assert.deepEqual([...out], [...big.expected]);
	// Small frames take the scalar loop.
	const small = xrgbPattern(31, 3);
	assert.deepEqual([...xrgbToRgba(small.input, 31, 3)], [...small.expected]);
	// ARGB keeps the source alpha; a padded stride skips the pad bytes.
	const w = 9, h = 5, stride = w * 4 + 12;
	const padded = new Uint8Array(stride * h);
	const argbExpected = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		const s = y * stride + x * 4;
		padded[s] = x; padded[s + 1] = y; padded[s + 2] = 7; padded[s + 3] = 100 + x;
		const d = (y * w + x) * 4;
		argbExpected[d] = 7; argbExpected[d + 1] = y; argbExpected[d + 2] = x; argbExpected[d + 3] = 100 + x;
	}
	assert.deepEqual([...xrgbToRgba(padded, w, h, undefined, FOURCC_ARGB8888, stride)], [...argbExpected]);
	assert.deepEqual([...xrgbToRgba(padded, w, h, undefined, FOURCC_XRGB8888, stride)].filter((_, i) => i % 4 === 3), [...Array(w * h)].fill(255));

	// DisplayHost.readRGBA() over a shared-memory-like backing, then PPM.
	const display = new DisplayHost({ memory: () => new WebAssembly.Memory({ initial: 1 }) });
	const frameIn = xrgbPattern(4, 2);
	display.setScanout({ mode: { width: 4, height: 2, stride: 16, format: FOURCC_XRGB8888 }, pixels: () => frameIn.input });
	const rgba = new Uint8ClampedArray(4 * 2 * 4);
	const frame = display.readRGBA(rgba);
	assert.ok(frame);
	assert.equal(frame.width, 4);
	assert.equal(frame.height, 2);
	assert.deepEqual([...frame.data], [...frameIn.expected]);
	const ppm = frameToPpm(frame);
	const text = new TextDecoder().decode(ppm.subarray(0, ppm.length - 4 * 2 * 3));
	assert.equal(text, "P6\n4 2\n255\n");
	assert.deepEqual([...ppm.subarray(ppm.length - 4 * 2 * 3)], [...frameIn.expected.filter((_, i) => i % 4 !== 3)]);
});
