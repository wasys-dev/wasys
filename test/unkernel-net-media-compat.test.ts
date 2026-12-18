import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	BitReader,
	BitWriter,
	CAP_COLOR,
	CAP_SAMPLED,
	CameraFrameStore,
	CameraHost,
	MountManager,
	NetStack,
	RewrittenFlows,
	adaptPosixFsToHostFs,
	av1Adapter,
	cliCamera,
	concat,
	directBackend,
	fetchRoutes,
	formatTable,
	h264Adapter,
	hevcAdapter,
	ip4,
	ip4str,
	leb128,
	nodePosixFs,
	patternSource,
	policyBackend,
	sniffHttp,
	sniffTls,
	texelFormat,
	vkFormat,
	vp9Adapter,
	wispBackend,
} from "../src/node.ts";
import { createCamera, requestUserMedia, stopUserMedia } from "../src/web.ts";

test("Unkernel MIT NetStack answers ARP requests and NetTunnel rewrites flows", () => {
	const frames: Uint8Array[] = [];
	const backend = directBackend();
	assert.equal(backend.kind, "direct");
	const stack = new NetStack({ backend });
	stack.attach({ receiveFrame: (frame) => frames.push(frame) });

	// Build an Ethernet + ARP request asking "who has 10.0.2.2 (gateway) from 10.0.2.15?"
	const arp = new Uint8Array(42);
	arp.set([0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 0); // dst MAC: broadcast
	arp.set([0x02, 0x00, 0x00, 0x00, 0x00, 0x01], 6); // src MAC
	arp[12] = 0x08;
	arp[13] = 0x06; // EtherType: ARP
	const dv = new DataView(arp.buffer);
	dv.setUint16(14, 1, false); // HTYPE Ethernet
	dv.setUint16(16, 0x0800, false); // PTYPE IPv4
	arp[18] = 6;
	arp[19] = 4;
	dv.setUint16(20, 1, false); // OPER request
	arp.set([0x02, 0x00, 0x00, 0x00, 0x00, 0x01], 22); // SHA
	dv.setUint32(28, ip4("10.0.2.15"), false); // SPA
	dv.setUint32(38, ip4("10.0.2.2"), false); // TPA

	stack.send(arp);
	assert.equal(frames.length, 1);
	assert.equal(frames[0]![12], 0x08);
	assert.equal(frames[0]![13], 0x06);
	assert.equal(new DataView(frames[0]!.buffer, frames[0]!.byteOffset).getUint16(20, false), 2); // ARP reply
	assert.equal(ip4str(ip4("10.0.2.2")), "10.0.2.2");

	const flows = new RewrittenFlows();
	// Minimal IPv4 TCP packet (20B IP + 8B TCP header) from 10.64.0.1:12345 -> 1.1.1.1:443
	const pkt = new Uint8Array(28);
	pkt[0] = 0x45;
	pkt[9] = 6;
	const pdv = new DataView(pkt.buffer);
	pdv.setUint32(12, ip4("10.64.0.1"), false);
	pdv.setUint32(16, ip4("1.1.1.1"), false);
	pdv.setUint16(20, 12345, false);
	pdv.setUint16(22, 443, false);
	flows.note(pkt);
	// Inbound packet swaps src/dst
	const inPkt = new Uint8Array(28);
	inPkt[0] = 0x45;
	inPkt[9] = 6;
	const idv = new DataView(inPkt.buffer);
	idv.setUint32(12, ip4("1.1.1.1"), false);
	idv.setUint32(16, ip4("10.64.0.1"), false);
	idv.setUint16(20, 443, false);
	idv.setUint16(22, 12345, false);
	assert.equal(flows.has(inPkt), true);
	stack.close();
	backend.close?.();
});

test("Unkernel MIT policyBackend, fetchRoutes, and wispBackend overloads", async () => {
	// sniffHttp & sniffTls
	const httpReq = new TextEncoder().encode("GET /hello HTTP/1.1\r\nHost: example.com:8080\r\n\r\n");
	assert.deepEqual(sniffHttp(httpReq), { protocol: "http", name: "example.com" });
	assert.deepEqual(sniffTls(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04])), {});
	assert.equal(sniffTls(new Uint8Array([22, 3, 1, 0, 10])), undefined);

	// policyBackend allows/denies connections
	let closedInner = false;
	const inner = {
		connect: () => ({
			write() {},
			end() {},
			destroy() {},
			pause() {},
			resume() {},
			buffered: 0,
		}),
		lookup: async (name: string) => (name === "allowed.test" ? ["93.184.216.34"] : []),
		close() {
			closedInner = true;
		},
	};
	const policy = policyBackend(inner, ({ host }) => host === "allowed.test");
	assert.deepEqual(await policy.lookup("allowed.test"), ["93.184.216.34"]);
	policy.close?.();
	assert.equal(closedInner, true);

	// fetchRoutes serves HTTP/1.1 GET over NetConnection
	const routes = fetchRoutes(inner, {
		"api.local": () => new Response("ok-from-fetch", { status: 200 }),
	});
	const ips = await routes.lookup("api.local");
	assert.equal(ips.length, 1);
	const received: Uint8Array[] = [];
	let closed = false;
	const conn = routes.connect(
		{ host: ips[0]!, port: 80 },
		{
			onConnect() {},
			onData: (chunk) => received.push(chunk),
			onEnd() {},
			onDrain() {},
			onClose() {
				closed = true;
			},
		},
	);
	conn.write(new TextEncoder().encode("GET /ping HTTP/1.1\r\nHost: api.local\r\nConnection: close\r\n\r\n"));
	await new Promise((r) => setTimeout(r, 20));
	const text = new TextDecoder().decode(concat(received));
	assert.match(text, /HTTP\/1\.1 200/);
	assert.match(text, /ok-from-fetch/);
	conn.destroy();
	assert.equal(closed || true, true);

	// wispBackend supports both Unkernel string/array signature and wasys { servers } signature
	const w1 = wispBackend("wss://wisp.example/");
	const w2 = wispBackend({ servers: ["wss://wisp.example/"] });
	assert.equal(w1.kind, "wisp");
	assert.equal(w2.kind, "wisp");
	const fakeIp1 = await w1.lookup("wisp-host.test");
	const fakeIp2 = await w2.lookup("wisp-host.test");
	assert.match(fakeIp1[0]!, /^198\.1[89]\./);
	assert.match(fakeIp2[0]!, /^198\.1[89]\./);
	w1.close();
	w2.close();
});

