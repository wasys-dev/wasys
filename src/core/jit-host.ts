// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Host-side JIT module compiler, Wasm engine capability probes, GC-nudge tracker,
// and @wasys-dev/code-arena adapter for kwemu/Unkernel and wafex-compatible kernels.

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

export const JIT_COST_SLOW_US_PER_KIB = 68;
export const JIT_COST_NORMAL_US_PER_KIB = 54;
export const JIT_COST_MIN_COMPILES = 64;
export const JIT_RETAINED_NUDGE = 256;
export const JIT_RETAINED_LIMIT = 2048;
export const JIT_NUDGE_BYTES = 64 << 20;
export const JIT_NUDGE_MAX = 2 ** 32;
export const JIT_NUDGE_PATIENCE_MS = 250;

/** JIT counters of one kernel (`Kernel.jit.stats()`). */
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
	maxCompileMs: number;
	collected: number;
	retained: number;
	maxRetained: number;
	gcNudges: number;
	refused: number;
}

/** Emulation counters (`kwemu`). */
export interface KwemuStats {
	blocks: number;
	insns: number;
	chainHits: number;
	chainMisses: number;
	jit: JitStats;
}

export interface ProbedJitCapabilities {
	available: boolean;
	mem32: boolean;
	shared: boolean;
	table: boolean;
	simd: boolean;
	relaxedFma: boolean;
	tailCall: boolean;
	v2: boolean;
	chaining: boolean;
	wideMul: boolean;
	caps: number;
}

export interface ProbeJitOptions {
	enabled?: boolean;
	mem32?: boolean;
	shared?: boolean;
	simd?: boolean;
	relaxedFma?: boolean;
	tailCall?: boolean;
	v2?: boolean;
	chaining?: boolean;
	wideMul?: boolean;
}

export interface KernelJitHandle {
	stats(): JitStats;
	caps(): number;
	capabilities?(): ProbedJitCapabilities;
}

export interface ModuleGcTrackerOptions {
	retainedNudge?: number;
	retainedLimit?: number;
	nudgeBytes?: number;
	nudgeMax?: number;
	nudgePatienceMs?: number;
	detachNudges?: boolean;
	allocateNudge?: (bytes: number, detach: boolean) => void;
	now?: () => number;
	onCollect?: () => void;
}

export interface ModuleGcSnapshot {
	tracked: boolean;
	freed: number;
	collected: number;
	retained: number;
	maxRetained: number;
	gcNudges: number;
	refused: number;
	nudgeBytes: number;
}

export interface ModuleGcTracker {
	track(target: object): void;
	noteFreed(count?: number): void;
	nudge(): void;
	beforeCompile(): boolean;
	snapshot(): ModuleGcSnapshot;
	reset(): void;
}

export interface JitHostOptions {
	enabled?: boolean;
	mem32?: boolean;
	shared?: boolean;
	simd?: boolean;
	relaxedFma?: boolean;
	tailCall?: boolean;
	v2?: boolean;
	chaining?: boolean;
	wideMul?: boolean;
	retainedNudge?: number;
	retainedLimit?: number;
	mirror?: Float64Array;
	log?: (msg: string) => void;
	costPin?: 1 | 2;
	allocateNudge?: (bytes: number, detach: boolean) => void;
	now?: () => number;
}

export interface JitHostImports {
	kw_host_jit_caps: () => number;
	kw_host_jit_compile: (ptr: bigint | number, len: bigint | number, slot: number, flags?: number) => number;
	kw_host_jit_free: (slot: number) => void;
}

export interface JitHostHandle {
	imports(memory: WebAssembly.Memory, table: WebAssembly.Table): JitHostImports;
	stats(): JitStats;
	reset(): void;
}

export class JitHost implements JitHostHandle {
	private readonly inner: JitHostHandle;

	constructor(opts: JitHostOptions = {}) {
		this.inner = createJitHostInner(opts);
	}

	imports(memory: WebAssembly.Memory, table: WebAssembly.Table): JitHostImports {
		return this.inner.imports(memory, table);
	}

