import assert from "node:assert/strict";
import test from "node:test";

import {
	CMD_PORT,
	CommandTable,
	GL_FORWARDER,
	GL_PORT,
	MemoryFs,
	MountTable,
	P9FrameAssembler,
	P9_PORT,
	UNKERNEL_TTY_PORT,
	UNKERNEL_VA_PORT,
	UNKERNEL_VK_PORT,
	VSOCK_GUEST_CID,
	VSOCK_HOST_CID,
	VSOCK_OP_REQUEST,
	VSOCK_TYPE_STREAM,
	VaHost,
	VirtioVsockHost,
	checkCommandName,
	decodeVsockHeader,
	encodeVsockPacket,
	normalizeMountPath,
	nv12Layout,
	parseCommands,
	parseMounts,
	prepareGl,
	prepareVa,
	prepareVk,
	toFs,
} from "../src/node.ts";

test("Unkernel MIT vsock-protocol header codec and VirtioVsockHost", async () => {
	const pkt = encodeVsockPacket(
		{
			srcCid: VSOCK_HOST_CID,
			dstCid: VSOCK_GUEST_CID,
			srcPort: 50000,
			dstPort: UNKERNEL_TTY_PORT,
			type: VSOCK_TYPE_STREAM,
			op: VSOCK_OP_REQUEST,
			flags: 0,
			bufAlloc: 65536,
			fwdCnt: 0,
		},
		new Uint8Array([1, 2, 3]),
	);
	const hdr = decodeVsockHeader(pkt);
	assert.equal(hdr.srcCid, VSOCK_HOST_CID);
	assert.equal(hdr.dstCid, VSOCK_GUEST_CID);
	assert.equal(hdr.dstPort, UNKERNEL_TTY_PORT);
	assert.equal(hdr.len, 3);

	const sent: Uint8Array[] = [];
	const host = new VirtioVsockHost((p) => sent.push(p));
	const listener = host.listen(UNKERNEL_TTY_PORT, () => {});
	assert.equal(listener.port, UNKERNEL_TTY_PORT);
	listener.close();
	assert.equal(typeof host.stats, "object");
});

test("Unkernel MIT 9p P9FrameAssembler and mounts MountTable/parseMounts", () => {
	assert.equal(P9_PORT, 564);
	assert.equal(normalizeMountPath("/data//sub/"), "/data/sub");

	const mem = toFs(new MemoryFs({ "hello.txt": "world" }));
	assert.equal(typeof mem.getattr, "function");

	const parsed = parseMounts({ "/app": { fs: mem, readOnly: true } }, true);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0]!.path, "/app");
	assert.equal(parsed[0]!.opts.readOnly, true);

	const table = new MountTable();
	assert.equal(typeof table, "object");

	// Feed a single 9P message (size=7 u32 LE, type=100, tag=0)
	const msg = new Uint8Array([7, 0, 0, 0, 100, 0, 0]);
	const asm = new P9FrameAssembler(65536);
	asm.push(msg.subarray(0, 3));
	assert.equal(asm.next(), undefined);
	asm.push(msg.subarray(3));
	const frame = asm.next();
	assert.ok(frame);
	assert.deepEqual([...frame], [...msg]);
});

test("Unkernel MIT commands checkCommandName, parseCommands, and CommandTable", () => {
	assert.equal(CMD_PORT, 1020);
	assert.equal(checkCommandName("hello-cmd"), "hello-cmd");
	assert.throws(() => checkCommandName("bad/name"));
	const cmds = parseCommands({ echo: () => 0 }, true);
	assert.equal(cmds.length, 1);
	assert.equal(cmds[0]![0], "echo");
	assert.equal(typeof CommandTable, "function");
});

test("Unkernel MIT va, vk, and gl daemon preparation helpers", () => {
	assert.equal(UNKERNEL_VA_PORT, 1024);
	assert.equal(UNKERNEL_VK_PORT, 1018);
	assert.equal(GL_PORT, 1019);
	assert.ok(GL_FORWARDER.includes("vtest"));

	const layout = nv12Layout(1280, 720);
	assert.ok(layout.pitch >= 1280);
	assert.ok(layout.size > 1280 * 720);

	assert.equal(prepareVa(false, true, () => {}), undefined);
	assert.equal(prepareVk(false, true, undefined, () => {}), undefined);
	assert.equal(prepareGl(false, true, true, undefined, () => {}), undefined);
	assert.equal(typeof VaHost, "function");
});
