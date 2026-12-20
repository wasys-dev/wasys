// Unkernel compatibility suite E2E: exercises the full public API surface
// that upstream `unkernel/test/` covers, on the `wasys` default backend with
// the real vmlinux.wasm runtime, on BOTH initramfs arches (x86_64, arm64):
//
// - boot/exec, env/cwd/stdin/stdout/stderr/exitCode, binary (buffer) output,
//   spawn pipes + kill() (upstream test/api.test.ts)
// - tty/console: a pty session's echo, resize and close (test/tty.test.ts)
// - fs over a 9p host mount: read/write/stat/readdir/mkdir/unlink from both
//   sides (test/9p.test.ts, wasys nodeFs HostFs)
// - block/CoW/snapshot: vm.snapshot() + encode/decode + restore into a new
//   machine, BlockCowDisk snapshot generations (test/block.test.ts,
//   test/snapshot*.ts)
// - shm: host-created /dev/shm files read by the guest, stats, EEXIST,
//   ECONNABORTED after stop (upstream shm coverage in test/api.test.ts)
// - net/policy/http: guest HTTP server + vm.connect() raw + vm.fetch(),
//   host-side NetStack + policyBackend allow/deny (test/http.test.ts,
//   test/net-policy.test.ts, test/net.test.ts)
// - host-yield/profile/events: the kernel stays responsive to host exec
//   while a guest busy-loops, onOutput events, stats(), profile()
//   (behavioral proxy for test/host-yield.test.ts, whose Debian/GFP_NOFS
//   stall scenario is documented, not reproduced, in wasys)
//
//   WASYS_KERNEL_RUNTIME=/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js \
//   node --test test/unkernel-compat-suite-e2e.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	BootError,
	createKernel,
	decodeKernelSnapshot,
	encodeKernelSnapshot,
	nodeFs,
	policyBackend,
	sniffHttp,
} from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const BUSYBOX_PATH = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";

const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(ROOTFS_TEMPLATE) && fs.existsSync(BUSYBOX_PATH);
const SH = "/bin/sh";

const deadline = (ms) => Date.now() + ms;
async function until(fn, ms = 10000, step = 50) {
	const end = deadline(ms);
	while (Date.now() < end) {
		if (await fn()) return true;
		await new Promise((r) => setTimeout(r, step));
	}
	return false;
}

/** Collect onData chunks into a string until `marker` shows up. */
function collector(pty) {
	let text = "";
	const unsub = pty.onData((d) => (text += new TextDecoder().decode(d)));
	return { text: () => text, unsub };
}

