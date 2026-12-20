import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createKernelOn } from "../src/core/kernel.ts";
import { VA_PORT } from "../src/core/vsock.ts";

function encodeVaFrame(obj: Record<string, unknown>): Uint8Array {
	const json = new TextEncoder().encode(JSON.stringify(obj));
	const pad = (4 - (json.byteLength & 3)) & 3;
	const total = json.byteLength + pad;
	const out = new Uint8Array(8 + total);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, total, true);
	dv.setUint32(4, json.byteLength, true);
	out.set(json, 8);
	return out;
}

class VaFrameReader {
	private buf = new Uint8Array(0);
	private waiter: (() => void) | null = null;
	private readonly offData: () => void;

	constructor(conn: { onData(cb: (b: Uint8Array) => void): () => void }) {
		this.offData = conn.onData((chunk) => {
			const next = new Uint8Array(this.buf.byteLength + chunk.byteLength);
			next.set(this.buf, 0);
			next.set(chunk, this.buf.byteLength);
			this.buf = next;
			const w = this.waiter;
			this.waiter = null;
			w?.();
		});
	}

	async next(): Promise<Record<string, unknown>> {
		while (true) {
			if (this.buf.byteLength >= 8) {
				const dv = new DataView(this.buf.buffer, this.buf.byteOffset);
				const total = dv.getUint32(0, true);
				const jl = dv.getUint32(4, true);
				if (this.buf.byteLength >= 8 + total) {
					const json = JSON.parse(new TextDecoder().decode(this.buf.subarray(8, 8 + jl))) as Record<string, unknown>;
					this.buf = this.buf.subarray(8 + total);
					return json;
				}
			}
			await new Promise<void>((res) => {
				this.waiter = res;
			});
		}
	}

	dispose(): void {
		this.offData();
	}
}

describe("vm.va live AF_VSOCK protocol (VA_PORT=1024)", () => {
	it("completes hello version negotiation, rejects bad version, and creates a VP9 ctx", async () => {
		const glob = globalThis as Record<string, unknown>;
		const prevDec = glob.VideoDecoder;
		const prevChunk = glob.EncodedVideoChunk;
		glob.VideoDecoder = class FakeVideoDecoder {
			static async isConfigSupported(cfg: { codec?: string }) {
				return { supported: cfg?.codec?.startsWith("vp09") ?? false };
			}
			configure() {}
			decode() {}
			flush() {
				return Promise.resolve();
			}
			close() {}
		};
		glob.EncodedVideoChunk = class FakeEncodedVideoChunk {};

		const vm = await createKernelOn({ name: "node" }, { va: true, vsock: true });
		try {
			assert.ok(vm.va);
			assert.equal(vm.va.status.state, "idle");

			const conn = await vm.vsock!.connect(VA_PORT);
			const reader = new VaFrameReader(conn);
			try {
				// Bad protocol version must be rejected with an error string.
				conn.write(encodeVaFrame({ op: "hello", r: 1, version: 4 }));
				const bad = await reader.next();
				assert.match(String(bad.err ?? ""), /protocol version 5/);

				// Valid version 5 handshake probes profiles and transitions status -> "ready".
				conn.write(encodeVaFrame({ op: "hello", r: 2, version: 5 }));
				const ok = await reader.next();
				assert.equal(ok.version, 5);
				assert.deepEqual(ok.profiles, ["vp9.0"]);
				assert.equal(vm.va.status.state, "ready");

				// Opening an offered VP9 context succeeds; unoffered H.264 is refused.
				conn.write(encodeVaFrame({ op: "ctx", r: 3, id: 7, profile: "h264.high", width: 4, height: 2 }));
				const refused = await reader.next();
				assert.match(String(refused.err ?? ""), /not offered/);

				conn.write(encodeVaFrame({ op: "ctx", r: 4, id: 7, profile: "vp9.0", width: 4, height: 2 }));
				const created = await reader.next();
				assert.equal(created.r, 4);
				assert.equal(created.err, undefined);
			} finally {
				reader.dispose();
				conn.close();
			}
		} finally {
			await vm.stop();
			if (prevDec === undefined) delete glob.VideoDecoder;
			else glob.VideoDecoder = prevDec;
			if (prevChunk === undefined) delete glob.EncodedVideoChunk;
			else glob.EncodedVideoChunk = prevChunk;
		}
	});
});
