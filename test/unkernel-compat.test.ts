import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
	ConsoleRouter,
	DistroFetchError,
	FOURCC_XRGB8888,
	FakeGattCentral,
	FsError,
	MemoryFs,
	RELEASE_REPO,
	SOUND_FORMAT_S16_LE,
	TtyFrameParser,
	canonicalUuid,
	checkJspi,
	createImageFromKwsparse,
	createKernel,
	decodeKwsparse,
	defaultCacheDir,
	domButtonToLinux,
	domCodeToLinux,
	encodeKwsparse,
	encodeTtyFrame,
	encodeTtyResize,
	fakeDemoPeripheral,
	fetchOver,
	floatToPcm,
	formatAddress,
	frameToPpm,
	isZeroBlock,
	kwsparseHeader,
	parseAddress,
	pcmToFloat32,
	rgbaToI420,
	shortUuid,
	wavHeader,
	xrgbToRgba,
} from "../src/node.ts";
import { isMobile, opfsBlocker, webCpuBlocker } from "../src/web.ts";

test("Unkernel MIT MemoryFs & mount integration", async () => {
	const mfs = new MemoryFs({ "/hello.txt": "world" });
	const st = mfs.stat("/hello.txt");
	assert.equal(st.type, "file");
	assert.equal(st.size, 5);

	const fh = mfs.open("/hello.txt", { read: true, write: true, truncate: false, append: false });
	// Missing parent directory throws ENOENT
	assert.throws(() => mfs.mkdir("/sub/a/b", 0o755), (e: unknown) => e instanceof FsError && e.code === "ENOENT");
	fh.close?.();

	const vm = await createKernel({ mounts: { "/unkernel": mfs } });
	const entry = vm.mounts.get("/unkernel");
	assert.ok(entry);
	assert.deepEqual(new TextDecoder().decode(await entry.fs.readFile("/hello.txt")), "world");
	await entry.fs.writeFile("/from-host.txt", new TextEncoder().encode("ok"));
	assert.equal(mfs.stat("/from-host.txt").size, 2);
});

test("Unkernel MIT kwsparse encode/decode & createImageFromKwsparse", async () => {
	const block = new Uint8Array(4096);
	assert.equal(isZeroBlock(block), true);
	block[0] = 0x55;
	block[4095] = 0xaa;
	assert.equal(isZeroBlock(block), false);

	const sparse = encodeKwsparse({ size: 8192, blockSize: 4096, blocks: [[1, block]] });
	const hdr = kwsparseHeader(8192, 4096, [1]);
	assert.equal(hdr.byteLength, 32);
	const decoded = decodeKwsparse(sparse);
	assert.deepEqual(decoded.indices, [1]);
	assert.equal(decoded.blockSize, 4096);

	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-kwsparse-"));
	try {
		const outPath = path.join(tmpDir, "disk.img");
		const res = await createImageFromKwsparse(outPath, sparse);
		assert.equal(res.size, 8192);
		assert.equal(res.blocks, 1);
		const fileBytes = await fsp.readFile(outPath);
		assert.equal(fileBytes.length, 8192);
		assert.equal(fileBytes[4096], 0x55);
		assert.equal(fileBytes[8191], 0xaa);
		assert.equal(fs.existsSync(outPath), true);
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Unkernel MIT ConsoleRouter splits kernel vs user output", () => {
	const kLines: string[] = [];
	const userChunks: string[] = [];
	const router = new ConsoleRouter({
		onKernelLine: (line) => kLines.push(line),
		onUserOutput: (text) => userChunks.push(text),
	});
	router.write(new TextEncoder().encode("[    0.100000] Linux version 7.1.5\n/ # echo hi\nhi\n"));
	router.flush();
	assert.deepEqual(kLines, ["[    0.100000] Linux version 7.1.5"]);
	assert.equal(userChunks.join(""), "/ # echo hi\nhi\n");
});

test("Unkernel MIT fetchOver speaks HTTP/1.1 over ByteDuplex", async () => {
	const enc = new TextEncoder();
	const dec = new TextDecoder();
	let capturedReq = "";
	const res = await fetchOver(
		async (port) => {
			assert.equal(port, 8080);
			let controller!: ReadableStreamDefaultController<Uint8Array>;
			const readable = new ReadableStream<Uint8Array>({
				start(c) {
					controller = c;
				},
			});
			const writable = new WritableStream<Uint8Array>({
				write(chunk) {
					capturedReq += dec.decode(chunk);
					if (capturedReq.includes("\r\n\r\n")) {
						controller.enqueue(enc.encode("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello"));
						controller.close();
					}
				},
			});
			return { readable, writable };
		},
		"http://127.0.0.1:8080/ping",
	);
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "hello");
	assert.match(capturedReq, /^GET \/ping HTTP\/1\.1/);
});

