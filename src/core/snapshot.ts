import type { OverlayStore } from "./disk.ts";
import type { DistroArch } from "./types.ts";

const SNAPSHOT_MAGIC = new Uint8Array([0x57, 0x53, 0x4e, 0x50]); // "WSNP"
const SNAPSHOT_VERSION = 1;

export interface SnapshotChunkEntry {
	index: number;
	data: Uint8Array;
}

export interface VmSnapshot {
	version: 1;
	createdAt: string;
	arch: DistroArch;
	memoryMiB: number;
	cmdline: string;
	overlayChunks: SnapshotChunkEntry[];
	fsFiles?: Record<string, Uint8Array>;
	metadata?: Record<string, unknown>;
}

export interface CreateSnapshotOptions {
	arch?: DistroArch;
	memoryMiB?: number;
	cmdline?: string;
	overlay?: OverlayStore;
	fsFiles?: Record<string, Uint8Array>;
	metadata?: Record<string, unknown>;
}

interface SerializedHeader {
	version: 1;
	createdAt: string;
	arch: DistroArch;
	memoryMiB: number;
	cmdline: string;
	chunks: Array<{ index: number; byteLength: number }>;
	files: Array<{ path: string; byteLength: number }>;
	metadata?: Record<string, unknown>;
}

export async function createSnapshot(opts: CreateSnapshotOptions = {}): Promise<VmSnapshot> {
	const overlayChunks: SnapshotChunkEntry[] = [];
	if (opts.overlay) {
		const indices = opts.overlay.listChunks ? await opts.overlay.listChunks() : [];
		for (const index of indices) {
			const data = await opts.overlay.getChunk(index);
			if (data) {
				overlayChunks.push({ index, data: new Uint8Array(data) });
			}
		}
	}
	const fsFiles: Record<string, Uint8Array> | undefined = opts.fsFiles
		? Object.fromEntries(Object.entries(opts.fsFiles).map(([k, v]) => [k, new Uint8Array(v)]))
		: undefined;

	return {
		version: SNAPSHOT_VERSION,
		createdAt: new Date().toISOString(),
		arch: opts.arch ?? "x86_64",
		memoryMiB: opts.memoryMiB ?? 256,
		cmdline: opts.cmdline ?? "",
		overlayChunks,
		...(fsFiles ? { fsFiles } : {}),
		...(opts.metadata ? { metadata: { ...opts.metadata } } : {}),
	};
}

export function serializeSnapshot(snapshot: VmSnapshot): Uint8Array {
	const fileEntries = Object.entries(snapshot.fsFiles ?? {});
	const header: SerializedHeader = {
		version: SNAPSHOT_VERSION,
		createdAt: snapshot.createdAt,
		arch: snapshot.arch,
		memoryMiB: snapshot.memoryMiB,
		cmdline: snapshot.cmdline,
		chunks: snapshot.overlayChunks.map((c) => ({ index: c.index, byteLength: c.data.byteLength })),
		files: fileEntries.map(([path, data]) => ({ path, byteLength: data.byteLength })),
		...(snapshot.metadata ? { metadata: snapshot.metadata } : {}),
	};
	const headerBytes = new TextEncoder().encode(JSON.stringify(header));
	let payloadBytes = 0;
	for (const c of snapshot.overlayChunks) payloadBytes += c.data.byteLength;
	for (const [, data] of fileEntries) payloadBytes += data.byteLength;

	const out = new Uint8Array(12 + headerBytes.byteLength + payloadBytes);
	const dv = new DataView(out.buffer);
	out.set(SNAPSHOT_MAGIC, 0);
	dv.setUint32(4, SNAPSHOT_VERSION, true);
	dv.setUint32(8, headerBytes.byteLength, true);
	out.set(headerBytes, 12);

	let offset = 12 + headerBytes.byteLength;
	for (const c of snapshot.overlayChunks) {
		out.set(c.data, offset);
		offset += c.data.byteLength;
	}
	for (const [, data] of fileEntries) {
		out.set(data, offset);
		offset += data.byteLength;
	}
	return out;
}

export function deserializeSnapshot(bytes: Uint8Array): VmSnapshot {
	if (bytes.byteLength < 12) {
		throw new Error("Invalid snapshot: truncated header");
	}
	for (let i = 0; i < 4; i++) {
		if (bytes[i] !== SNAPSHOT_MAGIC[i]) {
			throw new Error("Invalid snapshot: bad magic");
		}
	}
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = dv.getUint32(4, true);
	if (version !== SNAPSHOT_VERSION) {
		throw new Error(`Unsupported snapshot version: ${version}`);
	}
	const headerLen = dv.getUint32(8, true);
	if (12 + headerLen > bytes.byteLength) {
		throw new Error("Invalid snapshot: header exceeds buffer");
	}
	let header: SerializedHeader;
	try {
		header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLen))) as SerializedHeader;
	} catch (err) {
		throw new Error("Invalid snapshot: corrupt header JSON", { cause: err });
	}
	if (!header || typeof header !== "object" || Array.isArray(header) || !Array.isArray(header.chunks) || !Array.isArray(header.files)) {
		throw new Error("Invalid snapshot: header missing chunk/file tables");
	}
	let offset = 12 + headerLen;

	const overlayChunks: SnapshotChunkEntry[] = [];
	for (const entry of header.chunks) {
		if (
			!entry || typeof entry !== "object" ||
			!Number.isSafeInteger(entry.index) || entry.index < 0 ||
			!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0
		) {
			throw new Error("Invalid snapshot: corrupt chunk table entry");
		}
		if (offset + entry.byteLength > bytes.byteLength) {
			throw new Error("Invalid snapshot: chunk payload truncated");
		}
		overlayChunks.push({
			index: entry.index,
			data: new Uint8Array(bytes.subarray(offset, offset + entry.byteLength)),
		});
		offset += entry.byteLength;
	}

	let fsFiles: Record<string, Uint8Array> | undefined;
	if (header.files.length > 0) {
		// Null-prototype object: a snapshot file named "__proto__" (or
		// "constructor"/"toString") must become a plain own property holding the
		// file bytes, never a prototype mutation.
		fsFiles = Object.create(null) as Record<string, Uint8Array>;
		for (const entry of header.files) {
			if (
				!entry || typeof entry !== "object" ||
				typeof entry.path !== "string" ||
				!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0
			) {
				throw new Error("Invalid snapshot: corrupt file table entry");
			}
			if (offset + entry.byteLength > bytes.byteLength) {
				throw new Error("Invalid snapshot: file payload truncated");
			}
			fsFiles[entry.path] = new Uint8Array(bytes.subarray(offset, offset + entry.byteLength));
			offset += entry.byteLength;
		}
	}

	return {
		version: SNAPSHOT_VERSION,
		createdAt: header.createdAt,
		arch: header.arch,
		memoryMiB: header.memoryMiB,
		cmdline: header.cmdline,
		overlayChunks,
		...(fsFiles ? { fsFiles } : {}),
		...(header.metadata ? { metadata: header.metadata } : {}),
	};
}

export async function restoreSnapshot(snapshot: VmSnapshot, targetOverlay: OverlayStore): Promise<void> {
	await targetOverlay.clear();
	for (const chunk of snapshot.overlayChunks) {
		await targetOverlay.setChunk(chunk.index, new Uint8Array(chunk.data));
	}
}
