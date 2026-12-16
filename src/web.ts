import { createKernelOn } from "./core/kernel.ts";
import { loadBytes as coreLoadBytes, loadKernelModule as coreLoadKernelModule } from "./core/load.ts";
import type {
	BlockDevice,
	BytesSource,
	CreateKernelOptions,
	KernelInstance,
	KernelSource,
	LoadOptions,
	Platform,
} from "./core/types.ts";

export * from "./core/index.ts";

export const DEFAULT_MEMORY_FALLBACK_MIB = 256;

export function opfsAvailable(): boolean {
	return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

export function autoMemoryMiB(): number {
	const devMem = (typeof navigator !== "undefined" && (navigator as unknown as { deviceMemory?: number }).deviceMemory) || 4;
	return Math.min(2048, Math.max(256, Math.floor(devMem * 128)));
}

export function openHttpDisk(url: string, opts: { sectorSize?: number; sizeBytes: number }): BlockDevice {
	const sectorSize = opts.sectorSize ?? 512;
	return {
		sectorSize,
		sizeBytes: opts.sizeBytes,
		readOnly: true,
		async read(offset: number, length: number): Promise<Uint8Array> {
			const res = await fetch(url, {
				headers: { Range: `bytes=${offset}-${offset + length - 1}` },
			});
			if (!res.ok) {
				throw new Error(`HTTP ${res.status} reading disk range ${offset}+${length}`);
			}
			return new Uint8Array(await res.arrayBuffer());
		},
	};
}

export function openDataDisk(initial?: Uint8Array): BlockDevice {
	const buf = initial ? new Uint8Array(initial) : new Uint8Array(1024 * 1024);
	return {
		sectorSize: 512,
		sizeBytes: buf.byteLength,
		readOnly: false,
		read(offset: number, length: number): Uint8Array {
			return buf.slice(offset, offset + length);
		},
		write(offset: number, data: Uint8Array): void {
			buf.set(data, offset);
		},
	};
}

const webPlatform: Platform = {
	name: "web",
	defaultMemoryMiB: autoMemoryMiB,
};

export function loadKernelModule(src: KernelSource, opts: LoadOptions = {}): Promise<WebAssembly.Module> {
	return coreLoadKernelModule(src, opts);
}

export function loadBytes(src: BytesSource, opts: LoadOptions = {}): Promise<Uint8Array> {
	return coreLoadBytes(src, opts);
}

export function createKernel(opts: CreateKernelOptions = {}): Promise<KernelInstance> {
	return createKernelOn(webPlatform, opts);
}
