// SPDX-License-Identifier: MIT
// Re-exported from @wasys-dev/unkernel/core/internals so FsError and POSIX Fs types
// share a single runtime identity across wasys and @wasys-dev/unkernel.

export {
	ERRNO,
	FS_DEFAULT_OWNER,
	FsError,
} from "@wasys-dev/unkernel/core/internals";
export type {
	Fs,
	FsAttr,
	FsDirEntry,
	FsFile,
	FsFileType,
	FsOpenFlags,
	FsSetAttr,
	FsStatFs,
	MaybePromise,
} from "@wasys-dev/unkernel/core/internals";
