import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BootError, CommandError, createKernel, directBackend, FileDisk, MemoryFs, MountError, NetStack, nodeFs, PtyError, VsockError } from "../dist/node.js";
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

test(
	"Unkernel api.test.ts parity: multi-mount MemoryFs, computed FsTree, readOnly EROFS, EACCES, symlink, sha256",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let reads = 0;
		const blob = new Uint8Array(256 * 1024);
		for (let i = 0; i < blob.length; i++) blob[i] = (i * 17 + (i >> 9)) & 0xff;
		const sha = (buf) => createHash("sha256").update(buf).digest("hex");

		const rw = new MemoryFs({ "f.txt": "one\n" });
		const ro = new MemoryFs({ "r.txt": "read only\n" });
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			mounts: {
				"/mnt/easy": {
					"hello.txt": "hi from the host\n",
					"now.txt": () => `read ${++reads}\n`,
					dir: {
						sub: { "deep.txt": "deep\n" },
						"a.bin": blob,
					},
				},
				"/mnt/rw": rw,
				"/mnt/rw2": rw,
				"/mnt/ro": { fs: ro, readOnly: true },
			},
		});
		const sh = (script) => vm.exec("sh", ["-c", script]);

		try {
			const r1 = await sh(
				"cat /mnt/easy/hello.txt /mnt/easy/dir/sub/deep.txt; cat /mnt/easy/now.txt; cat /mnt/easy/now.txt; cat /mnt/rw2/f.txt",
			);
			assert.equal(r1.code, 0, r1.stderr);
			assert.match(r1.stdout, /^hi from the host\ndeep\nread \d+\nread \d+\none\n/);
			const [n1, n2] = [...r1.stdout.matchAll(/read (\d+)/g)].map((m) => Number(m[1]));
			assert.ok(n2 > n1, r1.stdout);

			// Guest write/mkdir/mv/ln -s/rm reflect in MemoryFs and second mount
			const r2 = await sh(
				"echo w > /mnt/rw/w.txt && mkdir /mnt/rw/d && mv /mnt/rw/w.txt /mnt/rw/d/w.txt && ln -s d/w.txt /mnt/rw/lnk && cat /mnt/rw2/lnk",
			);
			assert.equal(r2.code, 0, r2.stderr);
			assert.equal(r2.stdout, "w\n");
			assert.equal(rw.readText("/d/w.txt"), "w\n");
			assert.equal(rw.readlink("/lnk"), "d/w.txt");

			// EROFS and EACCES on readOnly / computed mounts
			const rErr = await sh(
				"cat /mnt/easy/nope; echo x > /mnt/ro/x; touch /mnt/ro/r.txt; rm /mnt/ro/r.txt; echo x > /mnt/easy/now.txt; cat /mnt/ro/r.txt",
			);
			assert.match(rErr.stderr, /No such file or directory/);
			assert.match(rErr.stderr, /Read-only file system/);
			assert.match(rErr.stderr, /Permission denied/);
			assert.equal(rErr.stdout, "read only\n");

			// 256 KB sha256 both ways
			const rSha = await sh(
				"sha256sum /mnt/easy/dir/a.bin; dd if=/dev/urandom of=/tmp/up.bin bs=64k count=4 2>/dev/null; cp /tmp/up.bin /mnt/rw/up.bin; sha256sum /tmp/up.bin",
			);
			assert.equal(rSha.code, 0, rSha.stderr);
			const [downHash, upHash] = rSha.stdout.trim().split("\n").map((l) => l.split(/\s+/)[0]);
			assert.equal(downHash, sha(blob));
			assert.equal(sha(rw.readFile("/up.bin")), upHash);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity: PTY lifecycle (sleep 100 & exit, yes & exit, close during output, close HUP trap)",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({ runtime, cpus: 1, initcpio });
		try {
			// 1. sleep 100 & exit ends promptly (<5s)
			const s1 = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			const unsub1 = s1.onData(() => {});
			const t0 = Date.now();
			s1.write("sleep 100 & exit\n");
			assert.deepEqual(await s1.ended, { type: "exit", code: 0 });
			unsub1();
			assert.ok(Date.now() - t0 < 5000, `sleep & exit took ${Date.now() - t0} ms`);

			// 2. yes kwtty-bg-test & exit ends and hangs up background job
			const s2 = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			const unsub2 = s2.onData(() => {});
			s2.write("yes kwtty-bg-test & exit\n");
			assert.deepEqual(await s2.ended, { type: "exit", code: 0 });
			unsub2();
			let bgLeft = "";
			for (let i = 0; i < 30; i++) {
				bgLeft = (await vm.exec("sh", ["-c", "ps | grep -c '[y]es kwtty-bg-test' || true"])).stdout.trim();
				if (bgLeft === "0") break;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.equal(bgLeft, "0", `leftover yes processes: ${bgLeft}`);

			// 3. close() during continuous output ends { type: "closed" } and cleans up
			const s3 = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			let s3Out = "";
			const unsub3 = s3.onData((d) => {
				s3Out += new TextDecoder().decode(d);
			});
			s3.write("yes kwtty-close-test\n");
			const dl3 = Date.now() + 10000;
			while ((s3Out.match(/kwtty-close-test/g)?.length ?? 0) < 10 && Date.now() < dl3) {
				await new Promise((r) => setTimeout(r, 30));
			}
			assert.ok((s3Out.match(/kwtty-close-test/g)?.length ?? 0) >= 10);
			await s3.close();
			assert.deepEqual(await s3.ended, { type: "closed" });
			unsub3();
			let closeLeft = "";
			for (let i = 0; i < 30; i++) {
				closeLeft = (await vm.exec("sh", ["-c", `echo "$(ps | grep -c '[y]es kwtty-close-test' || true):$([ -d /proc/${s3.pid} ] && echo alive)"`])).stdout.trim();
				if (closeLeft === "0:") break;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.equal(closeLeft, "0:", `leftover yes/shell: ${closeLeft}`);

			// 4. close() hangs up foreground job so HUP trap runs
			await vm.exec("sh", ["-c", "rm -f /tmp/kwtty-hup"]);
			const s4 = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			let s4Out = "";
			const unsub4 = s4.onData((d) => {
				s4Out += new TextDecoder().decode(d);
			});
			s4.write(`sh -c 'trap "echo hup > /tmp/kwtty-hup; exit" HUP; echo armed-$((2+3)); while :; do sleep 0.1; done'\n`);
			const dl4 = Date.now() + 10000;
			while (!s4Out.includes("armed-5") && Date.now() < dl4) {
				await new Promise((r) => setTimeout(r, 30));
			}
			assert.match(s4Out, /armed-5/);
			await s4.close();
			assert.deepEqual(await s4.ended, { type: "closed" });
			unsub4();
			let hupVal = "";
			for (let i = 0; i < 30; i++) {
				hupVal = (await vm.exec("sh", ["-c", "cat /tmp/kwtty-hup 2>/dev/null || true"])).stdout.trim();
				if (hupVal === "hup") break;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.equal(hupVal, "hup");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity: connect() half-close, 1 MiB duplex echo, idle relay close, and fetch() 201 Created",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({ runtime, cpus: 1, initcpio });
		const guestServer = async (port, prog) => {
			const srv = await vm.spawn("nc", ["-ll", "-p", String(port), "-e", ...prog], { pty: false });
			void new Response(srv.stdout).arrayBuffer().catch(() => {});
			void new Response(srv.stderr).arrayBuffer().catch(() => {});
			const connect = async () => {
				for (let i = 0; ; i++) {
					try {
						return await vm.connect(port);
					} catch (e) {
						if (e?.code !== "ECONNREFUSED" || i > 100) throw e;
						await new Promise((r) => setTimeout(r, 100));
					}
				}
			};
			return { srv, connect };
		};

		try {
			// 1. Half-close echo
			const { srv, connect } = await guestServer(7000, ["cat"]);
			const enc = new TextEncoder();
			const s = await connect();
			assert.equal(s.port, 7000);
			const w = s.writable.getWriter();
			await w.write(enc.encode("hello, "));
			await w.write(enc.encode("guest\n"));
			await w.close();
			assert.equal(await new Response(s.readable).text(), "hello, guest\n");
			assert.equal(await s.closed, "closed");

			// 2. 1 MiB bidirectional echo under credit flow control
			const N = 1 << 20;
			const data = new Uint8Array(N);
			for (let i = 0; i < N; i++) data[i] = (i * 31 + (i >> 8)) & 0xff;
			const b = await connect();
			const sent = (async () => {
				const bw = b.writable.getWriter();
				for (let i = 0; i < N; i += 50000) await bw.write(data.subarray(i, i + 50000));
				await bw.close();
			})();
			const back = new Uint8Array(await new Response(b.readable).arrayBuffer());
			await sent;
			assert.equal(back.length, N);
			assert.ok(Buffer.from(back).equals(Buffer.from(data)), "1 MiB echo is byte-for-byte");
			assert.equal(await b.closed, "closed");

			// 3. Idle connection close() ends relay cleanly
			const idle = await guestServer(7001, ["sleep", "100"]);
			const c = await idle.connect();
			const cw = c.writable.getWriter();
			await cw.write(enc.encode("x"));
			await cw.close();
			await c.close();
			assert.equal(await c.closed, "closed");
			await idle.srv.close();
			await srv.close();

			// 4. fetch(): GET from guest shell HTTP server (201 Created, custom headers)
			const script = [
				"#!/bin/sh",
				"cr=$(printf '\\r')",
				"read -r line",
				'while IFS= read -r h; do [ "$h" = "$cr" ] || [ -z "$h" ] && break; done',
				'body="hello from the guest: ${line%$cr}"',
				`printf 'HTTP/1.1 201 Created\\r\\nContent-Type: text/plain\\r\\nX-Guest: yes\\r\\nContent-Length: %d\\r\\n\\r\\n%s' "\${#body}" "$body"`,
				"",
			].join("\n");
			await vm.exec("sh", ["-c", "cat > /tmp/kw-http.sh && chmod +x /tmp/kw-http.sh"], { input: script });
			const httpSrv = await guestServer(8000, ["/tmp/kw-http.sh"]);
			await (await httpSrv.connect()).close();
			const res = await vm.fetch("http://guest.example:8000/some/path?q=1");
			assert.equal(res.status, 201);
			assert.equal(res.headers.get("x-guest"), "yes");
			assert.equal(res.headers.get("content-type"), "text/plain");
			assert.equal(await res.text(), "hello from the guest: GET /some/path?q=1 HTTP/1.1");
			await httpSrv.srv.close();
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity: direct networking gateway HTTP fetch + squashfs/overlayfs RW copy-up + erofs registered",
	{ skip: !canRun || !fs.existsSync("/usr/bin/mksquashfs") },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-net-ovl-"));
		const srv = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("hello from the host\n");
		});
		await new Promise((r) => srv.listen(0, "127.0.0.1", r));
		const port = srv.address().port;

		const lowerSrc = path.join(tmpDir, "lower");
		await fsp.mkdir(lowerSrc, { recursive: true });
		await fsp.writeFile(path.join(lowerSrc, "base.txt"), "from-squashfs\n");
		const sqfsPath = path.join(tmpDir, "lower.sqfs");
		execFileSync("/usr/bin/mksquashfs", [lowerSrc, sqfsPath, "-noappend", "-quiet"], { stdio: "pipe" });
		const disk = new FileDisk(sqfsPath, { readOnly: true });
		const net = new NetStack({ backend: directBackend(), hostLoopback: true });

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			disks: [disk],
			net,
		});
		try {
			const res = await vm.exec("sh", [
				"-c",
				[
					"ip addr add 10.0.2.15/24 dev eth0 && ip link set eth0 up && ip route add default via 10.0.2.2",
					`wget -q -O - http://10.0.2.2:${port}/`,
					"grep -w erofs /proc/filesystems",
					"grep -w overlay /proc/filesystems",
					"mkdir -p /mnt/lower /mnt/ovl /mnt/merged",
					"mount -t tmpfs tmpfs /mnt/ovl",
					"mkdir -p /mnt/ovl/upper /mnt/ovl/work",
					"mount -t squashfs -o ro /dev/vda /mnt/lower",
					"mount -t overlay overlay -o lowerdir=/mnt/lower,upperdir=/mnt/ovl/upper,workdir=/mnt/ovl/work /mnt/merged",
					"cat /mnt/merged/base.txt",
					"echo overlay-write >> /mnt/merged/base.txt",
					"cat /mnt/merged/base.txt",
					"cat /mnt/lower/base.txt",
				].join(" && "),
			]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.match(res.stdout, /hello from the host/);
			assert.match(res.stdout, /erofs/);
			assert.match(res.stdout, /overlay/);
			assert.match(res.stdout, /from-squashfs\nfrom-squashfs\noverlay-write\nfrom-squashfs\n/);
			assert.ok(net.stats.tcpOpened >= 1);
		} finally {
			await vm.stop().catch(() => {});
			net.close();
			disk.close();
			srv.closeAllConnections?.();
			srv.close();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Unkernel api.test.ts parity (arm64): multi-mount MemoryFs/FsTree, kwcmd 4 MiB, wasys-test-httpd fetch()",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let reads = 0;
		const rw = new MemoryFs({ "f.txt": "arm64-one\n" });
		const ro = new MemoryFs({ "r.txt": "arm64-ro\n" });
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			mounts: {
				"/mnt/easy": {
					"hello.txt": "arm64-host\n",
					"now.txt": () => `read ${++reads}\n`,
				},
				"/mnt/rw": rw,
				"/mnt/ro": { fs: ro, readOnly: true },
			},
			commands: {
				hello: (c) => `arm64-hello ${c.args.join(",")}\n`,
				big: async (c) => {
					const w = c.stdout.getWriter();
					for (let i = 0; i < 4; i++) await w.write(new Uint8Array(1 << 20).fill(121));
				},
			},
		});
		try {
			const catEasy = await vm.exec("/bin/cat", ["/mnt/easy/hello.txt"]);
			assert.equal(catEasy.stdout, "arm64-host\n");
			const catNow1 = await vm.exec("/bin/cat", ["/mnt/easy/now.txt"]);
			const catNow2 = await vm.exec("/bin/cat", ["/mnt/easy/now.txt"]);
			assert.notEqual(catNow1.stdout, catNow2.stdout);
			const catRw = await vm.exec("/bin/cat", ["/mnt/rw/f.txt"]);
			assert.equal(catRw.stdout, "arm64-one\n");
			const catRo = await vm.exec("/bin/cat", ["/mnt/ro/r.txt"]);
			assert.equal(catRo.stdout, "arm64-ro\n");

			const h = await vm.exec("/run/kw/bin/hello", ["a", "b"]);
			assert.equal(h.stdout, "arm64-hello a,b\n");
			const bigRes = await vm.exec("/run/kw/bin/big", [], { encoding: "buffer", maxBuffer: 8 << 20 });
			assert.equal(bigRes.stdout.length, 4 << 20);
			assert.equal(bigRes.stdout[0], 121);
			await vm.addCommand("arm64late", () => "late-ok\n");
			assert.equal((await vm.exec("/run/kw/bin/arm64late")).stdout, "late-ok\n");

			const httpd = await vm.spawn("/bin/wasys-test-httpd", ["18081"], { pty: false });
			try {
				let res;
				for (let i = 0; i < 60; i++) {
					try {
						res = await vm.fetch("http://127.0.0.1:18081/");
						break;
					} catch (e) {
						if (e?.code !== "ECONNREFUSED" || i === 59) throw e;
						await new Promise((r) => setTimeout(r, 100));
					}
				}
				assert.equal(res.status, 200);
				assert.match(await res.text(), /WASYS_HTTP_OK/);
			} finally {
				await httpd.close().catch(() => {});
			}
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity (worker: true): WorkerKernel exec, spawn, mounts, commands, connect/fetch",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		await assert.rejects(
			() => createKernel({ worker: true, runtime, cpus: 1, initcpio, vsock: false, commands: { x: () => 0 } }),
			(e) => e instanceof CommandError && e.code === "ENODEV",
		);
		const noVsock = await createKernel({ worker: true, runtime, cpus: 1, initcpio, vsock: false });
		try {
			await assert.rejects(
				() => noVsock.connect(1234),
				(e) => e instanceof PtyError && e.code === "ENODEV",
			);
		} finally {
			await noVsock.stop().catch(() => {});
		}

		const rw = new MemoryFs({ "w.txt": "worker-rw\n" });
		const vm = await createKernel({
			worker: true,
			runtime,
			cpus: 1,
			initcpio,
			mounts: {
				"/mnt/easy": { "msg.txt": "from-worker-mount\n" },
				"/mnt/rw": rw,
			},
			commands: {
				hello: (c) => `worker-hello ${c.args.join(",")}\n`,
			},
		});
		try {
			const r = await vm.exec("sh", [
				"-c",
				"cat /mnt/easy/msg.txt /mnt/rw/w.txt; echo updated > /mnt/rw/out.txt; hello a b",
			]);
			assert.equal(r.exitCode, 0, r.stderr);
			assert.equal(r.stdout, "from-worker-mount\nworker-rw\nworker-hello a,b\n");
			assert.equal(rw.readText("/out.txt"), "updated\n");

			await vm.addCommand("dyn", () => "dyn-ok\n");
			assert.equal((await vm.exec("dyn")).stdout, "dyn-ok\n");
			await vm.removeCommand("dyn");
			assert.equal((await vm.exec("sh", ["-c", "dyn 2>/dev/null; echo rc=$?"])).stdout, "rc=127\n");

			const srv = await vm.spawn("nc", ["-ll", "-p", "7002", "-e", "cat"], { pty: false });
			try {
				let sock;
				for (let i = 0; i < 60; i++) {
					try {
						sock = await vm.connect(7002);
						break;
					} catch (e) {
						if (e?.code !== "ECONNREFUSED" || i === 59) throw e;
						await new Promise((r) => setTimeout(r, 100));
					}
				}
				const w = sock.writable.getWriter();
				await w.write(new TextEncoder().encode("worker-echo\n"));
				await w.close();
				assert.equal(await new Response(sock.readable).text(), "worker-echo\n");
				assert.equal(await sock.closed, "closed");
			} finally {
				await srv.close().catch(() => {});
			}
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity: exec() maxBuffer ENOBUFS, AbortSignal ABORTED, stopped ECONNABORTED, snapshot().ttys",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({ runtime, cpus: 1, initcpio });
		try {
			// 1. maxBuffer -> ENOBUFS
			await assert.rejects(
				() => vm.exec("seq", ["1", "5000"], { maxBuffer: 1024 }),
				(e) => e instanceof PtyError && e.code === "ENOBUFS",
			);

			// 2. AbortSignal -> ABORTED (and kills child)
			const ac = new AbortController();
			setTimeout(() => ac.abort(), 150);
			await assert.rejects(
				() => vm.exec("sleep", ["30"], { signal: ac.signal }),
				(e) => e instanceof PtyError && e.code === "ABORTED",
			);

			// 3. Detachable PTY appears in snapshot().ttys and disappears on close()
			const d = await vm.spawn(undefined, [], { cols: 80, rows: 24, detachable: true });
			assert.ok(d.sessionId && /^[0-9a-f]{32}$/.test(d.sessionId));
			const unsub = d.onData(() => {});
			const snap1 = await vm.snapshot();
			assert.ok(snap1.ttys?.some((t) => t.id === d.sessionId && t.pid === d.pid), "snapshot().ttys lists active detachable session");
			await d.close();
			assert.deepEqual(await d.ended, { type: "closed" });
			unsub();
			const snap2 = await vm.snapshot();
			assert.ok(!snap2.ttys?.some((t) => t.id === d.sessionId), "closed detachable session removed from snapshot().ttys");
		} finally {
			await vm.stop().catch(() => {});
		}

		// 4. Operations on stopped kernel reject with ECONNABORTED
		await assert.rejects(
			() => vm.mount("/x", { a: "b" }),
			(e) => (e instanceof MountError || e instanceof PtyError) && e.code === "ECONNABORTED",
		);
		await assert.rejects(
			() => vm.exec("true"),
			(e) => e instanceof PtyError && e.code === "ECONNABORTED",
		);
		await assert.rejects(
			() => vm.connect(80),
			(e) => e instanceof PtyError && e.code === "ECONNABORTED",
		);
	},
);

test(
	"Unkernel api.test.ts parity (worker: true): NetSpec direct networking gateway fetch + WorkerKernel spawn/attach",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const srv = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("worker-netspec-ok\n");
		});
		await new Promise((r) => srv.listen(0, "127.0.0.1", r));
		const port = srv.address().port;

		const vm = await createKernel({
			worker: true,
			runtime,
			cpus: 1,
			initcpio,
			net: { kind: "net", backend: { kind: "direct" }, hostLoopback: true },
		});
		try {
			const r = await vm.exec("sh", [
				"-c",
				`ip addr add 10.0.2.15/24 dev eth0 && ip link set eth0 up && ip route add default via 10.0.2.2 && wget -q -O - http://10.0.2.2:${port}/`,
			]);
			assert.equal(r.exitCode, 0, r.stderr);
			assert.equal(r.stdout, "worker-netspec-ok\n");

			// WorkerKernel spawn(pty: false)
			const sub = await vm.spawn("cat", [], { pty: false });
			const outP = new Response(sub.stdout).text();
			const w = sub.stdin.getWriter();
			await w.write("worker-pipe\n");
			await w.close();
			assert.deepEqual(await sub.ended, { type: "exit", code: 0 });
			assert.equal(await outP, "worker-pipe\n");
		} finally {
			await vm.stop().catch(() => {});
			srv.closeAllConnections?.();
			srv.close();
		}
	},
);

