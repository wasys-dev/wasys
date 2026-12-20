// SPDX-License-Identifier: MIT
// Registers the `wasys` backend adapter in `@wasys-dev/core` and routes `createKernel()` across backends.

import {
	AssetResolver,
	getBackend,
	getGlobalAssetConfig,
	registerBackend,
	resolveBackendName,
	type AssetResolverOptions,
	type BackendAdapter,
	type BackendCapabilities,
} from "@wasys-dev/core";

import { BootError, loadBytes } from "./load.ts";
import type { CreateKernelOptions, Platform } from "./types.ts";

export const WASYS_BACKEND_CAPABILITIES: BackendCapabilities = {
	arches: ["arm64", "arm32", "riscv64", "riscv32", "x86_64"],
	aot: true,
	standaloneElf: true,
	virgl: true,
	vulkan: true,
	snapshot: true,
};

let registeredWasys = false;

// Node resolves installed packages. Browsers resolve the same specifiers
// through an import map. Never fetch a runtime from an implicit remote URL.
async function withInstalledRuntime(platform: Platform | undefined, opts: CreateKernelOptions): Promise<CreateKernelOptions> {
	if (opts.runtime || typeof import.meta.resolve !== "function") return opts;
	let runtimeUrl: string;
	try {
		runtimeUrl = import.meta.resolve("@wasys-dev/kernel/code-arena");
	} catch (err) {
		// The SDK can be installed on its own for host-side filesystem and image tools.
		if ((err as { code?: string }).code === "ERR_MODULE_NOT_FOUND" || err instanceof TypeError) return opts;
		throw err;
	}
	let initcpio = opts.initcpio;
	if (initcpio == null && opts.initrd === undefined) {
		const distro = opts.distro;
		const arch = opts.arch ?? (distro && typeof distro === "object" && "arch" in distro ? distro.arch : undefined) ?? "x86_64";
		if (arch !== "x86_64" && arch !== "arm64") {
			throw new BootError("support", `No bundled userland for ${arch}. Supply initcpio explicitly.`);
		}
		let url: URL;
		try {
			url = new URL(import.meta.resolve(`@wasys-dev/base-assets/${arch}.cpio`));
		} catch (err) {
			throw new BootError("download", "Install @wasys-dev/base-assets or supply initcpio.", err);
		}
		initcpio = await loadBytes(url, { readFile: platform?.readFile, signal: opts.signal });
	}
	const runtime = await import(/* @vite-ignore */ runtimeUrl);
	return { ...opts, runtime, initcpio };
}

async function resolveWasysKernelFromAssets(
	platform: Platform | undefined,
	opts: CreateKernelOptions,
	defaultAssetResolverFactory?: (assetOpts?: AssetResolverOptions) => AssetResolver,
): Promise<CreateKernelOptions> {
	opts = await withInstalledRuntime(platform, opts);
	if (opts.kernel || (opts as { module?: unknown }).module) {
		return opts;
	}
	const globalCfg = getGlobalAssetConfig();
	const hasEnvBaseUrl =
		platform?.name === "node" && typeof process !== "undefined" && Boolean(process.env?.WASYS_ASSET_BASE_URL?.trim());
	if (!opts.assets && !globalCfg.baseUrl && !hasEnvBaseUrl) {
		return opts;
	}
	const readFn = platform?.readFile;
	const resolver = defaultAssetResolverFactory
		? defaultAssetResolverFactory(opts.assets)
		: new AssetResolver({
				readFile: typeof readFn === "function" ? async (src) => readFn(src) : undefined,
				...opts.assets,
			});
	// The live runtime reads memory limits from the verified bytes. Passing
	// just a compiled module would make it fall back to its packaged kernel.
	if (opts.runtime && !(opts.assets?.assets?.["wasys-kernel"] instanceof WebAssembly.Module)) {
		const { bytes } = await resolver.resolveBytes("wasys-kernel");
		return { ...opts, kernel: bytes };
	}
	const mod = await resolver.resolveWasmModule("wasys-kernel");
	return { ...opts, kernel: mod };
}

export function ensureWasysBackendRegistered<THandle = unknown>(
	createKernelFn: (platform: Platform, opts: CreateKernelOptions) => Promise<THandle>,
	defaultPlatform?: Platform,
	defaultAssetResolverFactory?: (assetOpts?: AssetResolverOptions) => AssetResolver,
): BackendAdapter<CreateKernelOptions, THandle> {
	const existing = getBackend<CreateKernelOptions, THandle>("wasys");
	if (existing && registeredWasys) {
		return existing;
	}
	registeredWasys = true;
	return registerBackend<CreateKernelOptions, THandle>({
		name: "wasys",
		version: "0.1.0",
		license: "MIT",
		capabilities: WASYS_BACKEND_CAPABILITIES,
		createKernel: async (platform, opts = {}) => {
			const resolvedPlatform = (platform as Platform | undefined) ?? defaultPlatform;
			const effectiveOpts = await resolveWasysKernelFromAssets(resolvedPlatform, opts, defaultAssetResolverFactory);
			return createKernelFn(resolvedPlatform as Platform, effectiveOpts);
		},
	});
}

async function tryAutoRegisterExternalBackend(targetName: string, platformName: string): Promise<boolean> {
	if (getBackend(targetName)) return true;
	if (targetName !== "unkernel") return false;
	const spec = platformName === "node" ? "@wasys-dev/unkernel" : "@wasys-dev/unkernel/web";
	try {
		await import(/* @vite-ignore */ spec);
		return Boolean(getBackend(targetName));
	} catch {
		return false;
	}
}

export async function createKernelWithBackend<THandle = unknown>(
	platform: Platform,
	opts: CreateKernelOptions = {},
	createWasysKernelFn: (platform: Platform, opts: CreateKernelOptions) => Promise<THandle>,
	defaultAssetResolverFactory?: (assetOpts?: AssetResolverOptions) => AssetResolver,
): Promise<THandle> {
	ensureWasysBackendRegistered(createWasysKernelFn, platform, defaultAssetResolverFactory);
	const requested = resolveBackendName(opts.backend);
	const targetName = requested === "auto" ? "wasys" : requested;

	if (targetName === "wasys") {
		const effectiveOpts = await resolveWasysKernelFromAssets(platform, opts, defaultAssetResolverFactory);
		return createWasysKernelFn(platform, effectiveOpts);
	}

	await tryAutoRegisterExternalBackend(targetName, platform.name);
	const adapter = getBackend<CreateKernelOptions, THandle>(targetName);
	if (!adapter) {
		throw new BootError(
			"support",
			`Backend '${targetName}' is not registered. Install or import '@wasys-dev/unkernel' (or register a BackendAdapter) before requesting backend: '${targetName}'.`,
		);
	}
	return adapter.createKernel(platform, opts);
}
