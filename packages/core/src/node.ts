// SPDX-License-Identifier: MIT
// Node.js helpers for @wasys-dev/core: disk cache, local file reading, and optional GPL asset package probing.

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	AssetResolver,
	DEFAULT_ASSET_MANIFEST,
	type AssetDescriptor,
	type AssetKind,
	type AssetResolverOptions,
} from "./assets.ts";
import { getGlobalAssetConfig } from "./registry.ts";

export * from "./index.ts";

export function defaultAssetCacheDir(): string {
	const envDir = process.env.WASYS_CACHE_DIR?.trim();
	if (envDir) return envDir;
	const globalDir = getGlobalAssetConfig().cacheDir;
	if (globalDir) return globalDir;
	if (process.platform === "win32" && process.env.LOCALAPPDATA) {
		return path.join(process.env.LOCALAPPDATA, "wasys", "assets");
	}
	const xdg = process.env.XDG_CACHE_HOME?.trim();
	if (xdg) return path.join(xdg, "wasys", "assets");
	return path.join(os.homedir(), ".cache", "wasys", "assets");
}

function cacheFilenameForKey(cacheKey: string, descriptor?: AssetDescriptor): string {
	const digest = createHash("sha256").update(cacheKey).digest("hex").slice(0, 24);
	let ext = descriptor ? path.extname(descriptor.filename) : "";
	if (!ext) {
		const kind = cacheKey.split(":", 1)[0] as AssetKind;
		const desc = DEFAULT_ASSET_MANIFEST[kind];
		if (desc) ext = path.extname(desc.filename);
	}
	return `${digest}${ext || ".bin"}`;
}

export async function nodeReadLocalFile(src: URL | string): Promise<Uint8Array | undefined> {
	const target = src instanceof URL ? (src.protocol === "file:" ? fileURLToPath(src) : null) : src;
	if (!target) return undefined;
	if (target.startsWith("http://") || target.startsWith("https://")) return undefined;
	const filePath = target.startsWith("file://") ? fileURLToPath(target) : target;
	if (!fs.existsSync(filePath)) return undefined;
	return new Uint8Array(await fsp.readFile(filePath));
}

export async function probeNodeOptionalAssetPackage(descriptor: AssetDescriptor): Promise<URL | undefined> {
	const candidates = [`${descriptor.packageName}/${descriptor.packageSubpath}`];
	if (descriptor.kind === "wasys-kernel" && descriptor.packageName === "@wasys-dev/kernel-assets") {
		// The runtime package keeps the kernel beside dist/, not inside it.
		candidates.push("@wasys-dev/kernel/vmlinux.wasm");
	} else if (descriptor.kind === "unkernel-kernel" && descriptor.packageName === "@wasys-dev/unkernel-assets") {
		candidates.push("unkernel/unkernel.wasm");
	}
	for (const spec of candidates) {
		try {
			const resolved = import.meta.resolve(spec);
			if (resolved) {
				const asPath = resolved.startsWith("file://") ? fileURLToPath(resolved) : resolved;
				if (fs.existsSync(asPath)) {
					return new URL(resolved);
				}
			}
		} catch {
			// Optional package not installed; fall through to cache/remote.
		}
	}
	return undefined;
}

export interface NodeAssetResolverOptions extends AssetResolverOptions {
	cacheDir?: string;
	disableDiskCache?: boolean;
}

export function createNodeAssetResolver(opts: NodeAssetResolverOptions = {}): AssetResolver {
	const cacheDir = opts.cacheDir ?? defaultAssetCacheDir();
	const useDiskCache = opts.disableDiskCache !== true;

	return new AssetResolver({
		...opts,
		readFile: opts.readFile ?? nodeReadLocalFile,
		resolveLocalPackage: opts.resolveLocalPackage ?? probeNodeOptionalAssetPackage,
		readCache:
			opts.readCache ??
			(useDiskCache
				? async (cacheKey: string) => {
						const file = path.join(cacheDir, cacheFilenameForKey(cacheKey));
						if (!fs.existsSync(file)) return undefined;
						return new Uint8Array(await fsp.readFile(file));
					}
				: undefined),
		writeCache:
			opts.writeCache ??
			(useDiskCache
				? async (cacheKey: string, bytes: Uint8Array) => {
						await fsp.mkdir(cacheDir, { recursive: true });
						const file = path.join(cacheDir, cacheFilenameForKey(cacheKey));
						// Atomic write: a unique temp file renamed into place, so
						// concurrent readers and writers never observe a partial
						// .wasm/.js in the cache.
						const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
						try {
							await fsp.writeFile(tmp, bytes);
							await fsp.rename(tmp, file);
						} finally {
							await fsp.rm(tmp, { force: true }).catch(() => {});
						}
					}
				: undefined),
	});
}
