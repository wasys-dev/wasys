// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Lazy-loaded runtime imports for the wasys CLI so `--help` and `--version` stay fast.

export {
	MemoryFs,
	createImageFromKwsparse,
	createInProcessWorkerTransport,
	createKernel,
	createWorkerKernel,
	fetchDistro,
	nodeFs,
	openDisk,
	tailscaleArgs,
} from "../node.ts";
export { cliCamera } from "@wasys-dev/unkernel/node/internals";
export { cliSound, cliSoundIn } from "@wasys-dev/unkernel/node/internals";
export { FakeSerialBackend } from "@wasys-dev/unkernel/core/internals";
export { FakeUsbBackend } from "@wasys-dev/unkernel/core/internals";
export { VirtualLeController } from "@wasys-dev/unkernel/core/internals";
export { FakeGattCentral, fakeDemoPeripheral } from "@wasys-dev/unkernel/core/internals";
export { detectBinaryArch } from "../core/binary.ts";
export {
	JIT_CAP,
	codeArenaStatsToJitStats,
	createJitHost,
	createModuleGcTracker,
	probeJitCapabilities,
} from "../core/jit-host.ts";
export { checkWorkerOptions, createWorkerHost } from "../core/worker-host.ts";
export { encodeSnapshot as encodeKernelSnapshot, decodeSnapshot as decodeKernelSnapshot } from "@wasys-dev/unkernel/core/internals";
export { formatProfile } from "@wasys-dev/unkernel/core/internals";
