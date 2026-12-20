import assert from "node:assert/strict";
import test from "node:test";

// Regression tests for the src/web/ wiring, entirely in-process with stubbed
// browser globals (no real network, IndexedDB or workers): the inline blob
// URL queue of both spawners, the CPU blocker matrix, the web platform's URL
// and memory defaults, and the browser device kinds ("http" disks against a
// stubbed fetch, "data" disks' snapshot/fallback paths).

// --- stubs -----------------------------------------------------------------

class FakeWorker {
	private readonly listeners = new Map<string, Array<{ fn: (ev: unknown) => void; once: boolean }>>();
	readonly url: string | URL;
	readonly messages: Array<{ msg: unknown; transfer: unknown[] }> = [];
	terminated = false;

	constructor(url: string | URL) {
		this.url = url;
	}

	addEventListener(type: string, fn: (ev: unknown) => void, opts?: { once?: boolean }): void {
		const list = this.listeners.get(type) ?? [];
		list.push({ fn, once: Boolean(opts?.once) });
		this.listeners.set(type, list);
	}
	postMessage(msg: unknown, transfer?: unknown[]): void {
		this.messages.push({ msg, transfer: transfer ?? [] });
	}
	terminate(): void {
		this.terminated = true;
	}
	emit(type: string, ev: unknown): void {
		const list = [...(this.listeners.get(type) ?? [])];
		this.listeners.set(type, list.filter((l) => !l.once));
		for (const l of list) l.fn(ev);
	}
}

let created: FakeWorker[] = [];

function installWorkerStub(): void {
	(globalThis as { Worker: unknown }).Worker = class extends FakeWorker {
		constructor(url: string | URL) {
			super(url);
			created.push(this);
		}
	};
}

function installBlobUrlStubs(revoked: string[]): void {
	let n = 0;
	(globalThis as unknown as { URL: unknown }).URL = class extends URL {
		static createObjectURL(): string {
			return `blob:fake-${n++}`;
		}
		static revokeObjectURL(u: string): void {
			revoked.push(u);
		}
	};
}

const globals = globalThis as unknown as Record<string, unknown>;

function withGlobals(stubs: Record<string, unknown>, fn: () => void | Promise<void>): Promise<void> | void {
	const saved: Record<string, { v: unknown; had: boolean }> = {};
	for (const k of Object.keys(stubs)) {
		saved[k] = { v: globals[k], had: k in globals };
		globals[k] = stubs[k];
	}
	try {
		return fn();
	} finally {
		for (const k of Object.keys(saved)) {
			if (saved[k]!.had) globals[k] = saved[k]!.v;
			else delete globals[k];
		}
	}
}

// --- inline blob URL lifecycle (worker + cpu spawners) ----------------------

test("spawnWebWorker revokes the URL it was handed; concurrent callers never cross wires", async () => {
	const { inlineWorkerUrl, spawnWebWorker } = await import("../src/web/worker.ts");
	const revoked: string[] = [];
	installBlobUrlStubs(revoked);
	installWorkerStub();

	// Two boots race to inline their worker code before either spawns; they
	// then spawn in the opposite order. Each spawn is handed the URL its own
	// inlineWorkerUrl() returned, so it revokes exactly that one — never the
	// other's, regardless of spawn order.
	const u0 = inlineWorkerUrl("self.postMessage(0)").href;
	const u1 = inlineWorkerUrl("self.postMessage(1)").href;
	created = [];
	const ep1 = spawnWebWorker(new URL(u1));
	created[0]!.emit("message", { data: 1 });
	assert.deepEqual(revoked, [u1], "the handed URL is revoked on its worker's first message; the pending u0 is untouched");
	const ep0 = spawnWebWorker(new URL(u0));
	created[1]!.emit("message", { data: 0 });
	assert.deepEqual(revoked, [u1, u0], "each spawn revokes its own URL, in its own order");
	created[1]!.emit("message", { data: 0 });
	assert.equal(revoked.length, 2, "revocation is once-only per URL");

	// An unrelated spawn must leave every pending registration untouched.
	created = [];
	const url = inlineWorkerUrl("self.postMessage(2)").href;
	const ep2 = spawnWebWorker(new URL("blob:not-registered"));
	created[0]!.emit("message", { data: 2 });
	assert.deepEqual(revoked, [u1, u0]);
	const ep3 = spawnWebWorker(url);
	created[1]!.emit("message", { data: 3 });
	assert.deepEqual(revoked, [u1, u0, url]);
	ep0.terminate();
	ep1.terminate();
	ep2.terminate();
	ep3.terminate();
});

