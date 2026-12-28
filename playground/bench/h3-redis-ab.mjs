// SPDX-License-Identifier: MIT
// H3 W489 clean A/B: stock 0.1.0 vs disposable wafex #144 candidate on redis:8.0-alpine.
import { chromium } from "playwright-core";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const CANDIDATE_PATH = process.env.CANDIDATE_COMPILER || "/tmp/candidate-compiler.wasm";
const STOCK_SHA = "09ae9acda3fec91e190d33751b8595dc8f7b4f05e0eeec035a3ffea75c559d45";
const CAND_SHA = "ea2d046439bea1b9adf45274d1d4c3452e3b9c59b20a3e7e61cfdd69aceb2dc2";

const candidateBytes = readFileSync(CANDIDATE_PATH);
const actualCandSha = createHash("sha256").update(candidateBytes).digest("hex");
if (actualCandSha !== CAND_SHA) {
  throw new Error(`Candidate compiler.wasm sha256 mismatch: ${actualCandSha} !== ${CAND_SHA}`);
}
console.log("[INIT] verified candidate compiler.wasm sha256=" + actualCandSha + " bytes=" + candidateBytes.length);

const ORIG_CMD = "redis-server --daemonize yes && sleep 0.2 && redis-cli ping && redis-server --version";
const ARMS = [
  {
    name: "A_stock_0_1_0",
    useCandidate: false,
    cmd: ORIG_CMD,
    timeoutMs: 60000,
  },
  {
    name: "B_wafex144_orig",
    useCandidate: true,
    cmd: ORIG_CMD,
    timeoutMs: 60000,
  },
  {
    name: "C_wafex144_lo_up_diag",
    useCandidate: true,
    cmd: "ip addr 2>&1; ip link set lo up 2>&1; echo LO_RC=$?; ip addr 2>&1; redis-server --daemonize yes --save '' --appendonly no --loglevel notice --logfile /tmp/r.log && sleep 0.5 && redis-cli ping && redis-server --version; echo REDIS_RC=$?; echo '===LOG==='; cat /tmp/r.log 2>&1; echo '===SHUT==='; redis-cli shutdown nosave 2>&1; echo SHUT_RC=$?",
    timeoutMs: 60000,
  },
];

const browser = await chromium.launch({ channel: "chrome" });

