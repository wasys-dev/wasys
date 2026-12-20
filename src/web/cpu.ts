// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start a secondary CPU of an SMP kernel on a module Web Worker.

import type { CpuBlocker, CpuEndpoint, CpuInit, CpuMessage } from "@wasys-dev/unkernel/core/internals";

let blobUrl: string | undefined;

export function inlineCpuUrl(code: string): URL {
	blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	return new URL(blobUrl);
}

export function webCpuBlocker(opts: { worker?: boolean } = {}): string | undefined {
	return webCpuBlock(opts)?.message;
}

export function webCpuBlock(opts: { worker?: boolean } = {}): CpuBlocker | undefined {
	if (typeof SharedArrayBuffer !== "function" || (typeof crossOriginIsolated === "boolean" && !crossOriginIsolated))
		return {
			reason: "not-isolated",
			message:
				"shared memory needs a cross-origin isolated page (COOP same-origin and COEP require-corp, served over https or from localhost)",
		};
	if (typeof Worker !== "function") return { reason: "unsupported", message: "this thread cannot start Web Workers" };
	if (typeof (Atomics as { waitAsync?: unknown }).waitAsync !== "function")
		return { reason: "unsupported", message: "this engine has no Atomics.waitAsync (CPU 0's idle wait for the other CPUs)" };
	if (opts.worker) return undefined;
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 1, 0);
	} catch {
		return {
			reason: "not-worker",
			message: "a CPU blocks while it waits for another (memory.atomic.wait32), which a browser's main thread may not: run the kernel in a worker (worker: true)",
		};
	}
	return undefined;
}

export function spawnWebCpu(init: CpuInit, entryUrl: URL | string = new URL("./web-cpu-entry.js", import.meta.url)): CpuEndpoint {
	// Capture (and clear) any blob URL registered via inlineCpuUrl().
	const url = blobUrl;
	blobUrl = undefined;
	const w = new Worker(entryUrl, { type: "module", name: `wasys-cpu${init.cpu}` });
	const revoke = () => {
		if (url) URL.revokeObjectURL(url);
	};
	w.addEventListener("message", revoke, { once: true });
	w.addEventListener("error", revoke, { once: true });
	w.postMessage(init);
	let listening = false;
	return {
		listen(h) {
			// Idempotent: a second listen() must not duplicate handlers.
			if (listening) return;
			listening = true;
			w.addEventListener("message", (e: MessageEvent<CpuMessage>) => h.message(e.data));
			w.addEventListener("messageerror", () =>
				h.error(new Error(`a message from CPU ${init.cpu}'s worker could not be read (structured clone failed)`)),
			);
			w.addEventListener("error", (e) => {
				e.preventDefault();
				h.error(new Error(e.message || `CPU ${init.cpu}'s worker failed to start (its script did not load, or threw before it ran)`));
			});
		},
		terminate: () => w.terminate(),
	};
}
