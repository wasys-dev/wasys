import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import test from "node:test";

import { CommandError, createKernel, PtyError } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const BUSYBOX_PATH = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";

const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(ROOTFS_TEMPLATE) && fs.existsSync(BUSYBOX_PATH);

test(
	"Unkernel api.test.ts parity: exec, spawn pipes, close SIGHUP process group, connect/vsock ENODEV",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		// vsock: false -> commands refused before boot; connect()/fetch() -> ENODEV
		await assert.rejects(
			() => createKernel({ runtime, cpus: 1, initcpio, vsock: false, commands: { x: () => 0 } }),
			(e) => e instanceof CommandError && e.code === "ENODEV",
		);
		const noVsockVm = await createKernel({ runtime, cpus: 1, initcpio, vsock: false });
		try {
			await assert.rejects(
				() => noVsockVm.connect(1234),
				(e) => e instanceof PtyError && e.code === "ENODEV",
			);
			await assert.rejects(
				() => noVsockVm.fetch("http://127.0.0.1:1234/"),
				(e) => e instanceof PtyError && e.code === "ENODEV",
			);
		} finally {
			await noVsockVm.stop().catch(() => {});
		}

		const vm = await createKernel({ runtime, cpus: 1, initcpio });
		try {
			// 1. exec(): stdout and stderr apart, without a pty (no \r, no TERM, not a tty); exitCode
			const r = await vm.exec("sh", [
				"-c",
				'echo out; echo err >&2; echo "TERM=${TERM-unset}"; [ -t 0 ] || [ -t 1 ] && echo tty || echo notty; exit 4',
			]);
			assert.equal(r.stdout, "out\nTERM=unset\nnotty\n");
			assert.equal(r.stderr, "err\n");
			assert.equal(r.exitCode, 4);
			assert.equal(r.signal, null);

			const cwdRes = await vm.exec("pwd", [], { cwd: "/tmp", env: { X: "1" } });
			assert.equal(cwdRes.stdout, "/tmp\n");

			await assert.rejects(
				vm.exec("/no/such/program"),
				(e) => e && e.code === "EREMOTE" && /exec \/no\/such\/program/.test(e.message),
			);

			// 2. exec(): binary output byte for byte, 300 KB stdin->stdout round-trip, seq 1..10000
			const bin = await vm.exec("printf", ["\\000\\377\\r\\n\\200"], { encoding: "buffer" });
			assert.deepEqual([...bin.stdout], [0, 255, 13, 10, 128]);

			const input = new Uint8Array(300 * 1024);
			for (let i = 0; i < input.length; i++) input[i] = (i * 31 + (i >> 8)) & 0xff;
			const echo = await vm.exec("cat", [], { input, encoding: "buffer" });
			assert.equal(echo.exitCode, 0);
			assert.equal(echo.stdout.length, input.length);
			assert.ok(Buffer.from(echo.stdout).equals(Buffer.from(input)), "cat gives the 300 KB input back unchanged");

			const wc = await vm.exec("wc", ["-c"], { input });
			assert.equal(wc.stdout.trim(), String(input.length));

			const seq = await vm.exec("seq", ["1", "10000"]);
			const lines = seq.stdout.split("\n");
			assert.equal(lines.length, 10001);
			assert.equal(lines[9999], "10000");

			// 3. spawn(file, args, { pty: false }): stdin as a stream, EOF ends cat; kill() sends SIGTERM
			const p = await vm.spawn("cat", [], { pty: false });
			const outP = new Response(p.stdout).text();
			const errP = new Response(p.stderr).text();
			const w = p.stdin.getWriter();
			await w.write("one\n");
			await w.write(new TextEncoder().encode("two\n"));
			await w.close();
			assert.deepEqual(await p.ended, { type: "exit", code: 0 });
			assert.equal(await outP, "one\ntwo\n");
			assert.equal(await errP, "");

			const sl = await vm.spawn("sleep", ["100"], { pty: false });
			const done = Promise.all([new Response(sl.stdout).arrayBuffer(), new Response(sl.stderr).arrayBuffer()]);
			sl.kill();
			assert.deepEqual(await sl.ended, { type: "signal", signal: 15, coreDumped: false });
			await done;

			// 4. pipes cannot be detachable
			const detachable = { detachable: true };
			const isPtyOnly = (e) => e instanceof RangeError && /only a session on a pty can be detachable/.test(e.message);
			await assert.rejects(vm.spawn("true", [], { pty: false, ...detachable }), isPtyOnly);
			await assert.rejects(vm.exec("true", [], detachable), isPtyOnly);

			// 5. pipes: close() hangs up the program's process group (SIGHUP), its children included
			const pg = await vm.spawn("sh", ["-c", "sleep 1000 & echo $!; wait"], { pty: false });
			const pgReader = pg.stdout.getReader();
			let text = "";
			while (!text.includes("\n")) text += new TextDecoder().decode((await pgReader.read()).value);
			pgReader.releaseLock();
			const child = Number(text.trim());
			assert.ok(child > 1, text);
			await pg.close();
			assert.deepEqual(await pg.ended, { type: "closed" });
			let alive = "";
			for (let i = 0; i < 50; i++) {
				alive = (await vm.exec("sh", ["-c", `for p in ${pg.pid} ${child}; do [ -d /proc/$p ] && echo $p; done; true`])).stdout;
				if (!alive) break;
				await new Promise((r) => setTimeout(r, 100));
			}
			assert.equal(alive, "", "the shell and its sleep are gone");

			// 6. connect() validation
			await assert.rejects(
				vm.connect(7999),
				(e) => e.name === "PtyError" && e.code === "ECONNREFUSED" && /127\.0\.0\.1:7999/.test(e.message),
			);
			await assert.rejects(vm.connect(0), RangeError);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity: kwcmd host commands (args/env/cwd/tty, 4 MiB pipe, EPIPE, signals, kwbox cmd run, addCommand)",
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
				hello: (c) => {
					seen.push({ args: c.args, cwd: c.cwd, uid: c.uid, tty: c.isTTY, foo: c.env.FOO, pid: c.pid });
					return `hello ${c.args.join(",")}\n`;
				},
				upper: async (c) => {
					const dec = new TextDecoder();
					await c.stdin
						.pipeThrough(
							new TransformStream({
								transform: (b, tc) => tc.enqueue(dec.decode(b, { stream: true }).toUpperCase()),
							}),
						)
						.pipeTo(c.stdout);
					return 3;
				},
				boom: () => {
					throw new Error("it broke");
				},
				noawait: (c) => {
					const out = c.stdout.getWriter();
					const err = c.stderr.getWriter();
					for (let i = 0; i < 5; i++) void out.write(`line ${i}\n`);
					void err.write("err\n");
				},
				big: async (c) => {
					const w = c.stdout.getWriter();
					for (let i = 0; i < 4; i++) await w.write(new Uint8Array(1 << 20).fill(120));
				},
				first: async (c) => `first:${new TextDecoder().decode((await c.stdin.getReader().read()).value)}`,
				die: (c) => ({ signal: c.args[0] }),
				ask: async (c) => {
					const w = c.stdout.getWriter();
					await w.write(`${c.cols}x${c.rows} ${c.isTTY.stdin} name? `);
					const { value } = await c.stdin.getReader().read();
					await w.write(`hi ${new TextDecoder().decode(value).trim()}\n`);
				},
			},
		});
		const sh = (script) => vm.exec("sh", ["-c", script]);

		try {
			// 1. args, env, cwd, tty=false, /run/kw/bin symlinks, vm.commands
			const r1 = await sh("cd /tmp && FOO=bar hello a 'b c'; echo rc=$?; command -v hello; readlink /run/kw/bin/hello");
			assert.equal(r1.stdout, "hello a,b c\nrc=0\n/run/kw/bin/hello\n/usr/bin/kwbox\n");
			const call = seen.pop();
			assert.ok(call.pid > 1);
			assert.deepEqual(
				{ ...call, pid: 0 },
				{ args: ["a", "b c"], cwd: "/tmp", uid: 0, tty: { stdin: false, stdout: false, stderr: false }, foo: "bar", pid: 0 },
			);
			assert.deepEqual([...vm.commands.keys()], ["hello", "upper", "boom", "noawait", "big", "first", "die", "ask"]);

			// 2. upper, boom, noawait, 4 MiB pipe & EPIPE (head -c 5)
			const upRes = await sh("echo abc | upper; echo rc=$?");
			assert.equal(upRes.stdout, "ABC\nrc=3\n");
			assert.equal(upRes.stderr, "");

			const boomRes = await sh("boom; echo rc=$?");
			assert.equal(boomRes.stdout, "rc=1\n");
			assert.equal(boomRes.stderr, "boom: it broke\n");

			const noawaitRes = await sh("noawait; echo rc=$?");
			assert.equal(noawaitRes.stdout, "line 0\nline 1\nline 2\nline 3\nline 4\nrc=0\n");
			assert.equal(noawaitRes.stderr, "err\n");

			const bigRes = await sh("big | wc -c; big | head -c 5; echo; echo rc=$?");
			assert.equal(bigRes.stdout, "4194304\nxxxxx\nrc=0\n");

			// 3. Signals returned by host command
			const sigRes = await sh("first </dev/null; echo; die TERM; echo rc=$?; die SIGUSR1; echo rc=$?; die NOPE 2>&1; echo rc=$?");
			assert.equal(sigRes.stdout, 'first:\nrc=143\nrc=138\ndie: unknown signal "NOPE"\nrc=1\n');

			const killRes = await vm.exec("die", ["KILL"]);
			assert.equal(killRes.stdout, "");
			assert.equal(killRes.stderr, "");
			assert.equal(killRes.exitCode, null);
			assert.equal(killRes.signal, 9);

			// 4. Unknown command (127), kwbox cmd run, addCommand replace/remove, bad names
			const unkRes = await sh("ln -s /usr/bin/kwbox /tmp/nope; /tmp/nope; echo rc=$?; kwbox cmd run hello via-run");
			assert.equal(unkRes.stdout, "rc=127\nhello via-run\n");
			assert.equal(unkRes.stderr, "nope: the host does not provide this command\n");

			await vm.addCommand("late", () => 7);
			assert.equal((await sh("late; echo rc=$?")).stdout, "rc=7\n");
			await vm.addCommand("late", () => 8);
			assert.equal((await sh("late; echo rc=$?")).stdout, "rc=8\n");
			await vm.removeCommand("late");
			assert.equal((await sh("late 2>/dev/null; echo rc=$?; ls /run/kw/bin | wc -l")).stdout, "rc=127\n8\n");
			assert.ok(!vm.commands.has("late"));
			for (const bad of ["", "a/b", ".x", "-x", "kwcmd", "kwbox", "a b"]) {
				await assert.rejects(vm.addCommand(bad, () => 0), (e) => e instanceof CommandError && e.code === "EINVAL", bad);
			}

			// 5. Interactive PTY size + stdin prompt
			const pty = await vm.spawn(undefined, [], { cols: 90, rows: 20 });
			let ptyOut = "";
			const unsub = pty.onData((d) => {
				ptyOut += new TextDecoder().decode(d);
			});
			pty.write("ask\n");
			const dl1 = Date.now() + 10000;
			while (!ptyOut.includes("90x20 true name? ") && Date.now() < dl1) {
				await new Promise((r) => setTimeout(r, 30));
			}
			assert.match(ptyOut, /90x20 true name\? /);
			pty.write("bob\n");
			const dl2 = Date.now() + 10000;
			while (!ptyOut.includes("hi bob") && Date.now() < dl2) {
				await new Promise((r) => setTimeout(r, 30));
			}
			assert.match(ptyOut, /hi bob/);
			pty.write("exit\n");
			assert.equal(await pty.exited, 0);
			unsub();
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);
