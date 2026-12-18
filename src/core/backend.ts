// SPDX-License-Identifier: MIT
// Registers the `wasys` backend adapter in `@wasys-dev/core` and routes `createKernel()` across backends.

import {
	AssetResolver,
	getBackend,
	registerBackend,
	resolveBackendName,
	type AssetResolverOptions,
	type BackendAdapter,
	type BackendCapabilities,
} from "@wasys-dev/core";

import { BootError } from "./load.ts";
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
			let effectiveOpts = opts;
			const resolvedPlatform = (platform as Platform | undefined) ?? defaultPlatform;
			if (!effectiveOpts.kernel && !(effectiveOpts as { module?: unknown }).module && effectiveOpts.assets) {
				const readFn = resolvedPlatform?.readFile;
				const resolver = defaultAssetResolverFactory
					? defaultAssetResolverFactory(effectiveOpts.assets)
					: new AssetResolver({
							readFile: typeof readFn === "function" ? async (src) => readFn(src) : undefined,
							...effectiveOpts.assets,
						});
				const mod = await resolver.resolveWasmModule("wasys-kernel");
				effectiveOpts = { ...effectiveOpts, kernel: mod };
			}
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
		let effectiveOpts = opts;
		if (!effectiveOpts.kernel && !(effectiveOpts as { module?: unknown }).module && effectiveOpts.assets) {
			const readFn = platform.readFile;
			const resolver = defaultAssetResolverFactory
				? defaultAssetResolverFactory(effectiveOpts.assets)
				: new AssetResolver({
						readFile: typeof readFn === "function" ? async (src) => readFn(src) : undefined,
						...effectiveOpts.assets,
					});
			const mod = await resolver.resolveWasmModule("wasys-kernel");
			effectiveOpts = { ...effectiveOpts, kernel: mod };
		}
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
