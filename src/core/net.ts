// Re-exported from @wasys-dev/unkernel (pure MIT) with structural NetFrameSink/NetDevice/NetBackend extensions.
export {
	DNS_FORWARD_MS,
	NetStack,
	UDP_IDLE_MS,
	UDP_QUEUE,
	ip4,
	ip4str,
	type NetConnection,
	type NetConnectionEvents,
	type NetDatagramEvents,
	type NetDatagramSocket,
	type NetStackOptions,
	type NetStats,
	type NetTunnel,
	type NetTunnelResolver,
} from "@wasys-dev/unkernel/core/internals";

import type { NetBackend as UnkernelNetBackend } from "@wasys-dev/unkernel/core/internals";

export interface NetFrameSink {
	receiveFrame(frame: Uint8Array): void;
}

export interface NetDevice {
	attach(kernel: NetFrameSink): void;
	send(frame: Uint8Array): void;
	close(): void;
}

export interface NetBackend extends UnkernelNetBackend {
	readonly kind?: string;
	sendFrame?(frame: Uint8Array): void;
	onFrame?(cb: (frame: Uint8Array) => void): void;
}
