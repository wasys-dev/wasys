// SPDX-License-Identifier: MIT
// Compatibility tests for the wasys unkernel-compatible HTTP/1.1 client
// (`fetchOver`), WebSocket client (`websocketOver`) and SIMD guest helpers
// (`getSimd`), mirroring the scenarios of the upstream unkernel test suite
// (test/http.test.ts, test/ws.test.ts, test/simd.test.ts) without a kernel:
// a fake GuestConnect whose connections are in-memory web streams, with the
// test playing the guest's server byte by byte and frame by frame.
//
//   node --test test/unkernel-http-ws-simd-compat.test.ts
import test from "node:test";
import assert from "node:assert/strict";

import {
	HTTP_MAX_HEADER_BYTES,
	WebSocketHandshakeError,
	fetchOver,
	getSimd,
	websocketOver,
	SIMD_SCRATCH_BYTES,
	type ByteDuplex,
	type GuestConnect,
	type GuestWebSocket,
} from "../src/core/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// HTTP/1.1 streaming
// ---------------------------------------------------------------------------

/** The server's side of one connection. */
class ServerConn {
	readonly port: number;
	readonly duplex: ByteDuplex;
	/** Everything the host sent. */
	received = new Uint8Array(0);
	/** How the host ended its sending side: "close" (half-close), "abort", or not yet. */
	hostEnd: "close" | "abort" | undefined;
	/** The host cancelled its reading side. */
	readCancelled = false;
	#queue: Array<Uint8Array | null | Error> = [];
	#rc!: ReadableStreamDefaultController<Uint8Array>;
	#want = false;
	#waiters: Array<() => void> = [];

