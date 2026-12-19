import { TTY_PORT, VA_PORT, VK_PORT } from "@wasys-dev/unkernel/core/internals";
import type { Pty, SpawnOptions, Subprocess } from "./types.ts";

export const VSOCK_HOST_CID = 2;
export const VSOCK_GUEST_CID = 3;
export { TTY_PORT, VK_PORT, VA_PORT };

export interface VsockConnection {
	readonly peerCid: number;
	readonly port: number;
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array>;
	readonly closed: Promise<"closed" | "reset">;
	write(data: Uint8Array): void;
	close(): void;
	reset(): void;
	onData(cb: (data: Uint8Array) => void): () => void;
	onClose(cb: () => void): () => void;
}

export interface VsockListener {
	readonly port: number;
	close(): void;
}

export interface Vsock {
	connect(port: number): Promise<VsockConnection>;
	listen(port: number, handler: (conn: VsockConnection) => void): VsockListener;
}

export interface RuntimeVsockConnection {
	read(): Promise<Uint8Array>;
	write(data: Uint8Array): Promise<void>;
	shutdownSend?(): Promise<void> | void;
	reset?(): void;
	close(): void;
}

export interface RuntimeVsockListener {
	accept(): Promise<RuntimeVsockConnection | null>;
	close(): void;
}

export interface RuntimeVsockDevice {
	connect(port: number, opts?: { timeoutMs?: number }): Promise<RuntimeVsockConnection>;
	listen(port: number): RuntimeVsockListener;
	close?(): void;
}

export interface VsockStats {
	activeConnections: number;
	totalConnections: number;
	bytesTx: number;
	bytesRx: number;
}

class DuplexEndpoint implements VsockConnection {
	readonly peerCid: number;
	readonly port: number;
	readonly closed: Promise<"closed" | "reset">;
	peer?: DuplexEndpoint;
	private isClosed = false;
	private readEnded = false;
	private sendEnded = false;
	private resolveClosed!: (reason: "closed" | "reset") => void;
	private readonly dataListeners = new Set<(data: Uint8Array) => void>();
	private readonly closeListeners = new Set<() => void>();
	private readonly eofListeners = new Set<() => void>();
	private readonly onBytes: (n: number, isTx: boolean) => void;
	private readonly onClosed: () => void;
	private readonly isHostSide: boolean;

	constructor(
		peerCid: number,
		port: number,
		isHostSide: boolean,
		onBytes: (n: number, isTx: boolean) => void,
		onClosed: () => void,
	) {
		this.peerCid = peerCid;
		this.port = port;
		this.isHostSide = isHostSide;
		this.onBytes = onBytes;
		this.onClosed = onClosed;
		this.closed = new Promise<"closed" | "reset">((resolve) => {
			this.resolveClosed = resolve;
		});
	}

	write(data: Uint8Array): void {
		if (this.isClosed || this.sendEnded || !this.peer || this.peer.isClosed) return;
		const copy = new Uint8Array(data);
		this.onBytes(copy.byteLength, this.isHostSide);
		this.peer.deliver(copy);
	}

	deliver(data: Uint8Array): void {
		if (this.isClosed || this.readEnded) return;
		for (const cb of this.dataListeners) cb(data);
	}

	endRead(): void {
		if (this.readEnded) return;
		this.readEnded = true;
		for (const cb of this.eofListeners) cb();
	}

	close(reason: "closed" | "reset" = "closed"): void {
		if (this.isClosed) return;
		this.isClosed = true;
		this.readEnded = true;
		this.sendEnded = true;
		this.resolveClosed(reason);
		for (const cb of this.eofListeners) cb();
		for (const cb of this.closeListeners) cb();
		this.onClosed();
		if (this.peer && !this.peer.isClosed) {
			this.peer.close(reason);
		}
	}

	reset(): void {
		this.close("reset");
	}

	onData(cb: (data: Uint8Array) => void): () => void {
		this.dataListeners.add(cb);
		return () => this.dataListeners.delete(cb);
	}

	onClose(cb: () => void): () => void {
		this.closeListeners.add(cb);
		return () => this.closeListeners.delete(cb);
	}

	private _readable?: ReadableStream<Uint8Array>;
	private _writable?: WritableStream<Uint8Array>;

	get readable(): ReadableStream<Uint8Array> {
		if (!this._readable) {
			let unsubData: (() => void) | undefined;
			const onEof = () => {
				unsubData?.();
				this.eofListeners.delete(onEof);
				try {
					controllerRef?.close();
				} catch {
					// already closed
				}
			};
			let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
			this._readable = new ReadableStream<Uint8Array>({
				start: (controller) => {
					controllerRef = controller;
					if (this.isClosed || this.readEnded) {
						controller.close();
						return;
					}
					unsubData = this.onData((chunk) => {
						try {
							controller.enqueue(chunk);
						} catch {
							// stream closed
						}
					});
					this.eofListeners.add(onEof);
				},
				cancel: () => {
					unsubData?.();
					this.eofListeners.delete(onEof);
					this.close("closed");
				},
			});
		}
		return this._readable;
	}

