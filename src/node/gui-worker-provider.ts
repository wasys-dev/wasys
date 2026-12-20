// SPDX-License-Identifier: MIT
// Opt-in, pure-MIT GUI worker import provider for `wasys`: it exposes the
// `wasm_display` / `wasm_gpu` host imports of wafex-wasm64-gui guest modules
// and bridges their surface/present/context/submit calls into the `wasys`
// device hosts (DisplayHost / GpuHost / EvdevHost) through small host-side
// messages. The default headless boot never loads it: it only runs when a
// caller passes `guiWorkerProviderEntry` (or this module's factory) in
// `createKernel({ workerImportProviders })`, so the overhead for headless is
// exactly zero.
//
// Layering:
// - `createGuiWorkerImportProvider(...)` is the worker-side factory (the
//   `WorkerImportProvider` ABI: `createInstance({ module, memory, address })`
//   per guest wasm module). It implements the import functions itself — no
//   dependency on the runtime package — copies presented pixels out of guest
//   memory, and reports everything through the `emit` callback.
// - `createGuiEventBridge(...)` is the host-side consumer: feed it the
//   `gui_*` messages (from `onWorkerMessage`) and it drives DisplayHost /
//   GpuHost / SoundHost / EvdevHost, keeping live present/frame counters.
// - `guiWorkerProviderEntry` is the `{ id, module }` entry a caller appends
//   to `workerImportProviders` (the module URL of this compiled file).

/** The provider id this module registers under. */
export const GUI_PROVIDER_ID = "wasys-gui";

/** DRM fourcc XR24: packed XRGB8888 rows. */
export const GUI_FOURCC_XRGB8888 = 0x34325258;
/** DRM fourcc AR24: ARGB8888 with straight alpha in the high byte. */
export const GUI_FOURCC_ARGB8888 = 0x34324142;

const I32 = 0x7f;
const I64 = 0x7e;

/** The import functions this provider answers (the wafex-wasm64-gui ABI table). */
export const GUI_WORKER_IMPORT_FUNCTIONS = [
	{ module: "wasm_display", name: "surface_create", parameters: [I32, I32, I32, I64, I32], results: [I32] },
	{ module: "wasm_display", name: "surface_destroy", parameters: [I32], results: [I32] },
	{ module: "wasm_display", name: "surface_present", parameters: [I32, I32, I32, I32, I32, I32], results: [I32] },
	{ module: "wasm_display", name: "poll_events", parameters: [I32, I64, I32], results: [I32] },
	{ module: "wasm_display", name: "clipboard_set", parameters: [I64, I32], results: [I32] },
	{ module: "wasm_display", name: "clipboard_get", parameters: [I64, I32], results: [I32] },
	{ module: "wasm_gpu", name: "context_create", parameters: [I32, I64, I32, I64, I32], results: [I32] },
	{ module: "wasm_gpu", name: "context_destroy", parameters: [I32], results: [I32] },
	{ module: "wasm_gpu", name: "submit", parameters: [I32, I32, I32], results: [I32] },
	{ module: "wasm_gpu", name: "buffer_readback", parameters: [I32, I32, I32, I64, I32], results: [I32] },
	{ module: "wasm_audio", name: "stream_open", parameters: [I32, I32, I32, I64, I32], results: [I32] },
	{ module: "wasm_audio", name: "stream_write_notify", parameters: [I32, I32], results: [I32] },
	{ module: "wasm_audio", name: "stream_pause", parameters: [I32, I32], results: [I32] },
	{ module: "wasm_audio", name: "stream_close", parameters: [I32], results: [I32] },
] as const;

// Guest input-event ring (the wafex-wasm64-gui FexDispEventRing layout):
// 16-byte header {head, tail, capacity, reserved} in u32s, then capacity
// slots of 32 bytes = 8 u32 words each.
export const GUI_EVENT_RING_HEADER_BYTES = 16;
export const GUI_EVENT_BYTES = 32;
export const GUI_EVENT_RING_CAPACITY = 64;

/** Guest input-event kinds this provider puts on the ring. */
export const GUI_INPUT_EVENT = { KEY: 1, MOTION: 2, BUTTON: 3, WHEEL: 4 } as const;

