// SPDX-License-Identifier: MIT
// Compatibility tests for the wasys unkernel-compatible network policy
// backend (SNI/Host sniffing, held bytes, verdicts, UDP) and the distro
// image fetcher (a local mock release, SHA-256 verification, the cache,
// offline behavior), mirroring scenarios of the upstream unkernel test
// suite (test/net-policy.test.ts and the fetcher's own paths) against a
// fake inner backend and a local HTTP "release" server.
//
//   node --test test/unkernel-net-policy-distro-compat.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type AddressInfo, type Server } from "node:http";
import { createServer as tcpServer, type AddressInfo as TcpAddressInfo } from "node:net";
import tls from "node:tls";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { policyBackend, sniffHttp, sniffTls } from "../src/core/index.ts";
import { DistroFetchError, defaultCacheDir, distroFetcher, fetchDistroFrom } from "../src/node.ts";

const enc = new TextEncoder();
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Settled yet? Fails, never hangs. */
async function until(pred: () => boolean, ms = 3000): Promise<void> {
	const t0 = Date.now();
	while (!pred()) {
		if (Date.now() - t0 > ms) assert.fail("condition never became true");
		await tick(2);
	}
}

// ---------------------------------------------------------------------------
// net-policy: SNI/Host sniffing and the policy backend's verdicts
// ---------------------------------------------------------------------------

/** The first flight of Node's TLS client for `servername` (a real ClientHello). */
async function captureClientHello(servername?: string): Promise<Uint8Array> {
	const chunks: Buffer[] = [];
	const srv = tcpServer((s) => s.on("data", (d) => chunks.push(d)));
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const c = tls.connect({ port: (srv.address() as TcpAddressInfo).port, host: "127.0.0.1", ...(servername ? { servername } : {}) });
	c.on("error", () => {});
	const t0 = Date.now();
	for (;;) {
		const b = Buffer.concat(chunks);
		if (b.length >= 10 && b.length >= 5 + b.readUInt16BE(3)) break;
		if (Date.now() - t0 > 5000) {
			c.destroy();
			srv.close();
			assert.fail("no ClientHello arrived");
		}
		await tick(2);
	}
	c.destroy();
	srv.close();
	const b = Buffer.concat(chunks);
	return new Uint8Array(b.subarray(0, 5 + b.readUInt16BE(3)));
}

/** The same handshake message, re-recorded into records of at most `size` bytes. */
function reRecord(hello: Uint8Array, size: number): Uint8Array {
	const msg = hello.subarray(5);
	const out: number[] = [];
	for (let o = 0; o < msg.length; o += size) {
		const part = msg.subarray(o, o + size);
		out.push(22, 3, 1, part.length >> 8, part.length & 255, ...part);
	}
	return Uint8Array.from(out);
}

let helloP: Promise<Uint8Array> | undefined;
const hello = () => (helloP ??= captureClientHello("Example.ORG."));

interface FakeConn {
	host: string;
	port: number;
	ev: any;
	written: Uint8Array[];
	ended: boolean;
	destroyed: boolean;
	paused: boolean;
	buffered: number;
}

/** An inner backend that records connects; `conns[i].ev.onConnect()` / `.onClose(err)` drive them. */
function fakeInner(opts: { autoConnect?: boolean } = {}) {
	const conns: FakeConn[] = [];
	const udps: { host: string; port: number; sent: string[]; closed: boolean; ev: any }[] = [];
	const backend: any = {
		connect({ host, port }: { host: string; port: number }, ev: any) {
			const c: FakeConn = { host, port, ev, written: [], ended: false, destroyed: false, paused: false, buffered: 0 };
			conns.push(c);
			if (opts.autoConnect !== false) queueMicrotask(() => ev.onConnect());
			return {
				write: (u8: Uint8Array) => { c.written.push(u8.slice()); },
				end: () => { c.ended = true; },
				destroy: () => { c.destroyed = true; },
				pause: () => { c.paused = true; },
				resume: () => { c.paused = false; },
				get buffered() { return c.buffered; },
			};
		},
		udp({ host, port }: { host: string; port: number }, ev: any) {
			const f = { host, port, sent: [] as string[], closed: false, ev };
			udps.push(f);
			return { send: (d: Uint8Array) => f.sent.push(Buffer.from(d).toString()), close: () => { f.closed = true; } };
		},
		lookup: async (name: string) => (name.toLowerCase() === "dns.test" ? ["198.18.0.7"] : ["192.0.2.1"]),
	};
	return { conns, udps, backend };
}

