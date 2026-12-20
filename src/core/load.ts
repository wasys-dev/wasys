import type { BootFailStage, BytesSource, KernelSource, LoadOptions, SupportReport } from "./types.ts";

export class BootError extends Error {
	readonly stage: BootFailStage;
	override readonly cause?: unknown;

	constructor(stage: BootFailStage, message: string, cause?: unknown) {
		super(message);
		this.name = "BootError";
		this.stage = stage;
		this.cause = cause;
	}
}

export async function loadBytes(src: BytesSource, opts: LoadOptions = {}): Promise<Uint8Array> {
	if (opts.signal?.aborted) {
		throw new BootError("aborted", "Load aborted");
	}
	if (src instanceof Uint8Array) {
		return src;
	}
	if (src instanceof ArrayBuffer) {
		return new Uint8Array(src);
	}
	const resolved = src instanceof Promise ? await src : src;
	if (resolved instanceof Response) {
		if (!resolved.ok) {
			throw new BootError("download", `HTTP ${resolved.status} ${resolved.statusText} fetching ${resolved.url}`);
		}
		const buf = await resolved.arrayBuffer();
		opts.onProgress?.({ loaded: buf.byteLength, total: buf.byteLength });
		return new Uint8Array(buf);
	}
	if (typeof resolved === "string" || resolved instanceof URL) {
		if (opts.readFile) {
			const local = await opts.readFile(resolved);
			if (local) {
				opts.onProgress?.({ loaded: local.byteLength, total: local.byteLength });
				return local;
			}
		}
		const res = await fetch(String(resolved), { signal: opts.signal });
		if (!res.ok) {
			throw new BootError("download", `HTTP ${res.status} fetching ${String(resolved)}`);
		}
		const buf = await res.arrayBuffer();
		opts.onProgress?.({ loaded: buf.byteLength, total: buf.byteLength });
		return new Uint8Array(buf);
	}
	throw new BootError("download", "Unsupported bytes source");
}

export async function download(url: string | URL, opts: LoadOptions = {}): Promise<Uint8Array> {
	return loadBytes(url, opts);
}

function looksLikeHtml(bytes: Uint8Array): boolean {
	let i = 0;
	if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		i = 3;
	}
	while (i < bytes.byteLength && i < 256) {
		const c = bytes[i]!;
		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
			i++;
			continue;
		}
		break;
	}
	if (i >= bytes.byteLength) return false;
	const head = new TextDecoder().decode(bytes.subarray(i, Math.min(bytes.byteLength, i + 32))).toLowerCase();
	return head.startsWith("<!doctype html") || head.startsWith("<html");
}

function htmlKernelError(src: KernelSource): BootError {
	if (typeof src === "string" || src instanceof URL) {
		const url = String(src);
		if (url.includes("/.vite/deps/")) {
			return new BootError(
				"download",
				`${url} is an HTML page, not the kernel: exclude the package from optimizeDeps.exclude in Vite`,
			);
		}
		return new BootError(
			"download",
			`${url} is an HTML page, not the kernel (a dev server fallback for a file it does not have)`,
		);
	}
	if (src instanceof Response) {
		const what = src.url || "The kernel response";
		return new BootError(
			"download",
			`${what} is an HTML page, not the kernel (a dev server fallback for a file it does not have)`,
		);
	}
	return new BootError(
		"download",
		"The kernel's bytes are an HTML page, not the kernel (a dev server fallback for a file it does not have)",
	);
}

// WebAssembly.Module does not expose the kernel's imported memory limits.
// Keep the original bytes available for live boot while a caller holds the module.
const moduleSources = new WeakMap<WebAssembly.Module, Uint8Array>();

export async function loadKernelModule(src: KernelSource, opts: LoadOptions = {}): Promise<WebAssembly.Module> {
	const { module, bytes } = await loadKernelImage(src, opts);
	if (bytes) moduleSources.set(module, bytes);
	return module;
}

export async function loadKernelImage(src: KernelSource, opts: LoadOptions = {}) {
	if (src instanceof WebAssembly.Module) {
		return { module: src, bytes: moduleSources.get(src) };
	}
	try {
		const bytes = new Uint8Array(await loadBytes(src as BytesSource, opts));
		if (looksLikeHtml(bytes)) {
			throw htmlKernelError(src);
		}
		return { bytes, module: await WebAssembly.compile(bytes as BufferSource) };
	} catch (err) {
		if (err instanceof BootError) throw err;
		throw new BootError("compile", `Failed to compile WebAssembly kernel: ${String(err)}`, err);
	}
}

// Minimal valid Wasm probes for feature detection (MIT-clean).
const SIMD_PROBE = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, // () -> v128
	0x03, 0x02, 0x01, 0x00,
	0x0a, 0x16, 0x01, 0x14, 0x00,
	0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // v128.const 0
	0x0b,
]);

const TAIL_CALL_PROBE = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
	0x03, 0x02, 0x01, 0x00,
	0x0a, 0x06, 0x01, 0x04, 0x00, 0x12, 0x00, 0x0b, // return_call 0
]);

const MEMORY64_PROBE = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x05, 0x03, 0x01, 0x04, 0x01, // memory64 min=1
]);

