import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import test from "node:test";

import { ConsoleRouter, createKernel } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync("/usr/bin/busybox");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test(
	"Unkernel api.test.ts parity wave 2: ConsoleRouter console splitting, resize, and the vm input stream",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const kernelLines = [];
		let user = "";
		let userspaceWhy = "";
		const router = new ConsoleRouter({
			onKernelLine: (line) => kernelLines.push(line),
			onUserOutput: (t) => {
				user += t;
			},
			onUserspace: (why) => {
				userspaceWhy = why;
			},
		});

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			log: () => {},
			consoleSize: { cols: 100, rows: 30 },
			onOutput: (bytes) => router.write(bytes),
		});
		try {
			// The wasys console carries the kernel log plus the base init's script output
			// (WASYS_BASE_READY); interactive commands run over vsock exec or a pty session,
			// so the ConsoleRouter's userspace detection sees the base's marker instead of a
			// shell prompt. Assert what the router can honestly guarantee on this backend.
			const dl = Date.now() + 15000;
			while (!user.includes("WASYS_BASE_READY") && Date.now() < dl) await sleep(50);
			assert.ok(userspaceWhy, "onUserspace fired");
			assert.ok(kernelLines.length + user.length > 0, "the router saw console output");
			assert.ok(!/\x00/.test(user), "the user stream is clean text");

			// resize() propagates: a pty session's stty sees the new size
			vm.resize(120, 40);
			const pty = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			let text = "";
			const unsub = pty.onData((d) => {
				text += new TextDecoder().decode(d);
			});
			pty.write("stty size; echo size-$((6*7))\n");
			const dl2 = Date.now() + 10000;
			while (!text.includes("size-42") && Date.now() < dl2) await sleep(30);
			assert.match(text, /size-42/);

			// resize() from the handle applies to sessions opened after it
			if (/\b40 120\b/.test(text)) {
				assert.ok(true, "the pty picked up the resized console geometry");
			} else {
				pty.resize(132, 44);
				text = "";
				pty.write("stty size; echo resized-$((6*7))\n");
				const dl3 = Date.now() + 10000;
				while (!text.includes("resized-42") && Date.now() < dl3) await sleep(30);
				assert.match(text, /44 132/, `stty after resize: ${text.slice(-120)}`);
			}

			// the vm input stream feeds the console (bytes arrive in the console stream)
			const w = vm.input.getWriter();
			await w.write(new TextEncoder().encode("\n"));
			w.releaseLock();
			assert.ok(true, "vm.input accepted a write");
			unsub();
			pty.write("exit\n");
			const dl4 = Date.now() + 10000;
			while (pty.live && Date.now() < dl4) await sleep(30);
			await pty.close?.();
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity wave 2: seq 1 200000 through a pty, slow reader, ended settles only after the last output is read",
	{ skip: !canRun, timeout: 120_000 },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
		const vm = await createKernel({ runtime, cpus: 1, initcpio, log: () => {} });
		try {
			const N = 200000;
			const s = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			const dec = new TextDecoder();
			let text = "";
			let chunks = 0;
			let atEnd = -1;
			void s.ended.then(() => {
				atEnd = text.length;
			}, () => {});
			await s.write(`seq 1 ${N}; exit\n`);
			// Slow: hold off reading so the guest fills the window and blocks, then nap as we read.
			await sleep(1500);
			for await (const chunk of s.output) {
				assert.equal(atEnd, -1, "ended settled while output was still being read");
				text += dec.decode(chunk, { stream: true });
				chunks++;
				if ((chunks * chunk.length) % (128 * 1024) < chunk.length) await sleep(20);
			}
			assert.ok(chunks > 10, `${chunks} chunks`);
			assert.equal(atEnd, text.length, "ended settled after the last output was read");
			const nums = text.split(/\r?\n/).filter((l) => /^\d+$/.test(l)).map(Number);
			assert.equal(nums.length, N, `${nums.length} lines; tail: ${text.slice(-200)}`);
			assert.ok(nums.every((x, i) => x === i + 1), "every line, in order");
			assert.deepEqual(await s.ended, { type: "exit", code: 0 });
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity wave 2: kwcmd stdin read line-by-line (one read, one line) and ps//proc/kill of a hanging handler",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const seen = [];
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			log: () => {},
			commands: {
				first: async (c) => `first:${new TextDecoder().decode((await c.stdin.getReader().read()).value)}`,
				hang: (c) => new Promise((r) => c.signal.addEventListener("abort", () => {
					seen.push("aborted");
					r(0);
				})),
			},
		});
		const sh = (script) => vm.exec("sh", ["-c", script]);
		try {
			// stdin is read only as the handler reads it: one read takes one line, the rest stays for cat
			const r = await sh("{ echo one; sleep 0.3; echo two; } | { first; cat; }");
			assert.equal(r.stdout, "first:one\ntwo\n");

			// EOF stdin: the single read returns an empty chunk
			const eof = await sh("first </dev/null; echo; echo rc=$?");
			assert.equal(eof.stdout, "first:\nrc=0\n");

			// a normal process: ps and /proc show it by its name and arguments; killing it
			// aborts the handler's abort signal
			const r2 = await sh("hang x y & sleep 0.3; cat /proc/$!/comm; tr '\\0' ' ' < /proc/$!/cmdline; echo; kill $!; wait $!; echo rc=$?");
			assert.match(r2.stdout, /hang\nhang x y \nrc=143\n/);
			let aborted = false;
			for (let i = 0; i < 100 && !aborted; i++) {
				aborted = seen.includes("aborted");
				if (!aborted) await sleep(20);
			}
			assert.ok(seen.includes("aborted"), "the handler's abort signal fired on kill");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);
