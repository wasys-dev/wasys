#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Command-line entrypoint for booting wasys kernels/distros or inspecting guest binaries.

import fs from "node:fs";
import fsp from "node:fs/promises";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BinaryArch, GuestArch } from "./core/binary.ts";

nodeModule.enableCompileCache?.();

export interface CliOptions {
	distro?: string;
	arch?: GuestArch;
	kernel?: string;
	initrd?: string;
	cmdline?: string;
	memoryMiB?: number;
	cpus?: number;
	mounts: Array<{ host: string; guest: string; readOnly?: boolean }>;
	disks: Array<{ path: string; readOnly?: boolean }>;
	noNet?: boolean;
	netWisp?: string;
	timeoutSec?: number;
	input?: string;
	size?: { cols: number; rows: number };
	display?: boolean | { width: number; height: number };
	gpu?: boolean;
	worker?: boolean;
	stats?: boolean;
	snapshot?: boolean;
	restore?: string;
	exec?: string;
	command: string[];
	help: boolean;
	version: boolean;
}

export const CLI_HELP = `wasys — Linux-Wasm kernel & multi-arch guest runner

Usage:
  wasys [options] [--] [command...]

Options:
  --distro <name>               Distro name (alpine, debian, ubuntu, arch)
  --arch <arch>                 Guest arch (x86_64, arm64, riscv64, wasm32, wasm64)
  --kernel <path|url>           Path or URL to vmlinux.wasm
  --initrd <path|url>           Path or URL to initrd image
  --cmdline, --append <string>  Kernel command line
  --memory, --mem <MiB>         Guest memory size in MiB
  --cpus <n>                    Number of virtual CPUs
  --mount <host:guest[:ro]>     Mount host directory at guest path (repeatable)
  --disk <path[:ro]>            Attach disk image (repeatable)
  --no-net                      Disable networking
  --net-wisp <url>              Connect networking to a Wisp server URL
  --timeout <seconds>           Stop the guest after N seconds
  --input <text>                Send initial console input
  --size <COLSxROWS>            Initial console dimensions
  --display[=WxH]               Enable virtio-display
  --gpu                         Enable virtio-gpu
  --worker                      Run kernel in a worker thread
  --stats                       Print exit stats to stderr
  --snapshot                    Enable snapshot support
  --restore <file>              Restore from a snapshot file
  --exec <path>                 Inspect/execute a guest ELF or Wasm binary
  -h, --help                    Show this help message
  -v, --version                 Show version
`;

export function parseCliArgs(argv: string[]): CliOptions {
	const opts: CliOptions = {
		mounts: [],
		disks: [],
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
			case "--arch":
				opts.arch = next() as GuestArch;
				break;
			case "--kernel":
				opts.kernel = next();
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

	const { createKernel, detectBinaryArch, fetchDistro, nodeFs, openDisk } = await import("./node/cli-imports.ts");

	const mounts: Record<string, ReturnType<typeof nodeFs>> = {};
	for (const m of opts.mounts) {
		mounts[m.guest] = nodeFs(m.host, { readOnly: m.readOnly });
	}
	const disks = opts.disks.map((d) => openDisk(d.path, { readOnly: d.readOnly }));

	let detectedArch: BinaryArch | undefined;
	if (opts.exec) {
		const binBytes = new Uint8Array(await fsp.readFile(opts.exec));
		detectedArch = opts.arch ?? detectBinaryArch(binBytes);
		if (detectedArch === "wasm" && !opts.kernel) {
			mounts["/host-bin"] ??= nodeFs(path.dirname(path.resolve(opts.exec)), { readOnly: true });
		}
	}

	const distro = opts.distro
		? await fetchDistro(opts.distro, opts.arch ? { arch: opts.arch as "x86_64" | "arm64" | "riscv64" } : undefined)
		: undefined;

	const vm = await createKernel({
		distro,
		kernel: opts.kernel,
		initrd: opts.initrd,
		cmdline: opts.cmdline,
		memoryMiB: opts.memoryMiB,
		cpus: opts.cpus,
		disks: disks.length > 0 ? disks : undefined,
		net: opts.noNet ? undefined : opts.netWisp ? { kind: "net", backend: { kind: "wisp", servers: [opts.netWisp] } } : undefined,
		display: opts.display,
		gpu: opts.gpu,
		consoleSize: opts.size,
		mounts: Object.keys(mounts).length > 0 ? mounts : undefined,
	});
	vm.onOutput((bytes) => process.stdout.write(bytes));

	let timer: ReturnType<typeof setTimeout> | undefined;
	if (opts.timeoutSec !== undefined) {
		timer = setTimeout(() => {
			void vm.stop();
		}, opts.timeoutSec * 1000);
	}

	if (opts.input) {
		vm.write(opts.input);
	}
	if (opts.command.length > 0) {
		vm.write(`${opts.command.join(" ")}; poweroff\n`);
	} else if (detectedArch && opts.exec) {
		const guestCmd = detectedArch !== "wasm" && detectedArch !== "unknown"
			? `wafex ${opts.exec}`
			: opts.exec;
		vm.write(`${guestCmd}; poweroff\n`);
	} else if (process.stdin.isTTY) {
		process.stdin.setRawMode?.(true);
		process.stdin.resume();
		process.stdin.on("data", (chunk) => vm.write(chunk));
	}

	const exit = await vm.exited;
	if (timer) clearTimeout(timer);
	if (opts.stats) {
		process.stderr.write(`[wasys] exit=${exit.code} kind=${exit.kind} reason=${exit.reason}\n`);
	}
	return exit.code;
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
