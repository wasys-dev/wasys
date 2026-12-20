import {
	ShmError,
	type Shm,
	type ShmCloseReason,
	type ShmFile,
	type ShmInfo,
	type ShmSnapshot,
	type ShmStats,
} from "@wasys-dev/unkernel/core/internals";

export { ShmError };
export type { Shm, ShmCloseReason, ShmFile, ShmInfo, ShmSnapshot, ShmStats };

const PAGE_SIZE = 4096;

/** Upper bound for a single shared-memory export: one oversized create() must not OOM the host. */
const SHM_MAX_EXPORT_BYTES = 1024 * 1024 * 1024;

export interface ShmGuestBridge {
	/** Returns true when a live guest runtime with vsock exec is available. */
	isLive(): boolean;
	/** Read a file from `/dev/shm/<name>`. Should throw `ShmError` on ENOENT/EISDIR/etc. */
	readFile(name: string): Promise<Uint8Array>;
	/** Write (or create) `/dev/shm/<name>` with optional mode. */
	writeFile(name: string, data: Uint8Array, mode?: number, exclusive?: boolean): Promise<void>;
	/** Stat `/dev/shm/<name>` and return its size in bytes, or null if missing. */
	statFile(name: string): Promise<{ size: number; isDir: boolean } | null>;
}

interface ShmExportRecord {
	info: ShmInfo;
	name?: string;
	data: Uint8Array;
	handles: Set<ShmFileHandle>;
	released: boolean;
}

function validateShmName(name: string): void {
	if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
		throw new ShmError("EINVAL", `shm: invalid name ${JSON.stringify(name)}`);
	}
	if (name.length > 255) {
		throw new ShmError("ENAMETOOLONG", `shm: name too long (${name.length} > 255)`);
	}
}

function validateRange(size: number, offset: number, length: number): void {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || offset + length > size) {
		throw new ShmError("EINVAL", `shm: range [${offset}, ${offset + length}) outside export size ${size}`);
	}
}

function pagesFor(size: number): number {
	return size === 0 ? 0 : Math.ceil(size / PAGE_SIZE);
}

class ShmFileHandle implements ShmFile {
	readonly id: number;
	readonly name: string | undefined;
	readonly origin: "host" | "guest";
	readonly closed: Promise<ShmCloseReason>;
	private readonly host: ShmHost;
	private readonly record: ShmExportRecord;
	private resolveClosed!: (reason: ShmCloseReason) => void;
	private _closed = false;

	constructor(host: ShmHost, record: ShmExportRecord) {
		this.host = host;
		this.record = record;
		this.id = record.info.id;
		this.name = record.name;
		this.origin = record.info.guest ? "guest" : "host";
		this.closed = new Promise<ShmCloseReason>((resolve) => {
			this.resolveClosed = resolve;
		});
		record.handles.add(this);
		host.trackOpen(1);
	}

	get size(): number {
		return this.record.info.size;
	}

	get pages(): number {
		return this.record.info.pages;
	}

	get writable(): boolean {
		return this.record.info.writable;
	}

	get generation(): number {
		return this.record.info.generation;
	}

	get inPlace(): boolean {
		return !this._closed && !this.record.released && !this.host.isShutdown();
	}

	private ensureOpen(): void {
		if (this._closed || this.record.released) {
			throw new ShmError("EBADF", `shm: handle ${this.id} is closed`);
		}
		if (this.host.isShutdown()) {
			throw new ShmError("ECONNABORTED", "shm: kernel exited");
		}
	}

	_finish(reason: ShmCloseReason): void {
		if (this._closed) return;
		this._closed = true;
		this.record.handles.delete(this);
		this.host.trackOpen(-1);
		this.resolveClosed(reason);
	}

	readSync(offset = 0, length = this.record.info.size - offset, out?: Uint8Array): Uint8Array {
		this.ensureOpen();
		validateRange(this.record.info.size, offset, length);
		const src = this.record.data.subarray(offset, offset + length);
		this.host.trackRead(length, true);
		if (out) {
			if (out.byteLength < length) {
				throw new ShmError("EINVAL", `shm: output buffer too small (${out.byteLength} < ${length})`);
			}
			out.set(src);
			return out.subarray(0, length);
		}
		return src.slice();
	}

