import { createKernel, createNodeHostFs, pullAndPrepareOci } from "../dist/node.js";

/**
 * Example: pull an OCI container image (Docker Hub / GHCR / any OCI v2 registry),
 * mount a local host directory with `createNodeHostFs`, and prepare `createKernel()` options.
 *
 * Usage:
 *   node examples/node-oci.mjs alpine:3.21 arm64
 */
const imageRef = process.argv[2] ?? "alpine:3.21";
const arch = /** @type {import("../dist/node.js").GuestArch} */ (process.argv[3] ?? "arm64");

const { pulled, kernelOptions } = await pullAndPrepareOci(imageRef, {
	arch,
	onProgress: (p) => {
		console.error(`[oci] ${p.stage}${p.layerIndex ? ` ${p.layerIndex}/${p.layerCount}` : ""}`);
	},
	kernelOptions: {
		cpus: 2,
		mounts: {
			"/host": createNodeHostFs(process.cwd(), { readOnly: true }),
		},
		onWorkerMessage: (provider, msg) => {
			if (provider === "code-arena") {
				console.error("[code-arena]", msg);
			}
		},
	},
});

console.log("Pulled OCI image:", pulled.reference);
console.log("Boot plan:", pulled.plan);

const vm = await createKernel(kernelOptions);
console.log("Kernel ready, CPUs:", vm.stats().cpus);
await vm.stop();