test("Unkernel MIT input, display, sound, camera, tty, support & node/web helpers", async () => {
	assert.equal(domCodeToLinux("KeyA"), 30);
	assert.equal(domButtonToLinux(0), 0x110);

	const src = new Uint8Array([0x11, 0x22, 0x33, 0x00]); // XRGB8888 LE: B=0x11, G=0x22, R=0x33
	const rgba = xrgbToRgba(src, 1, 1, undefined, FOURCC_XRGB8888);
	assert.deepEqual(Array.from(rgba), [0x33, 0x22, 0x11, 0xff]);
	const ppm = frameToPpm({ width: 1, height: 1, data: rgba });
	assert.equal(new TextDecoder().decode(ppm.subarray(0, 10)), "P6\n1 1\n255");

	const fmt = { rate: 48000, channels: 1, format: SOUND_FORMAT_S16_LE, frameBytes: 2 };
	const pcm = new Uint8Array(4);
	floatToPcm(new Float32Array([0.5, -0.5]), 2, fmt, pcm);
	const f32 = pcmToFloat32(pcm, fmt);
	assert.ok(Math.abs(f32[0]! - 0.5) < 0.001);
	assert.equal(new TextDecoder().decode(wavHeader(fmt, 4).subarray(0, 4)), "RIFF");

	const pat = new Uint8Array(4 * 4 * 4).fill(128);
	const yuv = new Uint8Array(24);
	rgbaToI420(pat, 4, 4, yuv);
	assert.equal(yuv.length, 24);

	const parser = new TtyFrameParser();
	const frameBytes = encodeTtyFrame(2, encodeTtyResize({ cols: 120, rows: 40 }));
	parser.push(frameBytes.subarray(0, 3));
	parser.push(frameBytes.subarray(3));
	const parsed = parser.next();
	assert.ok(parsed);
	assert.equal(parsed.type, 2);
	assert.equal(parsed.payload.length, 8);

	const jspi = await checkJspi(500);
	assert.equal(typeof jspi.ok, "boolean");
	assert.equal(RELEASE_REPO, "wasys-dev/distro");
	assert.ok(defaultCacheDir().includes("wasys"));
	assert.equal(new DistroFetchError("offline", { offline: true }).offline, true);
	assert.equal(isMobile(), false);
	assert.equal(typeof opfsBlocker(), "string");
	assert.equal(typeof webCpuBlocker(), "string");

	assert.equal(canonicalUuid(0x180f), "0000180f-0000-1000-8000-00805f9b34fb");
	assert.equal(shortUuid("0000180f-0000-1000-8000-00805f9b34fb"), 0x180f);
	const addr = parseAddress("11:22:33:44:55:66");
	assert.equal(formatAddress(addr), "11:22:33:44:55:66");
	const central = new FakeGattCentral([fakeDemoPeripheral()]);
	const devices = await central.devices();
	assert.equal(devices.length, 1);
	const conn = await central.connect(devices[0]!.id);
	const services = await conn.discover();
	assert.ok(services.length >= 1);
	conn.disconnect();
});