test(
	"Unkernel api.test.ts parity (arm64): ENOBUFS, AbortSignal ABORTED, snapshot().ttys, DETACH/ATTACH",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({ runtime, cpus: 1, initcpio });
		try {
			// 1. maxBuffer -> ENOBUFS on arm64
			const bigInput = new Uint8Array(8192).fill(65);
			await assert.rejects(
				() => vm.exec("/bin/cat", [], { input: bigInput, maxBuffer: 512 }),
				(e) => e instanceof PtyError && e.code === "ENOBUFS",
			);

			// 2. AbortSignal -> ABORTED on arm64
			const ac = new AbortController();
			setTimeout(() => ac.abort(), 150);
			await assert.rejects(
				() => vm.exec("/bin/wasys-test-httpd", ["18082"], { signal: ac.signal }),
				(e) => e instanceof PtyError && e.code === "ABORTED",
			);

			// 3. Detachable PTY on arm64 -> snapshot().ttys + close()
			const d = await vm.spawn("/bin/wasys-test-httpd", ["18083"], { cols: 80, rows: 24, detachable: true });
			assert.ok(d.sessionId && /^[0-9a-f]{32}$/.test(d.sessionId));
			const unsub = d.onData(() => {});
			const snap = await vm.snapshot();
			assert.ok(snap.ttys?.some((t) => t.id === d.sessionId && t.pid === d.pid));
			await d.close();
			assert.deepEqual(await d.ended, { type: "closed" });
			unsub();
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity: vm.vsock listen()/accept()/connect() 4 MiB duplex, EADDRINUSE, ECONNREFUSED, reset(), stats()",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			vsock: { bufferSize: 64 * 1024 },
		});
		const v = vm.vsock;
		assert.ok(v);
		assert.equal(v.guestCid, 3);
		const sha = (b) => createHash("sha256").update(b).digest("hex");
		const SIZE = 4 << 20;

		try {
			// 1. Guest connects to host listener, 4 MiB bidirectional echo
			const echo = v.listen(5000);
			assert.throws(() => v.listen(5000), (e) => e instanceof VsockError && e.code === "EADDRINUSE");
			const echoed = (async () => {
				const c = await echo.accept();
				assert.ok(c && c.localPort === 5000 && c.remotePort > 0);
				const hash = createHash("sha256");
				let n = 0;
				await c.readable
					.pipeThrough(
						new TransformStream({
							transform(chunk, ctl) {
								hash.update(chunk);
								n += chunk.length;
								ctl.enqueue(chunk);
							},
						}),
					)
					.pipeTo(c.writable);
				return { n, sum: hash.digest("hex"), closed: await c.closed };
			})();
			const r1 = await vm.exec("sh", [
				"-c",
				`head -c ${SIZE} /dev/urandom > /tmp/blob && kwbox vsock connect 5000 < /tmp/blob > /tmp/back && sha256sum /tmp/blob /tmp/back`,
			]);
			assert.equal(r1.exitCode, 0, r1.stderr);
			const blob = r1.stdout.match(/([0-9a-f]{64})\s+\/tmp\/blob/)?.[1];
			const back = r1.stdout.match(/([0-9a-f]{64})\s+\/tmp\/back/)?.[1];
			const e = await echoed;
			assert.equal(e.n, SIZE);
			assert.equal(e.sum, blob);
			assert.equal(back, blob);
			assert.equal(e.closed, "closed");
			echo.close();

			// 2. Host connects to guest listener, sends 4 MiB, guest half-closes after sending reply-42
			const gl = await vm.spawn(
				"sh",
				["-c", "echo reply-42 > /tmp/reply && kwbox vsock listen 5001 < /tmp/reply > /tmp/in && sha256sum /tmp/in"],
				{ pty: false },
			);
			const errReader = gl.stderr.getReader();
			let glErr = "";
			while (!glErr.includes("kwvsock: listening on port 5001")) {
				const { done, value } = await errReader.read();
				if (done) break;
				glErr += new TextDecoder().decode(value);
			}
			errReader.releaseLock();
			const outP = new Response(gl.stdout).text();
			const data = new Uint8Array(SIZE);
			for (let i = 0, x = 12345; i < SIZE; i++) data[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
			const c = await v.connect(5001);
			assert.ok(c.localPort >= 49152 && c.remotePort === 5001);
			const replyP = new Response(c.readable).text();
			const w = c.writable.getWriter();
			for (let i = 0; i < SIZE; i += 100000) await w.write(data.subarray(i, i + 100000));
			await w.close();
			assert.equal(await replyP, "reply-42\n");
			assert.equal(await c.closed, "closed");
			assert.deepEqual(await gl.ended, { type: "exit", code: 0 });
			const out2 = await outP;
			assert.equal(out2.match(/([0-9a-f]{64})\s+\/tmp\/in/)?.[1], sha(data));

			// 3. Refused both ways + host reset() during guest send
			await assert.rejects(v.connect(5999), (e) => e instanceof VsockError && e.code === "ECONNREFUSED");
			const rRef = await vm.exec("sh", ["-c", "kwbox vsock connect 5002 < /dev/null; echo rc=$?"]);
			assert.match(rRef.stderr, /kwvsock: connect: Connection reset by peer/);
			assert.equal(rRef.stdout, "rc=1\n");

			let resetClosed;
			const rst = v.listen(5003, (conn) => {
				resetClosed = conn.closed;
				void (async () => {
					const r = conn.readable.getReader();
					await r.read();
					conn.reset();
					await r.read().catch(() => {});
				})();
			});
			const rRst = await vm.exec("sh", ["-c", "yes | kwbox vsock connect 5003 > /dev/null; echo rc=$?"]);
			assert.match(rRst.stderr, /kwvsock: send:/);
			assert.equal(rRst.stdout, "rc=1\n");
			assert.equal(await resetClosed, "reset");
			rst.close();

			const st = v.stats();
			assert.ok(st.accepted >= 2 && st.connected >= 1 && st.refused >= 1 && st.resets >= 1, JSON.stringify(st));
			assert.equal(st.open, 0);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity (arm64 + worker: true): vm.vsock listen()/accept() + kwbox vsock connect",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);

		// 1. arm64
		{
			const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const vm = await createKernel({ runtime, cpus: 1, initcpio });
			try {
				const l = vm.vsock.listen(5000);
				assert.throws(() => vm.vsock.listen(5000), (e) => e instanceof VsockError && e.code === "EADDRINUSE");
				const echoed = (async () => {
					const c = await l.accept();
					assert.ok(c && c.localPort === 5000);
					await c.readable.pipeTo(c.writable);
					return c.closed;
				})();
				const payload = new Uint8Array(512 * 1024);
				for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 7) & 0xff;
				const res = await vm.exec("/usr/bin/kwbox", ["vsock", "connect", "5000"], {
					input: payload,
					encoding: "buffer",
					maxBuffer: 2 << 20,
				});
				assert.equal(res.exitCode, 0, new TextDecoder().decode(res.stderr));
				assert.ok(Buffer.from(res.stdout).equals(Buffer.from(payload)), "arm64 kwbox vsock 512KB echo");
				assert.equal(await echoed, "closed");
				l.close();
				await assert.rejects(vm.vsock.connect(5999), (e) => e instanceof VsockError && e.code === "ECONNREFUSED");
			} finally {
				await vm.stop().catch(() => {});
			}
		}

		// 2. worker: true
		{
			const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const vm = await createKernel({ worker: true, runtime, cpus: 1, initcpio });
			try {
				const l = vm.vsock.listen(5010);
				const echoed = (async () => {
					const c = await l.accept();
					await c.readable.pipeTo(c.writable);
					return c.closed;
				})();
				const res = await vm.exec("kwbox", ["vsock", "connect", "5010"], { input: "worker-vsock-ok\n" });
				assert.equal(res.exitCode, 0, res.stderr);
				assert.equal(res.stdout, "worker-vsock-ok\n");
				assert.equal(await echoed, "closed");
				l.close();
			} finally {
				await vm.stop().catch(() => {});
			}
		}
	},
);

