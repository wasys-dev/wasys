import { MemoryOverlayStore, type OverlayStore } from "./core/disk.ts";
import { serveWasiPrograms } from "@wasys-dev/unkernel/web";
import { createKernelWithBackend, ensureWasysBackendRegistered } from "./core/backend.ts";
import { createKernelOn, type KernelInstance } from "./core/kernel.ts";
import { loadBytes as coreLoadBytes, loadKernelModule as coreLoadKernelModule } from "./core/load.ts";
import { createInProcessWorkerTransport, createWorkerKernel, type WorkerKernel, type WorkerKernelTransport, type WorkerRpcMessage, type WorkerRpcRequest } from "./core/worker-kernel.ts";
import type {
	BytesSource,
	CreateKernelOptions,
	KernelSource,
	LoadOptions,
	Platform,
	WorkerOption,
} from "./core/types.ts";

export * from "./core/index.ts";
export { WebSerialBackend, serialPortLabel, webSerial, webSerialBackend, webSerialBlocker } from "@wasys-dev/unkernel/web/internals";
export type { WebSerial, WebSerialBackendOptions, WebSerialPort } from "@wasys-dev/unkernel/web/internals";
export {
	WEB_BLUETOOTH_BLOCKLIST,
	WEB_BLUETOOTH_SERVICES,
	WebBluetoothCentral,
	gattErrorFromDom,
	webBluetooth,
	webBluetoothAvailable,
	webBluetoothBlocker,
} from "@wasys-dev/unkernel/web/internals";
export type { WebBluetooth, WebBluetoothCentralOptions, WebBluetoothDevice } from "@wasys-dev/unkernel/web/internals";
export { WebUsbBackend, openWebUsbByKey, usbDeviceLabel, webUsb, webUsbBackend, webUsbBlocker, webUsbKey } from "@wasys-dev/unkernel/web/internals";
export type { WebUsb, WebUsbDevice } from "@wasys-dev/unkernel/web/internals";
export { requestUserMedia, stopUserMedia } from "@wasys-dev/unkernel/web/internals";
export type { UserMediaResult } from "@wasys-dev/unkernel/web/internals";
export { CAMERA_SIZES, CameraEncoder, DEFAULT_COLOUR, autoBitrate, colourOf, probeH264 } from "@wasys-dev/unkernel/web/internals";
export type {
	CameraColour,
	CameraEncoderOptions,
	CameraEncoderStats,
	EncChunk,
	EncFrame,
	EncVideoEncoder,
	EncWebCodecs,
	H264Ladders,
	H264Rung,
} from "@wasys-dev/unkernel/web/internals";
export { createCamera } from "@wasys-dev/unkernel/web/internals";
export type { Camera, CameraInStats, CameraOptions, CameraState } from "@wasys-dev/unkernel/web/internals";
export { AUDIO_WORKLET, createAudioOut } from "@wasys-dev/unkernel/web/internals";
export type { AudioOut, AudioOutOptions, AudioOutState, AudioOutStats } from "@wasys-dev/unkernel/web/internals";
export { CAPTURE_WORKLET, createAudioIn } from "@wasys-dev/unkernel/web/internals";
export type { AudioIn, AudioInOptions, AudioInState, AudioInStats } from "@wasys-dev/unkernel/web/internals";
export {
	opfsAvailable as opfsAvailableAsync,
	opfsDir,
	opfsDiskDir,
	readOpfsHeader,
	removeOpfsDisk,
} from "./web/opfs.ts";
export { serveWasiPrograms } from "@wasys-dev/unkernel/web/internals";
export {
	DATA_DISK_FENCE,
	DATA_DISK_NAME,
	DATA_DISK_VERSION,
	IdbStore as BlockIdbStore,
	dataDiskStore,
	fencedIdentity,
	isFencedIdentity,
	openDataDisk as openWebDataDisk,
	openDistroDisk as openWebDistroDisk,
	openHttpDisk as openWebHttpDisk,
	resetHttpDisk,
} from "@wasys-dev/unkernel/web/internals";
export { DEFAULT_MEMORY_FALLBACK_MIB as WEB_MEMORY_FALLBACK_MIB, autoMemoryMiB as autoMemoryMiBInfo } from "@wasys-dev/unkernel/web/internals";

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

export function isMobile(): boolean {
	if (typeof navigator === "undefined") return false;
	const uaData = (navigator as unknown as { userAgentData?: { mobile?: boolean } }).userAgentData;
	if (typeof uaData?.mobile === "boolean") return uaData.mobile;
	return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? "");
}

export class OpfsUnavailableError extends Error {
	constructor(message = "OPFS is unavailable in this browser context") {
		super(message);
		this.name = "OpfsUnavailableError";
	}
}

