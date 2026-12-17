import { detectBinaryArch } from "./binary.ts";
import type { BinaryArch, ExecOptions, ExecResult, GuestArch, KernelHandle } from "./types.ts";

export interface BinaryExecutionPlan {
	format: BinaryArch;
	needsEmulation: boolean;
	interpreterPath?: string;
	argv: string[];
}

export interface RunBinaryOptions extends ExecOptions {
	fexPath?: string;
	binfmtMisc?: boolean;
}

/**
 * Compute an execution plan for an arbitrary binary (Wasm32/Wasm64 or ELF
 * x86_64/x86_32/arm64/arm32/riscv64/riscv32). Native Wasm and `binfmt_misc`
 * targets execute directly; otherwise cross-arch ELFs route through `wafex`.
 */
export function planBinaryExecution(
	bytes: Uint8Array,
	pathInGuest: string,
	args: readonly string[] = [],
	opts: { fexPath?: string; binfmtMisc?: boolean } = {},
): BinaryExecutionPlan {
	const format = detectBinaryArch(bytes);
	if (format === "wasm" || format === "unknown" || opts.binfmtMisc) {
		return {
			format,
			needsEmulation: format !== "wasm" && format !== "unknown",
			argv: [pathInGuest, ...args],
		};
	}
	const fexPath = opts.fexPath ?? "/FEX";
	return {
		format,
		needsEmulation: true,
		interpreterPath: fexPath,
		argv: [fexPath, "--", pathInGuest, ...args],
	};
}

export async function runBinaryOnKernel(
	vm: KernelHandle,
	bytes: Uint8Array,
	pathInGuest: string,
	args: readonly string[] = [],
	opts: RunBinaryOptions = {},
): Promise<ExecResult<string>> {
	const plan = planBinaryExecution(bytes, pathInGuest, args, opts);
	return vm.exec(plan.argv[0]!, plan.argv.slice(1), { ...opts, encoding: "utf8" });
}

export interface BinfmtMiscRule {
	arch: GuestArch;
	name: string;
	magic: string;
	mask: string;
	interpreter: string;
	flags: string;
	registration: string;
}

export interface BinfmtMiscOptions {
	fexPath?: string;
	flags?: string;
	arches?: readonly GuestArch[];
}

const BINFMT_ARCH_SPEC: Record<GuestArch, { is64: boolean; machineLo: string; machineHi: string }> = {
	x86_64: { is64: true, machineLo: "\\x3e", machineHi: "\\x00" },
	x86_32: { is64: false, machineLo: "\\x03", machineHi: "\\x00" },
	arm64: { is64: true, machineLo: "\\xb7", machineHi: "\\x00" },
	arm32: { is64: false, machineLo: "\\x28", machineHi: "\\x00" },
	riscv64: { is64: true, machineLo: "\\xf3", machineHi: "\\x00" },
	riscv32: { is64: false, machineLo: "\\xf3", machineHi: "\\x00" },
};

const ALL_GUEST_ARCHES: readonly GuestArch[] = ["x86_64", "x86_32", "arm64", "arm32", "riscv64", "riscv32"];

export function buildBinfmtMiscRule(
	arch: GuestArch,
	opts: { fexPath?: string; flags?: string } = {},
): BinfmtMiscRule {
	const spec = BINFMT_ARCH_SPEC[arch];
	const eiClass = spec.is64 ? "\\x02" : "\\x01";
	const magic =
		`\\x7fELF${eiClass}\\x01` +
		"\\x00".repeat(10) +
		"\\x02\\x00" +
		spec.machineLo +
		spec.machineHi;
	const mask =
		"\\xff\\xff\\xff\\xff\\xff\\xff" +
		"\\x00".repeat(10) +
		"\\xfe\\xff\\xff\\xff";
	const name = `wafex-${arch}`;
	const interpreter = opts.fexPath ?? "/FEX";
	const flags = opts.flags ?? "OCF";
	const registration = `:${name}:M:0:${magic}:${mask}:${interpreter}:${flags}`;
	return { arch, name, magic, mask, interpreter, flags, registration };
}

export function buildAllBinfmtMiscRules(opts: BinfmtMiscOptions = {}): BinfmtMiscRule[] {
	const arches = opts.arches ?? ALL_GUEST_ARCHES;
	return arches.map((arch) => buildBinfmtMiscRule(arch, opts));
}

export function formatBinfmtMiscInitScript(opts: BinfmtMiscOptions = {}): string {
	const rules = buildAllBinfmtMiscRules(opts);
	const lines = [
		"if [ ! -e /proc/sys/fs/binfmt_misc/register ]; then",
		"  mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc 2>/dev/null || true",
		"fi",
	];
	for (const rule of rules) {
		lines.push(`printf '%s' '${rule.registration}' > /proc/sys/fs/binfmt_misc/register 2>/dev/null || true`);
	}
	return lines.join("\n");
}
