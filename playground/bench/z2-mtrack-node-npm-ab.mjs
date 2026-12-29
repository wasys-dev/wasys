// SPDX-License-Identifier: MIT
// Z2 W587: Normal-V8 node:26-alpine Node/npm A/B harness with live 15s
// WebAssembly counter telemetry (moduleCtors/instanceCtors/compile/instantiate
// counts & /sec rates) across node -v -> eval1 -> sum1k -> sum10k -> sum100k -> npm -v.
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
const arms = [
  { name: "baseline", dir: resolve("dist-baseline"), meta: pinMeta.baseline || {}, kwfex: null },
  { name: "c1_c2_candidate", dir: resolve("dist-c1"), meta: pinMeta.c1 || {}, kwfex: pinMeta.kwfex || null },
];

const LADDER = [
  { key: "eval1", cmd: "node -e 'console.log(1)'", rx: /\b1\b/, timeoutMs: 125000 },
  { key: "sum1k", cmd: "node -e 'let s=0;for(let i=0;i<1000;i++)s+=i*i;console.log(s)'", rx: /332833500/, timeoutMs: 125000 },
  { key: "sum10k", cmd: "node -e 'let s=0;for(let i=0;i<10000;i++)s+=i*i;console.log(s)'", rx: /333283335000/, timeoutMs: 125000 },
];
const NODE_V_CMD = "node -v";
const NODE_V_RX = /v26\.\d+\.\d+/;
const WORK_CMD = "node -e 'let s=0;for(let i=0;i<100000;i++)s+=i*i;console.log(s)'";
const WORK_RX = /333328333350000/;
const NPM_V_CMD = "npm -v";
const NPM_V_RX = /\d+\.\d+\.\d+/;

