// SPDX-License-Identifier: MIT
// Z2 W582: Normal-V8 node:26-alpine Node/npm elapsed-time A/B harness on pinned
// C1 wafex compiler.wasm (+ recorded C2 kwfex pair metadata) vs baseline 827a8f86.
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
  { name: "baseline", dir: resolve("dist-baseline"), meta: pinMeta.baseline || {} },
  { name: "c1_candidate", dir: resolve("dist-c1"), meta: pinMeta.c1 || {} },
];

const SMOKE_CMD = "node -v && npm -v";
const SMOKE_RX = /v26\.\d+\.\d+\s+(\d+\.\d+\.\d+)/;
const WORK_CMD = "node -e 'let s=0;for(let i=0;i<100000;i++)s+=i*i;console.log(s)'";
const WORK_RX = /333328333350000/;

const log = (row) => {
  console.log("Z2_W582_ROW", JSON.stringify(row));
  appendFileSync(OUT_JSONL, JSON.stringify(row) + "\n");
};

function startStaticServer(rootDir, expectedSha) {
  let servedCompilerSha = null;
  let servedCompilerBytes = 0;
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
        getServed: () => ({ servedCompilerSha, servedCompilerBytes }),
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
    } else if (/compiler|module|instance|install|slot/i.test(t) && t.includes("{")) {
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
    const m = await waitMarker(/END(OK|BAD)/, s.offset, timeoutMs);
    const out = (await page.evaluate(([a, b]) => window.serial.slice(a, b), [s.offset, m.end]))
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    assert.equal(m.match, "ENDOK", `command failed: ${script} tail=${out.slice(-240)}`);
    const rm = out.match(rx);
    assert.ok(rm, `output mismatch for ${script}: tail=${out.slice(-240)}`);
    return { elapsedMs: Math.round(m.ms - s.ms), match: rm[0].replace(/\s+/g, " ").trim(), outTail: out.slice(-200) };
  }

  const row = {
    arm: arm.name,
    round,
    image: IMAGE,
    wafexSha: arm.meta.wafexSha || null,
    wafexArtifactId: arm.meta.artifactId || null,
    compilerSha,
    compilerBytes,
    kwfexPin: pinMeta.kwfex || null,
    ok: false,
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

    const smoke = await runCmd(SMOKE_CMD, SMOKE_RX, 125000);
    row.smokeMs = smoke.elapsedMs;
    row.nodeNpm = smoke.match;

    const work1 = await runCmd(WORK_CMD, WORK_RX, 125000);
    row.workStartupMs = work1.elapsedMs;
    row.sum1 = work1.match;

    const work2 = await runCmd(WORK_CMD, WORK_RX, 125000);
    row.workSteadyMs = work2.elapsedMs;
    row.sum2 = work2.match;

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

    assert.equal(stageText, "Exited 0", `unexpected exit stage: ${stageText}`);
    assert.ok(shutdown, "missing Image shutdown JSON");
    assert.equal(shutdown.compilerClosed, true, "compilerClosed != true");
    assert.ok(shutdown.installed > 0, `installed=${shutdown.installed}`);
    assert.ok(!shutdown.active, `active=${shutdown.active}`);
    assert.equal(shutdown.installed, shutdown.released, `unbalanced slots ${shutdown.installed} != ${shutdown.released}`);
    assert.equal(row.served.servedCompilerSha, compilerSha, "served compiler sha mismatch");
    row.ok = true;
  } catch (e) {
    row.error = e.message.slice(0, 400);
    row.consoleErrors = consoleErrors;
    row.shutdown = shutdown;
    await page.screenshot({ path: `z2-w582-${arm.name}-r${round}-failed.png`, timeout: 5000 }).catch(() => {});
  } finally {
    await page.screenshot({ path: `z2-w582-${arm.name}-r${round}.png`, timeout: 5000 }).catch(() => {});
    await page.close();
    await ctx.close();
    srv.server.close();
    log(row);
    console.log(
      `Z2_W582_ARM arm=${row.arm} r=${round} ok=${row.ok ? 1 : 0} wafex=${(row.wafexSha || "").slice(0, 8)} ` +
        `csha=${(row.compilerSha || "").slice(0, 12)} boot_ms=${row.bootMs ?? -1} smoke_ms=${row.smokeMs ?? -1} ` +
        `work1_ms=${row.workStartupMs ?? -1} work2_ms=${row.workSteadyMs ?? -1} node_npm="${row.nodeNpm || ""}" ` +
        `sum1=${row.sum1 || ""} sum2=${row.sum2 || ""} exit="${row.stageText || ""}" ` +
        `closed=${row.shutdown?.compilerClosed ? 1 : 0} active=${row.shutdown?.active ?? -1} ` +
        `installed=${row.shutdown?.installed ?? -1} released=${row.shutdown?.released ?? -1}` +
        (row.error ? ` err="${row.error.replace(/\n/g, " ")}"` : ""),
    );
  }
  return row;
}

writeFileSync(OUT_JSONL, "");
const browser = await chromium.launch({ channel: "chrome" });
console.log("Z2_W582_ENV", JSON.stringify({ browser: browser.version(), cpu: cpus()[0].model, image: IMAGE, rounds: ROUNDS, kwfex: pinMeta.kwfex || null }));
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
const baseOk = results.filter((r) => r.arm === "baseline" && r.ok);
const candOk = results.filter((r) => r.arm === "c1_candidate" && r.ok);
console.log(
  `Z2_W582_SUMMARY ok=${allOk ? 1 : 0} passed=${results.filter((r) => r.ok).length}/${results.length} ` +
    `base_boot_ms=${med(baseOk.map((r) => r.bootMs))} cand_boot_ms=${med(candOk.map((r) => r.bootMs))} ` +
    `base_smoke_ms=${med(baseOk.map((r) => r.smokeMs))} cand_smoke_ms=${med(candOk.map((r) => r.smokeMs))} ` +
    `base_work1_ms=${med(baseOk.map((r) => r.workStartupMs))} cand_work1_ms=${med(candOk.map((r) => r.workStartupMs))} ` +
    `base_work2_ms=${med(baseOk.map((r) => r.workSteadyMs))} cand_work2_ms=${med(candOk.map((r) => r.workSteadyMs))} ` +
    `kwfex_sha=${(pinMeta.kwfex?.kwfexSha || "").slice(0, 8)} kwfex_wired=${pinMeta.kwfex?.runtimeWired || "unknown"}`,
);
assert.ok(allOk, `Z2 W582 failed: ${results.filter((r) => !r.ok).length} arm(s) failed`);
