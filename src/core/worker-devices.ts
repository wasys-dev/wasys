// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Worker mode, the owner's side of the display, the evdev devices, the sound card,
// and the camera.

import { xrgbToRgba, type DisplayFrame, type DisplayMode } from "./virtio-display.ts";
import { INPUT_KEYBOARD, INPUT_MOUSE, INPUT_TABLET, type Evdev, type InputState } from "./virtio-input.ts";
import type { SoundChunk, SoundEvent, SoundFormat, SoundSink, SoundSource, SoundState } from "@wasys-dev/unkernel/core/internals";
import { SoundRingReader } from "@wasys-dev/unkernel/core/internals";
import { SoundInRingWriter } from "@wasys-dev/unkernel/core/internals";
import {
	CameraFramesWriter,
	chunkAt,
	type CameraChunkSink,
	type CameraFormat,
	type CameraFrameStore,
	type CameraSource,
} from "@wasys-dev/unkernel/core/internals";
import { CHUNK_CLOCK, ChunkRingWriter } from "@wasys-dev/unkernel/core/internals";
import { cameraCompressed } from "@wasys-dev/unkernel/core/internals";
import { EVDEV_OP, type ToWorker } from "./worker-protocol.ts";
import type { SharedOwner } from "./worker-shared.ts";

const MOTION_BATCH_MS = 8;
const FRAME_CREDITS = 2;
const SOUND_REPORT_MS = 15;
const CAPTURE_PULL_MS = 10;
const CAPTURE_LEAD_S = 0.1;

export const sharedNow = (): number => performance.timeOrigin + performance.now();

export class RemoteEvdev implements Evdev {
	mask = 0;
	#post: (msg: ToWorker) => void;
	#ops: number[] = [];
	#urgent = false;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#micro = false;
	#keys = new Set<number>();
	#buttons = new Set<number>();
	#tabletButtons = new Set<number>();
	#shared: SharedOwner | undefined;

	constructor(post: (msg: ToWorker) => void, shared?: SharedOwner) {
		this.#post = post;
		this.#shared = shared;
	}

	get keyboardOpen(): boolean {
		return !!(this.mask & (1 << INPUT_KEYBOARD));
	}
	get mouseOpen(): boolean {
		return !!(this.mask & (1 << INPUT_MOUSE));
	}
	get tabletOpen(): boolean {
		return !!(this.mask & (1 << INPUT_TABLET));
	}
	get state(): InputState {
		return { keyboard: this.keyboardOpen, mouse: this.mouseOpen, tablet: this.tabletOpen };
	}

	setMask(mask: number): void {
		const closed = this.mask & ~mask;
		this.mask = mask >>> 0;
		if (closed & (1 << INPUT_KEYBOARD)) this.#keys.clear();
		if (closed & (1 << INPUT_MOUSE)) this.#buttons.clear();
		if (closed & (1 << INPUT_TABLET)) this.#tabletButtons.clear();
	}