const log = (row) => {
  console.log("Z2_W587_ROW", JSON.stringify(row));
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
            Object.assign(window.metrics, data.value);
            if (data.value.stage === "Booting Linux" && !window.prepared) {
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
          matched: m ? { end, ms, match: m[0].slice(-200) } : null,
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
          `Z2_W587_HB arm=${arm.name} step=${label} dt_s=${Math.round(dt / 1000)} ` +
            `read_mib=${(state.read / 1048576).toFixed(2)} dread_kib=${(dRead / 1024).toFixed(1)} reads=${state.reads} ` +
            `inst=${state.installed} rel=${state.released} ` +
            `mod=${c.moduleCtors}(${Math.round(dc.dMod / sec)}/s) ` +
            `ict=${c.instanceCtors}(${Math.round(dc.dInst / sec)}/s) ` +
            `wcmp=${c.compileCalls} wins=${c.instantiateCalls} ` +
            `serial_len=${state.serialLen} stage="${state.stage}"`,
        );
      }
      await page.waitForTimeout(1000);
    }
    throw new Error(`Timeout ${timeoutMs}ms exceeded`);
  }

  async function runCmd(label, script, rx, timeoutMs = 125000) {
    await page.locator(".xterm-helper-textarea").focus();
    const s = await page.evaluate(() => ({
      offset: window.serial.length,
      ms: performance.now() - window.start,
      read: window.metrics.read || 0,
      reads: window.metrics.reads || 0,
      installed: window.metrics.installed || 0,
      z2C: window.metrics.z2Counters ? { ...window.metrics.z2Counters } : null,
    }));
    await page.keyboard.insertText(script + " && echo END''OK || echo END''BAD");
    await page.keyboard.press("Enter");
    let m;
    try {
      m = await waitMarker(/END(OK|BAD)/, s.offset, timeoutMs, label);
    } catch (e) {
      const fin = await page.evaluate((off) => ({
        tail: window.serial.slice(off).slice(-320),
        read: window.metrics.read || 0,
        reads: window.metrics.reads || 0,
        installed: window.metrics.installed || 0,
        z2C: window.metrics.z2Counters || null,
      }), s.offset).catch(() => ({ tail: "", read: 0, reads: 0, installed: 0, z2C: null }));
      const dc = diffC(fin.z2C, s.z2C);
      const cleanTail = fin.tail.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\s+/g, " ").trim();
      throw new Error(
        `${e.message} d_read_mib=${((fin.read - s.read) / 1048576).toFixed(2)} d_reads=${fin.reads - s.reads} ` +
          `d_installed=${fin.installed - s.installed} d_mod=${dc.dMod} d_inst=${dc.dInst} d_wcmp=${dc.dCompile} d_wins=${dc.dWasmInst} ` +
          `mod=${fin.z2C?.moduleCtors ?? -1} ict=${fin.z2C?.instanceCtors ?? -1} serial_tail="${cleanTail}"`,
      );
    }
    const fin = await page.evaluate(([a, b]) => ({
      out: window.serial.slice(a, b),
      read: window.metrics.read || 0,
      reads: window.metrics.reads || 0,
      installed: window.metrics.installed || 0,
      z2C: window.metrics.z2Counters || null,
    }), [s.offset, m.end]);
    const cleanOut = fin.out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    assert.equal(m.match, "ENDOK", `command failed: ${script} tail=${cleanOut.slice(-240)}`);
    const rm = cleanOut.match(rx);
    assert.ok(rm, `output mismatch for ${script}: tail=${cleanOut.slice(-240)}`);
    const dc = diffC(fin.z2C, s.z2C);
    const out = {
      elapsedMs: Math.round(m.ms - s.ms),
      match: rm[0].replace(/\s+/g, " ").trim(),
      dReadMiB: Number(((fin.read - s.read) / 1048576).toFixed(2)),
      dReads: fin.reads - s.reads,
      dInstalled: fin.installed - s.installed,
      ...dc,
      totals: fin.z2C || null,
    };
    console.log(
      `Z2_W587_STEP arm=${arm.name} step=${label} ms=${out.elapsedMs} d_read_mib=${out.dReadMiB} ` +
        `d_inst_slot=${out.dInstalled} d_mod=${out.dMod} d_ict=${out.dInst} d_wcmp=${out.dCompile} d_wins=${out.dWasmInst} ` +
        `tot_mod=${out.totals?.moduleCtors ?? -1} tot_ict=${out.totals?.instanceCtors ?? -1} out="${out.match}"`,
    );
    return out;
  }

  const row = {
    arm: arm.name,
    round,
    image: IMAGE,
    mtrackOptIn: MTRACK_OPT_IN,
    wafexSha: arm.meta.wafexSha || null,
    wafexArtifactId: arm.meta.artifactId || null,
    compilerSha,
    compilerBytes,
    kwfexSha: arm.kwfex?.kwfexSha || null,
    kwfexArtifactId: arm.kwfex?.artifactId || null,
    kwfexWired: arm.kwfex?.runtimeWired || "stock_baseline",
    ok: false,
    nodeOk: false,
    ladder: {},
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

    const nv = await runCmd("node_v", NODE_V_CMD, NODE_V_RX, 60000);
    row.nodeMs = nv.elapsedMs;
    row.nodeVersion = nv.match;
    row.nodeOk = true;

    for (const step of LADDER) {
      if (row.firstHangStep) {
        row.ladder[step.key] = { ok: false, skipped: row.firstHangStep };
        continue;
      }
      try {
        row.ladder[step.key] = { ok: true, ...(await runCmd(step.key, step.cmd, step.rx, step.timeoutMs)) };
      } catch (e) {
        row.ladder[step.key] = { ok: false, error: e.message.slice(0, 480) };
        row.firstHangStep = step.key;
      }
    }

    if (!row.firstHangStep) {
      try {
        const work1 = await runCmd("sum100k_1", WORK_CMD, WORK_RX, 125000);
        row.workStartupMs = work1.elapsedMs;
        row.sum1 = work1.match;
        const work2 = await runCmd("sum100k_2", WORK_CMD, WORK_RX, 125000);
        row.workSteadyMs = work2.elapsedMs;
        row.sum2 = work2.match;
        row.sumOk = true;
      } catch (e) {
        row.sumError = e.message.slice(0, 480);
        row.firstHangStep = "sum100k";
      }
    } else {
      row.sumError = `skipped_after_${row.firstHangStep}_hang`;
    }

    if (row.sumOk) {
      try {
        const npmv = await runCmd("npm_v", NPM_V_CMD, NPM_V_RX, 125000);
        row.npmMs = npmv.elapsedMs;
        row.npmVersion = npmv.match;
        row.npmOk = true;
      } catch (e) {
        row.npmError = e.message.slice(0, 480);
        row.firstHangStep = "npm_v";
      }
    } else {
      row.npmError = `skipped_after_${row.firstHangStep}_hang`;
    }

    if (row.firstHangStep) {
      await page.keyboard.press("Control+c").catch(() => {});
      await page.waitForTimeout(1000).catch(() => {});
    }
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("exit");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#stage[data-mode=off],#stage[data-mode=error]", { timeout: 65000 });
    const stageText = await page.locator("#stage").innerText();
    const doneMsg = await page.evaluate(() => window.doneMsg || null).catch(() => null);
    const liveC = await page.evaluate(() => window.metrics.z2Counters || null).catch(() => null);
    row.stageText = stageText;
    row.shutdown = shutdown;
    row.z2Counters = shutdown?.z2Counters || doneMsg?.z2Counters || liveC || null;
    row.served = srv.getServed();
    row.consoleMsgs = consoleMsgs.slice(-10);

    row.closureOk =
      stageText === "Exited 0" &&
      shutdown?.compilerClosed === true &&
      shutdown?.installed > 0 &&
      !shutdown?.active &&
      shutdown?.installed === shutdown?.released &&
      row.served.servedCompilerSha === compilerSha;
    row.ok = row.nodeOk && row.sumOk && row.npmOk && row.closureOk;
  } catch (e) {
    const liveC = await page.evaluate(() => window.metrics.z2Counters || null).catch(() => null);
    row.error = e.message.slice(0, 400);
    row.consoleMsgs = consoleMsgs.slice(-10);
    row.shutdown = shutdown;
    row.z2Counters = shutdown?.z2Counters || liveC || null;
    row.served = srv.getServed();
    await page.screenshot({ path: `z2-w587-${arm.name}-r${round}-failed.png`, timeout: 5000 }).catch(() => {});
  } finally {
    await page.screenshot({ path: `z2-w587-${arm.name}-r${round}.png`, timeout: 5000 }).catch(() => {});
    await page.close();
    await ctx.close();
    srv.server.close();
    log(row);
    const zc = row.z2Counters || {};
    console.log(
      `Z2_W587_ARM arm=${row.arm} r=${round} ok=${row.ok ? 1 : 0} node_ok=${row.nodeOk ? 1 : 0} ` +
        `eval1=${row.ladder.eval1?.ok ? row.ladder.eval1.elapsedMs : "FAIL"} ` +
        `sum1k=${row.ladder.sum1k?.ok ? row.ladder.sum1k.elapsedMs : (row.ladder.sum1k?.skipped ? "SKIP" : "FAIL")} ` +
        `sum10k=${row.ladder.sum10k?.ok ? row.ladder.sum10k.elapsedMs : (row.ladder.sum10k?.skipped ? "SKIP" : "FAIL")} ` +
        `sum100k=${row.sumOk ? `${row.workStartupMs}/${row.workSteadyMs}` : (row.firstHangStep && row.firstHangStep !== "sum100k" ? "SKIP" : "FAIL")} ` +
        `npm=${row.npmOk ? row.npmMs : (row.firstHangStep && row.firstHangStep !== "npm_v" ? "SKIP" : "FAIL")} ` +
        `first_hang=${row.firstHangStep || "none"} closure_ok=${row.closureOk ? 1 : 0} ` +
        `boot_ms=${row.bootMs ?? -1} node_ms=${row.nodeMs ?? -1} ` +
        `wafex=${(row.wafexSha || "").slice(0, 8)} kwfex=${(row.kwfexSha || "stock").slice(0, 8)} kwfex_wired=${row.kwfexWired} ` +
        `exit="${row.stageText || ""}" closed=${row.shutdown?.compilerClosed ? 1 : 0} active=${row.shutdown?.active ?? -1} ` +
        `installed=${row.shutdown?.installed ?? -1} released=${row.shutdown?.released ?? -1} ` +
        `mod_ctors=${zc.moduleCtors ?? -1} inst_ctors=${zc.instanceCtors ?? -1} ` +
        `wasm_compile=${zc.compileCalls ?? -1} wasm_inst=${zc.instantiateCalls ?? -1}` +
        (row.firstHangStep && row.ladder[row.firstHangStep]?.error ? ` hang_err="${row.ladder[row.firstHangStep].error}"` : "") +
        (row.sumError && row.firstHangStep === "sum100k" ? ` sum_err="${row.sumError}"` : "") +
        (row.error ? ` err="${row.error.replace(/\n/g, " ")}"` : ""),
    );
  }
  return row;
}

