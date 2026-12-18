import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CLI_HELP, buildKernelOptionsFromCli, parseCliArgs, runCli } from "../src/cli.ts";
import { checkWorkerOptions, createWorkerHost } from "../src/core/worker-host.ts";
import type { Platform } from "../src/core/types.ts";
import type { FromWorker, ToWorker, WorkerBootSpec, WorkerEndpoint } from "../src/core/worker-protocol.ts";

function makeMockEndpoint(): {
	endpoint: WorkerEndpoint;
	sent: ToWorker[];
	emit: (msg: FromWorker) => void;
	emitError: (err: unknown) => void;
	emitExit: () => void;
	terminated: () => boolean;
} {
	const sent: ToWorker[] = [];
	let handlers: Parameters<WorkerEndpoint["listen"]>[0] | undefined;
	let isTerminated = false;
	const endpoint: WorkerEndpoint = {
		post(msg) {
			sent.push(msg);
		},
		listen(h) {
			handlers = h;
		},
		terminate() {
			isTerminated = true;
		},
	};
	return {
		endpoint,
		sent,
		emit: (msg) => handlers?.message(msg),
		emitError: (err) => handlers?.error(err),
		emitExit: () => handlers?.exit(),
		terminated: () => isTerminated,
	};
}

const dummySpec: WorkerBootSpec = {
	kernel: new Uint8Array([0, 0x61, 0x73, 0x6d]),
	initrd: null,
	memoryMiB: 256,
	statsIntervalMs: 1000,
};

test("checkWorkerOptions validates platform.spawnWorker and non-transferable device objects", () => {
	const noWorkerPlatform = { name: "node" } as unknown as Platform;
	assert.throws(() => checkWorkerOptions(noWorkerPlatform, {}), /not supported/);

	const workerPlatform = { name: "node", spawnWorker: () => ({} as never) } as unknown as Platform;
	assert.doesNotThrow(() => checkWorkerOptions(workerPlatform, { distro: "alpine", net: { kind: "net", backend: { kind: "wisp", servers: ["ws://x"] } } }));
	assert.throws(
		() => checkWorkerOptions(workerPlatform, { disks: [{ sectorSize: 512, sizeBytes: 512, read: () => new Uint8Array(), write: () => {} }] }),
		/disks\[0\]/,
	);
});

test("createWorkerHost handles ready -> boot -> started -> output/devices/sync/exit", async () => {
	const mock = makeMockEndpoint();
	const outputs: string[] = [];
	const displayModes: unknown[] = [];
	const vsockRx: Uint8Array[][] = [];
	const hostPromise = createWorkerHost(mock.endpoint, dummySpec, {
		onOutput: (bytes) => outputs.push(new TextDecoder().decode(bytes)),
		onDisplay: (mode) => displayModes.push(mode),
		onVsock: (packets) => vsockRx.push(packets),
	});

	mock.emit({ t: "ready", jspi: true });
	assert.equal(mock.sent.length, 1);
	assert.equal(mock.sent[0]?.t, "boot");

	mock.emit({
		t: "started",
		cmdline: "console=ttyS0",
		memoryMiB: 256,
		memory64: false,
		stats: { idles: 1, yields: 2, switches: 3 },
		disks: [],
		skipped: [],
	});

	const vm = await hostPromise;
	assert.equal(vm.jspi, true);
	assert.equal(vm.memoryMiB, 256);

	mock.emit({ t: "output", bytes: new TextEncoder().encode("hello\n") });
	assert.deepEqual(outputs, ["hello\n"]);

	mock.emit({ t: "display", mode: { width: 800, height: 600, stride: 3200 } });
	assert.equal(displayModes.length, 1);

	vm.write("uname -a\n");
	vm.sendEvdev([0, 30, 1]);
	vm.setDisplaySize({ width: 1024, height: 768 }, true);
	vm.sendVsock([new Uint8Array([1, 2, 3])]);
	mock.emit({ t: "vsock", packets: [new Uint8Array([4, 5])] });
	assert.equal(vsockRx.length, 1);

	const framePromise = vm.requestFrame(true);
	const frameMsg = mock.sent.find((m) => m.t === "frame-want");
	assert.ok(frameMsg && frameMsg.t === "frame-want");
	mock.emit({ t: "frame", id: frameMsg.id, mode: null, data: new Uint8Array([9]) });
	const frameRes = await framePromise;
	assert.deepEqual(frameRes.data, new Uint8Array([9]));

	const diskPromise = vm.diskOp(0, "export");
	const diskMsg = mock.sent.find((m) => m.t === "disk");
	assert.ok(diskMsg && diskMsg.t === "disk");
	mock.emit({ t: "disk-result", id: diskMsg.id, ok: true, value: "exported" });
	assert.equal(await diskPromise, "exported");

	const syncPromise = vm.sync(500);
	const syncMsg = mock.sent.find((m) => m.t === "sync");
	assert.ok(syncMsg && syncMsg.t === "sync");
	mock.emit({ t: "synced", id: syncMsg.id, ok: true });
	assert.equal(await syncPromise, true);

	mock.emit({
		t: "exit",
		result: { code: 0, reason: "halt", kind: "halt" },
		stats: { idles: 4, yields: 5, switches: 6 },
		disks: [],
	});
	const exited = await vm.exited;
	assert.equal(exited.code, 0);
	assert.equal(exited.kind, "halt");
	assert.equal(vm.stats().idles, 4);
});

