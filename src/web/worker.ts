// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start the kernel worker on a module Web Worker.

import type { WorkerEndpoint } from "../core/worker-protocol.ts";

// A normal module worker must not consume another spawn's pending URL.
const blobUrls = new Set<string>();

export function inlineWorkerUrl(code: string): URL {
	const blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	blobUrls.add(blobUrl);
	return new URL(blobUrl);
}

export function spawnWebWorker(entryUrl: URL | string = new URL("./web-worker-entry.js", import.meta.url)): WorkerEndpoint {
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
		w = new Worker(entryUrl, { type: "module", name: "wasys" });
	} catch (e) {
		// The spawn failed to start: the registration it consumed is dead with it.
		revoke();
		throw e;
	}
	w.addEventListener("message", revoke, { once: true });
	w.addEventListener("error", revoke, { once: true });
	let listening = false;
	return {
		post: (msg, transfer) => w.postMessage(msg, transfer ?? []),
		listen(h) {
			// Idempotent: a second listen() must not duplicate handlers.
			if (listening) return;
			listening = true;
			w.addEventListener("message", (e) => h.message(e.data));
			w.addEventListener("messageerror", () =>
				h.error(new Error("a message from the kernel worker could not be read (structured clone failed)")),
			);
			w.addEventListener("error", (e) => {
				e.preventDefault();
				h.error(new Error(e.message || "the kernel worker failed to start (its script did not load, or threw before it ran)"));
			});
		},
		terminate: () => {
			w.terminate();
			// Canceled before its first message: the blob's worker is gone.
			revoke();
		},
	};
}
