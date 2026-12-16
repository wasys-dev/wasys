import { createKernel, MemFs, checkSupport } from "../dist/node.js";

const support = checkSupport();
console.log("Host Wasm support:", support);

const mem = new MemFs();
mem.writeFile("/hello.txt", new TextEncoder().encode("Hello from wasys MemFs!\n"));

// Unkernel-compatible createKernel + MemFs lifecycle
const vm = await createKernel({ arch: "arm64" });
await vm.mount("/mnt", mem);

console.log("Mounted /mnt/hello.txt:", new TextDecoder().decode(mem.readFile("/hello.txt")).trim());
console.log("VM stats:", vm.stats());

await vm.stop();
