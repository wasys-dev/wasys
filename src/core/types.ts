/**
 * Core types for the `wasys` SDK — designed for drop-in compatibility with
 * `unkernel` while exposing optional `wasys` extensions (multi-arch Wasm JIT,
 * `@wasys-dev/code-arena`, and `@wasys-dev/web-devices`).
 */

import type { AssetResolverOptions, BackendName } from "@wasys-dev/core";
import type { DistroArch } from "./binary.ts";
import type {
	AttachOptions,
	Bluetooth,
	BluetoothOption,
	BluetoothStats,
	ByteDuplex,
	CameraFormat,
	CameraOption,
	CameraStats,
	CommandsOption,
	DisplayStats,
	FsTree,
	GlHost,
	GlOption,
	HostCommand,
	InputStats,
	KernelSnapshot,
	SamplerHandle,
	SamplerInit,
	Vsock,
	KernelTransport,
	MountsOption,
	NetDevice,
	NetPolicy,
	NetTunnel,
	ProfileOptions,
	ProfileReport,
	Pty as TtyPty,
	Serial,
	SerialOption,
	SerialStats,
	Shm,
	ShmStats,
	SnapshotOptions,
	SoundInOption,
	SoundInStats,
	SoundStats,
	TtySessionSnapshot,
	Usb,
	UsbOption,
	UsbStats,
	VaHost,
	VaOption,
	VkPlatform,
	VsockStats,
} from "@wasys-dev/unkernel/core/internals";
import type { KernelJitHandle } from "./jit-host.ts";
import type { NetBackend } from "./net.ts";
import type { OciPullOptions } from "./oci.ts";
import type { Fs as PosixFs } from "./posix-fs.ts";
import type { KernelRuntimeModule } from "./runtime-adapter.ts";
import type { TailscaleClient, TailscaleEvent, TailscaleSpec, tailscaleFromSpec } from "@wasys-dev/unkernel/tailscale";
import type { VsockStats as WasysVsockStats } from "./vsock.ts";

export type { BinaryArch, DistroArch, GuestArch } from "./binary.ts";

export type KernelSource =
	| string
	| URL
	| Uint8Array
	| ArrayBuffer
	| WebAssembly.Module
	| Response
	| Promise<Response>;

export type BytesSource =
	| string
	| URL
	| Uint8Array
	| ArrayBuffer
	| Response
	| Promise<Response>;

export const IRQ_SYNC = 4;

export type BootStage = "memory" | "instantiate" | "start" | "exit";

export type BootFailStage =
	| "download"
	| "compile"
	| "memory"
	| "instantiate"
	| "initrd"
	| "disk"
	| "net"
	| "mount"
	| "support"
	| "aborted"
	| "boot";

export interface DownloadProgress {
	loaded: number;
	total?: number;
}

export type BootProgress =
	| { stage: "worker"; jspi: boolean }
	| { stage: "download"; loaded: number; total?: number }
	| { stage: "compile"; loaded?: number; total?: number }
	| { stage: "compiled"; ms: number; memory64: boolean }
	| { stage: "memory"; memoryMiB?: number }
	| { stage: "instantiate" }
	| { stage: "start"; cmdline?: string }
	| { stage: "boot"; loaded?: number; total?: number };

export interface LoadOptions {
	readFile?: (src: URL | string) => Promise<Uint8Array | undefined> | undefined;
	onProgress?: (p: DownloadProgress) => void;
	signal?: AbortSignal;
	smp?: boolean;
}

export type ExitKind = "halt" | "poweroff" | "restart" | "panic" | "trap" | "fatal" | "stopped" | "exit";

export interface ExitResult {
	kind: ExitKind;
	code: number;
	reason?: string;
}

export interface KernelStats {
	syscalls: number;
	jitBlocksCompiled: number;
	jitExecutions: number;
	stdoutBytes: number;
	stderrBytes: number;
}

export interface BlockStats {
	reads: number;
	writes: number;
	bytesRead: number;
	bytesWritten: number;
}

export interface NetStats {
	rxPackets: number;
	txPackets: number;
	rxBytes: number;
	txBytes: number;
}

export interface LegacyJitStats {
	blocksCompiled: number;
	compileMs: number;
	indirectMisses: number;
	directHits: number;
}

