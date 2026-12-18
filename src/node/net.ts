// Thin wrapper around @wasys-dev/unkernel's directBackend() adding kind: "direct".
import { directBackend as unkernelDirectBackend } from "@wasys-dev/unkernel/node/internals";
import type { NetBackend } from "../core/net.ts";

export function directBackend(): NetBackend {
	return { kind: "direct", ...unkernelDirectBackend() };
}
