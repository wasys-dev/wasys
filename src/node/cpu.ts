// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start a secondary CPU of an SMP kernel on a worker_threads Worker.

import { Worker } from "node:worker_threads";
import type { CpuEndpoint, CpuInit, CpuMessage } from "@wasys-dev/unkernel/core/internals";

export function spawnNodeCpu(init: CpuInit, entryUrl: URL | string = new URL("./cpu-entry.js", import.meta.url)): CpuEndpoint {
	const w = new Worker(entryUrl);
	w.unref();
	// An errored worker must not crash the host process even if the consumer
	// never registers its own error handler.
	w.on("error", () => {});
	w.postMessage(init);
	let listening = false;
	let terminated = false;
	return {
		listen(h) {
			// Idempotent: a second listen() must not duplicate message handlers.
			if (listening) return;
			listening = true;
			w.on("message", (m: CpuMessage) => h.message(m));
			w.on("error", h.error);
		},
		terminate: () => {
			// Idempotent: terminating twice must not produce an unhandled rejection.
			if (terminated) return Promise.resolve();
			terminated = true;
			return w.terminate().then(() => undefined, () => undefined);
		},
	};
}
