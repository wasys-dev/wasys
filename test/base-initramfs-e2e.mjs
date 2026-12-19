import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import test from "node:test";

import { createKernel, directBackend, WorkerKernel } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const BUSYBOX_PATH = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";

const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(ROOTFS_TEMPLATE) && fs.existsSync(BUSYBOX_PATH);

test(
	"Base initramfs E2E (api.test.ts parity): inline exec/spawn/connect/fetch + onProgress + FsTree + directBackend",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const stages = [];
		let output = "";
		let ready = false;
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			// Omit vsock: true to verify default-on vsock parity with unkernel.
			net: directBackend(),
			mounts: {
				"/mnt/host": {
					"greeting.txt": "hello-fstree\n",
				},
			},
			commands: {
				hosthello: (ctx) => `hello:${ctx.args.join(",")}\n`,
				hoststdin: async (ctx) => {
					const chunks = [];
					const reader = ctx.stdin.getReader();
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						chunks.push(value);
					}
					const text = new TextDecoder().decode(Buffer.concat(chunks));
					return `stdin:${text}`;
				},
			},
			onProgress: (p) => stages.push(p.stage),
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
				if (output.includes("Run /init as init process")) {
					ready = true;
				}
			},
		});

		let httpd;
		try {
			assert.equal(vm.transport, "inline");
			assert.ok(stages.includes("compiled"));
			assert.ok(stages.includes("memory"));
			assert.ok(stages.includes("instantiate"));
			assert.equal(stages.at(-1), "start");

			const deadline = Date.now() + 20000;
			while (!ready && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(ready, `Base initramfs did not reach /init; output=${output}`);
			assert.ok(vm.vsock, "vm.vsock should be enabled by default");

			// 1. exec(): echo, uname, FsTree cat, sh builtin
			const echoRes = await vm.exec("/bin/echo", ["wasys-base-ok"]);
			assert.equal(echoRes.code, 0, `echoRes=${JSON.stringify(echoRes)}`);
			assert.equal(echoRes.stdout.trim(), "wasys-base-ok");

			const unameRes = await vm.exec("/bin/uname", ["-a"]);
			assert.equal(unameRes.code, 0);
			assert.match(unameRes.stdout, /Linux/);

			const directCatRes = await vm.exec("/bin/cat", ["/mnt/host/greeting.txt"]);
			assert.equal(directCatRes.code, 0, `directCatRes=${JSON.stringify(directCatRes)}`);
			assert.equal(directCatRes.stdout.trim(), "hello-fstree");

			const shCatRes = await vm.exec("/bin/sh", ["-c", "cat /mnt/host/greeting.txt"]);
			assert.equal(shCatRes.code, 0, `shCatRes=${JSON.stringify(shCatRes)}`);
			assert.equal(shCatRes.stdout.trim(), "hello-fstree");

			const shRes = await vm.exec("/bin/sh", ["-c", "echo SH_BUILTIN_OK"]);
			assert.equal(shRes.code, 0, `shRes=${JSON.stringify(shRes)}`);
			assert.equal(shRes.stdout.trim(), "SH_BUILTIN_OK");

			// 2. exec() options: encoding: "buffer", cwd, env, input (stdin), non-zero exit
			const bufRes = await vm.exec("/bin/echo", ["buf-ok"], { encoding: "buffer" });
			assert.equal(bufRes.code, 0);
			assert.ok(bufRes.stdout instanceof Uint8Array);
			assert.equal(new TextDecoder().decode(bufRes.stdout).trim(), "buf-ok");

			const envPwdRes = await vm.exec("/bin/sh", ["-c", "pwd; echo $WASYS_ENV_TEST"], {
				cwd: "/mnt/host",
				env: { WASYS_ENV_TEST: "42" },
			});
			assert.equal(envPwdRes.code, 0, `envPwdRes=${JSON.stringify(envPwdRes)}`);
			assert.equal(envPwdRes.stdout.trim(), "/mnt/host\n42");

			const stdinRes = await vm.exec("/bin/cat", [], { input: "from-stdin\n" });
			assert.equal(stdinRes.code, 0, `stdinRes=${JSON.stringify(stdinRes)}`);
			assert.equal(stdinRes.stdout, "from-stdin\n");

			const falseRes = await vm.exec("/bin/false");
			assert.equal(falseRes.code, 1);

			// 3. spawn({ pty: false }) pipes + spawn() PTY
			const pipeProc = await vm.spawn("/bin/cat", [], { pty: false });
			const pipeChunks = [];
			const unsubPipe = pipeProc.onStdout((d) => pipeChunks.push(new TextDecoder().decode(d)));
			pipeProc.write("pipe-line-1\n");
			pipeProc.closeStdin();
			assert.equal(await pipeProc.exited, 0);
			unsubPipe();
			assert.equal(pipeChunks.join(""), "pipe-line-1\n");

			const ptyProc = await vm.spawn("/bin/sh", ["-c", "echo PTY_OK"]);
			const ptyChunks = [];
			const unsubPty = ptyProc.onData((d) => ptyChunks.push(new TextDecoder().decode(d)));
			assert.equal(await ptyProc.exited, 0);
			unsubPty();
			assert.match(ptyChunks.join(""), /PTY_OK/);

			// 3b. Detachable PTY + vm.attach() + replay + ENOENT
			const detPty = await vm.spawn("/bin/sh", [], { detachable: true, detachTimeout: 10000 });
			assert.ok(detPty.sessionId, "detachable PTY should expose sessionId");
			let detOut = "";
			const unsubDet = detPty.onData((d) => {
				detOut += new TextDecoder().decode(d);
			});
			detPty.write("echo DETACH_MARKER_42\n");
			const detDeadline = Date.now() + 10000;
			while (!detOut.includes("DETACH_MARKER_42") && Date.now() < detDeadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(detOut, /DETACH_MARKER_42/);
			unsubDet();

			const attPty = await vm.attach(detPty.sessionId, { replay: true });
			assert.ok((attPty.replayBytes ?? 0) > 0, `expected replayBytes > 0, got ${attPty.replayBytes}`);
			let attOut = "";
			const attReader = attPty.output.getReader();
			const attPump = (async () => {
				for (;;) {
					const { done, value } = await attReader.read();
					if (done) break;
					attOut += new TextDecoder().decode(value);
				}
			})();
			const repDeadline = Date.now() + 10000;
			while (!attOut.includes("DETACH_MARKER_42") && Date.now() < repDeadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(attOut, /DETACH_MARKER_42/, `replayed output=${attOut}`);
			await attPty.write("echo AFTER_ATTACH_OK\nexit\n");
			const attEnd = await attPty.ended;
			await attPump;
			assert.deepEqual(attEnd, { type: "exit", code: 0 });
			assert.match(attOut, /AFTER_ATTACH_OK/);

			await assert.rejects(
				() => vm.attach("nonexistent-session-id"),
				(err) => err && err.code === "ENOENT",
			);

			// 4. Concurrent guest TCP/HTTP server + vm.connect() + vm.fetch() + ECONNREFUSED
			await assert.rejects(
				() => vm.connect(18081),
				(err) => err && (err.code === "EREMOTE" || /ECONNREFUSED/i.test(String(err.message))),
			);

			httpd = await vm.spawn("/bin/wasys-test-httpd", ["18080"], { pty: false });
			let listening = false;
			const unsubHttpd = httpd.onStdout((d) => {
				if (new TextDecoder().decode(d).includes("HTTPD_LISTENING:18080")) {
					listening = true;
				}
			});
			const listenDeadline = Date.now() + 10000;
			while (!listening && Date.now() < listenDeadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(listening, "guest /bin/wasys-test-httpd did not start listening");
			unsubHttpd();

			// Raw TCP loopback via vm.connect(18080)
			const sock = await vm.connect(18080);
			const w = sock.writable.getWriter();
			await w.write(new TextEncoder().encode("GET /raw HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
			await w.close();
			const r = sock.readable.getReader();
			let rawResp = "";
			while (!rawResp.includes("WASYS_HTTP_OK")) {
				const { done, value } = await r.read();
				if (done) break;
				rawResp += new TextDecoder().decode(value);
			}
			await r.cancel().catch(() => {});
			assert.match(rawResp, /200 OK[\s\S]*WASYS_HTTP_OK/);

			// HTTP/1.1 fetch via vm.fetch()
			const fetchRes = await vm.fetch("http://127.0.0.1:18080/ping");
			assert.equal(fetchRes.status, 200);
			assert.equal(await fetchRes.text(), "WASYS_HTTP_OK");

			// 5. Host commands via in-process wasys-agent (opts.commands + stdin + parallel + addCommand + removeCommand)
			const cmdRes = await vm.exec("hosthello", ["wasys", "x86_64"]);
			assert.equal(cmdRes.code, 0, `cmdRes=${JSON.stringify(cmdRes)}`);
			assert.equal(cmdRes.stdout, "hello:wasys,x86_64\n");

			const cmdStdinRes = await vm.exec("hoststdin", [], { input: "hello-inproc-stdin" });
			assert.equal(cmdStdinRes.code, 0, `cmdStdinRes=${JSON.stringify(cmdStdinRes)}`);
			assert.equal(cmdStdinRes.stdout, "stdin:hello-inproc-stdin");

			const parResults = await Promise.all(
				Array.from({ length: 10 }, (_, i) => vm.exec("hosthello", ["p", String(i)])),
			);
			for (let i = 0; i < 10; i++) {
				assert.equal(parResults[i].code, 0, `parResults[${i}]=${JSON.stringify(parResults[i])}`);
				assert.equal(parResults[i].stdout, `hello:p,${i}\n`);
			}

			await vm.addCommand("dynadd", (ctx) => `sum:${Number(ctx.args[0]) + Number(ctx.args[1])}\n`);
			const dynRes = await vm.exec("dynadd", ["20", "22"]);
			assert.equal(dynRes.code, 0, `dynRes=${JSON.stringify(dynRes)}`);
			assert.equal(dynRes.stdout, "sum:42\n");
			await vm.removeCommand("dynadd");
			assert.equal(await vm.sync(), true);
			const st = vm.stats();
			assert.ok(st.uptimeMs > 0 && st.vsock && st.vsock.totalConnections > 0 && st.vsock.bytesTx > 0);
		} finally {
			httpd?.kill();
			await vm.stop().catch(() => {});
		}
		assert.equal(await vm.sync(), true);
	},
);

test(
	"Base initramfs E2E (api.test.ts parity): createKernel({ worker: true }) boots vmlinux.wasm as WorkerKernel",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const stages = [];
		const vm = await createKernel({
			worker: true,
			runtime,
			cpus: 1,
			initcpio,
			onProgress: (p) => stages.push(p.stage),
		});
		try {
			assert.ok(vm instanceof WorkerKernel);
			assert.equal(vm.transport, "shared");
			assert.equal(stages[0], "worker");
			assert.equal(stages.at(-1), "start");
			const res = await vm.exec("/bin/echo", ["from-worker"]);
			assert.equal(res.code, 0);
			assert.equal(res.stdout.trim(), "from-worker");

			const httpd = await vm.spawn("/bin/wasys-test-httpd", ["18082"], { pty: false });
			let listening = false;
			const unsub = httpd.onStdout((d) => {
				if (new TextDecoder().decode(d).includes("HTTPD_LISTENING:18082")) {
					listening = true;
				}
			});
			const dl = Date.now() + 10000;
			while (!listening && Date.now() < dl) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(listening, "worker httpd did not start listening");
			unsub();
			const fetchRes = await vm.fetch("http://127.0.0.1:18082/worker");
			assert.equal(fetchRes.status, 200);
			assert.equal(await fetchRes.text(), "WASYS_HTTP_OK");
			httpd.kill();
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Base initramfs E2E (arm64 parity): exec, FsTree virtiofs, spawn httpd + connect/fetch, and kwbox commands on vmlinux.wasm",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			net: directBackend(),
			mounts: {
				"/mnt/host": {
					"greeting.txt": "hello-arm64-fstree\n",
				},
			},
			commands: {
				hostarm: (ctx) => `arm64-cmd:${ctx.args.join(",")}\n`,
			},
		});

		let httpd;
		try {
			const echoRes = await vm.exec("/bin/echo", ["arm64-base-ok"]);
			assert.equal(echoRes.code, 0, `echoRes=${JSON.stringify(echoRes)}`);
			assert.equal(echoRes.stdout.trim(), "arm64-base-ok");

			const unameRes = await vm.exec("/bin/uname", ["-a"]);
			assert.equal(unameRes.code, 0);
			assert.match(unameRes.stdout, /Linux/);

			const catRes = await vm.exec("/bin/cat", ["/mnt/host/greeting.txt"]);
			assert.equal(catRes.code, 0, `catRes=${JSON.stringify(catRes)}`);
			assert.equal(catRes.stdout.trim(), "hello-arm64-fstree");

			const falseRes = await vm.exec("/bin/false");
			assert.equal(falseRes.code, 1);

			const pipeProc = await vm.spawn("/bin/cat", [], { pty: false });
			const pipeChunks = [];
			const unsubPipe = pipeProc.onStdout((d) => pipeChunks.push(new TextDecoder().decode(d)));
			pipeProc.write("arm64-pipe-1\n");
			pipeProc.closeStdin();
			assert.equal(await pipeProc.exited, 0);
			unsubPipe();
			assert.equal(pipeChunks.join(""), "arm64-pipe-1\n");

			httpd = await vm.spawn("/bin/wasys-test-httpd", ["18084"], { pty: false });
			let listening = false;
			const unsub = httpd.onStdout((d) => {
				if (new TextDecoder().decode(d).includes("HTTPD_LISTENING:18084")) {
					listening = true;
				}
			});
			const dl = Date.now() + 10000;
			while (!listening && Date.now() < dl) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(listening, "arm64 httpd did not start listening");
			unsub();

			const fetchRes = await vm.fetch("http://127.0.0.1:18084/arm64");
			assert.equal(fetchRes.status, 200);
			assert.equal(await fetchRes.text(), "WASYS_HTTP_OK");

			const cmdRes = await vm.exec("hostarm", ["ok"]);
			assert.equal(cmdRes.code, 0, `cmdRes=${JSON.stringify(cmdRes)}`);
			assert.equal(cmdRes.stdout, "arm64-cmd:ok\n");

			await vm.addCommand("dynarm", (ctx) => `arm64-sum:${Number(ctx.args[0]) + Number(ctx.args[1])}\n`);
			const dynRes = await vm.exec("dynarm", ["19", "23"]);
			assert.equal(dynRes.code, 0, `dynRes=${JSON.stringify(dynRes)}`);
			assert.equal(dynRes.stdout, "arm64-sum:42\n");
			await vm.removeCommand("dynarm");
			assert.equal(await vm.sync(), true);

			const procRes = await vm.exec("/bin/wasys-arm64-proc-test", ["--with-signal"]);
			assert.equal(procRes.code, 0, `procRes=${JSON.stringify(procRes)}`);
			assert.match(procRes.stdout, /ARM64_EXEC_OK/);
			assert.match(procRes.stdout, /ARM64_SIG_OK/);
			assert.match(procRes.stdout, /ARM64_PROC_ALL_OK/);
		} finally {
			httpd?.kill();
			await vm.stop().catch(() => {});
		}
		assert.equal(await vm.sync(), true);
	},
);

test(
	"Base initramfs E2E (@wasys-dev/unkernel compat): default wasys backend runs exec, FsTree, and host commands on vmlinux.wasm",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const { createKernel: unkernelCreateKernel } = await import("@wasys-dev/unkernel");
		const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await unkernelCreateKernel({
			runtime,
			cpus: 1,
			initcpio,
			mounts: {
				"/mnt/host": {
					"compat.txt": "unkernel-compat-ok\n",
				},
			},
			commands: {
				hostcompat: (ctx) => `compat:${ctx.args.join("+")}\n`,
			},
		});
		try {
			const echoRes = await vm.exec("/bin/echo", ["via-unkernel-pkg"]);
			assert.equal(echoRes.code, 0);
			assert.equal(echoRes.stdout.trim(), "via-unkernel-pkg");

			const catRes = await vm.exec("/bin/cat", ["/mnt/host/compat.txt"]);
			assert.equal(catRes.code, 0);
			assert.equal(catRes.stdout.trim(), "unkernel-compat-ok");

			const cmdRes = await vm.exec("hostcompat", ["arm64", "wasm64"]);
			assert.equal(cmdRes.code, 0);
			assert.equal(cmdRes.stdout, "compat:arm64+wasm64\n");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);
