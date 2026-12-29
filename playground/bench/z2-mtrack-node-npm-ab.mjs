// SPDX-License-Identifier: MIT
// Z2 W588b: Normal-V8 node:26-alpine Node/npm A/B harness (Option A: strictly
// independent of Desktop's experimental JS reuse stack; stock v0.1.0 staging).
// Uses ONE persistent Node process per fresh boot (READY -> n=100/1k/10k/100k
// inside the same live process -> quit -> npm -v -> Exited 0 closure).
// Strict normal V8: zero jitless, zero timeout loosening beyond 125s, timeouts FAIL.
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join, extname, resolve } from "node:path";
import { cpus } from "node:os";
import { strict as assert } from "node:assert";

const IMAGE = "node:26-alpine";
const UPSTREAM = "https://playground.wasys.dev";
const ROUNDS = Math.max(1, Number(process.env.Z2_ROUNDS || "1"));
const MTRACK_OPT_IN = process.env.Z2_MTRACK_OPT_IN || "0";
const MTRACK_ENABLE_EXPORT = (process.env.Z2_MTRACK_ENABLE_EXPORT || "").trim();
const PC_TELEMETRY = process.env.Z2_PC_TELEMETRY === "1" ? "1" : "0";
const PARITY_MODE = MTRACK_OPT_IN === "1" ? "mtrack_guard_on_opt_in" : "default_off_parity_check";
const PIN_PATH = resolve("z2-mtrack-pin.json");
const OUT_JSONL = resolve("z2-mtrack-node-npm-ab.jsonl");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ext4": "application/octet-stream",
  ".cpio": "application/octet-stream",
};

const pinMeta = existsSync(PIN_PATH) ? JSON.parse(readFileSync(PIN_PATH, "utf8")) : {};
const allArms = [
  { name: "baseline", dir: resolve("dist-baseline"), meta: pinMeta.baseline || {}, kwfex: null },
  { name: "c1_c2_candidate", dir: resolve("dist-c1"), meta: pinMeta.c1 || {}, kwfex: pinMeta.kwfex || null },
];
const requestedArms = (process.env.Z2_ARMS || "baseline,c1_c2_candidate")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const arms = allArms.filter((a) => requestedArms.includes(a.name));
assert.ok(arms.length > 0, `No valid arms selected from Z2_ARMS=${requestedArms.join(",")}`);

// Single persistent Node process using stdin.on('data') (avoids loading readline)
// with an exact 125s guest-side deadline watchdog so timed-out loops unwind cleanly
// and ALWAYS report Exited 0 / active=0 / installed===released / compilerClosed closure
// while still strictly FAILING acceptance on timeout.
const NODE_PERSIST_CMD =
  'node -e \'console.log("Z2_NODE_READY " + process.version); let b = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => { b += c; let i; while ((i = b.search(/[\\r\\n]/)) >= 0) { const t = b.slice(0, i).trim(); b = b.slice(i + 1); if (t === "quit") process.exit(0); if (!t) continue; const n = Number(t); if (!Number.isFinite(n)) continue; const dl = Date.now() + 125000; const t0 = process.hrtime.bigint(); let s = 0, to = 0, k = 0; for (; k < n; k++) { if ((k & 63) === 0 && Date.now() > dl) { to = 1; break; } s += k * k; } const ns = process.hrtime.bigint() - t0; if (to) console.log("Z2_NODE_TIMEOUT " + JSON.stringify({ n, k, ns: String(ns) })); else console.log("Z2_NODE_STEP " + JSON.stringify({ n, sum: String(s), ns: String(ns) })); } });\'';

const STEPS = [
  { n: 100, expected: "328350", timeoutMs: 125000 },
  { n: 1000, expected: "332833500", timeoutMs: 125000 },
  { n: 10000, expected: "333283335000", timeoutMs: 125000 },
  { n: 100000, expected: "333328333350000", timeoutMs: 125000 },
];
// In-process 125s watchdog for npm -v: avoids BusyBox `timeout` starvation on single-vCPU
// uncached execution by checking Date.now() on timer tick, Module._load, fs.readFileSync,
// and fs.statSync. Exits cleanly (rc=124) for Exited 0 closure while strictly FAILING acceptance.
const NPM_WD_JS =
  'const dl=(Number(process.env.Z2_DL_S)*1000)||(Date.now()+125000);let ex=0;const stop=()=>{if(ex)return;ex=1;try{process.stdout.write("Z2_NPM_"+"TIMEOUT\\n");}catch{}process.exit(124);};const chk=()=>{if(Date.now()>=dl)stop();};const t=setTimeout(stop,Math.max(1,dl-Date.now()));if(t.unref)t.unref();const M=require("module");const ol=M._load;M._load=function(){chk();return ol.apply(this,arguments);};const F=require("fs");const or=F.readFileSync;F.readFileSync=function(){chk();return or.apply(this,arguments);};const os=F.statSync;F.statSync=function(){chk();return os.apply(this,arguments);};chk();';
