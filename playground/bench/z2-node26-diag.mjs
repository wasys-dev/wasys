// SPDX-License-Identifier: MIT
// Round 2 diagnostic probe: node:26-alpine `node -e 1` hangs (~42MiB) or SEGVs (~46MiB) even with --jitless.
import { chromium } from "playwright-core";
import { appendFileSync } from "node:fs";
import { cpus } from "node:os";

const mode = process.argv[2] || "kernel-dmesg";
const IMAGE = "node:26-alpine";
const URL = "https://playground.wasys.dev/run/";

const log = (row) => {
  console.log("DIAG", JSON.stringify(row));
  appendFileSync("z2-node26-diag.jsonl", JSON.stringify(row) + "\n");
};

const browser = await chromium.launch({ channel: "chrome" });
console.log("BOOT", browser.version(), cpus()[0].model, "mode=" + mode, "image=" + IMAGE);
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await ctx.newPage();

let shutdown = null;
page.on("console", (m) => {
  const t = m.text();
  if (t.startsWith("Image shutdown ")) {
    try { shutdown = JSON.parse(t.slice(15)); } catch {}
    console.log("SHUTDOWN", t.slice(15));
  } else if (m.type() === "error" || m.type() === "warning") {
    console.log("CONSOLE", m.type(), t.slice(0, 300));
  }
});
page.on("pageerror", (e) => console.log("PAGEERR", e.message.slice(0, 300)));

await page.addInitScript(() => {
  window.serial = "";
  window.events = [];
  window.start = 0;
  window.metrics = {};
  window.addEventListener("click", (e) => {
    if (e.target.closest("#run")) window.start = performance.now();
  }, true);
  function record(s) {
    if (!window.start || !s) return;
    window.serial += s.replaceAll("\r", "");
    window.events.push([window.serial.length, performance.now() - window.start]);
  }
  const Native = Worker;
  window.Worker = class extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        if (data.type === "running") window.armed = true;
        if (data.type === "output" && window.armed) record(data.value);
        if (data.type === "progress") Object.assign(window.metrics, data.value);
        if (data.type === "done") window.doneMsg = data.value;
        if (data.type === "error") window.errMsg = data.value;
      });
    }
  };
});

async function snapshot() {
  return page.evaluate(() => ({
    tMs: window.start ? Math.round(performance.now() - window.start) : 0,
    stage: document.querySelector("#stage")?.textContent || "",
    read: window.metrics.read || 0,
    reads: window.metrics.reads || 0,
    serialLen: window.serial.length,
    errMsg: window.errMsg || null,
    doneMsg: window.doneMsg || null,
  }));
}

async function waitMarker(rx, offset, timeoutMs, label) {
  const startWall = Date.now();
  let lastLen = offset;
  let lastRead = 0;
  while (Date.now() - startWall < timeoutMs) {
    const state = await page.evaluate(({ rx, offset }) => {
      const slice = window.serial.slice(offset);
      const m = slice.match(new RegExp(rx));
      const errEl = document.querySelector("#stage[data-mode=error]");
      return {
        matched: m ? {
          end: offset + m.index + m[0].length,
          ms: (window.events.find((e) => e[0] >= offset + m.index + m[0].length) || [0, performance.now() - window.start])[1],
          match: m[0].slice(-200),
        } : null,
        errMode: !!errEl,
        errText: errEl ? errEl.textContent : null,
        errMsg: window.errMsg || null,
        read: window.metrics.read || 0,
        reads: window.metrics.reads || 0,
        stage: document.querySelector("#stage")?.textContent || "",
        serialLen: window.serial.length,
      };
    }, { rx: rx.source, offset });
    if (state.serialLen > lastLen) {
      const chunk = await page.evaluate(([a, b]) => window.serial.slice(a, b), [lastLen, state.serialLen]);
      lastLen = state.serialLen;
      for (const l of chunk.split("\n")) {
        const s = l.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim();
        if (s) console.log(`[OUT ${label} t=${Math.round((Date.now() - startWall) / 1000)}s] ${s.slice(0, 260)}`);
      }
    }
    if (state.matched) return { ok: true, ...state.matched, snap: await snapshot() };
    if (state.errMode || state.errMsg) return { ok: false, error: state.errMsg || state.errText || "error", snap: await snapshot() };
    const dRead = state.read - lastRead;
    lastRead = state.read;
    console.log(`[HB ${label} dt=${Math.round((Date.now() - startWall) / 1000)}s] stage="${state.stage}" read=${(state.read / 1048576).toFixed(2)}MiB (+${(dRead / 1024).toFixed(1)}KiB) reads=${state.reads}`);
    await page.waitForTimeout(3000);
  }
  return { ok: false, error: `timeout after ${timeoutMs}ms`, snap: await snapshot() };
}