const joined = (parts: Uint8Array[]) => Buffer.concat(parts.map((p) => Buffer.from(p)));

/** A guest-side view of one connection: the events it got. */
function guest(b: any, host: string, port: number) {
	const g = {
		log: [] as string[],
		data: "",
		closeErr: undefined as Error | null | undefined,
		h: undefined as any,
	};
	g.h = b.connect({ host, port }, {
		onConnect: () => g.log.push("connect"),
		onData: (u8: Uint8Array) => { g.data += Buffer.from(u8).toString(); },
		onEnd: () => g.log.push("end"),
		onDrain: () => g.log.push("drain"),
		onClose: (err: Error | null) => { g.log.push("close"); g.closeErr = err; },
	});
	return g;
}

/** A policy that records what it was asked and answers `verdict`. */
function recorder(verdict: (i: any) => any = () => true) {
	const asked: any[] = [];
	return { asked, policy: (i: any) => { asked.push(i); return verdict(i); } };
}

test("policy: Node's real ClientHello (over one MSS) gives its SNI; partial is undefined; records re-split still parse", async () => {
	const h = await hello();
	assert.ok(h.length > 1460, `a ClientHello of ${h.length} bytes spans TCP segments`);
	assert.deepEqual(sniffTls(h), { protocol: "tls", name: "example.org" });
	assert.equal(sniffTls(h.subarray(0, 3)), undefined);
	assert.equal(sniffTls(h.subarray(0, h.length - 1)), undefined);
	assert.deepEqual(sniffTls(reRecord(h, 512)), { protocol: "tls", name: "example.org" }, "across TLS records");
	assert.deepEqual(sniffTls(Uint8Array.from([...h, 20, 3, 3, 0, 1, 1])), { protocol: "tls", name: "example.org" }, "a ChangeCipherSpec after it");
	assert.deepEqual(sniffTls(await captureClientHello()), { protocol: "tls", name: undefined }, "an IP address: no SNI");
	assert.deepEqual(sniffTls(enc.encode("SSH-2.0-OpenSSH_9.9\r\n")), {});
	assert.deepEqual(sniffTls(Uint8Array.from([22, 3, 1, 0, 4, 2, 0, 0, 0])), { protocol: "tls" }, "a handshake that is not a ClientHello");
});

test("policy: sniffHttp Host without its port; incomplete is undefined; IPv6 literal is no name", () => {
	assert.deepEqual(sniffHttp(enc.encode("GET /x HTTP/1.1\r\nUser-Agent: a\r\nHost: Example.COM:8080\r\n\r\n")), { protocol: "http", name: "example.com" });
	assert.deepEqual(sniffHttp(enc.encode("POST / HTTP/1.0\r\nhost:a.test\r\n")), { protocol: "http", name: "a.test" }, "decided at the Host line");
	assert.equal(sniffHttp(enc.encode("GET / HT")), undefined);
	assert.equal(sniffHttp(enc.encode("GET / HTTP/1.1\r\nAccept: */*\r\n")), undefined);
	assert.deepEqual(sniffHttp(enc.encode("GET / HTTP/1.0\r\n\r\n")), { protocol: "http" }, "no Host");
	assert.deepEqual(sniffHttp(enc.encode("GET / HTTP/1.1\r\nHost: [::1]:80\r\n")), { protocol: "http", name: undefined }, "an IPv6 literal is no name");
	assert.deepEqual(sniffHttp(enc.encode("SSH-2.0-x\r\n")), {});
	assert.deepEqual(sniffHttp(Uint8Array.from([22, 3, 1, 0, 5])), {});
});