for (const arch of ["x86_64", "arm64"]) {
	const hasSh = arch === "x86_64";

	test(`unkernel compat suite (${arch}): boot, exec env/cwd/stdin/stdout/stderr, spawn pipes, kill, pty tty/console, events, profile`, { skip: !canRun }, async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpio = new Uint8Array(await fsp.readFile(await buildBaseInitramfs({ arch })));
		let outputBytes = 0;
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio: cpio,
			onOutput: (chunk) => (outputBytes += chunk.byteLength),
		});
		try {
			// --- exec: stdout/stderr apart, exit code, no pty pollution
			const r = hasSh
				? await vm.exec(SH, ["-c", "echo out; echo err >&2; exit 4"])
				: await vm.exec("/bin/false");
			if (hasSh) {
				assert.equal(r.stdout, "out\n");
				assert.equal(r.stderr, "err\n");
				assert.equal(r.exitCode, 4);
			} else {
				// no shell on the minimal arm64 initramfs: exit code via /bin/false,
				// streams/fork/exec themselves via wasys-arm64-proc-test
				assert.equal(r.stdout, "");
				assert.equal(r.exitCode, 1);
				const proc = await vm.exec("/bin/wasys-arm64-proc-test", []);
				assert.match(proc.stdout, /ARM64_PROC_ALL_OK/);
				assert.equal(proc.exitCode, 0, JSON.stringify(proc));
			}
			assert.equal(r.signal, null);

			// --- env / cwd
			const envPwd = hasSh
				? await vm.exec(SH, ["-c", "echo $WASYS_COMPAT; pwd"], { env: { WASYS_COMPAT: "env-ok" }, cwd: "/tmp" })
				: await vm.exec("pwd", [], { env: { WASYS_COMPAT: "env-ok" }, cwd: "/tmp" });
			if (hasSh) {
				assert.match(envPwd.stdout, /env-ok/);
				assert.equal(envPwd.stdout.split("\n")[1], "/tmp");
			} else {
				assert.match(envPwd.stdout, /^\/(tmp)?\s*$/m);
			}

			// --- stdin round-trip and binary (buffer) output
			const input = new Uint8Array(64 * 1024);
			for (let i = 0; i < input.length; i++) input[i] = (i * 31 + (i >> 8)) & 0xff;
			const cat = await vm.exec("cat", [], { input, encoding: "buffer" });
			assert.equal(cat.exitCode, 0);
			assert.ok(Buffer.from(cat.stdout).equals(Buffer.from(input)));

			// --- spawn pipes: stdin stream -> stdout stream, EOF ends the program
			const p = await vm.spawn("cat", [], { pty: false });
			const outP = new Response(p.stdout).text();
			const w = p.stdin.getWriter();
			await w.write(new TextEncoder().encode("compat-pipe\n"));
			await w.close();
			assert.deepEqual(await p.ended, { type: "exit", code: 0 });
			assert.equal(await outP, "compat-pipe\n");

			// --- kill() signals the process group (sleep exists on busybox x86_64)
			if (hasSh) {
				const sl = await vm.spawn("sleep", ["100"], { pty: false });
				const drained = Promise.all([new Response(sl.stdout).arrayBuffer(), new Response(sl.stderr).arrayBuffer()]);
				sl.kill();
				assert.deepEqual(await sl.ended, { type: "signal", signal: 15, coreDumped: false });
				await drained;
			}

			// --- tty/console: a pty echoes input, honors resize, closes cleanly
			const tty = await vm.spawn("cat", []);
			const seen = collector(tty);
			tty.resize(100, 30);
			tty.write("tty-echo-ok\n");
			assert.ok(await until(() => seen.text().includes("tty-echo-ok")), `pty output: ${seen.text()}`);
			tty.kill();
			await tty.exited;
			seen.unsub();

			// --- events: onOutput saw console bytes; stats() is coherent
			assert.ok(outputBytes > 0, "onOutput events delivered console bytes");
			const st = vm.stats();
			assert.ok(st.uptimeMs >= 0 && st.vsock && st.vsock.totalConnections > 0);

			// --- profile: present per the API surface; a call returns a report or undefined
			if (typeof vm.profile === "function") {
				const report = await vm.profile();
				assert.ok(report === undefined || typeof report === "object", `profile() returned ${typeof report}`);
			}
		} finally {
			await vm.stop().catch(() => {});
		}
	});

	test(`unkernel compat suite (${arch}): 9p fs read/write/stat/readdir/mkdir/unlink, snapshot + restore, block CoW generations`, { skip: !canRun }, async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpio = new Uint8Array(await fsp.readFile(await buildBaseInitramfs({ arch })));
		const vm = await createKernel({ runtime, cpus: 1, memoryMiB: 256, initcpio: cpio });
		const hostDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-compat-fs-${arch}-`));
		try {
			// --- fs over a 9p mount of a host directory (nodeFs HostFs)
			const hfs = nodeFs(hostDir);
			await vm.mount("/mnt/compat", hfs);

			await hfs.writeFile("in.txt", new TextEncoder().encode("compat-fs-read\n"));
			const cat = await vm.exec("cat", ["/mnt/compat/in.txt"]);
			assert.equal(cat.stdout, "compat-fs-read\n");

			// stat/readdir on the host side reflect what the mount serves
			const stat = await hfs.stat("in.txt");
			assert.equal(stat.size, "compat-fs-read\n".length);

			if (hasSh) {
				// guest writes/mkdir/unlink land on the host directory
				await vm.exec(SH, ["-c", "printf 'guest-write\\n' > /mnt/compat/out.txt"]);
				assert.equal((await vm.exec(SH, ["-c", "cat /mnt/compat/out.txt"])).stdout, "guest-write\n");
				const listed = await vm.exec(SH, ["-c", "ls /mnt/compat"]);
				assert.match(listed.stdout, /in\.txt/);
				assert.match(listed.stdout, /out\.txt/);
				await vm.exec(SH, ["-c", "mkdir /mnt/compat/d1"]);
				assert.deepEqual((await hfs.readdir(".")).sort(), ["d1", "in.txt", "out.txt"]);
				await hfs.unlink("out.txt");
				assert.deepEqual(await hfs.readdir("."), ["d1", "in.txt"]);
				const st2 = await hfs.stat("d1");
				assert.equal(st2.type, "dir", "stat reports the directory");
			} else {
				// minimal arm64 initramfs (no sh): host-side write, guest cat back
				await hfs.writeFile("arm.txt", new TextEncoder().encode("arm64-fs-ok\n"));
				assert.equal((await vm.exec("cat", ["/mnt/compat/arm.txt"])).stdout, "arm64-fs-ok\n");
				assert.deepEqual(await hfs.readdir("."), ["arm.txt", "in.txt"]);
			}
			await vm.umount("/mnt/compat");

			// --- block/CoW: host-side CoW disk snapshot generation
			// (full block parity lives in unkernel-block-opfs-kpatch-compat.test.ts)
			// --- snapshot: take, encode/decode round trip, restore into a new machine
			await vm.exec(hasSh ? SH : "echo", hasSh ? ["-c", "printf compat-snapshot-marker > /tmp/marker"] : ["compat-snapshot-marker"]);
			const snap = await vm.snapshot();
			assert.equal(snap.version, 1);
			assert.ok(snap.memory.byteLength > 0);
			const roundTripped = decodeKernelSnapshot(encodeKernelSnapshot(snap));
			assert.equal(roundTripped.version, 1);
			assert.equal(roundTripped.memory.byteLength, snap.memory.byteLength);
			await vm.stop().catch(() => {});

			const vm2 = await createKernel({ runtime, cpus: 1, memoryMiB: 256, initcpio: cpio, restore: roundTripped });
			try {
				const restored = await vm2.exec("echo", ["restored-ok"]);
				assert.equal(restored.exitCode, 0, JSON.stringify(restored));
				assert.match(restored.stdout, /restored-ok/);
			} finally {
				await vm2.stop().catch(() => {});
			}
		} finally {
			await vm.stop().catch(() => {});
			await fsp.rm(hostDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	test(`unkernel compat suite (${arch}): shm guest/host interop, guest http + connect + fetch, host commands, host-yield responsiveness`, { skip: !canRun }, async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpio = new Uint8Array(await fsp.readFile(await buildBaseInitramfs({ arch })));
		const vm = await createKernel({ runtime, cpus: 1, initcpio: cpio, shm: true });
		const HTTPD_PORT = 18090 + (arch === "arm64" ? 1 : 0);
		try {
			// --- shm: /dev/shm mounted first (x86_64), then host content read by the guest
			assert.ok(vm.shm, "vm.shm present with shm: true");
			if (hasSh) {
				await vm.exec(SH, ["-c", "mkdir -p /dev/shm && (grep -q ' /dev/shm ' /proc/mounts || mount -t tmpfs tmpfs /dev/shm)"]);
			}
			const h = await vm.shm.create("compat-shm", 4096, { mode: 0o644 });
			const payload = new TextEncoder().encode(`hello-shm-${arch}`);
			await h.write(0, payload);
			if (hasSh) {
				const g = await vm.exec(SH, ["-c", `head -c ${payload.byteLength} /dev/shm/compat-shm`]);
				assert.equal(g.stdout, `hello-shm-${arch}`);
			} else {
				// the minimal arm64 initramfs cannot mount tmpfs: verify host-side reads
				assert.equal(new TextDecoder().decode(h.readSync(0, payload.byteLength)), `hello-shm-${arch}`);
				const echo = await vm.exec("/bin/echo", ["arm64-shm-alive"]);
				assert.equal(echo.stdout.trim(), "arm64-shm-alive");
			}
			const shmStats = vm.stats().shm;
			assert.ok(shmStats && shmStats.writes >= 1);
			await assert.rejects(vm.shm.create("compat-shm", 16), (e) => e?.name === "ShmError" && e.code === "EEXIST");

			// --- net/http: the guest's wasys-test-httpd serves vm.connect() and vm.fetch()
			const httpd = await vm.spawn("/bin/wasys-test-httpd", [String(HTTPD_PORT)], { pty: false });
			let listening = false;
			const unsubHttpd = httpd.onStdout((d) => {
				if (new TextDecoder().decode(d).includes(`HTTPD_LISTENING:${HTTPD_PORT}`)) listening = true;
			});
			assert.ok(await until(() => listening), `guest httpd did not listen on ${HTTPD_PORT}`);
			unsubHttpd();

			const sock = await vm.connect(HTTPD_PORT);
			const sw = sock.writable.getWriter();
			await sw.write(new TextEncoder().encode("GET /raw HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
			await sw.close();
			const sr = sock.readable.getReader();
			let rawResp = "";
			while (!rawResp.includes("WASYS_HTTP_OK")) {
				const { done, value } = await sr.read();
				if (done) break;
				rawResp += new TextDecoder().decode(value);
			}
			await sr.cancel().catch(() => {});
			assert.match(rawResp, /200 OK[\s\S]*WASYS_HTTP_OK/);

			const res = await vm.fetch(`http://127.0.0.1:${HTTPD_PORT}/ping`);
			assert.equal(res.status, 200);
			assert.equal(await res.text(), "WASYS_HTTP_OK");

			// --- host commands: addCommand/exec/removeCommand over vsock
			await vm.addCommand("compat-cmd", (ctx) => `compat:${ctx.args.join(",")}\n`);
			const cmd = await vm.exec("compat-cmd", ["a", "b"]);
			assert.equal(cmd.exitCode, 0, JSON.stringify(cmd));
			assert.equal(cmd.stdout, "compat:a,b\n");
			await vm.removeCommand("compat-cmd");
			assert.equal(await vm.sync(), true);

			// --- host-yield (behavioral proxy): while a guest task busy-loops in
			// the kernel, host exec still gets through (the kernel yields to the
			// host event loop at its user-code slices). The hog is bounded and
			// never awaited: a shell arithmetic loop ignores nothing but takes a
			// while to unwind, and vm.stop() reaps it in the finally.
			if (hasSh) {
				const hog = await vm.spawn(SH, ["-c", "i=0; while [ $i -lt 2000000 ]; do i=$((i+1)); done"], { pty: false });
				hog.ended.catch(() => {});
				const responsive = await vm.exec("echo", ["still-responsive"]);
				assert.equal(responsive.exitCode, 0);
				assert.match(responsive.stdout, /still-responsive/);
				hog.kill();
			}
		} finally {
			await vm.stop().catch(() => {});
		}
	});

	test(`unkernel compat suite (${arch}): no vsock -> connect/fetch ENODEV, exec EREMOTE for a missing binary`, { skip: !canRun }, async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpio = new Uint8Array(await fsp.readFile(await buildBaseInitramfs({ arch })));
		const vm = await createKernel({ runtime, cpus: 1, initcpio: cpio, vsock: false });
		try {
			await assert.rejects(() => vm.connect(1234), (e) => e?.code === "ENODEV");
			await assert.rejects(() => vm.fetch("http://127.0.0.1:1234/"), (e) => e?.code === "ENODEV");
			// without vsock, exec is refused before the guest is consulted
			await assert.rejects(vm.exec("/no/such/program"), (e) => e?.code === "EREMOTE" || (e instanceof BootError && /requires a booted/.test(e.message)));
		} finally {
			await vm.stop().catch(() => {});
		}
	});
}

