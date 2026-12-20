import assert from "node:assert/strict";
import test from "node:test";

import {
	NetStack,
	RemoteTunnel,
	createKernel,
	ip4,
	policyBackend,
	resolveTunnelName,
	sniffHttp,
	sniffTls,
	wispBackend,
	type KernelRuntimeModule,
	type NetBackend,
	type NetConnection,
} from "../src/node.ts";

function buildDnsQueryFrame(name: string, qtype: number, txid = 0x1234): Uint8Array {
	const labels = name.split(".").filter(Boolean);
	const qnameLen = labels.reduce((n, l) => n + 1 + l.length, 1);
	const dnsLen = 12 + qnameLen + 4;
	const udpLen = 8 + dnsLen;
	const ipLen = 20 + udpLen;
	const frame = new Uint8Array(14 + ipLen);
	const dv = new DataView(frame.buffer);

	// Ethernet
	frame.set([0x02, 0x00, 0x00, 0x00, 0x00, 0x02], 0);
	frame.set([0x02, 0x00, 0x00, 0x00, 0x00, 0x01], 6);
	dv.setUint16(12, 0x0800, false);

	// IPv4 (10.0.2.15 -> 10.0.2.3)
	frame[14] = 0x45;
	dv.setUint16(16, ipLen, false);
	frame[22] = 64;
	frame[23] = 17; // UDP
	dv.setUint32(26, ip4("10.0.2.15"), false);
	dv.setUint32(30, ip4("10.0.2.3"), false);

	// UDP (54321 -> 53)
	dv.setUint16(34, 54321, false);
	dv.setUint16(36, 53, false);
	dv.setUint16(38, udpLen, false);

	// DNS header
	const dns = 42;
	dv.setUint16(dns, txid, false);
	dv.setUint16(dns + 2, 0x0100, false); // RD=1
	dv.setUint16(dns + 4, 1, false); // QDCOUNT=1
	let o = dns + 12;
	for (const l of labels) {
		frame[o++] = l.length;
		for (let i = 0; i < l.length; i++) frame[o++] = l.charCodeAt(i);
	}
	frame[o++] = 0;
	dv.setUint16(o, qtype, false);
	dv.setUint16(o + 2, 1, false); // IN
	return frame;
}

function parseDnsResponse(frame: Uint8Array): { txid: number; rcode: number; ancount: number } {
	const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const dns = 14 + 20 + 8;
	return {
		txid: dv.getUint16(dns, false),
		rcode: dv.getUint16(dns + 2, false) & 0x0f,
		ancount: dv.getUint16(dns + 6, false),
	};
}

function buildTlsClientHello(sni: string): Uint8Array {
	const hostBytes = new TextEncoder().encode(sni);
	// server_name entry: name_type(1) + len(2) + host
	const sniEntryLen = 3 + hostBytes.length;
	// server_name extension payload: list_len(2) + entry
	const sniExtPayloadLen = 2 + sniEntryPayloadLen(hostBytes.length);
	function sniEntryPayloadLen(n: number): number {
		return 3 + n;
	}
	// ext header: type(2) + len(2) + payload
	const extsLen = 4 + sniExtPayloadLen;
	// body: version(2) + random(32) + sid_len(1) + cipher_len(2) + cipher(2) + comp_len(1) + comp(1) + exts_len(2) + exts
	const bodyLen = 2 + 32 + 1 + 2 + 2 + 1 + 1 + 2 + extsLen;
	const hsLen = 4 + bodyLen;
	const rec = new Uint8Array(5 + hsLen);
	const dv = new DataView(rec.buffer);
	rec[0] = 22; // Handshake
	rec[1] = 3;
	rec[2] = 1;
	dv.setUint16(3, hsLen, false);
	rec[5] = 1; // ClientHello
	rec[6] = (bodyLen >> 16) & 0xff;
	rec[7] = (bodyLen >> 8) & 0xff;
	rec[8] = bodyLen & 0xff;
	let o = 9;
	rec[o++] = 3;
	rec[o++] = 3; // TLS 1.2 legacy
	o += 32; // random
	rec[o++] = 0; // session_id len
	dv.setUint16(o, 2, false);
	o += 2;
	dv.setUint16(o, 0x1301, false);
	o += 2;
	rec[o++] = 1;
	rec[o++] = 0; // compression null
	dv.setUint16(o, extsLen, false);
	o += 2;
	dv.setUint16(o, 0, false); // server_name ext
	o += 2;
	dv.setUint16(o, sniExtPayloadLen, false);
	o += 2;
	dv.setUint16(o, sniEntryLen, false);
	o += 2;
	rec[o++] = 0; // host_name
	dv.setUint16(o, hostBytes.length, false);
	o += 2;
	rec.set(hostBytes, o);
	return rec;
}