test(
	"Unkernel api.test.ts parity: runtime vm.mount()/unmount() + MountError (EBUSY/ENOTDIR) + nodeFs + arm64 + worker + execModuleCache",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);

		// 1. x86_64 runtime vm.mount / unmount / MountError / repeated /bin/echo latency
		{
			const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-dyn-mount-"));
			await fsp.mkdir(path.join(scratch, "sub"), { recursive: true });
			await fsp.writeFile(path.join(scratch, "sub", "h.txt"), "host file\n");

			const vm = await createKernel({ runtime, cpus: 1, initcpio });
			try {
				await vm.exec("sh", ["-c", "mkdir -p /etc && echo root:x:0:0::/root:/bin/sh > /etc/passwd"]);
				const m = await vm.mount("/work", nodeFs(scratch));
				assert.equal(m.mounted, true);

				await assert.rejects(
					() => vm.mount("/work", { a: "b" }),
					(e) => e instanceof MountError && e.code === "EBUSY",
				);
				await assert.rejects(
					() => vm.mount("/proc", { a: "b" }),
					(e) => e instanceof MountError && e.code === "EBUSY" && /already a mount point/.test(e.message),
				);
				await assert.rejects(
					() => vm.mount("/etc/passwd", { a: "b" }),
					(e) => e instanceof MountError && e.code === "ENOTDIR",
				);

				const r = await vm.exec("sh", [
					"-c",
					"cat /work/sub/h.txt; echo made > /work/sub/g.txt; mkdir /work/nd; ln -s sub/g.txt /work/gl; mv /work/sub/g.txt /work/nd/g.txt; ls /work",
				]);
				assert.equal(r.exitCode, 0, r.stderr);
				assert.match(r.stdout, /host file\n/);
				assert.equal(await fsp.readFile(path.join(scratch, "nd", "g.txt"), "utf8"), "made\n");
				assert.ok((await fsp.lstat(path.join(scratch, "gl"))).isSymbolicLink());

				// Busy mount cannot be unmounted while holder has cwd there
				const holder = await vm.spawn("sh", ["-c", "cd /work && echo in && read _"], { pty: false });
				const hr = holder.stdout.getReader();
				let hOut = "";
				while (!hOut.includes("in\n")) {
					const { done, value } = await hr.read();
					if (done) break;
					hOut += new TextDecoder().decode(value);
				}
				void (async () => {
					try {
						while (!(await hr.read()).done) {}
					} catch {}
				})();
				void new Response(holder.stderr).arrayBuffer().catch(() => {});
				await assert.rejects(
					() => m.unmount(),
					(e) => e instanceof MountError && e.code === "EBUSY",
				);
				assert.equal(m.mounted, true);

				const hw = holder.stdin.getWriter();
				await hw.write("\n");
				await hw.close();
				assert.deepEqual(await holder.ended, { type: "exit", code: 0 });

				await m.unmount();
				assert.equal(m.mounted, false);
				assert.equal(vm.mounts.has("/work"), false);
				assert.equal((await vm.exec("sh", ["-c", "grep -c ' /work ' /proc/mounts || true"])).stdout.trim(), "0");

				// Repeated /bin/echo execs hit execModuleCache cleanly
				const t0 = performance.now();
				for (let i = 0; i < 5; i++) {
					const er = await vm.exec("/bin/echo", ["cached", String(i)]);
					assert.equal(er.exitCode, 0);
					assert.equal(er.stdout, `cached ${i}\n`);
				}
				const avgMs = (performance.now() - t0) / 5;
				console.log(`wasys x86_64 cached /bin/echo avg: ${avgMs.toFixed(1)} ms`);
			} finally {
				await vm.stop().catch(() => {});
				await fsp.rm(scratch, { recursive: true, force: true });
			}
		}

		// 2. arm64 runtime vm.mount / unmount
		{
			const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const vm = await createKernel({ runtime, cpus: 1, initcpio });
			try {
				const m = await vm.mount("/mnt/dyn", new MemoryFs({ "a.txt": "arm64-dyn\n" }));
				assert.equal(m.mounted, true);
				assert.equal((await vm.exec("/bin/cat", ["/mnt/dyn/a.txt"])).stdout, "arm64-dyn\n");
				await m.unmount();
				assert.equal(m.mounted, false);
			} finally {
				await vm.stop().catch(() => {});
			}
		}

		// 3. worker: true runtime vm.mount / unmount
		{
			const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const vm = await createKernel({ worker: true, runtime, cpus: 1, initcpio });
			try {
				const m = await vm.mount("/mnt/wdyn", new MemoryFs({ "w.txt": "worker-dyn\n" }));
				assert.equal(m.mounted, true);
				assert.equal((await vm.exec("cat", ["/mnt/wdyn/w.txt"])).stdout, "worker-dyn\n");
				await m.unmount();
				assert.equal(m.mounted, false);
			} finally {
				await vm.stop().catch(() => {});
			}
		}
	},
);

