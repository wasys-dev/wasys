// SPDX-License-Identifier: MIT
// Cross-bundle singleton registry and backend adapter contract for @wasys-dev/core.

export const WASYS_CORE_REGISTRY_SYMBOL = Symbol.for("@wasys-dev/core/registry/v1");

export type BackendName = "wasys" | "unkernel" | "auto" | (string & {});

export interface BackendCapabilities {
	readonly arches: readonly string[];
	readonly aot: boolean;
	readonly standaloneElf?: boolean;
	readonly virgl?: boolean;
	readonly vulkan?: boolean;
	readonly snapshot?: boolean;
}

export interface BackendAdapter<TOptions = unknown, THandle = unknown> {
	readonly name: Exclude<BackendName, "auto">;
	readonly version?: string;
	readonly license?: string;
	readonly capabilities?: BackendCapabilities;
	createKernel(platform: unknown, opts?: TOptions): Promise<THandle>;
}

export interface GlobalAssetConfig {
	baseUrl?: string;
	offline?: boolean;
	verifySha256?: boolean;
	cacheDir?: string;
}

export interface WasysCoreRegistry {
	readonly version: 1;
	defaultBackend: BackendName;
	readonly backends: Map<string, BackendAdapter<unknown, unknown>>;
	readonly compiledWasmModules: Map<string, WebAssembly.Module>;
	assetConfig: GlobalAssetConfig;
}

type GlobalWithRegistry = typeof globalThis & {
	[WASYS_CORE_REGISTRY_SYMBOL]?: WasysCoreRegistry;
};

export function getCoreRegistry(): WasysCoreRegistry {
	const g = globalThis as GlobalWithRegistry;
	if (!g[WASYS_CORE_REGISTRY_SYMBOL]) {
		g[WASYS_CORE_REGISTRY_SYMBOL] = {
			version: 1,
			defaultBackend: "wasys",
			backends: new Map(),
			compiledWasmModules: new Map(),
			assetConfig: {},
		};
	}
	return g[WASYS_CORE_REGISTRY_SYMBOL];
}

export function registerBackend<TOptions = unknown, THandle = unknown>(
	adapter: BackendAdapter<TOptions, THandle>,
): BackendAdapter<TOptions, THandle> {
	const reg = getCoreRegistry();
	reg.backends.set(adapter.name, adapter as BackendAdapter<unknown, unknown>);
	return adapter;
}

export function unregisterBackend(name: string): boolean {
	return getCoreRegistry().backends.delete(name);
}

export function getBackend<TOptions = unknown, THandle = unknown>(
	name: string,
): BackendAdapter<TOptions, THandle> | undefined {
	return getCoreRegistry().backends.get(name) as BackendAdapter<TOptions, THandle> | undefined;
}

export function listBackends(): BackendAdapter<unknown, unknown>[] {
	return [...getCoreRegistry().backends.values()];
}

export function getDefaultBackend(): BackendName {
	return getCoreRegistry().defaultBackend;
}

export function setDefaultBackend(name: BackendName): void {
	getCoreRegistry().defaultBackend = name;
}

function readEnv(key: string): string | undefined {
	if (typeof process === "undefined" || !process.env) return undefined;
	const v = process.env[key];
	return v && v.trim() ? v.trim() : undefined;
}

export function resolveBackendName(explicit?: BackendName): BackendName {
	if (explicit) return explicit;
	// Env values are trimmed and case-normalized so `WASYS_BACKEND=WASYS` matches
	// the registered "wasys" adapter instead of surfacing a confusing
	// "Backend 'WASYS' is not registered" error.
	const envBackend = readEnv("WASYS_BACKEND")?.toLowerCase();
	if (envBackend) return envBackend as BackendName;
	return getCoreRegistry().defaultBackend || "wasys";
}

export function getGlobalAssetConfig(): GlobalAssetConfig {
	return { ...getCoreRegistry().assetConfig };
}

export function setGlobalAssetConfig(cfg: GlobalAssetConfig): void {
	const reg = getCoreRegistry();
	reg.assetConfig = { ...reg.assetConfig, ...cfg };
}

/** Restore the process-global asset config to its pristine (unset) state. */
export function resetGlobalAssetConfig(): void {
	getCoreRegistry().assetConfig = {};
}

export async function getCachedWasmModule(
	key: string,
	factory: () => Promise<WebAssembly.Module>,
): Promise<WebAssembly.Module> {
	const cache = getCoreRegistry().compiledWasmModules;
	const existing = cache.get(key);
	if (existing) return existing;
	const mod = await factory();
	cache.set(key, mod);
	return mod;
}

export function clearCachedWasmModules(): void {
	getCoreRegistry().compiledWasmModules.clear();
}
