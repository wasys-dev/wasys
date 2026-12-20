// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/web/platform.ts for wasys.

import type { DeviceRegistry, DiskSpec } from "@wasys-dev/unkernel/core/internals";
import type { GlModuleSource } from "@wasys-dev/unkernel/core/internals";
import { loadTailscale } from "@wasys-dev/unkernel/core/internals";
import { serveWasiPrograms } from "@wasys-dev/unkernel/web";
import type { Platform } from "../core/types.ts";
import type { VkPlatform } from "@wasys-dev/unkernel/core/internals";
import { spawnWebCpu, webCpuBlock } from "./cpu.ts";
import { webDevices } from "./devices.ts";
import { spawnWebWorker } from "./worker.ts";

const WEB_MEMORY_FALLBACK_MIB = [256] as const;

function detectWebMemoryMiB(): number {
	const devMem =
		(typeof navigator !== "undefined" && (navigator as unknown as { deviceMemory?: number }).deviceMemory) || 4;
	return Math.min(2048, Math.max(256, Math.floor(devMem * 128)));
}

export interface WebPlatform extends Platform {
	readonly name: "web";
	defaultKernel(): URL;
	glModule?: () => GlModuleSource;
	vk?: () => VkPlatform;
	defaultMemoryMiB: () => number;
	defaultMemoryFallbackMiB: number[];
	spawnWorker: typeof spawnWebWorker;
	spawnCpu: typeof spawnWebCpu;
	whyNoCpus: () => ReturnType<typeof webCpuBlock>;
	absoluteUrl: (src: string) => string;
	devices: DeviceRegistry;
	distroSpec: (src: string) => DiskSpec;
	tailscale: typeof loadTailscale;
}

export function webPlatform(defaultKernel: URL, gl?: GlModuleSource, vk?: VkPlatform): WebPlatform {
	const baseHref = typeof location !== "undefined" ? location.href : "https://localhost/";
	return {
		name: "web",
		defaultKernel: () => defaultKernel,
		glModule: gl && (() => gl),
		vk: vk && (() => vk),
		defaultMemoryMiB: () => detectWebMemoryMiB(),
		defaultMemoryFallbackMiB: [...WEB_MEMORY_FALLBACK_MIB],
		spawnWorker: spawnWebWorker,
		spawnCpu: spawnWebCpu,
		whyNoCpus: () => webCpuBlock(),
		absoluteUrl: (src) => new URL(src, baseHref).href,
		devices: webDevices,
		distroSpec: (src) => ({ kind: "http", url: new URL(src, baseHref).href, readOnly: true }),
		tailscale: loadTailscale,
		serveWasi: (vsock, opts) => serveWasiPrograms(vsock, opts),
	};
}