	get writable(): WritableStream<Uint8Array> {
		if (!this._writable) {
			this._writable = new WritableStream<Uint8Array>({
				write: (chunk) => {
					this.write(chunk);
				},
				close: () => {
					this.sendEnded = true;
					this.peer?.endRead();
				},
				abort: () => {
					this.close("reset");
				},
			});
		}
		return this._writable;
	}
}

export class VsockHost implements Vsock {
	readonly guestCid = 3;
	private readonly listeners = new Map<number, Set<(conn: VsockConnection) => void>>();
	private runtimeDevice?: RuntimeVsockDevice;
	private activeConnections = 0;
	private totalConnections = 0;
	private bytesTx = 0;
	private bytesRx = 0;
	private closed = false;

	markClosed(): void {
		this.closed = true;
	}

	attachDevice(dev: RuntimeVsockDevice): void {
		this.runtimeDevice = dev;
	}

	private wrapRuntimeConnection(port: number, raw: RuntimeVsockConnection): VsockConnection {
		this.totalConnections++;
		this.activeConnections++;
		let isClosed = false;
		let resolveClosed!: (reason: "closed" | "reset") => void;
		const closedPromise = new Promise<"closed" | "reset">((resolve) => {
			resolveClosed = resolve;
		});
		const dataListeners = new Set<(data: Uint8Array) => void>();
		const closeListeners = new Set<() => void>();
		const pendingChunks: Uint8Array[] = [];
		let writeQueue: Promise<void> = Promise.resolve();
		let closeRequested = false;
		let sendClosed = false;
		const finishClose = (reason: "closed" | "reset" = "closed") => {
			if (isClosed) return;
			isClosed = true;
			resolveClosed(reason);
			this.activeConnections = Math.max(0, this.activeConnections - 1);
			for (const cb of closeListeners) cb();
			try {
				if (reason === "reset" && raw.reset) raw.reset();
				else raw.close();
			} catch {
				// ignore
			}
		};
		const closeGracefully = () => {
			if (isClosed || closeRequested) return;
			closeRequested = true;
			void writeQueue.finally(() => finishClose("closed"));
		};

		void (async () => {
			let readFailed = false;
			try {
				while (!isClosed) {
					const chunk = await raw.read();
					if (!chunk || chunk.byteLength === 0) break;
					this.bytesRx += chunk.byteLength;
					if (dataListeners.size === 0) {
						pendingChunks.push(chunk);
					} else {
						for (const cb of dataListeners) cb(chunk);
					}
				}
			} catch {
				readFailed = true;
			} finally {
				finishClose(readFailed ? "reset" : "closed");
			}
		})();

		let readableCache: ReadableStream<Uint8Array> | undefined;
		let writableCache: WritableStream<Uint8Array> | undefined;
		const onData = (cb: (data: Uint8Array) => void): (() => void) => {
			dataListeners.add(cb);
			if (pendingChunks.length > 0) {
				const buffered = pendingChunks.splice(0, pendingChunks.length);
				for (const chunk of buffered) cb(chunk);
			}
			return () => dataListeners.delete(cb);
		};
		const onClose = (cb: () => void): (() => void) => {
			closeListeners.add(cb);
			return () => closeListeners.delete(cb);
		};
		const write = (data: Uint8Array): void => {
			if (isClosed || closeRequested || sendClosed) return;
			const copy = new Uint8Array(data);
			this.bytesTx += copy.byteLength;
			writeQueue = writeQueue.then(() => raw.write(copy)).catch(() => {});
		};
		const vsockHost = this;

		return {
			peerCid: VSOCK_GUEST_CID,
			port,
			closed: closedPromise,
			get readable() {
				if (!readableCache) {
					let unsubData: (() => void) | undefined;
					let unsubClose: (() => void) | undefined;
					readableCache = new ReadableStream<Uint8Array>({
						start(controller) {
							unsubData = onData((chunk) => {
								try {
									controller.enqueue(chunk);
								} catch {
									// stream closed
								}
							});
							if (isClosed) {
								unsubData?.();
								try {
									controller.close();
								} catch {
									// already closed
								}
								return;
							}
							unsubClose = onClose(() => {
								unsubData?.();
								try {
									controller.close();
								} catch {
									// already closed
								}
							});
						},
						cancel() {
							unsubData?.();
							unsubClose?.();
							finishClose("closed");
						},
					});
				}
				return readableCache;
			},
			get writable() {
				if (!writableCache) {
					writableCache = new WritableStream<Uint8Array>({
						write(chunk) {
							if (isClosed || closeRequested || sendClosed) {
								return Promise.reject(new Error("vsock send side is closed"));
							}
							const copy = new Uint8Array(chunk);
							vsockHost.bytesTx += copy.byteLength;
							const p = writeQueue.then(() => raw.write(copy));
							writeQueue = p.catch(() => {});
							return p;
						},
						close() {
							if (sendClosed) return Promise.resolve();
							sendClosed = true;
							const p = writeQueue.then(() => raw.shutdownSend?.());
							writeQueue = p.catch(() => {});
							return p;
						},
						abort() {
							finishClose("reset");
						},
					});
				}
				return writableCache;
			},
			write,
			close: closeGracefully,
			reset: () => finishClose("reset"),
			onData,
			onClose,
		};
	}

