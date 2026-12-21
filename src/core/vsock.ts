import { TTY_PORT, VA_PORT, VK_PORT, VsockError } from "@wasys-dev/unkernel/core/internals";
import type { Pty, SpawnOptions, Subprocess } from "./types.ts";

export const VSOCK_HOST_CID = 2;
export const VSOCK_GUEST_CID = 3;
export { TTY_PORT, VK_PORT, VA_PORT, VsockError };

export interface VsockConnection {
	readonly peerCid: number;
	readonly port: number;
	readonly localPort: number;
	readonly remotePort: number;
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
	accept(): Promise<VsockConnection | null>;
	close(): void;
	[Symbol.asyncIterator](): AsyncIterator<VsockConnection>;
}

export interface Vsock {
	connect(port: number): Promise<VsockConnection>;
	listen(port: number, handler?: (conn: VsockConnection) => void): VsockListener;
}

export interface RuntimeVsockConnection {
	readonly localPort?: number;
	readonly remotePort?: number;
	readonly closed?: Promise<void>;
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
	open: number;
	accepted: number;
	connected: number;
	refused: number;
	resets: number;
	bytesIn: number;
	bytesOut: number;
}

class DuplexEndpoint implements VsockConnection {
	readonly peerCid: number;
	readonly port: number;
	readonly localPort: number;
	readonly remotePort: number;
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
	private readonly onClosed: (reason: "closed" | "reset") => void;
	private readonly isHostSide: boolean;

