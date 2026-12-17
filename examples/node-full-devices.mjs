import {
	MemFs,
	adaptHostFsToKernelFS,
	createKernel,
	directBackend,
} from "../dist/node.js";

const workspace = new MemFs({
	"/hello.txt": new TextEncoder().encode("hello from wasys virtio-fs\n"),
});

// Duck-typed runtime matching @wasys-dev/kernel exports (strictly MIT, zero GPL code).
let fbCallbacks;
let gpuOnFlush;
let soundOnPcm;
let ethNetClosed = false;
let resolveClosed;
const closed = new Promise((r) => {
	resolveClosed = r;
});

const runtime = {
	consoleDevice: () => ({ plugin: { kind: "console" }, resize() {} }),
	entropyDevice: () => ({ kind: "entropy" }),
	fileSystemDevice: (fs, opts) => ({ kind: "fs", fs, opts }),
	framebufferPlugin: (opts) => {
		fbCallbacks = opts;
		return { kind: "fb" };
	},
	inputDevice: () => ({
		sendEvents(events) {
			console.log("input events:", events);
		},
	}),
	gpuDevice: (opts) => {
		gpuOnFlush = opts?.onFlush;
		return { kind: "gpu" };
	},
	soundDevice: (opts) => {
		soundOnPcm = opts?.onPcm;
		return { kind: "sound" };
	},
	vsockDevice: () => ({
		async connect(port) {
			let sent = false;
			return {
				async read() {
					if (sent) return new Uint8Array(0);
					sent = true;
					return new TextEncoder().encode(`vsock-ok:${port}`);
				},
				async write() {},
				close() {},
			};
		},
		listen() {
			return { async accept() { return null; }, close() {} };
		},
		close() {},
	}),
	ethernetNetwork: () => ({
		addPort() { return { async send() {}, close() {} }; },
		close() { ethNetClosed = true; },
	}),
	ethernetDevice: (net) => ({ kind: "eth", net }),
	async bootMachine() {
		return {
			memory: new WebAssembly.Memory({ initial: 1 }),
			bootConsole: new ReadableStream({ start(c) { c.close(); } }),
			closed,
			close: resolveClosed,
		};
	},
};

const vm = await createKernel({
	runtime,
	mounts: { "/workspace": workspace },
	display: { width: 4, height: 4 },
	gpu: { backend: "webgl2" },
	sound: { onChunk: (pcm) => console.log("pcm bytes:", pcm.byteLength) },
	vsock: true,
	net: directBackend(),
	codeArena: { enabled: true },
});

const adapted = adaptHostFsToKernelFS(workspace);
console.log("fs lookup:", await adapted.lookup("/", "hello.txt"));

fbCallbacks?.onRegister?.({ width: 4, height: 4 }, { readPixels: () => new Uint8Array(64).fill(128) });
gpuOnFlush?.({ width: 4, height: 4, pixels: new Uint8Array(64).fill(200) });
soundOnPcm?.({}, new Uint8Array([1, 2, 3, 4]));
vm.evdev?.key(30, true);

const conn = await vm.vsock.connect(2000);
conn.onData((d) => console.log("vsock:", new TextDecoder().decode(d)));
await new Promise((r) => setTimeout(r, 15));

console.log("gpu frames:", vm.gpu?.stats().framesRendered, "frame[0]:", vm.frame()?.data[0]);
await vm.stop();
console.log("ethNetClosed:", ethNetClosed);