test("createWorkerHost rejects with BootError on boot-error", async () => {
	const mock = makeMockEndpoint();
	const hostPromise = createWorkerHost(mock.endpoint, dummySpec);
	mock.emit({ t: "ready", jspi: false });
	mock.emit({ t: "boot-error", stage: "kernel", message: "bad wasm" });
	await assert.rejects(hostPromise, /bad wasm/);
});

test("parseCliArgs parses Unkernel-compatible and wasys-native flags", () => {
	const opts = parseCliArgs([
		"--distro",
		"alpine",
		"--arch",
		"arm64",
		"--mem",
		"512",
		"--append",
		"quiet",
		"--cpus",
		"2",
		"--mount",
		"/tmp/work:/mnt:ro",
		"--disk",
		"/tmp/root.ext4:ro",
		"--no-net",
		"--timeout",
		"15",
		"--size",
		"120x40",
		"--display=1280x720",
		"--gpu",
		"--worker",
		"--stats",
		"--exec",
		"./app.elf",
		"--",
		"uname",
		"-a",
	]);
	assert.equal(opts.distro, "alpine");
	assert.equal(opts.arch, "arm64");
	assert.equal(opts.memoryMiB, 512);
	assert.equal(opts.cmdline, "quiet");
	assert.equal(opts.cpus, 2);
	assert.deepEqual(opts.mounts, [{ host: "/tmp/work", guest: "/mnt", readOnly: true }]);
	assert.deepEqual(opts.disks, [{ path: "/tmp/root.ext4", readOnly: true }]);
	assert.equal(opts.noNet, true);
	assert.equal(opts.timeoutSec, 15);
	assert.deepEqual(opts.size, { cols: 120, rows: 40 });
	assert.deepEqual(opts.display, { width: 1280, height: 720 });
	assert.equal(opts.gpu, true);
	assert.equal(opts.worker, true);
	assert.equal(opts.stats, true);
	assert.equal(opts.exec, "./app.elf");
	assert.deepEqual(opts.command, ["uname", "-a"]);
});

test("runCli --help prints usage and compiled dist/cli.js works through symlinks", async () => {
	let out = "";
	const origWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		out += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stdout.write;
	try {
		const code = await runCli(["--help"]);
		assert.equal(code, 0);
		assert.equal(out, CLI_HELP);
	} finally {
		process.stdout.write = origWrite;
	}

	const distCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
	const verOut = execFileSync(process.execPath, [distCli, "--version"], { encoding: "utf8" });
	assert.match(verOut, /^wasys \d+\.\d+\.\d+/);
	const helpOut = execFileSync(process.execPath, [distCli, "--help"], { encoding: "utf8" });
	assert.equal(helpOut, CLI_HELP);
});

