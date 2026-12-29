// SPDX-License-Identifier: MIT
// Z2 W583: Normal-V8 node:26-alpine Node/npm elapsed-time A/B harness on paired
// C1 wafex compiler.wasm + C2 kwfex kernel*.wasm vs baseline 827a8f86.
// Strict normal V8: no jitless, no timeout loosening, no retries, timeouts FAIL.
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

const NODE_V_CMD = "node -v";
const NODE_V_RX = /v26\.\d+\.\d+/;
const WORK_CMD = "node -e 'let s=0;for(let i=0;i<100000;i++)s+=i*i;console.log(s)'";
const WORK_RX = /333328333350000/;
const NPM_V_CMD = "npm -v";
const NPM_V_RX = /\d+\.\d+\.\d+/;

const log = (row) => {
  console.log("Z2_W583_ROW", JSON.stringify(row));
  appendFileSync(OUT_JSONL, JSON.stringify(row) + "\n");
};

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
  const consoleErrors = [];
  const runtimeStats = [];
  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("Image shutdown ")) {
      try { shutdown = JSON.parse(t.slice(15)); } catch {}
    } else if (/compiler|module|instance|install|slot|compile/i.test(t) && t.includes("{")) {
      runtimeStats.push(t.slice(0, 300));
    } else if (m.type() === "error") {
      consoleErrors.push(t.slice(0, 300));
    }
  });
  page.on("pageerror", (e) => consoleErrors.push("PAGEERR: " + e.message.slice(0, 300)));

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

  async function waitMarker(rx, offset, timeoutMs) {
    await page.waitForFunction(
      ({ rx, offset }) =>
        new RegExp(rx).test(window.serial.slice(offset)) ||
        !!document.querySelector("#stage[data-mode=error]") ||
        !!window.errMsg,
      { rx: rx.source, offset },
      { timeout: timeoutMs, polling: 40 },
    );
    const found = await page.evaluate(
      ({ rx, offset }) => {
        const m = window.serial.slice(offset).match(new RegExp(rx));
        if (!m) return null;
        const last = offset + m.index + m[0].length;
        const ev = window.events.find((e) => e[0] >= last);
        return {
          end: last,
          ms: ev ? ev[1] : performance.now() - window.start,
          match: m[0].slice(-200),
          errMsg: window.errMsg || null,
        };
      },
      { rx: rx.source, offset },
    );
    if (!found) {
      const stage = await page.locator("#stage").innerText().catch(() => "error");
      throw new Error(`stage=${stage}`);
    }
    return found;
  }

  async function runCmd(script, rx, timeoutMs = 125000) {
    await page.locator(".xterm-helper-textarea").focus();
    const s = await page.evaluate(() => ({ offset: window.serial.length, ms: performance.now() - window.start }));
    await page.keyboard.insertText(script + " && echo END''OK || echo END''BAD");
    await page.keyboard.press("Enter");
    let m;
    try {
      m = await waitMarker(/END(OK|BAD)/, s.offset, timeoutMs);
    } catch (e) {
      const tail = await page.evaluate((off) => window.serial.slice(off).slice(-400), s.offset).catch(() => "");
      const cleanTail = tail.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\s+/g, " ").trim();
      throw new Error(`${e.message} serial_tail="${cleanTail}"`);
    }
    const out = (await page.evaluate(([a, b]) => window.serial.slice(a, b), [s.offset, m.end]))
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    assert.equal(m.match, "ENDOK", `command failed: ${script} tail=${out.slice(-240)}`);
    const rm = out.match(rx);
    assert.ok(rm, `output mismatch for ${script}: tail=${out.slice(-240)}`);
    return { elapsedMs: Math.round(m.ms - s.ms), match: rm[0].replace(/\s+/g, " ").trim() };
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
    npmOk: false,
    nodeOk: false,
    sumOk: false,
    closureOk: false,
  };

  try {
    await page.goto(srv.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForSelector(".xterm-helper-textarea", { state: "attached", timeout: 20000 });
    await page.fill("#name", IMAGE);
    await page.locator("details").first().evaluate((e) => (e.open = true));
    await page.fill("#args", '["/bin/sh","-l"]');
    await page.click("#run");

    const sh = await waitMarker(/# (?:\x1b\[[0-9;?]*[a-zA-Z])?/, 0, 150000);
    row.preparedMs = Math.round(await page.evaluate(() => window.prepared || 0));
    row.bootMs = Math.round(sh.ms);

    // 1. node -v
    const nv = await runCmd(NODE_V_CMD, NODE_V_RX, 125000);
    row.nodeMs = nv.elapsedMs;
    row.nodeVersion = nv.match;
    row.nodeOk = true;

    // 2. sum=333328333350000 (startup + steady; catch timeout so clean exit always records counters!)
    try {
      const work1 = await runCmd(WORK_CMD, WORK_RX, 125000);
      row.workStartupMs = work1.elapsedMs;
      row.sum1 = work1.match;
      const work2 = await runCmd(WORK_CMD, WORK_RX, 125000);
      row.workSteadyMs = work2.elapsedMs;
      row.sum2 = work2.match;
      row.sumOk = true;
    } catch (e) {
      row.sumError = e.message.slice(0, 480);
      await page.keyboard.press("Control+c").catch(() => {});
      await page.waitForTimeout(1000).catch(() => {});
    }

    // 3. npm -v (strict 125s timeout; skip if sum hung? still try after Ctrl-C only if sumOk)
    if (row.sumOk) {
      try {
        const npmv = await runCmd(NPM_V_CMD, NPM_V_RX, 125000);
        row.npmMs = npmv.elapsedMs;
        row.npmVersion = npmv.match;
        row.npmOk = true;
      } catch (e) {
        row.npmError = e.message.slice(0, 480);
        await page.keyboard.press("Control+c").catch(() => {});
        await page.waitForTimeout(1000).catch(() => {});
      }
    } else {
      row.npmError = "skipped_after_sum_timeout";
    }

    // 4. Clean VM shutdown & full counters
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("exit");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#stage[data-mode=off],#stage[data-mode=error]", { timeout: 65000 });
    const stageText = await page.locator("#stage").innerText();
    row.stageText = stageText;
    row.shutdown = shutdown;
    row.served = srv.getServed();
    row.consoleErrors = consoleErrors;
    row.runtimeStats = runtimeStats.slice(-5);

    row.closureOk =
      stageText === "Exited 0" &&
      shutdown?.compilerClosed === true &&
      shutdown?.installed > 0 &&
      !shutdown?.active &&
      shutdown?.installed === shutdown?.released &&
      row.served.servedCompilerSha === compilerSha;
    row.ok = row.nodeOk && row.sumOk && row.npmOk && row.closureOk;
  } catch (e) {
    row.error = e.message.slice(0, 400);
    row.consoleErrors = consoleErrors;
    row.shutdown = shutdown;
    row.served = srv.getServed();
    await page.screenshot({ path: `z2-w583-${arm.name}-r${round}-failed.png`, timeout: 5000 }).catch(() => {});
  } finally {
    await page.screenshot({ path: `z2-w583-${arm.name}-r${round}.png`, timeout: 5000 }).catch(() => {});
    await page.close();
    await ctx.close();
    srv.server.close();
    log(row);
    console.log(
      `Z2_W583_ARM arm=${row.arm} r=${round} ok=${row.ok ? 1 : 0} node_ok=${row.nodeOk ? 1 : 0} sum_ok=${row.sumOk ? 1 : 0} ` +
        `npm_ok=${row.npmOk ? 1 : 0} closure_ok=${row.closureOk ? 1 : 0} mtrack_opt_in=${MTRACK_OPT_IN} ` +
        `wafex=${(row.wafexSha || "").slice(0, 8)} kwfex=${(row.kwfexSha || "stock").slice(0, 8)} kwfex_wired=${row.kwfexWired} ` +
        `csha=${(row.compilerSha || "").slice(0, 12)} boot_ms=${row.bootMs ?? -1} node_ms=${row.nodeMs ?? -1} ` +
        `work1_ms=${row.workStartupMs ?? -1} work2_ms=${row.workSteadyMs ?? -1} npm_ms=${row.npmMs ?? -1} ` +
        `node_v="${row.nodeVersion || ""}" npm_v="${row.npmVersion || ""}" sum1=${row.sum1 || ""} sum2=${row.sum2 || ""} ` +
        `exit="${row.stageText || ""}" closed=${row.shutdown?.compilerClosed ? 1 : 0} active=${row.shutdown?.active ?? -1} ` +
        `installed=${row.shutdown?.installed ?? -1} released=${row.shutdown?.released ?? -1} ` +
        `shutdown_json=${JSON.stringify(row.shutdown || null)}` +
        (row.sumError ? ` sum_err="${row.sumError.replace(/\n/g, " ")}"` : "") +
        (row.npmError ? ` npm_err="${row.npmError.replace(/\n/g, " ")}"` : "") +
        (row.error ? ` err="${row.error.replace(/\n/g, " ")}"` : ""),
    );
  }
  return row;
}

writeFileSync(OUT_JSONL, "");
const browser = await chromium.launch({ channel: "chrome" });
console.log("Z2_W583_ENV", JSON.stringify({ browser: browser.version(), cpu: cpus()[0].model, image: IMAGE, rounds: ROUNDS, mtrackOptIn: MTRACK_OPT_IN, kwfex: pinMeta.kwfex || null }));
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
const med = (arr) => {
  const s = arr.slice().sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : -1;
};
const base = results.filter((r) => r.arm === "baseline");
const cand = results.filter((r) => r.arm === "c1_c2_candidate");
console.log(
  `Z2_W583_SUMMARY ok=${allOk ? 1 : 0} passed=${results.filter((r) => r.ok).length}/${results.length} ` +
    `node_passed=${results.filter((r) => r.nodeOk).length}/${results.length} ` +
    `sum_passed=${results.filter((r) => r.sumOk).length}/${results.length} ` +
    `npm_passed=${results.filter((r) => r.npmOk).length}/${results.length} ` +
    `closure_passed=${results.filter((r) => r.closureOk).length}/${results.length} ` +
    `base_boot_ms=${med(base.filter((r) => r.bootMs > 0).map((r) => r.bootMs))} ` +
    `cand_boot_ms=${med(cand.filter((r) => r.bootMs > 0).map((r) => r.bootMs))} ` +
    `base_node_ms=${med(base.filter((r) => r.nodeOk).map((r) => r.nodeMs))} ` +
    `cand_node_ms=${med(cand.filter((r) => r.nodeOk).map((r) => r.nodeMs))} ` +
    `base_work1_ms=${med(base.filter((r) => r.sumOk).map((r) => r.workStartupMs))} ` +
    `cand_work1_ms=${med(cand.filter((r) => r.sumOk).map((r) => r.workStartupMs))} ` +
    `base_work2_ms=${med(base.filter((r) => r.sumOk).map((r) => r.workSteadyMs))} ` +
    `cand_work2_ms=${med(cand.filter((r) => r.sumOk).map((r) => r.workSteadyMs))} ` +
    `base_npm_ms=${med(base.filter((r) => r.npmOk).map((r) => r.npmMs))} ` +
    `cand_npm_ms=${med(cand.filter((r) => r.npmOk).map((r) => r.npmMs))} ` +
    `kwfex_sha=${(pinMeta.kwfex?.kwfexSha || "").slice(0, 8)} kwfex_wired=${pinMeta.kwfex?.runtimeWired || "unknown"}`,
);
assert.ok(allOk, `Z2 W583 failed acceptance: ${results.filter((r) => !r.ok).length} arm(s) failed (timeouts fail acceptance)`);
