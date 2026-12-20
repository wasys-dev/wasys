import type { DiskBase } from "./block.ts";
import type { BlockDevice } from "./types.ts";

export interface OverlayStore {
	getChunk(index: number): Promise<Uint8Array | undefined> | Uint8Array | undefined;
	setChunk(index: number, data: Uint8Array): Promise<void> | void;
	deleteChunk?(index: number): Promise<void> | void;
	clear(): Promise<void> | void;
	listChunks?(): Promise<number[]> | number[];
	close?(): Promise<void> | void;
}

export class MemoryOverlayStore implements OverlayStore {
	private readonly chunks = new Map<number, Uint8Array>();

	getChunk(index: number): Uint8Array | undefined {
		const chunk = this.chunks.get(index);
		return chunk ? new Uint8Array(chunk) : undefined;
	}

	setChunk(index: number, data: Uint8Array): void {
		this.chunks.set(index, new Uint8Array(data));
	}

	deleteChunk(index: number): void {
		this.chunks.delete(index);
	}

	clear(): void {
		this.chunks.clear();
	}

	listChunks(): number[] {
		return [...this.chunks.keys()].sort((a, b) => a - b);
	}
}

export interface CowDiskStats {
	baseReads: number;
	cacheHits: number;
	overlayReads: number;
	overlayWrites: number;
	bytesDownloaded: number;
	cachedChunks: number;
}

export interface CowDiskOptions {
	chunkSize?: number;
	maxCacheChunks?: number;
	readOnly?: boolean;
	overlay?: OverlayStore;
}

export class CowDisk implements BlockDevice {
	readonly sectorSize: number;
	readonly sizeBytes: number;
	readonly chunkSize: number;
	readonly readOnly: boolean;
	private readonly base: BlockDevice;
	private readonly overlay: OverlayStore;
	private readonly maxCacheChunks: number;
	private readonly cache = new Map<number, Uint8Array>();
	private closed = false;
	private baseReads = 0;
	private cacheHits = 0;
	private overlayReads = 0;
	private overlayWrites = 0;
	private bytesDownloaded = 0;

	constructor(source: BlockDevice | DiskBase, opts: CowDiskOptions = {}) {
		// DiskBase uses byte lengths like BlockDevice, but names its capacity "size".
		const base: BlockDevice = "sizeBytes" in source ? source : {
			sectorSize: 512,
			sizeBytes: source.size,
			read: async (offset, length) => source.read(offset, length),
		};
		this.base = base;
		this.sectorSize = base.sectorSize;
		this.sizeBytes = base.sizeBytes;
		this.chunkSize = opts.chunkSize ?? 65536;
		this.maxCacheChunks = opts.maxCacheChunks ?? 256;
		this.readOnly = opts.readOnly ?? false;
		this.overlay = opts.overlay ?? new MemoryOverlayStore();
	}

	stats(): CowDiskStats {
		return {
			baseReads: this.baseReads,
			cacheHits: this.cacheHits,
			overlayReads: this.overlayReads,
			overlayWrites: this.overlayWrites,
			bytesDownloaded: this.bytesDownloaded,
			cachedChunks: this.cache.size,
		};
	}

	private touchCache(index: number, data: Uint8Array): void {
		if (this.maxCacheChunks <= 0) return;
		if (this.cache.has(index)) {
			this.cache.delete(index);
		} else if (this.cache.size >= this.maxCacheChunks) {
			const oldest = this.cache.keys().next().value;
			if (oldest !== undefined) {
				this.cache.delete(oldest);
			}
		}
		this.cache.set(index, data);
	}

	private chunkLength(index: number): number {
		const start = index * this.chunkSize;
		if (start >= this.sizeBytes) return 0;
		return Math.min(this.chunkSize, this.sizeBytes - start);
	}

	private async readChunk(index: number): Promise<Uint8Array> {
		const cached = this.cache.get(index);
		if (cached) {
			this.cacheHits++;
			this.touchCache(index, cached);
			return cached;
		}
		const fromOverlay = await this.overlay.getChunk(index);
		if (fromOverlay) {
			this.overlayReads++;
			this.touchCache(index, fromOverlay);
			return fromOverlay;
		}
		const start = index * this.chunkSize;
		const len = this.chunkLength(index);
		if (len <= 0) return new Uint8Array(0);
		const raw = await this.base.read(start, len);
		this.baseReads++;
		this.bytesDownloaded += raw.byteLength;
		const normalized = raw.byteLength === len ? raw : raw.subarray(0, len);
		this.touchCache(index, normalized);
		return normalized;
	}

