// SPDX-License-Identifier: MIT
// Clean A/B runner for node:26-alpine: stock 0.1.0 vs disposable wafex #144 compiler.wasm.
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, extname, resolve } from "node:path";
import { cpus } from "node:os";

const mode = process.argv[2] || "stock-010";
const IMAGE = "node:26-alpine";
const DIST = resolve("dist");
const UPSTREAM = "https://playground.wasys.dev";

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

const compilerPath = join(DIST, "v0.1.0/x86_64/wafex/compiler.wasm");
const compilerSha = createHash("sha256").update(readFileSync(compilerPath)).digest("hex");
const compilerSize = statSync(compilerPath).size;
console.log("SERVING_COMPILER", JSON.stringify({ mode, compilerSha, compilerSize }));

const server = createServer(async (req, res) => {
  try {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath.startsWith("/api/oci/")) {
      const up = await fetch(UPSTREAM + req.url, {
        headers: { "X-Wasys-Image": "1" },
      });
      res.writeHead(up.status, {
        "Content-Type": up.headers.get("content-type") || "application/octet-stream",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Opener-Policy": "same-origin",
      });
      if (up.body) {
        for await (const chunk of up.body) res.write(chunk);
      }
      res.end();
      return;
    }
    let filePath = join(DIST, urlPath.endsWith("/") ? urlPath + "index.html" : urlPath);
    if (!filePath.startsWith(DIST) || !existsSync(filePath)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const data = readFileSync(filePath);
    if (urlPath.endsWith("/compiler.wasm")) {
      const h = createHash("sha256").update(data).digest("hex");
      console.log("HTTP_COMPILER_WASM", JSON.stringify({ urlPath, bytes: data.length, sha256: h }));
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

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const BASE_URL = `http://127.0.0.1:${port}/run/`;
console.log("LOCAL_PLAYGROUND", BASE_URL);

const log = (row) => {
  console.log("DIAG", JSON.stringify(row));
  appendFileSync("z2-node26-ab.jsonl", JSON.stringify(row) + "\n");
};

const browser = await chromium.launch({ channel: "chrome" });
console.log("BOOT", browser.version(), cpus()[0].model, "mode=" + mode, "image=" + IMAGE);
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await ctx.newPage();

let shutdown = null;
const consoleErrors = [];
page.on("console", (m) => {
  const t = m.text();
  if (t.startsWith("Image shutdown ")) {
    try { shutdown = JSON.parse(t.slice(15)); } catch {}
    console.log("SHUTDOWN", t.slice(15));
  } else if (m.type() === "error" || m.type() === "warning") {
    consoleErrors.push(t.slice(0, 300));
    console.log("CONSOLE", m.type(), t.slice(0, 300));
  }
});
page.on("pageerror", (e) => {
  consoleErrors.push("PAGEERR: " + e.message.slice(0, 300));
  console.log("PAGEERR", e.message.slice(0, 300));
});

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
    await page.waitForTimeout(4000);
  }
  return { ok: false, error: `timeout after ${timeoutMs}ms`, snap: await snapshot() };
}

async function runCmd(label, script, timeoutMs = 150000) {
  const before = await snapshot();
  const tag = label.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
  const okTok = `Z2OK_${tag}`;
  const full = `${script}; echo RC=$? ${okTok.slice(0, 5)}''${okTok.slice(5)}`;
  const off = await page.evaluate(() => window.serial.length);
  const tStart = await page.evaluate(() => performance.now() - window.start);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText(full);
  await page.keyboard.press("Enter");
  const res = await waitMarker(new RegExp(`RC=(\\d+) ${okTok}`), off, timeoutMs, label);
  const after = await snapshot();
  const rawOut = await page.evaluate(([a, b]) => window.serial.slice(a, b), [off, after.serialLen]);
  const cleanOut = rawOut.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  const rcMatch = res.ok ? res.match.match(/RC=(\d+)/) : null;
  const rc = rcMatch ? Number(rcMatch[1]) : null;
  const rec = {
    mode,
    compilerSha,
    label,
    ok: res.ok && rc === 0,
    rc,
    error: res.ok ? null : res.error,
    elapsedMs: res.ok ? Math.round(res.ms - tStart) : timeoutMs,
    dReadMiB: Number(((after.read - before.read) / 1048576).toFixed(2)),
    dReads: after.reads - before.reads,
    readMiB: Number((after.read / 1048576).toFixed(2)),
    outTail: cleanOut.slice(-1000),
  };
  log(rec);
  return rec;
}

try {
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForSelector(".xterm-helper-textarea", { state: "attached", timeout: 20000 });
  await page.fill("#name", IMAGE);
  await page.locator("details").first().evaluate((e) => (e.open = true));
  await page.fill("#args", '["/bin/sh","-l"]');
  await page.click("#run");

  const sh = await waitMarker(/# (?:\x1b\[[0-9;?]*[a-zA-Z])?/, 0, 150000, "boot");
  log({ mode, compilerSha, label: "boot", ok: sh.ok, shellMs: sh.ok ? Math.round(sh.ms) : null });
  if (!sh.ok) throw Error("boot failed: " + sh.error);

  if (mode === "stock-010" || mode === "wafex144-seq") {
    await runCmd("node_v", "node -v", 60000);
    const rEval = await runCmd("node_eval", "node -e \"console.log('EVAL_OK')\"", 150000);
    if (rEval.error === null) {
      await runCmd("node_jitless_eval", "node --jitless -e \"console.log('JITLESS_OK')\"", 150000);
      await runCmd("npm_v", "npm -v", 180000);
    }
  } else if (mode === "wafex144-npm-raw") {
    await runCmd("node_v", "node -v", 60000);
    await runCmd("npm_v", "npm -v", 300000);
    await runCmd("npm_v_warm", "npm -v", 180000);
  } else if (mode === "wafex144-npm-jitless") {
    await runCmd("node_v", "node -v", 60000);
    await runCmd("node_jitless_eval", "node --jitless -e \"console.log('JITLESS_OK')\"", 150000);
    await runCmd("npm_v_jitless", "node --jitless \"$(readlink -f /usr/local/bin/npm)\" -v", 300000);
  }

  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("exit");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#stage[data-mode=off],#stage[data-mode=error]", { timeout: 30000 }).catch(() => {});
  log({ mode, compilerSha, label: "shutdown", shutdown, consoleErrors, finalSnap: await snapshot() });
} catch (e) {
  log({ mode, compilerSha, label: "fatal", error: e.message.slice(0, 400), consoleErrors, snap: await snapshot().catch(() => null) });
} finally {
  await page.screenshot({ path: `z2-node26-ab-${mode}.png`, timeout: 5000 }).catch(() => {});
  await page.close();
  await browser.close();
  server.close();
}
