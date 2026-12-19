// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/web/web-cpu-entry.ts for wasys.

import { runCpu, type CpuInit, type CpuMessage } from "@wasys-dev/unkernel/core/internals";
import { errorText } from "@wasys-dev/unkernel/core/internals";

export interface WebCpuEntryScope {
	postMessage(msg: CpuMessage, transfer?: ArrayBuffer[]): void;
	addEventListener(type: "message", fn: (e: { data: CpuInit }) => void, opts: { once: true }): void;
}

export function bindWebCpuEntry(
	scope: WebCpuEntryScope,
	runner: (init: CpuInit, port: { post: (msg: CpuMessage, transfer?: ArrayBuffer[]) => void }) => Promise<void> = runCpu,
): void {
	scope.addEventListener(
		"message",
		(e) => {
			const init = e.data;
			const post = (msg: CpuMessage, transfer?: ArrayBuffer[]) => scope.postMessage(msg, transfer);
			runner(init, { post }).catch((err: unknown) =>
				post({ t: "fatal", msg: `CPU ${init.cpu}: ${errorText(err)}` }),
			);
		},
		{ once: true },
	);
}

const isDedicatedWorker =
	typeof globalThis !== "undefined" &&
	typeof (globalThis as { window?: unknown }).window === "undefined" &&
	typeof (globalThis as { self?: { postMessage?: unknown; addEventListener?: unknown } }).self?.postMessage === "function" &&
	typeof (globalThis as { self?: { addEventListener?: unknown } }).self?.addEventListener === "function";

if (isDedicatedWorker) {
	bindWebCpuEntry(globalThis as unknown as WebCpuEntryScope);
}
