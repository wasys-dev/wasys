import assert from "node:assert/strict";
import test from "node:test";

import { CLI_HELP, parseCliArgs, runCli } from "../src/cli.ts";
import { createWorkerHost } from "../src/core/worker-host.ts";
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

test("createWorkerHost handles ready -> boot -> started -> output/sync/exit", async () => {
	const mock = makeMockEndpoint();
	const outputs: string[] = [];
	const hostPromise = createWorkerHost(mock.endpoint, dummySpec, {
		onOutput: (bytes) => outputs.push(new TextDecoder().decode(bytes)),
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

	vm.write("uname -a\n");
	assert.equal(mock.sent[1]?.t, "input");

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

test("parseCliArgs parses distro, arch, mounts, exec, and positional command", () => {
	const opts = parseCliArgs([
		"--distro",
		"alpine",
		"--arch",
		"arm64",
		"--memory",
		"512",
		"--cpus",
		"2",
		"--mount",
		"/tmp/work:/mnt",
		"--exec",
		"./app.elf",
		"--",
		"uname",
		"-a",
	]);
	assert.equal(opts.distro, "alpine");
	assert.equal(opts.arch, "arm64");
	assert.equal(opts.memoryMiB, 512);
	assert.equal(opts.cpus, 2);
	assert.deepEqual(opts.mounts, [{ host: "/tmp/work", guest: "/mnt" }]);
	assert.equal(opts.exec, "./app.elf");
	assert.deepEqual(opts.command, ["uname", "-a"]);
});

test("runCli --help prints usage and returns 0", async () => {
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
});
