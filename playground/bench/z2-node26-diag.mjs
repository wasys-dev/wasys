// SPDX-License-Identifier: MIT
// Diagnostic probe for node:26-alpine `npm -v` latency / stall on wasys playground.
import { chromium } from "playwright-core";
import { appendFileSync } from "node:fs";
import { cpus } from "node:os";

const mode = process.argv[2] || "npm-raw";
const IMAGE = "node:26-alpine";
const URL = "https://playground.wasys.dev/run/";

const TRACE_JS = `
const Module = require('module');
const fs = require('fs');
const cp = require('child_process');
const t0 = Date.now();
const el = () => Date.now() - t0;
let loads = 0;
let lastMod = '<init>';
let lastPrint = t0;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  loads++;
  const n = loads;
  const s = Date.now();
  const prev = lastMod;
  lastMod = String(request);
  if (n <= 5 || n % 25 === 0 || s - lastPrint > 2000) {
    lastPrint = s;
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    console.log('[MOD_ENTER n=' + n + ' t=' + el() + ' rss=' + rss + 'MB] ' + request);
  }
  try {
    const r = origLoad.apply(this, arguments);
    const dt = Date.now() - s;
    if (dt >= 1500) {
      lastPrint = Date.now();
      console.log('[MOD_SLOW n=' + n + ' t=' + el() + ' dt=' + dt + 'ms] ' + request);
    }
    return r;
  } finally {
    lastMod = prev;
  }
};
for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const orig = cp[fn];
  if (typeof orig !== 'function') continue;
  cp[fn] = function (...args) {
    const s = Date.now();
    console.log('[CP_' + fn + ' t=' + el() + '] ' + JSON.stringify(args[0]) + ' ' + JSON.stringify(Array.isArray(args[1]) ? args[1] : '').slice(0, 120));
    const r = orig.apply(this, args);
    if (fn.endsWith('Sync')) {
      console.log('[CP_' + fn + '_DONE t=' + el() + ' dt=' + (Date.now() - s) + 'ms]');
    }
    return r;
  };
}
for (const fn of ['readFileSync', 'statSync', 'lstatSync', 'realpathSync', 'readdirSync']) {
  const orig = fs[fn];
  if (typeof orig !== 'function') continue;
  fs[fn] = function (...args) {
    const s = Date.now();
    try {
      return orig.apply(this, args);
    } finally {
      const dt = Date.now() - s;
      if (dt >= 1000) {
        console.log('[FS_SLOW ' + fn + ' t=' + el() + ' dt=' + dt + 'ms] ' + String(args[0]).slice(0, 160));
      }
    }
  };
}
const hb = setInterval(() => {
  const m = process.memoryUsage();
  console.log('[JS_HB t=' + el() + ' n=' + loads + ' rss=' + Math.round(m.rss / 1048576) + 'MB heap=' + Math.round(m.heapUsed / 1048576) + 'MB last=' + lastMod + ']');
}, 5000);
hb.unref();
process.on('exit', (code) => {
  console.log('[NPM_EXIT code=' + code + ' t=' + el() + ' loads=' + loads + ']');
});
const entry = process.argv[2] || '/usr/local/lib/node_modules/npm/bin/npm-cli.js';
console.log('[TRACE_START entry=' + entry + ' t=' + el() + ']');
process.argv = [process.execPath, entry, '-v'];
require(entry);
`;

const MICRO_JS = `
const t0 = Date.now();
const mods = ['fs','path','os','crypto','http','https','tls','dns','zlib','stream','util','events','child_process','worker_threads','url','vm','module','readline'];
for (const m of mods) {
  const s = Date.now();
  try {
    require(m);
    console.log('REQ ' + m + ' ' + (Date.now() - s) + 'ms');
  } catch (e) {
    console.log('REQ_ERR ' + m + ' ' + (Date.now() - s) + 'ms ' + e.message);
  }
}
const os = require('os');
console.log('OS cpus=' + os.cpus().length + ' totalMB=' + Math.round(os.totalmem()/1048576) + ' freeMB=' + Math.round(os.freemem()/1048576) + ' host=' + os.hostname() + ' plat=' + os.platform() + ' arch=' + os.arch());
try { console.log('USER ' + JSON.stringify(os.userInfo())); } catch (e) { console.log('USER_ERR ' + e.message); }
console.log('ENV_KEYS ' + JSON.stringify(Object.keys(process.env).sort()));
console.log('MICRO_TOTAL ' + (Date.now() - t0) + 'ms');
`;

