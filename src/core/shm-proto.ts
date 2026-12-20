import { TTY_PORT, VsockError, type Vsock, type VsockConnection } from "./vsock.ts";
import { ShmError } from "./shm.ts";

export const CMD_SHM_READ = 0x40;
export const CMD_SHM_WRITE = 0x41;
export const CMD_SHM_STAT = 0x42;
export const CMD_SHM_UNLINK = 0x43;

const TTY_ERROR_FRAME = 5;
const SHM_NAME_MAX_BYTES = 200;
const SHM_FLAG_EXCL = 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Thrown when the guest initramfs does not understand binary `CMD_SHM_*` frames. */
export class ShmProtoUnsupportedError extends Error {
	constructor(message = "guest wasys-agent does not support binary CMD_SHM_* frames") {
		super(message);
		this.name = "ShmProtoUnsupportedError";
	}
}

export function errnoToShmError(errno: number, op: string, name: string): ShmError {
	const path = `/dev/shm/${name}`;
	switch (errno) {
		case -2:
			return new ShmError("ENOENT", `shm: ${op} ${path}: ENOENT`);
		case -17:
			return new ShmError("EEXIST", `shm: ${op} ${path}: EEXIST`);
		case -21:
			return new ShmError("EISDIR", `shm: ${op} ${path}: EISDIR`);
		case -22:
			return new ShmError("EINVAL", `shm: ${op} ${path}: EINVAL`);
		case -12:
			return new ShmError("ENOMEM", `shm: ${op} ${path}: ENOMEM`);
		default:
			return new ShmError("EIO", `shm: ${op} ${path} failed (errno=${errno})`);
	}
}

function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
	if (payload.byteLength > 0xffff) {
		throw new ShmError("EINVAL", `shm: frame payload too large (${payload.byteLength} > 65535)`);
	}
	const out = new Uint8Array(4 + payload.byteLength);
	out[0] = type & 0xff;
	out[1] = 0;
	out[2] = payload.byteLength & 0xff;
	out[3] = (payload.byteLength >>> 8) & 0xff;
	out.set(payload, 4);
	return out;
}

function encodeShmName(name: string): Uint8Array {
	const bytes = textEncoder.encode(name);
	if (bytes.byteLength < 1 || bytes.byteLength > SHM_NAME_MAX_BYTES || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
		throw new ShmError("EINVAL", `shm: invalid name ${JSON.stringify(name)}`);
	}
	return bytes;
}

class ConnReader {
	private chunks: Uint8Array[] = [];
	private buffered = 0;
	private closed = false;
	private waiter: (() => void) | null = null;
	private readonly offData: () => void;
	private readonly offClose: () => void;

	constructor(conn: VsockConnection) {
		this.offData = conn.onData((chunk) => {
			if (chunk.byteLength === 0) return;
			this.chunks.push(chunk);
			this.buffered += chunk.byteLength;
			const w = this.waiter;
			this.waiter = null;
			w?.();
		});
		this.offClose = conn.onClose(() => {
			this.closed = true;
			const w = this.waiter;
			this.waiter = null;
			w?.();
		});
	}

	async readExact(n: number): Promise<Uint8Array> {
		while (this.buffered < n) {
			if (this.closed) {
				throw new ShmProtoUnsupportedError(`unexpected EOF waiting for ${n} bytes (got ${this.buffered})`);
			}
			await new Promise<void>((resolve) => {
				this.waiter = resolve;
			});
		}
		const out = new Uint8Array(n);
		let off = 0;
		while (off < n) {
			const head = this.chunks[0]!;
			const take = Math.min(head.byteLength, n - off);
			out.set(head.subarray(0, take), off);
			off += take;
			this.buffered -= take;
			if (take === head.byteLength) {
				this.chunks.shift();
			} else {
				this.chunks[0] = head.subarray(take);
			}
		}
		return out;
	}

	async readRemainingText(): Promise<string> {
		if (this.buffered === 0) return "";
		const buf = await this.readExact(this.buffered);
		return textDecoder.decode(buf);
	}

	dispose(): void {
		this.offData();
		this.offClose();
	}
}

async function readBinaryResponseHeader(reader: ConnReader, expectedOp: number): Promise<Uint8Array> {
	const first4 = await reader.readExact(4);
	// Old wasys-agent responds with a standard 4B TTY_ERROR frame [5, 0, len_lo, len_hi]
	// carrying "expected OPEN frame" when it receives an unknown command opcode.
	if (first4[0] === TTY_ERROR_FRAME && first4[1] === 0 && expectedOp !== TTY_ERROR_FRAME) {
		const msgLen = first4[2]! | (first4[3]! << 8);
		let msg = "";
		if (msgLen > 0) {
			try {
				msg = textDecoder.decode(await reader.readExact(Math.min(msgLen, 256)));
			} catch {
				msg = await reader.readRemainingText();
			}
		}
		throw new ShmProtoUnsupportedError(msg || "legacy wasys-agent rejected CMD_SHM frame");
	}
	return first4;
}