const NPM_V_CMD = `echo Z2_NPM_BEGIN; printf '%s\\n' '${NPM_WD_JS}' > /tmp/z2-npm-wd.cjs; printf 'Z2_TO_MODE=%s\\n' inproc_wd; Z2_DL_S=$(( $(date +%s) + 125 )) NODE_OPTIONS="--require /tmp/z2-npm-wd.cjs" npm -v; rc=$?; rm -f /tmp/z2-npm-wd.cjs; printf 'Z2_NPM_RC=%s\\n' "$rc"`;
const NPM_V_RX = /Z2_NPM_BEGIN[\s\S]*?Z2_NPM_RC=(\d+)/;

const log = (row) => {
  console.log("Z2_W588_ROW", JSON.stringify(row));
  appendFileSync(OUT_JSONL, JSON.stringify(row) + "\n");
};

const zeroC = () => ({ moduleCtors: 0, instanceCtors: 0, compileCalls: 0, instantiateCalls: 0 });
const diffC = (a, b) => ({
  dMod: (a?.moduleCtors || 0) - (b?.moduleCtors || 0),
  dInst: (a?.instanceCtors || 0) - (b?.instanceCtors || 0),
  dCompile: (a?.compileCalls || 0) - (b?.compileCalls || 0),
  dWasmInst: (a?.instantiateCalls || 0) - (b?.instantiateCalls || 0),
});

function startStaticServer(rootDir, expectedSha) {
  let servedCompilerSha = null;
  let servedCompilerBytes = 0;
  const servedKernels = {};
  const server = createServer(async (req, res) => {
    try {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath.startsWith("/api/oci/")) {
        const up = await fetch(UPSTREAM + req.url, { headers: { "X-Wasys-Image": "1" } });
        res.writeHead(up.status, {
          "Content-Type": up.headers.get("content-type") || "application/octet-stream",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Opener-Policy": "same-origin",
        });
        if (up.body) for await (const chunk of up.body) res.write(chunk);
        res.end();
        return;
      }
      const filePath = join(rootDir, urlPath.endsWith("/") ? urlPath + "index.html" : urlPath);
      if (!filePath.startsWith(rootDir) || !existsSync(filePath)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const data = readFileSync(filePath);
      if (urlPath.endsWith("/compiler.wasm")) {
        servedCompilerSha = createHash("sha256").update(data).digest("hex");
        servedCompilerBytes = data.length;
        if (expectedSha && servedCompilerSha !== expectedSha) {
          console.error("COMPILER_SHA_MISMATCH", expectedSha, servedCompilerSha);
        }
      } else if (urlPath.endsWith("/kernel.wasm") || urlPath.endsWith("/kernel32.wasm")) {
        servedKernels[urlPath] = { sha256: createHash("sha256").update(data).digest("hex"), bytes: data.length };
      }
      res.writeHead(200, {
        "Content-Type": MIME[extname(filePath)] || "application/octet-stream",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "no-store",
      });
      res.end(data);
    } catch (e) {
      res.writeHead(502);
      res.end(String(e));
    }
  });
  return new Promise((r) =>
    server.listen(0, "127.0.0.1", () =>
      r({
        server,
        url: `http://127.0.0.1:${server.address().port}/run/`,
        getServed: () => ({ servedCompilerSha, servedCompilerBytes, servedKernels }),
      }),
    ),
  );
}

