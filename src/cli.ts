#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Command-line entrypoint for booting wasys kernels/distros or inspecting guest binaries.

import fs from "node:fs";
import fsp from "node:fs/promises";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { BackendName } from "@wasys-dev/core";
import { normalizeDistroArch, type GuestArch } from "./core/binary.ts";
import type { BluetoothOption } from "@wasys-dev/unkernel/core/internals";
import type { CameraOption } from "@wasys-dev/unkernel/core/internals";
import type { KernelSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { SerialOption } from "@wasys-dev/unkernel/core/internals";
import type { ControlState } from "@wasys-dev/unkernel/tailscale";
import type { BlockDevice, CreateKernelOptions, DiskSpec, DistroSource, HostFs, NetSpec, SoundOption } from "./core/types.ts";
import type { UsbOption } from "@wasys-dev/unkernel/core/internals";

nodeModule.enableCompileCache?.();

export interface CliOptions {
	backend?: BackendName;
	assetBaseUrl?: string;
	offline?: boolean;
	distro?: string;
	oci?: string;
	arch?: GuestArch;
	kernel?: string;
	runtime?: string;
	initrd?: string;
	cmdline?: string;
	memoryMiB?: number;
	cpus?: number;
	mounts: Array<{ host: string; guest: string; readOnly?: boolean }>;
	disks: Array<{ path: string; readOnly?: boolean }>;
	noNet?: boolean;
	netWisp?: string;
	netMtu?: number;
	forwards: string[];
	noJit?: boolean;
	noVsock?: boolean;
	aslr?: boolean;
	zram?: boolean;
	zswap?: boolean;
	user?: string;
	data?: string;
	dataTemplate?: string;
	timeoutSec?: number;
	input?: string;
	inputDelayMs?: number;
	test?: boolean;
	size?: { cols: number; rows: number };
	display?: boolean | { width: number; height: number };
	gpu?: boolean;
	worker?: boolean;
	stats?: boolean;
	snapshot?: boolean;
	restore?: string;
	exec?: string;
	profile?: boolean | string;
	profileHz?: number;
	profileInsns?: boolean;
	profileRoot?: string;
	tailscale?: boolean;
	tailscaleAuthkey?: string;
	tailscaleHostname?: string;
	tailscaleState?: string;
	tailscaleExitNode?: string;
	tailscaleAcceptRoutes?: boolean;
	tailscaleLoginServer?: string;
	tailscaleRewrites: string[];
	serials: string[];
	bluetooth?: boolean;
	usbs: string[];
	camera?: boolean | string;
	listFormatsExt?: boolean;
	streamCount?: number;
	streamMmap?: boolean;
	streamTo?: string;
	sound?: boolean;
	soundIn?: boolean;
	soundWav?: string;
	soundInWav?: string;
	shms: string[];
	wasis: string[];
	command: string[];
	help: boolean;
	version: boolean;
}

export const CLI_HELP = `wasys — Linux-Wasm kernel & multi-arch guest runner

Usage:
  wasys [options] [--] [command...]
  wasys --offline --arch arm64 -- uname -m
  wasys --exec ./program -- arg1 arg2

Options:
  --backend <wasys|unkernel>    Execution backend (default: wasys)
  --asset-base-url <url>        Base URL for on-demand GPL kernel/renderer assets
  --offline                     Disable remote asset downloads
  --distro <name>               Distro name (alpine, debian, ubuntu, arch)
  --oci <image>                 Pull & boot OCI image (default arch: x86_64)
  --arch <arch>                 Guest architecture (base images: x86_64, arm64)
  --kernel <path|url>           Path or URL to vmlinux.wasm
  --runtime <path|url>          Path or URL to @wasys-dev/kernel runtime entry
  --initrd <path|url>           Path or URL to initrd image
  --cmdline, --append <string>  Kernel command line
  --memory, --mem <MiB>         Guest memory size in MiB
  --cpus <n>                    Number of virtual CPUs
  --mount <host:guest[:ro]>     Mount host directory at guest path (repeatable)
  --disk <path[:ro]>            Attach disk image (repeatable)
  --no-net                      Disable networking
  --net-wisp <url>              Connect networking to a Wisp server URL
  --net-mtu <n>                 Set guest network MTU
  --forward <spec>              Forward port/socket (repeatable)
  --no-jit                      Disable dynamic JIT execution
  --no-vsock                    Disable virtio-vsock
  --aslr                        Enable guest ASLR
  --zram                        Enable compressed zram swap
  --zswap                       Enable zswap backing swap
  --user <name>                 Guest user name
  --data <path>                 Persistent data disk image path
  --data-template <path>        Template data disk image path
  --timeout <seconds>           Stop the guest after N seconds
  --input <text>                Send initial console input
  --input-delay <ms>            Delay before sending initial input
  --test                        Run in test mode
  --size <COLSxROWS>            Initial console dimensions
  --display[=WxH]               Enable virtio-display
  --gpu                         Enable virtio-gpu
  --worker                      Run kernel in a worker thread
  --stats                       Print exit stats to stderr
  --snapshot                    Enable snapshot support
  --restore <file>              Restore from a snapshot file
  --exec <path>                 Run a local guest ELF or Wasm file with arguments
  --profile[=<path>]            Enable profiler (optional output file)
  --profile-hz <n>              Profiler sampling frequency
  --profile-insns               Enable instruction-level profiling
  --profile-root <dir>          Root directory for symbolization
  --tailscale                   Enable Tailscale networking
  --tailscale-authkey <key>     Tailscale auth key
  --tailscale-hostname <name>   Tailscale node hostname
  --tailscale-state <path>      Tailscale state path
  --tailscale-exit-node <node>  Tailscale exit node
  --tailscale-accept-routes     Accept advertised Tailscale routes
  --tailscale-login-server <u>  Custom Tailscale control server URL
  --tailscale-rewrite <spec>    Tailscale DNS/route rewrite (repeatable)
  --serial <spec>               Attach virtual serial port (repeatable)
  --bluetooth                   Enable virtual Bluetooth HCI
  --usb <spec>                  Attach virtual USB device (repeatable)
  --camera[=<spec>]             Enable virtual camera device
  --list-formats-ext            List extended camera formats
  --stream-count <n>            Camera stream frame count
  --stream-mmap                 Use mmap for camera streaming
  --stream-to <path>            Write camera stream to path
  --sound                       Enable virtual audio output
  --sound-in                    Enable virtual audio input
  --sound-wav <path>            Write audio output to WAV file
  --sound-in-wav <path>         Read audio input from WAV file
  --shm <spec>                  Attach virtio-shm file (repeatable)
  --wasi <spec>                 Expose WASI program over vsock (repeatable)
  -h, --help                    Show this help message
  -v, --version                 Show version
`;

export function parseCliArgs(argv: string[]): CliOptions {
	const opts: CliOptions = {
		mounts: [],
		disks: [],
		forwards: [],
		tailscaleRewrites: [],
		serials: [],
		usbs: [],
		shms: [],
		wasis: [],
		command: [],
		help: false,
		version: false,
	};
	let stopFlags = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (stopFlags) {
			opts.command.push(arg);
			continue;
		}
		if (arg === "--") {
			stopFlags = true;
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			opts.help = true;
			continue;
		}
		if (arg === "-v" || arg === "--version") {
			opts.version = true;
			continue;
		}
		if (arg === "--no-net") {
			opts.noNet = true;
			continue;
		}
		if (arg === "--gpu") {
			opts.gpu = true;
			continue;
		}
		if (arg === "--worker") {
			opts.worker = true;
			continue;
		}
		if (arg === "--stats") {
			opts.stats = true;
			continue;
		}
		if (arg === "--snapshot") {
			opts.snapshot = true;
			continue;
		}
		if (arg === "--no-jit") {
			opts.noJit = true;
			continue;
		}
		if (arg === "--offline") {
			opts.offline = true;
			continue;
		}
		if (arg === "--backend") {
			opts.backend = argv[++i] as BackendName;
			continue;
		}
		if (arg.startsWith("--backend=")) {
			opts.backend = arg.slice("--backend=".length) as BackendName;
			continue;
		}
		if (arg === "--asset-base-url") {
			opts.assetBaseUrl = argv[++i];
			continue;
		}
		if (arg.startsWith("--asset-base-url=")) {
			opts.assetBaseUrl = arg.slice("--asset-base-url=".length);
			continue;
		}
		if (arg === "--no-vsock") {
			opts.noVsock = true;
			continue;
		}
		if (arg === "--aslr") {
			opts.aslr = true;
			continue;
		}
		if (arg === "--zram") {
			opts.zram = true;
			continue;
		}
		if (arg === "--zswap") {
			opts.zswap = true;
			continue;
		}
		if (arg === "--test") {
			opts.test = true;
			continue;
		}
		if (arg === "--profile" || arg.startsWith("--profile=")) {
			const val = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : "";
			opts.profile = val || true;
			continue;
		}
		if (arg === "--profile-insns") {
			opts.profileInsns = true;
			continue;
		}
		if (arg === "--tailscale") {
			opts.tailscale = true;
			continue;
		}
		if (arg === "--tailscale-accept-routes") {
			opts.tailscaleAcceptRoutes = true;
			continue;
		}
		if (arg === "--bluetooth") {
			opts.bluetooth = true;
			continue;
		}
		if (arg === "--camera" || arg.startsWith("--camera=")) {
			const val = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : "";
			opts.camera = val || true;
			continue;
		}
		if (arg === "--list-formats-ext") {
			opts.listFormatsExt = true;
			continue;
		}
		if (arg === "--stream-mmap") {
			opts.streamMmap = true;
			continue;
		}
		if (arg === "--sound") {
			opts.sound = true;
			continue;
		}
		if (arg === "--sound-in") {
			opts.soundIn = true;
			continue;
		}
		if (arg === "--display" || arg.startsWith("--display=")) {
			const val = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : "";
			if (!val) {
				opts.display = true;
			} else {
				const m = /^(\d+)x(\d+)$/i.exec(val);
				if (!m) throw new Error(`Invalid --display value '${val}', expected WxH`);
				opts.display = { width: Number(m[1]), height: Number(m[2]) };
			}
			continue;
		}
		const next = (): string => {
			if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
			return argv[++i]!;
		};
		switch (arg) {
			case "--distro":
				opts.distro = next();
				break;
			case "--oci":
				opts.oci = next();
				break;
			case "--arch":
				opts.arch = next() as GuestArch;
				break;
			case "--kernel":
				opts.kernel = next();
				break;
			case "--runtime":
				opts.runtime = next();
				break;
			case "--initrd":
				opts.initrd = next();
				break;
			case "--cmdline":
			case "--append":
				opts.cmdline = next();
				break;
			case "--memory":
			case "--mem": {
				const n = Number(next());
				if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${arg} value`);
				opts.memoryMiB = n;
				break;
			}
			case "--cpus": {
				const n = Number(next());
				if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid --cpus value`);
				opts.cpus = n;
				break;
			}
			case "--mount": {
				const spec = next();
				const parts = spec.split(":");
				if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) {
					throw new Error(`Invalid --mount '${spec}', expected <host:guest[:ro]>`);
				}
				if (parts.length === 3 && parts[2] !== "ro") {
					throw new Error(`Invalid --mount mode '${parts[2]}', expected 'ro'`);
				}
				opts.mounts.push({ host: parts[0], guest: parts[1], readOnly: parts[2] === "ro" });
				break;
			}
			case "--disk": {
				const spec = next();
				const ro = spec.endsWith(":ro");
				const diskPath = ro ? spec.slice(0, -3) : spec;
				if (!diskPath) throw new Error(`Invalid --disk '${spec}'`);
				opts.disks.push({ path: diskPath, readOnly: ro });
				break;
			}
			case "--net-wisp":
				opts.netWisp = next();
				break;
			case "--timeout": {
				const n = Number(next());
				if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid --timeout value`);
				opts.timeoutSec = n;
				break;
			}
			case "--input":
				opts.input = next();
				break;
			case "--size": {
				const spec = next();
				const m = /^(\d+)x(\d+)$/i.exec(spec);
				if (!m) throw new Error(`Invalid --size '${spec}', expected COLSxROWS`);
				opts.size = { cols: Number(m[1]), rows: Number(m[2]) };
				break;
			}
			case "--restore":
				opts.restore = next();
				break;
			case "--exec":
				opts.exec = next();
				break;
			case "--net-mtu": {
				const n = Number(next());
				if (!Number.isInteger(n) || n <= 0) throw new Error("Invalid --net-mtu value");
				opts.netMtu = n;
				break;
			}
			case "--forward":
				opts.forwards.push(next());
				break;
			case "--user":
				opts.user = next();
				break;
			case "--data":
				opts.data = next();
				break;
			case "--data-template":
				opts.dataTemplate = next();
				break;
			case "--input-delay": {
				const n = Number(next());
				if (!Number.isFinite(n) || n < 0) throw new Error("Invalid --input-delay value");
				opts.inputDelayMs = n;
				break;
			}
			case "--profile-hz": {
				const n = Number(next());
				if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --profile-hz value");
				opts.profileHz = n;
				break;
			}
			case "--profile-root":
				opts.profileRoot = next();
				break;
			case "--tailscale-authkey":
				opts.tailscale = true;
				opts.tailscaleAuthkey = next();
				break;
			case "--tailscale-hostname":
				opts.tailscale = true;
				opts.tailscaleHostname = next();
				break;
			case "--tailscale-state":
				opts.tailscale = true;
				opts.tailscaleState = next();
				break;
			case "--tailscale-exit-node":
				opts.tailscale = true;
				opts.tailscaleExitNode = next();
				break;
			case "--tailscale-login-server":
				opts.tailscale = true;
				opts.tailscaleLoginServer = next();
				break;
			case "--tailscale-rewrite":
				opts.tailscale = true;
				opts.tailscaleRewrites.push(next());
				break;
			case "--serial":
				opts.serials.push(next());
				break;
			case "--usb":
				opts.usbs.push(next());
				break;
			case "--stream-count": {
				const n = Number(next());
				if (!Number.isInteger(n) || n <= 0) throw new Error("Invalid --stream-count value");
				opts.streamCount = n;
				break;
			}
			case "--stream-to":
				opts.streamTo = next();
				break;
			case "--sound-wav":
				opts.sound = true;
				opts.soundWav = next();
				break;
			case "--sound-in-wav":
				opts.soundIn = true;
				opts.soundInWav = next();
				break;
			case "--shm":
				opts.shms.push(next());
				break;
			case "--wasi":
				opts.wasis.push(next());
				break;
			default:
				if (arg.startsWith("-")) {
					throw new Error(`Unknown option: ${arg}`);
				}
				opts.command.push(arg);
				break;
		}
	}
	return opts;
}

export function buildKernelOptionsFromCli(
	opts: CliOptions,
	extras: {
		distro?: DistroSource;
		initcpio?: Uint8Array;
		runtime?: CreateKernelOptions["runtime"];
		mounts?: Record<string, HostFs>;
		disks?: Array<BlockDevice | DiskSpec>;
		restore?: KernelSnapshot;
		tailscaleState?: ControlState;
		sound?: SoundOption;
		camera?: CameraOption;
		serial?: SerialOption;
		usb?: UsbOption;
		bluetooth?: BluetoothOption;
	} = {},
): CreateKernelOptions {
	let cmdline = opts.cmdline;
	if (opts.user && !(cmdline && /(?:^|\s)kw\.user=/.test(cmdline))) {
		cmdline = cmdline ? `${cmdline} kw.user=${opts.user}` : `kw.user=${opts.user}`;
	}

	let net: NetSpec | undefined;
	if (!opts.noNet && (opts.netWisp || opts.netMtu !== undefined || opts.tailscale)) {
		net = {
			kind: "net",
			backend: opts.netWisp ? { kind: "wisp", servers: [opts.netWisp] } : { kind: "direct" },
			...(opts.netMtu !== undefined ? { mtu: opts.netMtu } : {}),
			...(opts.tailscale
				? {
						tailscale: {
							authKey: opts.tailscaleAuthkey || process.env.TS_AUTHKEY || undefined,
							controlURL: opts.tailscaleLoginServer,
							hostname: opts.tailscaleHostname ?? "unkernel",
							acceptRoutes: opts.tailscaleAcceptRoutes,
							exitNode: opts.tailscaleExitNode || undefined,
							guestAddress: opts.tailscaleRewrites.length === 0,
							...(extras.tailscaleState ? { state: extras.tailscaleState } : {}),
						},
					}
				: {}),
		};
	}

	return {
		backend: opts.backend,
		arch: opts.arch,
		user: opts.user,
		assets:
			opts.assetBaseUrl || opts.offline
				? {
						...(opts.assetBaseUrl ? { baseUrl: opts.assetBaseUrl } : {}),
						...(opts.offline ? { offline: true } : {}),
					}
				: undefined,
		distro: extras.distro,
		oci: opts.oci ? { reference: opts.oci, arch: normalizeDistroArch(opts.arch) as Exclude<ReturnType<typeof normalizeDistroArch>, "wasm"> } : undefined,
		kernel: opts.kernel,
		runtime: extras.runtime,
		initcpio: extras.initcpio,
		initrd: opts.initrd,
		cmdline,
		memoryMiB: opts.memoryMiB,
		cpus: opts.cpus,
		disks: extras.disks && extras.disks.length > 0 ? extras.disks : undefined,
		net,
		jit: opts.noJit ? false : undefined,
		vsock: opts.noVsock ? false : undefined,
		aslr: opts.aslr,
		zram: opts.zram,
		zswap: opts.zswap,
		sound: extras.sound !== undefined ? extras.sound : opts.sound || opts.soundIn || opts.soundWav || opts.soundInWav ? true : undefined,
		bluetooth: extras.bluetooth !== undefined ? extras.bluetooth : opts.bluetooth ? {} : undefined,
		camera: extras.camera !== undefined ? extras.camera : opts.camera ? true : undefined,
		serial: extras.serial !== undefined ? extras.serial : opts.serials.length > 0 ? {} : undefined,
		usb: extras.usb !== undefined ? extras.usb : opts.usbs.length > 0 ? {} : undefined,
		shm: opts.shms.length > 0 ? true : undefined,
		wasi: opts.wasis.length > 0 ? true : undefined,
		display: opts.display,
		gpu: opts.gpu,
		consoleSize: opts.size,
		mounts: extras.mounts && Object.keys(extras.mounts).length > 0 ? extras.mounts : undefined,
		restore: extras.restore,
	};
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
	const opts = parseCliArgs(argv);
	if (opts.help) {
		process.stdout.write(CLI_HELP);
		return 0;
	}
	if (opts.version) {
		const pkgPath = new URL("../package.json", import.meta.url);
		const pkg = JSON.parse(await fsp.readFile(pkgPath, "utf8")) as { version?: string };
		process.stdout.write(`wasys ${pkg.version ?? "0.0.0"}\n`);
		return 0;
	}

	const {
		MemoryFs,
		FakeGattCentral,
		FakeSerialBackend,
		FakeUsbBackend,
		VirtualLeController,
		cliCamera,
		cliSound,
		createImageFromKwsparse,
		createInProcessWorkerTransport,
		createKernel,
		createWorkerKernel,
		decodeKernelSnapshot,
		detectBinaryArch,
		fakeDemoPeripheral,
		fetchDistro,
		formatProfile,
		nodeFs,
		openDisk,
	} = await import("./node/cli-imports.ts");

	const mounts: Record<string, ReturnType<typeof nodeFs>> = {};
	for (const m of opts.mounts) {
		mounts[m.guest] = nodeFs(m.host, { readOnly: m.readOnly });
	}
	const disks: Array<BlockDevice | DiskSpec> = opts.disks.map((d) =>
		opts.snapshot
			? { kind: "file", path: d.path, readOnly: d.readOnly, snapshot: true }
			: openDisk(d.path, { readOnly: d.readOnly }),
	);
	if (opts.data) {
		if (opts.dataTemplate && !fs.existsSync(opts.data)) {
			await createImageFromKwsparse(opts.data, await fsp.readFile(opts.dataTemplate));
		}
		disks.push(openDisk(opts.data));
	}

	const hostLog = (msg: string) => process.stderr.write(`${msg}\n`);
	const cam = opts.camera
		? cliCamera(opts.camera === "h264" ? "h264" : true, hostLog)
		: undefined;
	const snd = opts.soundWav
		? cliSound(opts.soundWav, Boolean(opts.sound), hostLog)
		: undefined;
	const serial = opts.serials.length > 0 ? { attach: opts.serials.map(() => new FakeSerialBackend()) } : undefined;
	const usb = opts.usbs.length > 0 ? { attach: opts.usbs.map(() => new FakeUsbBackend()) } : undefined;
	const bluetooth = opts.bluetooth
		? { attach: new VirtualLeController({ central: new FakeGattCentral([fakeDemoPeripheral()]) }) }
		: undefined;

	let restore: KernelSnapshot | undefined;
	if (opts.restore) {
		const snapBytes = new Uint8Array(await fsp.readFile(opts.restore));
		restore = decodeKernelSnapshot(snapBytes);
	}

	let tailscaleState: ControlState | undefined;
	if (opts.tailscaleState && fs.existsSync(opts.tailscaleState)) {
		const raw = await fsp.readFile(opts.tailscaleState, "utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (e) {
			throw new Error(`invalid tailscale state JSON in ${opts.tailscaleState}: ${(e as Error).message}`);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`invalid tailscale state in ${opts.tailscaleState}: expected a JSON object`);
		}
		tailscaleState = parsed as ControlState;
	}

	let binary: InstanceType<typeof MemoryFs> | undefined;
	let guestFile: string | undefined;
	if (opts.exec) {
		if (mounts["/host-bin"]) throw new Error("--exec reserves /host-bin");
		const bytes = new Uint8Array(await fsp.readFile(opts.exec));
		const arch = detectBinaryArch(bytes);
		if (arch === "unknown") throw new Error("--exec requires an ELF or Wasm binary");
		if (arch !== "wasm") opts.arch ??= arch;
		// Expose only the requested program, without sharing its host directory.
		binary = new MemoryFs();
		const name = path.basename(opts.exec);
		binary.writeFile("/" + name, bytes, { mode: 0o755 });
		guestFile = "/host-bin/" + name;
	}

	const distro = opts.distro
		? await fetchDistro(opts.distro, { arch: normalizeDistroArch(opts.arch) })
		: undefined;
	if (distro && !distro.path.startsWith("http://") && !distro.path.startsWith("https://") && fs.existsSync(distro.path)) {
		disks.unshift(openDisk(distro.path, { readOnly: true }));
	}

	const runtimeSpec = opts.runtime ?? process.env.WASYS_KERNEL_RUNTIME;
	const runtime = runtimeSpec
		? ((await import(
				runtimeSpec.startsWith("file:") || runtimeSpec.startsWith("http://") || runtimeSpec.startsWith("https://")
					? runtimeSpec
					: pathToFileURL(path.resolve(runtimeSpec)).href,
			)) as CreateKernelOptions["runtime"])
		: undefined;

	const initcpio =
		opts.initrd && !opts.initrd.startsWith("http://") && !opts.initrd.startsWith("https://") && fs.existsSync(opts.initrd)
			? new Uint8Array(await fsp.readFile(opts.initrd))
			: undefined;

	const kernelOpts = buildKernelOptionsFromCli(opts, {
		distro,
		initcpio,
		runtime,
		mounts,
		disks,
		restore,
		tailscaleState,
		sound: snd ? (snd.option as SoundOption) : undefined,
		camera: cam && cam.option ? cam.option : undefined,
		serial,
		usb,
		bluetooth,
	});
	if (binary) kernelOpts.mounts = { ...mounts, "/host-bin": binary };
	const vm = opts.worker
		? await createWorkerKernel(createInProcessWorkerTransport((kOpts) => createKernel(kOpts)), kernelOpts)
		: await createKernel(kernelOpts);
	const hasCommand = guestFile !== undefined || opts.command.length > 0;
	const script = !hasCommand && !process.stdin.isTTY && opts.input === undefined &&
		!opts.noVsock && !opts.kernel && !opts.initrd && !opts.restore;
	const useAgent = !opts.noVsock && (hasCommand || !!process.stdin.isTTY || !!opts.input || script);
	if (!useAgent) vm.onOutput(bytes => process.stdout.write(bytes));

	let timer: ReturnType<typeof setTimeout> | undefined;
	let inputTimer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	let commandCode: number | undefined;
	if (opts.timeoutSec !== undefined) {
		timer = setTimeout(() => {
			timedOut = true;
			void vm.stop();
		}, opts.timeoutSec * 1000);
	}

	try {
		if ((hasCommand || script) && useAgent) {
			// The base image serves commands over vsock. Send argv separately,
			// including shell metacharacters and empty arguments.
			const args = script ? ["-s"] : guestFile ? opts.command : opts.command.length === 1
				? ["-c", opts.command[0]!]
				: ["-c", '"$@"', "wasys", ...opts.command];
			const input = script ? await (await import("node:stream/consumers")).buffer(process.stdin) : opts.input;
			const result = await vm.exec(guestFile ?? "/bin/sh", args, { input, encoding: "buffer" });
			process.stdout.write(result.stdout);
			process.stderr.write(result.stderr);
			commandCode = result.code;
		} else if (useAgent) {
			const pty = await vm.spawn("/bin/sh", [], {
				cols: opts.size?.cols ?? process.stdout.columns ?? 80,
				rows: opts.size?.rows ?? process.stdout.rows ?? 24,
			});
			const forward = (chunk: Buffer) => pty.write(chunk);
			const resize = () => pty.resize(process.stdout.columns, process.stdout.rows);
			const unsubscribe = pty.onData(bytes => process.stdout.write(bytes));
			const wasRaw = process.stdin.isRaw;
			try {
				if (process.stdin.isTTY) {
					process.stdin.setRawMode(true);
					process.stdin.on("data", forward);
					process.stdout.on("resize", resize);
				}
				if (opts.input) inputTimer = setTimeout(() => pty.write(opts.input!), opts.inputDelayMs ?? 0);
				commandCode = await pty.exited;
			} finally {
				unsubscribe();
				if (process.stdin.isTTY) {
					process.stdin.off("data", forward);
					process.stdin.pause();
					process.stdin.setRawMode(wasRaw);
					process.stdout.off("resize", resize);
				}
			}
		} else {
			if (guestFile) throw new Error("--exec requires vsock");
			if (opts.input) inputTimer = setTimeout(() => vm.write(opts.input!), opts.inputDelayMs ?? 0);
			if (hasCommand) vm.write(`${opts.command.join(" ")}; poweroff\n`);
			const raw = process.stdin.isTTY && !hasCommand;
			const wasRaw = process.stdin.isRaw;
			const forward = (chunk: Buffer) => vm.write(chunk);
			try {
				if (raw) {
					process.stdin.setRawMode(true);
					process.stdin.on("data", forward);
				}
				await vm.exited;
			} finally {
				if (raw) {
					process.stdin.off("data", forward);
					process.stdin.pause();
					process.stdin.setRawMode(wasRaw);
				}
			}
		}
	} catch (error) {
		if (!timedOut) throw error;
	} finally {
		if (timer) clearTimeout(timer);
		if (inputTimer) clearTimeout(inputTimer);
		cam?.close();
		snd?.close();
		await vm.stop();
	}
	const exit = await vm.exited;
	if (opts.profile) {
		try {
			const prof = await vm.profile?.({ hz: opts.profileHz });
			if (prof) {
				const formatted = formatProfile(prof);
				if (typeof opts.profile === "string") {
					await fsp.writeFile(opts.profile, formatted);
				} else {
					process.stderr.write(`${formatted}\n`);
				}
			}
		} catch {
			// Kernel already exited without active profiler support.
		}
	}
	if (opts.stats) {
		process.stderr.write(`[wasys] exit=${exit.code} kind=${exit.kind} reason=${exit.reason}\n`);
	}
	return timedOut ? 124 : (commandCode ?? exit.code);
}

function isCliEntrypoint(): boolean {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isCliEntrypoint()) {
	runCli()
		.then((code) => process.exit(code))
		.catch((err) => {
			process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
			process.exit(1);
		});
}