export interface DisplayMode {
	width: number;
	height: number;
	format: "xrgb8888" | "argb8888";
}

export interface DisplaySize {
	width: number;
	height: number;
}

export type DisplayOption = boolean | DisplaySize | (() => DisplaySize);

export interface DisplayFrame {
	width: number;
	height: number;
	data: Uint8ClampedArray;
}

export interface InputState {
	keyboardOpen: boolean;
	mouseOpen: boolean;
}

export interface Evdev {
	key(code: number, pressed: boolean): void;
	mouseMove(dx: number, dy: number): void;
	mouseButton(button: number, pressed: boolean): void;
	wheel(delta: number): void;
}

export interface SoundState {
	rate: number;
	channels: number;
	format: "s16le" | "u8";
}

export interface SoundSink {
	onChunk(pcm: Uint8Array, state: SoundState): void;
	onState?(playing: boolean, state: SoundState): void;
}

export type SoundOption = boolean | SoundSink;

export interface BlockDevice {
	readonly sectorSize: number;
	readonly sizeBytes: number;
	readonly readOnly?: boolean;
	read(offset: number, length: number): Promise<Uint8Array> | Uint8Array;
	write?(offset: number, data: Uint8Array): Promise<void> | void;
	flush?(): Promise<void> | void;
	close?(): Promise<void> | void;
}

export type DiskSpec =
	| { kind: "file"; path: string; readOnly?: boolean }
	| { kind: "http"; url: string; readOnly?: boolean }
	| { kind: "memory"; data?: Uint8Array; sizeBytes?: number; readOnly?: boolean }
	| { kind: "opfs"; name: string; sizeBytes?: number };

export type { NetBackend, NetConnection } from "./net.ts";

export type NetSpec =
	| {
			kind: "net";
			backend:
				| { kind: "direct" }
				| { kind: "wisp"; servers: readonly string[]; headers?: Record<string, string> };
			mtu?: number;
			policy?: NetPolicy;
			hostLoopback?: boolean;
			tunnel?: NetTunnel;
			tailscale?: TailscaleSpec;
	  }
	| {
			kind: "wisp";
			servers: readonly string[];
			headers?: Record<string, string>;
			mtu?: number;
			policy?: NetPolicy;
			hostLoopback?: boolean;
			tunnel?: NetTunnel;
			tailscale?: TailscaleSpec;
	  };

export interface FileStat {
	type: "file" | "dir" | "symlink";
	size: number;
	mode: number;
	mtimeMs: number;
}

export interface HostFsReadHandle {
	read(offset: number, length: number): Promise<Uint8Array> | Uint8Array;
	close(): Promise<void> | void;
}

export interface HostFs {
	readFile(path: string): Promise<Uint8Array> | Uint8Array;
	/** Optional range reader to avoid loading an entire file per virtio-fs chunk. */
	readRange?(path: string, offset: number, length: number): Promise<Uint8Array> | Uint8Array;
	/** Optional handle-based reader so virtio-fs open/read/release reuse a single fd. */
	openRead?(path: string): Promise<HostFsReadHandle> | HostFsReadHandle;
	writeFile(path: string, data: Uint8Array): Promise<void> | void;
	/** Optional range writer to avoid full-file read-modify-write per virtio-fs chunk. */
	writeRange?(path: string, offset: number, data: Uint8Array): Promise<number> | number;
	mkdir(path: string, opts?: { recursive?: boolean }): Promise<void> | void;
	readdir(path: string): Promise<string[]> | string[];
	stat(path: string): Promise<FileStat> | FileStat;
	unlink(path: string): Promise<void> | void;
	rename?(oldPath: string, newPath: string): Promise<void> | void;
	symlink?(target: string, linkPath: string): Promise<void> | void;
	readlink?(path: string): Promise<string> | string;
}

export interface MountOptions {
	readOnly?: boolean;
}

export interface MountHandle {
	readonly path: string;
	readonly readonly: boolean;
	readonly mounted: boolean;
	unmount(): Promise<void>;
}

export interface MountSpec {
	path: string;
	fs: HostFs;
	readOnly?: boolean;
}

export interface ExecOptions {
	env?: Record<string, string>;
	cwd?: string;
	user?: string;
	input?: string | Uint8Array;
	encoding?: "utf8" | "buffer";
	/** The most bytes stdout and stderr may hold, each; beyond it the program gets SIGKILL and exec() rejects with ENOBUFS. Default 64 MiB. */
	maxBuffer?: number;
	signal?: AbortSignal;
}