test("policy: 443 accepts at once, the ClientHello split across writes is held, then replayed after the verdict", async () => {
	const h = reRecord(await hello(), 700);
	const { conns, backend } = fakeInner();
	const { asked, policy } = recorder();
	const pb = policyBackend(backend, policy);
	const g = guest(pb, "93.184.215.14", 443);
	await tick();
	assert.deepEqual(g.log, ["connect"], "SYN answered before the inner backend is asked");
	assert.equal(conns.length, 0);
	for (let o = 0; o < h.length; o += 100) {
		assert.equal(asked.length, 0, "no verdict before the whole ClientHello");
		g.h.write(h.subarray(o, o + 100));
	}
	assert.equal(g.h.buffered, h.length, "held bytes count against the window");
	await until(() => conns.length === 1);
	assert.deepEqual(asked, [{ transport: "tcp", host: "93.184.215.14", port: 443, protocol: "tls", name: "example.org" }]);
	assert.equal(conns[0]!.host, "93.184.215.14", "the guest's address, by default");
	await until(() => conns[0]!.written.length > 0);
	assert.deepEqual(joined(conns[0]!.written), Buffer.from(h));
	assert.equal(g.h.buffered, 0);
	assert.deepEqual(g.log, ["connect", "drain"]);
	g.h.write(enc.encode("more"));
	assert.equal(Buffer.from(conns[0]!.written.at(-1)!).toString(), "more", "then straight through");
	conns[0]!.ev.onData(enc.encode("hi"));
	conns[0]!.ev.onClose(null);
	assert.equal(g.data, "hi");
	assert.equal(g.closeErr, null);
});

test("policy: 443 with bytes that are not TLS asks at once without a name; port 80 sniffs the Host", async () => {
	const { conns, backend } = fakeInner();
	const { asked, policy } = recorder();
	const pb = policyBackend(backend, policy);
	const g = guest(pb, "192.0.2.1", 443);
	await tick();
	g.h.write(enc.encode("hello\n"));
	await until(() => conns.length === 1);
	assert.deepEqual(asked[0], { transport: "tcp", host: "192.0.2.1", port: 443 });
	await until(() => conns[0]!.written.length === 1);
	assert.equal(Buffer.from(conns[0]!.written[0]!).toString(), "hello\n");

	const h = guest(pb, "192.0.2.1", 80);
	await tick();
	h.h.write(enc.encode("GET / HTTP/1.1\r\nHo"));
	h.h.write(enc.encode("st: www.Example.com\r\nAccept: */*\r\n\r\n"));
	await until(() => conns.length === 2);
	assert.deepEqual(asked[1], { transport: "tcp", host: "192.0.2.1", port: 80, protocol: "http", name: "www.example.com" });
});

test("policy: deny resets an accepted connection; route and connectByName choose where the inner backend connects", async () => {
	const h = await hello();
	const { conns, backend } = fakeInner();
	const deny = policyBackend(backend, ({ name }: any) => name !== "example.org");
	const g = guest(deny, "192.0.2.1", 443);
	await tick();
	g.h.write(h);
	await until(() => g.closeErr !== undefined);
	assert.deepEqual(g.log, ["connect", "close"]);
	assert.match(g.closeErr!.message, /refused by policy/);
	assert.equal(conns.length, 0, "never connected");

	const route = policyBackend(backend, ({ name }: any) => (name === "example.org" ? { host: "mirror.test", port: 8443 } : true));
	guest(route, "192.0.2.1", 443).h.write(h);
	const byName = policyBackend(backend, () => true, { connectByName: true });
	guest(byName, "192.0.2.1", 443).h.write(h);
	const keep = policyBackend(backend, ({ host }: any) => ({ host }), { connectByName: true });
	guest(keep, "192.0.2.1", 443).h.write(h);
	await until(() => conns.length === 3);
	assert.deepEqual(conns.map((c) => `${c.host}:${c.port}`), ["mirror.test:8443", "example.org:443", "192.0.2.1:443"]);
});

