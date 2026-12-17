// Example: Booting Linux-Wasm with Unkernel-compatible `wasys` API in Node.js
import { createKernel, fetchDistro, planBinaryExecution } from "wasys/node";
// Optional: pass `@wasys-dev/kernel` as `runtime` when installed:
// import * as runtime from "@wasys-dev/kernel";

const distro = await fetchDistro("alpine", { arch: "x86_64" });
const vm = await createKernel({
	distro,
	// runtime,
	// initcpio: await fs.promises.readFile("./initramfs.cpio"),
	onOutput: (bytes) => process.stdout.write(bytes),
});

console.log("Configured distro:", vm.distro);
console.log("Sample binary plan:", planBinaryExecution(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, ...new Array(10).fill(0), 183, 0]), "/bin/app"));

await vm.stop();
const { code, kind } = await vm.exited;
console.log("Exited:", { code, kind });