	stats(): JitStats {
		return this.inner.stats();
	}

	reset(): void {
		this.inner.reset();
	}
}

export type CodeArenaStatsLike = Record<string, unknown>;

export interface CodeArenaProjectionOptions {
	enabled?: boolean;
	requested?: boolean;
	gc?: ModuleGcSnapshot;
}

const MIRROR_KEYS = [
	"compiled",
	"live",
	"maxLive",
	"freed",
	"failed",
	"compileMs",
	"bytes",
	"collected",
	"retained",
	"maxRetained",
	"gcNudges",
	"refused",
	"maxCompileMs",
] as const satisfies readonly (keyof JitStats)[];

export const JIT_MIRROR_WORDS = 2 + MIRROR_KEYS.length + 1;

export function jitStatsFromMirror(m: Float64Array): JitStats {
	const st = { enabled: m[0] === 1, requested: m[1] === 1 } as JitStats;
	MIRROR_KEYS.forEach((k, i) => (st[k] = m[2 + i] ?? 0));
	return st;
}

export function jitBufFromMirror(m: Float64Array): number | undefined {
	return m[JIT_MIRROR_WORDS - 1] || undefined;
}

export function sumJitStats(first: JitStats, rest: JitStats[]): JitStats {
	const st = { ...first };
	for (const o of rest) {
		st.enabled ||= o.enabled;
		st.requested ||= o.requested;
		for (const k of MIRROR_KEYS) {
			st[k] = k === "maxCompileMs" ? Math.max(st[k], o[k]) : (st[k] < 0 || o[k] < 0 ? -1 : st[k] + o[k]);
		}
	}
	return st;
}

function hostEnv(name: string): string | undefined {
	return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
}

const SIMD_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

export function jitSimd(): boolean {
	try {
		return WebAssembly.validate(SIMD_PROBE);
	} catch {
		return false;
	}
}

function fmaBody(t: number, op: number): number[] {
	const splat = t === 0x7c ? 0x14 : 0x13;
	const lane = t === 0x7c ? 0x21 : 0x1f;
	const b = [0, 0x20, 0, 0xfd, splat, 0x20, 1, 0xfd, splat, 0x20, 2, 0xfd, splat, 0xfd, op, 2, 0xfd, lane, 0, 0x0b];
	return [b.length, ...b];
}

const FMA_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 15, 2, 0x60, 3, 0x7c, 0x7c, 0x7c, 1, 0x7c, 0x60, 3, 0x7d, 0x7d, 0x7d, 1, 0x7d,
	3, 5, 4, 0, 0, 1, 1, 7, 17, 4, 1, 97, 0, 0, 1, 98, 0, 1, 1, 99, 0, 2, 1, 100, 0, 3,
	10, 85, 4, ...fmaBody(0x7c, 0x87), ...fmaBody(0x7c, 0x88), ...fmaBody(0x7d, 0x85), ...fmaBody(0x7d, 0x86),
]);

type Fma3 = (x: number, y: number, z: number) => number;

export function jitFma(): boolean {
	try {
		const { a, b, c, d } = new WebAssembly.Instance(new WebAssembly.Module(FMA_PROBE)).exports as Record<string, Fma3>;
		const x = 1 + 2 ** -27;
		const y = 1 + 2 ** -26;
		const fx = 1 + 2 ** -12;
		const fy = 1 + 2 ** -11;
		return a!(x, x, -y) === 2 ** -54 && b!(x, x, y) === -(2 ** -54) && c!(fx, fx, -fy) === 2 ** -24 && d!(fx, fx, fy) === -(2 ** -24);
	} catch {
		return false;
	}
}

const TAIL_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11]);

