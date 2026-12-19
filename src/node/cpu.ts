// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Start a secondary CPU of an SMP kernel on a worker_threads Worker.

import { Worker } from "node:worker_threads";
import type { CpuEndpoint, CpuInit, CpuMessage } from "@wasys-dev/unkernel/core/internals";

export function spawnNodeCpu(init: CpuInit, entryUrl: URL | string = new URL("./cpu-entry.js", import.meta.url)): CpuEndpoint {
	const w = new Worker(entryUrl);
	w.unref();
	w.postMessage(init);
	return {
		listen(h) {
			w.on("message", (m: CpuMessage) => h.message(m));
			w.on("error", h.error);
		},
		terminate: () => void w.terminate(),
	};
}
