// Re-exported from @wasys-dev/unkernel (pure MIT) + local devices-registry types.
export {
	DistroDisk,
	distroSpecOf,
	openDisks,
	openDistro,
	probeDistro,
	readOnlySpec,
	type DistroIndex,
	type DistroIndexEntry,
	type DistroInfo,
	type DistroSource,
} from "@wasys-dev/unkernel/core/internals";

export {
	DEVICE_SPEC_VERSION,
	buildDisks,
	closeDisk,
	isDiskSpec,
	type DataDiskSpec,
	type DeviceContext,
	type DeviceRegistry,
	type DiskSpec,
	type FileDiskSpec,
	type HttpDiskSpec,
	type SkippedDisk,
} from "./devices-registry.ts";
