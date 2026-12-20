import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli } from "../src/cli.ts";
import { createCodeArenaBridge } from "../src/core/devices.ts";
import { MountManager } from "../src/core/fs.ts";
import { bootWithRuntime } from "../src/core/runtime-adapter.ts";
import type { KernelRuntimeModule } from "../src/node.ts";

test("bootWithRuntime cleans up net backend, ethNet, ethPort, and vsockDev when bootMachine throws", async () => {
	let backendClosed = 0;
	let ethNetClosed = 0;
	let ethPortClosed = 0;
	let vsockClosed = 0;

	const runtime: KernelRuntimeModule = {
		vsockDevice() {
			return {
				close() {
					vsockClosed++;
				},
			};
		},
		ethernetNetwork() {
			return {
				addPort() {
					return {
						async send() {},
						close() {
							ethPortClosed++;
						},
					};
				},
				close() {
					ethNetClosed++;
				},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			throw new Error("simulated boot failure");
		},
	};

	await assert.rejects(
		() =>
			bootWithRuntime(
				runtime,
				{ vsock: true, net: { kind: "net" } },
				new MountManager(),
				createCodeArenaBridge(false),
				() => {},
				() => {},
				{
					createNetBackend() {
						return {
							connect: () => ({ write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
							lookup: async () => [],
							close() {
								backendClosed++;
							},
						};
					},
				},
			),
		/simulated boot failure/,
	);

	assert.equal(backendClosed, 1, "ownedNetBackend must be closed on boot failure");
	assert.equal(ethPortClosed, 1, "ethPort must be closed on boot failure");
	assert.equal(ethNetClosed, 1, "ethNet must be closed on boot failure");
	assert.equal(vsockClosed, 1, "vsockDev must be closed on boot failure");
});

test("bootWithRuntime cleans up ownedNetBackend and ethNet when startTailscale fails", async () => {
	let backendClosed = 0;
	let ethNetClosed = 0;

	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort() {
					return { async send() {}, close() {} };
				},
				close() {
					ethNetClosed++;
				},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			throw new Error("should not reach bootMachine");
		},
	};

	await assert.rejects(
		() =>
			bootWithRuntime(
				runtime,
				{ net: { kind: "net", tailscale: { hostname: "test-node" } } },
				new MountManager(),
				createCodeArenaBridge(false),
				() => {},
				() => {},
				{
					createNetBackend() {
						return {
							connect: () => ({ write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 }),
							lookup: async () => [],
							close() {
								backendClosed++;
							},
						};
					},
					loadTailscale: async () => {
						throw new Error("tailscale load failed");
					},
				},
			),
		/tailscale load failed/,
	);

	assert.equal(backendClosed, 1, "ownedNetBackend must be closed when startTailscale fails");
	assert.equal(ethNetClosed, 1, "ethNet must be closed when startTailscale fails");
});

test("runCli rejects corrupt and non-object --tailscale-state JSON with clear errors", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-ts-state-"));
	try {
		const badJson = path.join(dir, "bad.json");
		await fs.writeFile(badJson, "{not-valid-json", "utf8");
		await assert.rejects(
			() => runCli(["--tailscale-state", badJson]),
			/invalid tailscale state JSON/i,
		);

		const arrJson = path.join(dir, "arr.json");
		await fs.writeFile(arrJson, "[]", "utf8");
		await assert.rejects(
			() => runCli(["--tailscale-state", arrJson]),
			/expected a JSON object/i,
		);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
