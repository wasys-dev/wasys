// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start a secondary CPU of an SMP kernel on a module Web Worker.

import type { CpuBlocker, CpuEndpoint, CpuInit, CpuMessage } from "@wasys-dev/unkernel/core/internals";

// A normal module worker must not consume another spawn's pending URL.
const blobUrls = new Set<string>();

export function inlineCpuUrl(code: string): URL {
	const blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	blobUrls.add(blobUrl);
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
	const key = typeof entryUrl === "string" ? entryUrl : entryUrl.href;
	const url = blobUrls.delete(key) ? key : undefined;
	let revoked = false;
	const revoke = () => {
		if (url && !revoked) {
			revoked = true;
			URL.revokeObjectURL(url);
		}
	};
	let w: Worker;
	try {
		w = new Worker(entryUrl, { type: "module", name: `wasys-cpu${init.cpu}` });
	} catch (e) {
		// The spawn failed to start: the registration it consumed is dead with it.
		revoke();
		throw e;
	}
	try {
		w.postMessage(init);
	} catch (e) {
		w.terminate();
		revoke();
		throw e;
	}
	w.addEventListener("message", revoke, { once: true });
	w.addEventListener("error", revoke, { once: true });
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
		terminate: () => {
			w.terminate();
			// Canceled before its first message: the blob's worker is gone.
			revoke();
		},
	};
}