test("policy: a policy that throws or rejects refuses; an async verdict is waited for", async () => {
	const h = await hello();
	const { conns, backend } = fakeInner();
	const logs: string[] = [];
	const throwing = policyBackend(backend, () => { throw new Error("boom"); }, { log: (m: string) => logs.push(m) });
	const g = guest(throwing, "192.0.2.1", 443);
	await tick();
	g.h.write(h);
	await until(() => g.closeErr !== undefined);
	assert.match(logs[0]!, /policy for tcp 192\.0\.2\.1:443 \(example\.org\) failed: boom/);
	const rejecting = policyBackend(backend, () => Promise.reject(new Error("no")));
	const r = guest(rejecting, "192.0.2.1", 22);
	await until(() => r.closeErr !== undefined);
	assert.deepEqual(r.log, ["close"]);
	const slow = policyBackend(backend, () => new Promise((res) => setTimeout(() => res(true), 30)));
	guest(slow, "192.0.2.1", 22);
	await until(() => conns.length === 1);
});

test("policy: the byte cap and the timeout ask the policy without a name; the guest's FIN ends the sniff", async () => {
	const h = await hello();
	const { conns, backend } = fakeInner();
	const { asked, policy } = recorder();
	const capped = policyBackend(backend, policy, { maxBytes: 600 });
	const g = guest(capped, "192.0.2.1", 443);
	await tick();
	g.h.write(h.subarray(0, 500));
	await tick();
	assert.equal(asked.length, 0);
	g.h.write(h.subarray(500, 1000));
	await until(() => asked.length === 1);
	assert.deepEqual(asked[0], { transport: "tcp", host: "192.0.2.1", port: 443, protocol: "tls" });
	await until(() => conns[0]?.written.length === 2);
	g.h.write(h.subarray(1000));
	assert.deepEqual(joined(conns[0]!.written), Buffer.from(h), "nothing lost past the cap");

	const timed = policyBackend(backend, policy, { timeoutMs: 20 });
	const t = guest(timed, "192.0.2.1", 443);
	await until(() => asked.length === 2);
	assert.deepEqual(asked[1], { transport: "tcp", host: "192.0.2.1", port: 443 }, "no bytes: no protocol");
	await until(() => conns.length === 2);
	assert.deepEqual(t.log, ["connect"]);

	const fin = guest(policyBackend(backend, policy), "192.0.2.1", 80);
	await tick();
	fin.h.write(enc.encode("GET / HTTP/1.1\r\n"));
	fin.h.end();
	await until(() => conns.length === 3);
	assert.deepEqual(asked[2], { transport: "tcp", host: "192.0.2.1", port: 80, protocol: "http" });
	await until(() => conns[2]!.ended);
	assert.equal(Buffer.from(joined(conns[2]!.written)).toString(), "GET / HTTP/1.1\r\n", "replayed, then the FIN");
});

test("policy: the guest closing before the verdict cancels the timer and never connects", async () => {
	const h = await hello();
	const { conns, backend } = fakeInner();
	const { asked, policy } = recorder();
	const pb = policyBackend(backend, policy, { timeoutMs: 20 });
	const g = guest(pb, "192.0.2.1", 443);
	await tick();
	g.h.write(h.subarray(0, 100));
	g.h.destroy();
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(asked.length, 0, "the timer was cancelled");

	let release!: (v: unknown) => void;
	const pending = policyBackend(backend, () => new Promise((r) => { release = r; }));
	const p = guest(pending, "192.0.2.1", 443);
	await tick();
	p.h.write(h);
	await until(() => release !== undefined);
	p.h.destroy();
	release(true);
	await tick();
	assert.equal(conns.length, 0, "never connected");

	const { conns: slow, backend: slowBackend } = fakeInner({ autoConnect: false });
	const c = guest(policyBackend(slowBackend, () => true), "192.0.2.1", 443);
	await tick();
	c.h.write(h);
	await until(() => slow.length === 1);
	c.h.destroy();
	assert.ok(slow[0]!.destroyed, "a connect in progress is dropped");
	slow[0]!.ev.onConnect();
	assert.equal(slow[0]!.written.length, 0);
});

test("policy: an inner connect failure after the early accept becomes a reset; a clean close there too", async () => {
	const h = await hello();
	const { conns, backend } = fakeInner({ autoConnect: false });
	const pb = policyBackend(backend, () => true);
	const a = guest(pb, "192.0.2.1", 443);
	const b = guest(pb, "192.0.2.1", 443);
	await tick();
	a.h.write(h);
	b.h.write(h);
	await until(() => conns.length === 2);
	conns[0]!.ev.onClose(new Error("connection refused"));
	conns[1]!.ev.onClose(null);
	assert.deepEqual(a.log, ["connect", "close"]);
	assert.match(a.closeErr!.message, /connection refused/);
	assert.ok(b.closeErr instanceof Error, "an error, so the stack resets instead of ending cleanly");
});

