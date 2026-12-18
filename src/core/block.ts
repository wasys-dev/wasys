// Re-exported from @wasys-dev/unkernel (pure MIT).
export {
	BaseDisk,
	BlockHost,
	CowDisk,
	DIRECT_COUNTER_WORDS,
	DirectBlocks,
	F_ANY_CPU,
	F_DISCARD,
	F_FLUSH,
	F_RO,
	F_WRITE_ZEROES,
	FlushTracker,
	HttpBase,
	IRQ_BLOCK,
	MAX_DEVS,
	SUBMIT_DEFER,
	SparseBase,
	ZERO_BLOCK,
	ZeroBase,
	decodeOverlay,
	encodeOverlay,
	gather,
	isReadOnlyDisk,
	readDistroHeader,
	scatter,
	type BlockDevice,
	type BlockStats,
	type CowDiskOptions,
	type CowDiskStats,
	type DirectDisk,
	type DirectReadSpec,
	type DirectReader,
	type DiskBase,
	type DiskSnapshotState,
	type DistroHeader,
	type HttpBaseOptions,
	type HttpBaseStats,
	type MaybePromise,
	type OverlayStore,
	type StoreIndex,
} from "@wasys-dev/unkernel/core/internals";

export interface BlockKernel {
	dv(): DataView;
	u8(): Uint8Array;
	irqAddr?: number;
	setIrqBits(bits: number): void;
	wake(): void;
	log(msg: string): void;
}
