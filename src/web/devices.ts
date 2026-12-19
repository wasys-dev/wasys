// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The browser device kinds: the persistent "data" disk in IndexedDB or OPFS
// and "http" disks whose overlay is saved in IndexedDB.

import { BaseDisk, CowDisk, HttpBase } from "../core/block.ts";
import {
	coreDevices,
	extendDevices,
	type DataDiskSpec,
	type DeviceContext,
	type DeviceRegistry,
	type HttpDiskSpec,
} from "@wasys-dev/unkernel/core/internals";
import { IdbStore, openDataDisk } from "@wasys-dev/unkernel/web/internals";

function bundledDatadisk(module: WebAssembly.Module): Uint8Array | undefined {
	const sections = WebAssembly.Module.customSections(module, "wasys.datadisk");
	if (sections.length > 0) return new Uint8Array(sections[0]!);
	const legacy = WebAssembly.Module.customSections(module, "unkernel.datadisk");
	if (legacy.length > 0) return new Uint8Array(legacy[0]!);
	return undefined;
}

export const webDevices: DeviceRegistry = extendDevices(coreDevices, {
	disks: {
		async http(spec: HttpDiskSpec, ctx: DeviceContext) {
			const opts = {
				chunkSize: spec.chunkSize,
				prefetch: spec.prefetch,
				ignoreValidator: spec.ignoreValidator,
				cacheTurns: spec.cacheTurns ?? true,
				log: ctx.log,
			};
			if (spec.readOnly) return new BaseDisk(await HttpBase.open(spec.url, { ...opts, strict: true }));
			const base = await HttpBase.open(spec.url, opts);
			const store = spec.persist && typeof indexedDB !== "undefined" ? new IdbStore(spec.persist, { log: ctx.log }) : null;
			return new CowDisk(base, { store, log: ctx.log, onError: (e) => ctx.onDiskError(ctx.index, e) }).open({ onMismatch: "clear" });
		},
		async data(spec: DataDiskSpec, ctx: DeviceContext) {
			const template = spec.template === "bundled" ? bundledDatadisk(ctx.module) : spec.template;
			if (!template) throw new Error("no template (the kernel has no unkernel.datadisk/wasys.datadisk section)");
			const common = { template, name: spec.name, version: spec.version, size: spec.size, log: ctx.log };
			const opfs = spec.backend === "opfs";
			if (spec.mode === "snapshot") {
				if (opfs) throw new Error("the OPFS data disk has no snapshot mode");
				return openDataDisk({ ...common, mode: "snapshot", snapshotLimit: spec.snapshotLimit });
			}
			try {
				return await openDataDisk({ ...common, backend: opfs ? "opfs" : "idb", onError: (e) => ctx.onDiskError(ctx.index, e) });
			} catch (e) {
				const err = e as Error;
				ctx.log(`[host] data disk: not attached persistently: ${err.name}: ${err.message}`);
				const disk = await openDataDisk({ ...common, mode: "snapshot", snapshotLimit: opfs ? -1 : 0 });
				const why =
					err.name === "DataDiskFormatError" || err.name === "DiskInUseError" || err.name === "OpfsUnavailableError"
						? err.message
						: `${opfs ? "OPFS" : "IndexedDB"} failed (${err.name}: ${err.message})`;
				disk.notice = `${why}; this tab's /data is a fresh disk in memory (changes are not saved)`;
				return disk;
			}
		},
	},
});