export interface ExecResult<T extends string | Uint8Array = string> {
	code: number;
	/** The exit status, or null when a signal ended the program. */
	exitCode: number | null;
	/** The signal's number in the guest, or null when the program exited. */
	signal: number | null;
	stdout: T;
	stderr: T;
}

export interface SpawnOptions {
	env?: Record<string, string>;
	cwd?: string;
	user?: string;
	cols?: number;
	rows?: number;
	pty?: boolean;
	/** The guest server's port. Default TTY_PORT (1022). */
	port?: number;
	/** How long to wait for the guest server, in ms: connect retries and the handshake together. Default 30000. */
	timeout?: number;
}

export interface Pty {
	readonly exited: Promise<number>;
	write(data: string | Uint8Array): void;
	resize(cols: number, rows: number): void;
	kill(signal?: string | number): void;
	onData(cb: (data: Uint8Array) => void): () => void;
}

export interface Subprocess {
	readonly exited: Promise<number>;
	write(data: string | Uint8Array): void;
	closeStdin(): void;
	kill(signal?: string | number): void;
	onStdout(cb: (data: Uint8Array) => void): () => void;
	onStderr(cb: (data: Uint8Array) => void): () => void;
}

export interface GpuOptions {
	backend?: "webgl2" | "webgpu" | "swrast";
	virgl?: boolean;
}

export type GpuOption = boolean | GpuOptions;

export interface GpuStats {
	enabled: boolean;
	backend: "webgl2" | "webgpu" | "swrast";
	virgl: boolean;
	framesRendered: number;
}

export interface VkOptions {
	enabled?: boolean;
	naga?: boolean;
}

export type VkOption = boolean | VkOptions;

export interface VkStats {
	enabled: boolean;
	naga: boolean;
	commandsSubmitted: number;
}

export interface VsockOptionConfig {
	bufferSize?: number;
	raw?: {
		onPacket: (pkt: Uint8Array) => void;
		onInit?: (guestCid: number, rxMax: number) => void;
		keep?: readonly string[];
	};
}

export type VsockOption = boolean | VsockOptionConfig;

export interface CodeArenaOption {
	/** Enable `@wasys-dev/code-arena` JIT code cache integration. */
	enabled?: boolean;
	/** Persistent cache key / namespace. */
	cacheKey?: string;
}

export interface WebDevicesOption {
	/** Optional `@wasys-dev/web-devices` bridge config. */
	enabled?: boolean;
}

export interface DistroImage {
	name: string;
	arch: DistroArch;
	path: string;
}

export type DistroSource = string | URL | DiskSpec | BlockDevice | DistroImage;

export interface OciImageOption extends OciPullOptions {
	reference: string;
	mountPath?: string;
	readOnly?: boolean;
}

export type OciKernelOption = string | OciImageOption;

