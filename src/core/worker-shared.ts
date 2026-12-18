// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Worker mode's shared-memory transport: console input, evdev input, frames,
// shm reads and vsock packets through SharedArrayBuffers instead of messages.

import { xrgbToRgba, type DisplayFrame, type DisplayMode } from "./virtio-display.ts";
import type { InputHost } from "./virtio-input.ts";
import { EVDEV_OP, type FromWorker, type ToWorker } from "./worker-protocol.ts";

export type KernelTransport = "inline" | "messages" | "shared";

export interface SharedKernelTarget {
	poller: unknown;
	idleWake: (() => void) | null;
	display: {
		mode: DisplayMode | null;
		stats: { attaches: number; detaches: number };
		pixels(): Uint8Array | null;
	};
	stats: { idles: number; yields: number; switches: number };
}

const BELL = 0;
const IDLE = 1;
const FRAME_WANT = 2;
const FRAME_NOW = 3;
const CON_HEAD = 4;
const CON_TAIL = 5;
const EV_HEAD = 6;
const EV_TAIL = 7;
const CON_SIZE = 8;
const SHM_HEAD = 9;
const SHM_TAIL = 10;
const VS_HEAD = 11;
const VS_TAIL = 12;
const VS_ACK = 13;

const CTL_BYTES = 64;
const CON_CAP = 1 << 16;
const EV_CAP = 1 << 12;
const SHM_CAP = 1 << 8;
const SHM_AT = CTL_BYTES + CON_CAP + EV_CAP * 24;
const VS_CAP = 1 << 19;
const VS_AT = SHM_AT + SHM_CAP * 32;
const CTL_SIZE = VS_AT + VS_CAP;
const RETRY_MS = 2;

const F_STATE = 0;
const F_SLOT = 4;
const FRESH = 4;
const FRAME_DATA = 64;

