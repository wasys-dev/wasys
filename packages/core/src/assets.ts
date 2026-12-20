// SPDX-License-Identifier: MIT
// Pure-MIT on-demand GPL asset manifest, resolver, and SHA-256 verifier.

import { getCachedWasmModule, getGlobalAssetConfig } from "./registry.ts";

export type AssetKind = "wasys-kernel" | "unkernel-kernel" | "virgl-js" | "virgl-wasm" | "naga-wasm";

export interface AssetDescriptor {
	readonly kind: AssetKind;
	readonly filename: string;
	readonly license: string;
	readonly sourceRepo: string;
	readonly sourceCommit?: string;
	readonly sha256?: string;
	readonly packageName: string;
	readonly packageVersion: string;
	readonly packageSubpath: string;
	readonly cdnUrl: string;
}

export type AssetManifest = Record<AssetKind, AssetDescriptor>;

export const DEFAULT_ASSET_MANIFEST: AssetManifest = {
	"wasys-kernel": {
		kind: "wasys-kernel",
		filename: "vmlinux.wasm",
		// linux-wasm-builder 61fd3c6, Linux 3bd582f. Mirrors must match this release.
		sha256: "3b6d422e2aa917d2283855ab4132d532773d1d31d22004650078700d326d2f02",
		license: "GPL-2.0-only",
		sourceRepo: "https://github.com/wasys-dev/linux",
		packageName: "@wasys-dev/kernel-assets",
		packageVersion: "0.1.0",
		packageSubpath: "dist/vmlinux.wasm",
		cdnUrl: "https://cdn.jsdelivr.net/npm/@wasys-dev/kernel-assets@0.1.0/dist/vmlinux.wasm",
	},
	"unkernel-kernel": {
		kind: "unkernel-kernel",
		filename: "unkernel.wasm",
		license: "GPL-2.0-only",
		sourceRepo: "https://github.com/wasys-dev/unkernel",
		packageName: "@wasys-dev/unkernel-assets",
		packageVersion: "0.1.0",
		packageSubpath: "dist/unkernel.wasm",
		cdnUrl: "https://cdn.jsdelivr.net/npm/@wasys-dev/unkernel-assets@0.1.0/dist/unkernel.wasm",
	},
	"virgl-js": {
		kind: "virgl-js",
		filename: "virgl.mjs",
		license: "GPL-2.0-or-later",
		sourceRepo: "https://github.com/wasys-dev/unkernel",
		packageName: "@wasys-dev/unkernel-assets",
		packageVersion: "0.1.0",
		packageSubpath: "dist/virgl.mjs",
		cdnUrl: "https://cdn.jsdelivr.net/npm/@wasys-dev/unkernel-assets@0.1.0/dist/virgl.mjs",
	},
	"virgl-wasm": {
		kind: "virgl-wasm",
		filename: "virgl.wasm",
		license: "GPL-2.0-or-later",
		sourceRepo: "https://github.com/wasys-dev/unkernel",
		packageName: "@wasys-dev/unkernel-assets",
		packageVersion: "0.1.0",
		packageSubpath: "dist/virgl.wasm",
		cdnUrl: "https://cdn.jsdelivr.net/npm/@wasys-dev/unkernel-assets@0.1.0/dist/virgl.wasm",
	},
	"naga-wasm": {
		kind: "naga-wasm",
		filename: "kwvk-naga.wasm",
		license: "GPL-2.0-or-later",
		sourceRepo: "https://github.com/wasys-dev/unkernel",
		packageName: "@wasys-dev/unkernel-assets",
		packageVersion: "0.1.0",
		packageSubpath: "dist/kwvk-naga.wasm",
		cdnUrl: "https://cdn.jsdelivr.net/npm/@wasys-dev/unkernel-assets@0.1.0/dist/kwvk-naga.wasm",
	},
};

export type AssetSource =
	| string
	| URL
	| Uint8Array
	| ArrayBuffer
	| WebAssembly.Module
	| Response
	| Promise<Response>;

export interface AssetDownloadProgress {
	kind: AssetKind;
	loaded: number;
	total?: number;
}

export type AssetErrorCode = "offline" | "download" | "checksum" | "compile" | "aborted" | "unsupported";

export class AssetError extends Error {
	readonly code: AssetErrorCode;
	readonly kind: AssetKind;
	override readonly cause?: unknown;