function makeMockRuntime() {
	const txToGuest: Uint8Array[] = [];
	let ethClosed = false;
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort(receive: (frame: Uint8Array) => void | PromiseLike<void>) {
					guestRx = receive;
					return {
						async send(frame: Uint8Array) {
							txToGuest.push(frame);
						},
						close() {},
					};
				},
				close() {
					ethClosed = true;
				},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({
					start(c) {
						c.close();
					},
				}),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	return { runtime, txToGuest, getGuestRx: () => guestRx, isEthClosed: () => ethClosed };
}

test("wispBackend forwards custom lookup and onLog preference over log", async () => {
	const custom = wispBackend({
		servers: ["wss://wisp.example/"],
		onLog: () => {},
		lookup: async (name) => {
			if (name === "missing.test") throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
			return ["203.0.113.7"];
		},
	});
	assert.equal(custom.kind, "wisp");
	assert.deepEqual(await custom.lookup("ok.test"), ["203.0.113.7"]);
	await assert.rejects(() => custom.lookup("missing.test"), (e: { code?: string }) => e.code === "ENOTFOUND");
	// IPv4 literals bypass custom lookup
	assert.deepEqual(await custom.lookup("192.0.2.1"), ["192.0.2.1"]);
	custom.close();
});

test("sniffHttp and sniffTls handle normalization, truncation, and SNI extraction", () => {
	const enc = new TextEncoder();
	assert.deepEqual(sniffHttp(enc.encode("GET / HTTP/1.1\r\nHost: EXAMPLE.ORG.:8080\r\n\r\n")), {
		protocol: "http",
		name: "example.org",
	});
	assert.deepEqual(sniffHttp(enc.encode("GET / HTTP/1.1\r\nHost: [::1]:8080\r\n\r\n")), {
		protocol: "http",
		name: undefined,
	});
	assert.deepEqual(sniffHttp(enc.encode("GET / HTTP/1.1\r\n\r\n")), { protocol: "http" });
	assert.equal(sniffHttp(enc.encode("GET /")), undefined);
	assert.deepEqual(sniffHttp(enc.encode("NOT-HTTP\r\n")), {});

	const hello = buildTlsClientHello("Api.Example.ORG.");
	assert.deepEqual(sniffTls(hello), { protocol: "tls", name: "api.example.org" });
	assert.equal(sniffTls(hello.subarray(0, hello.length - 4)), undefined);
	assert.deepEqual(sniffTls(enc.encode("PLAIN")), {});
});

