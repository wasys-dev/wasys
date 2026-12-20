// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/node/platform.ts for wasys.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { DeviceRegistry, DiskSpec } from "@wasys-dev/unkernel/core/internals";
import { BootError } from "../core/load.ts";
import type { SamplerHandle, SamplerInit } from "@wasys-dev/unkernel/core/internals";
import { loadTailscale, serveWasiProgramsWith } from "@wasys-dev/unkernel/core/internals";
import type { Platform } from "../core/types.ts";
import { spawnNodeCpu } from "./cpu.ts";
import { nodeDevices } from "./devices.ts";
import { spawnNodeSampler } from "@wasys-dev/unkernel/node/internals";
import { spawnNodeWorker } from "./worker.ts";

let cachedWasiEntryUrl: URL | undefined;
function resolveWasiEntryUrl(): URL {
	if (cachedWasiEntryUrl) return cachedWasiEntryUrl;
	const req = createRequire(import.meta.url);
	const pkgDir = dirname(req.resolve("@wasys-dev/unkernel/package.json"));
	const jsPath = join(pkgDir, "dist", "node", "wasi-entry.js");
	const tsPath = join(pkgDir, "js", "node", "wasi-entry.ts");
	cachedWasiEntryUrl = pathToFileURL(existsSync(jsPath) ? jsPath : tsPath);
	return cachedWasiEntryUrl;
}

export function spawnNodeWasiWorker() {
	const w = new Worker(resolveWasiEntryUrl(), { name: "wasys-wasi" });
	return {
		post: (msg: unknown, transfer?: Transferable[]) => w.postMessage(msg, transfer as never),
		listen(h: { message: (m: never) => void; error: (e: unknown) => void; exit: () => void }) {
			w.on("message", (m) => h.message(m as never));
			w.on("error", h.error);
			w.on("exit", () => h.exit());
			w.unref();
		},
		terminate: () => void w.terminate(),
		...(typeof (w as { cpuUsage?: () => Promise<{ user: number; system: number }> }).cpuUsage === "function" && {
			cpuUsage: () =>
				(w as { cpuUsage: () => Promise<{ user: number; system: number }> })
					.cpuUsage()
					.then((u) => u.user + u.system),
		}),
	};
}

export const serveNodeWasi: NonNullable<Platform["serveWasi"]> = (vsock, opts) =>
	serveWasiProgramsWith(vsock, { ...opts, spawn: spawnNodeWasiWorker as never });

export interface NodePlatform extends Platform {
	readonly name: "node";
	defaultKernel(): URL;
	readFile: (src: URL | string) => Promise<Uint8Array | undefined> | undefined;
	spawnWorker: typeof spawnNodeWorker;
	spawnCpu: typeof spawnNodeCpu;
	spawnSampler: (init: SamplerInit) => SamplerHandle;
	absoluteUrl: (src: string) => string;
	devices: DeviceRegistry;
	distroSpec: (src: string | URL) => DiskSpec;
	tailscale: typeof loadTailscale;
}

/** A file: URL, or a string without a URL scheme (a path). */
function localPath(src: URL | string): string | undefined {
	if (src instanceof URL) return src.protocol === "file:" ? fileURLToPath(src) : undefined;
	if (src.startsWith("file:")) return fileURLToPath(src);
	return /^[a-z][a-z0-9+.-]+:/i.test(src) ? undefined : src;
}

/** Platform.readFile for Node: file: URLs and paths from disk, anything else fetched. */
export function nodeReadFile(bundledPath?: string): NonNullable<Platform["readFile"]> {
	return (src) => {
		const path = localPath(src);
		if (path === undefined) return undefined;
		return readFile(path).then(
			(b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
			(e: NodeJS.ErrnoException) => {
				const hint =
					e.code === "ENOENT" && path === bundledPath
						? " (the bundled kernel is missing; in a source checkout, build it with kernel/build.sh base)"
						: "";
				throw new BootError("download", `cannot read ${path}: ${e.message}${hint}`, { cause: e });
			},
		);
	};
}

/** A distro path, file: URL or http(s) URL as a read-only disk spec. */
export function nodeDistroSpec(src: string | URL): DiskSpec {
	const path = localPath(src);
	if (path !== undefined) return { kind: "file", path, readOnly: true };
	const url = String(src);
	if (!/^https?:/i.test(url)) {
		throw new BootError("boot", `distro: ${url}: not a file path or an http(s) URL`);
	}
	return { kind: "http", url, readOnly: true };
}

export function nodePlatform(bundledKernel: URL): NodePlatform {
	return {
		name: "node",
		defaultKernel: () => bundledKernel,
		readFile: nodeReadFile(fileURLToPath(bundledKernel)),
		spawnWorker: spawnNodeWorker,
		spawnCpu: spawnNodeCpu,
		spawnSampler: spawnNodeSampler,
		absoluteUrl: (src) => pathToFileURL(resolve(src)).href,
		devices: nodeDevices,
		distroSpec: nodeDistroSpec,
		tailscale: loadTailscale,
		serveWasi: serveNodeWasi,
	};
}
