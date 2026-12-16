import fs from "node:fs";
import path from "node:path";
import { createKernel, shutdownMultiArchServers } from "../dist/node.js";

const arch = process.argv[2] ?? "arm64";
const elfPath = process.argv[3];

if (!elfPath || !fs.existsSync(elfPath)) {
	console.error("Usage: node examples/node-multiarch.mjs <arm64|arm32|riscv64|riscv32> <path/to/elf>");
	process.exit(1);
}

const compilerPath = path.resolve(process.cwd(), "..", "fex-wasm-jit", "build-host", "wafex-multiarch");
const vm = await createKernel({
	arch,
	multiArch: fs.existsSync(compilerPath) ? { compilerPath } : undefined,
});

const res = await vm.exec(elfPath);
process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
console.error(`[wasys:${arch}] exit=${res.code} syscalls=${vm.stats().syscalls}`);

await vm.stop();
shutdownMultiArchServers();