	constructor(
		peerCid: number,
		port: number,
		localPort: number,
		remotePort: number,
		isHostSide: boolean,
		onBytes: (n: number, isTx: boolean) => void,
		onClosed: (reason: "closed" | "reset") => void,
	) {
		this.peerCid = peerCid;
		this.port = port;
		this.localPort = localPort;
		this.remotePort = remotePort;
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
		this.onClosed(reason);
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
	private readonly activeListenerPorts = new Set<number>();
	private readonly listenerCloses = new Map<number, Set<() => void>>();
	private readonly knockListeners = new Map<number, Set<() => void>>();
	private readonly pendingRuntimeBinds = new Map<number, () => void>();
	private runtimeDevice?: RuntimeVsockDevice;
	private activeConnections = 0;
	private totalConnections = 0;
	private acceptedCount = 0;
	private connectedCount = 0;
	private refusedCount = 0;
	private resetsCount = 0;
	private ephemeralSeq = 0;
	private bytesTx = 0;
	private bytesRx = 0;
	private closed = false;

	markClosed(): void {
		if (this.closed) return;
		this.closed = true;
		// Tear down every listener so accept() waiters resolve (null) and queued
		// connections are closed instead of hanging forever after the device died.
		for (const [, closes] of [...this.listenerCloses]) {
			for (const close of [...closes]) close();
		}
		this.listenerCloses.clear();
		this.knockListeners.clear();
		this.pendingRuntimeBinds.clear();
	}

	onKnock(port: number, cb: () => void): () => void {
		let set = this.knockListeners.get(port);
		if (!set) {
			set = new Set();
			this.knockListeners.set(port, set);
		}
		set.add(cb);
		return () => {
			set!.delete(cb);
			if (set!.size === 0) this.knockListeners.delete(port);
		};
	}

	notifyKnock(port: number): void {
		const set = this.knockListeners.get(port);
		if (!set || set.size === 0) return;
		for (const cb of [...set]) {
			cb();
		}
	}

	attachDevice(dev: RuntimeVsockDevice): void {
		this.runtimeDevice = dev;
		if (this.pendingRuntimeBinds.size > 0) {
			const pending = [...this.pendingRuntimeBinds.values()];
			this.pendingRuntimeBinds.clear();
			for (const bind of pending) {
				bind();
			}
		}
	}

	private wrapRuntimeConnection(port: number, raw: RuntimeVsockConnection, isListener = false): VsockConnection {
		this.totalConnections++;
		this.activeConnections++;
		if (isListener) this.acceptedCount++;
		else this.connectedCount++;
		const localPort = raw.localPort ?? (isListener ? port : 49152 + (this.ephemeralSeq++ % 16383));
		const remotePort = raw.remotePort ?? (isListener ? 1024 + (this.ephemeralSeq++ % 30000) : port);
		let isClosed = false;
		let readEnded = false;
		let resolveClosed!: (reason: "closed" | "reset") => void;
		const closedPromise = new Promise<"closed" | "reset">((resolve) => {
			resolveClosed = resolve;
		});
		const dataListeners = new Set<(data: Uint8Array) => void>();
		const eofListeners = new Set<() => void>();
		const closeListeners = new Set<() => void>();
		const pendingChunks: Uint8Array[] = [];
		// Pipelined writes: the runtime fragments guest-bound data into ~4 KiB
		// vsock packets; awaiting each one serially pays a full round trip per
		// packet (~70 MB/s ceiling). Keep a bounded window of in-flight writes
		// instead, waiting down to a low-water mark for backpressure (avoiding
		// stop-and-wait bubbles on >8 MiB streams) and draining to 0 before
		// close. Accounting is per-write (then callbacks) so writes pushed
		// while a drain is pending are never orphaned and the caps are strictly
		// enforced.
		const MAX_IN_FLIGHT_CHUNKS = 2048;
		const MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024;
		const LOW_WATER_CHUNKS = MAX_IN_FLIGHT_CHUNKS >>> 1;
		const LOW_WATER_BYTES = MAX_IN_FLIGHT_BYTES >>> 1;
		const WRITE_CHUNK_BYTES = 64 * 1024;
		let inFlightCount = 0;
		let inFlightBytes = 0;
		const drainWaiters: Array<() => void> = [];
		const lowWaterWaiters: Array<() => void> = [];
		let closeRequested = false;
		let sendClosed = false;
		const settleDrain = () => {
			if (inFlightCount <= LOW_WATER_CHUNKS && inFlightBytes <= LOW_WATER_BYTES) {
				while (lowWaterWaiters.length > 0) lowWaterWaiters.shift()!();
			}
			while (inFlightCount === 0 && drainWaiters.length > 0) drainWaiters.shift()!();
		};
		const waitForLowWater = (): Promise<void> => {
			if (inFlightCount <= LOW_WATER_CHUNKS && inFlightBytes <= LOW_WATER_BYTES) {
				return Promise.resolve();
			}
			return new Promise<void>((resolve) => lowWaterWaiters.push(resolve));
		};
		const drainInFlight = (): Promise<void> => {
			if (inFlightCount === 0) return Promise.resolve();
			return new Promise<void>((resolve) => drainWaiters.push(resolve));
		};
		const trackWrite = (copy: Uint8Array): Promise<void> => {
			inFlightCount++;
			inFlightBytes += copy.byteLength;
			const settleWrite = () => {
				inFlightCount--;
				inFlightBytes -= copy.byteLength;
				settleDrain();
			};
			try {
				void raw.write(copy).then(settleWrite, settleWrite);
			} catch {
				settleWrite();
				return Promise.resolve();
			}
			if (inFlightCount >= MAX_IN_FLIGHT_CHUNKS || inFlightBytes >= MAX_IN_FLIGHT_BYTES) {
				return waitForLowWater();
			}
			return Promise.resolve();
		};
		const enqueueWrite = (data: Uint8Array): Promise<void> => {
			if (data.byteLength <= WRITE_CHUNK_BYTES) {
				this.bytesTx += data.byteLength;
				return trackWrite(data.slice());
			}
			let buf = data;
			let off = 0;
			while (off < buf.byteLength) {
				if (isClosed || closeRequested || sendClosed) return Promise.resolve();
				const end = Math.min(off + WRITE_CHUNK_BYTES, buf.byteLength);
				const slice = buf.slice(off, end);
				this.bytesTx += slice.byteLength;
				const atCap = inFlightCount + 1 >= MAX_IN_FLIGHT_CHUNKS || inFlightBytes + slice.byteLength >= MAX_IN_FLIGHT_BYTES;
				const wait = trackWrite(slice);
				off = end;
				if (atCap && off < buf.byteLength) {
					// Snapshot only the unqueued tail before yielding so caller mutation
					// immediately after write() returns cannot corrupt later slices.
					const rest = buf.slice(off);
					return (async () => {
						await wait;
						for (let rOff = 0; rOff < rest.byteLength; rOff += WRITE_CHUNK_BYTES) {
							if (isClosed || closeRequested || sendClosed) return;
							const rEnd = Math.min(rOff + WRITE_CHUNK_BYTES, rest.byteLength);
							const rSlice = rest.subarray(rOff, rEnd);
							this.bytesTx += rSlice.byteLength;
							const rAtCap = inFlightCount + 1 >= MAX_IN_FLIGHT_CHUNKS || inFlightBytes + rSlice.byteLength >= MAX_IN_FLIGHT_BYTES;
							const rWait = trackWrite(rSlice);
							if (rAtCap) await rWait;
						}
					})();
				}
				if (atCap) return wait;
			}
			return Promise.resolve();
		};
		const markReadEnded = () => {
			if (readEnded) return;
			readEnded = true;
			for (const cb of eofListeners) cb();
		};
		const finishClose = (reason: "closed" | "reset" = "closed") => {
			if (isClosed) return;
			isClosed = true;
			markReadEnded();
			if (reason === "reset") this.resetsCount++;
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
			void drainInFlight().finally(() => finishClose("closed"));
		};

		void (async () => {
			let readFailed = false;
			let pending: Promise<Uint8Array> | null = null;
			try {
				// Prefetch one chunk ahead so the pump never idles between reads.
				// `pending` is always settled: only issued while the loop keeps
				// running, awaited via catch-to-empty, and drained in `finally`
				// (a rejected raw.read after close must not become an unhandled
				// rejection, nor lose the final buffered bytes).
				pending = raw.read();
				while (!isClosed && pending !== null) {
					let chunk: Uint8Array;
					try {
						chunk = await pending;
					} catch {
						readFailed = true;
						pending = null;
						break;
					}
					pending = null;
					if (!chunk || chunk.byteLength === 0 || isClosed) break;
					this.bytesRx += chunk.byteLength;
					if (dataListeners.size === 0) {
						pendingChunks.push(chunk);
					} else {
						for (const cb of dataListeners) cb(chunk);
					}
					pending = raw.read();
				}
			} catch {
				readFailed = true;
			} finally {
				// Settle any in-flight prefetch (rejection = read failure; a final
				// buffered chunk must still be delivered, never orphaned).
				if (pending !== null) {
					try {
						const tailChunk = await pending;
						if (tailChunk && tailChunk.byteLength > 0 && !isClosed) {
							for (const cb of dataListeners) cb(tailChunk);
						}
					} catch {
						readFailed = true;
					}
				}
				if (readFailed) {
					finishClose("reset");
				} else {
					markReadEnded();
					if (sendClosed || closeRequested || !raw.closed) {
						void drainInFlight().finally(() => finishClose("closed"));
					} else {
						void raw.closed.then(() => {
							if (!isClosed) void drainInFlight().finally(() => finishClose("closed"));
						});
					}
				}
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
			void enqueueWrite(data);
		};

		return {
			peerCid: VSOCK_GUEST_CID,
			port,
			localPort,
			remotePort,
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
							if (isClosed || readEnded) {
								unsubData?.();
								try {
									controller.close();
								} catch {
									// already closed
								}
								return;
							}
							const onEof = () => {
								unsubData?.();
								eofListeners.delete(onEof);
								try {
									controller.close();
								} catch {
									// already closed
								}
							};
							eofListeners.add(onEof);
							unsubClose = () => eofListeners.delete(onEof);
						},
						cancel() {
							unsubData?.();
							unsubClose?.();
							// Only stop consuming inbound data — do not tear down the
							// bidirectional virtio-vsock connection while outbound
							// frames (e.g. WASI OP_EXIT) may still be draining.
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
							// Pipeline: return immediately while the chunk is in
							// flight; backpressure waits only to the low-water mark.
							return enqueueWrite(chunk);
						},
						close() {
							if (sendClosed) return Promise.resolve();
							sendClosed = true;
							const p = drainInFlight().then(() => raw.shutdownSend?.()).then(() => {
								if (readEnded && !isClosed) finishClose("closed");
							});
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
			open: this.activeConnections,
			accepted: this.acceptedCount,
			connected: this.connectedCount,
			refused: this.refusedCount,
			resets: this.resetsCount,
			bytesIn: this.bytesRx,
			bytesOut: this.bytesTx,
		};
	}

	private createPair(port: number): [DuplexEndpoint, DuplexEndpoint] {
		this.totalConnections++;
		this.activeConnections++;
		const eph = 49152 + (this.ephemeralSeq++ % 16383);
		let decremented = false;
		const markClosed = (reason: "closed" | "reset") => {
			if (!decremented) {
				decremented = true;
				if (reason === "reset") this.resetsCount++;
				this.activeConnections = Math.max(0, this.activeConnections - 1);
			}
		};
		const trackBytes = (n: number, isHostSide: boolean) => {
			if (isHostSide) this.bytesTx += n;
			else this.bytesRx += n;
		};
		const hostEnd = new DuplexEndpoint(VSOCK_GUEST_CID, port, eph, port, true, trackBytes, markClosed);
		const guestEnd = new DuplexEndpoint(VSOCK_HOST_CID, port, port, eph, false, trackBytes, markClosed);
		hostEnd.peer = guestEnd;
		guestEnd.peer = hostEnd;
		return [hostEnd, guestEnd];
	}

	async connect(port: number, opts?: { timeout?: number }): Promise<VsockConnection> {
		if (this.closed) {
			throw new VsockError("ECONNABORTED", "vsock device is closed");
		}
		if (this.runtimeDevice) {
			// The tty layer bounds the whole retry loop. Keep the runtime's
			// five-second attempt limit so a lost handshake can be retried.
			const budget = opts?.timeout;
			const timeoutMs = budget === undefined ? undefined : Math.min(5000, Math.max(1, Math.ceil(budget)));
			try {
				const raw = await this.runtimeDevice.connect(port, timeoutMs === undefined ? undefined : { timeoutMs });
				return this.wrapRuntimeConnection(port, raw, false);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/device is closed/i.test(msg)) {
					throw new VsockError("ECONNABORTED", msg);
				}
				const retryablePattern = this.closed
					? /reset|refused|ECONNREFUSED/i
					: /reset|refused|ECONNREFUSED|closed while connecting/i;
				const transientTimeout = !this.closed && budget !== undefined &&
					msg === `timed out connecting to guest vsock port ${port}`;
				if (transientTimeout || retryablePattern.test(msg)) {
					this.refusedCount++;
					throw Object.assign(new VsockError("ECONNREFUSED", `ECONNREFUSED: ${msg}`), { cause: err });
				}
				throw err;
			}
		}
		const handlers = this.listeners.get(port);
		if (!handlers || handlers.size === 0) {
			this.refusedCount++;
			throw new VsockError("ECONNREFUSED", `ECONNREFUSED: no vsock listener on port ${port}`);
		}
		this.connectedCount++;
		const [hostEnd, guestEnd] = this.createPair(port);
		for (const handler of handlers) {
			handler(guestEnd);
		}
		return hostEnd;
	}

	/** Open a guest-initiated connection to a host-side listener on `port`. */
	async acceptFromGuest(port: number): Promise<VsockConnection> {
		if (this.closed) {
			throw new VsockError("ECONNABORTED", "vsock device is closed");
		}
		const handlers = this.listeners.get(port);
		if (!handlers || handlers.size === 0) {
			this.refusedCount++;
			throw new VsockError("ECONNREFUSED", `ECONNREFUSED: no host vsock listener on port ${port}`);
		}
		this.acceptedCount++;
		const [hostEnd, guestEnd] = this.createPair(port);
		for (const handler of handlers) {
			handler(hostEnd);
		}
		return guestEnd;
	}

	listen(port: number, handler?: (conn: VsockConnection) => void): VsockListener {
		if (this.closed) {
			throw new VsockError("ECONNABORTED", "vsock device is closed");
		}
		if (this.activeListenerPorts.has(port)) {
			throw new VsockError("EADDRINUSE", `vsock port ${port} is already in use`);
		}
		this.activeListenerPorts.add(port);
		const pending: VsockConnection[] = [];
		let waiter: ((c: VsockConnection | null) => void) | undefined;
		let stopped = false;
		const dispatch = handler
			? handler
			: (conn: VsockConnection) => {
				if (stopped) {
					conn.close();
					return;
				}
				if (waiter) {
					const w = waiter;
					waiter = undefined;
					w(conn);
				} else {
					pending.push(conn);
				}
			};
		let set = this.listeners.get(port);
		if (!set) {
			set = new Set();
			this.listeners.set(port, set);
		}
		set.add(dispatch);
		let rtListener: RuntimeVsockListener | undefined;
		const bindRuntime = () => {
			if (stopped || rtListener || !this.runtimeDevice) return;
			try {
				rtListener = this.runtimeDevice.listen(port);
			} catch (err) {
				this.activeListenerPorts.delete(port);
				set.delete(dispatch);
				if (set.size === 0) this.listeners.delete(port);
				const msg = err instanceof Error ? err.message : String(err);
				if (/in use/i.test(msg)) throw new VsockError("EADDRINUSE", msg);
				throw err;
			}
			void (async () => {
				try {
					while (!stopped && rtListener) {
						const raw = await rtListener.accept();
						if (!raw || stopped) break;
						dispatch(this.wrapRuntimeConnection(port, raw, true));
					}
				} catch {
					// listener closed
				}
			})();
		};
		if (this.runtimeDevice) {
			bindRuntime();
		} else {
			this.pendingRuntimeBinds.set(port, bindRuntime);
		}
		const close = () => {
			if (stopped) return;
			stopped = true;
			this.pendingRuntimeBinds.delete(port);
			this.activeListenerPorts.delete(port);
			set?.delete(dispatch);
			if (set && set.size === 0) {
				this.listeners.delete(port);
			}
			const closes = this.listenerCloses.get(port);
			if (closes) {
				closes.delete(close);
				if (closes.size === 0) this.listenerCloses.delete(port);
			}
			if (waiter) {
				const w = waiter;
				waiter = undefined;
				w(null);
			}
			while (pending.length > 0) {
				pending.shift()?.close();
			}
			try {
				rtListener?.close();
			} catch {
				// ignore
			}
		};
		let closes = this.listenerCloses.get(port);
		if (!closes) {
			closes = new Set();
			this.listenerCloses.set(port, closes);
		}
		closes.add(close);
		return {
			port,
			accept(): Promise<VsockConnection | null> {
				if (pending.length > 0) return Promise.resolve(pending.shift()!);
				if (stopped) return Promise.resolve(null);
				return new Promise<VsockConnection | null>((resolve) => {
					waiter = resolve;
				});
			},
			close,
			async *[Symbol.asyncIterator]() {
				while (true) {
					const conn = await this.accept();
					if (!conn) return;
					yield conn;
				}
			},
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