test("policyBackend enforces throw/reject refusal, redirect, connectByName, dnsName, and close abort", async () => {
	const connected: Array<{ host: string; port: number }> = [];
	let innerClosed = false;
	const inner: NetBackend = {
		connect(addr, ev): NetConnection {
			connected.push(addr);
			queueMicrotask(() => ev.onConnect());
			return {
				write() {},
				end() {},
				destroy() {},
				pause() {},
				resume() {},
				buffered: 0,
			};
		},
		lookup: async (name) => (name === "App.Example.Test." ? ["93.184.216.34"] : []),
		close() {
			innerClosed = true;
		},
	};

	const logs: string[] = [];
	const policy = policyBackend(
		inner,
		(info) => {
			if (info.port === 9001) throw new Error("boom");
			if (info.port === 9002) return Promise.reject(new Error("async-boom"));
			if (info.port === 9003) return { host: "198.51.100.9", port: 8443 };
			if (info.port === 443) return info.dnsName === "app.example.test" && info.name === "sni.example.test";
			return new Promise<boolean>(() => {}); // stays pending until close()
		},
		{ connectByName: true, log: (m) => logs.push(m) },
	);

	// Populate dnsName cache
	assert.deepEqual(await policy.lookup("App.Example.Test."), ["93.184.216.34"]);

	const waitClose = (port: number, payload?: Uint8Array) =>
		new Promise<Error | null>((resolve) => {
			const c = policy.connect(
				{ host: "93.184.216.34", port },
				{
					onConnect() {
						if (payload) c.write(payload);
					},
					onData() {},
					onEnd() {},
					onDrain() {},
					onClose: resolve,
				},
			);
		});

	const errThrow = await waitClose(9001);
	assert.equal((errThrow as Error & { code?: string })?.code, "ECONNREFUSED");
	const errReject = await waitClose(9002);
	assert.equal((errReject as Error & { code?: string })?.code, "ECONNREFUSED");
	assert.equal(logs.length, 2);

	// Redirect verdict
	await new Promise<void>((resolve, reject) => {
		const c = policy.connect(
			{ host: "93.184.216.34", port: 9003 },
			{
				onConnect() {
					c.destroy();
					resolve();
				},
				onData() {},
				onEnd() {},
				onDrain() {},
				onClose: (e) => reject(e ?? new Error("unexpected close")),
			},
		);
	});
	assert.deepEqual(connected[0], { host: "198.51.100.9", port: 8443 });

	// connectByName with TLS SNI + dnsName check
	await new Promise<void>((resolve, reject) => {
		const c = policy.connect(
			{ host: "93.184.216.34", port: 443 },
			{
				onConnect() {
					c.write(buildTlsClientHello("sni.example.test"));
					setTimeout(() => {
						c.destroy();
						resolve();
					}, 10);
				},
				onData() {},
				onEnd() {},
				onDrain() {},
				onClose: (e) => reject(e ?? new Error("unexpected close")),
			},
		);
	});
	assert.deepEqual(connected[1], { host: "sni.example.test", port: 443 });

	// Pending connection is aborted on close()
	const pendingClose = waitClose(9004);
	policy.close();
	const abortErr = await pendingClose;
	assert.match(abortErr?.message ?? "", /backend closed/);
	assert.equal(innerClosed, true);
});