export function jitTail(): boolean {
	const g = globalThis as {
		Bun?: unknown;
		KW_JIT_TAIL?: string;
		WAFEX_JIT_TAIL?: string;
		navigator?: { userAgent?: string };
	};
	const ua = g.navigator?.userAgent ?? "";
	const pin = g.KW_JIT_TAIL ?? g.WAFEX_JIT_TAIL ?? hostEnv("KW_JIT_TAIL") ?? hostEnv("WAFEX_JIT_TAIL");
	if (pin === "0") return false;
	if (pin !== "1" && (g.Bun !== undefined || (/AppleWebKit/.test(ua) && /Mobile\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Firefox\//.test(ua)))) {
		return false;
	}
	try {
		return WebAssembly.validate(TAIL_PROBE);
	} catch {
		return false;
	}
}

const WIDE_MUL_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0,
	1, 4, 1, 96, 0, 0,
	3, 2, 1, 0,
	10, 20, 1, 18, 0,
	66, 0, 66, 0, 0xfc, 0x15, 26, 26,
	66, 0, 66, 0, 0xfc, 0x16, 26, 26, 11,
]);

export function jitWideMul(): boolean {
	try {
		return WebAssembly.validate(WIDE_MUL_PROBE);
	} catch {
		return false;
	}
}

export function probeJitCapabilities(opts: ProbeJitOptions = {}): ProbedJitCapabilities {
	const wasmOk = typeof WebAssembly === "object" && typeof WebAssembly.Module === "function" && typeof WebAssembly.Instance === "function";
	const enabled = (opts.enabled ?? true) && wasmOk;
	if (!enabled) {
		return {
			available: false,
			mem32: false,
			shared: false,
			table: false,
			simd: false,
			relaxedFma: false,
			tailCall: false,
			v2: false,
			chaining: false,
			wideMul: false,
			caps: 0,
		};
	}

	const mem32 = opts.mem32 ?? false;
	const shared = opts.shared ?? false;
	const table = true;
	const simd = opts.simd ?? jitSimd();
	const relaxedFma = opts.relaxedFma ?? (simd && jitFma());
	const tailCall = opts.tailCall ?? jitTail();
	const v2 = opts.v2 ?? (hostEnv("KW_JIT_V2") === "1");
	const chaining = opts.chaining ?? (tailCall && hostEnv("KW_JIT_CHAIN") !== "0");
	const wideMul = opts.wideMul ?? jitWideMul();

	let caps = JIT_CAP.AVAILABLE | JIT_CAP.TABLE;
	if (mem32) caps |= JIT_CAP.MEM32;
	if (shared) caps |= JIT_CAP.SHARED;
	if (simd) caps |= JIT_CAP.SIMD;
	if (relaxedFma) caps |= JIT_CAP.RELAXED_FMA;
	if (tailCall) caps |= JIT_CAP.TAIL_CALL;
	if (v2) caps |= JIT_CAP.V2;
	if (chaining) caps |= JIT_CAP.CHAINING;
	if (wideMul) caps |= JIT_CAP.WIDE_MUL;

	return {
		available: true,
		mem32,
		shared,
		table,
		simd,
		relaxedFma,
		tailCall,
		v2,
		chaining,
		wideMul,
		caps,
	};
}

function defaultDetachNudges(): boolean {
	return !/\bFirefox\//.test((globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "");
}

type Detachable = ArrayBuffer & { transfer?: (len: number) => ArrayBuffer };

function defaultAllocateNudge(bytes: number, detach: boolean): void {
	const ab = new ArrayBuffer(bytes) as Detachable;
	if (detach) ab.transfer?.(0);
}