	constructor(code: AssetErrorCode, kind: AssetKind, message: string, cause?: unknown) {
		super(message);
		this.name = "AssetError";
		this.code = code;
		this.kind = kind;
		this.cause = cause;
	}
}

export interface AssetResolverOptions {
	baseUrl?: string;
	assets?: Partial<Record<AssetKind, AssetSource>>;
	manifest?: Partial<Record<AssetKind, Partial<AssetDescriptor>>>;
	fetch?: typeof globalThis.fetch;
	readFile?: (src: URL | string) => Promise<Uint8Array | undefined>;
	resolveLocalPackage?: (descriptor: AssetDescriptor) => Promise<Uint8Array | string | URL | undefined>;
	readCache?: (cacheKey: string) => Promise<Uint8Array | undefined>;
	writeCache?: (cacheKey: string, bytes: Uint8Array) => Promise<void>;
	verifySha256?: boolean;
	offline?: boolean;
	allowRemote?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: AssetDownloadProgress) => void;
}

export interface ResolvedAssetBytes {
	readonly descriptor: AssetDescriptor;
	readonly bytes: Uint8Array;
	readonly source: "override" | "local-package" | "cache" | "remote";
	readonly url?: string;
	readonly sha256: string;
}

function readEnv(key: string): string | undefined {
	if (typeof process === "undefined" || !process.env) return undefined;
	const v = process.env[key];
	return v && v.trim() ? v.trim() : undefined;
}

function envTruthy(key: string): boolean {
	const v = readEnv(key)?.toLowerCase();
	return v === "1" || v === "true" || v === "yes";
}

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
}

