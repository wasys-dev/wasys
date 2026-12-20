import test from "node:test";
import assert from "node:assert/strict";
import { FakeSerialBackend, SerialHost, type SerialUp } from "@wasys-dev/unkernel/core/internals";
import { wireSerialConsoleDevices, type KernelRuntimeModule } from "../src/core/runtime-adapter.ts";

/**
 * A stand-in for @wasys-dev/kernel's `consoleDevice(input, output)`: it reads
 * the input stream (host -> guest) into `received` and lets the test push
 * guest TX bytes through `guestWrites()`, exactly like the real virtio-console.
 */
function fakeConsoleDeviceFactory() {
	const received: Uint8Array[] = [];
	const devices: Array<{ guestWrite(chunk: Uint8Array): Promise<void> }> = [];
	const makeDevice: NonNullable<KernelRuntimeModule["consoleDevice"]> = (input, output) => {
		const reader = input.getReader();
		const writer = output.getWriter();
		const device = {
			guestWrite: (chunk: Uint8Array) => writer.write(chunk),
		};
		devices.push(device);
		void (async () => {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				if (value) received.push(value);
			}
		})().catch(() => {});
		return device;
	};
	return { makeDevice, received, devices };
}

function makeHost(): { host: SerialHost; sink: { current?: (ops: SerialUp[]) => void } } {
	const sink: { current?: (ops: SerialUp[]) => void } = {};
	const host = new SerialHost({
		ports: 2,
		send: (ops) => sink.current?.(ops),
		log: () => {},
	});
	return { host, sink };
}

test("serial bridge: backend RX flows into the virtio-console input stream", async (t) => {
	const { makeDevice, received } = fakeConsoleDeviceFactory();
	const { host, sink } = makeHost();
	const plugins: unknown[] = [];
	const close = wireSerialConsoleDevices({ consoleDevice: makeDevice }, host, plugins, (fn) => {
		sink.current = fn;
	});
	t.after(() => {
		host.detach(0);
		close();
	});
	assert.equal(plugins.length, 2, "one virtio-console device per serial port");

	const backend = new FakeSerialBackend({ loopback: false });
	host.attach(backend, 0);
	// SerialHost debounces physical open by OPEN_DEBOUNCE_MS (30ms).
	await new Promise((r) => setTimeout(r, 80));
	assert.equal(backend.isOpen, true, "the bridge's synthetic open started the backend");

	backend.feed("hello");
	await new Promise((r) => setTimeout(r, 30));
	const text = new TextDecoder().decode(Buffer.concat(received.map((c) => Buffer.from(c))));
	assert.equal(text, "hello", "backend RX reached the guest's console port");
});

test("serial bridge: guest TX on the console port reaches the attached backend", async (t) => {
	const { makeDevice, devices } = fakeConsoleDeviceFactory();
	const { host, sink } = makeHost();
	const plugins: unknown[] = [];
	const close = wireSerialConsoleDevices({ consoleDevice: makeDevice }, host, plugins, (fn) => {
		sink.current = fn;
	});
	t.after(() => {
		host.detach(1);
		close();
	});

	const backend = new FakeSerialBackend({ loopback: false });
	host.attach(backend, 1);
	await new Promise((r) => setTimeout(r, 80));

	await devices[1]!.guestWrite(new TextEncoder().encode("hi"));
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(new TextDecoder().decode(backend.written()), "hi", "guest TX reached the backend");
});

test("serial bridge: without a runtime console factory nothing is wired", () => {
	const { host, sink } = makeHost();
	const plugins: unknown[] = [];
	const close = wireSerialConsoleDevices({}, host, plugins, (fn) => {
		sink.current = fn;
	});
	assert.equal(plugins.length, 0);
	assert.equal(sink.current, undefined);
	close();
	close();
});