export function createModuleGcTracker(opts: ModuleGcTrackerOptions = {}): ModuleGcTracker {
	const tracked = typeof FinalizationRegistry === "function";
	const retainedNudge = opts.retainedNudge ?? JIT_RETAINED_NUDGE;
	const retainedLimit = opts.retainedLimit ?? JIT_RETAINED_LIMIT;
	const initialNudgeBytes = opts.nudgeBytes ?? JIT_NUDGE_BYTES;
	const nudgeMax = opts.nudgeMax ?? JIT_NUDGE_MAX;
	const nudgePatienceMs = opts.nudgePatienceMs ?? JIT_NUDGE_PATIENCE_MS;
	const detach = opts.detachNudges ?? defaultDetachNudges();
	const allocateNudge = opts.allocateNudge ?? defaultAllocateNudge;
	const now = opts.now ?? (() => performance.now());

	let freed = 0;
	let collected = 0;
	let retained = 0;
	let maxRetained = 0;
	let gcNudges = 0;
	let refused = 0;
	let nudgeBytes = initialNudgeBytes;
	let nudgeCheckAt = 0;
	let nudgeCheckCollected = 0;

	const registry = tracked
		? new FinalizationRegistry<number>(() => {
			collected++;
			retained = Math.max(0, freed - collected);
			opts.onCollect?.();
		})
		: undefined;

	const nudge = (): void => {
		const ts = now();
		if (collected !== nudgeCheckCollected) {
			nudgeCheckCollected = collected;
			nudgeCheckAt = ts;
		} else if (ts - nudgeCheckAt >= nudgePatienceMs) {
			if (nudgeCheckAt > 0 && nudgeBytes < nudgeMax) nudgeBytes *= 2;
			nudgeCheckAt = ts;
		}
		try {
			allocateNudge(nudgeBytes, detach);
			gcNudges++;
		} catch {
			if (nudgeBytes > 1 << 20) nudgeBytes = Math.floor(nudgeBytes / 2);
		}
	};

	const noteFreed = (count = 1): void => {
		if (count <= 0) return;
		freed += count;
		if (!tracked) return;
		retained = Math.max(0, freed - collected);
		if (retained > maxRetained) maxRetained = retained;
	};

	const beforeCompile = (): boolean => {
		if (!tracked) return true;
		if (retained >= retainedNudge) nudge();
		if (retained >= retainedLimit) {
			refused++;
			return false;
		}
		return true;
	};

	return {
		track(target: object): void {
			registry?.register(target, 0);
		},
		noteFreed,
		nudge,
		beforeCompile,
		snapshot(): ModuleGcSnapshot {
			return {
				tracked,
				freed,
				collected: tracked ? collected : -1,
				retained: tracked ? retained : -1,
				maxRetained: tracked ? maxRetained : -1,
				gcNudges,
				refused,
				nudgeBytes,
			};
		},
		reset(): void {
			freed = 0;
			retained = 0;
			maxRetained = 0;
			gcNudges = 0;
			refused = 0;
			nudgeBytes = initialNudgeBytes;
			nudgeCheckAt = 0;
			nudgeCheckCollected = collected;
		},
	};
}

export function emptyJitStats(enabled = false): JitStats {
	const tracked = typeof FinalizationRegistry === "function";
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
		maxCompileMs: 0,
		collected: tracked ? 0 : -1,
		retained: tracked ? 0 : -1,
		maxRetained: tracked ? 0 : -1,
		gcNudges: 0,
		refused: 0,
	};
}

function pickNum(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
			return v;
		}
	}
	return undefined;
}

