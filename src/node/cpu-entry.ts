// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/node/cpu-entry.ts for wasys.

import { parentPort, type Transferable } from "node:worker_threads";
import { runCpu, type CpuHooks, type CpuInit, type CpuMessage } from "@wasys-dev/unkernel/core/internals";
import { readFd } from "@wasys-dev/unkernel/node/internals";

export interface NodeCpuEntryPort {
	once(event: "message", handler: (init: CpuInit) => void): unknown;
	postMessage(msg: CpuMessage, transfer?: readonly Transferable[]): void;
}

export function bindNodeCpuEntry(
	port: NodeCpuEntryPort,
	runner: (init: CpuInit, port: { post: (msg: CpuMessage, transfer?: ArrayBuffer[]) => void }, hooks: CpuHooks) => Promise<void> = runCpu,
): void {
	port.once("message", (init: CpuInit) => {
		void runner(
			init,
			{ post: (msg, transfer) => port.postMessage(msg, transfer) },
			{
				openDirectRead: (spec) =>
					spec.kind === "fd" ? (off, views) => readFd(spec.fd, off, views) : undefined,
			},
		);
	});
}

if (parentPort) {
	bindNodeCpuEntry(parentPort);
	// The parent is gone: end this SMP worker instead of spinning a dead CPU forever.
	parentPort.on("close", () => process.exit(0));
}
