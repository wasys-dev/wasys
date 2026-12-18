// Thin wrapper around @wasys-dev/unkernel's wispBackend() adding WispBackendConfig and kind: "wisp".
import {
	wispBackend as unkernelWispBackend,
	type WispBackend,
	type WispBackendOptions,
} from "@wasys-dev/unkernel/core/internals";

export type { WispBackend, WispBackendOptions };

export interface WispBackendConfig extends WispBackendOptions {
	servers: readonly string[];
	onLog?: (msg: string) => void;
}

export function wispBackend(url: string | readonly string[], opts?: WispBackendOptions): WispBackend;
export function wispBackend(config: WispBackendConfig): WispBackend;
export function wispBackend(
	urlOrConfig: string | readonly string[] | WispBackendConfig,
	opts: WispBackendOptions = {},
): WispBackend {
	const isCfg = typeof urlOrConfig === "object" && !Array.isArray(urlOrConfig);
	const urls = isCfg
		? [...(urlOrConfig as WispBackendConfig).servers]
		: typeof urlOrConfig === "string"
			? [urlOrConfig]
			: [...urlOrConfig];
	const resolvedOpts: WispBackendOptions = isCfg
		? {
				log: (urlOrConfig as WispBackendConfig).onLog ?? (urlOrConfig as WispBackendConfig).log,
				headers: (urlOrConfig as WispBackendConfig).headers,
				lookup: (urlOrConfig as WispBackendConfig).lookup,
			}
		: opts;
	return Object.assign(unkernelWispBackend(urls, resolvedOpts), { kind: "wisp" as const });
}
