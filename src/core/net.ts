import type { NetBackend } from "./types.ts";

export interface WispBackendOptions {
	servers: string[];
	onLog?: (msg: string) => void;
}

export function wispBackend(opts: WispBackendOptions): NetBackend {
	return {
		kind: "wisp",
		sendFrame() {
			// Frame routing is wired when connected to a live Wisp WebSocket proxy.
		},
		onFrame() {},
		async close() {},
	};
}

export interface PolicyBackendOptions {
	inner: NetBackend;
	allowHosts?: string[];
	denyHosts?: string[];
}

export function policyBackend(opts: PolicyBackendOptions): NetBackend {
	return {
		kind: `policy(${opts.inner.kind})`,
		sendFrame(frame: Uint8Array) {
			opts.inner.sendFrame?.(frame);
		},
		onFrame(cb: (frame: Uint8Array) => void) {
			opts.inner.onFrame?.(cb);
		},
		async close() {
			await opts.inner.close?.();
		},
	};
}

export interface FetchRoutesOptions {
	routes: Record<string, (req: Request) => Promise<Response> | Response>;
}

export function fetchRoutes(opts: FetchRoutesOptions): NetBackend {
	return {
		kind: "fetch-routes",
		async close() {},
	};
}
