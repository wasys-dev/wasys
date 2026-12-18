// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unkernel-compatible boot/progress/handle type definitions.

export type { BootProgress, DownloadProgress, KernelHandle, WorkerOption } from "./types.ts";

export interface MemoryStage {
	memoryMiB: number;
	memory64: boolean;
}

export type UnkernelBootProgress =
	| { stage: "worker"; jspi: boolean }
	| { stage: "download"; target: string; loaded: number; total?: number }
	| { stage: "compile" }
	| { stage: "compiled"; ms: number; memory64: boolean }
	| ({ stage: "memory" } & MemoryStage)
	| { stage: "instantiate" }
	| { stage: "start"; cmdline: string };
