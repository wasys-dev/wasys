// SPDX-License-Identifier: MIT
// Example: Browser/WebWorker transport + DisplayHost frame streaming + InputHost evdev queue.
import {
	DisplayHost,
	InputHost,
	createKernel,
	createWebWorkerTransport,
	createWorkerKernel,
} from "wasys/web";

const display = new DisplayHost({ width: 1280, height: 720 }, (mode) => {
	console.log("Display mode changed:", mode);
});
const unsubFrame = display.onFrame((frame) => {
	console.log(`Frame ${frame.width}x${frame.height}, bytes=${frame.data.byteLength}`);
});

const input = new InputHost();
input.key(30, true);
input.mouseMove(12, -4);
console.log("Drained evdev events:", input.drainEvents());

const directVm = await createKernel({
	memoryMiB: 256,
	display: { width: 1280, height: 720 },
	gpu: { backend: "webgpu", virgl: true },
	vk: { enabled: true, naga: true },
});
console.log("Direct VM GPU/VK:", directVm.gpu?.stats(), directVm.vk?.stats());
await directVm.stop();

// Web Worker RPC bridge (mock WorkerLike shown for Node compatibility)
const listeners = new Set();
const mockWorker = {
	postMessage(msg) {
		if (msg.op === "boot") {
			for (const cb of listeners) {
				cb({ data: { type: "reply", id: msg.id, ok: true, result: { cmdline: "console=hvc0", memoryMiB: 256, memory64: true } } });
			}
		} else if (msg.op === "stop") {
			for (const cb of listeners) {
				cb({ data: { type: "reply", id: msg.id, ok: true, result: { kind: "stopped", code: 0 } } });
			}
		}
	},
	addEventListener(_type, cb) { listeners.add(cb); },
	removeEventListener(_type, cb) { listeners.delete(cb); },
	terminate() {},
};

const wk = await createWorkerKernel(createWebWorkerTransport(mockWorker), { cpus: 2 });
console.log("Worker VM cmdline:", wk.cmdline);
await wk.stop();
unsubFrame();
