#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Command-line entrypoint for booting wasys kernels/distros or inspecting guest binaries.

import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { detectBinaryArch } from "./core/binary.ts";
import type { BinaryArch, GuestArch } from "./core/binary.ts";
import { createKernel, fetchDistro, nodeFs } from "./node.ts";

export interface CliOptions {
	distro?: string;
	arch?: GuestArch;
	kernel?: string;
	initrd?: string;
	cmdline?: string;
	memoryMiB?: number;
	cpus?: number;
	mounts: Array<{ host: string; guest: string }>;
	exec?: string;
	command: string[];
	help: boolean;
	version: boolean;
}

export const CLI_HELP = `wasys — Linux-Wasm kernel & multi-arch guest runner

Usage:
  wasys [options] [--] [command...]

Options:
  --distro <name>        Distro name (alpine, debian, ubuntu, arch)
  --arch <arch>          Guest arch (x86_64, arm64, riscv64, wasm32, wasm64)
  --kernel <path|url>    Path or URL to vmlinux.wasm
  --initrd <path|url>    Path or URL to initrd image
  --cmdline <string>     Kernel command line
  --memory <MiB>         Guest memory size in MiB
  --cpus <n>             Number of virtual CPUs
  --mount <host:guest>   Mount host directory at guest path (repeatable)
  --exec <path>          Inspect/execute a guest ELF or Wasm binary
  -h, --help             Show this help message
  -v, --version          Show version
`;

export function parseCliArgs(argv: string[]): CliOptions {
	const opts: CliOptions = {
		mounts: [],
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
				opts.cmdline = next();
				break;
			case "--memory": {
				const n = Number(next());
				if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid --memory value`);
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
				const idx = spec.indexOf(":");
				if (idx <= 0 || idx === spec.length - 1) {
					throw new Error(`Invalid --mount '${spec}', expected <host:guest>`);
				}
				opts.mounts.push({ host: spec.slice(0, idx), guest: spec.slice(idx + 1) });
				break;
			}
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

	const mounts: Record<string, ReturnType<typeof nodeFs>> = {};
	for (const m of opts.mounts) {
		mounts[m.guest] = nodeFs(m.host);
	}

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
		mounts: Object.keys(mounts).length > 0 ? mounts : undefined,
	});
	vm.onOutput((bytes) => process.stdout.write(bytes));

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

	const { code } = await vm.exited;
	return code;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
	runCli()
		.then((code) => process.exit(code))
		.catch((err) => {
			process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
			process.exit(1);
		});
}
