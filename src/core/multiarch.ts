import type { ExecResult, GuestArch, JitStats, MultiArchOption } from "./types.ts";

export const MULTIARCH_STATE_OFFSETS = {
	GPR: 0,
	PC: 256,
	FLAGS: 264,
	TPIDR: 272,
	SYSCALL_NR: 296,
	SYSCALL_ARGS: 304,
	SYSCALL_RET: 352,
	EXIT_REASON: 360,
	TRAP_PC: 392,
	TRAP_INSN: 400,
} as const;

export interface MultiArchMeta {
	arch: GuestArch;
	guestMemBaseVAddr: string;
	guestMemSize: number;
	entryPC: string;
	stackPointer: string;
	brkBase: string;
	blocksCompiled?: number;
}

export interface MultiArchCompiledProgram {
	meta: MultiArchMeta;
	wasmBytes: Uint8Array;
	memBytes: Uint8Array;
}

export interface MultiArchCompilerBackend {
	compileElf(elfBytes: Uint8Array | string, archHint?: GuestArch): Promise<MultiArchCompiledProgram>;
	compileBlock(elfBytes: Uint8Array | string, pc: bigint): Promise<Uint8Array>;
	close?(): Promise<void> | void;
}

/**
 * In-process WebAssembly Memory64 + tail-call multi-arch execution runtime.
 * Supports executing ARM64, ARM32, RISC-V 64, RISC-V 32, and x86_64/x86_32
 * Linux ELFs compiled to Wasm64 modules by `wafex-multiarch`.
 */
export class WasysMultiArchRuntime {
	readonly arch: GuestArch;
	readonly stats: JitStats = {
		blocksCompiled: 0,
		compileMs: 0,
		indirectMisses: 0,
		directHits: 0,
	};
	syscallCount = 0;

	constructor(arch: GuestArch) {
		this.arch = arch;
	}