async function runArm(browser, arm, round) {
  const compilerPath = join(arm.dir, "v0.1.0/x86_64/wafex/compiler.wasm");
  const compilerSha = createHash("sha256").update(readFileSync(compilerPath)).digest("hex");
  const compilerBytes = statSync(compilerPath).size;
  const srv = await startStaticServer(arm.dir, compilerSha);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await ctx.newPage();

  let shutdown = null;
  const consoleMsgs = [];
  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("Image shutdown ")) {
      try { shutdown = JSON.parse(t.slice(15)); } catch {}
    } else if (m.type() === "error" || m.type() === "warning") {
      consoleMsgs.push(`${m.type()}: ${t.slice(0, 260)}`);
    }
  });
  page.on("pageerror", (e) => consoleMsgs.push("PAGEERR: " + e.message.slice(0, 260)));

  await page.addInitScript(() => {
    window.serial = "";
    window.events = [];
    window.start = 0;
    window.metrics = {};
    window.z2PcSnapshots = [];
    window.z2MTrackActivate = null;
    window.addEventListener("click", (e) => { if (e.target.closest("#run")) window.start = performance.now(); }, true);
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
          if (data.type === "progress") {
            if (data.value && data.value.z2PcPhase) {
              window.z2PcSnapshots.push(data.value.z2PcPhase);
            } else if (data.value && data.value.z2MTrackActivate) {
              window.z2MTrackActivate = data.value.z2MTrackActivate;
            } else {
              Object.assign(window.metrics, data.value);
            }
            if (data.value?.stage === "Booting Linux" && !window.prepared) {
              window.prepared = performance.now() - window.start;
            }
          }
          if (data.type === "done") window.doneMsg = data.value;
          if (data.type === "error") window.errMsg = data.value;
        });
      }
    };
  });

  async function waitMarker(rx, offset, timeoutMs, label) {
    const t0 = Date.now();
    let lastHb = 0;
    let lastRead = 0;
    let prevC = zeroC();
    let prevT = t0;
    while (Date.now() - t0 < timeoutMs) {
      const state = await page.evaluate(({ rx, offset }) => {
        const slice = window.serial.slice(offset);
        const m = slice.match(new RegExp(rx));
        const errEl = document.querySelector("#stage[data-mode=error]");
        let ms = performance.now() - window.start;
        let end = -1;
        if (m) {
          end = offset + m.index + m[0].length;
          const ev = window.events.find((e) => e[0] >= end);
          if (ev) ms = ev[1];
        }
        return {
          matched: m ? { end, ms, match: m[0].slice(-260) } : null,
          err: errEl ? errEl.textContent : (window.errMsg || null),
          read: window.metrics.read || 0,
          reads: window.metrics.reads || 0,
          installed: window.metrics.installed || 0,
          released: window.metrics.released || 0,
          z2C: window.metrics.z2Counters || null,
          stage: document.querySelector("#stage")?.textContent || "",
          serialLen: window.serial.length,
        };
      }, { rx: rx.source, offset });
      if (state.matched) return state.matched;
      if (state.err) throw new Error(`runtime_error=${state.err}`);
      const now = Date.now();
      const dt = now - t0;
      if (dt - lastHb >= 15000) {
        const sec = Math.max(0.1, (now - prevT) / 1000);
        const dRead = state.read - lastRead;
        const dc = diffC(state.z2C, prevC);
        const c = state.z2C || zeroC();
        lastHb = dt;
        lastRead = state.read;
        prevC = { ...c };
        prevT = now;
        console.log(
          `Z2_W588_HB arm=${arm.name} step=${label} dt_s=${Math.round(dt / 1000)} ` +
            `read_mib=${(state.read / 1048576).toFixed(2)} dread_kib=${(dRead / 1024).toFixed(1)} reads=${state.reads} ` +
            `mod=${c.moduleCtors}(${Math.round(dc.dMod / sec)}/s) ` +
            `ict=${c.instanceCtors}(${Math.round(dc.dInst / sec)}/s) ` +
            `wcmp=${c.compileCalls} wins=${c.instantiateCalls} ` +
            `serial_len=${state.serialLen} stage="${state.stage}"`,
        );
      }
      await page.waitForTimeout(500);
    }
    throw new Error(`Timeout ${timeoutMs}ms exceeded`);
  }

  async function snapCounters() {
    return page.evaluate(() => ({
      offset: window.serial.length,
      ms: performance.now() - window.start,
      read: window.metrics.read || 0,
      reads: window.metrics.reads || 0,
      installed: window.metrics.installed || 0,
      z2C: window.metrics.z2Counters ? { ...window.metrics.z2Counters } : null,
    }));
  }

  const row = {
    arm: arm.name,
    round,
    image: IMAGE,
    mtrackOptIn: MTRACK_OPT_IN,
    parityMode: PARITY_MODE,
    mode: "option_a_stock_uncached_persistent_node",
    wafexSha: arm.meta.wafexSha || null,
    wafexArtifactId: arm.meta.artifactId || null,
    compilerSha,
    compilerBytes,
    kwfexSha: arm.kwfex?.kwfexSha || null,
    kwfexArtifactId: arm.kwfex?.artifactId || null,
    kwfexWired: arm.kwfex?.runtimeWired || "stock_baseline",
    ok: false,
    readyOk: false,
    steps: {},
    sumOk: false,
    npmOk: false,
    closureOk: false,
    firstHangStep: null,
  };

  try {
    await page.goto(srv.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForSelector(".xterm-helper-textarea", { state: "attached", timeout: 20000 });
    await page.fill("#name", IMAGE);
    await page.locator("details").first().evaluate((e) => (e.open = true));
    await page.fill("#args", '["/bin/sh","-l"]');
    await page.click("#run");

    const sh = await waitMarker(/# (?:\x1b\[[0-9;?]*[a-zA-Z])?/, 0, 150000, "boot");
    row.preparedMs = Math.round(await page.evaluate(() => window.prepared || 0));
    row.bootMs = Math.round(sh.ms);

    // 1. Start ONE persistent normal-V8 Node process and wait for Z2_NODE_READY.
    const s0 = await snapCounters();
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText(NODE_PERSIST_CMD + " ; echo Z2_NODE_EXIT=$?");
    await page.keyboard.press("Enter");
    try {
      const mReady = await waitMarker(/Z2_NODE_READY (v26\.\d+\.\d+)/, s0.offset, 125000, "node_ready");
      const f0 = await snapCounters();
      const dc0 = diffC(f0.z2C, s0.z2C);
      row.readyMs = Math.round(mReady.ms - s0.ms);
      row.nodeVersion = mReady.match.replace("Z2_NODE_READY ", "").trim();
      row.readyCounters = { dMod: dc0.dMod, dInst: dc0.dInst, dReadMiB: Number(((f0.read - s0.read) / 1048576).toFixed(2)), totals: f0.z2C };
      row.readyOk = true;
      console.log(
        `Z2_W588_STEP arm=${arm.name} step=node_ready ms=${row.readyMs} d_read_mib=${row.readyCounters.dReadMiB} ` +
          `d_mod=${dc0.dMod} d_ict=${dc0.dInst} tot_mod=${f0.z2C?.moduleCtors ?? -1} tot_ict=${f0.z2C?.instanceCtors ?? -1} out="${row.nodeVersion}"`,
      );
    } catch (e) {
      row.firstHangStep = "node_ready";
      row.readyError = e.message.slice(0, 320);
    }

    // 2. Execute n=100, 1000, 10000, 100000 INSIDE the SAME live Node process!
    if (row.readyOk) {
      for (const st of STEPS) {
        if (row.firstHangStep) {
          row.steps[st.n] = { ok: false, skipped: row.firstHangStep };
          continue;
        }
        const sa = await snapCounters();
        await page.locator(".xterm-helper-textarea").focus();
        await page.keyboard.insertText(String(st.n));
        await page.keyboard.press("Enter");
        try {
          const rx = new RegExp(`Z2_NODE_(?:STEP|TIMEOUT) \\{"n":${st.n},[^}]+\\}`);
          const m = await waitMarker(rx, sa.offset, st.timeoutMs + 10000, `sum_${st.n}`);
          const fa = await snapCounters();
          const dc = diffC(fa.z2C, sa.z2C);
          if (m.match.startsWith("Z2_NODE_TIMEOUT ")) {
            const tp = JSON.parse(m.match.slice("Z2_NODE_TIMEOUT ".length));
            row.steps[st.n] = {
              ok: false,
              timedOut: true,
              kReached: tp.k,
              guestMs: Number((Number(tp.ns) / 1e6).toFixed(2)),
              wallMs: Math.round(m.ms - sa.ms),
              dReadMiB: Number(((fa.read - sa.read) / 1048576).toFixed(2)),
              dMod: dc.dMod,
              dInst: dc.dInst,
              totMod: fa.z2C?.moduleCtors ?? -1,
              totInst: fa.z2C?.instanceCtors ?? -1,
            };
            row.firstHangStep = `sum_${st.n}`;
            console.log(
              `Z2_W589_TIMEOUT arm=${arm.name} step=sum_${st.n} k=${tp.k}/${st.n} wall_ms=${row.steps[st.n].wallMs} ` +
                `d_mod=${dc.dMod} d_ict=${dc.dInst} tot_mod=${fa.z2C?.moduleCtors ?? -1} tot_ict=${fa.z2C?.instanceCtors ?? -1}`,
            );
            continue;
          }
          const parsed = JSON.parse(m.match.slice("Z2_NODE_STEP ".length));
          assert.equal(parsed.sum, st.expected, `sum mismatch for n=${st.n}: ${parsed.sum} != ${st.expected}`);
          const rec = {
            ok: true,
            n: st.n,
            sum: parsed.sum,
            guestNs: Number(parsed.ns),
            guestMs: Number((Number(parsed.ns) / 1e6).toFixed(2)),
            wallMs: Math.round(m.ms - sa.ms),
            dReadMiB: Number(((fa.read - sa.read) / 1048576).toFixed(2)),
            dMod: dc.dMod,
            dInst: dc.dInst,
            totMod: fa.z2C?.moduleCtors ?? -1,
            totInst: fa.z2C?.instanceCtors ?? -1,
          };
          row.steps[st.n] = rec;
          console.log(
            `Z2_W588_STEP arm=${arm.name} step=sum_${st.n} wall_ms=${rec.wallMs} guest_ms=${rec.guestMs} ` +
              `d_read_mib=${rec.dReadMiB} d_mod=${rec.dMod} d_ict=${rec.dInst} ` +
              `tot_mod=${rec.totMod} tot_ict=${rec.totInst} sum=${rec.sum}`,
          );
          if (st.n === 100000) row.sumOk = true;
        } catch (e) {
          const fa = await snapCounters();
          const dc = diffC(fa.z2C, sa.z2C);
          const tail = await page.evaluate((off) => window.serial.slice(off).slice(-260), sa.offset).catch(() => "");
          row.steps[st.n] = {
            ok: false,
            error: e.message.slice(0, 260),
            dMod: dc.dMod,
            dInst: dc.dInst,
            dReadMiB: Number(((fa.read - sa.read) / 1048576).toFixed(2)),
            tail: tail.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\s+/g, " ").trim(),
          };
          row.firstHangStep = `sum_${st.n}`;
        }
      }
      // Ask persistent Node to exit cleanly (guest watchdog unwound the loop cleanly!)
      const nodeCleanQuit = !row.firstHangStep || row.steps[100000]?.timedOut || Object.values(row.steps).some((v) => v?.timedOut);
      if (nodeCleanQuit) {
        const sq = await snapCounters();
        await page.locator(".xterm-helper-textarea").focus();
        await page.keyboard.insertText("quit");
        await page.keyboard.press("Enter");
        await waitMarker(/Z2_NODE_EXIT=0/, sq.offset, 30000, "node_quit").catch(() => {});
      } else {
        await page.keyboard.press("Control+c").catch(() => {});
        await page.waitForTimeout(1000).catch(() => {});
      }
    }

    // 3. npm -v (ALWAYS run on its own bounded 125s watchdog even after sum100k timeout!)
    const canRunNpm = row.readyOk && (!row.firstHangStep || Object.values(row.steps).some((v) => v?.timedOut));
    if (canRunNpm) {
      const sn = await snapCounters();
      await page.locator(".xterm-helper-textarea").focus();
      await page.keyboard.insertText(NPM_V_CMD);
      await page.keyboard.press("Enter");
      try {
        const mn = await waitMarker(/Z2_NPM_RC=(\d+)/, sn.offset, 145000, "npm_v");
        const fn = await snapCounters();
        const dc = diffC(fn.z2C, sn.z2C);
        const out = (await page.evaluate(([a, b]) => window.serial.slice(a, b), [sn.offset, mn.end]))
          .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
        const rcMatch = mn.match.match(/Z2_NPM_RC=(\d+)/);
        const npmRc = rcMatch ? Number(rcMatch[1]) : -1;
        const toModeMatch = out.match(/Z2_TO_MODE=(\w+)/);
        const npmWdTimedOut = out.includes("Z2_NPM_TIMEOUT");
        const verMatch = out.match(/(\d+\.\d+\.\d+)/);
        row.npmMs = Math.round(mn.ms - sn.ms);
        row.npmRc = npmRc;
        row.npmToMode = toModeMatch ? toModeMatch[1] : "unknown";
        row.npmWdTimedOut = npmWdTimedOut;
        row.npmVersion = verMatch ? verMatch[1] : "";
        row.npmReadMiB = Number(((fn.read - sn.read) / 1048576).toFixed(2));
        row.npmMod = dc.dMod;
        row.npmInst = dc.dInst;
        row.npmOk = npmRc === 0 && !!verMatch && !npmWdTimedOut;
        if (!row.npmOk) {
          row.npmTimedOut = npmWdTimedOut || npmRc === 143 || npmRc === 124 || npmRc === 137;
          row.npmError = `rc=${npmRc} to_mode=${row.npmToMode} wd_to=${npmWdTimedOut ? 1 : 0} wall_ms=${row.npmMs}`;
        }
        console.log(
          `Z2_W592_NPM arm=${arm.name} ok=${row.npmOk ? 1 : 0} rc=${npmRc} to_mode=${row.npmToMode} wd_to=${npmWdTimedOut ? 1 : 0} ms=${row.npmMs} ` +
            `d_read_mib=${row.npmReadMiB} d_mod=${dc.dMod} d_ict=${dc.dInst} ` +
            `tot_mod=${fn.z2C?.moduleCtors ?? -1} tot_ict=${fn.z2C?.instanceCtors ?? -1} ver="${row.npmVersion}"`,
        );
      } catch (e) {
        const fn = await snapCounters();
        const dc = diffC(fn.z2C, sn.z2C);
        const tail = await page.evaluate((off) => window.serial.slice(off).slice(-260), sn.offset).catch(() => "");
        const toModeMatch = tail.match(/Z2_TO_MODE=(\w+)/);
        row.npmToMode = toModeMatch ? toModeMatch[1] : "unknown";
        row.npmError = e.message.slice(0, 320);
        row.npmMod = dc.dMod;
        row.npmInst = dc.dInst;
        row.npmReadMiB = Number(((fn.read - sn.read) / 1048576).toFixed(2));
        row.npmTail = tail.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\s+/g, " ").trim();
        console.log(
          `Z2_W592_NPM arm=${arm.name} ok=0 rc=HOST_TO to_mode=${row.npmToMode} d_read_mib=${row.npmReadMiB} ` +
            `d_mod=${dc.dMod} d_ict=${dc.dInst} tail="${row.npmTail}"`,
        );
        await page.keyboard.press("Control+c").catch(() => {});
        await page.waitForTimeout(1000).catch(() => {});
      }
    } else {
      row.npmError = `skipped_after_${row.firstHangStep || "not_ready"}`;
    }

    // 4. Clean VM exit & capture shutdown + flush counters
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("exit");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#stage[data-mode=off],#stage[data-mode=error]", { timeout: 65000 });
    const stageText = await page.locator("#stage").innerText();
    const doneMsg = await page.evaluate(() => window.doneMsg || null).catch(() => null);
    const liveC = await page.evaluate(() => window.metrics.z2Counters || null).catch(() => null);
    const pcSnaps = await page.evaluate(() => window.z2PcSnapshots || []).catch(() => []);
    const mtAct = await page.evaluate(() => window.z2MTrackActivate || null).catch(() => null);
    row.stageText = stageText;
    row.shutdown = shutdown;
    row.z2Counters = shutdown?.z2Counters || doneMsg?.z2Counters || liveC || null;
    row.z2MTrackDiag = shutdown?.z2MTrackDiag || doneMsg?.z2MTrackDiag || null;
    row.pcPhases = pcSnaps;
    row.mtrackActivate = mtAct;
    row.served = srv.getServed();
    row.consoleMsgs = consoleMsgs.slice(-10);

    row.closureOk =
      stageText === "Exited 0" &&
      shutdown?.compilerClosed === true &&
      shutdown?.installed > 0 &&
      !shutdown?.active &&
      shutdown?.installed === shutdown?.released &&
      row.served.servedCompilerSha === compilerSha;
    row.ok = row.readyOk && row.sumOk && row.npmOk && row.closureOk;
  } catch (e) {
    const liveC = await page.evaluate(() => window.metrics.z2Counters || null).catch(() => null);
    const pcSnaps = await page.evaluate(() => window.z2PcSnapshots || []).catch(() => []);
    const mtAct = await page.evaluate(() => window.z2MTrackActivate || null).catch(() => null);
    row.error = e.message.slice(0, 400);
    row.consoleMsgs = consoleMsgs.slice(-10);
    row.shutdown = shutdown;
    row.z2Counters = shutdown?.z2Counters || liveC || null;
    row.pcPhases = pcSnaps;
    row.mtrackActivate = mtAct;
    row.served = srv.getServed();
    await page.screenshot({ path: `z2-w594-${arm.name}-r${round}-failed.png`, timeout: 5000 }).catch(() => {});
  } finally {
    await page.screenshot({ path: `z2-w594-${arm.name}-r${round}.png`, timeout: 5000 }).catch(() => {});
    await page.close();
    await ctx.close();
    srv.server.close();
    log(row);
    if (row.mtrackActivate) {
      console.log(`Z2_W594_MTRACK_ACTIVATE arm=${row.arm}`, JSON.stringify(row.mtrackActivate));
    }
    if (row.z2MTrackDiag) {
      console.log(`Z2_W598_MTRACK_DIAG arm=${row.arm}`, JSON.stringify(row.z2MTrackDiag));
    }
    for (const p of row.pcPhases || []) {
      console.log(
        `Z2_W594_PC_PHASE arm=${row.arm} phase=${p.phase} total=${p.total} unique_pcs=${p.uniquePcs} ` +
          `overflow_unseen=${p.overflowUnseen} unique_pages=${p.uniquePages} repeat_deliveries=${p.repeatDeliveries} ` +
          `repeat_pct=${p.repeatPct} ok=${p.ok} need_page=${p.needPage} need_branch=${p.needBranch} fail0=${p.fail0} ` +
          `limit1=${p.limit1} limit_gt1=${p.limitGt1} two_page=${p.twoPage} len_mean=${p.lenMean} capped=${p.capped ? 1 : 0}`,
      );
      if (["node_ready", "sum_10000", "sum_100000", "npm_v", "ALL"].includes(p.phase)) {
        console.log(`Z2_W594_PC_TOP10 arm=${row.arm} phase=${p.phase} top10=${JSON.stringify(p.top10)}`);
      }
    }
    const zc = row.z2Counters || {};
    const fl = row.shutdown?.wafexFlush || row.shutdown?.flush || null;
    const fmt = (n) => (row.steps[n]?.ok ? `${row.steps[n].wallMs}ms(g=${row.steps[n].guestMs}ms,m=${row.steps[n].dMod})` : (row.steps[n]?.timedOut ? `TO(k=${row.steps[n].kReached}/${n},m=${row.steps[n].dMod})` : (row.steps[n]?.skipped ? "SKIP" : "FAIL")));
    const npmFmt = row.npmOk ? `${row.npmMs}ms(${row.npmVersion})` : (row.npmRc !== undefined ? `TO(rc=${row.npmRc},to=${row.npmToMode || "?"},wd=${row.npmWdTimedOut ? 1 : 0},ms=${row.npmMs},r=${row.npmReadMiB}MiB,m=${row.npmMod})` : "FAIL");
    console.log(
      `Z2_W594_ARM arm=${row.arm} r=${round} ok=${row.ok ? 1 : 0} mode=${PARITY_MODE} pc_tel=${PC_TELEMETRY} ready=${row.readyOk ? row.readyMs : "FAIL"} ` +
        `n100=${fmt(100)} n1k=${fmt(1000)} n10k=${fmt(10000)} n100k=${fmt(100000)} ` +
        `npm=${npmFmt} first_hang=${row.firstHangStep || "none"} ` +
        `closure_ok=${row.closureOk ? 1 : 0} boot_ms=${row.bootMs ?? -1} ` +
        `mtrack_opt_in=${MTRACK_OPT_IN} mtrack_flag=0x02000000 ` +
        `wafex=${(row.wafexSha || "").slice(0, 8)} kwfex=${(row.kwfexSha || "stock").slice(0, 8)} kwfex_wired=${row.kwfexWired} ` +
        `exit="${row.stageText || ""}" closed=${row.shutdown?.compilerClosed ? 1 : 0} active=${row.shutdown?.active ?? -1} ` +
        `installed=${row.shutdown?.installed ?? -1} released=${row.shutdown?.released ?? -1} ` +
        `mod_ctors=${zc.moduleCtors ?? -1} inst_ctors=${zc.instanceCtors ?? -1} ` +
        `wasm_compile=${zc.compileCalls ?? -1} wasm_inst=${zc.instantiateCalls ?? -1} ` +
        `wafex_flush=${fl ? JSON.stringify(fl) : "unavailable_in_v0.1.0"}`,
    );
  }
  return row;
}