const traceB64 = Buffer.from(TRACE_JS, "utf8").toString("base64");
const microB64 = Buffer.from(MICRO_JS, "utf8").toString("base64");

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
  window.prog = [];
  window.start = 0;
  window.metrics = {};
  window.addEventListener(
    "click",
    (e) => {
      if (e.target.closest("#run")) window.start = performance.now();
    },
    true,
  );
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
          window.prog.push({
            t: Math.round(performance.now() - (window.start || 0)),
            ...data.value,
          });
        }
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
    stageMode: document.querySelector("#stage")?.dataset?.mode || "",
    read: window.metrics.read || 0,
    reads: window.metrics.reads || 0,
    received: window.metrics.received || 0,
    cache: window.metrics.cache || "",
    size: window.metrics.size || 0,
    serialLen: window.serial.length,
    errMsg: window.errMsg || null,
    doneMsg: window.doneMsg || null,
  }));
}

async function waitMarker(rx, offset, timeoutMs, label) {
  const startWall = Date.now();
  let lastLen = offset;
  let lastRead = 0;
  let lastReads = 0;
  while (Date.now() - startWall < timeoutMs) {
    const state = await page.evaluate(
      ({ rx, offset }) => {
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
          tMs: Math.round(performance.now() - window.start),
          read: window.metrics.read || 0,
          reads: window.metrics.reads || 0,
          received: window.metrics.received || 0,
          stage: document.querySelector("#stage")?.textContent || "",
          serialLen: window.serial.length,
        };
      },
      { rx: rx.source, offset },
    );
    if (state.matched) return { ok: true, ...state.matched, snap: await snapshot() };
    if (state.errMode || state.errMsg) {
      return { ok: false, error: state.errMsg || state.errText || "error mode", snap: await snapshot() };
    }
    if (state.serialLen > lastLen) {
      const chunk = await page.evaluate(
        ([a, b]) => window.serial.slice(a, b),
        [lastLen, state.serialLen],
      );
      lastLen = state.serialLen;
      if (chunk.trim()) {
        for (const l of chunk.split("\n")) {
          const s = l.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim();
          if (s) console.log(`[OUT ${label} t=${Math.round((Date.now() - startWall) / 1000)}s] ${s.slice(0, 220)}`);
        }
      }
    }
    const dRead = state.read - lastRead;
    const dReads = state.reads - lastReads;
    lastRead = state.read;
    lastReads = state.reads;
    console.log(
      `[HB ${label} dt=${Math.round((Date.now() - startWall) / 1000)}s] stage="${state.stage}" read=${(state.read / 1048576).toFixed(2)}MiB (+${(dRead / 1024).toFixed(1)}KiB) reads=${state.reads} (+${dReads}) serial=${state.serialLen}`,
    );
    await page.waitForTimeout(5000);
  }
  return { ok: false, error: `timeout after ${timeoutMs}ms`, snap: await snapshot() };
}

async function runCmd(label, script, timeoutMs = 120000) {
  const before = await snapshot();
  const tag = label.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
  const okTok = `Z2OK_${tag}`;
  const badTok = `Z2BAD_${tag}`;
  const full = `${script} && echo ${okTok.slice(0, 5)}''${okTok.slice(5)} || echo ${badTok.slice(0, 6)}''${badTok.slice(6)}`;
  const off = await page.evaluate(() => window.serial.length);
  const tStart = await page.evaluate(() => performance.now() - window.start);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText(full);
  await page.keyboard.press("Enter");
  const res = await waitMarker(new RegExp(`(${okTok}|${badTok})`), off, timeoutMs, label);
  const after = await snapshot();
  const rawOut = await page.evaluate(([a, b]) => window.serial.slice(a, b), [off, after.serialLen]);
  const cleanOut = rawOut.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  const rec = {
    mode,
    label,
    ok: res.ok && res.match === okTok,
    matched: res.ok ? res.match : null,
    error: res.ok ? null : res.error,
    elapsedMs: res.ok ? Math.round(res.ms - tStart) : timeoutMs,
    dReadBytes: after.read - before.read,
    dReads: after.reads - before.reads,
    readMiB: Number((after.read / 1048576).toFixed(2)),
    reads: after.reads,
    outTail: cleanOut.slice(-1600),
  };
  log(rec);
  return rec;
}

