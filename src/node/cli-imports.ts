// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Lazy-loaded runtime imports for the wasys CLI so `--help` and `--version` stay fast.

export { createInProcessWorkerTransport, createKernel, createWorkerKernel, fetchDistro, nodeFs, openDisk } from "../node.ts";
export { detectBinaryArch } from "../core/binary.ts";
export {
	JIT_CAP,
	codeArenaStatsToJitStats,
	createJitHost,
	createModuleGcTracker,
	probeJitCapabilities,
} from "../core/jit-host.ts";
export { checkWorkerOptions, createWorkerHost } from "../core/worker-host.ts";
export { encodeKernelSnapshot, decodeKernelSnapshot } from "../core/kernel-snapshot.ts";
export { formatProfile } from "../core/profile.ts";
