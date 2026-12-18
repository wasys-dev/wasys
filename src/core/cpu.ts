// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A secondary CPU of an SMP kernel (CONFIG_SMP): another instance of the
// same module on the same shared memory, in its own thread.

import { DirectBlocks, type DirectDisk, type DirectReader, type DirectReadSpec } from "./block.ts";
import { ConsoleRing, type ConsoleBatch, type ConsoleFull } from "@wasys-dev/unkernel/core/internals";
import { WASI_ERRNO, STACK_DROPPED, dropStack, never, stackDropped, yieldToEventLoop } from "./wasi-host.ts";
import { errorText } from "@wasys-dev/unkernel/core/internals";

export const MAX_CPUS = 16;

export type CpuLimitReason = "max" | "module-not-smp" | "kernel-not-smp" | "not-isolated" | "not-worker" | "unsupported";

export interface CpuLimit {
	requested: number;
	reason: CpuLimitReason;
}

export interface CpuBlocker {
	reason: "not-isolated" | "not-worker" | "unsupported";
	message: string;
}

export interface SecondaryJitHost {
	imports(): Record<string, unknown>;
	attach(exports: WebAssembly.Exports): void;
}

export interface CpuInit {
	cpu: number;
	idle: bigint;
	go?: Int32Array;
	resume?: boolean;
	module: WebAssembly.Module;
	memory: WebAssembly.Memory;
	cpus: number;
	initFlag: number;
	irqWord0: number;
	epochMs: number;
	clock?: Float64Array;
	jit: boolean;
	memory64: boolean;
	jitMirror?: Float64Array;
	console: SharedArrayBuffer;
	consoleFull: ConsoleFull;
	blocks?: DirectDisk[];
	blockCounters?: Float64Array;
}

export interface CpuHooks {
	openDirectRead?(spec: DirectReadSpec): DirectReader | undefined;
	createJitHost?(opts: {
		enabled: boolean;
		memory: () => WebAssembly.Memory;
		memory64: () => boolean;
		mirror?: Float64Array;
		log: (msg: string) => void;
	}): SecondaryJitHost;
}

export type CpuMessage =
	| { t: "running" }
	| { t: "out"; seq: number; bytes: Uint8Array }
	| { t: "err"; bytes: Uint8Array }
	| { t: "log"; msg: string }
	| { t: "exit"; code: number }
	| { t: "fatal"; msg: string }
	| { t: "trap"; error: string };

export interface CpuEndpoint {
	listen(h: { message: (msg: CpuMessage) => void; error: (e: unknown) => void }): void;
	terminate(): void;
}

export interface CpuPort {
	post(msg: CpuMessage, transfer?: ArrayBuffer[]): void;
}

export class ConsoleOrder {
	private next = 0;
	private held = new Map<number, Uint8Array>();
	private emit: (bytes: Uint8Array) => void;

	constructor(emit: (bytes: Uint8Array) => void) {
		this.emit = emit;
	}

	get empty(): boolean {
		return this.held.size === 0;
	}

	put(seq: number, bytes: Uint8Array): void {
		if (seq !== this.next) {
			if (((seq - this.next) | 0) < 0) this.emit(bytes);
			else this.held.set(seq, bytes);
			return;
		}
		this.next = (seq + 1) | 0;
		this.emit(bytes);
		if (!this.held.size) return;
		for (let b = this.held.get(this.next); b; b = this.held.get(this.next)) {
			this.held.delete(this.next);
			this.next = (this.next + 1) | 0;
			this.emit(b);
		}
	}

	flush(): void {
		if (!this.held.size) return;
		const base = this.next;
		const seqs = [...this.held.keys()].sort((a, b) => ((a - base) | 0) - ((b - base) | 0));
		for (const s of seqs) {
			const b = this.held.get(s)!;
			this.held.delete(s);
			this.next = (s + 1) | 0;
			this.emit(b);
		}
	}
}

const CLOCK_REALTIME = 0;
const CLOCK_THREAD_CPUTIME = 3;
const IPI_STOP = 1 << 26;

type SuspendingCtor = new <F extends (...args: never[]) => unknown>(fn: F) => unknown;
type PromisingFn = <F extends (...args: never[]) => unknown>(fn: F) => (...args: Parameters<F>) => Promise<Awaited<ReturnType<F>>>;