/** The messages `createGuiWorkerImportProvider` emits to the host side. */
export type GuiBridgeMessage =
	| { type: "gui_surface_create"; handle: number; width: number; height: number; format: number; strideBytes: number }
	| { type: "gui_surface_destroy"; handle: number }
	| {
			type: "gui_present";
			handle: number;
			x: number;
			y: number;
			width: number;
			height: number;
			surfaceWidth: number;
			surfaceHeight: number;
			format: number;
			strideBytes: number;
			count: number;
			pixels?: Uint8Array;
	  }
	| { type: "gui_gpu_ctx_create"; handle: number; count: number }
	| { type: "gui_gpu_ctx_destroy"; handle: number }
	| { type: "gui_gpu_submit"; handle: number; count: number }
	| { type: "gui_clipboard_set"; bytes: number; text: string }
	| { type: "gui_audio_open"; handle: number; rate: number; channels: number; format: number; capacityBytes: number }
	| { type: "gui_audio_write"; handle: number; bytes: number; total: number }
	| { type: "gui_audio_pause"; handle: number; paused: boolean }
	| { type: "gui_audio_close"; handle: number }
	| { type: "gui_input_stats"; queuedEvents: number };

export type GuiEmit = (message: GuiBridgeMessage) => void;

export interface GuiWorkerImportProviderOptions {
	/** Where the provider reports surface/present/gpu/input activity. */
	emit?: GuiEmit;
	/** Events the host wants the guest's poll_events to pick up next. */
	inputEvents?: GuiInputEvent[];
	/** Cap on queued input events (oldest dropped past it). */
	maxQueuedEvents?: number;
	/** Starting clipboard text (wasm_display clipboard_get answers with it). */
	clipboardText?: string;
	/** Backend for wasm_gpu buffer_readback: (bufferId, offset, size) -> bytes, or null for ENOSYS. */
	gpuReadBuffer?: (bufferId: number, offset: number, size: number) => Uint8Array | null;
}

export interface GuiInputEvent {
	type: number;
	timestampMs?: number;
	keyOrButton?: number;
	modifiers?: number;
	x?: number;
	y?: number;
	dx?: number;
	dy?: number;
}

export interface GuiProviderInstance {
	imports: Record<string, Record<string, (...args: unknown[]) => number>>;
	retire(): void;
	pushEvent(event: GuiInputEvent): boolean;
	stats(): {
		surfaces: number;
		presents: number;
		presentPixels: number;
		contexts: number;
		submits: number;
		queuedEvents: number;
		clipboardSets: number;
		clipboardGets: number;
		readbacks: number;
		audioStreams: number;
		audioWrites: number;
		audioBytes: number;
		audioPauses: number;
		audioCloses: number;
	};
}

export interface GuiWorkerImportProvider {
	id: string;
	createInstance(ctx: { module: WebAssembly.Module; memory: WebAssembly.Memory; address: string }): GuiProviderInstance;
	close(): void;
}

const E_INVAL = -22;
const E_BADF = -9;
const E_NOSYS = -38;

/** Hard cap on a single surface dimension: one bogus guest call must not make
 * the present copy (or the host frame compose) allocate gigabytes. 16384²
 * XRGB8888 is already 1 GiB, far beyond any real display. */
const GUI_MAX_SURFACE_DIM = 16384;

/**
 * The worker-side provider factory. Self-contained: it implements the
 * `wasm_display` / `wasm_gpu` import functions against the guest's linear
 * memory, copies presented pixels out, and forwards input events into the
 * guest's event ring. Load it through `guiWorkerProviderEntry` (worker mode)
 * or call the factory directly (in-process tests).
 */
