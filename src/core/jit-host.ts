// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Host-side JIT module compiler and table-slot lifecycle manager for kwemu/Unkernel-compatible kernels.

export const JIT_CAP = {
	AVAILABLE: 1 << 0,
	MEM32: 1 << 1,
	EAGER: 1 << 2,
	SHARED: 1 << 3,
	TABLE: 1 << 4,
	SIMD: 1 << 5,
	RELAXED_FMA: 1 << 6,
	TAIL_CALL: 1 << 7,
	V2: 1 << 8,
	CHAINING: 1 << 9,
	WIDE_MUL: 1 << 10,
} as const;

/** JIT counters of one kernel (`Kernel.jit.stats`). */
export interface JitStats {
	enabled: boolean;
	requested: boolean;
	compiled: number;
	live: number;
	maxLive: number;
	freed: number;
	failed: number;
	bytes: number;
	compileMs: number;
	retained: number;
}

/** Emulation counters (`kwemu`). */
export interface KwemuStats {
	blocks: number;
	insns: number;
	chainHits: number;
	chainMisses: number;
	jit: JitStats;
}

export interface JitHostOptions {
	enabled?: boolean;
	mem32?: boolean;
	shared?: boolean;
	simd?: boolean;
	relaxedFma?: boolean;
	tailCall?: boolean;
	chaining?: boolean;
	wideMul?: boolean;
	retainedLimit?: number;
}

export interface JitHostImports {
	kw_host_jit_caps: () => number;
	kw_host_jit_compile: (ptr: number, len: number, slot: number, flags: number) => number;
	kw_host_jit_free: (slot: number) => void;
}

export interface JitHost {
	imports(memory: WebAssembly.Memory, table: WebAssembly.Table): JitHostImports;
	stats(): JitStats;
	reset(): void;
}

export function emptyJitStats(enabled = false): JitStats {
	return {
		enabled,
		requested: false,
		compiled: 0,
		live: 0,
		maxLive: 0,
		freed: 0,
		failed: 0,
		bytes: 0,
		compileMs: 0,
		retained: 0,
	};
}

export function createJitHost(opts: JitHostOptions = {}): JitHost {
	const enabled = opts.enabled ?? true;
	const retainedLimit = opts.retainedLimit ?? 1024;
	const stats = emptyJitStats(enabled);
	const stubs = new Map<number, unknown>();
	const liveSlots = new Set<number>();
	let retained = 0;

	const registry = typeof FinalizationRegistry === "function"
		? new FinalizationRegistry<number>(() => {
			if (retained > 0) retained--;
			stats.retained = retained;
		})
		: undefined;

	const computeCaps = (): number => {
		if (!enabled) return 0;
		let caps = JIT_CAP.AVAILABLE | JIT_CAP.TABLE | JIT_CAP.V2;
		if (opts.mem32) caps |= JIT_CAP.MEM32;
		if (opts.shared) caps |= JIT_CAP.SHARED;
		if (opts.simd ?? true) caps |= JIT_CAP.SIMD;
		if (opts.relaxedFma) caps |= JIT_CAP.RELAXED_FMA;
		if (opts.tailCall ?? true) caps |= JIT_CAP.TAIL_CALL;
		if (opts.chaining ?? true) caps |= JIT_CAP.CHAINING;
		if (opts.wideMul ?? true) caps |= JIT_CAP.WIDE_MUL;
		return caps;
	};

	const reset = () => {
		stubs.clear();
		liveSlots.clear();
		stats.requested = false;
		stats.compiled = 0;
		stats.live = 0;
		stats.maxLive = 0;
		stats.freed = 0;
		stats.failed = 0;
		stats.bytes = 0;
		stats.compileMs = 0;
	};

	const imports = (memory: WebAssembly.Memory, table: WebAssembly.Table): JitHostImports => ({
		kw_host_jit_caps: () => {
			stats.requested = true;
			return computeCaps();
		},
		kw_host_jit_compile: (ptr: number, len: number, slot: number, flags: number): number => {
			if (!enabled || retained >= retainedLimit || len <= 0) {
				stats.failed++;
				return -1;
			}
			const t0 = performance.now();
			try {
				const bytes = new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice();
				const mod = new WebAssembly.Module(bytes);
				const inst = new WebAssembly.Instance(mod, { env: { memory, table } });
				const fn = inst.exports.f;
				if (typeof fn !== "function") {
					stats.failed++;
					return -1;
				}
				if (!stubs.has(slot)) {
					stubs.set(slot, table.get(slot));
				}
				table.set(slot, fn);
				if ((flags & 1) !== 0) {
					(fn as (cpu: number, a: number, b: number, c: number) => unknown)(0, 0, 0, 0);
				}
				if (!liveSlots.has(slot)) {
					liveSlots.add(slot);
					stats.live = liveSlots.size;
					if (stats.live > stats.maxLive) stats.maxLive = stats.live;
				}
				stats.compiled++;
				stats.bytes += bytes.byteLength;
				stats.compileMs += performance.now() - t0;
				if (registry) {
					retained++;
					stats.retained = retained;
					registry.register(inst, slot);
				}
				return 0;
			} catch {
				stats.failed++;
				stats.compileMs += performance.now() - t0;
				return -1;
			}
		},
		kw_host_jit_free: (slot: number): void => {
			if (stubs.has(slot)) {
				table.set(slot, stubs.get(slot));
			}
			if (liveSlots.delete(slot)) {
				stats.live = liveSlots.size;
				stats.freed++;
			}
		},
	});

	return {
		imports,
		stats: () => ({ ...stats }),
		reset,
	};
}