export async function runCpu(init: CpuInit, port: CpuPort, hooks: CpuHooks = {}): Promise<void> {
	const { cpu, memory, module, clock } = init;
	const i32 = new Int32Array(memory.buffer);
	const stopCpu0 = () => {
		if (!init.irqWord0) return;
		Atomics.or(i32, init.irqWord0 >> 2, IPI_STOP);
		Atomics.notify(i32, init.irqWord0 >> 2);
	};
	const fatal = (msg: string) => {
		port.post({ t: "fatal", msg: `CPU ${cpu}: ${msg}` });
		if (!init.go || Atomics.compareExchange(init.go, 0, 0, 2) !== 0) stopCpu0();
	};
	const wasmApi = WebAssembly as unknown as { Suspending?: SuspendingCtor; promising?: PromisingFn };
	if (typeof wasmApi.Suspending !== "function" || typeof wasmApi.promising !== "function") {
		fatal("this thread has no JSPI (WebAssembly.Suspending / WebAssembly.promising)");
		return;
	}
	const Suspending = wasmApi.Suspending;
	const promising = wasmApi.promising;
	if (!init.initFlag || Atomics.load(i32, init.initFlag >> 2) !== 2) {
		fatal(`the data-segment flag at ${init.initFlag} is not 2: a new instance would initialise the memory again`);
		return;
	}
	const u8View = new Uint8Array(memory.buffer);
	const dvView = new DataView(memory.buffer);
	const u8 = () => u8View;
	const dv = () => dvView;
	const resumers = new Map<bigint, (task: bigint) => void>();
	const ring = new ConsoleRing(init.console);
	const postBatch = (b: ConsoleBatch) => port.post({ t: "out", seq: b.seq, bytes: b.bytes }, [b.bytes.buffer as ArrayBuffer]);
	let exited = false;
	let retFromFork!: (prev: bigint, next: bigint) => Promise<unknown>;
	const trap = (e: unknown) => {
		if (exited || e === STACK_DROPPED) return;
		exited = true;
		port.post({ t: "trap", error: `CPU ${cpu}: ${errorText(e)}` });
		stopCpu0();
	};

	const wasi: Record<string, unknown> = {
		clock_time_get(id: number, _precision: bigint, time: number): number {
			if (id === CLOCK_REALTIME) {
				dv().setBigUint64(time, BigInt(Date.now()) * 1000000n, true);
				return WASI_ERRNO.SUCCESS;
			}
			if (id > CLOCK_THREAD_CPUTIME) return WASI_ERRNO.INVAL;
			const ns = Math.round((performance.timeOrigin + performance.now() - (clock ? clock[0]! : init.epochMs)) * 1e6);
			const v = dv();
			v.setUint32(time, ns >>> 0, true);
			v.setUint32(time + 4, Math.floor(ns / 4294967296), true);
			return WASI_ERRNO.SUCCESS;
		},
		random_get(buf: number, len: number): number {
			const m = u8();
			for (let off = 0; off < len; off += 65536) {
				const n = Math.min(len - off, 65536);
				m.set(crypto.getRandomValues(new Uint8Array(n)), buf + off);
			}
			return WASI_ERRNO.SUCCESS;
		},
		fd_write(fd: number, iovs: number, n: number, nwritten: number): number {
			if (fd !== 1 && fd !== 2) return WASI_ERRNO.BADF;
			const v = dv();
			const m = u8();
			let total = 0;
			for (let i = 0; i < n; i++) {
				const p = v.getUint32(iovs + 8 * i, true);
				const len = v.getUint32(iovs + 8 * i + 4, true);
				if (!len) continue;
				if (fd === 1) ring.write(m, p, len, init.consoleFull, postBatch);
				else port.post({ t: "err", bytes: m.slice(p, p + len) });
				total += len;
			}
			v.setUint32(nwritten, total, true);
			return WASI_ERRNO.SUCCESS;
		},
		sched_yield: new Suspending(() => {
			if (exited) return never();
			return yieldToEventLoop().then(() => (exited ? never() : WASI_ERRNO.SUCCESS));
		}),
		proc_exit: new Suspending((code: number) => {
			if (!exited) {
				exited = true;
				port.post({ t: "exit", code });
				stopCpu0();
			}
			return never();
		}),
	};
	const blocks = new DirectBlocks(init.blocks, hooks.openDirectRead, init.blockCounters);
	const jit = hooks.createJitHost?.({
		enabled: init.jit,
		memory: () => memory,
		memory64: () => init.memory64,
		mirror: init.jitMirror,
		log: (msg) => port.post({ t: "log", msg: `CPU ${cpu}: ${msg}` }),
	});
	const hostImports: Record<string, unknown> = {
		wasm_init_flag: (): bigint => BigInt(init.initFlag),
		wasm_cpu_count: (): number => init.cpus,
		wasm_cpu_start: (): number => -38,
		...(jit?.imports() ?? {}),
		wasm_driver_block_submit: (req: bigint): number =>
			blocks.submit(dv(), u8(), req, (msg) => port.post({ t: "log", msg: `CPU ${cpu}: ${msg}` })),
		wasm_stack_drop(task: bigint): void {
			dropStack(resumers, task);
		},
		wasm_dump_stacktrace(buf: bigint, max: bigint): void {
			const s = new TextEncoder().encode(new Error().stack ?? "");
			const n = Math.min(s.length, Number(max) - 1);
			u8().set(s.subarray(0, n), Number(buf));
			u8()[Number(buf) + n] = 0;
		},
		wasm_switch_to: new Suspending((prev: bigint, next: bigint, isNew: unknown, prevDead: unknown) => {
			if (exited) return never();
			const parked = prevDead ? stackDropped() : new Promise<bigint>((r) => resumers.set(prev, r));
			if (isNew) {
				dropStack(resumers, next);
				queueMicrotask(() => {
					retFromFork(prev, next).then(() => trap(new Error("task returned from ret_from_fork")), trap);
				});
			} else {
				const resume = resumers.get(next);
				if (!resume) {
					trap(new Error(`switch to unknown task 0x${next.toString(16)}`));
					return never();
				}
				resumers.delete(next);
				resume(prev);
			}
			return parked;
		}),
	};
	const imports: Record<string, Record<string, unknown>> = {
		env: { memory },
		unkernel: hostImports,
		wasys: hostImports,
		wasi_snapshot_preview1: wasi,
	};
	for (const imp of WebAssembly.Module.imports(module)) {
		const mod = (imports[imp.module] ??= {});
		if (imp.name in mod) continue;
		const name = `${imp.module}.${imp.name}`;
		mod[imp.name] = () => {
			fatal(`the kernel called ${name}, which only CPU 0's host serves`);
			throw new Error(`${name} called on CPU ${cpu}`);
		};
	}

	let instance: WebAssembly.Instance;
	try {
		instance = await WebAssembly.instantiate(module, imports as WebAssembly.Imports);
	} catch (e) {
		fatal(`instantiation failed: ${(e as Error)?.message ?? e}`);
		return;
	}
	const ex = instance.exports;
	const entryName = init.resume ? "kw_secondary_resume" : "kw_secondary_entry";
	if (typeof ex[entryName] !== "function") {
		fatal(`this kernel has no ${entryName} export`);
		return;
	}
	jit?.attach(ex);
	retFromFork = promising(ex.ret_from_fork as (...args: unknown[]) => unknown) as typeof retFromFork;
	const entry = promising(ex[entryName] as (idle: bigint) => unknown);
	let idle = init.idle;
	if (init.go) {
		const go = init.go;
		const alive = setInterval(() => {}, 1 << 30);
		const waitAsync = (Atomics as unknown as {
			waitAsync?: (ia: Int32Array, idx: number, val: number) => { async: boolean; value: Promise<string> };
		}).waitAsync;
		while (Atomics.load(go, 0) === 0) {
			if (typeof waitAsync === "function") {
				const w = waitAsync(go, 0, 0);
				if (w.async) await w.value;
			} else {
				await yieldToEventLoop();
			}
		}
		clearInterval(alive);
		idle = new BigInt64Array(go.buffer)[1]!;
	}
	port.post({ t: "running" });
	entry(idle).then(() => trap(new Error(`${entryName} returned`)), trap);
}

export const runSecondaryCpu = runCpu;
