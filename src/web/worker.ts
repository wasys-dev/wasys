// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start the kernel worker on a module Web Worker.

import type { WorkerEndpoint } from "../core/worker-protocol.ts";

let blobUrl: string | undefined;

export function inlineWorkerUrl(code: string): URL {
	blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	return new URL(blobUrl);
}

export function spawnWebWorker(entryUrl: URL | string = new URL("./web-worker-entry.js", import.meta.url)): WorkerEndpoint {
	// Capture the blob URL the caller registered via inlineWorkerUrl() (if any),
	// then clear it so a later boot cannot revoke someone else's URL.
	const url = blobUrl;
	blobUrl = undefined;
	const w = new Worker(entryUrl, { type: "module", name: "wasys" });
	const revoke = () => {
		if (url) URL.revokeObjectURL(url);
	};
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
		terminate: () => w.terminate(),
	};
}