	async read(offset = 0, length = this.record.info.size - offset): Promise<Uint8Array> {
		return this.readSync(offset, length);
	}

	views(offset = 0, length = this.record.info.size - offset): Uint8Array[] {
		this.ensureOpen();
		validateRange(this.record.info.size, offset, length);
		this.host.trackRead(length, true);
		if (length === 0) return [];
		const out: Uint8Array[] = [];
		let pos = offset;
		const end = offset + length;
		while (pos < end) {
			const pageEnd = Math.min(end, (Math.floor(pos / PAGE_SIZE) + 1) * PAGE_SIZE);
			out.push(this.record.data.subarray(pos, pageEnd));
			pos = pageEnd;
		}
		return out;
	}

	async write(offset: number, data: Uint8Array): Promise<void> {
		this.ensureOpen();
		if (!this.record.info.writable) {
			throw new ShmError("EROFS", `shm: export ${this.id} is read-only`);
		}
		validateRange(this.record.info.size, offset, data.byteLength);
		this.record.data.set(data, offset);
		this.host.trackWrite(data.byteLength);
		if (this.record.name && this.host.bridge?.isLive()) {
			await this.host.bridge.writeFile(this.record.name, this.record.data, undefined, false);
		}
	}

	async refresh(opts?: { force?: boolean; timeout?: number }): Promise<boolean> {
		this.ensureOpen();
		if (!this.record.name || !this.host.bridge?.isLive()) {
			if (opts?.force) {
				this.record.info.generation += 1;
				return true;
			}
			return false;
		}
		const fresh = await this.host.bridge.readFile(this.record.name);
		const changed =
			opts?.force ||
			fresh.byteLength !== this.record.data.byteLength ||
			fresh.some((b, i) => b !== this.record.data[i]);
		if (changed) {
			this.record.data = new Uint8Array(fresh);
			this.record.info.size = this.record.data.byteLength;
			this.record.info.pages = pagesFor(this.record.info.size);
			this.record.info.generation += 1;
			return true;
		}
		return false;
	}

	async isStale(_opts?: { timeout?: number }): Promise<boolean> {
		this.ensureOpen();
		if (!this.record.name || !this.host.bridge?.isLive()) {
			return false;
		}
		const st = await this.host.bridge.statFile(this.record.name);
		if (!st || st.isDir) return true;
		return st.size !== this.record.info.size;
	}

	async close(): Promise<void> {
		if (this._closed) return;
		if (this.origin === "host") {
			this.host.releaseExport(this.record, this);
		} else {
			this._finish("closed");
		}
	}
}

export class ShmHost implements Shm {
	readonly inPlace = true;
	private nextId = 1;
	private closed = false;
	private readonly exportsById = new Map<number, ShmExportRecord>();
	private readonly exportsByName = new Map<string, ShmExportRecord>();
	/** In-flight named opens, so two concurrent open(name) calls share one export record. */
	private readonly openInFlight = new Map<string, Promise<ShmFile>>();
	private readonly _stats: ShmStats = {
		open: 0,
		reads: 0,
		bytesRead: 0,
		inPlaceReads: 0,
		writes: 0,
		bytesWritten: 0,
	};

	readonly bridge?: ShmGuestBridge;

	constructor(bridge?: ShmGuestBridge) {
		this.bridge = bridge;
	}

	get stats(): ShmStats {
		return { ...this._stats };
	}

	isShutdown(): boolean {
		return this.closed;
	}

	trackOpen(delta: number): void {
		this._stats.open = Math.max(0, this._stats.open + delta);
	}

	trackRead(bytes: number, inPlace: boolean): void {
		this._stats.reads += 1;
		this._stats.bytesRead += bytes;
		if (inPlace) this._stats.inPlaceReads += 1;
	}

	trackWrite(bytes: number): void {
		this._stats.writes += 1;
		this._stats.bytesWritten += bytes;
	}

	private ensureAlive(): void {
		if (this.closed) {
			throw new ShmError("ECONNABORTED", "shm: kernel exited");
		}
	}

	releaseExport(record: ShmExportRecord, initiator?: ShmFileHandle): void {
		record.released = true;
		this.exportsById.delete(record.info.id);
		if (record.name && this.exportsByName.get(record.name) === record) {
			this.exportsByName.delete(record.name);
		}
		for (const handle of [...record.handles]) {
			handle._finish(handle === initiator ? "closed" : "released");
		}
	}