	stats(): VsockStats {
		return {
			activeConnections: this.activeConnections,
			totalConnections: this.totalConnections,
			bytesTx: this.bytesTx,
			bytesRx: this.bytesRx,
		};
	}

	private createPair(port: number): [DuplexEndpoint, DuplexEndpoint] {
		this.totalConnections++;
		this.activeConnections++;
		let decremented = false;
		const markClosed = () => {
			if (!decremented) {
				decremented = true;
				this.activeConnections = Math.max(0, this.activeConnections - 1);
			}
		};
		const trackBytes = (n: number, isHostSide: boolean) => {
			if (isHostSide) this.bytesTx += n;
			else this.bytesRx += n;
		};
		const hostEnd = new DuplexEndpoint(VSOCK_GUEST_CID, port, true, trackBytes, markClosed);
		const guestEnd = new DuplexEndpoint(VSOCK_HOST_CID, port, false, trackBytes, markClosed);
		hostEnd.peer = guestEnd;
		guestEnd.peer = hostEnd;
		return [hostEnd, guestEnd];
	}

	async connect(port: number): Promise<VsockConnection> {
		if (this.runtimeDevice) {
			try {
				const raw = await this.runtimeDevice.connect(port);
				return this.wrapRuntimeConnection(port, raw);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const retryablePattern = this.closed
					? /reset|refused|ECONNREFUSED/i
					: /reset|refused|ECONNREFUSED|closed while connecting/i;
				if (retryablePattern.test(msg)) {
					throw Object.assign(new Error(`ECONNREFUSED: ${msg}`), { code: "ECONNREFUSED", cause: err });
				}
				throw err;
			}
		}
		const handlers = this.listeners.get(port);
		if (!handlers || handlers.size === 0) {
			throw new Error(`ECONNREFUSED: no vsock listener on port ${port}`);
		}
		const [hostEnd, guestEnd] = this.createPair(port);
		for (const handler of handlers) {
			handler(guestEnd);
		}
		return hostEnd;
	}

	/** Open a guest-initiated connection to a host-side listener on `port`. */
	async acceptFromGuest(port: number): Promise<VsockConnection> {
		const handlers = this.listeners.get(port);
		if (!handlers || handlers.size === 0) {
			throw new Error(`ECONNREFUSED: no host vsock listener on port ${port}`);
		}
		const [hostEnd, guestEnd] = this.createPair(port);
		for (const handler of handlers) {
			handler(hostEnd);
		}
		return guestEnd;
	}

	listen(port: number, handler?: (conn: VsockConnection) => void): VsockListener {
		const cb = handler ?? (() => {});
		let set = this.listeners.get(port);
		if (!set) {
			set = new Set();
			this.listeners.set(port, set);
		}
		set.add(cb);
		let rtListener: RuntimeVsockListener | undefined;
		let stopped = false;
		if (this.runtimeDevice) {
			rtListener = this.runtimeDevice.listen(port);
			void (async () => {
				try {
					while (!stopped && rtListener) {
						const raw = await rtListener.accept();
						if (!raw || stopped) break;
						cb(this.wrapRuntimeConnection(port, raw));
					}
				} catch {
					// listener closed
				}
			})();
		}
		const close = () => {
			stopped = true;
			set?.delete(cb);
			if (set && set.size === 0) {
				this.listeners.delete(port);
			}
			try {
				rtListener?.close();
			} catch {
				// ignore
			}
		};
		return {
			port,
			close,
		};
	}
}

export async function spawnPty(
	vsock: Vsock,
	_file = "/bin/sh",
	_args: readonly string[] = [],
	_opts: SpawnOptions = {},
): Promise<Pty> {
	const conn = await vsock.connect(TTY_PORT);
	let resolveExit!: (code: number) => void;
	const exited = new Promise<number>((resolve) => {
		resolveExit = resolve;
	});
	conn.onClose(() => resolveExit(0));
	return {
		exited,
		write: (data: string | Uint8Array) => {
			conn.write(typeof data === "string" ? new TextEncoder().encode(data) : data);
		},
		resize: (_cols: number, _rows: number) => {},
		kill: () => {
			conn.close();
		},
		onData: (cb: (data: Uint8Array) => void) => conn.onData(cb),
	};
}

export async function execSubprocess(
	vsock: Vsock,
	_file: string,
	_args: readonly string[] = [],
	_opts: SpawnOptions = {},
): Promise<Subprocess> {
	const conn = await vsock.connect(TTY_PORT);
	let resolveExit!: (code: number) => void;
	const exited = new Promise<number>((resolve) => {
		resolveExit = resolve;
	});
	conn.onClose(() => resolveExit(0));
	return {
		exited,
		write: (data: string | Uint8Array) => {
			conn.write(typeof data === "string" ? new TextEncoder().encode(data) : data);
		},
		closeStdin: () => conn.close(),
		kill: () => conn.close(),
		onStdout: (cb: (data: Uint8Array) => void) => conn.onData(cb),
		onStderr: () => () => {},
	};
}