async function probeMTrackExports(arm) {
  const rx = /mtrack|barrier|describe_page|write_begin|write_commit|externalmm/i;
  const scan = async (p) => {
    if (!existsSync(p)) return [];
    const mod = await WebAssembly.compile(readFileSync(p));
    return WebAssembly.Module.exports(mod).map((e) => e.name).filter((n) => rx.test(n)).sort();
  };
  const comp = await scan(join(arm.dir, "v0.1.0/x86_64/wafex/compiler.wasm"));
  const kern = await scan(join(arm.dir, "v0.1.0/x86_64/hybrid/kernel32.wasm"));
  console.log("Z2_W593_EXPORTS", JSON.stringify({ arm: arm.name, compiler: comp, kernel32: kern }));
}

writeFileSync(OUT_JSONL, "");
for (const arm of arms) {
  await probeMTrackExports(arm).catch((e) => console.log("Z2_W593_EXPORTS_ERR", arm.name, String(e).slice(0, 200)));
}
const browser = await chromium.launch({ channel: "chrome" });
console.log("Z2_W588_ENV", JSON.stringify({ browser: browser.version(), cpu: cpus()[0].model, image: IMAGE, parityMode: PARITY_MODE, pcTelemetry: PC_TELEMETRY, mtrackEnableExport: MTRACK_ENABLE_EXPORT, mode: "option_a_stock_uncached_persistent_node", rounds: ROUNDS, arms: arms.map((a) => a.name), mtrackOptIn: MTRACK_OPT_IN, kwfex: pinMeta.kwfex || null }));
const results = [];
try {
  for (let r = 1; r <= ROUNDS; r++) {
    const order = arms.length === 2 && r % 2 === 0 ? [arms[1], arms[0]] : arms;
    for (const arm of order) {
      results.push(await runArm(browser, arm, r));
    }
  }
} finally {
  await browser.close();
}