async function runArm(arm) {
  console.log(`\n========== ARM: ${arm.name} (candidate=${arm.useCandidate}) ==========`);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await ctx.newPage();
  const snapFails = [];
  const klogs = [];
  const errors = [];
  let swappedWasm = 0;
  let swappedBackend = 0;

  if (arm.useCandidate) {
    await ctx.route("**/v0.1.0/x86_64/wafex/compiler.wasm", async (route) => {
      swappedWasm++;
      console.log("[ROUTE] serving candidate compiler.wasm sha256=" + CAND_SHA);
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "application/wasm",
          "cache-control": "no-store",
          "cross-origin-embedder-policy": "require-corp",
          "cross-origin-opener-policy": "same-origin",
          "cross-origin-resource-policy": "same-origin",
        },
        body: candidateBytes,
      });
    });
    await ctx.route("**/wasys-backend.js", async (route) => {
      const res = await route.fetch();
      const text = await res.text();
      const hits = text.split(STOCK_SHA).length - 1;
      if (hits !== 1) throw new Error(`Expected 1 stock SHA in wasys-backend.js, got ${hits}`);
      swappedBackend++;
      const headers = { ...res.headers() };
      delete headers["content-length"];
      delete headers["content-encoding"];
      headers["cache-control"] = "no-store";
      console.log("[ROUTE] patched wasys-backend.js pin stock->candidate");
      await route.fulfill({ status: res.status(), headers, body: text.replace(STOCK_SHA, CAND_SHA) });
    });
  }

  await ctx.route("**/snapshot-compiler.mjs", async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(
      "assert.equal(status,0);",
      `if (status !== 0) {
         const hex = (u) => Array.from(u, b => b.toString(16).padStart(2,'0')).join('');
         console.error('H3SNAP_FAIL ' + JSON.stringify({
           status, pc: address.toString(16), limit, count,
           inputLen: input.length, remaining,
           wantMultiblock, wantTailChain, wantBranchPage,
           markersLen: markers.length, opsCount: operations.size,
           headHex: hex(input.slice(0, 96)),
         }));
       }
       assert.equal(status,0);`,
    );
    const headers = { ...res.headers() };
    delete headers["content-length"];
    delete headers["content-encoding"];
    headers["cache-control"] = "no-store";
    await route.fulfill({ status: res.status(), headers, body });
  });

  await ctx.route("**/run/worker.mjs", async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace("log: () => {},", "log: (m) => send('klog', String(m)),");
    body = body.replace(
      "const { code } = await vm.exited;",
      `const exitObj = await vm.exited;
       const { code } = exitObj;
       send('diag_exit', { exitObj, compilerClosedClean: vm.compilerClosedClean, slotStats: vm.slotStats, ready });`,
    );
    body = body.replace(
      "await vm.close();",
      `await vm.close();
       send('diag_closed', { compilerClosedClean: vm.compilerClosedClean, slotStats: vm.slotStats, ready, hasPowerDown: serial.replaceAll('\\r','').includes('reboot: Power down') });`,
    );
    const headers = { ...res.headers() };
    delete headers["content-length"];
    delete headers["content-encoding"];
    headers["cache-control"] = "no-store";
    await route.fulfill({ status: res.status(), headers, body });
  });

  await page.addInitScript(() => {
    window.serial = "";
    window.diag = {};
    const Native = Worker;
    window.Worker = class extends Native {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", ({ data }) => {
          if (data.type === "running") {
            window.armed = true;
            console.info("H3DIAG_RUNNING");
          }
          if (data.type === "output" && window.armed) {
            window.serial += data.value.replaceAll("\r", "");
          }
          if (data.type === "klog") console.info("H3KLOG " + data.value);
          if (["diag_exit", "diag_closed", "error", "done"].includes(data.type)) {
            window.diag[data.type] = data.value;
            console.info("H3DIAG_" + data.type.toUpperCase() + " " + JSON.stringify(data.value));
          }
        });
      }
    };
  });

  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("H3SNAP_FAIL ")) {
      snapFails.push(t.slice(12));
      console.log("[SNAP_FAIL]", t.slice(12));
    } else if (t.startsWith("H3KLOG ")) {
      klogs.push(t.slice(7));
      console.log("[KLOG]", t.slice(7));
    } else if (t.startsWith("H3DIAG_")) {
      console.log("[DIAG]", t);
    } else if (m.type() === "error") {
      errors.push(t);
      console.log("[ERR]", t.trim());
    }
  });
  page.on("pageerror", (e) => {
    errors.push("[pageerror] " + e.message);
    console.log("[PAGEERR]", e.message);
  });

  const t0 = Date.now();
  let summary = { name: arm.name, useCandidate: arm.useCandidate };
  try {
    await page.goto("https://playground.wasys.dev/run/", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForSelector(".xterm-helper-textarea", { state: "attached", timeout: 20000 });
    await page.fill("#name", "redis:8.0-alpine");
    await page.locator("details").first().evaluate((e) => (e.open = true));
    await page.fill("#args", '["/bin/sh","-l"]');
    await page.click("#run");

    await page.waitForFunction(
      () => window.armed && /# (?:\x1b\[[0-9;?]*[a-zA-Z])?/.test(window.serial),
      {},
      { timeout: 120000, polling: 50 },
    );
    const shellMs = Date.now() - t0;
    console.log(`[SHELL READY] ${shellMs}ms swappedWasm=${swappedWasm} swappedBackend=${swappedBackend}`);

    const offset = await page.evaluate(() => window.serial.length);
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText(arm.cmd + "; echo H3_END_$?");
    await page.keyboard.press("Enter");

    const deadline = Date.now() + arm.timeoutMs;
    let cmdOutcome = "timeout";
    while (Date.now() < deadline) {
      const st = await page.evaluate((off) => {
        const s = window.serial.slice(off);
        return {
          hasEnd: /H3_END_\d+/.test(s),
          hasExit: !!window.diag.diag_exit || !!window.diag.error || !!window.diag.done,
        };
      }, offset);
      if (st.hasEnd) {
        cmdOutcome = "marker";
        break;
      }
      if (st.hasExit) {
        cmdOutcome = "vm_exit";
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    const serialAfterCmd = await page.evaluate((off) => window.serial.slice(off), offset);
    const endMatch = serialAfterCmd.match(/H3_END_(\d+)/);
    const hasPong = /\bPONG\b/.test(serialAfterCmd);
    const hasRedisVer = /Redis server v=8\.0\./.test(serialAfterCmd);

    let cleanShutdown = false;
    if (cmdOutcome === "marker") {
      // Request clean shutdown via `exit`
      await page.locator(".xterm-helper-textarea").focus();
      await page.keyboard.insertText("exit");
      await page.keyboard.press("Enter");
      const sDeadline = Date.now() + 45000;
      while (Date.now() < sDeadline) {
        const done = await page.evaluate(() => !!window.diag.done || !!window.diag.error);
        if (done) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    } else {
      await new Promise((r) => setTimeout(r, 500));
    }

    const diag = await page.evaluate(() => window.diag);
    cleanShutdown = Boolean(
      diag.done &&
        diag.diag_closed?.compilerClosedClean &&
        diag.diag_closed?.hasPowerDown &&
        diag.diag_closed?.slotStats?.active === 0 &&
        diag.diag_closed?.slotStats?.installed > 0 &&
        diag.diag_closed?.slotStats?.installed === diag.diag_closed?.slotStats?.released &&
        diag.diag_exit?.exitObj?.code === 0,
    );

    summary = {
      ...summary,
      shellMs,
      swappedWasm,
      swappedBackend,
      cmdOutcome,
      cmdRc: endMatch ? Number(endMatch[1]) : null,
      hasPong,
      hasRedisVer,
      cleanShutdown,
      exitObj: diag.diag_exit?.exitObj ?? null,
      closed: diag.diag_closed ?? null,
      error: diag.error ?? null,
      snapFails,
      serialAfterCmd,
      errors,
    };
    console.log("[SUMMARY]", JSON.stringify({
      name: summary.name,
      swappedWasm,
      swappedBackend,
      cmdOutcome,
      cmdRc: summary.cmdRc,
      hasPong,
      hasRedisVer,
      cleanShutdown,
      exitCode: summary.exitObj?.code ?? null,
      exitReason: summary.exitObj?.reason ?? null,
      error: summary.error,
      slotStats: summary.closed?.slotStats ?? null,
      hasPowerDown: summary.closed?.hasPowerDown ?? null,
      compilerClosedClean: summary.closed?.compilerClosedClean ?? null,
    }));
    console.log("[SERIAL AFTER CMD]\n" + serialAfterCmd);
    writeFileSync(`h3-ab-${arm.name}.json`, JSON.stringify(summary, null, 2));
  } catch (e) {
    console.log("[ARM EXCEPTION]", e.message);
    summary.exception = e.message;
    writeFileSync(`h3-ab-${arm.name}.json`, JSON.stringify(summary, null, 2));
  } finally {
    await page.close();
    await ctx.close();
  }
  return summary;
}

const results = [];
try {
  for (const arm of ARMS) {
    results.push(await runArm(arm));
  }
} finally {
  await browser.close();
}
writeFileSync("h3-ab-summary.json", JSON.stringify(results, null, 2));
console.log("\n========== FINAL A/B TABLE ==========");
for (const r of results) {
  console.log(JSON.stringify({
    name: r.name,
    candidate: r.useCandidate,
    cmdOutcome: r.cmdOutcome,
    cmdRc: r.cmdRc,
    hasPong: r.hasPong,
    hasRedisVer: r.hasRedisVer,
    cleanShutdown: r.cleanShutdown,
    exitCode: r.exitObj?.code ?? null,
    exitReason: r.exitObj?.reason ?? null,
    error: r.error ?? r.exception ?? null,
  }));
}
