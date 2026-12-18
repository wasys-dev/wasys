// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwtty wire framing, constants, and PtyError helpers, from unkernel's js/core/tty.ts.

export const TTY_VERSION = 1;
export const TTY_MAX_WRITE = 4096;
export const TTY_HEADER_SIZE = 4;
export const TTY_MAX_PAYLOAD = 0xffff;
export const TTY_FLAG_CRITICAL = 1;
export const TTY_OPT_CRITICAL = 0x80;

export const TTY_OPEN = 1;
export const TTY_DATA = 2;
export const TTY_RESIZE = 3;
export const TTY_SIGNAL = 6;
export const TTY_EOF = 7;
export const TTY_OPENED = 1;
export const TTY_EXIT = 4;
export const TTY_ERROR = 5;
export const TTY_STDERR = 8;
export const TTY_OPT_TERM = 1;
export const TTY_OPT_ENV = 2;
export const TTY_OPT_ARG = 3;
export const TTY_OPT_CWD = 4;
export const TTY_OPT_PIPES = 5;
export const TTY_OPT_CONNECT = 6;
export const TTY_OPT_USER = 7;
export const TTY_OPT_DETACH = 8;
export const TTY_OPT_ATTACH = 9;
export const TTY_OPT_REPLAY = 10;
export const TTY_FEATURE_PIPES = 1;
export const TTY_FEATURE_CONNECT = 2;
export const TTY_FEATURE_USER = 4;
export const TTY_FEATURE_DETACH = 8;
export const TTY_DETACH_TIMEOUT = 60000;

export const TTY_SIGNALS = ["HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "BUS", "FPE", "KILL", "USR1", "SEGV", "USR2", "PIPE", "ALRM", "TERM",
	"CHLD", "CONT", "STOP", "TSTP", "TTIN", "TTOU", "URG", "XCPU", "XFSZ", "VTALRM", "PROF", "WINCH", "IO", "PWR", "SYS"] as const;

const DEFAULT_TERM = "xterm-256color";
const EMPTY = new Uint8Array(0);

export type PtyErrorCode =
	| "ETIMEDOUT"
	| "EPROTO"
	| "EREMOTE"
	| "ECONNREFUSED"
	| "ABORTED"
	| "ECONNRESET"
	| "ECONNABORTED"
	| "EPIPE"
	| "ENODEV"
	| "ENOENT"
	| "ENOBUFS";

export type PtyStartStage = "exec" | "chdir" | "user";

export class PtyError extends Error {
	readonly code: PtyErrorCode;
	readonly stage?: PtyStartStage;
	readonly guestCode?: string;
	constructor(code: PtyErrorCode, message: string, cause?: unknown, start?: { stage: PtyStartStage; guestCode?: string }) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "PtyError";
		this.code = code;
		this.stage = start?.stage;
		this.guestCode = start?.guestCode;
	}
}

export interface PtySize {
	cols: number;
	rows: number;
	xpixel?: number;
	ypixel?: number;
}

export interface TtyFrame {
	type: number;
	flags: number;
	payload: Uint8Array;
}

function u16(v: number | undefined, what: string): number {
	const n = v ?? 0;
	if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new RangeError(`kwtty: ${what} ${v} is not an integer from 0 to 65535`);
	return n;
}

export function encodeTtyFrame(type: number, payload: Uint8Array = EMPTY, flags = 0): Uint8Array {
	const n = payload.length;
	if (n > TTY_MAX_PAYLOAD) throw new RangeError(`kwtty: a frame payload of ${n} bytes (at most ${TTY_MAX_PAYLOAD})`);
	const f = new Uint8Array(TTY_HEADER_SIZE + n);
	f[0] = type;
	f[1] = flags;
	f[2] = n & 0xff;
	f[3] = n >> 8;
	f.set(payload, TTY_HEADER_SIZE);
	return f;
}

function sizeBytes(s: PtySize): Uint8Array {
	const b = new Uint8Array(8);
	const dv = new DataView(b.buffer);
	dv.setUint16(0, u16(s.rows, "rows"), true);
	dv.setUint16(2, u16(s.cols, "cols"), true);
	dv.setUint16(4, u16(s.xpixel, "xpixel"), true);
	dv.setUint16(6, u16(s.ypixel, "ypixel"), true);
	return b;
}