export function createGuiWorkerImportProvider(options: GuiWorkerImportProviderOptions = {}): GuiWorkerImportProvider {
	const emit: GuiEmit = options.emit ?? (() => {});
	const maxQueuedEvents = options.maxQueuedEvents ?? 256;
	const instances = new Set<() => void>();

	return {
		id: GUI_PROVIDER_ID,
		createInstance({ module, memory, address }) {
			const imps = WebAssembly.Module.imports(module);
			const wantsDisplay = imps.some((e) => e.module === "wasm_display");
			const wantsGpu = imps.some((e) => e.module === "wasm_gpu");
			const wantsAudio = imps.some((e) => e.module === "wasm_audio");
			if (!wantsDisplay && !wantsGpu && !wantsAudio) {
				return {
					imports: {},
					retire() {},
					pushEvent: () => false,
					stats: () => ({ surfaces: 0, presents: 0, presentPixels: 0, contexts: 0, submits: 0, queuedEvents: 0, clipboardSets: 0, clipboardGets: 0, readbacks: 0, audioStreams: 0, audioWrites: 0, audioBytes: 0, audioPauses: 0, audioCloses: 0 }),
				};
			}
			if (address !== "i64") throw new TypeError("wasys-gui worker imports require wasm64");

			let retired = false;
			let nextHandle = 1;
			let surfaces = 0;
			let presents = 0;
			let presentPixels = 0;
			let contexts = 0;
			let submits = 0;
			let clipboardSets = 0;
			let clipboardGets = 0;
			let readbacks = 0;
			let audioStreams = 0;
			let audioWrites = 0;
			let audioBytes = 0;
			let audioPauses = 0;
			let audioCloses = 0;
			let clipboardText = options.clipboardText ?? "";
			const surfaceById = new Map<number, { width: number; height: number; format: number; strideBytes: number; shmAddr: number }>();
			const contextById = new Set<number>();
			const audioById = new Map<number, { rate: number; channels: number; format: number; capacityBytes: number; ringPtr: number; paused: boolean; total: number }>();
			const eventQueue: GuiInputEvent[] = [];
			let u32: Uint32Array | null = null;
			let u32Buffer: ArrayBuffer | SharedArrayBuffer | null = null;

			const guestU32 = (): Uint32Array => {
				const buffer = memory.buffer;
				if (u32Buffer !== buffer || !u32) {
					u32Buffer = buffer;
					u32 = new Uint32Array(buffer);
				}
				return u32;
			};

			const toBig = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(Number(v) || 0));
			const toNum = (v: unknown): number => Math.trunc(Number(v)) || 0;

			const surfaceCreate = (width: unknown, height: unknown, format: unknown, shmPtr: unknown, strideBytes: unknown): number => {
				if (retired) return E_BADF;
				const w = toNum(width);
				const h = toNum(height);
				if (w <= 0 || h <= 0 || w > GUI_MAX_SURFACE_DIM || h > GUI_MAX_SURFACE_DIM) return E_INVAL;
				const stride = toNum(strideBytes) || w * 4;
				// Rows must hold a whole pixel line, or the present copy would
				// overrun into the next rows inside the Wasm import.
				if (toNum(strideBytes) > 0 && toNum(strideBytes) < w * 4) return E_INVAL;
				const handle = nextHandle++;
				surfaceById.set(handle, {
					width: w,
					height: h,
					format: toNum(format),
					strideBytes: stride,
					shmAddr: Number(toBig(shmPtr)),
				});
				surfaces++;
				emit({ type: "gui_surface_create", handle, width: w, height: h, format: toNum(format), strideBytes: surfaceById.get(handle)!.strideBytes });
				return handle;
			};

			const surfaceDestroy = (handle: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				if (!surfaceById.delete(id)) return E_BADF;
				emit({ type: "gui_surface_destroy", handle: id });
				return 0;
			};

			const surfacePresent = (handle: unknown, x: unknown, y: unknown, w: unknown, h: unknown, flags: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				const surface = surfaceById.get(id);
				if (!surface) return E_BADF;
				const rx = Math.max(0, toNum(x));
				const ry = Math.max(0, toNum(y));
				const rw = toNum(w) || surface.width;
				const rh = toNum(h) || surface.height;
				if (rx >= surface.width || ry >= surface.height) return E_INVAL;
				if (surface.shmAddr + surface.strideBytes * surface.height > memory.buffer.byteLength) return E_INVAL;
				const width = Math.min(rw, surface.width - rx);
				const height = Math.min(rh, surface.height - ry);
				void flags;
				presents++;
				// Copy the dirty rect out of the guest's linear framebuffer so the
				// host bridge can compose it without holding guest memory alive.
				const bytesPerRow = width * 4;
				const pixels = new Uint8Array(Math.max(1, bytesPerRow * height));
				const guest = new Uint8Array(memory.buffer);
				const base = surface.shmAddr + rx * 4 + ry * surface.strideBytes;
				for (let row = 0; row < height; row++) {
					pixels.set(guest.subarray(base + row * surface.strideBytes, base + row * surface.strideBytes + bytesPerRow), row * bytesPerRow);
				}
				presentPixels += bytesPerRow * height;
				emit({
					type: "gui_present",
					handle: id,
					x: rx,
					y: ry,
					width,
					height,
					surfaceWidth: surface.width,
					surfaceHeight: surface.height,
					format: surface.format,
					strideBytes: surface.strideBytes,
					count: presents,
					pixels,
				});
				return 0;
			};

			/** The guest pushed text into the host clipboard (UTF-8 at ptr, len bytes). */
			const clipboardSet = (utf8Ptr: unknown, utf8Len: unknown): number => {
				if (retired) return E_BADF;
				const addr = Number(toBig(utf8Ptr));
				const len = toNum(utf8Len);
				if (!Number.isSafeInteger(addr) || addr < 0) return E_INVAL;
				if (!Number.isSafeInteger(len) || len < 0 || len > 0x7fffffff) return E_INVAL;
				const guest = new Uint8Array(memory.buffer);
				if (addr + len > guest.byteLength) return E_INVAL;
				clipboardText = new TextDecoder().decode(guest.subarray(addr, addr + len));
				clipboardSets++;
				emit({ type: "gui_clipboard_set", bytes: len, text: clipboardText });
				return 0;
			};

			/** The guest pulled clipboard text: written bytes, or the needed size when cap is 0. */
			const clipboardGet = (outPtr: unknown, outCap: unknown): number => {
				if (retired) return E_BADF;
				const addr = Number(toBig(outPtr));
				const cap = toNum(outCap);
				if (!Number.isSafeInteger(addr) || addr < 0) return E_INVAL;
				if (!Number.isSafeInteger(cap) || cap < 0 || cap > 0x7fffffff) return E_INVAL;
				const encoded = new TextEncoder().encode(clipboardText);
				clipboardGets++;
				if (cap === 0) return encoded.byteLength;
				const writeLen = Math.min(cap, encoded.byteLength);
				const guest = new Uint8Array(memory.buffer);
				if (addr + writeLen > guest.byteLength) return E_INVAL;
				guest.set(encoded.subarray(0, writeLen), addr);
				return writeLen;
			};

			/** Write queued host events into the guest's event ring; returns how many landed. */
			const pollEvents = (handle: unknown, ringPtr: unknown, maxEvents: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				if (id !== 0 && !surfaceById.has(id)) return E_BADF;
				const ringBig = toBig(ringPtr);
				if (ringBig < 0n) return E_INVAL;
				// Alignment first: the ring words must be 4-byte aligned in guest memory.
				if ((ringBig & 3n) !== 0n) return E_INVAL;
				const addr = Number(ringBig);
				if (!Number.isSafeInteger(addr)) return E_INVAL;
				const limit = Math.max(0, toNum(maxEvents));
				const words = guestU32();
				// Shift in BigInt space: `addr >>> 2` would truncate pointers >= 4 GiB.
				const w0 = Number(ringBig >> 2n);
				if (addr + GUI_EVENT_RING_HEADER_BYTES > words.byteLength * 4) return E_INVAL;
				const capacity = words[w0 + 2] >>> 0 || GUI_EVENT_RING_CAPACITY;
				if (addr + GUI_EVENT_RING_HEADER_BYTES + capacity * GUI_EVENT_BYTES > words.byteLength * 4) return E_INVAL;
				const head = words[w0] >>> 0;
				let tail = words[w0 + 1] >>> 0;
				let delivered = 0;
				while (eventQueue.length > 0 && delivered < limit && tail - head < capacity) {
					const slot = tail % capacity;
					const wo = w0 + 4 + slot * 8;
					const event = eventQueue.shift()!;
					words[wo + 0] = (event.type ?? 0) | 0;
					words[wo + 1] = (event.timestampMs ?? 0) | 0;
					words[wo + 2] = (event.keyOrButton ?? 0) | 0;
					words[wo + 3] = (event.modifiers ?? 0) | 0;
					words[wo + 4] = (event.x ?? 0) | 0;
					words[wo + 5] = (event.y ?? 0) | 0;
					words[wo + 6] = (event.dx ?? 0) | 0;
					words[wo + 7] = (event.dy ?? 0) | 0;
					tail = (tail + 1) >>> 0;
					delivered++;
				}
				if (delivered > 0) words[w0 + 1] = tail;
				return delivered;
			};

			const contextCreate = (dispHandle: unknown, cmdRingPtr: unknown, cmdRingBytes: unknown, stagingPtr: unknown, stagingBytes: unknown): number => {
				if (retired) return E_BADF;
				const handle = nextHandle++;
				contextById.add(handle);
				contexts++;
				void dispHandle;
				void toBig(cmdRingPtr);
				void toNum(cmdRingBytes);
				void toBig(stagingPtr);
				void toNum(stagingBytes);
				emit({ type: "gui_gpu_ctx_create", handle, count: contexts });
				return handle;
			};

			const contextDestroy = (handle: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				if (!contextById.delete(id)) return E_BADF;
				emit({ type: "gui_gpu_ctx_destroy", handle: id });
				return 0;
			};

			const submit = (ctxHandle: unknown, writeOffset: unknown, flags: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(ctxHandle);
				if (!contextById.has(id)) return E_BADF;
				submits++;
				void writeOffset;
				void flags;
				emit({ type: "gui_gpu_submit", handle: id, count: submits });
				return 0;
			};

			/** Read a renderer buffer back into guest memory (bounds-checked; ENOSYS without a backend). */
			const bufferReadback = (ctxHandle: unknown, bufferId: unknown, offset: unknown, dstPtr: unknown, sizeBytes: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(ctxHandle);
				if (!contextById.has(id)) return E_BADF;
				const bufferIdNum = toNum(bufferId);
				const off = toNum(offset);
				const size = toNum(sizeBytes);
				if (!Number.isSafeInteger(bufferIdNum) || bufferIdNum <= 0) return E_INVAL;
				if (!Number.isSafeInteger(off) || off < 0 || !Number.isSafeInteger(size) || size < 0) return E_INVAL;
				const dstAddr = Number(toBig(dstPtr));
				if (!Number.isSafeInteger(dstAddr) || dstAddr < 0 || !Number.isSafeInteger(dstAddr + size)) return E_INVAL;
				if (size === 0) return 0;
				const read = typeof options.gpuReadBuffer === "function" ? options.gpuReadBuffer(bufferIdNum, off, size) : null;
				if (!read) return E_NOSYS;
				const guest = new Uint8Array(memory.buffer);
				if (dstAddr + size > guest.byteLength) return E_INVAL;
				guest.set(read.subarray(0, Math.min(size, read.byteLength)), dstAddr);
				readbacks++;
				return 0;
			};

			const displayFns: Record<string, (...args: unknown[]) => number> = {
				surface_create: surfaceCreate,
				surface_destroy: surfaceDestroy,
				surface_present: surfacePresent,
				poll_events: pollEvents,
				clipboard_set: clipboardSet,
				clipboard_get: clipboardGet,
			};
			const gpuFns: Record<string, (...args: unknown[]) => number> = {
				context_create: contextCreate,
				context_destroy: contextDestroy,
				submit: submit,
				buffer_readback: bufferReadback,
			};
			/** The guest opened a PCM stream over its own shared ring. */
			const audioStreamOpen = (rate: unknown, channels: unknown, format: unknown, ringPtr: unknown, capBytes: unknown): number => {
				if (retired) return E_BADF;
				const r = toNum(rate);
				const ch = toNum(channels);
				if (r <= 0 || ch <= 0) return E_INVAL;
				const handle = nextHandle++;
				const cap = toNum(capBytes);
				audioById.set(handle, { rate: r, channels: ch, format: toNum(format), capacityBytes: cap, ringPtr: Number(toBig(ringPtr)), paused: false, total: 0 });
				audioStreams++;
				emit({ type: "gui_audio_open", handle, rate: r, channels: ch, format: toNum(format), capacityBytes: cap });
				return handle;
			};

			const audioWriteNotify = (handle: unknown, bytesWritten: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				const stream = audioById.get(id);
				if (!stream) return E_BADF;
				const bytes = toNum(bytesWritten);
				if (bytes < 0) return E_INVAL;
				stream.total += bytes;
				audioWrites++;
				audioBytes += bytes;
				emit({ type: "gui_audio_write", handle: id, bytes, total: stream.total });
				return 0;
			};

			const audioStreamPause = (handle: unknown, paused: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				const stream = audioById.get(id);
				if (!stream) return E_BADF;
				stream.paused = Boolean(paused);
				audioPauses++;
				emit({ type: "gui_audio_pause", handle: id, paused: stream.paused });
				return 0;
			};

			const audioStreamClose = (handle: unknown): number => {
				if (retired) return E_BADF;
				const id = toNum(handle);
				if (!audioById.delete(id)) return E_BADF;
				audioCloses++;
				emit({ type: "gui_audio_close", handle: id });
				return 0;
			};

			const audioFns: Record<string, (...args: unknown[]) => number> = {
				stream_open: audioStreamOpen,
				stream_write_notify: audioWriteNotify,
				stream_pause: audioStreamPause,
				stream_close: audioStreamClose,
			};

			const imports: Record<string, Record<string, (...args: unknown[]) => number>> = {};
			if (wantsDisplay) imports.wasm_display = displayFns;
			if (wantsGpu) imports.wasm_gpu = gpuFns;
			if (wantsAudio) imports.wasm_audio = audioFns;

			const retire = () => {
				if (retired) return;
				retired = true;
				surfaceById.clear();
				contextById.clear();
				audioById.clear();
				eventQueue.length = 0;
				instances.delete(retire);
			};
			instances.add(retire);

			return {
				imports,
				retire,
				close: retire,
				pushEvent(event: GuiInputEvent): boolean {
					if (retired || !event || typeof event !== "object") return false;
					if (eventQueue.length >= maxQueuedEvents) eventQueue.shift();
					eventQueue.push(event);
					return true;
				},
				stats: () => ({
					surfaces,
					presents,
					presentPixels,
					contexts,
					submits,
					queuedEvents: eventQueue.length,
					clipboardSets,
					clipboardGets,
					readbacks,
					audioStreams,
					audioWrites,
					audioBytes,
					audioPauses,
					audioCloses,
				}),
			};
		},
		close() {
			for (const retire of [...instances]) retire();
			instances.clear();
		},
	};
}