test("buildKernelOptionsFromCli wires --user, --net-mtu, --tailscale*, --restore, --input-delay, and --data", () => {
	const opts = parseCliArgs([
		"--user",
		"alice",
		"--cmdline",
		"console=ttyS0",
		"--net-mtu",
		"1420",
		"--tailscale-hostname",
		"my-node",
		"--tailscale-authkey",
		"tskey-test",
		"--tailscale-accept-routes",
		"--tailscale-exit-node",
		"exit-1",
		"--tailscale-login-server",
		"https://hs.example.com",
		"--input",
		"id\n",
		"--input-delay",
		"250",
		"--data",
		"/tmp/data.ext4",
		"--restore",
		"/tmp/snap.bin",
	]);
	assert.equal(opts.inputDelayMs, 250);
	assert.equal(opts.data, "/tmp/data.ext4");
	assert.equal(opts.restore, "/tmp/snap.bin");

	const fakeRestore = { version: 1 } as never;
	const kOpts = buildKernelOptionsFromCli(opts, { restore: fakeRestore });
	assert.equal(kOpts.cmdline, "console=ttyS0 kw.user=alice");
	assert.equal(kOpts.restore, fakeRestore);
	assert.deepEqual(kOpts.net, {
		kind: "net",
		backend: { kind: "direct" },
		mtu: 1420,
		tailscale: {
			authKey: "tskey-test",
			controlURL: "https://hs.example.com",
			hostname: "my-node",
			acceptRoutes: true,
			exitNode: "exit-1",
			guestAddress: true,
		},
	});
});

test("buildKernelOptionsFromCli forwards --sound-wav, --camera, and --snapshot disks", () => {
	const opts = parseCliArgs([
		"--sound-wav",
		"/tmp/out.wav",
		"--camera=h264",
		"--snapshot",
		"--disk",
		"/tmp/root.ext4",
	]);
	const fakeCam = { width: 640, height: 480 } as never;
	const fakeSound = { onChunk: () => {} } as never;
	const kOpts = buildKernelOptionsFromCli(opts, {
		camera: fakeCam,
		sound: fakeSound,
		disks: [{ kind: "file", path: "/tmp/root.ext4", readOnly: false, snapshot: true }],
	});
	assert.equal(kOpts.camera, fakeCam);
	assert.equal(kOpts.sound, fakeSound);
	assert.deepEqual(kOpts.disks, [{ kind: "file", path: "/tmp/root.ext4", readOnly: false, snapshot: true }]);

	const defaultOpts = buildKernelOptionsFromCli(opts);
	assert.equal(defaultOpts.camera, true);
	assert.equal(defaultOpts.sound, true);
});

test("buildKernelOptionsFromCli forwards serial, usb, bluetooth, and parses --data-template", () => {
	const opts = parseCliArgs([
		"--serial",
		"loopback",
		"--usb",
		"loopback",
		"--bluetooth",
		"--data",
		"/tmp/data.img",
		"--data-template",
		"/tmp/data.kwsparse.gz",
	]);
	assert.equal(opts.dataTemplate, "/tmp/data.kwsparse.gz");
	const fakeSerial = { attach: [] } as never;
	const fakeUsb = { attach: [] } as never;
	const fakeBt = { attach: {} } as never;
	const kOpts = buildKernelOptionsFromCli(opts, {
		serial: fakeSerial,
		usb: fakeUsb,
		bluetooth: fakeBt,
	});
	assert.equal(kOpts.serial, fakeSerial);
	assert.equal(kOpts.usb, fakeUsb);
	assert.equal(kOpts.bluetooth, fakeBt);
});
