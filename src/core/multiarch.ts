import type { ExecResult, GuestArch, JitStats, MultiArchOption } from "./types.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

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

export interface SparseMemorySegment {
	offset: number;
	bytes: Uint8Array;
}

export interface MultiArchCompiledProgram {
	meta: MultiArchMeta;
	wasmBytes?: Uint8Array;
	wasmModule?: WebAssembly.Module;
	memBytes?: Uint8Array;
	sparseSegments?: SparseMemorySegment[];
	guestMemSize?: number;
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
			compileBlock?: (pc: bigint) => Promise<Uint8Array | WebAssembly.Module>;
			onStdout?: (chunk: Uint8Array) => void;
			onStderr?: (chunk: Uint8Array) => void;
			argv?: string[];
		} = {},
	): Promise<ExecResult<Uint8Array>> {
		const t0 = performance.now();
		const { meta, wasmBytes, wasmModule, memBytes, sparseSegments } = program;
		const memSize = program.guestMemSize ?? memBytes?.length ?? meta.guestMemSize;
		const guestPages = Math.ceil(memSize / 65536);
		const totalPages = BigInt(guestPages + 64);
		const memory = new WebAssembly.Memory({
			initial: totalPages,
			maximum: 16384n,
			shared: true,
			address: "i64",
		} as unknown as WebAssembly.MemoryDescriptor);

		let u8 = new Uint8Array(memory.buffer);
		let dv = new DataView(memory.buffer);
		if (sparseSegments) {
			for (const seg of sparseSegments) {
				u8.set(seg.bytes, seg.offset);
			}
		} else if (memBytes) {
			u8.set(memBytes, 0);
		}

		const statePtr = memSize;
		const baseVAddr = BigInt(meta.guestMemBaseVAddr);
		let currentBrk = BigInt(meta.brkBase);
		const stackPtr = BigInt(meta.stackPointer);
		const brkLimit = stackPtr > 0x100000n ? stackPtr - 0x100000n : currentBrk;
		let mmapCursor = baseVAddr + BigInt(memSize + 131072);
		const entryPC = BigInt(meta.entryPC);
		const hrtimeBigInt =
			typeof process !== "undefined" && typeof process.hrtime?.bigint === "function"
				? process.hrtime.bigint
				: null;

		const openFds = new Map<
			number,
			{ kind: "null" | "zero" | "pipe-r" | "pipe-w"; pipe?: { buf: Uint8Array; rpos: number; wpos: number; len: number } }
		>();
		let nextFd = 10;

		dv.setBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.PC, entryPC, true);
		// Enable state-backed fast syscalls (getpid/getppid/gettid/get*id) across all 4 MultiArch guests
		dv.setUint32(statePtr + 960, 1, true);
		dv.setBigUint64(statePtr + 968, 1000n, true); // Pid
		dv.setBigUint64(statePtr + 976, 1n, true);    // Ppid
		dv.setBigUint64(statePtr + 984, 1000n, true); // Tid
		dv.setBigUint64(statePtr + 992, 0n, true);    // Uid
		dv.setBigUint64(statePtr + 1000, 0n, true);   // Euid
		dv.setBigUint64(statePtr + 1008, 0n, true);   // Gid
		dv.setBigUint64(statePtr + 1016, 0n, true);   // Egid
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
				u8 = new Uint8Array(memory.buffer);
				dv = new DataView(memory.buffer);
			}
		};

		const populateInlineCache = (pc: bigint, slot: number) => {
			const idx = Number(((pc >> 2n) ^ (pc >> 14n)) & 4095n);
			const entryOff = statePtr + 1024 + (idx << 4);
			dv.setBigUint64(entryOff, pc, true);
			dv.setUint32(entryOff + 8, slot, true);
			dv.setUint32(entryOff + 12, 1, true);
		};

		const registerBlock = (pc: bigint, fn: WebAssembly.ExportValue) => {
			if (!pcToSlot.has(pc) && typeof fn === "function") {
				const slot = nextSlot++;
				table.set(slot, fn);
				pcToSlot.set(pc, slot);
				this.stats.blocksCompiled++;
				populateInlineCache(pc, slot);
			}
		};

		const registerExports = (exports: WebAssembly.Exports) => {
			for (const [name, val] of Object.entries(exports)) {
				if (name.startsWith("b_") && typeof val === "function") {
					const pc = BigInt("0x" + name.slice(2));
					registerBlock(pc, val);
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
					const readNr = meta.arch === "arm32" ? 3 : 63;
					const writeNr = meta.arch === "arm32" ? 4 : 64;
					const openatNr = meta.arch === "arm32" ? 322 : 56;
					const closeNr = meta.arch === "arm32" ? 6 : 57;
					const pipe2Nr = meta.arch === "arm32" ? 359 : 59;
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
						if (fd === 1 || fd === 2) {
							const copy = new Uint8Array(u8.subarray(off, off + len));
							if (fd === 1) {
								stdoutChunks.push(copy);
								opts.onStdout?.(copy);
							} else {
								stderrChunks.push(copy);
								opts.onStderr?.(copy);
							}
							ret = BigInt(len);
						} else {
							const f = openFds.get(fd);
							if (f?.kind === "null" || f?.kind === "zero") {
								ret = BigInt(len);
							} else if (f?.kind === "pipe-w" && f.pipe) {
								const p = f.pipe;
								const cap = p.buf.byteLength;
								const avail = cap - p.len;
								const n = Math.min(len, avail);
								const first = Math.min(n, cap - p.wpos);
								if (first > 0) p.buf.set(u8.subarray(off, off + first), p.wpos);
								const second = n - first;
								if (second > 0) p.buf.set(u8.subarray(off + first, off + n), 0);
								p.wpos = (p.wpos + n) % cap;
								p.len += n;
								ret = BigInt(n);
							} else {
								ret = -9n; // -EBADF
							}
						}
					} else if (nr === readNr) {
						const fd = Number(a0);
						const off = toOffset(a1);
						const len = Number(a2);
						const f = openFds.get(fd);
						if (f?.kind === "null") {
							ret = 0n;
						} else if (f?.kind === "zero") {
							u8.fill(0, off, off + len);
							ret = BigInt(len);
						} else if (f?.kind === "pipe-r" && f.pipe) {
							const p = f.pipe;
							const cap = p.buf.byteLength;
							const n = Math.min(len, p.len);
							const first = Math.min(n, cap - p.rpos);
							if (first > 0) u8.set(p.buf.subarray(p.rpos, p.rpos + first), off);
							const second = n - first;
							if (second > 0) u8.set(p.buf.subarray(0, second), off + first);
							p.rpos = (p.rpos + n) % cap;
							p.len -= n;
							ret = BigInt(n);
						} else {
							ret = -9n;
						}
					} else if (nr === openatNr) {
						const pathOff = toOffset(a1);
						let end = pathOff;
						while (u8[end] !== 0 && end - pathOff < 256) end++;
						const pathStr = textDecoder.decode(u8.subarray(pathOff, end));
						if (pathStr === "/dev/null") {
							const fd = nextFd++;
							openFds.set(fd, { kind: "null" });
							ret = BigInt(fd);
						} else if (pathStr === "/dev/zero") {
							const fd = nextFd++;
							openFds.set(fd, { kind: "zero" });
							ret = BigInt(fd);
						} else {
							ret = -2n; // -ENOENT
						}
					} else if (nr === closeNr) {
						const fd = Number(a0);
						openFds.delete(fd);
						ret = 0n;
					} else if (nr === pipe2Nr) {
						const pipefdOff = toOffset(a0);
						const rfd = nextFd++;
						const wfd = nextFd++;
						const pipe = { buf: new Uint8Array(65536), rpos: 0, wpos: 0, len: 0 };
						openFds.set(rfd, { kind: "pipe-r", pipe });
						openFds.set(wfd, { kind: "pipe-w", pipe });
						dv.setInt32(pipefdOff, rfd, true);
						dv.setInt32(pipefdOff + 4, wfd, true);
						ret = 0n;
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
								const copy = new Uint8Array(u8.subarray(off, off + len));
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
						if (a0 === 0n || a0 < currentBrk || a0 > brkLimit) {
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
						const ns = hrtimeBigInt ? hrtimeBigInt() : BigInt(Math.floor(performance.now() * 1e6));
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
							const bytes = textEncoder.encode(s);
							const dst = off + fieldIdx * 65;
							u8.fill(0, dst, dst + 65);
							u8.set(bytes.subarray(0, 64), dst);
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
								u8[off + i] = (i * 37 + 13) & 0xff;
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
				resolve_block: (_statePtr: bigint, pc: bigint) => {
					this.stats.indirectMisses++;
					const cached = pcToSlot.get(pc);
					if (cached !== undefined) {
						this.stats.directHits++;
						populateInlineCache(pc, cached);
						return cached;
					}
					return -1;
				},
			},
		};

		const mod = wasmModule ?? await WebAssembly.compile(wasmBytes as BufferSource);
		const inst = await WebAssembly.instantiate(mod, imports);
		registerExports(inst.exports);
		this.stats.compileMs += performance.now() - t0;

		const runLoop = inst.exports.run as ((statePtr: bigint) => number) | undefined;
		if (!runLoop) {
			throw new Error("Compiled multi-arch Wasm module does not export run()");
		}

		// Execute with trampoline support if resolve_block encounters uncompiled PCs
		let curFn: (statePtr: bigint) => number | bigint = runLoop;
		while (!exited) {
			const rc = Number(curFn(BigInt(statePtr)));
			if (exited || rc === 3) break;
			if (rc === 4 || rc === 6) {
				const trapPc = dv.getBigUint64(statePtr + MULTIARCH_STATE_OFFSETS.TRAP_PC, true);
				const trapInsn = dv.getUint32(statePtr + MULTIARCH_STATE_OFFSETS.TRAP_INSN, true);
				throw new Error(`Guest trap/unimplemented (rc=${rc}) at 0x${trapPc.toString(16)} insn=0x${trapInsn.toString(16)}`);
			}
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
				const blockModOrBytes = await opts.compileBlock(nextPc);
				const bMod = blockModOrBytes instanceof WebAssembly.Module
					? blockModOrBytes
					: await WebAssembly.compile(blockModOrBytes as BufferSource);
				const bInst = await WebAssembly.instantiate(bMod, imports);
				registerExports(bInst.exports);
				if (!pcToSlot.has(nextPc) && typeof bInst.exports.run === "function") {
					registerBlock(nextPc, bInst.exports.run);
				}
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
