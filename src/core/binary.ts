export type GuestArch = "x86_64" | "x86_32" | "arm64" | "arm32" | "riscv64" | "riscv32";
export type BinaryArch = "wasm" | GuestArch | "unknown";
export type DistroArch = "wasm" | GuestArch;

/**
 * Normalize external architecture aliases (`amd64`, `aarch64`, `riscv64`, etc.)
 * to canonical `DistroArch`, defaulting to `"x86_64"` when omitted.
 */
export function normalizeDistroArch(arch?: string): DistroArch {
	if (!arch) return "x86_64";
	switch (arch.toLowerCase()) {
	case "x86_64":
	case "amd64":
	case "x64":
		return "x86_64";
	case "x86_32":
	case "x86":
	case "i386":
	case "i686":
	case "ia32":
		return "x86_32";
	case "arm64":
	case "aarch64":
		return "arm64";
	case "arm32":
	case "arm":
	case "armv7l":
	case "armhf":
		return "arm32";
	case "riscv64":
	case "rv64":
		return "riscv64";
	case "riscv32":
	case "rv32":
		return "riscv32";
	case "wasm":
	case "wasm64":
	case "wasm32":
		return "wasm";
	default:
		return "x86_64";
	}
}

/**
 * Inspect the magic header of a binary (Wasm `\0asm` or ELF `e_machine` + `EI_CLASS`)
 * so `vmlinux.wasm` / `wafex` can route native Wasm and cross-arch ELFs automatically.
 */
export function detectBinaryArch(bytes: Uint8Array): BinaryArch {
	if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) {
		return "wasm";
	}
	if (bytes.byteLength >= 20 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
		const eiClass = bytes[4]; // 1 = ELFCLASS32, 2 = ELFCLASS64
		const eiData = bytes[5]; // 1 = little-endian, 2 = big-endian
		if (eiData !== 1 && eiData !== 2) return "unknown";
		const eMachine =
			eiData === 2
				? ((bytes[18] << 8) | bytes[19])
				: (bytes[18] | (bytes[19] << 8));
		switch (eMachine) {
		case 62: // EM_X86_64
			return "x86_64";
		case 3: // EM_386
			return "x86_32";
		case 183: // EM_AARCH64
			return "arm64";
		case 40: // EM_ARM
			return "arm32";
		case 243: // EM_RISCV
			return eiClass === 2 ? "riscv64" : eiClass === 1 ? "riscv32" : "unknown";
		default:
			return "unknown";
		}
	}
	return "unknown";
}