export function encodeTtyResize(s: PtySize): Uint8Array {
	return sizeBytes(s);
}

export function encodeTtyOpen(opts: PtySize & { term?: string; env?: Record<string, string>; cwd?: string; file?: string; args?: readonly string[]; pipes?: boolean; connect?: number; user?: string | number; asDefault?: boolean; detach?: { id: string; timeout?: number } }): Uint8Array {
	const enc = new TextEncoder();
	const { parts, opt } = openParts(opts);
	const term = opts.term ?? (opts.pipes || opts.connect !== undefined ? undefined : DEFAULT_TERM);
	if (term !== undefined) {
		if (!/^[\x20-\x7e]{1,64}$/.test(term)) throw new RangeError(`kwtty: TERM ${JSON.stringify(term)} is not 1 to 64 printable ASCII characters`);
		opt(TTY_OPT_TERM, enc.encode(term));
	}
	for (const [k, v] of Object.entries(opts.env ?? {})) {
		if (!k || k.includes("=") || k.includes("\0") || String(v).includes("\0")) throw new RangeError(`kwtty: environment variable ${JSON.stringify(k)}: a name must be non-empty without "=", and neither may contain NUL`);
		const kv = enc.encode(`${k}=${v}`);
		if (kv.length > TTY_MAX_PAYLOAD) throw new RangeError(`kwtty: environment variable ${k} is too long`);
		opt(TTY_OPT_ENV, kv);
	}
	if (opts.file !== undefined) {
		for (const a of [opts.file, ...(opts.args ?? [])]) {
			if (a.includes("\0")) throw new RangeError(`kwtty: argument ${JSON.stringify(a)} contains NUL`);
			opt(TTY_OPT_ARG | TTY_OPT_CRITICAL, enc.encode(a));
		}
		if (!opts.file) throw new RangeError("kwtty: the program name is empty");
	} else if (opts.args?.length) throw new RangeError("kwtty: args without a program (file)");
	if (opts.cwd !== undefined) {
		if (!opts.cwd || opts.cwd.includes("\0")) throw new RangeError(`kwtty: cwd ${JSON.stringify(opts.cwd)} is empty or contains NUL`);
		opt(TTY_OPT_CWD | TTY_OPT_CRITICAL, enc.encode(opts.cwd));
	}
	if (opts.pipes) opt(TTY_OPT_PIPES | TTY_OPT_CRITICAL, EMPTY);
	if (opts.connect !== undefined) {
		const port = opts.connect;
		if (!Number.isInteger(port) || port < 1 || port > 0xffff) throw new RangeError(`kwtty: TCP port ${port} is not an integer from 1 to 65535`);
		opt(TTY_OPT_CONNECT | TTY_OPT_CRITICAL, Uint8Array.of(port & 0xff, port >> 8));
	} else {
		const u = opts.user === undefined ? "" : String(opts.user);
		if (typeof opts.user === "number" ? !Number.isInteger(opts.user) || opts.user < 0 || opts.user > 0xffffffff : !/^[^\0:\n]{0,64}$/.test(u) || (opts.user !== undefined && !u))
			throw new RangeError(`kwtty: user ${JSON.stringify(opts.user)} is not a uid or a name of 1 to 64 characters without ":", newline or NUL`);
		opt(TTY_OPT_USER | (u === "" || u === "root" || u === "0" || opts.asDefault ? 0 : TTY_OPT_CRITICAL), enc.encode(u));
	}
	if (opts.detach) {
		if (opts.pipes || opts.connect !== undefined) throw new RangeError("kwtty: only a session on a pty can be detachable");
		const t = opts.detach.timeout ?? 0;
		if (!Number.isInteger(t) || t < 0 || t > 0xffffffff) throw new RangeError(`kwtty: detachTimeout ${t} is not an integer number of ms from 0 to 2^32 - 1`);
		const id = sessionIdBytes(opts.detach.id);
		const v = new Uint8Array(4 + id.length);
		new DataView(v.buffer).setUint32(0, t, true);
		v.set(id, 4);
		opt(TTY_OPT_DETACH, v);
	}
	return joinParts(parts);
}

