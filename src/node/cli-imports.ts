// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Lazy-loaded runtime imports for the wasys CLI so `--help` and `--version` stay fast.

export {
	createImageFromKwsparse,
	createInProcessWorkerTransport,
	createKernel,
	createWorkerKernel,
	fetchDistro,
	nodeFs,
	openDisk,
	tailscaleArgs,
} from "../node.ts";
export { cliCamera } from "./camera.ts";
export { cliSound, cliSoundIn } from "./sound.ts";
export { FakeSerialBackend } from "../core/serial.ts";
export { FakeUsbBackend } from "../core/usb-fake.ts";
export { VirtualLeController } from "../core/bluetooth-le.ts";
export { FakeGattCentral, fakeDemoPeripheral } from "../core/bluetooth-gatt.ts";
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