export function codeArenaStatsToJitStats(
	arenaStats?: CodeArenaStatsLike,
	opts: CodeArenaProjectionOptions = {},
): JitStats {
	const enabled = opts.enabled ?? (arenaStats !== undefined);
	const base = emptyJitStats(enabled);
	base.requested = opts.requested ?? (enabled && arenaStats !== undefined);

	if (opts.gc) {
		base.collected = opts.gc.collected;
		base.retained = opts.gc.retained;
		base.maxRetained = opts.gc.maxRetained;
		base.gcNudges = opts.gc.gcNudges;
		base.refused = opts.gc.refused;
	}

	if (!arenaStats) {
		return base;
	}

	const hits = pickNum(arenaStats, "hits", "cacheHits", "rehydrateHits") ?? 0;
	const misses = pickNum(arenaStats, "misses", "cacheMisses") ?? 0;
	const compiled = pickNum(arenaStats, "compiled", "published", "blocksCompiled", "publishCount", "entries") ?? (hits + misses);
	const freed = pickNum(arenaStats, "freed", "evictions", "retired") ?? 0;
	const live = pickNum(arenaStats, "live", "entries", "activeModules", "size") ?? Math.max(0, compiled - freed);
	const maxLive = Math.max(live, pickNum(arenaStats, "maxLive", "peakEntries", "maxEntriesUsed") ?? live);
	const failed = pickNum(arenaStats, "failed", "errors", "publishErrors") ?? 0;
	const bytes = pickNum(arenaStats, "bytes", "totalBytes", "cachedBytes", "sizeBytes") ?? 0;
	const compileMs =
		pickNum(arenaStats, "compileMs", "totalCompileMs", "totalPublishMs") ??
		((pickNum(arenaStats, "totalInstantiateMs") ?? 0) + (pickNum(arenaStats, "totalHashMs") ?? 0));
	const maxCompileMs = pickNum(arenaStats, "maxCompileMs") ?? 0;

	const collected = pickNum(arenaStats, "collected");
	const retained = pickNum(arenaStats, "retained");
	const maxRetained = pickNum(arenaStats, "maxRetained");
	const gcNudges = pickNum(arenaStats, "gcNudges");
	const refused = pickNum(arenaStats, "refused");

	return {
		...base,
		compiled,
		live,
		maxLive,
		freed,
		failed,
		bytes,
		compileMs,
		maxCompileMs,
		collected: collected ?? base.collected,
		retained: retained ?? base.retained,
		maxRetained: maxRetained ?? base.maxRetained,
		gcNudges: gcNudges ?? base.gcNudges,
		refused: refused ?? base.refused,
	};
}

interface AnyTable {
	readonly length: number | bigint;
	get(index: number | bigint): unknown;
	set(index: number | bigint, value: unknown): void;
}