	constructor(port: number) {
		this.port = port;
		const readable = new ReadableStream<Uint8Array>({
			start: (c) => {
				this.#rc = c;
			},
			pull: () => {
				this.#want = true;
				this.#pump();
			},
			cancel: () => {
				this.readCancelled = true;
			},
		}, { highWaterMark: 0 });
		const writable = new WritableStream<Uint8Array>({
			write: (chunk) => {
				if (this.hostEnd) throw new Error("write after end");
				const all = new Uint8Array(this.received.length + chunk.length);
				all.set(this.received);
				all.set(chunk, this.received.length);
				this.received = all;
				for (const w of this.#waiters.splice(0)) w();
			},
			close: () => {
				this.hostEnd = "close";
				for (const w of this.#waiters.splice(0)) w();
			},
			abort: () => {
				this.hostEnd = "abort";
				for (const w of this.#waiters.splice(0)) w();
			},
		});
		this.duplex = { readable, writable };
	}

	get text(): string {
		return dec.decode(this.received);
	}

	/** Wait until what the host sent satisfies `pred`. */
	async until(pred: (text: string) => boolean): Promise<string> {
		while (!pred(this.text)) {
			if (this.hostEnd) assert.fail(`host ended (${this.hostEnd}) with ${JSON.stringify(this.text)}`);
			await new Promise<void>((r) => this.#waiters.push(r));
		}
		return this.text;
	}

	/** The request head, once it is all in. */
	head(): Promise<string> {
		return this.until((t) => t.includes("\r\n\r\n")).then((t) => t.slice(0, t.indexOf("\r\n\r\n") + 4));
	}

	/** Each send is one chunk for the host's reader. */
	send(...parts: Array<string | Uint8Array>): void {
		for (const p of parts) this.#queue.push(typeof p === "string" ? enc.encode(p) : p);
		this.#pump();
	}

	end(): void {
		this.#queue.push(null);
		this.#pump();
	}

	error(e: Error): void {
		this.#queue.push(e);
		this.#pump();
	}

	#pump(): void {
		if (!this.#want || this.readCancelled) return;
		const next = this.#queue.shift();
		if (next === undefined) return;
		this.#want = false;
		if (next === null) this.#rc.close();
		else if (next instanceof Error) this.#rc.error(next);
		else this.#rc.enqueue(next);
	}
}

/** A GuestConnect whose connections the test serves. */
function fake(serve?: (c: ServerConn) => void | Promise<void>) {
	const conns: ServerConn[] = [];
	let next: ((c: ServerConn) => void) | undefined;
	const connect: GuestConnect = async (port, opts) => {
		assert.ok("signal" in opts);
		const c = new ServerConn(port);
		conns.push(c);
		next?.(c);
		next = undefined;
		if (serve) void Promise.resolve(serve(c)).catch((e) => c.error(e));
		return c.duplex;
	};
	const accept = () =>
		conns.length ? Promise.resolve(conns[conns.length - 1]!) : new Promise<ServerConn>((r) => (next = r));
	return { connect, conns, accept };
}

/** Serve one fixed response once the request head is in. */
const respond = (...parts: string[]) => async (c: ServerConn) => {
	await c.head();
	c.send(...parts);
	c.end();
};

test("http: GET with Content-Length, request shape, ordered close", async () => {
	const f = fake(respond("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"));
	const res = await fetchOver(f.connect, "http://localhost:8000/a/b?x=1&y=2");
	assert.equal(res.status, 200);
	assert.equal(res.statusText, "OK");
	assert.equal(res.ok, true);
	assert.equal(res.headers.get("content-type"), "text/plain");
	assert.equal(res.headers.get("content-length"), "5");
	assert.equal(res.headers.get("connection"), null);
	assert.equal(await res.text(), "hello");
	const c = f.conns[0]!;
	assert.equal(c.port, 8000);
	const head = c.text;
	assert.match(head, /^GET \/a\/b\?x=1&y=2 HTTP\/1\.1\r\nHost: localhost:8000\r\n/);
	assert.match(head, /\r\nConnection: close\r\n/i);
	assert.match(head, /\r\nAccept-Encoding: identity\r\n/i);
	assert.doesNotMatch(head, /content-length|transfer-encoding/i);
	await tick();
	assert.equal(c.hostEnd, "close", "closed in order after the response");
	assert.equal(c.readCancelled, true);
});

test("http: the host does not half-close before the response", async () => {
	const f = fake();
	const p = fetchOver(f.connect, "http://localhost:8000/", { method: "POST", body: "data" });
	const c = await f.accept();
	await c.until((t) => t.endsWith("data"));
	await tick(10);
	assert.equal(c.hostEnd, undefined);
	c.send("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
	const res = await p;
	assert.equal(await res.text(), "");
	await tick();
	assert.equal(c.hostEnd, "close");
});

test("http: chunked, split at awkward places", async () => {
	const wire = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n1a\r\n abcdefghijklmnopqrstuvwxy\r\n0\r\nX-Trailer: t\r\n\r\n";
	// A sample of split points, plus every one-byte split, and one byte per read.
	const splits: number[][] = [[1], [27], [40], [wire.length - 1], Array.from({ length: wire.length - 1 }, (_, i) => i + 1)];
	for (const cuts of splits) {
		const f = fake(async (c) => {
			await c.head();
			let at = 0;
			for (const cut of [...cuts, wire.length]) {
				c.send(wire.slice(at, cut));
				at = cut;
			}
			c.end();
		});
		const res = await fetchOver(f.connect, "http://localhost:8000/");
		assert.equal(res.headers.get("transfer-encoding"), null);
		assert.equal(await res.text(), "hello abcdefghijklmnopqrstuvwxy", `cuts ${cuts.join(",")}`);
	}
});

test("http: body until EOF", async () => {
	const f = fake(respond("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nfirst ", "second ", "third"));
	const res = await fetchOver(f.connect, "http://localhost:8000/");
	assert.equal(await res.text(), "first second third");
});

test("http: no body for HEAD, 204, 304 and 205", async () => {
	for (const [method, status, extra] of [
		["HEAD", 200, "Content-Length: 1234\r\n"],
		["GET", 204, ""],
		["GET", 304, "Content-Length: 99\r\n"],
		["GET", 205, ""],
	] as const) {
		// No end(): the client must not wait for a body.
		const f = fake(async (c) => {
			await c.head();
			c.send(`HTTP/1.1 ${status} Whatever\r\n${extra}ETag: "x"\r\n\r\n`);
		});
		const res = await fetchOver(f.connect, "http://localhost:8000/", { method });
		assert.equal(res.status, status);
		assert.equal(res.body, null);
		assert.equal(res.headers.get("etag"), '"x"');
		assert.equal(await res.text(), "");
		await tick();
		assert.notEqual(f.conns[0]!.hostEnd, undefined);
	}
});

test("http: 100 Continue and other interim responses are skipped", async () => {
	const f = fake(respond("HTTP/1.1 100 Continue\r\n\r\n", "HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 201 Created\r\nContent-Length: 3\r\n\r\nnew"));
	const res = await fetchOver(f.connect, "http://localhost:8000/", { method: "PUT", body: "x" });
	assert.equal(res.status, 201);
	assert.equal(res.statusText, "Created");
	assert.equal(res.headers.get("link"), null);
	assert.equal(await res.text(), "new");
});

test("http: 101 is rejected", async () => {
	const f = fake(respond("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n"));
	await assert.rejects(fetchOver(f.connect, "http://localhost:8000/"), (e: unknown) => e instanceof TypeError && /101/.test(e.message));
	await tick();
	assert.equal(f.conns[0]!.hostEnd, "abort");
});

test("http: repeated headers are kept", async () => {
	const f = fake(respond("HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nset-cookie: b=2; Path=/\r\nVary: Accept\r\nVARY: Origin\r\nContent-Length: 0\r\n\r\n"));
	const res = await fetchOver(f.connect, "http://localhost:8000/");
	assert.deepEqual(res.headers.getSetCookie(), ["a=1", "b=2; Path=/"]);
	assert.equal(res.headers.get("vary"), "Accept, Origin");
});

test("http: hop-by-hop headers are dropped, content-encoding kept", async () => {
	const f = fake(respond("HTTP/1.1 200 OK\r\nConnection: close, X-Hop\r\nX-Hop: 1\r\nKeep-Alive: timeout=5\r\nContent-Encoding: gzip\r\nContent-Length: 1\r\n\r\nz"));
	const res = await fetchOver(f.connect, "http://localhost:8000/");
	assert.equal(res.headers.get("keep-alive"), null);
	assert.equal(res.headers.get("x-hop"), null);
	assert.equal(res.headers.get("content-encoding"), "gzip");
	assert.equal(await res.text(), "z");
});

test("http: POST string body sends Content-Length; stream body goes chunked", async () => {
	const f = fake(async (c) => {
		await c.until((t) => t.endsWith("héllo"));
		c.send("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		c.end();
	});
	const res = await fetchOver(f.connect, "http://localhost:8000/post", { method: "POST", body: "héllo", headers: { "Content-Type": "text/x" } });
	assert.equal(await res.text(), "ok");
	const t = f.conns[0]!.text;
	assert.match(t, /^POST \/post HTTP\/1\.1\r\n/);
	assert.match(t, /\r\nContent-Length: 6\r\n/i);
	assert.match(t, /\r\ncontent-type: text\/x\r\n/i);
	assert.doesNotMatch(t, /transfer-encoding/i);

	const g = fake(async (c) => {
		await c.until((t) => t.endsWith("0\r\n\r\n"));
		c.send("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndone");
		c.end();
	});
	const parts = ["abc", "", "defghijklmnopq"];
	const body = new ReadableStream<Uint8Array>({
		async pull(ctl) {
			const p = parts.shift();
			if (p === undefined) return ctl.close();
			await tick();
			ctl.enqueue(enc.encode(p));
		},
	});
	const res2 = await fetchOver(g.connect, "http://localhost:8000/up", { method: "POST", body });
	assert.equal(await res2.text(), "done");
	const t2 = g.conns[0]!.text;
	assert.match(t2, /\r\nTransfer-Encoding: chunked\r\n/i);
	assert.doesNotMatch(t2, /content-length/i);
	assert.equal(t2.slice(t2.indexOf("\r\n\r\n") + 4), "3\r\nabc\r\ne\r\ndefghijklmnopq\r\n0\r\n\r\n");
});

test("http: a response that arrives before the upload ends resets the request", async () => {
	const f = fake(respond("HTTP/1.1 413 Payload Too Large\r\nContent-Length: 3\r\n\r\nbig"));
	const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }); // never ends
	const res = await fetchOver(f.connect, "http://localhost:8000/", { method: "POST", body });
	assert.equal(res.status, 413);
	assert.equal(await res.text(), "big");
	await tick();
	assert.equal(f.conns[0]!.hostEnd, "abort", "the unfinished request is reset");
});

test("http: only http: URLs", async () => {
	const f = fake();
	for (const url of ["https://localhost:8000/", "ftp://localhost/", "ws://localhost/"])
		await assert.rejects(fetchOver(f.connect, url), (e: unknown) => e instanceof TypeError && /only http:/.test(e.message));
	assert.equal(f.conns.length, 0);
});

test("http: malformed responses reject with a TypeError", async () => {
	for (const wire of ["HTTP/2 200 OK\r\n\r\n", "hello\r\n\r\n", "HTTP/1.1 20 OK\r\n\r\n", "HTTP/1.1 200 OK\r\nbad header\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 1, 2\r\n\r\nx", "HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n", "HTTP/1.1 700 Odd\r\n\r\n"]) {
		const f = fake(respond(wire));
		await assert.rejects(fetchOver(f.connect, "http://localhost:8000/"), (e: unknown) => e instanceof TypeError && /fetchOver: malformed response/.test(e.message), wire);
	}
	const f = fake(respond("HTTP/1.1 200 OK\r\nContent-Le"));
	await assert.rejects(fetchOver(f.connect, "http://localhost:8000/"), /closed inside the response headers/);
	const g = fake(respond());
	await assert.rejects(fetchOver(g.connect, "http://localhost:8000/"), /closed before a response/);
});

test("http: a bad chunk errors the body", async () => {
	const f = fake(respond("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcX\r\n0\r\n\r\n"));
	const res = await fetchOver(f.connect, "http://localhost:8000/");
	await assert.rejects(res.text(), /no CRLF after a chunk/);
	const g = fake(respond("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"));
	await assert.rejects((await fetchOver(g.connect, "http://localhost:8000/")).text(), /chunk size line/);
});

test("http: a truncated body errors the stream and aborts", async () => {
	for (const wire of ["HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\na\r\nshort", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"]) {
		const f = fake(respond(wire));
		const res = await fetchOver(f.connect, "http://localhost:8000/");
		assert.equal(res.status, 200);
		await assert.rejects(res.text(), (e: unknown) => e instanceof TypeError && /before the end of the response body/.test(e.message), wire);
		await tick();
		assert.equal(f.conns[0]!.hostEnd, "abort");
	}
});

test("http: abort before, during connect, while waiting, and mid-body", async () => {
	// Already aborted: no connect.
	const f0 = fake();
	await assert.rejects(fetchOver(f0.connect, "http://localhost:8000/", { signal: AbortSignal.abort() }), { name: "AbortError" });
	assert.equal(f0.conns.length, 0);

	// Waiting for the head.
	const f1 = fake();
	const ac1 = new AbortController();
	const p1 = fetchOver(f1.connect, "http://localhost:8000/", { signal: ac1.signal });
	const c1 = await f1.accept();
	await c1.head();
	const reason = new Error("stop");
	ac1.abort(reason);
	await assert.rejects(p1, (e) => e === reason);
	await tick();
	assert.equal(c1.hostEnd, "abort");
	assert.equal(c1.readCancelled, true);

	// Mid-body.
	const f2 = fake();
	const ac2 = new AbortController();
	const p2 = fetchOver(f2.connect, "http://localhost:8000/", { signal: ac2.signal });
	const c2 = await f2.accept();
	await c2.head();
	c2.send("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nsome");
	const res = await p2;
	const reader = res.body!.getReader();
	assert.equal(dec.decode((await reader.read()).value), "some");
	const pending = reader.read();
	ac2.abort();
	await assert.rejects(pending, { name: "AbortError" });
	await tick();
	assert.equal(c2.hostEnd, "abort");
	assert.equal(c2.readCancelled, true);
});

test("http: header block limit", async () => {
	const big = "x".repeat(1000);
	let wire = "HTTP/1.1 200 OK\r\n";
	while (wire.length < HTTP_MAX_HEADER_BYTES) wire += `X-Big: ${big}\r\n`;
	const f = fake(respond(wire + "\r\n"));
	await assert.rejects(fetchOver(f.connect, "http://localhost:8000/"), (e: unknown) => e instanceof TypeError && /header block over/.test(e.message));
	await tick();
	assert.equal(f.conns[0]!.hostEnd, "abort");
	// Just under it is fine.
	let ok = "HTTP/1.1 200 OK\r\n";
	while (ok.length + 1010 < HTTP_MAX_HEADER_BYTES) ok += `X-Big: ${big}\r\n`;
	const g = fake(respond(ok + "Content-Length: 0\r\n\r\n"));
	assert.equal((await fetchOver(g.connect, "http://localhost:8000/")).status, 200);
});

test("http: a failed connect rejects with the original error", async () => {
	const err = new Error("ECONNREFUSED");
	await assert.rejects(fetchOver(() => Promise.reject(err), "http://localhost:8000/"), (e) => e === err);
});

// ---------------------------------------------------------------------------
// WebSocket upgrade / frames
// ---------------------------------------------------------------------------

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const sha1 = async (data: string) => new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(data)));
const acceptKey = async (key: string) => btoa(String.fromCharCode(...await sha1(key + GUID)));

/** The server's side of one in-memory WebSocket connection. */
class WsPeer {
	readonly duplex: ByteDuplex;
	received = new Uint8Array(0);
	closed: "close" | "abort" | undefined;
	hostEnd: "close" | "abort" | undefined;
	readCancelled = false;
	#queue: Array<Uint8Array | null | Error> = [];
	#rc!: ReadableStreamDefaultController<Uint8Array>;
	#want = false;
	#waiters: Array<() => void> = [];

	constructor() {
		const readable = new ReadableStream<Uint8Array>({
			start: (c) => {
				this.#rc = c;
			},
			pull: () => {
				this.#want = true;
				this.#pump();
			},
			cancel: () => {
				this.readCancelled = true;
			},
		}, { highWaterMark: 0 });
		const writable = new WritableStream<Uint8Array>({
			write: (chunk) => {
				const all = new Uint8Array(this.received.length + chunk.length);
				all.set(this.received);
				all.set(chunk, this.received.length);
				this.received = all;
				for (const w of this.#waiters.splice(0)) w();
			},
			close: () => {
				this.hostEnd = "close";
				for (const w of this.#waiters.splice(0)) w();
			},
			abort: () => {
				this.hostEnd = "abort";
				for (const w of this.#waiters.splice(0)) w();
			},
		});
		this.duplex = { readable, writable };
	}

	get text(): string {
		return dec.decode(this.received);
	}

	async until(pred: (text: string) => boolean): Promise<void> {
		while (!pred(this.text)) {
			if (this.hostEnd) assert.fail(`host ended (${this.hostEnd})`);
			await new Promise<void>((r) => this.#waiters.push(r));
		}
	}

	#consumed = 0;

	/** The request head; returns its lines. */
	async head(): Promise<{ line: string; headers: Map<string, string> }> {
		for (;;) {
			const i = this.text.indexOf("\r\n\r\n");
			if (i >= 0) {
				const block = this.text.slice(0, i);
				const lines = block.split("\r\n");
				const headers = new Map<string, string>();
				for (const l of lines.slice(1)) {
					const c = l.indexOf(":");
					headers.set(l.slice(0, c).toLowerCase(), l.slice(c + 1).trim());
				}
				// Consume the head (byte-wise, Latin-1 safe) so frame parsing starts after it.
				this.#consumed = i + 4;
				return { line: lines[0]!, headers };
			}
			await new Promise<void>((r) => this.#waiters.push(r));
		}
	}

	/** Bytes of the stream not parsed yet. */
	#buf(): Uint8Array {
		return this.received.subarray(this.#consumed);
	}

	#take(n: number): Uint8Array {
		const out = this.#buf().subarray(0, n);
		this.#consumed += n;
		return out;
	}

	/** Wait until at least `n` frame-stream bytes are available. */
	async #need(n: number): Promise<boolean> {
		while (this.#buf().length < n) {
			if (this.hostEnd) return false;
			await new Promise<void>((r) => this.#waiters.push(r));
		}
		return true;
	}

	/** Answer the handshake. */
	async accept(key: string, extra = "") {
		this.send0(enc.encode(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${await acceptKey(key)}\r\n${extra}\r\n`));
	}

	/** Write raw bytes to the host (handshake or frames). */
	send0(bytes: Uint8Array): void {
		this.#queue.push(bytes);
		this.#pump();
	}

	/** The next client frame (unmasked), or null at EOF; asserts it is masked. */
	async frame(): Promise<{ fin: boolean; op: number; payload: Uint8Array } | null> {
		if (!(await this.#need(2))) return null;
		const two = this.#take(2);
		const b0 = two[0]!, b1 = two[1]!;
		assert.ok(b1 & 0x80, "client frames are masked");
		let len = b1 & 127;
		if (len === 126) {
			if (!(await this.#need(2))) return null;
			const e = this.#take(2);
			len = (e[0]! << 8) | e[1]!;
		} else if (len === 127) {
			if (!(await this.#need(8))) return null;
			const e = this.#take(8);
			len = 0;
			for (const b of e) len = len * 256 + b!;
		}
		if (!(await this.#need(4 + len))) return null;
		const mask = this.#take(4);
		const masked = this.#take(len);
		const payload = new Uint8Array(len);
		for (let i = 0; i < len; i++) payload[i] = masked[i]! ^ mask[i & 3]!;
		return { fin: (b0 & 0x80) !== 0, op: b0 & 15, payload };
	}

	/** Send a server frame (unmasked unless asked). */
	send(op: number, payload: Uint8Array | string = new Uint8Array(0), { fin = true, mask = false, rsv = 0 } = {}) {
		const p = typeof payload === "string" ? enc.encode(payload) : payload;
		const n = p.length;
		const h = new Uint8Array(n < 126 ? 2 : n < 65536 ? 4 : 10);
		h[0] = (fin ? 0x80 : 0) | rsv | op;
		if (n < 126) h[1] = n;
		else if (n < 65536) {
			h[1] = 126 | (mask ? 0x80 : 0);
			h[2] = n >> 8;
			h[3] = n & 255;
		} else {
			h[1] = 127 | (mask ? 0x80 : 0);
			const v = BigInt(n);
			for (let i = 0; i < 8; i++) h[2 + i] = Number((v >> BigInt((7 - i) * 8)) & 255n);
		}
		if (mask) h[1] |= 0x80;
		const out = new Uint8Array(h.length + (mask ? 4 : 0) + n);
		out.set(h);
		if (mask) out.set(p, h.length + 4);
		else out.set(p, h.length);
		this.send0(out);
	}

	close(code: number, reason = "") {
		const p = new Uint8Array(2 + enc.encode(reason).length);
		p[0] = code >> 8;
		p[1] = code & 255;
		p.set(enc.encode(reason), 2);
		this.send(8, p);
	}

	/** EOF to the host. */
	end(): void {
		this.#queue.push(null);
		this.#pump();
	}

	#pump(): void {
		if (!this.#want || this.readCancelled) return;
		const next = this.#queue.shift();
		if (next === undefined) return;
		this.#want = false;
		if (next === null) this.#rc.close();
		else if (next instanceof Error) this.#rc.error(next);
		else this.#rc.enqueue(next);
	}
}

/** A GuestConnect handing the test one peer per connection. */
function wsFake(serve: (p: WsPeer) => void | Promise<void>) {
	const connect: GuestConnect = async (_port, _opts) => {
		const p = new WsPeer();
		void Promise.resolve(serve(p)).catch(() => {});
		return p.duplex;
	};
	return { connect };
}

async function read(ws: GuestWebSocket): Promise<string | Uint8Array | undefined> {
	const r = ws.messages.getReader();
	try {
		return (await r.read()).value;
	} finally {
		r.releaseLock();
	}
}

test("ws: handshake headers, text and binary both ways, fragments with a ping between", async () => {
	let req!: { line: string; headers: Map<string, string> };
	const f = wsFake(async (p) => {
		req = await p.head();
		await p.accept(req.headers.get("sec-websocket-key")!, "Sec-WebSocket-Protocol: b\r\n");
		const f1 = await p.frame();
		assert.deepEqual([f1!.op, f1!.payload], [1, enc.encode("héllo")]);
		const f2 = await p.frame();
		assert.deepEqual([f2!.op, [...f2!.payload]], [2, [1, 2, 3]]);
		p.send(1, "frag", { fin: false });
		p.send(9, "pp");
		p.send(0, "mented ✓");
		const pong = await p.frame();
		assert.deepEqual([pong!.op, pong!.payload], [10, enc.encode("pp")]);
		p.send(2, new Uint8Array([9, 8]));
		const big = await p.frame();
		assert.equal(big!.payload.length, 200_000);
		p.send(2, big!.payload);
		p.close(1000, "done");
		const echo = await p.frame();
		assert.deepEqual([echo!.op, echo!.payload[0]! << 8 | echo!.payload[1]!], [8, 1000]);
	});
	const ws = await websocketOver(f.connect, "ws://localhost:5173/path?token=x#frag", {
		protocols: ["a", "b"],
		headers: { origin: "http://localhost:5173", upgrade: "nope", "Sec-WebSocket-Key": "nope" },
	});
	assert.equal(req.line, "GET /path?token=x HTTP/1.1");
	assert.equal(req.headers.get("host"), "localhost:5173");
	assert.equal(req.headers.get("upgrade"), "websocket");
	assert.equal(req.headers.get("sec-websocket-version"), "13");
	assert.equal(req.headers.get("sec-websocket-protocol"), "a, b");
	assert.equal(req.headers.get("origin"), "http://localhost:5173");
	assert.notEqual(req.headers.get("sec-websocket-key"), "nope");
	assert.equal(ws.protocol, "b");
	await ws.send("héllo");
	await ws.send(new Uint8Array([1, 2, 3]));
	assert.equal(await read(ws), "fragmented ✓");
	assert.deepEqual(await read(ws), new Uint8Array([9, 8]));
	const big = new Uint8Array(200_000).map((_, i) => i & 255);
	await ws.send(big);
	assert.deepEqual(await read(ws), big);
	assert.equal(await read(ws), undefined); // the close ends the stream
	assert.deepEqual(await ws.closed, { code: 1000, reason: "done", wasClean: true });
});

test("ws: close() from the client sends a close frame and completes cleanly", async () => {
	let closeCode = -1;
	const f = wsFake(async (p) => {
		const r = await p.head();
		await p.accept(r.headers.get("sec-websocket-key")!);
		const fr = await p.frame();
		if (fr && fr.op === 8) closeCode = fr.payload[0]! << 8 | fr.payload[1]!;
		await tick(5);
		await p.close(4001, "ok");
		p.end();
	});
	const ws = await websocketOver(f.connect, "ws://localhost/");
	assert.throws(() => ws.close(1001), RangeError);
	ws.close(4001, "bye");
	await tick(5); // let the server see the close frame and answer
	assert.equal(closeCode, 4001);
	assert.deepEqual(await ws.closed, { code: 4001, reason: "ok", wasClean: true });
	assert.equal(await read(ws), undefined);
});

test("ws: close() with no answer reports 1006", async () => {
	const f = wsFake(async (p) => {
		const r = await p.head();
		await p.accept(r.headers.get("sec-websocket-key")!);
	});
	const ws = await websocketOver(f.connect, "ws://localhost/", { closeTimeout: 100 });
	ws.close();
	assert.deepEqual(await ws.closed, { code: 1006, reason: "", wasClean: false });
});

test("ws: EOF without a close frame reports 1006", async () => {
	const f = wsFake(async (p) => {
		const r = await p.head();
		await p.accept(r.headers.get("sec-websocket-key")!);
		p.send(1, "last");
		p.end();
	});
	const ws = await websocketOver(f.connect, "ws://localhost/");
	assert.equal(await read(ws), "last");
	assert.equal(await read(ws), undefined);
	assert.deepEqual(await ws.closed, { code: 1006, reason: "", wasClean: false });
});

for (const [name, answer, status] of [
	["a 404", (_k: string) => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", 404],
	[
		"a wrong accept",
		(_k: string) => "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAA\r\n\r\n",
		101,
	],
	[
		"a subprotocol not offered",
		(k: string) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: pending\r\nSec-WebSocket-Protocol: zz\r\n\r\n`,
		101,
	],
] as const) {
	test(`ws: handshake refused: ${name}`, async () => {
		const f = wsFake(async (p) => {
			const r = await p.head();
			const body = answer(r.headers.get("sec-websocket-key")!);
			p.send0(enc.encode(body.replaceAll("Sec-WebSocket-Accept: pending", `Sec-WebSocket-Accept: ${await acceptKey(r.headers.get("sec-websocket-key")!)}`)));
		});
		await assert.rejects(websocketOver(f.connect, "ws://localhost/", { protocols: "a" }), (e: unknown) => e instanceof WebSocketHandshakeError && e.status === status);
	});
}

test("ws: bad arguments", async () => {
	const connect: GuestConnect = () => {
		throw new Error("not reached");
	};
	await assert.rejects(websocketOver(connect, "wss://localhost/"), TypeError);
	await assert.rejects(websocketOver(connect, "ws://localhost/", { protocols: ["a b"] }), SyntaxError);
	await assert.rejects(websocketOver(connect, "ws://localhost/", { protocols: ["a", "a"] }), SyntaxError);
	await assert.rejects(websocketOver(connect, "ws://localhost/", { signal: AbortSignal.abort() }));
});

for (const [name, play, code] of [
	["a masked server frame", (p: WsPeer) => p.send(1, "x", { mask: true }), 1002],
	["reserved bits", (p: WsPeer) => p.send(1, "x", { rsv: 0x40 }), 1002],
	["text that is not UTF-8", (p: WsPeer) => p.send(1, new Uint8Array([0xff, 0xfe])), 1007],
	["a message over maxMessage", (p: WsPeer) => p.send(2, new Uint8Array(2000)), 1009],
	["a continuation with no message", (p: WsPeer) => p.send(0, "x"), 1002],
	["an unknown opcode", (p: WsPeer) => p.send(3, "x"), 1002],
] as const) {
	test(`ws: protocol error: ${name} fails with close ${code}, reported as 1006`, async () => {
		let sent = -1;
		const f = wsFake(async (p) => {
			const r = await p.head();
			await p.accept(r.headers.get("sec-websocket-key")!);
			play(p);
			const fr = await p.frame();
			sent = fr && fr.op === 8 ? fr.payload[0]! << 8 | fr.payload[1]! : -1;
		});
		const ws = await websocketOver(f.connect, "ws://localhost/", { maxMessage: 1000 });
		assert.equal(await read(ws), undefined);
		assert.deepEqual(await ws.closed, { code: 1006, reason: "", wasClean: false });
		await tick(10);
		assert.equal(sent, code);
	});
}

test("ws: cancelling messages closes the connection", async () => {
	const f = wsFake(async (p) => {
		const r = await p.head();
		await p.accept(r.headers.get("sec-websocket-key")!);
		const fr = await p.frame();
		assert.equal(fr!.op, 8);
		p.close(1000);
	});
	const ws = await websocketOver(f.connect, "ws://localhost/");
	await ws.messages.cancel();
	assert.deepEqual(await ws.closed, { code: 1000, reason: "", wasClean: true });
});

// ---------------------------------------------------------------------------
// SIMD / guest API compatibility
// ---------------------------------------------------------------------------

test("simd: the module loads and its exports agree with plain loops", () => {
	const simd = getSimd();
	assert.ok(simd, "the SIMD module did not load");
	assert.equal(simd.scratch.length, SIMD_SCRATCH_BYTES);
	assert.equal(simd.scratch.byteOffset % 16, 0);
	assert.notEqual(simd.scratch.byteOffset, 0);

	simd.scratch.fill(0);
	assert.equal(simd.isZero(SIMD_SCRATCH_BYTES), 1);
	simd.scratch[SIMD_SCRATCH_BYTES - 1] = 1;
	assert.equal(simd.isZero(SIMD_SCRATCH_BYTES), 0);
	assert.equal(simd.isZero(SIMD_SCRATCH_BYTES - 64), 1);
	assert.equal(simd.isZero(100), 0, "a length not in 64-byte groups is refused");

	const bytes = Uint8Array.from({ length: SIMD_SCRATCH_BYTES }, (_, i) => (i * 73 + (i >>> 8)) & 255);
	for (const len of [0, 1, 15, 16, 17, 1500, 65535]) {
		simd.scratch.set(bytes);
		let sum = 0;
		let i = 0;
		for (; i + 1 < len; i += 2) sum += (bytes[i]! << 8) | bytes[i + 1]!;
		if (i < len) sum += bytes[i]! << 8;
		assert.equal(simd.sum16(len) >>> 0, sum, `sum16(${len})`);
	}

	for (const opaque of [0, 0xff000000]) {
		simd.scratch.set(bytes);
		simd.rgba(SIMD_SCRATCH_BYTES, opaque);
		for (let i = 0; i < SIMD_SCRATCH_BYTES; i += 4) {
			const want = [bytes[i + 2], bytes[i + 1], bytes[i], opaque ? 255 : bytes[i + 3]];
			if (simd.scratch[i] !== want[0] || simd.scratch[i + 1] !== want[1] || simd.scratch[i + 2] !== want[2] || simd.scratch[i + 3] !== want[3])
				assert.fail(`rgba: pixel ${i / 4} is ${[...simd.scratch.subarray(i, i + 4)]}, not ${want}`);
		}
	}
});

test("compat: the HTTP/WS/SIMD surface is exported through the wasys core entry", async () => {
	const mod = await import("../src/core/index.ts");
	for (const name of ["fetchOver", "websocketOver", "WebSocketHandshakeError", "getSimd", "HTTP_MAX_HEADER_BYTES", "SIMD_SCRATCH_BYTES"])
		assert.ok(name in mod, `${name} is not exported`);
	assert.equal(typeof mod.fetchOver, "function");
	assert.equal(typeof mod.websocketOver, "function");
	assert.equal(typeof mod.getSimd, "function");
	assert.equal(typeof mod.HTTP_MAX_HEADER_BYTES, "number");
	assert.equal(typeof mod.SIMD_SCRATCH_BYTES, "number");
});