function isWasmModule(value: unknown): boolean {
	return (
		typeof WebAssembly !== "undefined" &&
		typeof WebAssembly.Module === "function" &&
		value instanceof WebAssembly.Module
	);
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
	if (typeof crypto === "undefined" || !crypto.subtle) {
		throw new Error("WebCrypto crypto.subtle is unavailable for SHA-256 verification");
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export async function verifyAssetSha256(
	kind: AssetKind,
	bytes: Uint8Array,
	expectedHex?: string,
): Promise<string> {
	const actual = await computeSha256Hex(bytes);
	if (expectedHex && actual.toLowerCase() !== expectedHex.toLowerCase()) {
		throw new AssetError(
			"checksum",
			kind,
			`SHA-256 mismatch for asset '${kind}': expected ${expectedHex}, got ${actual}`,
		);
	}
	return actual;
}

export class AssetResolver {
	private readonly opts: AssetResolverOptions;
	private readonly manifest: AssetManifest;

	constructor(opts: AssetResolverOptions = {}) {
		this.opts = opts;
		this.manifest = { ...DEFAULT_ASSET_MANIFEST };
		if (opts.manifest) {
			for (const kind of Object.keys(opts.manifest) as AssetKind[]) {
				const patch = opts.manifest[kind];
				if (patch) {
					if (patch.sha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(patch.sha256)) {
						throw new TypeError(`Invalid manifest patch for '${kind}': sha256 must be 64 hex characters, got ${JSON.stringify(patch.sha256)}`);
					}
					for (const strField of ["filename", "cdnUrl", "packageName", "packageVersion", "packageSubpath", "sourceRepo", "license"] as const) {
						const v = patch[strField];
						if (v !== undefined && (typeof v !== "string" || v.length === 0)) {
							throw new TypeError(`Invalid manifest patch for '${kind}': ${strField} must be a non-empty string, got ${JSON.stringify(v)}`);
						}
					}
					this.manifest[kind] = { ...this.manifest[kind], ...patch, kind };
				}
			}
		}
	}

	getDescriptor(kind: AssetKind): AssetDescriptor {
		return this.manifest[kind];
	}

	describeAssets(): Array<AssetDescriptor & { resolvedUrl: string }> {
		return (Object.keys(this.manifest) as AssetKind[]).map((kind) => ({
			...this.manifest[kind],
			resolvedUrl: this.resolveUrl(kind),
		}));
	}

	private explicitBaseUrl(): string | undefined {
		return this.opts.baseUrl ?? getGlobalAssetConfig().baseUrl ?? readEnv("WASYS_ASSET_BASE_URL");
	}

	resolveUrl(kind: AssetKind, override?: AssetSource): string {
		const desc = this.manifest[kind];
		const src = override ?? this.opts.assets?.[kind];
		if (typeof src === "string") return src;
		if (src instanceof URL) return src.href;

		const base = this.explicitBaseUrl();
		if (base) {
			return `${normalizeBaseUrl(base)}${desc.filename}`;
		}
		return desc.cdnUrl;
	}

	private isOffline(): boolean {
		return (
			this.opts.offline === true ||
			this.opts.allowRemote === false ||
			getGlobalAssetConfig().offline === true ||
			envTruthy("WASYS_OFFLINE")
		);
	}

	private shouldVerifySha256(): boolean {
		if (this.opts.verifySha256 !== undefined) return this.opts.verifySha256;
		const globalVerify = getGlobalAssetConfig().verifySha256;
		return globalVerify ?? true;
	}

	private async fetchUrlBytes(kind: AssetKind, url: string): Promise<Uint8Array> {
		if (this.opts.signal?.aborted) {
			throw new AssetError("aborted", kind, `Asset download aborted for '${kind}'`);
		}
		if (this.opts.readFile) {
			const local = await this.opts.readFile(url);
			if (local) {
				this.opts.onProgress?.({ kind, loaded: local.byteLength, total: local.byteLength });
				return local;
			}
		}
		if (this.isOffline()) {
			throw new AssetError(
				"offline",
				kind,
				`Offline mode blocks remote fetch for '${kind}' (${url}). Provide a local path, Uint8Array, WebAssembly.Module, or install the optional assets package.`,
			);
		}
		const fetchImpl = this.opts.fetch ?? globalThis.fetch;
		if (typeof fetchImpl !== "function") {
			throw new AssetError("download", kind, `fetch() is unavailable to download asset '${kind}' (${url})`);
		}
		let res: Response;
		try {
			res = await fetchImpl(url, { signal: this.opts.signal });
			if (!res.ok) {
				throw new AssetError("download", kind, `HTTP ${res.status} ${res.statusText} fetching '${kind}' from ${url}`);
			}
		} catch (err) {
			if (err instanceof AssetError) throw err;
			if (this.opts.signal?.aborted || (err as Error).name === "AbortError") {
				throw new AssetError("aborted", kind, `Asset download aborted for '${kind}' (${url})`, err);
			}
			throw new AssetError("download", kind, `Network error fetching '${kind}' from ${url}: ${(err as Error).message}`, err);
		}
		let buf: ArrayBuffer;
		try {
			buf = await res.arrayBuffer();
		} catch (err) {
			if (this.opts.signal?.aborted || (err as Error).name === "AbortError") {
				throw new AssetError("aborted", kind, `Asset download aborted for '${kind}' (${url})`, err);
			}
			throw new AssetError("download", kind, `Reading response body for '${kind}' failed: ${(err as Error).message}`, err);
		}
		const bytes = new Uint8Array(buf);
		this.opts.onProgress?.({ kind, loaded: bytes.byteLength, total: bytes.byteLength });
		return bytes;
	}

	async resolveBytes(kind: AssetKind, override?: AssetSource): Promise<ResolvedAssetBytes> {
		if (this.opts.signal?.aborted) {
			throw new AssetError("aborted", kind, `Asset resolution aborted for '${kind}'`);
		}
		const desc = this.manifest[kind];
		const verify = this.shouldVerifySha256();
		const src = override ?? this.opts.assets?.[kind];

		// 1. Explicit override
		if (src !== undefined) {
			if (isWasmModule(src)) {
				throw new AssetError("unsupported", kind, `Expected bytes for '${kind}', got pre-compiled WebAssembly.Module`);
			}
			let bytes: Uint8Array;
			let resolvedUrl: string | undefined;
			if (src instanceof Uint8Array) {
				bytes = src;
			} else if (src instanceof ArrayBuffer) {
				bytes = new Uint8Array(src);
			} else {
				const awaited = src instanceof Promise ? await src : src;
				if (typeof Response !== "undefined" && awaited instanceof Response) {
					if (!awaited.ok) {
						throw new AssetError("download", kind, `HTTP ${awaited.status} for '${kind}' Response`);
					}
					bytes = new Uint8Array(await awaited.arrayBuffer());
					resolvedUrl = awaited.url || undefined;
				} else if (typeof awaited === "string" || awaited instanceof URL) {
					resolvedUrl = awaited instanceof URL ? awaited.href : awaited;
					bytes = await this.fetchUrlBytes(kind, resolvedUrl);
				} else {
					throw new AssetError("unsupported", kind, `Unsupported asset override for '${kind}'`);
				}
			}
			const sha256 = verify ? await verifyAssetSha256(kind, bytes, desc.sha256) : await computeSha256Hex(bytes);
			return { descriptor: desc, bytes, source: "override", url: resolvedUrl, sha256 };
		}

		// 2. Local optional package probe (only when user did not explicitly configure a custom baseUrl)
		if (this.opts.resolveLocalPackage && !this.explicitBaseUrl()) {
			const pkgMatch = await this.opts.resolveLocalPackage(desc);
			if (pkgMatch instanceof Uint8Array) {
				const sha256 = verify ? await verifyAssetSha256(kind, pkgMatch, desc.sha256) : await computeSha256Hex(pkgMatch);
				return { descriptor: desc, bytes: pkgMatch, source: "local-package", sha256 };
			}
			if (typeof pkgMatch === "string" || pkgMatch instanceof URL) {
				const resolvedUrl = pkgMatch instanceof URL ? pkgMatch.href : pkgMatch;
				const bytes = await this.fetchUrlBytes(kind, resolvedUrl);
				const sha256 = verify ? await verifyAssetSha256(kind, bytes, desc.sha256) : await computeSha256Hex(bytes);
				return { descriptor: desc, bytes, source: "local-package", url: resolvedUrl, sha256 };
			}
		}

		// 3. Persistent cache
		const url = this.resolveUrl(kind);
		const cacheKey = `${kind}:${desc.sha256 ?? desc.packageVersion}:${url}`;
		if (this.opts.readCache) {
			const cached = await this.opts.readCache(cacheKey);
			if (cached) {
				try {
					const sha256 = verify ? await verifyAssetSha256(kind, cached, desc.sha256) : await computeSha256Hex(cached);
					return { descriptor: desc, bytes: cached, source: "cache", url, sha256 };
				} catch (err) {
					if (!(err instanceof AssetError) || err.code !== "checksum") throw err;
					// Corrupted cache entry: discard it and fall through to a fresh download.
				}
			}
		}

		// 4. Remote fetch (or local URL via readFile)
		const bytes = await this.fetchUrlBytes(kind, url);
		const sha256 = verify ? await verifyAssetSha256(kind, bytes, desc.sha256) : await computeSha256Hex(bytes);
		if (this.opts.writeCache) {
			await this.opts.writeCache(cacheKey, bytes);
		}
		return { descriptor: desc, bytes, source: "remote", url, sha256 };
	}

	async resolveWasmModule(kind: AssetKind, override?: AssetSource): Promise<WebAssembly.Module> {
		const src = override ?? this.opts.assets?.[kind];
		if (isWasmModule(src)) {
			return src as WebAssembly.Module;
		}
		const url = this.resolveUrl(kind, src);
		const desc = this.manifest[kind];
		const canCacheByUrl = src === undefined || typeof src === "string" || src instanceof URL;
		const key = `${kind}:${desc.sha256 ?? desc.packageVersion}:${url}`;
		if (canCacheByUrl) {
			return getCachedWasmModule(key, async () => {
				const resolved = await this.resolveBytes(kind, src);
				try {
					return await WebAssembly.compile(resolved.bytes as BufferSource);
				} catch (err) {
					throw new AssetError("compile", kind, `Failed to compile Wasm asset '${kind}': ${String(err)}`, err);
				}
			});
		}
		const resolved = await this.resolveBytes(kind, src);
		try {
			return await WebAssembly.compile(resolved.bytes as BufferSource);
		} catch (err) {
			throw new AssetError("compile", kind, `Failed to compile Wasm asset '${kind}': ${String(err)}`, err);
		}
	}

	async resolveDynamicEsm<T = Record<string, unknown>>(kind: AssetKind, override?: AssetSource): Promise<T> {
		const url = this.resolveUrl(kind, override);
		if (this.isOffline() && (url.startsWith("http://") || url.startsWith("https://"))) {
			throw new AssetError(
				"offline",
				kind,
				`Offline mode blocks dynamic ESM import for '${kind}' (${url})`,
			);
		}
		try {
			return (await import(/* @vite-ignore */ url)) as T;
		} catch (err) {
			if (err instanceof AssetError) throw err;
			throw new AssetError("download", kind, `Dynamic ESM import of '${kind}' from ${url} failed: ${(err as Error)?.message ?? String(err)}`, err);
		}
	}
}