	private ensureOpen(): void {
		if (this.closed) {
			throw new Error("EBADF: CowDisk is closed");
		}
	}

	async read(offset: number, length: number): Promise<Uint8Array> {
		this.ensureOpen();
		if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > this.sizeBytes) {
			throw new RangeError(`CowDisk read out of bounds: offset=${offset} length=${length} size=${this.sizeBytes}`);
		}
		if (length === 0) return new Uint8Array(0);
		const out = new Uint8Array(length);
		let pos = 0;
		while (pos < length) {
			const abs = offset + pos;
			const chunkIdx = Math.floor(abs / this.chunkSize);
			const chunkOff = abs % this.chunkSize;
			const take = Math.min(length - pos, this.chunkSize - chunkOff);
			const chunk = await this.readChunk(chunkIdx);
			out.set(chunk.subarray(chunkOff, chunkOff + take), pos);
			pos += take;
		}
		return out;
	}

	async write(offset: number, data: Uint8Array): Promise<void> {
		this.ensureOpen();
		if (this.readOnly) {
			throw new Error("EROFS: read-only CowDisk");
		}
		if (!Number.isSafeInteger(offset) || offset < 0 || offset + data.byteLength > this.sizeBytes) {
			throw new RangeError(`CowDisk write out of bounds: offset=${offset} length=${data.byteLength} size=${this.sizeBytes}`);
		}
		let pos = 0;
		while (pos < data.byteLength) {
			const abs = offset + pos;
			const chunkIdx = Math.floor(abs / this.chunkSize);
			const chunkOff = abs % this.chunkSize;
			const len = this.chunkLength(chunkIdx);
			const take = Math.min(data.byteLength - pos, len - chunkOff);
			let nextChunk: Uint8Array;
			if (chunkOff === 0 && take === len) {
				nextChunk = new Uint8Array(data.subarray(pos, pos + take));
			} else {
				const existing = await this.readChunk(chunkIdx);
				nextChunk = new Uint8Array(len);
				nextChunk.set(existing);
				nextChunk.set(data.subarray(pos, pos + take), chunkOff);
			}
			await this.overlay.setChunk(chunkIdx, nextChunk);
			this.overlayWrites++;
			this.touchCache(chunkIdx, nextChunk);
			pos += take;
		}
	}

	async reset(): Promise<void> {
		this.cache.clear();
		await this.overlay.clear();
	}

	async flush(): Promise<void> {
		this.ensureOpen();
		await this.base.flush?.();
	}

	async close(): Promise<void> {
		// Idempotent: closing twice must not close the overlay or base twice.
		if (this.closed) return;
		this.closed = true;
		this.cache.clear();
		await this.overlay.close?.();
		await this.base.close?.();
	}
}

export interface HttpDiskOptions {
	name?: string;
	chunkSize?: number;
	cacheTurns?: number;
	maxCacheChunks?: number;
	readOnly?: boolean;
	sizeBytes?: number;
	overlay?: OverlayStore;
	fetch?: typeof globalThis.fetch;
	onError?: (err: unknown) => void;
}

function parseContentRangeTotal(header: string | null): number | undefined {
	if (!header) return undefined;
	const slash = header.lastIndexOf("/");
	if (slash < 0) return undefined;
	const total = Number(header.slice(slash + 1).trim());
	return Number.isFinite(total) && total > 0 ? total : undefined;
}

async function probeHttpDiskSize(url: string, fetchImpl: typeof globalThis.fetch): Promise<number> {
	const headRes = await fetchImpl(url, { method: "HEAD" });
	if (headRes.ok) {
		const cl = Number(headRes.headers.get("content-length"));
		if (Number.isFinite(cl) && cl > 0) {
			return cl;
		}
	}
	const probeRes = await fetchImpl(url, {
		method: "GET",
		headers: { Range: "bytes=0-0" },
	});
	if (!probeRes.ok && probeRes.status !== 206) {
		throw new Error(`HTTP ${probeRes.status} probing disk size for ${url}`);
	}
	const total = parseContentRangeTotal(probeRes.headers.get("content-range"));
	if (total !== undefined) return total;
	const cl = Number(probeRes.headers.get("content-length"));
	if (Number.isFinite(cl) && cl > 0) return cl;
	throw new Error(`Unable to determine Content-Length / Content-Range size for ${url}`);
}