	async open(name: string, _opts?: { timeout?: number }): Promise<ShmFile> {
		this.ensureAlive();
		validateShmName(name);
		const existing = this.exportsByName.get(name);
		if (existing && !existing.released) {
			return new ShmFileHandle(this, existing);
		}
		// Two concurrent opens of the same name must not create two divergent
		// export records (each with its own private copy of the bytes).
		const inflight = this.openInFlight.get(name);
		if (inflight) return inflight;
		const p = this.doOpen(name).finally(() => this.openInFlight.delete(name));
		this.openInFlight.set(name, p);
		return p;
	}

	private async doOpen(name: string): Promise<ShmFile> {
		if (!this.bridge?.isLive()) {
			throw new ShmError("ENOENT", `shm: /dev/shm/${name}: ENOENT`);
		}
		const data = await this.bridge.readFile(name);
		const id = this.nextId++;
		const record: ShmExportRecord = {
			info: {
				id,
				size: data.byteLength,
				pages: pagesFor(data.byteLength),
				writable: true,
				guest: false,
				generation: 1,
			},
			name,
			data: new Uint8Array(data),
			handles: new Set(),
			released: false,
		};
		this.exportsById.set(id, record);
		this.exportsByName.set(name, record);
		return new ShmFileHandle(this, record);
	}

	async create(name: string, size: number, opts?: { mode?: number; timeout?: number }): Promise<ShmFile> {
		this.ensureAlive();
		validateShmName(name);
		if (!Number.isSafeInteger(size) || size < 0) {
			throw new ShmError("EINVAL", `shm: invalid size ${size}`);
		}
		if (size > SHM_MAX_EXPORT_BYTES) {
			throw new ShmError("ENOMEM", `shm: size ${size} exceeds the ${SHM_MAX_EXPORT_BYTES}-byte export limit`);
		}
		if (this.exportsByName.has(name)) {
			throw new ShmError("EEXIST", `shm: /dev/shm/${name}: EEXIST`);
		}
		const data = new Uint8Array(size);
		if (this.bridge?.isLive()) {
			await this.bridge.writeFile(name, data, opts?.mode ?? 0o600, true);
		}
		const id = this.nextId++;
		const record: ShmExportRecord = {
			info: {
				id,
				size,
				pages: pagesFor(size),
				writable: true,
				guest: false,
				generation: 1,
			},
			name,
			data,
			handles: new Set(),
			released: false,
		};
		this.exportsById.set(id, record);
		this.exportsByName.set(name, record);
		return new ShmFileHandle(this, record);
	}

	/** Register a guest-exported region (e.g. from unit tests or future guest ioctl bridge). */
	registerGuestExport(data: Uint8Array, writable = true): number {
		this.ensureAlive();
		const id = this.nextId++;
		const record: ShmExportRecord = {
			info: {
				id,
				size: data.byteLength,
				pages: pagesFor(data.byteLength),
				writable,
				guest: true,
				generation: 1,
			},
			data: new Uint8Array(data),
			handles: new Set(),
			released: false,
		};
		this.exportsById.set(id, record);
		return id;
	}

	async openId(id: number): Promise<ShmFile> {
		this.ensureAlive();
		const record = this.exportsById.get(id);
		if (!record || record.released) {
			throw new ShmError("ENOENT", `shm: export ${id}: ENOENT`);
		}
		return new ShmFileHandle(this, record);
	}

	snapshot(): ShmSnapshot {
		return {
			exports: [...this.exportsById.values()].map((r) => ({
				info: { ...r.info },
				runOff: [],
				runAddr: [],
				runLen: [],
			})),
			nextTag: this.nextId,
		};
	}

	restore(snap: ShmSnapshot): void {
		if (Number.isInteger(snap.nextTag) && snap.nextTag > this.nextId) {
			this.nextId = snap.nextTag;
		}
	}

	shutdown(): void {
		if (this.closed) return;
		this.closed = true;
		for (const record of [...this.exportsById.values()]) {
			record.released = true;
			for (const handle of [...record.handles]) {
				handle._finish("exit");
			}
		}
		this.exportsById.clear();
		this.exportsByName.clear();
	}
}