export interface CreateKernelOptions {
	/** Select the userland in the optional base image package. Defaults to x86_64. */
	arch?: DistroArch;
	/** Kernel wasm source (`vmlinux.wasm`). */
	kernel?: KernelSource;
	/** Optional `@wasys-dev/kernel`-compatible runtime module for live booting. */
	runtime?: KernelRuntimeModule;
	/** Optional OCI image reference or pull options to fetch and mount automatically. */
	oci?: OciKernelOption;
	initrd?: BytesSource | null;
	initcpio?: ArrayBufferView | ArrayBuffer | PromiseLike<ArrayBufferView>;
	cmdline?: string;
	memoryMiB?: number;
	memory64?: boolean;
	disks?: Array<BlockDevice | DiskSpec>;
	distro?: DistroSource;
	net?: boolean | NetDevice | NetBackend | NetSpec;
	netTunnel?: NetTunnel;
	jit?: boolean;
	aslr?: boolean;
	cpus?: number;
	display?: DisplayOption;
	onDisplay?: (mode: DisplayMode | null) => void;
	onInput?: (state: InputState) => void;
	sound?: SoundOption;
	soundIn?: SoundInOption;
	vsock?: VsockOption;
	gpu?: GpuOption;
	vk?: VkOption;
	consoleSize?: { cols: number; rows: number };
	onOutput?: (bytes: Uint8Array) => void;
	log?: (msg: string) => void;
	onProgress?: (p: BootProgress) => void;
	signal?: AbortSignal;
	mounts?: MountsOption | Record<string, HostFs | PosixFs | FsTree | { fs: HostFs | PosixFs | FsTree; readOnly?: boolean }> | MountSpec[];
	/** Resume a snapshot instead of booting. */
	restore?: KernelSnapshot;
	/** HTTP cache mode for `kernel` URL fetches. */
	kernelFetch?: { cache?: RequestCache };
	/** Smaller memory sizes to try if `memoryMiB` cannot be allocated. */
	memoryFallbackMiB?: number[];
	/** Swap on compressed zram (`kw.zram=...`). */
	zram?: boolean | number;
	/** Swap on `/data/swapfile` behind zswap (`zswap.enabled=1 kw.swapfile=...`). */
	zswap?: boolean | number;
	/** Host commands exposed on `CMD_PORT`. */
	commands?: CommandsOption;
	/** Enable WASI program execution over vsock. */
	wasi?: boolean;
	/** Virtual camera device options. */
	camera?: CameraOption;
	/** Virtual serial port options. */
	serial?: boolean | number | SerialOption;
	/** Virtual USB passthrough options. */
	usb?: boolean | number | UsbOption;
	/** Virtual Bluetooth HCI options. */
	bluetooth?: boolean | BluetoothOption;
	/** Enable shared-memory file device (`virtio-shm`). */
	shm?: boolean;
	/** OpenGL / VirGL renderer options. */
	gl?: GlOption;
	/** VA-API video decode/encode options. */
	va?: VaOption;
	/** Sampling profiler options. */
	profile?: boolean | ProfileOptions;
	/** Default guest user account for `exec()`/`spawn()` when not overridden. */
	user?: string;
	/** Events from a `net.tailscale` node. */
	onTailscale?: (event: TailscaleEvent) => void;
	/** Callback when a disk flush fails. */
	onDiskError?: (index: number, error: unknown) => void;
	/** `wasys` extension: `@wasys-dev/code-arena` options. */
	codeArena?: boolean | CodeArenaOption;
	/** `wasys` extension: explicit Worker import providers forwarded to `@wasys-dev/kernel`. */
	workerImportProviders?: readonly unknown[];
	/** `wasys` extension: callback for Worker provider messages (e.g. `code_cache_stats`). */
	onWorkerMessage?: (provider: string, message: unknown) => void;
	/** `wasys` extension: `@wasys-dev/web-devices` options. */
	webDevices?: boolean | WebDevicesOption;
	/** `wasys` extension: select execution backend (`"wasys"` default, or `"unkernel"`). */
	backend?: BackendName;
	/** `wasys` extension: on-demand GPL asset resolution (self-hosted `baseUrl`, overrides, offline mode). */
	assets?: AssetResolverOptions;
}

export interface KernelConfig extends Omit<CreateKernelOptions, "initrd"> {
	/** Compiled `vmlinux` (wasm64) or `vmlinux32.wasm` module. */
	module?: WebAssembly.Module;
	/** Initramfs bytes (`null` boots without bundled initrd). */
	initrd?: BytesSource | Uint8Array | null;
	/** Called when boot reaches a stage. */
	onStage?: (stage: BootStage) => void;
}

export interface WorkerKernelOptions extends CreateKernelOptions {
	onStage?: (stage: BootStage) => void;
}

export interface WorkerOption {
	worker?: boolean;
	compileInWorker?: boolean;
	shared?: boolean;
	transferRestore?: boolean;
}

export interface InstanceStats extends KernelStats {
	uptimeMs: number;
	cpus: number;
	compileMs: number;
	block: BlockStats;
	net?: NetStats;
	jit: LegacyJitStats;
	display?: DisplayStats;
	evdev?: InputStats;
	sound?: SoundStats;
	soundIn?: SoundInStats;
	camera?: CameraStats;
	vsock?: WasysVsockStats | VsockStats;
	shm?: ShmStats;
	serial?: SerialStats;
	bluetooth?: BluetoothStats;
	usb?: UsbStats;
	gpu?: GpuStats;
	vk?: VkStats;
}

