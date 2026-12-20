import assert from "node:assert/strict";
import test from "node:test";

// Stub the browser globals the web spawners need, then verify the blob-URL
// lifecycle and listen idempotency entirely in-process.

class FakeWorker {
	private readonly listeners = new Map<string, Array<{ fn: (ev: unknown) => void; once: boolean }>>();
	addEventListener(type: string, fn: (ev: unknown) => void, opts?: { once?: boolean }): void {
		const list = this.listeners.get(type) ?? [];
		list.push({ fn, once: Boolean(opts?.once) });
		this.listeners.set(type, list);
	}
	postMessage(): void {}
	terminate(): void {}
	emit(type: string, ev: unknown): void {
		const list = [...(this.listeners.get(type) ?? [])];
		this.listeners.set(type, list.filter((l) => !l.once));
		for (const l of list) l.fn(ev);
	}
	getListenerCount(type: string): number {
		return (this.listeners.get(type) ?? []).length;
	}
}

let lastWorker: FakeWorker | undefined;

test("spawnWebWorker revokes the inline blob URL once messages flow, and listen is single-shot", async () => {
	const { inlineWorkerUrl, spawnWebWorker } = await import("../src/web/worker.ts");
	const revoked: string[] = [];
	const created: string[] = [];
	const originalCreate = (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
	const originalRevoke = (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
	const originalWorker = globalThis.Worker;
	try {
		(URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (b: Blob) => {
			void b;
			const u = `blob:fake-${created.length}`;
			created.push(u);
			return u;
		};
		(URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = (u: string) => revoked.push(u);
		(globalThis as { Worker: unknown }).Worker = class extends FakeWorker {
			constructor(_url: string | URL) {
				super();
				lastWorker = this;
			}
		};

		const url = inlineWorkerUrl("self.postMessage('x')");
		assert.ok(created.includes(url.href.replace("blob:", "blob:fake-") ) || created.length > 0, "createObjectURL used");
		const messages: unknown[] = [];
		let errorCount = 0;
		const ep = spawnWebWorker(new URL("blob:fake-entry"));
		ep.listen({
			post: () => {},
			message: (m) => messages.push(m),
			error: () => {
				errorCount++;
			},
			exit: () => {},
		});
		ep.listen({
			post: () => {},
			message: (m) => messages.push(`dup:${String(m)}`),
			error: () => {
				errorCount += 10;
			},
			exit: () => {},
		});
		lastWorker!.emit("message", { data: { t: "ready", jspi: false } });
		assert.deepEqual(messages, [{ t: "ready", jspi: false }], "no duplicated message handlers");
		assert.equal(errorCount, 0);
		// The inline blob URL is revoked exactly once on the first message.
		assert.equal(revoked.length, 1, "the inline blob URL must be revoked");
		lastWorker!.emit("message", { data: { t: "ready", jspi: false } });
		assert.equal(revoked.length, 1, "revocation is once-only");
	} finally {
		if (originalCreate) (URL as unknown as { createObjectURL: unknown }).createObjectURL = originalCreate;
		else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
		if (originalRevoke) (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = originalRevoke;
		else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
		(globalThis as { Worker: unknown }).Worker = originalWorker;
	}
});

test("spawnWebCpu also revokes the inline CPU blob URL", async () => {
	const { inlineCpuUrl, spawnWebCpu } = await import("../src/web/cpu.ts");
	const revoked: string[] = [];
	const originalCreate = (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
	const originalRevoke = (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
	const originalWorker = globalThis.Worker;
	try {
		(URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (b: Blob) => {
			void b;
			return "blob:fake-cpu";
		};
		(URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = (u: string) => revoked.push(u);
		(globalThis as { Worker: unknown }).Worker = class extends FakeWorker {
			constructor(_url: string | URL) {
				super();
				lastWorker = this;
			}
		};
		const url = inlineCpuUrl("self.onmessage = () => {}");
		assert.equal(url.href, "blob:fake-cpu");
		const ep = spawnWebCpu({ cpu: 1 } as never, url);
		ep.listen({ message: () => {}, error: () => {} });
		lastWorker!.emit("message", {});
		assert.deepEqual(revoked, ["blob:fake-cpu"], "CPU inline blob revoked");
	} finally {
		if (originalCreate) (URL as unknown as { createObjectURL: unknown }).createObjectURL = originalCreate;
		else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
		if (originalRevoke) (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = originalRevoke;
		else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
		(globalThis as { Worker: unknown }).Worker = originalWorker;
	}
});
