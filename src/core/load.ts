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

export async function loadKernelModule(src: KernelSource, opts: LoadOptions = {}): Promise<WebAssembly.Module> {
	if (src instanceof WebAssembly.Module) {
		return src;
	}
	try {
		const bytes = await loadBytes(src as BytesSource, opts);
		return await WebAssembly.compile(bytes as BufferSource);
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

export function checkSupport(): SupportReport {
	const wasm = typeof WebAssembly !== "undefined" && typeof WebAssembly.validate === "function";
	return {
		wasm,
		sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
		memory64: wasm && WebAssembly.validate(MEMORY64_PROBE),
		simd: wasm && WebAssembly.validate(SIMD_PROBE),
		tailCall: wasm && WebAssembly.validate(TAIL_CALL_PROBE),
		atomicsWaitAsync: typeof Atomics !== "undefined" && typeof (Atomics as unknown as Record<string, unknown>).waitAsync === "function",
	};
}