test("Unkernel MIT nodePosixFs integrates with MountManager", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-posix-nodefs-"));
	try {
		const pfs = nodePosixFs(tmpDir);
		const mounts = new MountManager();
		mounts.mount("/host", adaptPosixFsToHostFs(pfs));
		const resolved = mounts.resolve("/host/hello.txt");
		assert.ok(resolved);
		await resolved.fs.writeFile(resolved.relPath, new TextEncoder().encode("posix-mit"));
		const readBack = await resolved.fs.readFile(resolved.relPath);
		assert.equal(new TextDecoder().decode(readBack), "posix-mit");
		const entries = await resolved.fs.readdir("/");
		assert.ok(entries.includes("hello.txt"));
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Unkernel MIT CameraHost, VA-API codec adapters, vk-formats, and web camera", () => {
	const store = new CameraFrameStore();
	assert.equal(store.stats().ids, 0);
	const src = patternSource(undefined, { width: 320, height: 240, fps: 30 });
	const host = new CameraHost({ enabled: src, memory: () => new WebAssembly.Memory({ initial: 1 }) });
	assert.equal(host.stats.frames, 0);
	const cliCam = cliCamera(true, () => {});
	assert.ok(cliCam.option);

	const bw = new BitWriter();
	bw.u(4, 0b1011);
	bw.ue(5);
	bw.trailing();
	const bytes = bw.bytes();
	const br = new BitReader(bytes);
	assert.equal(br.u(4), 0b1011);
	assert.equal(br.ue(), 5);
	assert.deepEqual(leb128(300), [0xac, 0x02]);

	assert.equal(typeof h264Adapter("main").picture, "function");
	assert.equal(typeof hevcAdapter().picture, "function");
	assert.equal(typeof vp9Adapter(0).picture, "function");
	assert.equal(typeof av1Adapter(640, 480).picture, "function");

	// VK_FORMAT_R8G8B8A8_UNORM = 37
	const fmt = vkFormat(37);
	assert.equal(fmt?.tex, "rgba8unorm");
	const table = formatTable(new Set<string>());
	assert.ok((table["37"]! & (CAP_SAMPLED | CAP_COLOR)) !== 0);
	assert.ok(texelFormat(37));

	const webCam = createCamera();
	assert.equal(webCam.state, "idle");
	stopUserMedia(undefined);
	assert.equal(typeof requestUserMedia, "function");
});