/** The `{ id, module }` entry for `createKernel({ workerImportProviders })`. */
export const guiWorkerProviderEntry = {
	id: GUI_PROVIDER_ID,
	module: new URL("./gui-worker-provider.js", import.meta.url),
};

export interface GuiEventBridgeOptions {
	display?: { pushFrame(frame: { width: number; height: number; data: Uint8ClampedArray }): void; detach(): void } | undefined;
	gpu?: { submitFrame(): void } | undefined;
	sound?: { markOpen(): void; markStart(): void; markStop(): void; close(): void; push(pcm: Uint8Array): void } | undefined;
	evdev?: { onEvent(listener: (event: { kind: string; args: number[] }) => void): () => void } | undefined;
	log?: (message: string) => void;
	/** Host clipboard sink for gui_clipboard_set messages. */
	onClipboardSet?: (text: string) => void;
}

/** Compose the latest presented dirty rect of a surface into a full frame. */
function composeSurfaceFrame(surface: { width: number; height: number; format: number }, present: Extract<GuiBridgeMessage, { type: "gui_present" }>, previous: Uint8ClampedArray | null): Uint8ClampedArray {
	const frame = previous && previous.length === surface.width * surface.height * 4 ? previous : new Uint8ClampedArray(surface.width * surface.height * 4);
	const rowBytes = present.width * 4;
	for (let row = 0; row < present.height; row++) {
		const dst = ((present.y + row) * surface.width + present.x) * 4;
		frame.set(present.pixels!.subarray(row * rowBytes, (row + 1) * rowBytes), dst);
	}
	return frame;
}

