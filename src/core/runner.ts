import { detectBinaryArch } from "./binary.ts";
import type { BinaryArch, ExecOptions, ExecResult, KernelHandle } from "./types.ts";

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