export function sharedMemoryAvailable(): boolean {
	if (typeof SharedArrayBuffer !== "function" || typeof Atomics !== "object") return false;
	if ((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === false) return false;
	if (typeof MessageChannel !== "function") return true;
	const ch = new MessageChannel();
	try {
		ch.port1.postMessage(new SharedArrayBuffer(8));
		return true;
	} catch {
		return false;
	} finally {
		ch.port1.close();
		ch.port2.close();
	}
}

export function newSharedControl(): SharedArrayBuffer {
	return new SharedArrayBuffer(CTL_SIZE);
}

export class SharedOwner {
	#ctl: Int32Array;
	#con: Uint8Array;
	#ev: Float64Array;
	#shm: Float64Array;
	#vs: Uint8Array;
	#post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void;
	#vsSent = 0;
	#shmReads = new Map<number, { resolve: (data: Uint8Array) => void; reject: (e: Error) => void }>();
	#shmSeq = 0;
	#conPending: Uint8Array[] = [];
	#evPending: number[] = [];
	#vsPending: Uint8Array[] = [];
	#retry: ReturnType<typeof setTimeout> | undefined;
	#closed = false;
	readonly frames = new SharedFrames();

	constructor(buffer: SharedArrayBuffer, post: (msg: ToWorker, transfer?: ArrayBuffer[]) => void) {
		this.#ctl = new Int32Array(buffer, 0, CTL_BYTES / 4);
		this.#con = new Uint8Array(buffer, CTL_BYTES, CON_CAP);
		this.#ev = new Float64Array(buffer, CTL_BYTES + CON_CAP, EV_CAP * 3);
		this.#shm = new Float64Array(buffer, SHM_AT, SHM_CAP * 4);
		this.#vs = new Uint8Array(buffer, VS_AT, VS_CAP);
		this.#post = post;
	}

	shmRead(id: number, offset: number, length: number): Promise<Uint8Array> | null {
		if (this.#closed) return null;
		const c = this.#ctl;
		const head = Atomics.load(c, SHM_HEAD);
		if (((head - Atomics.load(c, SHM_TAIL)) | 0) >= SHM_CAP) return null;
		const seq = (this.#shmSeq = (this.#shmSeq % 0x7fffffff) + 1);
		const at = (head & (SHM_CAP - 1)) * 4;
		this.#shm[at] = seq;
		this.#shm[at + 1] = id;
		this.#shm[at + 2] = offset;
		this.#shm[at + 3] = length;
		Atomics.store(c, SHM_HEAD, (head + 1) | 0);
		const p = new Promise<Uint8Array>((resolve, reject) => this.#shmReads.set(seq, { resolve, reject }));
		this.#ring();
		return p;
	}

	shmAnswer(seq: number, data: Uint8Array | null, error: Error | null): void {
		const r = this.#shmReads.get(seq);
		if (!r) return;
		this.#shmReads.delete(seq);
		if (data) r.resolve(data);
		else r.reject(error ?? new Error("shm read failed"));
	}

	writeConsole(bytes: Uint8Array): void {
		if (this.#closed || !bytes.length) return;
		this.#conPending.push(bytes);
		this.#pump();
	}

	evdev(op: number, a: number, b: number): void {
		if (this.#closed) return;
		this.#evPending.push(op, a, b);
		this.#pump();
	}

	vsock(packets: Uint8Array[]): void {
		if (this.#closed || !packets.length) return;
		const c = this.#ctl;
		if (
			!this.#vsPending.length &&
			Atomics.load(c, VS_HEAD) === Atomics.load(c, VS_TAIL) &&
			(this.#vsSent !== Atomics.load(c, VS_ACK) || Atomics.load(c, IDLE) !== 0)
		) {
			this.#vsSent = (this.#vsSent + 1) | 0;
			this.#post(
				{ t: "vsock", packets },
				packets.map((p) => p.buffer as ArrayBuffer),
			);
			return;
		}
		for (const p of packets) this.#vsPending.push(p);
		this.#pump();
	}

	resize(cols: number, rows: number): void {
		if (this.#closed || !cols || !rows) return;
		Atomics.store(this.#ctl, CON_SIZE, (Math.min(rows, 0xffff) << 16) | Math.min(cols, 0xffff));
		this.#ring();
	}

	wantFrame(): void {
		if (this.#closed || Atomics.load(this.#ctl, FRAME_WANT)) return;
		Atomics.store(this.#ctl, FRAME_WANT, 1);
		this.#ring();
	}

	wantFrameNow(id: number): void {
		if (this.#closed) return;
		Atomics.store(this.#ctl, FRAME_NOW, id);
		this.#ring();
	}

	close(error?: () => Error): void {
		this.#closed = true;
		clearTimeout(this.#retry);
		this.#conPending = [];
		this.#evPending = [];
		this.#vsPending = [];
		for (const r of this.#shmReads.values()) r.reject(error?.() ?? new Error("the kernel exited"));
		this.#shmReads.clear();
	}

	#pump(): void {
		const c = this.#ctl;
		let wrote = false;
		if (this.#conPending.length) {
			let head = Atomics.load(c, CON_HEAD);
			const tail = Atomics.load(c, CON_TAIL);
			let free = CON_CAP - ((head - tail) | 0);
			while (this.#conPending.length && free > 0) {
				const chunk = this.#conPending[0]!;
				const n = Math.min(free, chunk.length);
				const at = head & (CON_CAP - 1);
				const first = Math.min(n, CON_CAP - at);
				this.#con.set(chunk.subarray(0, first), at);
				if (n > first) this.#con.set(chunk.subarray(first, n), 0);
				head = (head + n) | 0;
				free -= n;
				if (n === chunk.length) this.#conPending.shift();
				else this.#conPending[0] = chunk.subarray(n);
				wrote = true;
			}
			Atomics.store(c, CON_HEAD, head);
		}
		if (this.#evPending.length) {
			let head = Atomics.load(c, EV_HEAD);
			const tail = Atomics.load(c, EV_TAIL);
			const free = EV_CAP - ((head - tail) | 0);
			const n = Math.min(free, this.#evPending.length / 3);
			const q = this.#evPending;
			for (let i = 0; i < n; i++) {
				const at = ((head + i) & (EV_CAP - 1)) * 3;
				this.#ev[at] = q[i * 3]!;
				this.#ev[at + 1] = q[i * 3 + 1]!;
				this.#ev[at + 2] = q[i * 3 + 2]!;
			}
			if (n) {
				head = (head + n) | 0;
				Atomics.store(c, EV_HEAD, head);
				q.splice(0, n * 3);
				wrote = true;
			}
		}
		if (this.#vsPending.length) {
			let head = Atomics.load(c, VS_HEAD);
			let free = VS_CAP - ((head - Atomics.load(c, VS_TAIL)) | 0);
			const q = this.#vsPending;
			const ring = this.#vs;
			let n = 0;
			for (; n < q.length && 4 + q[n]!.length <= free; n++) {
				const p = q[n]!;
				const len = p.length;
				for (let i = 0; i < 4; i++) ring[(head + i) & (VS_CAP - 1)] = (len >>> (i * 8)) & 255;
				const at = (head + 4) & (VS_CAP - 1);
				const first = Math.min(len, VS_CAP - at);
				ring.set(p.subarray(0, first), at);
				if (len > first) ring.set(p.subarray(first), 0);
				head = (head + 4 + len) | 0;
				free -= 4 + len;
			}
			if (n) {
				q.splice(0, n);
				Atomics.store(c, VS_HEAD, head);
				wrote = true;
			}
		}
		if (wrote) this.#ring();
		if ((this.#conPending.length || this.#evPending.length || this.#vsPending.length) && this.#retry === undefined)
			this.#retry = setTimeout(() => {
				this.#retry = undefined;
				if (!this.#closed) this.#pump();
			}, RETRY_MS);
	}

	#ring(): void {
		Atomics.add(this.#ctl, BELL, 1);
		if (Atomics.compareExchange(this.#ctl, IDLE, 1, 2) === 1) this.#post({ t: "kick" });
	}
}

export class SharedFrames {
	#i32: Int32Array | null = null;
	#buf: SharedArrayBuffer | null = null;
	#cap = 0;
	#front = 0;
	#pinned = false;
	ready = false;

	adopt(buffer: SharedArrayBuffer | null, cap: number): void {
		this.ready = !!buffer;
		this.#buf = buffer;
		this.#i32 = buffer ? new Int32Array(buffer, 0, FRAME_DATA / 4) : null;
		this.#cap = cap;
		this.#front = 0;
		this.#pinned = false;
	}

	#acquire(): void {
		const h = this.#i32;
		if (!h || this.#pinned) return;
		this.#pinned = true;
		queueMicrotask(() => (this.#pinned = false));
		if (Atomics.load(h, F_STATE) & FRESH) this.#front = Atomics.exchange(h, F_STATE, this.#front) & 3;
	}

	get seq(): number {
		this.#acquire();
		return this.#i32 ? Atomics.load(this.#i32, F_SLOT + this.#front * 4 + 2) : 0;
	}

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		this.#acquire();
		const h = this.#i32;
		if (!h) return null;
		const s = F_SLOT + this.#front * 4;
		const width = h[s]!;
		const height = h[s + 1]!;
		if (!width || !height) return null;
		const src = new Uint8Array(this.#buf!, FRAME_DATA + this.#front * this.#cap, width * height * 4);
		return { width, height, data: xrgbToRgba(src, width, height, out, h[s + 3]!) };
	}
}

export interface SharedServerTarget {
	kernel: SharedKernelTarget;
	write(bytes: Uint8Array): void;
	resize(cols: number, rows: number): void;
	evdev: InputHost | undefined;
	shmRead?(seq: number, id: number, offset: number, length: number): void;
	vsock?(pkt: Uint8Array): void;
}

export function applyEvdev(ev: InputHost, op: number, a: number, b: number): void {
	switch (op) {
		case EVDEV_OP.key:
			ev.key(a, !!b);
			break;
		case EVDEV_OP.button:
			ev.button(a, !!b);
			break;
		case EVDEV_OP.move:
			ev.move(a, b);
			break;
		case EVDEV_OP.wheel:
			ev.wheel(a);
			break;
		case EVDEV_OP.moveTo:
			ev.moveTo(a, b);
			break;
		case EVDEV_OP.tabletButton:
			ev.tabletButton(a, !!b);
			break;
		case EVDEV_OP.tabletWheel:
			ev.tabletWheel(a);
			break;
		case EVDEV_OP.releaseAll:
			ev.releaseAll();
			break;
	}
}

export class SharedServer {
	#ctl: Int32Array;
	#con: Uint8Array;
	#ev: Float64Array;
	#shm: Float64Array;
	#vs: Uint8Array;
	#post: (msg: FromWorker, transfer?: ArrayBuffer[]) => void;
	#log: (msg: string) => void;
	#t: SharedServerTarget | null = null;
	#seen = 0;
	#nowAnswered = 0;
	#size = 0;
	#wantPending = false;
	#sentRan = -1;
	#sentGen = -1;
	#fbuf: SharedArrayBuffer | null = null;
	#fi32: Int32Array | null = null;
	#fcap = 0;
	#back = 2;
	#published = 0;
	framesByMessage = false;

	constructor(buffer: SharedArrayBuffer, post: (msg: FromWorker, transfer?: ArrayBuffer[]) => void, log: (msg: string) => void) {
		this.#ctl = new Int32Array(buffer, 0, CTL_BYTES / 4);
		this.#con = new Uint8Array(buffer, CTL_BYTES, CON_CAP);
		this.#ev = new Float64Array(buffer, CTL_BYTES + CON_CAP, EV_CAP * 3);
		this.#shm = new Float64Array(buffer, SHM_AT, SHM_CAP * 4);
		this.#vs = new Uint8Array(buffer, VS_AT, VS_CAP);
		this.#post = post;
		this.#log = log;
	}

	attach(t: SharedServerTarget): void {
		this.#t = t;
		t.kernel.poller = this;
		if (t.kernel.idleWake) Atomics.store(this.#ctl, IDLE, 1);
		this.drain(false);
	}

	detach(): void {
		if (this.#t?.kernel.poller === this) this.#t.kernel.poller = null;
		this.#t = null;
		Atomics.store(this.#ctl, IDLE, 0);
	}

	poll(): void {
		if (this.#ctl[BELL] !== this.#seen || this.#wantPending) this.drain(true);
	}

	idle(): boolean {
		Atomics.store(this.#ctl, IDLE, 1);
		if (Atomics.load(this.#ctl, BELL) === this.#seen) return false;
		Atomics.store(this.#ctl, IDLE, 0);
		this.drain(true);
		return true;
	}

	awake(): void {
		Atomics.store(this.#ctl, IDLE, 0);
	}

	vsockAck(): void {
		Atomics.add(this.#ctl, VS_ACK, 1);
	}

	kicked(): void {
		const k = this.#t?.kernel;
		if (k?.idleWake) Atomics.compareExchange(this.#ctl, IDLE, 2, 1);
		this.drain(false);
	}

	drain(running: boolean): void {
		const t = this.#t;
		if (!t) return;
		const c = this.#ctl;
		this.#seen = Atomics.load(c, BELL);
		const size = Atomics.load(c, CON_SIZE);
		if (size !== this.#size) {
			this.#size = size;
			t.resize(size & 0xffff, size >>> 16);
		}
		const ch = Atomics.load(c, CON_HEAD);
		let ct = Atomics.load(c, CON_TAIL);
		const cn = (ch - ct) | 0;
		if (cn > 0) {
			const out = new Uint8Array(cn);
			const at = ct & (CON_CAP - 1);
			const first = Math.min(cn, CON_CAP - at);
			out.set(this.#con.subarray(at, at + first));
			if (cn > first) out.set(this.#con.subarray(0, cn - first), first);
			ct = (ct + cn) | 0;
			Atomics.store(c, CON_TAIL, ct);
			t.write(out);
		}
		const eh = Atomics.load(c, EV_HEAD);
		let et = Atomics.load(c, EV_TAIL);
		if (eh !== et) {
			const ev = t.evdev;
			for (; et !== eh; et = (et + 1) | 0) {
				const at = (et & (EV_CAP - 1)) * 3;
				if (ev) applyEvdev(ev, this.#ev[at]!, this.#ev[at + 1]!, this.#ev[at + 2]!);
			}
			Atomics.store(c, EV_TAIL, et);
		}
		this.drainShm();
		const vh = Atomics.load(c, VS_HEAD);
		let vt = Atomics.load(c, VS_TAIL);
		if (vh !== vt) {
			const ring = this.#vs;
			while (vt !== vh) {
				let len = 0;
				for (let i = 0; i < 4; i++) len |= ring[(vt + i) & (VS_CAP - 1)]! << (i * 8);
				const at = (vt + 4) & (VS_CAP - 1);
				const first = Math.min(len, VS_CAP - at);
				const pkt = new Uint8Array(len);
				pkt.set(ring.subarray(at, at + first));
				if (len > first) pkt.set(ring.subarray(0, len - first), first);
				vt = (vt + 4 + len) | 0;
				t.vsock?.(pkt);
			}
			Atomics.store(c, VS_TAIL, vt);
		}
		this.#serveFrames(t.kernel, running);
	}

	drainShm(): void {
		const t = this.#t;
		if (!t) return;
		const c = this.#ctl;
		const head = Atomics.load(c, SHM_HEAD);
		let tail = Atomics.load(c, SHM_TAIL);
		for (; tail !== head; tail = (tail + 1) | 0) {
			const at = (tail & (SHM_CAP - 1)) * 4;
			const s = this.#shm;
			const seq = s[at]!;
			const id = s[at + 1]!;
			const offset = s[at + 2]!;
			const length = s[at + 3]!;
			Atomics.store(c, SHM_TAIL, (tail + 1) | 0);
			if (t.shmRead) t.shmRead(seq, id, offset, length);
			else this.#post({ t: "shm-read", seq, ok: false, code: "ENODEV", message: "read: the kernel has no kwshm" });
		}
	}

	#serveFrames(k: SharedKernelTarget, running: boolean): void {
		const c = this.#ctl;
		const want = Atomics.load(c, FRAME_WANT) !== 0;
		const nowId = Atomics.load(c, FRAME_NOW);
		const now = nowId !== this.#nowAnswered;
		this.#wantPending = false;
		if (!want && !now) return;
		const d = k.display;
		const mode = d.mode;
		if (mode && this.#fi32 && !this.framesByMessage) {
			const ran = k.stats.idles + k.stats.yields + k.stats.switches;
			const gen = d.stats.attaches + d.stats.detaches;
			if (running || ran !== this.#sentRan || gen !== this.#sentGen) {
				Atomics.store(c, FRAME_WANT, 0);
				this.#publish(mode, d.pixels());
				this.#sentRan = ran;
				this.#sentGen = gen;
			} else if (want) this.#wantPending = true;
		} else if (want && !mode) Atomics.store(c, FRAME_WANT, 0);
		if (now) {
			this.#nowAnswered = nowId;
			this.#post({ t: "frame-ready", id: nowId, mode });
		}
	}

	#publish(mode: DisplayMode, px: Uint8Array | null): void {
		const h = this.#fi32!;
		if (!px) return;
		const row = mode.width * 4;
		const n = row * mode.height;
		if (n > this.#fcap) return;
		const dst = new Uint8Array(this.#fbuf!, FRAME_DATA + this.#back * this.#fcap, n);
		if (mode.stride === row) dst.set(px.subarray(0, n));
		else for (let y = 0; y < mode.height; y++) dst.set(px.subarray(y * mode.stride, y * mode.stride + row), y * row);
		const s = F_SLOT + this.#back * 4;
		h[s] = mode.width;
		h[s + 1] = mode.height;
		h[s + 3] = mode.format;
		Atomics.store(h, s + 2, ++this.#published);
		this.#back = Atomics.exchange(h, F_STATE, this.#back | FRESH) & 3;
	}

	onMode(mode: DisplayMode | null): void {
		if (!mode || this.framesByMessage) return;
		const need = mode.width * mode.height * 4;
		if (this.#fbuf && need <= this.#fcap) return;
		let buf: SharedArrayBuffer;
		try {
			buf = new SharedArrayBuffer(FRAME_DATA + 3 * need);
		} catch (e) {
			this.#log(`[host] no shared frame buffer for ${mode.width}x${mode.height} (${(e as Error)?.message ?? e}); frames go by messages`);
			this.framesByMessage = true;
			this.#fbuf = null;
			this.#fi32 = null;
			this.#post({ t: "frame-buffer", buffer: null, cap: 0 });
			return;
		}
		this.#fbuf = buf;
		this.#fi32 = new Int32Array(buf, 0, FRAME_DATA / 4);
		this.#fcap = need;
		this.#back = 2;
		Atomics.store(this.#fi32, F_STATE, 1);
		for (let i = 0; i < 3; i++) this.#fi32[F_SLOT + i * 4 + 2] = this.#published;
		this.#sentRan = -1;
		this.#post({ t: "frame-buffer", buffer: buf, cap: need });
	}
}

export const SharedTransportHost = SharedOwner;
export const SharedTransportWorker = SharedServer;