test(
	"Unkernel api.test.ts parity: EREMOTE start failures, resize/stty, 300 KB binary exec, detachable RangeError, >16 disks, poweroff & mount close()",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);

		// 1. Pre-boot validation: vsock:false + commands -> CommandError("ENODEV"), >16 disks -> BootError
		await assert.rejects(
			() => createKernel({ runtime, vsock: false, commands: { x: () => 0 } }),
			(e) => e instanceof CommandError && e.code === "ENODEV",
		);
		const tooManyDisks = Array.from({ length: 17 }, () => new Uint8Array(4096));
		await assert.rejects(
			() => createKernel({ runtime, disks: tooManyDisks }),
			(e) => e instanceof BootError,
		);

		for (const arch of ["x86_64", "arm64"]) {
			const cpioPath = await buildBaseInitramfs({ arch });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			let mountClosedCount = 0;
			const mem = new MemoryFs({ "probe.txt": "ok\n" });
			const origClose = mem.close?.bind(mem);
			mem.close = () => {
				mountClosedCount++;
				origClose?.();
			};

			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				mounts: { "/mnt/tracked": mem },
			});
			try {
				// 2. EREMOTE start failures: exec/spawn/spawn(pty:false) with stage & guestCode
				const f = "/mnt/tracked/probe.txt";
				const cases = [
					["/no/such/program", {}, "exec", "ENOENT", /^kwtty: exec \/no\/such\/program: No such file or directory$/],
					[f, {}, "exec", "EACCES", /^kwtty: exec \/mnt\/tracked\/probe\.txt: Permission denied$/],
					["true", { cwd: "/no/such/dir" }, "chdir", "ENOENT", /^kwtty: chdir \/no\/such\/dir: No such file or directory$/],
					["true", { cwd: f }, "chdir", "ENOTDIR", /^kwtty: chdir \/mnt\/tracked\/probe\.txt: Not a directory$/],
					["true", { user: "kwtty-nobody" }, "user", undefined, /^kwtty: no user kwtty-nobody$/],
				];
				for (const [file, opts, stage, guestCode, message] of cases) {
					const want = (e) =>
						e instanceof PtyError &&
						e.code === "EREMOTE" &&
						message.test(e.message) &&
						e.stage === stage &&
						e.guestCode === guestCode;
					await assert.rejects(() => vm.exec(file, [], opts), want, `${arch} exec ${file}`);
					await assert.rejects(() => vm.spawn(file, [], opts), want, `${arch} spawn ${file}`);
					await assert.rejects(() => vm.spawn(file, [], { ...opts, pty: false }), want, `${arch} spawn(pipes) ${file}`);
				}

				// 3. RangeError on detachable pipes / exec
				await assert.rejects(() => vm.exec("true", [], { detachable: true }), RangeError);
				await assert.rejects(() => vm.spawn("true", [], { pty: false, detachable: true }), RangeError);

				// 4. PTY resize() -> stty size -> exit
				if (arch === "x86_64") {
					const pty = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
					const ptyOut = [];
					const reader = pty.output.getReader();
					const drain = (async () => {
						while (true) {
							const { done, value } = await reader.read();
							if (done) break;
							ptyOut.push(value);
						}
					})();
					await pty.resize(132, 50);
					assert.deepEqual([pty.cols, pty.rows], [132, 50]);
					await pty.write("stty size; exit 3\n");
					assert.deepEqual(await pty.ended, { type: "exit", code: 3 });
					await drain;
					const ptyText = Buffer.concat(ptyOut.map((c) => Buffer.from(c))).toString("utf8");
					assert.match(ptyText, /^50 132\r?$/m, ptyText);
				} else {
					const pty = await vm.spawn("stty", ["size"], { rows: 50, cols: 132 });
					const ptyOut = [];
					const reader = pty.output.getReader();
					const drain = (async () => {
						while (true) {
							const { done, value } = await reader.read();
							if (done) break;
							ptyOut.push(value);
						}
					})();
					assert.deepEqual([pty.cols, pty.rows], [132, 50]);
					assert.deepEqual(await pty.ended, { type: "exit", code: 0 });
					await drain;
					const ptyText = Buffer.concat(ptyOut.map((c) => Buffer.from(c))).toString("utf8");
					assert.match(ptyText, /^50 132\r?$/m, ptyText);
				}

				// 5. 300 KB binary exec() byte-for-byte round-trip
				const payload = new Uint8Array(300 * 1024);
				for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + (i >> 8)) & 0xff;
				const binRes = await vm.exec("cat", [], { input: payload, encoding: "buffer" });
				assert.equal(binRes.exitCode, 0);
				assert.equal(binRes.stdout.byteLength, payload.byteLength);
				assert.ok(Buffer.from(binRes.stdout).equals(Buffer.from(payload)), `${arch} 300KB binary mismatch`);

				// 6. poweroff -> vm.exited.code === 0, mount close() called once, vsock connect -> ECONNABORTED
				if (arch === "x86_64") {
					const ps = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
					void new Response(ps.output).arrayBuffer().catch(() => {});
					await ps.write("poweroff\n");
				} else {
					void vm.exec("poweroff").catch(() => {});
				}
				const exited = await vm.exited;
				assert.equal(exited.code, 0);
				assert.equal(mountClosedCount, 1);
				await assert.rejects(() => vm.vsock.connect(5001), (e) => e instanceof VsockError && e.code === "ECONNABORTED");
			} finally {
				await vm.stop().catch(() => {});
			}
			assert.equal(mountClosedCount, 1);
		}
	},
);


