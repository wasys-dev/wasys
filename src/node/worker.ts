// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start the kernel worker on a worker_threads Worker.

import { Worker } from "node:worker_threads";
import type { WorkerEndpoint } from "../core/worker-protocol.ts";

export function spawnNodeWorker(entryUrl: URL | string = new URL("./worker-entry.js", import.meta.url)): WorkerEndpoint {
	const w = new Worker(entryUrl);
	// An errored worker must not crash the host process even before listen().
	w.on("error", () => {});
	let listening = false;
	let terminated = false;
	return {
		post: (msg, transfer) => w.postMessage(msg, transfer),
		listen(h) {
			// Idempotent: a second listen() must not duplicate handlers.
			if (listening) return;
			listening = true;
			w.on("message", h.message);
			w.on("error", h.error);
			w.on("exit", h.exit);
		},
		terminate: () => {
			// Idempotent: terminating twice must not produce an unhandled rejection.
			if (terminated) return Promise.resolve();
			terminated = true;
			return w.terminate().then(() => undefined, () => undefined);
		},
	};
}