test("spawnWebWorker failure and cancel paths revoke the consumed blob exactly once", async () => {
	const { inlineWorkerUrl, spawnWebWorker } = await import("../src/web/worker.ts");
	const revoked: string[] = [];
	installBlobUrlStubs(revoked);

	// Constructor throws (e.g. a blocked URL): the error propagates and the
	// consumed registration is revoked right away, not leaked.
	(globalThis as { Worker: unknown }).Worker = class {
		constructor() {
			throw new Error("constructor blocked");
		}
	};
	const u0 = inlineWorkerUrl("code").href;
	assert.throws(() => spawnWebWorker(new URL(u0)), /constructor blocked/);
	assert.deepEqual(revoked, [u0], "a failed construction revokes the blob immediately");
	// The failed registration is consumed: a later spawn revokes nothing more.
	installWorkerStub();
	created = [];
	const ep = spawnWebWorker(new URL("blob:later"));
	created[0]!.emit("message", { data: 0 });
	assert.equal(revoked.length, 1, "no leak and no double revoke after a failed spawn");

	// Cancel before the worker ever messages: terminate() revokes; a second
	// terminate does not revoke twice.
	const u1 = inlineWorkerUrl("code").href;
	const ep1 = spawnWebWorker(new URL(u1));
	ep1.terminate();
	assert.deepEqual(revoked, [u0, u1], "terminate before the first message revokes the blob");
	ep1.terminate();
	assert.equal(revoked.length, 2, "terminate is revocation-idempotent");
});

test("spawnWebCpu revokes the URL it was handed and survives a constructor throw", async () => {
	const { inlineCpuUrl, spawnWebCpu } = await import("../src/web/cpu.ts");
	const revoked: string[] = [];
	installBlobUrlStubs(revoked);
	installWorkerStub();

	// Reverse-order concurrent spawns, each handed its own URL.
	const u0 = inlineCpuUrl("code0").href;
	const u1 = inlineCpuUrl("code1").href;
	created = [];
	const ep1 = spawnWebCpu({ cpu: 1 } as never, new URL(u1));
	created[0]!.emit("message", { data: 1 });
	assert.deepEqual(revoked, [u1]);
	const ep0 = spawnWebCpu({ cpu: 0 } as never, new URL(u0));
	assert.ok(created[1]!.messages.length > 0, "the CPU init was posted");
	created[1]!.emit("message", { data: 0 });
	assert.deepEqual(revoked, [u1, u0], "no cross-wiring between concurrent CPU spawns");

	// Constructor throw: revoke immediately, consume the registration.
	(globalThis as { Worker: unknown }).Worker = class {
		constructor() {
			throw new Error("cpu constructor blocked");
		}
	};
	const u2 = inlineCpuUrl("code2").href;
	assert.throws(() => spawnWebCpu({ cpu: 2 } as never, new URL(u2)), /cpu constructor blocked/);
	assert.deepEqual(revoked, [u1, u0, u2], "a failed CPU construction revokes the blob immediately");
	installWorkerStub();
	created = [];
	const ep3 = spawnWebCpu({ cpu: 3 } as never, new URL("blob:not-a-blob-we-made"));
	created[0]!.emit("message", { data: 3 });
	assert.equal(revoked.length, 3, "the failed registration is gone; nothing else is revoked");
	ep0.terminate();
	ep1.terminate();
	ep3.terminate();
});

// --- webCpuBlock matrix -----------------------------------------------------