	#held(set: Set<number>, open: boolean, op: number, code: number, down: boolean): boolean {
		if (down) {
			if (!open) return false;
			if (!set.has(code)) {
				set.add(code);
				this.#queue(op, code, 1);
			}
			return true;
		}
		if (!set.delete(code)) return false;
		this.#queue(op, code, 0);
		return true;
	}

	key(code: number, down: boolean): boolean {
		return this.#held(this.#keys, this.keyboardOpen, EVDEV_OP.key, code, down);
	}

	button(code: number, down: boolean): boolean {
		return this.#held(this.#buttons, this.mouseOpen, EVDEV_OP.button, code, down);
	}

	tabletButton(code: number, down: boolean): boolean {
		return this.#held(this.#tabletButtons, this.tabletOpen, EVDEV_OP.tabletButton, code, down);
	}

	move(dx: number, dy: number): boolean {
		if (!this.mouseOpen) return false;
		this.#queue(EVDEV_OP.move, dx, dy, true);
		return true;
	}

	wheel(clicks: number): boolean {
		if (!this.mouseOpen) return false;
		if (Math.round(clicks)) this.#queue(EVDEV_OP.wheel, clicks, 0, true);
		return true;
	}

	moveTo(x: number, y: number): boolean {
		if (!this.tabletOpen) return false;
		this.#queue(EVDEV_OP.moveTo, x, y, true);
		return true;
	}

	tabletWheel(clicks: number): boolean {
		if (!this.tabletOpen) return false;
		if (Math.round(clicks)) this.#queue(EVDEV_OP.tabletWheel, clicks, 0, true);
		return true;
	}

	releaseAll(): void {
		for (const c of [...this.#keys]) this.key(c, false);
		for (const b of [...this.#buttons]) this.button(b, false);
		for (const b of [...this.#tabletButtons]) this.tabletButton(b, false);
	}

	#queue(op: number, a: number, b: number, motion = false): void {
		if (this.#shared) return this.#shared.evdev(op, a, b);
		this.#ops.push(op, a, b);
		if (!motion) this.#urgent = true;
		if (this.#urgent) {
			if (!this.#micro) {
				this.#micro = true;
				queueMicrotask(() => this.flush());
			}
		} else {
			this.#timer ??= setTimeout(() => this.flush(), MOTION_BATCH_MS);
		}
	}

	flush(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#micro = false;
		this.#urgent = false;
		if (!this.#ops.length) return;
		const ops = this.#ops;
		this.#ops = [];
		this.#post({ t: "evdev", ops });
	}

	close(): void {
		clearTimeout(this.#timer);
		this.#ops = [];
	}
}

interface RawFrame {
	mode: DisplayMode;
	data: Uint8Array;
}

export class FrameClient {
	mode: DisplayMode | null = null;
	#seq = 0;
	#post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void;
	#shared: SharedOwner | undefined;
	#latest: RawFrame | null = null;
	#spare: ArrayBuffer[] = [];
	#outstanding = 0;
	#nextId = 1;
	#waiters = new Map<number, (ok: boolean) => void>();
	#closed = false;

	constructor(post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void, shared?: SharedOwner) {
		this.#post = post;
		this.#shared = shared;
	}

	get #viaShared(): boolean {
		return !!this.#shared?.frames.ready;
	}

	get seq(): number {
		return this.#viaShared ? this.#shared!.frames.seq : this.#seq;
	}

	#want(now: boolean): number {
		const id = this.#nextId++;
		const buf = this.#spare.pop();
		this.#outstanding++;
		this.#post(buf ? { t: "frame-want", id, buf, now } : { t: "frame-want", id, now }, buf ? [buf] : []);
		return id;
	}

	request(): void {
		if (this.#closed || !this.mode) return;
		if (this.#viaShared) return this.#shared!.wantFrame();
		if (this.#outstanding >= FRAME_CREDITS) return;
		this.#want(false);
	}

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		this.request();
		if (this.#viaShared) return this.mode ? this.#shared!.frames.frame(out) : null;
		const f = this.#latest;
		if (!f || !this.mode) return null;
		return {
			width: f.mode.width,
			height: f.mode.height,
			data: xrgbToRgba(f.data, f.mode.width, f.mode.height, out, f.mode.format),
		};
	}

	read(out?: Uint8ClampedArray): Promise<DisplayFrame | null> {
		if (this.#closed) return Promise.resolve(this.frame(out));
		if (this.#viaShared) {
			const id = this.#nextId++;
			return new Promise((resolve) => {
				this.#waiters.set(id, () => resolve(this.mode && this.#viaShared ? this.#shared!.frames.frame(out) : null));
				this.#shared!.wantFrameNow(id);
			});
		}
		return new Promise((resolve) => {
			this.#waiters.set(this.#want(true), () => resolve(this.#latest && this.mode ? this.frame(out) : null));
		});
	}

	adoptBuffer(buffer: SharedArrayBuffer | null, cap: number): void {
		this.#shared?.frames.adopt(buffer, cap);
	}

	ready(id: number): void {
		for (const [w, resolve] of this.#waiters) {
			if (w > id) continue;
			this.#waiters.delete(w);
			resolve(true);
		}
	}

	setMode(mode: DisplayMode | null): void {
		this.mode = mode;
		if (!mode) this.#drop();
	}

	#drop(): void {
		if (this.#latest) {
			this.#keep(this.#latest.data.buffer as ArrayBuffer);
			this.#latest = null;
		}
	}

	#keep(buf: ArrayBuffer): void {
		if (this.#spare.length < FRAME_CREDITS) this.#spare.push(buf);
	}

	receive(id: number, mode: DisplayMode | null, data: Uint8Array | null): void {
		this.#outstanding = Math.max(0, this.#outstanding - 1);
		if (data && mode) {
			this.#drop();
			this.#latest = { mode, data };
			this.#seq++;
		} else if (!mode) this.#drop();
		const w = this.#waiters.get(id);
		this.#waiters.delete(id);
		w?.(true);
	}

	close(): void {
		this.#closed = true;
		for (const w of this.#waiters.values()) w(false);
		this.#waiters.clear();
	}
}

export class SoundBridge {
	state: SoundState = { open: false, playing: false, format: null };
	#sink: SoundSink;
	#post: (msg: ToWorker) => void;
	#log: (msg: string) => void;
	#lastReport = -Infinity;
	#reader: SoundRingReader | undefined;
	#ring: SharedArrayBuffer | undefined;
	#ringDelivered = false;
	#states: Array<{ n: number; state: SoundState; event: SoundEvent }> = [];
	#arrived = 0;
	#dropped = 0;

	constructor(sink: SoundSink, post: (msg: ToWorker) => void, log: (msg: string) => void, ring?: SharedArrayBuffer) {
		this.#sink = sink;
		this.#post = post;
		this.#log = log;
		if (ring && sink.onRing) this.#ring = ring;
		else if (ring && sink.onChunk) this.#reader = new SoundRingReader(ring);
		if (ring) this.#dropped = new SoundRingReader(ring).droppedBytes();
	}

	get playing(): boolean {
		return this.state.playing;
	}

	startRing(): void {
		if (!this.#ring || this.#ringDelivered) return;
		this.#ringDelivered = true;
		try {
			this.#sink.onRing?.(this.#ring);
		} catch (e) {
			this.#log(`[sound] onRing failed: ${e}`);
		}
	}

	onWake(): void {
		const reader = this.#reader;
		if (!reader) return;
		for (;;) {
			const n = reader.nextEvent();
			if (n >= 0) {
				if (n > this.#arrived) break;
				this.#deliverStates(n);
				reader.readNext();
				continue;
			}
			const rec = reader.readNext();
			if (!rec) {
				this.#deliverStates(this.#arrived);
				break;
			}
			const chunk: SoundChunk = {
				format: rec.format,
				data: rec.data,
				frames: Math.floor(rec.data.length / rec.format.frameBytes),
			};
			let queued: number | void = 0;
			try {
				queued = this.#sink.onChunk?.(chunk);
			} catch (e) {
				this.#log(`[sound] onChunk failed: ${e}`);
			}
			reader.setQueuedFrames(queued || 0);
		}
		this.#reportDrops(reader.droppedBytes());
	}

	#deliverStates(upTo: number): void {
		while (this.#states.length && this.#states[0]!.n <= upTo) {
			const s = this.#states.shift()!;
			this.#deliver(s.state, s.event);
		}
	}

	#deliver(state: SoundState, event: SoundEvent): void {
		this.state = state;
		if (event === "start") this.#lastReport = -Infinity;
		try {
			this.#sink.onState?.(state, event);
		} catch (e) {
			this.#log(`[sound] onState failed: ${e}`);
		}
	}

	#reportDrops(dropped: number): void {
		if (dropped === this.#dropped) return;
		this.#log(`[sound] the sound ring was full: ${(dropped - this.#dropped) >>> 0} bytes of PCM dropped`);
		this.#dropped = dropped;
	}

	onState(state: SoundState, event: SoundEvent, n: number): void {
		this.startRing();
		if (this.#reader) {
			this.#states.push({ n, state, event });
			this.#arrived = n;
			this.onWake();
			return;
		}
		if (this.#ring) this.#reportDrops(new SoundRingReader(this.#ring).droppedBytes());
		this.#deliver(state, event);
	}

	onChunk(seq: number, format: SoundFormat, data: Uint8Array): void {
		const chunk: SoundChunk = { format, data, frames: Math.floor(data.length / format.frameBytes) };
		let queued: number | void = 0;
		try {
			queued = this.#sink.onChunk?.(chunk);
		} catch (e) {
			this.#log(`[sound] onChunk failed: ${e}`);
		}
		const now = sharedNow();
		if (now - this.#lastReport < SOUND_REPORT_MS) return;
		this.#lastReport = now;
		this.#post({ t: "sound-queued", seq, frames: Math.max(0, Math.round(queued || 0)), at: now });
	}
}

export class SoundInBridge {
	state: SoundState = { open: false, playing: false, format: null };
	#source: SoundSource;
	#post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void;
	#log: (msg: string) => void;
	#ring: SharedArrayBuffer | undefined;
	#writer: SoundInRingWriter | undefined;
	#ringDelivered = false;
	#timer: ReturnType<typeof setInterval> | undefined;
	#t0 = 0;
	#sent = 0;
	#scratch = new Float32Array(4096);

	constructor(source: SoundSource, post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void, log: (msg: string) => void, ring?: SharedArrayBuffer) {
		this.#source = source;
		this.#post = post;
		this.#log = log;
		this.#ring = ring;
		if (ring && !source.onRing && source.read) this.#writer = new SoundInRingWriter(ring);
	}

	startRing(): void {
		if (!this.#ring || this.#ringDelivered || !this.#source.onRing) return;
		this.#ringDelivered = true;
		try {
			this.#source.onRing(this.#ring);
		} catch (e) {
			this.#log(`[sound] capture onRing failed: ${e}`);
		}
	}

	onState(state: SoundState, event: SoundEvent): void {
		this.startRing();
		this.state = state;
		try {
			this.#source.onState?.(state, event);
		} catch (e) {
			this.#log(`[sound] capture onState failed: ${e}`);
		}
		const pulls = this.#source.read && !(this.#ring && this.#source.onRing);
		if (event === "start" && state.format && pulls) {
			this.#t0 = sharedNow();
			this.#sent = 0;
			this.#pull();
			this.#timer ??= setInterval(() => this.#pull(), CAPTURE_PULL_MS);
		} else if (event !== "start") this.#stopPulling();
	}

	#pull(): void {
		const f = this.state.format;
		if (!f || !this.state.playing) return;
		const rate = f.rate;
		const lead = Math.ceil(CAPTURE_LEAD_S * rate);
		const want = this.#writer
			? lead - this.#writer.level()
			: Math.floor(((sharedNow() - this.#t0) * rate) / 1000) + lead - this.#sent;
		if (want <= 0) return;
		const out = this.#writer
			? (this.#scratch.length >= want ? this.#scratch : (this.#scratch = new Float32Array(want))).subarray(0, want)
			: new Float32Array(want);
		let n = 0;
		try {
			n = Math.max(0, Math.min(want, Math.floor(Number(this.#source.read!(out, rate)) || 0)));
		} catch (e) {
			this.#log(`[sound] capture read failed: ${e}`);
		}
		if (this.#writer) {
			if (n) this.#writer.write(out, n);
			return;
		}
		this.#sent += want;
		if (n) {
			const data = n === want ? out : out.slice(0, n);
			this.#post({ t: "sound-in-pcm", data, rate }, [data.buffer as ArrayBuffer]);
		}
	}

	#stopPulling(): void {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
	}

	close(): void {
		this.#stopPulling();
		if (!this.state.open) return;
		this.state = { open: false, playing: false, format: null };
		try {
			this.#source.onState?.(this.state, "close");
		} catch (e) {
			this.#log(`[sound] capture onState failed: ${e}`);
		}
	}
}

export class CameraBridge {
	format: CameraFormat | null = null;
	#source: CameraSource;
	#post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void;
	#log: (msg: string) => void;
	#writer: CameraFramesWriter | undefined;
	#gen = 0;
	#timer: ReturnType<typeof setInterval> | undefined;
	#warned = false;
	#store: CameraFrameStore | undefined;
	#chunks: ChunkRingWriter | undefined;

	constructor(
		source: CameraSource,
		post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void,
		log: (msg: string) => void,
		frames?: SharedArrayBuffer,
		store?: CameraFrameStore,
		chunks?: SharedArrayBuffer,
	) {
		this.#source = source;
		this.#post = post;
		this.#log = log;
		this.#store = store;
		if (frames) this.#writer = new CameraFramesWriter(frames);
		if (chunks) this.#chunks = new ChunkRingWriter(chunks);
	}

	#sink(format: CameraFormat, gen: number): CameraChunkSink {
		const wantKey = () => {
			try {
				this.#source.keyFrame?.();
			} catch (e) {
				this.#log(`[camera] keyFrame failed: ${e}`);
			}
		};
		const ring = this.#chunks;
		if (ring) {
			ring.start(gen, format.bytes, wantKey);
			return {
				push: (data, key, at) => this.#gen === gen && this.format !== null && data instanceof Uint8Array && ring.push(data, !!key, chunkAt(at)),
			};
		}
		return {
			push: (data, key, at) => {
				if (this.#gen !== gen || !this.format || !(data instanceof Uint8Array)) return false;
				if (data.length > format.bytes || !data.length) {
					wantKey();
					return false;
				}
				const copy = data.slice();
				this.#post({ t: "camera-chunk", gen, data: copy, key: !!key, at: chunkAt(at) ?? CHUNK_CLOCK() }, [copy.buffer as ArrayBuffer]);
				return true;
			},
		};
	}

	onKey(gen: number): void {
		if (gen !== this.#gen || !this.format) return;
		try {
			this.#source.keyFrame?.();
		} catch (e) {
			this.#log(`[camera] keyFrame failed: ${e}`);
		}
	}

	onControls(format: CameraFormat, gen: number): void {
		if (gen !== this.#gen || !this.format) return;
		this.format = { ...format };
		try {
			this.#source.onControls?.({ ...format });
		} catch (e) {
			this.#log(`[camera] onControls failed: ${e}`);
		}
	}

	#id(data: Uint8Array, f: CameraFormat): Uint8Array | null {
		if (!this.#store) return null;
		try {
			const src = this.#source;
			return this.#store.add(data, f, src.lastFrame ? () => src.lastFrame!() : undefined);
		} catch (e) {
			this.#log(`[camera] frame id: ${e}`);
			return null;
		}
	}

	onState(format: CameraFormat | null, gen: number): void {
		this.#stop();
		this.#store?.stop();
		this.#chunks?.stop();
		this.format = format;
		this.#gen = gen;
		const compressed = !!format && cameraCompressed(format.pixelFormat);
		const sink = compressed ? this.#sink(format!, gen) : undefined;
		try {
			this.#source.onStream?.(format && { ...format }, sink);
		} catch (e) {
			this.#log(`[camera] onStream failed: ${e}`);
		}
		if (format && !compressed && this.#source.read) {
			this.#pull();
			this.#timer = setInterval(() => this.#pull(), 1000 / format.fps);
		}
	}

	#pull(): void {
		const f = this.format;
		if (!f) return;
		let ok = false;
		try {
			if (this.#writer) {
				if (f.bytes > this.#writer.max) {
					if (!this.#warned) this.#log(`[camera] a ${f.bytes}-byte frame does not fit the frame mailbox`);
					this.#warned = true;
					return;
				}
				const slot = this.#writer.slot(f.bytes);
				ok = !!this.#source.read!(slot, f);
				if (ok) this.#writer.publish(this.#gen, f.bytes, this.#id(slot, f));
				return;
			}
			const data = new Uint8Array(f.bytes);
			ok = !!this.#source.read!(data, f);
			const id = ok ? this.#id(data, f) : null;
			if (ok) this.#post({ t: "camera-frame", gen: this.#gen, data, ...(id ? { id } : {}) }, [data.buffer as ArrayBuffer]);
		} catch (e) {
			this.#log(`[camera] read failed: ${e}`);
		}
	}

	#stop(): void {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
	}

	close(): void {
		this.#stop();
		this.#store?.stop();
		this.#chunks?.stop();
		if (this.format) {
			this.format = null;
			try {
				this.#source.onStream?.(null);
			} catch (e) {
				this.#log(`[camera] onStream failed: ${e}`);
			}
		}
	}
}