// Keep every command short (<240 chars) so PTY canonical buffer never wraps/drops characters.
async function runCmd(label, script, timeoutMs = 90000) {
  const before = await snapshot();
  const tag = label.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
  const okTok = `Z2OK_${tag}`;
  const full = `${script}; echo ${okTok.slice(0, 5)}''${okTok.slice(5)}`;
  const off = await page.evaluate(() => window.serial.length);
  const tStart = await page.evaluate(() => performance.now() - window.start);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText(full);
  await page.keyboard.press("Enter");
  const res = await waitMarker(new RegExp(okTok), off, timeoutMs, label);
  const after = await snapshot();
  const rawOut = await page.evaluate(([a, b]) => window.serial.slice(a, b), [off, after.serialLen]);
  const cleanOut = rawOut.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  const rec = {
    mode,
    label,
    ok: res.ok,
    error: res.ok ? null : res.error,
    elapsedMs: res.ok ? Math.round(res.ms - tStart) : timeoutMs,
    dReadMiB: Number(((after.read - before.read) / 1048576).toFixed(2)),
    dReads: after.reads - before.reads,
    readMiB: Number((after.read / 1048576).toFixed(2)),
    outTail: cleanOut.slice(-3000),
  };
  log(rec);
  return rec;
}

// Run a node invocation with hard background timeout + /proc status + dmesg capture.
const timedNode = (args, secs = 40) =>
  `(${args}) >/tmp/o 2>&1 & P=$!; i=0; while [ $i -lt ${secs} ]; do kill -0 $P 2>/dev/null || break; sleep 2; i=$((i+2)); done; kill -9 $P 2>/dev/null; wait $P; echo RC=$?; tail -n 15 /tmp/o`;