export interface DistroInfo {
	name: string;
	source: string;
	arch?: DistroArch;
}

export interface KernelHandle {
	readonly cmdline: string;
	readonly distro: DistroInfo | undefined;
	readonly exited: Promise<ExitResult>;
	readonly output: ReadableStream<Uint8Array>;
	readonly input: WritableStream<Uint8Array | string>;
	readonly memoryMiB: number;
	readonly memory64: boolean;
	readonly transport: KernelTransport;
	readonly display: { readonly mode: DisplayMode | null } | undefined;
	readonly evdev: Evdev | undefined;
	readonly sound: { readonly state: SoundState; readonly playing: boolean } | undefined;
	readonly soundIn: { readonly state: SoundState; readonly capturing: boolean } | undefined;
	readonly camera: { readonly format: CameraFormat | null } | undefined;
	readonly gpu: { stats(): GpuStats } | undefined;
	readonly vk: { stats(): VkStats } | undefined;
	readonly vsock: unknown | undefined;
	readonly commands: ReadonlyMap<string, HostCommand>;
	readonly shm: Shm | undefined;
	readonly serial: Serial | undefined;
	readonly bluetooth: Bluetooth | undefined;
	readonly usb: Usb | undefined;
	readonly gl: GlHost | undefined;
	readonly va: VaHost | undefined;
	readonly wasi?: { readonly port?: number; readonly shared?: boolean; readonly stats?: object; close(): void };
	readonly tailscale: TailscaleClient | undefined;
	readonly jit: KernelJitHandle;

	onOutput(listener: (bytes: Uint8Array) => void): () => void;
	write(data: string | Uint8Array): void;
	resize(cols: number, rows: number): void;
	updateDisplaySize(size?: DisplaySize): void;
	frame(out?: Uint8ClampedArray): DisplayFrame | null;
	readFrame(out?: Uint8ClampedArray): Promise<DisplayFrame | null>;
	sync(opts?: { timeout?: number }): Promise<boolean>;
	addCommand(name: string, fn: HostCommand, opts?: { timeout?: number }): Promise<void>;
	removeCommand(name: string, opts?: { timeout?: number }): Promise<void>;
	profile?(opts?: ProfileOptions): Promise<ProfileReport | undefined>;
	snapshot?(opts?: SnapshotOptions): Promise<KernelSnapshot>;
	attach?(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<TtyPty>;
	stop(res?: { code?: number; reason?: string }): Promise<ExitResult>;
	stats(): InstanceStats;

	exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
	exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
	exec(file: string, args?: readonly string[], opts?: ExecOptions): Promise<ExecResult<string> | ExecResult<Uint8Array>>;

	spawn(file: string | undefined, args: readonly string[] | undefined, opts: SpawnOptions & { pty: false }): Promise<Subprocess>;
	spawn(file?: string, args?: readonly string[], opts?: SpawnOptions): Promise<Pty>;

	mount(path: string, fs: HostFs | PosixFs | FsTree, opts?: MountOptions): Promise<MountHandle>;
	umount(path: string): Promise<void>;
	connect?(port: number, opts?: { signal?: AbortSignal }): Promise<ByteDuplex>;
	fetch?(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface SupportReport {
	ok: boolean;
	problems: string[];
	bigint: boolean;
	jspi: boolean;
	wasm: boolean;
	sharedArrayBuffer: boolean;
	memory64: boolean;
	simd: boolean;
	tailCall: boolean;
	atomicsWaitAsync: boolean;
}

export interface Platform {
	readonly name: "node" | "web";
	defaultKernel?(): KernelSource | undefined;
	readFile?: (src: URL | string) => Promise<Uint8Array | undefined> | undefined;
	openDisk?: (src: string, opts?: { readOnly?: boolean }) => Promise<BlockDevice> | BlockDevice;
	defaultMemoryMiB?: () => number;
	createNetBackend?: () => unknown;
	tailscale?: () => Promise<{ tailscaleFromSpec: typeof tailscaleFromSpec }>;
	spawnSampler?: (init: SamplerInit) => SamplerHandle;
	serveWasi?: (
		vsock: Vsock,
		opts?: { log?: (msg: string) => void; port?: number },
	) => { readonly port?: number; readonly shared?: boolean; readonly stats?: object; close(): void };
	vk?: () => VkPlatform;
}