test("policy: other ports wait for no bytes; the looked-up name rides along; deny is a refusal before any connect", async () => {
	const { conns, backend } = fakeInner({ autoConnect: false });
	const { asked, policy } = recorder(({ port }: any) => port !== 25);
	const pb = policyBackend(backend, policy);
	const lookedUp = await pb.lookup("DNS.test");
	assert.deepEqual(lookedUp, ["198.18.0.7"]);
	const g = guest(pb, "198.18.0.7", 22);
	await until(() => conns.length === 1);
	assert.deepEqual(asked[0], { transport: "tcp", host: "198.18.0.7", port: 22, dnsName: "dns.test" });
	assert.deepEqual(g.log, [], "not accepted early");
	conns[0]!.ev.onConnect();
	assert.deepEqual(g.log, ["connect"]);
	const d = guest(pb, "192.0.2.1", 25);
	await until(() => d.closeErr !== undefined);
	assert.deepEqual(d.log, ["close"]);
	assert.equal(conns.length, 1);
	// `sniff` chooses the ports: {} sniffs none.
	guest(policyBackend(backend, () => true, { sniff: {} }), "192.0.2.1", 443);
	await until(() => conns.length === 2);
});

test("policy: pause, end and backpressure while held are applied to the inner connection once it is up", async () => {
	const h = await hello();
	const { conns, backend } = fakeInner({ autoConnect: false });
	const pb = policyBackend(backend, () => true);
	const g = guest(pb, "192.0.2.1", 443);
	await tick();
	g.h.write(h);
	g.h.write(enc.encode("early data"));
	g.h.end();
	g.h.pause();
	await until(() => conns.length === 1);
	assert.equal(g.h.buffered, h.length + 10);
	assert.equal(conns[0]!.written.length, 0, "nothing written before the inner onConnect");
	conns[0]!.buffered = 1234;
	conns[0]!.ev.onConnect();
	assert.ok(conns[0]!.paused);
	assert.ok(conns[0]!.ended);
	assert.equal(joined(conns[0]!.written).length, h.length + 10);
	assert.equal(g.h.buffered, 1234, "the inner connection's buffer from now on");
	g.h.resume();
	assert.ok(!conns[0]!.paused);
	conns[0]!.ev.onDrain();
	conns[0]!.ev.onEnd();
	assert.deepEqual(g.log, ["connect", "drain", "drain", "end"]);
});

test("policy: UDP sends are held until the verdict; deny is port unreachable; ping and close forward", async () => {
	const { udps, backend } = fakeInner();
	let closed = false;
	backend.close = () => { closed = true; };
	backend.ping = async () => true;
	const { asked, policy } = recorder(({ port }: any) => (port === 443 ? false : port === 53 ? { host: "9.9.9.9" } : true));
	const pb = policyBackend(backend, policy);
	const got: string[] = [];
	const okEv = { onMessage: (d: Uint8Array) => got.push(Buffer.from(d).toString()), onClose: () => {} };
	const s = pb.udp!({ host: "192.0.2.1", port: 123 }, okEv);
	s.send(enc.encode("a"));
	s.send(enc.encode("b"));
	await until(() => udps.length === 1);
	assert.deepEqual(udps[0]!.sent, ["a", "b"]);
	udps[0]!.ev.onMessage(enc.encode("r"));
	assert.deepEqual(got, ["r"]);
	pb.udp!({ host: "192.0.2.1", port: 53 }, okEv);
	await until(() => udps.length === 2);
	assert.equal(udps[1]!.host, "9.9.9.9");
	const err = await new Promise<Error | null>((res) => pb.udp!({ host: "192.0.2.1", port: 443 }, { onMessage() {}, onClose: res }));
	assert.equal((err as Error & { code?: string }).code, "ECONNREFUSED");
	assert.equal(udps.length, 2);
	assert.equal(asked[0]!.transport, "udp");
	assert.equal(await pb.ping!("192.0.2.1", 100), true);
	const g = guest(pb, "192.0.2.1", 443);
	pb.close();
	assert.ok(closed);
	assert.match(g.closeErr!.message, /backend closed/);
});