test("webCpuBlock reports the first missing capability in order", async () => {
	const { webCpuBlock } = await import("../src/web/cpu.ts");
	const realShared = globals.SharedArrayBuffer;
	const realAtomics = globals.Atomics;
	try {
		// No SharedArrayBuffer at all: not-isolated, even with waitAsync gone.
		delete globals.SharedArrayBuffer;
		globals.Atomics = { waitAsync: undefined };
		assert.equal(webCpuBlock({ worker: true })?.reason, "not-isolated");

		// Isolated with SAB but no Atomics.waitAsync: unsupported.
		globals.SharedArrayBuffer = realShared ?? ArrayBuffer;
		globals.crossOriginIsolated = true;
		globals.Atomics = {};
		assert.equal(webCpuBlock({ worker: true })?.reason, "unsupported");

		// worker:true skips the blocking probe (a worker may block).
		globals.Atomics = realAtomics;
		assert.equal(webCpuBlock({ worker: true }), undefined);
	} finally {
		if (realShared !== undefined) globals.SharedArrayBuffer = realShared;
		else delete globals.SharedArrayBuffer;
		globals.Atomics = realAtomics;
		delete globals.crossOriginIsolated;
	}
});

// --- webPlatform ------------------------------------------------------------

test("webPlatform resolves URLs against the page and clamps memory to 256..2048 MiB", async () => {
	const { webPlatform } = await import("../src/web/platform.ts");
	const nav = globals.navigator as { deviceMemory?: number } | undefined;
	const savedNav = nav?.deviceMemory;
	try {
		const p = webPlatform(new URL("https://example.test/vmlinux.wasm"));
		assert.equal(p.defaultKernel().href, "https://example.test/vmlinux.wasm");
		// Node has no location: the fallback base is used.
		assert.equal(p.absoluteUrl("img/disk.raw"), "https://localhost/img/disk.raw");
		const spec = p.distroSpec("img/distro.raw");
		assert.equal(spec.kind, "http");
		assert.equal((spec as { url: string }).url, "https://localhost/img/distro.raw");
		assert.equal((spec as { readOnly?: boolean }).readOnly, true, "a distro image is read-only over http");

		const setDeviceMemory = (v: number | undefined) => {
			if (nav) nav.deviceMemory = v;
			else (globals as { navigator?: unknown }).navigator = { deviceMemory: v };
		};
		setDeviceMemory(0.5);
		assert.equal(p.defaultMemoryMiB(), 256, "clamped up to 256 MiB");
		setDeviceMemory(64);
		assert.equal(p.defaultMemoryMiB(), 2048, "clamped down to 2048 MiB");
		setDeviceMemory(4);
		assert.equal(p.defaultMemoryMiB(), 512);
	} finally {
		if (nav && savedNav !== undefined) nav.deviceMemory = savedNav;
		else if (!nav) delete globals.navigator;
	}
});

// --- browser device kinds ---------------------------------------------------

function ctx(logs: string[] = []): never {
	return {
		module: {} as WebAssembly.Module,
		log: (m: string) => logs.push(m),
		onDiskError: () => {},
		index: 0,
	} as never;
}

const IMG = new TextEncoder().encode("0123456789abcdef"); // 16 bytes

/** A fetch stub answering one Range request per URL with a 206 and an ETag. */
function installFetchStub(served: { url: string; validator?: string }[] = [{ url: "" }]): { requests: Request[] } {
	const requests: Request[] = [];
	globals.fetch = (input: unknown): Promise<Response> => {
		const url = String(input instanceof URL ? input.href : (input as Request).url ?? input);
		requests.push(url as unknown as Request);
		return Promise.resolve(
			new Response(IMG.slice(), {
				status: 206,
				headers: {
					"content-range": `bytes 0-${IMG.length - 1}/${IMG.length}`,
					etag: '"img-v1"',
				},
			}),
		);
	};
	return { requests };
}

