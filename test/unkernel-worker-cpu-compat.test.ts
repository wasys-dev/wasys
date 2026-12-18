import test from "node:test";
import assert from "node:assert/strict";
import {
	ConsoleOrder,
	EVDEV_OP,
	MAX_CPUS,
	SharedTransportHost,
	SharedTransportWorker,
	newSharedControl,
	runSecondaryCpu,
	sharedMemoryAvailable,
	type SharedKernelTarget,
} from "../src/core/index.ts";

test("Unkernel MIT cpu.ts exports MAX_CPUS, ConsoleOrder, and runSecondaryCpu", () => {
	assert.equal(MAX_CPUS, 16);
	assert.equal(typeof runSecondaryCpu, "function");
	assert.equal(EVDEV_OP.key, 0);
	assert.equal(EVDEV_OP.releaseAll, 7);

	const emitted: string[] = [];
	const dec = new TextDecoder();
	const order = new ConsoleOrder((b) => emitted.push(dec.decode(b)));
	order.put(1, new TextEncoder().encode("world"));
	assert.equal(order.empty, false);
	order.put(0, new TextEncoder().encode("hello "));
	assert.equal(order.empty, true);
	assert.equal(emitted.join(""), "hello world");
});

test("Unkernel MIT SharedTransportHost + SharedTransportWorker round-trip over SharedArrayBuffer", () => {
	assert.equal(sharedMemoryAvailable(), true);
	const buf = newSharedControl();
	const postedToWorker: unknown[] = [];
	const postedToOwner: unknown[] = [];

	const host = new SharedTransportHost(buf, (msg) => postedToWorker.push(msg));
	const worker = new SharedTransportWorker(
		buf,
		(msg) => postedToOwner.push(msg),
		() => {},
	);

	const receivedConsole: Uint8Array[] = [];
	const receivedKeys: Array<[number, boolean]> = [];
	let resized: [number, number] | null = null;

	const target: SharedKernelTarget = {
		poller: null,
		idleWake: null,
		display: {
			mode: null,
			stats: { attaches: 0, detaches: 0 },
			pixels: () => null,
		},
		stats: { idles: 0, yields: 0, switches: 0 },
	};

	worker.attach({
		kernel: target,
		write: (b) => receivedConsole.push(b),
		resize: (cols, rows) => {
			resized = [cols, rows];
		},
		evdev: {
			key: (code: number, down: boolean) => {
				receivedKeys.push([code, down]);
			},
		} as never,
	});

	host.resize(120, 40);
	host.writeConsole(new TextEncoder().encode("ls -la\n"));
	host.evdev(EVDEV_OP.key, 30, 1);
	worker.poll();

	assert.deepEqual(resized, [120, 40]);
	assert.equal(new TextDecoder().decode(receivedConsole[0]!), "ls -la\n");
	assert.deepEqual(receivedKeys, [[30, true]]);
	worker.detach();
	host.close();
});