export function opfsBlocker(): string | undefined {
	if (typeof window !== "undefined" && !window.isSecureContext) {
		return "OPFS requires a secure context (HTTPS or localhost)";
	}
	if (!opfsAvailable()) {
		return "Origin Private File System (navigator.storage.getDirectory) is unavailable";
	}
	return undefined;
}

export function opfsDiskBlocker(): string | undefined {
	return opfsBlocker();
}

export function webCpuBlocker(): string | undefined {
	if (typeof Worker === "undefined") {
		return "Web Workers are required";
	}
	if (typeof SharedArrayBuffer === "undefined") {
		return "SharedArrayBuffer requires Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy";
	}
	return undefined;
}

const defaultWebPlatform: Platform = {
	name: "web",
	defaultMemoryMiB: autoMemoryMiB,
	tailscale: () => import("@wasys-dev/unkernel/tailscale"),
	serveWasi: (vsock, opts) => serveWasiPrograms(vsock, opts),
};

export function loadKernelModule(src: KernelSource, opts: LoadOptions = {}): Promise<WebAssembly.Module> {
	return coreLoadKernelModule(src, opts);
}

export function loadBytes(src: BytesSource, opts: LoadOptions = {}): Promise<Uint8Array> {
	return coreLoadBytes(src, opts);
}

export interface WebWorkerLike {
	postMessage(message: unknown): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	terminate(): void;
}

export function createWebWorkerTransport(worker: WebWorkerLike): WorkerKernelTransport {
	const listeners = new Set<(msg: WorkerRpcMessage) => void>();
	const onWorkerMessage = (event: { data: unknown }) => {
		const msg = event.data as WorkerRpcMessage;
		for (const cb of listeners) cb(msg);
	};
	worker.addEventListener("message", onWorkerMessage);
	return {
		postMessage(msg: WorkerRpcRequest): void {
			worker.postMessage(msg);
		},
		onMessage(handler: (msg: WorkerRpcMessage) => void): () => void {
			listeners.add(handler);
			return () => {
				listeners.delete(handler);
			};
		},
		terminate(): void {
			worker.removeEventListener("message", onWorkerMessage);
			listeners.clear();
			worker.terminate();
		},
	};
}

const bootWasysWeb = (platform: Platform, opts: CreateKernelOptions & WorkerOption = {}): Promise<KernelInstance | WorkerKernel> => {
	if (opts.worker) {
		opts.onProgress?.({ stage: "worker", jspi: true });
		const transport = createInProcessWorkerTransport(
			(innerOpts) =>
				createKernelOn(platform, {
					...innerOpts,
					runtime: opts.runtime,
					onProgress: opts.onProgress,
					net: opts.net,
					disks: opts.disks,
					initcpio: opts.initcpio,
					initrd: opts.initrd,
					mounts: opts.mounts,
					commands: opts.commands,
					log: opts.log,
					netTunnel: opts.netTunnel,
					onDiskError: opts.onDiskError,
					onTailscale: opts.onTailscale,
				}),
			{ mountsHandledAtBoot: true },
		);
		return createWorkerKernel(transport, opts);
	}
	return createKernelOn(platform, opts);
};

ensureWasysBackendRegistered(bootWasysWeb, defaultWebPlatform);

export function createKernel(opts: CreateKernelOptions & { worker: true }): Promise<WorkerKernel>;
export function createKernel(opts?: CreateKernelOptions & { worker?: false }): Promise<KernelInstance>;
export function createKernel(opts?: CreateKernelOptions & WorkerOption): Promise<KernelInstance | WorkerKernel>;
export function createKernel(opts: CreateKernelOptions & WorkerOption = {}): Promise<KernelInstance | WorkerKernel> {
	return createKernelWithBackend(defaultWebPlatform, opts, bootWasysWeb);
}

export { webDevices } from "./web/devices.ts";
export { inlineWorkerUrl, spawnWebWorker } from "./web/worker.ts";
export { inlineCpuUrl, spawnWebCpu, webCpuBlock, webCpuBlocker as webCpuBlockerInfo } from "./web/cpu.ts";
export { webPlatform, type WebPlatform } from "./web/platform.ts";
export {
	DataDiskSpaceError,
	clearMovedDataDisk,
	dataDiskInfo,
	fenceDataDisk,
	importDataDisk,
	migrateDataDisk,
	resetDataDisk,
	type ClearMovedDataDiskOptions,
	type DataDiskInfo,
	type MigrateDataDiskOptions,
} from "@wasys-dev/unkernel/web/internals";
export const bundledKernelUrl = new URL("./wasys-kernel.wasm", import.meta.url);
export const bundledGlUrl = new URL("./virgl.mjs", import.meta.url);
export const bundledGlWasmUrl = new URL("./virgl.wasm", import.meta.url);
export const bundledVkShaderUrl = new URL("./kwvk-naga.wasm", import.meta.url);