function readI32LE(b: Uint8Array, off = 0): number {
	return (b[off]! | (b[off + 1]! << 8) | (b[off + 2]! << 16) | (b[off + 3]! << 24)) | 0;
}

function readU64LEAsSafeNumber(b: Uint8Array, off = 0): number {
	const dv = new DataView(b.buffer, b.byteOffset + off, 8);
	const val = dv.getBigUint64(0, true);
	if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new ShmError("ENOMEM", `shm: file size ${val} exceeds MAX_SAFE_INTEGER`);
	}
	return Number(val);
}

const SHM_CONNECT_RETRY_MS = 25;
const SHM_CONNECT_TIMEOUT_MS = 10_000;

export interface ShmProtoOptions {
	retryConnect?: boolean;
}

async function connectShmPort(vsock: Vsock, retryConnect: boolean): Promise<VsockConnection> {
	if (!retryConnect) {
		return await vsock.connect(TTY_PORT);
	}
	const deadline = Date.now() + SHM_CONNECT_TIMEOUT_MS;
	for (;;) {
		try {
			return await vsock.connect(TTY_PORT);
		} catch (err) {
			const isRefused = err instanceof VsockError && err.code === "ECONNREFUSED";
			if (!isRefused || Date.now() >= deadline) {
				throw err;
			}
			await new Promise((r) => setTimeout(r, SHM_CONNECT_RETRY_MS));
		}
	}
}

export async function shmProtoRead(vsock: Vsock, name: string, opts?: ShmProtoOptions): Promise<Uint8Array> {
	const nameBytes = encodeShmName(name);
	const conn = await connectShmPort(vsock, Boolean(opts?.retryConnect));
	const reader = new ConnReader(conn);
	try {
		conn.write(encodeFrame(CMD_SHM_READ, nameBytes));
		const stBuf = await readBinaryResponseHeader(reader, CMD_SHM_READ);
		const status = readI32LE(stBuf);
		if (status !== 0) {
			throw errnoToShmError(status, "read", name);
		}
		const sizeBuf = await reader.readExact(8);
		const size = readU64LEAsSafeNumber(sizeBuf);
		if (size === 0) return new Uint8Array(0);
		return await reader.readExact(size);
	} finally {
		reader.dispose();
		conn.close();
	}
}

export async function shmProtoWrite(
	vsock: Vsock,
	name: string,
	data: Uint8Array,
	mode?: number,
	exclusive?: boolean,
	opts?: ShmProtoOptions,
): Promise<void> {
	const nameBytes = encodeShmName(name);
	const payload = new Uint8Array(8 + nameBytes.byteLength);
	const dv = new DataView(payload.buffer);
	dv.setUint16(0, (mode ?? 0) & 0xffff, true);
	dv.setUint16(2, exclusive ? SHM_FLAG_EXCL : 0, true);
	dv.setUint32(4, data.byteLength >>> 0, true);
	payload.set(nameBytes, 8);

	const conn = await connectShmPort(vsock, Boolean(opts?.retryConnect));
	const reader = new ConnReader(conn);
	try {
		conn.write(encodeFrame(CMD_SHM_WRITE, payload));
		if (data.byteLength > 0) {
			conn.write(data);
		}
		const stBuf = await readBinaryResponseHeader(reader, CMD_SHM_WRITE);
		const status = readI32LE(stBuf);
		if (status !== 0) {
			throw errnoToShmError(status, "write", name);
		}
	} finally {
		reader.dispose();
		conn.close();
	}
}

export async function shmProtoStat(
	vsock: Vsock,
	name: string,
	opts?: ShmProtoOptions,
): Promise<{ size: number; isDir: boolean } | null> {
	const nameBytes = encodeShmName(name);
	const conn = await connectShmPort(vsock, Boolean(opts?.retryConnect));
	const reader = new ConnReader(conn);
	try {
		conn.write(encodeFrame(CMD_SHM_STAT, nameBytes));
		const stBuf = await readBinaryResponseHeader(reader, CMD_SHM_STAT);
		const status = readI32LE(stBuf);
		if (status === -2) return null;
		if (status !== 0) {
			throw errnoToShmError(status, "stat", name);
		}
		const rest = await reader.readExact(9);
		const size = readU64LEAsSafeNumber(rest, 0);
		const isDir = rest[8] !== 0;
		return { size, isDir };
	} finally {
		reader.dispose();
		conn.close();
	}
}

export async function shmProtoUnlink(vsock: Vsock, name: string, opts?: ShmProtoOptions): Promise<void> {
	const nameBytes = encodeShmName(name);
	const conn = await connectShmPort(vsock, Boolean(opts?.retryConnect));
	const reader = new ConnReader(conn);
	try {
		conn.write(encodeFrame(CMD_SHM_UNLINK, nameBytes));
		const stBuf = await readBinaryResponseHeader(reader, CMD_SHM_UNLINK);
		const status = readI32LE(stBuf);
		if (status !== 0) {
			throw errnoToShmError(status, "unlink", name);
		}
	} finally {
		reader.dispose();
		conn.close();
	}
}