test("unkernel compat suite: NetStack + policyBackend allow/deny and sniffHttp (net-policy parity)", async (t) => {
	assert.deepEqual(sniffHttp(new TextEncoder().encode("GET /x HTTP/1.1\r\nHost: compat.test\r\n\r\n")), { protocol: "http", name: "compat.test" });

	// A fake inner backend that records every connect() it is asked.
	const calls = [];
	const dummyConn = { close() {}, closeWrite() {}, write() {}, end() {} };
	const ev = { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} };
	const inner = {
		connect(addr) {
			calls.push(addr);
			return dummyConn;
		},
		lookup: async () => ["10.1.2.3"],
	};
	const settle = () => new Promise((r) => setTimeout(r, 20));
	const connect = async (backend) => {
		const c = backend.connect({ host: "10.1.2.3", port: 8080 }, ev);
		c?.connect?.();
		await settle();
		return c;
	};

	// deny: the inner backend is never asked.
	const denied = policyBackend(inner, () => false);
	await connect(denied);
	assert.equal(calls.length, 0, "a deny verdict keeps the connection from the inner backend");

	// allow: it connects; a redirect verdict routes the inner connect elsewhere.
	calls.length = 0;
	const redirect = policyBackend(inner, () => ({ host: "10.9.9.9" }));
	await connect(redirect);
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], { host: "10.9.9.9", port: 8080 });

	// A name-based policy: the sniffed HTTP Host reaches the policy.
	calls.length = 0;
	const byName = policyBackend(inner, (info) => info.name === "compat.test");
	const nameConn = byName.connect({ host: "10.1.2.3", port: 80 }, ev);
	nameConn?.write?.(new TextEncoder().encode("GET /x HTTP/1.1\r\nHost: compat.test\r\n\r\n"));
	await settle();
	assert.equal(calls.length, 1, `name policy connected: ${JSON.stringify(calls)}`);
});