// ---------------------------------------------------------------------------
// distro fetch: a fake release server and the cache
// ---------------------------------------------------------------------------

/** A local "release": distros.json plus images, served over HTTP. */
async function fakeRelease(entries: Array<{ name: string; file: string; body: Buffer; arch?: string; lie?: { sha256?: string; size?: number } }>): Promise<{ base: string; server: Server; served: string[] }> {
	const shas = new Map(entries.map((e) => [e.name, createHash("sha256").update(e.body).digest("hex")]));
	const index = {
		distros: entries.map((e) => ({ name: e.name, ...(e.arch ? { arch: e.arch } : {}), file: e.file, size: e.lie?.size ?? e.body.length, sha256: e.lie?.sha256 ?? shas.get(e.name) })),
	};
	const served: string[] = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url!, "http://x");
		served.push(url.pathname);
		if (url.pathname === "/distros.json") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(index));
			return;
		}
		const e = entries.find((x) => x.file === url.pathname.slice(1));
		if (e) {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(e.body);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server, served };
}

test("distro: a bad name is refused without touching the network", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "wasys-distro-root-"));
	const cache = mkdtempSync(path.join(tmpdir(), "wasys-distro-cache-"));
	try {
		for (const bad of ["", "UBUNTU", "a/b", "a.b", "ä"]) {
			await assert.rejects(fetchDistroFrom(root, bad, { cacheDir: cache, local: false }), (e: unknown) => e instanceof DistroFetchError && /not a distro name/.test(e.message), JSON.stringify(bad));
		}
		assert.deepEqual(readdirSync(cache), [], "no cache writes for a bad name");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(cache, { recursive: true, force: true });
	}
});

test("distro: a download from a custom release URL is fetched, verified by SHA-256, cached, and the second call is served from the cache", async () => {
	const body = Buffer.from("an erofs image, more than once the chunk size ".repeat(100));
	const { base, server, served } = await fakeRelease([{ name: "alpine", file: "alpine-x86_64.erofs", body }]);
	const cache = mkdtempSync(path.join(tmpdir(), "wasys-distro-cache-"));
	try {
		const progress: any[] = [];
		const root = mkdtempSync(path.join(tmpdir(), "wasys-distro-root-"));
		const file = await fetchDistroFrom(root, "alpine", { cacheDir: cache, local: false, releaseUrl: base, onProgress: (p) => progress.push(p) });
		const tag = `url-${createHash("sha256").update(base.replace(/\/*$/, "/")).digest("hex").slice(0, 12)}`;
		assert.equal(file, path.join(cache, tag, "alpine-x86_64.erofs"));
		assert.equal(readFileSync(file).equals(body), true);
		const stages = progress.map((p) => p.stage);
		assert.equal(stages[0], "index", stages.join(","));
		assert.ok(stages.includes("download"), stages.join(","));
		assert.equal(progress.at(-1)!.stage, "done");
		assert.equal(progress.at(-1)!.cached, false);
		assert.deepEqual(served.filter((u) => u === "/distros.json").length, 1);
		assert.ok(served.includes("/alpine-x86_64.erofs"), "the image was downloaded once");
		rmSync(root, { recursive: true, force: true });

		// Second call: the whole release comes from the cache; nothing is fetched.
		const servedBefore = served.length;
		const progress2: any[] = [];
		const root2 = mkdtempSync(path.join(tmpdir(), "wasys-distro-root-"));
		const file2 = await fetchDistroFrom(root2, "alpine", { cacheDir: cache, local: false, releaseUrl: base, onProgress: (p) => progress2.push(p) });
		assert.equal(file2, file);
		assert.equal(served.length, servedBefore + 1, "only the index is fetched again; the image is not re-downloaded");
		assert.deepEqual(served.slice(servedBefore), ["/distros.json"]);
		assert.deepEqual(progress2.map((p) => [p.stage, p.cached]), [["index", undefined], ["verify", undefined], ["done", true]], progress2.map((p) => `${p.stage}:${p.cached}`).join(","));
		rmSync(root2, { recursive: true, force: true });
	} finally {
		rmSync(cache, { recursive: true, force: true });
		server.close();
	}
});