test("NetStack maps DNS lookup errors to NXDOMAIN/SERVFAIL and cleans up on close", async () => {
	const frames: Uint8Array[] = [];
	const backend: NetBackend = {
		connect: () => ({ write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
		async lookup(name) {
			if (name === "enotfound.test") throw Object.assign(new Error("no"), { code: "ENOTFOUND" });
			if (name === "enodata.test") throw Object.assign(new Error("no data"), { code: "ENODATA" });
			if (name === "empty.test") return [];
			if (name === "servfail.test") throw new Error("upstream down");
			return ["93.184.216.34"];
		},
	};
	const stack = new NetStack({ backend });
	stack.attach({ receiveFrame: (f) => frames.push(f) });

	const cases: Array<[string, number, number, number]> = [
		["enotfound.test", 1, 3, 0],
		["enodata.test", 1, 3, 0],
		["empty.test", 1, 3, 0],
		["servfail.test", 1, 2, 0],
		["ok.test", 28, 0, 0], // AAAA -> NOERROR, 0 answers
		["ok.test", 1, 0, 1], // A -> NOERROR, 1 answer
	];
	for (let i = 0; i < cases.length; i++) {
		const [name, qtype, wantRcode, wantAn] = cases[i]!;
		const before = frames.length;
		stack.send(buildDnsQueryFrame(name, qtype, 0x100 + i));
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(frames.length, before + 1, `expected 1 DNS response for ${name} qtype=${qtype}`);
		const parsed = parseDnsResponse(frames[before]!);
		assert.equal(parsed.txid, 0x100 + i);
		assert.equal(parsed.rcode, wantRcode, `rcode mismatch for ${name} qtype=${qtype}`);
		assert.equal(parsed.ancount, wantAn, `ancount mismatch for ${name} qtype=${qtype}`);
	}

	stack.close();
	assert.equal(stack.stats.dns, cases.length);
});

test("RemoteTunnel CIDR matching and resolveTunnelName handle suffix and unknown states", () => {
	const tun = new RemoteTunnel(() => {}, {
		ipv4: "100.64.0.10",
		claims: ["100.64.0.0/10"],
		routes: ["100.64.0.0/24", "203.0.113.5/32"],
		names: { "box.ts.net": ["100.64.0.2"] },
		suffixes: ["ts.net"],
		known: true,
		mtu: 1280,
	});
	assert.equal(tun.routesIPv4(ip4("100.64.1.1")), true); // claimed
	assert.equal(tun.routesIPv4(ip4("203.0.113.5")), true); // exact /32 route
	assert.equal(tun.routesIPv4(ip4("203.0.113.6")), false); // outside /32
	assert.equal(tun.routesIPv4(ip4("8.8.8.8")), false);

	assert.deepEqual(tun.resolve("BOX.TS.NET."), ["100.64.0.2"]);
	assert.deepEqual(tun.resolve("missing.ts.net"), []);
	assert.deepEqual(tun.resolve("singlelabel"), []);
	assert.equal(tun.resolve("external.example.org"), undefined);

	const names = new Map<string, string[]>([["box.ts.net", ["100.64.0.2"]]]);
	assert.equal(resolveTunnelName(names, ["ts.net"], false, "box.ts.net"), null);
	assert.equal(resolveTunnelName(names, ["ts.net"], false, "singlelabel"), null);
	assert.equal(resolveTunnelName(names, ["ts.net"], false, "external.example.org"), undefined);
});

test("runtime-adapter rejects empty wisp servers and accepts single-string server", async () => {
	const mock = makeMockRuntime();
	let directCreated = 0;
	await assert.rejects(
		() =>
			createKernel({
				runtime: mock.runtime,
				devices: {
					createNetBackend() {
						directCreated++;
						return {
							connect: () => ({ write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
							lookup: async () => [],
						};
					},
				},
				net: { kind: "wisp", servers: [] },
			}),
		/at least one server URL/i,
	);
	assert.equal(directCreated, 0, "empty wisp servers must not fall back to direct host backend");

	await assert.rejects(
		() =>
			createKernel({
				runtime: mock.runtime,
				devices: {
					createNetBackend() {
						directCreated++;
						return {
							connect: () => ({ write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
							lookup: async () => [],
						};
					},
				},
				net: { kind: "wisp", servers: ["   "] },
			}),
		/at least one server URL/i,
	);
	assert.equal(directCreated, 0, "whitespace-only wisp servers must not fall back to direct host backend");

	const mock2 = makeMockRuntime();
	const vm = await createKernel({
		runtime: mock2.runtime,
		devices: {
			createNetBackend() {
				directCreated++;
				return {
					connect: () => ({ write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
					lookup: async () => [],
				};
			},
		},
		net: { kind: "net", backend: { kind: "wisp", servers: "wss://127.0.0.1:9" as unknown as readonly string[] } },
	});
	assert.equal(directCreated, 0, "single-string wisp servers must not fall back to direct host backend");
	await vm.stop();
	assert.equal(mock2.isEthClosed(), true);
});