try {
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForSelector(".xterm-helper-textarea", { state: "attached", timeout: 20000 });
  await page.fill("#name", IMAGE);
  await page.locator("details").first().evaluate((e) => (e.open = true));
  await page.fill("#args", '["/bin/sh","-l"]');
  await page.click("#run");

  const sh = await waitMarker(/# (?:\x1b\[[0-9;?]*[a-zA-Z])?/, 0, 150000, "boot");
  log({ mode, label: "boot", ok: sh.ok, shellMs: sh.ok ? Math.round(sh.ms) : null });
  if (!sh.ok) throw Error("boot failed");

  if (mode === "kernel-dmesg") {
    await runCmd("env", "ls -lh /usr/local/bin/node; ulimit -a; free -m", 30000);
    await runCmd("maps_sysctl", "cat /proc/sys/vm/max_map_count /proc/sys/vm/overcommit_memory 2>&1; which ldd timeout", 30000);
    await runCmd("ldd_node", "ldd /usr/local/bin/node 2>&1", 30000);
    await runCmd("node_e_proc", "node -e 1 >/tmp/o 2>&1 & P=$!; for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 3; grep -E '^(State|VmSize|VmRSS|Threads|Sig)' /proc/$P/status 2>/dev/null || { echo EXITED; break; }; done; kill -9 $P 2>/dev/null; wait $P; echo RC=$?; cat /tmp/o", 90000);
    await runCmd("dmesg_after_1", "dmesg | tail -n 35", 30000);
    await runCmd("node_jitless_proc", "node --jitless -e 1 >/tmp/o 2>&1 & P=$!; for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 3; grep -E '^(State|VmSize|VmRSS|Threads)' /proc/$P/status 2>/dev/null || { echo EXITED; break; }; done; kill -9 $P 2>/dev/null; wait $P; echo RC=$?; cat /tmp/o", 90000);
    await runCmd("dmesg_after_2", "dmesg | tail -n 35", 30000);
  } else if (mode === "single-thread") {
    await runCmd("st_pool1", timedNode("UV_THREADPOOL_SIZE=1 node --v8-pool-size=1 -e \"console.log('P1')\"", 45), 90000);
    await runCmd("dmesg_1", "dmesg | tail -n 20", 30000);
    await runCmd("st_noconc", timedNode("UV_THREADPOOL_SIZE=1 node --v8-pool-size=1 --no-concurrent-recompilation --no-concurrent-marking --no-concurrent-sweeping --single-threaded-gc -e \"console.log('NC')\"", 45), 90000);
    await runCmd("st_pred", timedNode("UV_THREADPOOL_SIZE=1 node --predictable --jitless -e \"console.log('PR')\"", 45), 90000);
    await runCmd("st_heap64", timedNode("UV_THREADPOOL_SIZE=1 node --jitless --max-old-space-size=64 -e \"console.log('H64')\"", 45), 90000);
    await runCmd("st_stack", timedNode("ulimit -s 16384; node --jitless --stack-size=1024 -e \"console.log('STK')\"", 45), 90000);
    await runCmd("dmesg_2", "dmesg | tail -n 25", 30000);
  } else if (mode === "v8-flags") {
    await runCmd("v8_opts_1", "node --v8-options | grep -iE 'single.threaded|wasm.trap|trap.handler|pkey|rseq|pointer|sandbox|compress' | head -n 35", 30000);
    await runCmd("node_nowasmtrap", timedNode("node --jitless --no-wasm-trap-handler -e \"console.log('NWT')\"", 45), 90000);
    await runCmd("node_notier", timedNode("node --no-maglev --no-turbofan --no-sparkplug --no-wasm-tier-up --no-liftoff -e \"console.log('NT')\"", 45), 90000);
    await runCmd("node_noexpose", timedNode("node --jitless --no-expose-wasm -e \"console.log('NW')\"", 45), 90000);
    await runCmd("node_tracegc", timedNode("node --jitless --trace-gc -e \"console.log('GC')\"", 45), 90000);
    await runCmd("node_nosnap", timedNode("node --jitless --no-node-snapshot -e \"console.log('NS')\"", 45), 90000);
    await runCmd("dmesg_v8", "dmesg | tail -n 25", 30000);
  } else if (mode === "node-trace-boot") {
    await runCmd("node_trace_exit", timedNode("node --trace-exit --trace-uncaught --trace-warnings -e \"console.log('TE')\"", 45), 90000);
    await runCmd("node_report", timedNode("node --report-on-fatalerror --jitless --diagnostic-dir=/tmp -e \"console.log('RP')\"; ls -la /tmp/report* 2>/dev/null", 45), 90000);
    await runCmd("node_dbg_boot", timedNode("NODE_DEBUG=bootstrap node --jitless -e 1", 45), 90000);
    await runCmd("node_dbg_fs", timedNode("NODE_DEBUG=module,fs node --jitless -e 1", 45), 90000);
    await runCmd("node_print_gc_pred", timedNode("node --jitless --predictable --trace-gc-verbose -e 1", 45), 90000);
    await runCmd("node_strace_check", "node -e 1; echo RC=$?; dmesg | tail -n 25", 90000);
  }

  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("exit");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#stage[data-mode=off],#stage[data-mode=error]", { timeout: 30000 }).catch(() => {});
  log({ mode, label: "shutdown", shutdown, finalSnap: await snapshot() });
} catch (e) {
  log({ mode, label: "fatal", error: e.message.slice(0, 400), snap: await snapshot().catch(() => null) });
} finally {
  await page.screenshot({ path: `z2-node26-${mode}-final.png`, timeout: 5000 }).catch(() => {});
  await page.close();
  await browser.close();
}
