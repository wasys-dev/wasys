// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/node/worker-entry.ts for wasys.

import { parentPort, type Transferable } from "node:worker_threads";
import type { FromWorker, ToWorker } from "../core/worker-protocol.ts";
import { serveKernel, type ServeKernelPlatform } from "../core/worker-serve.ts";
import { spawnNodeCpu } from "./cpu.ts";
import { nodeDevices } from "./devices.ts";
import { nodeReadFile } from "./platform.ts";
import { spawnNodeSampler } from "@wasys-dev/unkernel/node/internals";

export interface NodeWorkerEntryPort {
	postMessage(msg: FromWorker, transfer?: readonly Transferable[]): void;
	on(event: "message", handler: (msg: ToWorker) => void): unknown;
}

export function bindNodeWorkerEntry(
	port: NodeWorkerEntryPort,
	platform: Partial<ServeKernelPlatform> = {},
	server: typeof serveKernel = serveKernel,
): void {
	server(
		{
			post: (msg, transfer) => port.postMessage(msg, transfer),
			listen: (handler) => port.on("message", handler),
		},
		{
			readFile: nodeReadFile(),
			devices: nodeDevices,
			spawnCpu: spawnNodeCpu,
			spawnSampler: spawnNodeSampler,
			...platform,
		},
	);
}

if (parentPort) {
	bindNodeWorkerEntry(parentPort);
	// The parent is gone: stop serving and let the worker process end instead of
	// being kept alive by a still-booted kernel's handles.
	parentPort.on("close", () => process.exit(0));
}
