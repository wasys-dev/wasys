// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start the kernel worker on a worker_threads Worker.

import { Worker } from "node:worker_threads";
import type { WorkerEndpoint } from "../core/worker-protocol.ts";

export function spawnNodeWorker(entryUrl: URL | string = new URL("./worker-entry.js", import.meta.url)): WorkerEndpoint {
	const w = new Worker(entryUrl);
	return {
		post: (msg, transfer) => w.postMessage(msg, transfer),
		listen(h) {
			w.on("message", h.message);
			w.on("error", h.error);
			w.on("exit", h.exit);
		},
		terminate: () => void w.terminate(),
	};
}