	async executeProgram(
		program: MultiArchCompiledProgram,
		opts: {
			compileBlock?: (pc: bigint) => Promise<Uint8Array>;
			onStdout?: (chunk: Uint8Array) => void;
			onStderr?: (chunk: Uint8Array) => void;
			argv?: string[];
		} = {},
	): Promise<ExecResult<Uint8Array>> {
		const t0 = performance.now();
		const { meta, wasmBytes, memBytes } = program;
		const guestPages = Math.ceil(memBytes.length / 65536);
		const totalPages = BigInt(guestPages + 64);
		const memory = new WebAssembly.Memory({
			initial: totalPages,
			maximum: 16384n,
			shared: true,
			address: "i64",
		} as unknown as WebAssembly.MemoryDescriptor);

		const u8 = new Uint8Array(memory.buffer);
		u8.set(memBytes, 0);

		const statePtr = memBytes.length;
		const dv = new DataView(memory.buffer);
		const baseVAddr = BigInt(meta.guestMemBaseVAddr);
		let currentBrk = BigInt(meta.brkBase);
		let mmapCursor = currentBrk + 0x200000n;
		const entryPC = BigInt(meta.entryPC);
		const stackPtr = BigInt(meta.stackPointer);

		dv.setBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.PC, entryPC, true);
		if (meta.arch === "arm64") {
			dv.setBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.GPR + 31 * 8, stackPtr, true);
		} else if (meta.arch === "riscv64" || meta.arch === "riscv32") {
			dv.setBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.GPR + 2 * 8, stackPtr, true);
		} else if (meta.arch === "arm32") {
			dv.setBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.GPR + 13 * 8, stackPtr, true);
		}

		const table = new WebAssembly.Table({ initial: 16384, element: "anyfunc" });
		const pcToSlot = new Map<bigint, number>();
		let nextSlot = 0;

		const stdoutChunks: Uint8Array[] = [];
		const stderrChunks: Uint8Array[] = [];
		let exited = false;
		let exitCode = -1;

		const toOffset = (vaddr: bigint) => Number(vaddr - baseVAddr);
		const ensureCapacity = (endOff: number) => {
			const neededPages = Math.ceil((endOff + 65536) / 65536);
			const curPages = Math.floor(memory.buffer.byteLength / 65536);
			if (neededPages > curPages) {
				(memory.grow as unknown as (delta: bigint) => number)(BigInt(neededPages - curPages));
			}
		};

		const registerExports = (exports: WebAssembly.Exports) => {
			for (const [name, val] of Object.entries(exports)) {
				if (name.startsWith("b_") && typeof val === "function") {
					const pc = BigInt("0x" + name.slice(2));
					if (!pcToSlot.has(pc)) {
						const slot = nextSlot++;
						table.set(slot, val);
						pcToSlot.set(pc, slot);
						this.stats.blocksCompiled++;
					}
				}
			}
		};

		const imports: WebAssembly.Imports = {
			env: {
				memory,
				table,
				syscall: (sPtr: bigint) => {
					const ptr = Number(sPtr);
					const nr = Number(dv.getBigInt64(ptr + MULTIARCH_STATE_OFFSETS.SYSCALL_NR, true));
					const a0 = dv.getBigUint64(ptr + MULTIARCH_STATE_OFFSETS.SYSCALL_ARGS + 0, true);
					const a1 = dv.getBigUint64(ptr + MULTIARCH_STATE_OFFSETS.SYSCALL_ARGS + 8, true);
					const a2 = dv.getBigUint64(ptr + MULTIARCH_STATE_OFFSETS.SYSCALL_ARGS + 16, true);
					const a3 = dv.getBigUint64(ptr + MULTIARCH_STATE_OFFSETS.SYSCALL_ARGS + 24, true);
					this.syscallCount++;

					let ret = -38n; // -ENOSYS
					const isRv32OrArm32 = meta.arch === "riscv32" || meta.arch === "arm32";
					const writeNr = meta.arch === "arm32" ? 4 : 64;
					const writevNr = meta.arch === "arm32" ? 146 : 66;
					const exitNr = meta.arch === "arm32" ? 1 : 93;
					const exitGroupNr = meta.arch === "arm32" ? 248 : 94;
					const brkNr = meta.arch === "arm32" ? 45 : 214;
					const mmapNr = meta.arch === "arm32" ? 192 : 222;
					const unameNr = meta.arch === "arm32" ? 122 : 160;
					const getpidNr = meta.arch === "arm32" ? 20 : 172;
					const getuidNr = meta.arch === "arm32" ? 24 : 174;
					const geteuidNr = meta.arch === "arm32" ? 49 : 175;
					const getgidNr = meta.arch === "arm32" ? 47 : 176;
					const getegidNr = meta.arch === "arm32" ? 50 : 177;
					const gettidNr = meta.arch === "arm32" ? 224 : 178;
					const setTidAddressNr = meta.arch === "arm32" ? 256 : 96;
					const setRobustListNr = meta.arch === "arm32" ? 338 : 99;
					const clockGettimeNr = meta.arch === "arm32" ? 263 : 113;

					if (nr === writeNr) {
						const fd = Number(a0);
						const off = toOffset(a1);
						const len = Number(a2);
						const copy = new Uint8Array(new Uint8Array(memory.buffer).subarray(off, off + len));
						if (fd === 1) {
							stdoutChunks.push(copy);
							opts.onStdout?.(copy);
						} else if (fd === 2) {
							stderrChunks.push(copy);
							opts.onStderr?.(copy);
						}
						ret = BigInt(len);
					} else if (nr === writevNr) {
						const fd = Number(a0);
						const iovOff = toOffset(a1);
						const iovcnt = Number(a2);
						const stride = isRv32OrArm32 ? 8 : 16;
						let total = 0;
						for (let i = 0; i < iovcnt; i++) {
							const base = isRv32OrArm32
								? BigInt(dv.getUint32(iovOff + i * stride, true))
								: dv.getBigUint64(iovOff + i * stride, true);
							const len = isRv32OrArm32
								? dv.getUint32(iovOff + i * stride + 4, true)
								: Number(dv.getBigUint64(iovOff + i * stride + 8, true));
							if (len > 0) {
								const off = toOffset(base);
								const copy = new Uint8Array(new Uint8Array(memory.buffer).subarray(off, off + len));
								if (fd === 1) {
									stdoutChunks.push(copy);
									opts.onStdout?.(copy);
								} else if (fd === 2) {
									stderrChunks.push(copy);
									opts.onStderr?.(copy);
								}
								total += len;
							}
						}
						ret = BigInt(total);
					} else if (nr === exitNr || nr === exitGroupNr) {
						exited = true;
						exitCode = Number(BigInt.asIntN(32, a0));
						return 1;
					} else if (nr === brkNr) {
						if (a0 === 0n || a0 < currentBrk) {
							ret = currentBrk;
						} else {
							ensureCapacity(toOffset(a0));
							currentBrk = a0;
							ret = currentBrk;
						}
					} else if (nr === mmapNr) {
						const addrHint = a0;
						const len = (a1 + 4095n) & ~4095n;
						const outAddr = addrHint !== 0n ? addrHint : mmapCursor;
						if (addrHint === 0n) mmapCursor += len + 4096n;
						ensureCapacity(toOffset(outAddr + len));
						ret = outAddr;
					} else if (nr === setTidAddressNr || nr === getpidNr || nr === gettidNr) {
						ret = 1000n;
					} else if (nr === getuidNr || nr === geteuidNr || nr === getgidNr || nr === getegidNr) {
						ret = 0n;
					} else if (nr === setRobustListNr) {
						ret = 0n;
					} else if (nr === clockGettimeNr) {
						const tpOff = toOffset(a1);
						const ns = BigInt(Math.floor(performance.now() * 1e6));
						const sec = ns / 1_000_000_000n;
						const rem = ns % 1_000_000_000n;
						if (isRv32OrArm32) {
							dv.setUint32(tpOff, Number(sec), true);
							dv.setUint32(tpOff + 4, Number(rem), true);
						} else {
							dv.setBigInt64(tpOff, sec, true);
							dv.setBigInt64(tpOff + 8, rem, true);
						}
						ret = 0n;
					} else if (nr === unameNr) {
						const off = toOffset(a0);
						const writeStr = (fieldIdx: number, s: string) => {
							const bytes = new TextEncoder().encode(s);
							const dst = off + fieldIdx * 65;
							new Uint8Array(memory.buffer).fill(0, dst, dst + 65);
							new Uint8Array(memory.buffer).set(bytes.subarray(0, 64), dst);
						};
						writeStr(0, "Linux");
						writeStr(1, "wasys");
						writeStr(2, "6.12.0-wasm");
						writeStr(3, "#1 SMP wasys");
						writeStr(4, meta.arch === "arm64" ? "aarch64" : meta.arch);
						ret = 0n;
					} else if (nr === 29 || nr === 134 || nr === 135 || nr === 169 || nr === 173 || nr === 215 || nr === 226 || nr === 261 || nr === 278) {
						// ioctl / rt_sigaction / rt_sigprocmask / getppid / munmap / mprotect / prlimit64 / getrandom
						if (nr === 278) {
							const off = toOffset(a0);
							const len = Number(a1);
							for (let i = 0; i < len; i++) {
								new Uint8Array(memory.buffer)[off + i] = (i * 37 + 13) & 0xff;
							}
							ret = BigInt(len);
						} else if (nr === 173) {
							ret = 1n;
						} else {
							ret = 0n;
						}
					}

					dv.setBigInt64(ptr + MULTIARCH_STATE_OFFSETS.SYSCALL_RET, ret, true);
					return 0;
				},
				resolve_block: (pc: bigint) => {
					this.stats.indirectMisses++;
					const cached = pcToSlot.get(pc);
					if (cached !== undefined) {
						this.stats.directHits++;
						return cached;
					}
					return -1;
				},
			},
		};

		const mod = await WebAssembly.compile(wasmBytes as BufferSource);
		const inst = await WebAssembly.instantiate(mod, imports);
		registerExports(inst.exports);
		this.stats.compileMs += performance.now() - t0;

		const runLoop = inst.exports.run as ((statePtr: bigint) => number) | undefined;
		if (!runLoop) {
			throw new Error("Compiled multi-arch Wasm module does not export run()");
		}

		// Execute with trampoline support if resolve_block encounters uncompiled PCs
		let curFn: (statePtr: bigint) => number = runLoop;
		while (!exited) {
			const rc = curFn(BigInt(statePtr));
			if (exited || rc === 1) break;
			const nextPc = dv.getBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.PC, true);
			const cachedSlot = pcToSlot.get(nextPc);
			if (cachedSlot !== undefined) {
				const fn = table.get(cachedSlot) as ((s: bigint) => number) | undefined;
				if (fn) {
					curFn = fn;
					continue;
				}
			}
			if (opts.compileBlock) {
				const blockWasm = await opts.compileBlock(nextPc);
				const bMod = await WebAssembly.compile(blockWasm as BufferSource);
				const bInst = await WebAssembly.instantiate(bMod, imports);
				registerExports(bInst.exports);
				const newSlot = pcToSlot.get(nextPc);
				if (newSlot !== undefined) {
					const fn = table.get(newSlot) as ((s: bigint) => number) | undefined;
					if (fn) {
						curFn = fn;
						continue;
					}
				}
			}
			break;
		}

		const concat = (chunks: Uint8Array[]) => {
			const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
			const out = new Uint8Array(total);
			let off = 0;
			for (const c of chunks) {
				out.set(c, off);
				off += c.byteLength;
			}
			return out;
		};

		return {
			code: exitCode,
			stdout: concat(stdoutChunks),
			stderr: concat(stderrChunks),
		};
	}
}

export type { MultiArchOption };