/**
 * The host-side consumer: feed it the provider's `gui_*` messages and it
 * drives the `wasys` device hosts. `attach()` may come after the first
 * messages (the boot returns the hosts late): the latest present per surface
 * is buffered until then.
 */
export function createGuiEventBridge(options: GuiEventBridgeOptions = {}) {
	const surfaces = new Map<number, { width: number; height: number; format: number; latest: Uint8ClampedArray | null }>();
	const stats = {
		surfaces: 0,
		presents: 0,
		framesDelivered: 0,
		framesDropped: 0,
		submits: 0,
		destroyed: 0,
		clipboardSets: 0,
		audioStreams: 0,
		audioWrites: 0,
		audioBytes: 0,
		audioPauses: 0,
		audioCloses: 0,
	};
	let hosts = options;

	const attach = (next: GuiEventBridgeOptions): void => {
		hosts = { ...hosts, ...next };
		// Flush buffered presents for surfaces that never made it to the screen.
		for (const [handle, surface] of surfaces) {
			if (surface.latest && hosts.display) {
				hosts.display.pushFrame({ width: surface.width, height: surface.height, data: surface.latest });
				stats.framesDelivered++;
				surface.latest = null;
			}
			void handle;
		}
	};

	const handleMessage = (message: GuiBridgeMessage | { type?: string }): boolean => {
		if (!message || typeof message !== "object") return false;
		switch (message.type) {
			case "gui_surface_create": {
				const m = message as Extract<GuiBridgeMessage, { type: "gui_surface_create" }>;
				if (!Number.isFinite(m.width) || !Number.isFinite(m.height) || m.width <= 0 || m.height <= 0) return true;
				surfaces.set(m.handle, { width: m.width, height: m.height, format: m.format, latest: null });
				stats.surfaces++;
				return true;
			}
			case "gui_surface_destroy": {
				const m = message as Extract<GuiBridgeMessage, { type: "gui_surface_destroy" }>;
				// Idempotent: a repeated destroy of the last surface must not
				// detach (or re-detach) the display a second time.
				const existed = surfaces.delete(m.handle);
				if (existed) {
					stats.destroyed++;
					// Only the last surface going away detaches the display; a
					// secondary surface closing must not tear down the picture.
					if (surfaces.size === 0) hosts.display?.detach();
				}
				return true;
			}
			case "gui_present": {
				const m = message as Extract<GuiBridgeMessage, { type: "gui_present" }>;
				const surface = surfaces.get(m.handle);
				if (!surface || !m.pixels) return true;
				// Backpressure accounting: a present that supersedes a still
				// unflushed buffer (no display attached yet) drops that frame.
				if (surface.latest !== null) stats.framesDropped++;
				surface.latest = composeSurfaceFrame(surface, m, surface.latest);
				stats.presents++;
				if (hosts.display) {
					hosts.display.pushFrame({ width: surface.width, height: surface.height, data: surface.latest });
					stats.framesDelivered++;
					surface.latest = null;
				}
				return true;
			}
			case "gui_gpu_submit": {
				stats.submits++;
				hosts.gpu?.submitFrame();
				return true;
			}
			case "gui_clipboard_set": {
				const m = message as Extract<GuiBridgeMessage, { type: "gui_clipboard_set" }>;
				stats.clipboardSets++;
				hosts.onClipboardSet?.(m.text);
				return true;
			}
			case "gui_audio_open": {
				stats.audioStreams++;
				hosts.sound?.markOpen();
				hosts.sound?.markStart();
				return true;
			}
			case "gui_audio_write": {
				const m = message as Extract<GuiBridgeMessage, { type: "gui_audio_write" }>;
				stats.audioWrites++;
				stats.audioBytes += m.bytes;
				return true;
			}
			case "gui_audio_pause": {
				const m = message as Extract<GuiBridgeMessage, { type: "gui_audio_pause" }>;
				stats.audioPauses++;
				if (m.paused) hosts.sound?.markStop();
				else hosts.sound?.markStart();
				return true;
			}
			case "gui_audio_close": {
				stats.audioCloses++;
				hosts.sound?.close();
				return true;
			}
			default:
				return false;
		}
	};

	return {
		attach,
		handleMessage,
		stats: () => ({ ...stats, surfaces: surfaces.size }),
	};
}