const allOk = results.length === arms.length * ROUNDS && results.every((r) => r.ok);
console.log(
  `Z2_W594_SUMMARY ok=${allOk ? 1 : 0} mode=${PARITY_MODE} mtrack_opt_in=${MTRACK_OPT_IN} pc_tel=${PC_TELEMETRY} arms=${arms.map((a) => a.name).join(",")} passed=${results.filter((r) => r.ok).length}/${results.length} ` +
    `ready_passed=${results.filter((r) => r.readyOk).length}/${results.length} ` +
    `n100_passed=${results.filter((r) => r.steps[100]?.ok).length}/${results.length} ` +
    `n1k_passed=${results.filter((r) => r.steps[1000]?.ok).length}/${results.length} ` +
    `n10k_passed=${results.filter((r) => r.steps[10000]?.ok).length}/${results.length} ` +
    `sum100k_passed=${results.filter((r) => r.sumOk).length}/${results.length} ` +
    `npm_passed=${results.filter((r) => r.npmOk).length}/${results.length} ` +
    `closure_passed=${results.filter((r) => r.closureOk).length}/${results.length} ` +
    `first_hangs=${results.map((r) => `${r.arm}:${r.firstHangStep || "none"}`).join(",")} ` +
    `kwfex_sha=${(pinMeta.kwfex?.kwfexSha || "").slice(0, 8)} kwfex_wired=${pinMeta.kwfex?.runtimeWired || "unknown"}`,
);
assert.ok(allOk, `Z2 W594 (${PARITY_MODE}) failed acceptance: ${results.filter((r) => !r.ok).length} arm(s) failed (timeouts fail acceptance)`);