try {
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForSelector(".xterm-helper-textarea", { state: "attached", timeout: 20000 });
  await page.fill("#name", IMAGE);
  await page.locator("details").first().evaluate((e) => (e.open = true));
  await page.fill("#args", '["/bin/sh","-l"]');
  await page.click("#run");

  const sh = await waitMarker(/# (?:\x1b\[[0-9;?]*[a-zA-Z])?/, 0, 150000, "boot");
  log({ mode, label: "boot", ok: sh.ok, error: sh.error || null, shellMs: sh.ok ? Math.round(sh.ms) : null, snap: sh.snap });
  if (!sh.ok) throw Error("boot failed: " + sh.error);

  if (mode === "npm-raw") {
    await runCmd("node_v", "node -v", 60000);
    await runCmd("node_eval", "node -e \"console.log('EVAL_OK',Date.now())\"", 60000);
    await runCmd("npm_paths", "readlink -f /usr/local/bin/npm; ls -la /usr/local/bin/npm /usr/local/lib/node_modules/npm/bin/npm-cli.js", 30000);
    const first = await runCmd("npm_v_raw_cold", "npm -v", 480000);
    if (first.ok) {
      await runCmd("npm_v_raw_warm", "npm -v", 240000);
    }
  } else if (mode === "npm-trace") {
    await runCmd("npm_paths", "readlink -f /usr/local/bin/npm; ls -la /usr/local/bin/npm /usr/local/lib/node_modules/npm/bin/npm-cli.js", 30000);
    await runCmd("write_trace", `printf '%s' '${traceB64}' | base64 -d > /tmp/trace-npm.cjs && wc -c /tmp/trace-npm.cjs`, 30000);
    await runCmd("npm_v_traced", "node /tmp/trace-npm.cjs \"$(readlink -f /usr/local/bin/npm)\"", 420000);
  } else if (mode === "npm-jitless") {
    await runCmd("node_v", "node -v", 60000);
    await runCmd("node_jitless_v", "node --jitless -v", 60000);
    await runCmd("node_jitless_eval", "node --jitless -e \"console.log('JITLESS_EVAL_OK',Date.now())\"", 60000);
    const r1 = await runCmd("npm_v_jitless_cold", "node --jitless \"$(readlink -f /usr/local/bin/npm)\" -v", 420000);
    if (r1.ok) {
      await runCmd("npm_v_jitless_warm", "node --jitless \"$(readlink -f /usr/local/bin/npm)\" -v", 240000);
    }
  } else if (mode === "node-micro") {
    await runCmd("sysinfo", "uname -a; head -n 12 /proc/cpuinfo; head -n 6 /proc/meminfo; ls /usr/local/lib/node_modules/npm/node_modules | wc -l", 30000);
    await runCmd("node_v_1", "node -v", 60000);
    await runCmd("node_v_2", "node -v", 60000);
    await runCmd("node_jitless_v_1", "node --jitless -v", 60000);
    await runCmd("node_empty_1", "node -e \"console.log('EMPTY')\"", 60000);
    await runCmd("node_jitless_empty", "node --jitless -e \"console.log('EMPTY')\"", 60000);
    await runCmd("node_loop", "node -e \"let s=0;for(let i=0;i<100000;i++)s+=i*i;console.log('LOOP',s)\"", 60000);
    await runCmd("node_jitless_loop", "node --jitless -e \"let s=0;for(let i=0;i<100000;i++)s+=i*i;console.log('LOOP',s)\"", 60000);
    await runCmd("write_micro", `printf '%s' '${microB64}' | base64 -d > /tmp/micro.cjs && wc -c /tmp/micro.cjs`, 30000);
    await runCmd("node_micro", "node /tmp/micro.cjs", 120000);
    await runCmd("npm_v_quiet", "npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false node \"$(readlink -f /usr/local/bin/npm)\" --version", 300000);
  }

  // Try graceful shutdown to capture slotStats (installed/released/active)
  const snapBeforeExit = await snapshot();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText("exit");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#stage[data-mode=off],#stage[data-mode=error]", { timeout: 30000 }).catch(() => {});
  log({ mode, label: "shutdown", shutdown, snapBeforeExit, finalSnap: await snapshot() });
} catch (e) {
  log({ mode, label: "fatal", error: e.message.slice(0, 400), snap: await snapshot().catch(() => null) });
  await page.screenshot({ path: `z2-node26-${mode}-failed.png`, timeout: 5000 }).catch(() => {});
} finally {
  await page.screenshot({ path: `z2-node26-${mode}-final.png`, timeout: 5000 }).catch(() => {});
  await page.close();
  await browser.close();
}