export class HttpRangeBlockDevice implements BlockDevice {
	readonly sectorSize = 512;
	readonly sizeBytes: number;
	readonly readOnly = true;
	private readonly url: string;
	private readonly fetchImpl: typeof globalThis.fetch;
	private readonly onError?: (err: unknown) => void;

	constructor(url: string, sizeBytes: number, opts: { fetch?: typeof globalThis.fetch; onError?: (err: unknown) => void } = {}) {
		this.url = url;
		this.sizeBytes = sizeBytes;
		this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
		this.onError = opts.onError;
	}

	async read(offset: number, length: number): Promise<Uint8Array> {
		if (length <= 0) return new Uint8Array(0);
		if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.sizeBytes) {
			throw new RangeError(`HttpRangeBlockDevice read out of bounds: offset=${offset} size=${this.sizeBytes}`);
		}
		const end = Math.min(this.sizeBytes, offset + length) - 1;
		try {
			const res = await this.fetchImpl(this.url, {
				headers: { Range: `bytes=${offset}-${end}` },
			});
			if (!res.ok && res.status !== 206) {
				throw new Error(`HTTP ${res.status} reading range ${offset}-${end} from ${this.url}`);
			}
			const buf = new Uint8Array(await res.arrayBuffer());
			if (res.status === 200) {
				// The server ignored the Range header and sent the whole body from
				// byte 0: slice the requested window. A truncated body from a server
				// that ignored Range is an error, not a silently wrong read.
				if (buf.byteLength < end + 1) {
					throw new Error(
						`Server ignored Range and returned a truncated body (${buf.byteLength} bytes < ${end + 1}) for ${this.url}`,
					);
				}
				return buf.subarray(offset, end + 1);
			}
			return buf;
		} catch (err) {
			this.onError?.(err);
			throw err;
		}
	}
}

export async function openHttpDisk(url: string, opts: HttpDiskOptions = {}): Promise<CowDisk> {
	const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
	const sizeBytes = opts.sizeBytes ?? (await probeHttpDiskSize(url, fetchImpl));
	const base = new HttpRangeBlockDevice(url, sizeBytes, { fetch: fetchImpl, onError: opts.onError });
	return new CowDisk(base, {
		chunkSize: opts.chunkSize ?? 65536,
		maxCacheChunks: opts.maxCacheChunks ?? opts.cacheTurns ?? 256,
		readOnly: opts.readOnly ?? false,
		overlay: opts.overlay,
	});
}

export interface DistroDiskOptions extends HttpDiskOptions {
	sha256?: string;
}

export async function openDistroDisk(url: string, opts: DistroDiskOptions = {}): Promise<CowDisk> {
	return openHttpDisk(url, {
		...opts,
		readOnly: opts.readOnly ?? true,
	});
}

export interface DataDiskOptions {
	name?: string;
	sizeBytes?: number;
	initial?: Uint8Array;
	overlay?: OverlayStore;
	chunkSize?: number;
}

export function openDataDisk(opts: DataDiskOptions | Uint8Array = {}): CowDisk {
	const normalized: DataDiskOptions = opts instanceof Uint8Array ? { initial: opts } : opts;
	const sizeBytes = normalized.sizeBytes ?? normalized.initial?.byteLength ?? 1024 * 1024;
	const baseBuf = new Uint8Array(sizeBytes);
	if (normalized.initial) {
		baseBuf.set(normalized.initial.subarray(0, sizeBytes));
	}
		const base: BlockDevice = {
			sectorSize: 512,
			sizeBytes,
			readOnly: false,
			read(offset: number, length: number): Uint8Array {
				if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > sizeBytes) {
					throw new RangeError(`data disk read out of bounds: offset=${offset} length=${length} size=${sizeBytes}`);
				}
				return baseBuf.subarray(offset, offset + length);
			},
		};
	return new CowDisk(base, {
		chunkSize: normalized.chunkSize ?? 65536,
		readOnly: false,
		overlay: normalized.overlay,
	});
}