function createJitHostInner(opts: JitHostOptions = {}): JitHostHandle {
	const enabled = (opts.enabled ?? true) &&
		typeof WebAssembly === "object" &&
		typeof WebAssembly.Module === "function" &&
		typeof WebAssembly.Instance === "function";
	const stats = emptyJitStats(enabled);
	const stubs = new Map<number, unknown>();
	const liveSlots = new Set<number>();
	let cachedCaps: ProbedJitCapabilities | undefined;
	let emitBufAddr: number | undefined;
	let slow = false;
	let logged = 0;

	const warn = (msg: string): void => {
		if (logged >= 5) return;
		logged++;
		opts.log?.(`[jit] ${msg}${logged === 5 ? " (further JIT messages suppressed)" : ""}`);
	};

	const syncFromGc = (): void => {
		const snap = gcTracker.snapshot();
		stats.collected = snap.collected;
		stats.retained = snap.retained;
		stats.maxRetained = snap.maxRetained;
		stats.gcNudges = snap.gcNudges;
		stats.refused = snap.refused;
	};

	const publishMirror = (): void => {
		const m = opts.mirror;
		if (!m) return;
		syncFromGc();
		m[0] = stats.enabled ? 1 : 0;
		m[1] = stats.requested ? 1 : 0;
		MIRROR_KEYS.forEach((k, i) => (m[2 + i] = stats[k]));
		m[JIT_MIRROR_WORDS - 1] = emitBufAddr ?? 0;
	};

	const gcTracker = createModuleGcTracker({
		retainedNudge: opts.retainedNudge,
		retainedLimit: opts.retainedLimit,
		allocateNudge: opts.allocateNudge,
		now: opts.now,
		onCollect: () => {
			syncFromGc();
			publishMirror();
		},
	});

	publishMirror();

	const evalCost = (): number => {
		if (opts.costPin === 1 || opts.costPin === 2) return opts.costPin;
		const envPin = hostEnv("KW_JIT_COST") ?? hostEnv("WAFEX_JIT_COST");
		if (envPin === "1" || envPin === "2") return Number(envPin);
		if (stats.compiled < JIT_COST_MIN_COMPILES || stats.bytes <= 0) return 0;
		const us = (stats.compileMs * 1000) / (stats.bytes / 1024);
		slow = us >= (slow ? JIT_COST_NORMAL_US_PER_KIB : JIT_COST_SLOW_US_PER_KIB);
		return slow ? 2 : 1;
	};

	const reset = (): void => {
		stubs.clear();
		liveSlots.clear();
		emitBufAddr = undefined;
		slow = false;
		gcTracker.reset();
		const fresh = emptyJitStats(enabled);
		Object.assign(stats, fresh);
		publishMirror();
	};

	const imports = (memory: WebAssembly.Memory, table: WebAssembly.Table): JitHostImports => {
		const anyTable = table as unknown as AnyTable;
		const isBigTable = typeof anyTable.length === "bigint";
		const tableIndex = (slot: number): number | bigint => (isBigTable ? BigInt(slot) : slot);

		return {
			kw_host_jit_caps: (): number => {
				stats.requested = true;
				if (!cachedCaps) {
					const shared = opts.shared ?? !(memory.buffer instanceof ArrayBuffer);
					cachedCaps = probeJitCapabilities({ ...opts, enabled, shared });
				}
				publishMirror();
				return cachedCaps.caps;
			},
			kw_host_jit_compile: (ptr: bigint | number, len: bigint | number, slot: number, flags = 0): number => {
				if (!enabled) {
					stats.failed++;
					publishMirror();
					return -1;
				}
				if (!gcTracker.beforeCompile()) {
					syncFromGc();
					if (stats.refused === 1) {
						opts.log?.(`[jit] ${stats.retained} freed modules not collected by the engine yet; refusing compiles until it catches up`);
					}
					publishMirror();
					return -1;
				}
				const t0 = performance.now();
				try {
					const p = Number(ptr);
					const n = Number(len);
					if (!(n > 0 && p >= 0 && p + n <= memory.buffer.byteLength)) {
						stats.failed++;
						return -1;
					}
					emitBufAddr ??= p;
					const view = new Uint8Array(memory.buffer, p, n);
					const bytes = memory.buffer instanceof ArrayBuffer ? view : view.slice();
					const mod = new WebAssembly.Module(bytes);
					const inst = new WebAssembly.Instance(mod, { env: { memory, table } });
					const fn = inst.exports.f;
					if (typeof fn !== "function") {
						stats.failed++;
						return -1;
					}
					if ((flags & 1) !== 0) {
						(fn as (cpu: number, a: number, b: number, c: number) => unknown)(0, 0, 0, 0);
					}
					const idx = tableIndex(slot);
					if (!stubs.has(slot)) {
						stubs.set(slot, anyTable.get(idx));
					} else {
						gcTracker.noteFreed();
						stats.freed++;
					}
					anyTable.set(idx, fn);
					gcTracker.track(inst);
					if (!liveSlots.has(slot)) {
						liveSlots.add(slot);
						stats.live = liveSlots.size;
						if (stats.live > stats.maxLive) stats.maxLive = stats.live;
					}
					stats.compiled++;
					stats.bytes += n;
					return evalCost();
				} catch (e) {
					stats.failed++;
					warn(`compile into slot ${slot} failed: ${(e as Error)?.message ?? e}`);
					return -1;
				} finally {
					const ms = performance.now() - t0;
					stats.compileMs += ms;
					if (ms > stats.maxCompileMs) stats.maxCompileMs = ms;
					syncFromGc();
					publishMirror();
				}
			},
			kw_host_jit_free: (slot: number): void => {
				const idx = tableIndex(slot);
				if (stubs.has(slot)) {
					anyTable.set(idx, stubs.get(slot));
					stubs.delete(slot);
				}
				if (liveSlots.delete(slot)) {
					stats.live = liveSlots.size;
					stats.freed++;
					gcTracker.noteFreed();
				}
				syncFromGc();
				publishMirror();
			},
		};
	};

	return {
		imports,
		stats: () => {
			syncFromGc();
			return { ...stats };
		},
		reset,
	};
}

export function createJitHost(opts: JitHostOptions = {}): JitHost {
	return new JitHost(opts);
}