export function encodeTtyAttach(opts: PtySize & { id: string; replay?: boolean }): Uint8Array {
	const { parts, opt } = openParts(opts);
	opt(TTY_OPT_ATTACH | TTY_OPT_CRITICAL, sessionIdBytes(opts.id));
	if (opts.replay) opt(TTY_OPT_REPLAY, EMPTY);
	return joinParts(parts);
}

function sessionIdBytes(id: string): Uint8Array {
	if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new RangeError(`kwtty: session id ${JSON.stringify(id)} is not 1 to 64 of A-Z a-z 0-9 . _ -`);
	return new TextEncoder().encode(id);
}

function openParts(size: PtySize) {
	const parts: Uint8Array[] = [];
	const head = new Uint8Array(2);
	new DataView(head.buffer).setUint16(0, TTY_VERSION, true);
	parts.push(head, sizeBytes(size));
	const opt = (tag: number, value: Uint8Array) => {
		const h = new Uint8Array(3);
		h[0] = tag;
		h[1] = value.length & 0xff;
		h[2] = value.length >> 8;
		parts.push(h, value);
	};
	return { parts, opt };
}

function joinParts(parts: Uint8Array[]): Uint8Array {
	let n = 0;
	for (const p of parts) n += p.length;
	if (n > TTY_MAX_PAYLOAD) throw new RangeError(`kwtty: the OPEN frame would be ${n} bytes (at most ${TTY_MAX_PAYLOAD}); pass less environment`);
	const out = new Uint8Array(n);
	n = 0;
	for (const p of parts) {
		out.set(p, n);
		n += p.length;
	}
	return out;
}

export class TtyFrameParser {
	#chunks: Uint8Array[] = [];
	#head = 0;
	#len = 0;
	#frames: TtyFrame[] = [];

	get buffered(): number {
		return this.#len;
	}

	push(chunk: Uint8Array): void {
		if (!chunk.length) return;
		this.#chunks.push(chunk);
		this.#len += chunk.length;
		while (this.#len >= TTY_HEADER_SIZE) {
			const h = this.#read(TTY_HEADER_SIZE, false);
			const n = h[2]! | (h[3]! << 8);
			if (this.#len < TTY_HEADER_SIZE + n) break;
			this.#read(TTY_HEADER_SIZE, true);
			this.#frames.push({ type: h[0]!, flags: h[1]!, payload: this.#read(n, true) });
		}
	}

	peek(): TtyFrame | undefined {
		return this.#frames[0];
	}

	next(): TtyFrame | undefined {
		return this.#frames.shift();
	}

	rest(): Uint8Array {
		const parts: Uint8Array[] = [];
		for (const f of this.#frames) parts.push(encodeTtyFrame(f.type, f.payload, f.flags));
		if (this.#len) parts.push(this.#read(this.#len, true));
		this.#frames = [];
		this.#chunks = [];
		this.#head = 0;
		this.#len = 0;
		let n = 0;
		for (const p of parts) n += p.length;
		if (parts.length === 1) return parts[0]!.slice();
		const out = new Uint8Array(n);
		n = 0;
		for (const p of parts) {
			out.set(p, n);
			n += p.length;
		}
		return out;
	}

	#read(n: number, consume: boolean): Uint8Array {
		if (!n) return EMPTY;
		const first = this.#chunks[0]!;
		let out: Uint8Array;
		if (first.length - this.#head >= n) {
			out = first.subarray(this.#head, this.#head + n);
			if (consume) {
				this.#head += n;
				if (this.#head === first.length) {
					this.#chunks.shift();
					this.#head = 0;
				}
			}
		} else {
			out = new Uint8Array(n);
			let at = 0, i = 0, off = this.#head;
			while (at < n) {
				const c = this.#chunks[i]!;
				const k = Math.min(n - at, c.length - off);
				out.set(c.subarray(off, off + k), at);
				at += k;
				off += k;
				if (off === c.length) {
					i++;
					off = 0;
				}
			}
			if (consume) {
				this.#chunks.splice(0, i);
				this.#head = off;
			}
		}
		if (consume) this.#len -= n;
		return out;
	}
}