writeFileSync(OUT_JSONL, "");
const browser = await chromium.launch({ channel: "chrome" });
console.log("Z2_W587_ENV", JSON.stringify({ browser: browser.version(), cpu: cpus()[0].model, image: IMAGE, rounds: ROUNDS, mtrackOptIn: MTRACK_OPT_IN, kwfex: pinMeta.kwfex || null }));
const results = [];
try {
  for (let r = 1; r <= ROUNDS; r++) {
    const order = r % 2 === 1 ? [arms[0], arms[1]] : [arms[1], arms[0]];
    for (const arm of order) {
      results.push(await runArm(browser, arm, r));
    }
  }
} finally {
  await browser.close();
}

const allOk = results.length === arms.length * ROUNDS && results.every((r) => r.ok);
console.log(
  `Z2_W587_SUMMARY ok=${allOk ? 1 : 0} passed=${results.filter((r) => r.ok).length}/${results.length} ` +
    `node_passed=${results.filter((r) => r.nodeOk).length}/${results.length} ` +
    `eval1_passed=${results.filter((r) => r.ladder.eval1?.ok).length}/${results.length} ` +
    `sum1k_passed=${results.filter((r) => r.ladder.sum1k?.ok).length}/${results.length} ` +
    `sum10k_passed=${results.filter((r) => r.ladder.sum10k?.ok).length}/${results.length} ` +
    `sum_passed=${results.filter((r) => r.sumOk).length}/${results.length} ` +
    `npm_passed=${results.filter((r) => r.npmOk).length}/${results.length} ` +
    `closure_passed=${results.filter((r) => r.closureOk).length}/${results.length} ` +
    `first_hangs=${results.map((r) => `${r.arm}:${r.firstHangStep || "none"}`).join(",")} ` +
    `kwfex_sha=${(pinMeta.kwfex?.kwfexSha || "").slice(0, 8)} kwfex_wired=${pinMeta.kwfex?.runtimeWired || "unknown"}`,
);
assert.ok(allOk, `Z2 W587 failed acceptance: ${results.filter((r) => !r.ok).length} arm(s) failed (timeouts fail acceptance)`);
