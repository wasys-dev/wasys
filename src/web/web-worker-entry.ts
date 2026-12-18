// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/web/web-worker-entry.ts for wasys.

import type { FromWorker, ToWorker } from "../core/worker-protocol.ts";
import { serveKernel, type ServeKernelPlatform } from "../core/worker-serve.ts";
import { spawnWebCpu, webCpuBlock } from "./cpu.ts";
import { webDevices } from "./devices.ts";
import { openWebUsbByKey } from "@wasys-dev/unkernel/web/internals";

export interface WebWorkerEntryScope {
	postMessage(msg: FromWorker, transfer?: ArrayBuffer[]): void;
	addEventListener(type: "message", fn: (e: { data: ToWorker }) => void): void;
}

export function bindWebWorkerEntry(
	scope: WebWorkerEntryScope,
	platform: Partial<ServeKernelPlatform> = {},
	server: typeof serveKernel = serveKernel,
): void {
	server(
		{
			post: (msg, transfer) => scope.postMessage(msg, transfer ?? []),
			listen: (handler) => scope.addEventListener("message", (e) => handler(e.data)),
		},
		{
			devices: webDevices,
			spawnCpu: spawnWebCpu,
			whyNoCpus: () => webCpuBlock(),
			openUsb: openWebUsbByKey,
			...platform,
		},
	);
}

const isDedicatedWorker =
	typeof globalThis !== "undefined" &&
	typeof (globalThis as { window?: unknown }).window === "undefined" &&
	typeof (globalThis as { self?: { postMessage?: unknown; addEventListener?: unknown } }).self?.postMessage === "function" &&
	typeof (globalThis as { self?: { addEventListener?: unknown } }).self?.addEventListener === "function";

if (isDedicatedWorker) {
	bindWebWorkerEntry(globalThis as unknown as WebWorkerEntryScope);
}