/** Synchronous feature probes. Use checkSupportAsync for a JSPI round trip. */
export function checkSupport(): SupportReport {
	const wasm = typeof WebAssembly !== "undefined" && typeof WebAssembly.validate === "function";
	const bigint = typeof BigInt === "function";
	const jspi = wasm && typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function";
	const sharedArrayBuffer = typeof SharedArrayBuffer !== "undefined";
	const memory64 = wasm && WebAssembly.validate(MEMORY64_PROBE);
	const simd = wasm && WebAssembly.validate(SIMD_PROBE);
	const tailCall = wasm && WebAssembly.validate(TAIL_CALL_PROBE);
	const problems = [];
	if (!wasm) problems.push("WebAssembly is unavailable");
	if (!bigint) problems.push("BigInt is unavailable");
	if (!jspi) problems.push("WebAssembly JSPI is unavailable");
	if (!memory64) problems.push("WebAssembly memory64 is unavailable");
	if (!sharedArrayBuffer) problems.push("SharedArrayBuffer is unavailable. Check cross-origin isolation.");
	if (!simd) problems.push("WebAssembly SIMD is unavailable");
	if (!tailCall) problems.push("WebAssembly tail calls are unavailable");
	return {
		ok: problems.length === 0, problems, wasm, bigint, jspi, sharedArrayBuffer, memory64, simd, tailCall,
		atomicsWaitAsync: typeof Atomics !== "undefined" && typeof (Atomics as unknown as Record<string, unknown>).waitAsync === "function",
	};
}

// (module (import "m" "f" (func (result i32))) (func (export "g") (result i32) call 0))
const JSPI_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2, 7, 1, 1, 109, 1, 102, 0, 0,
	3, 2, 1, 0, 7, 5, 1, 1, 103, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11,
]);

/** Check JSPI by suspending a tiny module on a timer and resuming it (MIT-adapted from unkernel). */
export async function checkJspi(timeoutMs = 5000): Promise<{ ok: boolean; why?: string }> {
	const wa = WebAssembly as unknown as {
		Suspending?: new (fn: () => Promise<number>) => unknown;
		promising?: (fn: () => unknown) => () => Promise<unknown>;
	};
	const missing: string[] = [];
	if (typeof wa.Suspending !== "function") missing.push("WebAssembly.Suspending");
	if (typeof wa.promising !== "function") missing.push("WebAssembly.promising");
	if (missing.length) return { ok: false, why: `${missing.join(" and ")} not defined (no JSPI)` };
	try {
		const Suspending = wa.Suspending!;
		const promising = wa.promising!;
		const f = new Suspending(() => new Promise((r) => setTimeout(() => r(42), 0)));
		const inst = new WebAssembly.Instance(new WebAssembly.Module(JSPI_PROBE), { m: { f } } as unknown as WebAssembly.Imports);
		const g = promising(inst.exports.g as () => unknown);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const result = await Promise.race([
			g().then(
				(v) => (v === 42 ? { ok: true } : { ok: false, why: `JSPI test returned ${String(v)}` }),
				(e) => ({ ok: false, why: `JSPI test threw: ${(e as Error).message}` }),
			),
			new Promise<{ ok: boolean; why: string }>((r) => {
				timer = setTimeout(() => r({ ok: false, why: `JSPI test did not resume within ${timeoutMs / 1000} s` }), timeoutMs);
			}),
		]);
		if (timer !== undefined) clearTimeout(timer);
		return result;
	} catch (e) {
		return { ok: false, why: `JSPI test failed: ${(e as Error).message}` };
	}
}

const targetFeatureDecoder = new TextDecoder();

function moduleFeature(module: WebAssembly.Module, feature: string): boolean | undefined {
	const secs = WebAssembly.Module.customSections(module, "target_features");
	if (!secs.length) return undefined;
	const b = new Uint8Array(secs[0]!);
	let p = 0;
	const leb = () => {
		let v = 0;
		let s = 0;
		let c = 0;
		do {
			c = b[p++] ?? 0;
			v |= (c & 127) << s;
			s += 7;
		} while (c & 128);
		return v;
	};
	for (let n = leb(); n > 0 && p < b.length; n--) {
		const prefix = String.fromCharCode(b[p++] ?? 0);
		const len = leb();
		const name = targetFeatureDecoder.decode(b.subarray(p, p + len));
		p += len;
		if (name === feature) return prefix !== "-";
	}
	return false;
}

export function moduleIsMemory64(module: WebAssembly.Module): boolean {
	return moduleFeature(module, "memory64") ?? true;
}

export function bundledBoot(module: WebAssembly.Module): {
	initrd?: Uint8Array;
	cmdline?: string;
	datadisk?: Uint8Array;
} {
	const sec = (name: string) =>
		WebAssembly.Module.customSections(module, `wasys.${name}`)[0] ??
		WebAssembly.Module.customSections(module, `unkernel.${name}`)[0];
	const initrd = sec("initrd");
	const cmdline = sec("cmdline");
	const datadisk = sec("datadisk");
	return {
		initrd: initrd ? new Uint8Array(initrd) : undefined,
		cmdline: cmdline ? targetFeatureDecoder.decode(cmdline) : undefined,
		datadisk: datadisk ? new Uint8Array(datadisk) : undefined,
	};
}