test("distro: a size or SHA-256 mismatch refuses with the numbers, and nothing is cached", async () => {
	const body = Buffer.from("short");
	const { base, server } = await fakeRelease([{ name: "tiny", file: "tiny-x86_64.erofs", body, lie: { sha256: "0".repeat(64) } }]);
	const cache = mkdtempSync(path.join(tmpdir(), "wasys-distro-cache-"));
	try {
		await assert.rejects(
			fetchDistroFrom(mkdtempSync(path.join(tmpdir(), "wasys-distro-root-")), "tiny", { cacheDir: cache, local: false, releaseUrl: base }),
			(e: unknown) => e instanceof DistroFetchError && new RegExp(`got ${body.length} bytes with SHA-256 [0-9a-f]{64}, distros\\.json says ${body.length} bytes`).test(e.message),
		);
		assert.deepEqual(readdirSync(cache).filter((n) => n.endsWith(".erofs")), [], "no image kept");
	} finally {
		rmSync(cache, { recursive: true, force: true });
		server.close();
	}
});

test("distro: an unreachable release is offline with help that says what to do", async () => {
	const cache = mkdtempSync(path.join(tmpdir(), "wasys-distro-cache-"));
	try {
		const dead = "http://127.0.0.1:1/";
		const err = await fetchDistroFrom(mkdtempSync(path.join(tmpdir(), "wasys-distro-root-")), "off", { cacheDir: cache, local: false, releaseUrl: dead }).catch((e) => e);
		assert.ok(err instanceof DistroFetchError && err.offline, `${err}`);
		assert.match(err.message, /cannot read|no distro images/);
		assert.match(err.message, /connect to the network and try again/);
	} finally {
		rmSync(cache, { recursive: true, force: true });
	}
});

test("distro: arch selection picks the entry's arch or the file suffix; a missing distro names what the index has", async () => {
	const mk = (s: string) => Buffer.from(s);
	const { base, server } = await fakeRelease([
		{ name: "debian", file: "debian-arm64.erofs", body: mk("arm64 image") },
		{ name: "vanilla", file: "vanilla.erofs", body: mk("x86_64 default") },
	]);
	const cache = mkdtempSync(path.join(tmpdir(), "wasys-distro-cache-"));
	try {
		const root = mkdtempSync(path.join(tmpdir(), "wasys-distro-root-"));
		const arm = await fetchDistroFrom(root, "debian", { cacheDir: cache, local: false, releaseUrl: base, arch: "arm64" });
		assert.equal(path.basename(arm), "debian-arm64.erofs");
		const x64 = await fetchDistroFrom(root, "vanilla", { cacheDir: cache, local: false, releaseUrl: base });
		assert.equal(path.basename(x64), "vanilla.erofs", "an unsuffixed file is the x86_64 default");
		await assert.rejects(fetchDistroFrom(root, "vanilla", { cacheDir: cache, local: false, releaseUrl: base, arch: "riscv64" }), (e: unknown) => e instanceof DistroFetchError && /no distro "vanilla" \(riscv64\)/.test(e.message) && /it has: debian, vanilla/.test(e.message));
		rmSync(root, { recursive: true, force: true });
	} finally {
		rmSync(cache, { recursive: true, force: true });
		server.close();
	}
});

test("distro: distroFetcher() binds the package root; defaultCacheDir() resolves under the env override", () => {
	const f = distroFetcher(new URL("file:///tmp/wasys-distro-root-check/"));
	assert.equal(typeof f, "function");
	const dir = mkdtempSync(path.join(tmpdir(), "wasys-cache-env-"));
	try {
		process.env.WASYS_CACHE_DIR = dir;
		assert.equal(defaultCacheDir(), path.resolve(dir));
	} finally {
		delete process.env.WASYS_CACHE_DIR;
		rmSync(dir, { recursive: true, force: true });
	}
});