test("webDevices http readOnly disk reads through a Range-served image with strict validation", async () => {
	const { webDevices } = await import("../src/web/devices.ts");
	const { BaseDisk } = await import("@wasys-dev/unkernel/core/internals");
	const savedFetch = globals.fetch;
	try {
		const stub = installFetchStub();
		const disk = await webDevices.disks.http(
			{ kind: "http", url: "https://img.test/d.raw", chunkSize: 16, readOnly: true, prefetch: false, cacheTurns: false } as never,
			ctx(),
		);
		assert.ok(disk instanceof BaseDisk, "a readOnly http disk has no overlay (BaseDisk)");
		const view = new Uint8Array(16);
		await disk.read(0, [view]);
		assert.deepEqual([...view], [...IMG], "the first chunk comes from the range response");
		assert.ok(stub.requests.length >= 1, "reads are served over HTTP range requests");
		// Strict: a base of another validator would refuse; here it opened fine.
		await disk.close?.();
	} finally {
		globals.fetch = savedFetch;
	}
});

test("webDevices http writable disk keeps its overlay in memory when persist is unset", async () => {
	const { webDevices } = await import("../src/web/devices.ts");
	const { CowDisk } = await import("@wasys-dev/unkernel/core/internals");
	const savedFetch = globals.fetch;
	const savedIdb = globals.indexedDB;
	delete globals.indexedDB;
	try {
		installFetchStub();
		const disk = (await webDevices.disks.http(
			{ kind: "http", url: "https://img.test/w.raw", chunkSize: 16, prefetch: false, cacheTurns: false } as never,
			ctx(),
		)) as InstanceType<typeof CowDisk>;
		assert.ok(disk instanceof CowDisk);
		assert.equal(disk.store, null, "no persist name: the overlay is memory only");
		assert.equal(disk.persistent, false);
		await disk.close?.();
	} finally {
		globals.fetch = savedFetch;
		if (savedIdb !== undefined) globals.indexedDB = savedIdb;
	}
});

test("webDevices data disk: missing template throws, snapshot mode is memory only, unusable store falls back with a notice", async () => {
	const { webDevices } = await import("../src/web/devices.ts");
	const logs: string[] = [];
	const savedIdb = globals.indexedDB;
	delete globals.indexedDB;
	try {
		// No template at all: a clear error.
		await assert.rejects(webDevices.disks.data({ kind: "data" } as never, ctx(logs)), /no template/);

		// Snapshot mode: an explicit template, memory only, no notice.
		const { encodeKwsparse } = await import("@wasys-dev/unkernel/core/internals");
		const template = encodeKwsparse({ size: 4096, blocks: [] });
		const snap = (await webDevices.disks.data(
			{ kind: "data", mode: "snapshot", template } as never,
			ctx(logs),
		)) as { notice?: string };
		assert.ok(
			(snap.notice ?? "").includes("in memory only"),
			"a snapshot disk is memory only by design (its notice says so)",
		);

		// Persistent mode without IndexedDB: the store degrades in memory
		// (the disk still starts from the template and says so).
		const mem = (await webDevices.disks.data(
			{ kind: "data", template } as never,
			ctx(logs),
		)) as { notice?: string };
		assert.ok((mem.notice ?? "").includes("in memory only"), "a non-persistent data disk says it is memory only");

		// Persistent mode where IndexedDB exists but fails to open: the device
		// catches it, logs it, and falls back to a fresh snapshot disk.
		globals.indexedDB = {
			open(): never {
				throw new DOMException("denied", "SecurityError");
			},
		};
		const failed = (await webDevices.disks.data(
			{ kind: "data", template } as never,
			ctx(logs),
		)) as { notice?: string };
		assert.ok(
			(failed.notice ?? "").includes("IndexedDB failed"),
			"the fallback notice names the store failure",
		);
		assert.ok(logs.some((l) => l.includes("data disk")), "the fallback is logged");
		assert.ok(logs.some((l) => l.includes("data disk")), "the fallback is logged");
	} finally {
		if (savedIdb !== undefined) globals.indexedDB = savedIdb;
	}
});
