import { MemoryOverlayStore, type OverlayStore } from "./core/disk.ts";
import { createKernelOn } from "./core/kernel.ts";
import { loadBytes as coreLoadBytes, loadKernelModule as coreLoadKernelModule } from "./core/load.ts";
import type {
	BytesSource,
	CreateKernelOptions,
	KernelInstance,
	KernelSource,
	LoadOptions,
	Platform,
} from "./core/types.ts";

export * from "./core/index.ts";

export const DEFAULT_MEMORY_FALLBACK_MIB = 256;

export class IdbStore implements OverlayStore {
	private readonly dbName: string;
	private readonly storeName: string;
	private readonly fallback = new MemoryOverlayStore();

	constructor(dbName = "wasys-cow", storeName = "chunks") {
		this.dbName = dbName;
		this.storeName = storeName;
	}

	private openDb(): Promise<IDBDatabase | undefined> {
		if (typeof indexedDB === "undefined") {
			return Promise.resolve(undefined);
		}
		return new Promise((resolve, reject) => {
			const req = indexedDB.open(this.dbName, 1);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(this.storeName)) {
					db.createObjectStore(this.storeName);
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}

	async getChunk(index: number): Promise<Uint8Array | undefined> {
		const db = await this.openDb();
		if (!db) return this.fallback.getChunk(index);
		try {
			return await new Promise((resolve, reject) => {
				const tx = db.transaction(this.storeName, "readonly");
				const req = tx.objectStore(this.storeName).get(index);
				req.onsuccess = () => resolve(req.result ? new Uint8Array(req.result as ArrayBuffer) : undefined);
				req.onerror = () => reject(req.error);
			});
		} finally {
			db.close();
		}
	}

	async setChunk(index: number, data: Uint8Array): Promise<void> {
		const db = await this.openDb();
		if (!db) {
			this.fallback.setChunk(index, data);
			return;
		}
		try {
			await new Promise<void>((resolve, reject) => {
				const tx = db.transaction(this.storeName, "readwrite");
				const req = tx.objectStore(this.storeName).put(new Uint8Array(data), index);
				req.onsuccess = () => resolve();
				req.onerror = () => reject(req.error);
			});
		} finally {
			db.close();
		}
	}

	async clear(): Promise<void> {
		const db = await this.openDb();
		if (!db) {
			this.fallback.clear();
			return;
		}
		try {
			await new Promise<void>((resolve, reject) => {
				const tx = db.transaction(this.storeName, "readwrite");
				const req = tx.objectStore(this.storeName).clear();
				req.onsuccess = () => resolve();
				req.onerror = () => reject(req.error);
			});
		} finally {
			db.close();
		}
	}
}

export function opfsAvailable(): boolean {
	return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

export function autoMemoryMiB(): number {
	const devMem = (typeof navigator !== "undefined" && (navigator as unknown as { deviceMemory?: number }).deviceMemory) || 4;
	return Math.min(2048, Math.max(256, Math.floor(devMem * 128)));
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
