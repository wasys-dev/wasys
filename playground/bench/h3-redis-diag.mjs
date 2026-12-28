// SPDX-License-Identifier: MIT
// Temporary H3 W489 diagnostic runner for redis:8.0-alpine on playground.wasys.dev/run/.
import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";

const mode = process.argv[2] || "all";
const browser = await chromium.launch({ channel: "chrome" });

const PROBES = {
  repro_intercept: {
    cmd: "ip addr 2>&1 || ifconfig -a 2>&1; redis-server --daemonize yes && sleep 0.2 && redis-cli ping && redis-server --version",
    timeoutMs: 45000,
  },
  daemon_wait5: {
    cmd: "ip addr 2>&1 || ifconfig -a 2>&1; redis-server --daemonize yes --save '' --appendonly no --loglevel verbose --logfile /tmp/r.log; echo D=$?; sleep 4; echo '===LOG==='; cat /tmp/r.log; echo '===PS==='; ps w; echo '===PING==='; redis-cli ping; echo P=$?; redis-cli shutdown nosave",
    timeoutMs: 45000,
  },
};

const selected = mode === "all" ? Object.keys(PROBES) : [mode];

async function runProbe(name) {
  const { cmd, timeoutMs } = PROBES[name];
  console.log(`\n========== PROBE: ${name} ==========`);
  const probeCtx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await probeCtx.newPage();
  const klogs = [];
  const werrors = [];
  const workerMsgs = [];

  await probeCtx.route("**/snapshot-compiler.mjs", async (route) => {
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
           headHex: hex(input.slice(0, 128)),
         }));
       }
       assert.equal(status,0);`,
    );
    body = body.replace(
      "compiler.stageBranchPage(pageBase, new Uint8Array(mem.buffer, offset(pagePtr), Number(pageLen)).slice());",
      `const _p2 = new Uint8Array(mem.buffer, offset(pagePtr), Number(pageLen)).slice();
       globalThis.__h3_last_p2 = { base: pageBase.toString(16), len: _p2.length };
       compiler.stageBranchPage(pageBase, _p2);`,
    );
    body = body.replace(
      "return compile(mem, pc, ptr, length, countPtr, output, capacity, limit, true);",
      `try { return compile(mem, pc, ptr, length, countPtr, output, capacity, limit, true); }
       catch (e) { console.error('H3SNAP_2P ' + JSON.stringify({ pc: pc.toString(16), limit: offset(limit), len: offset(length), p2: globalThis.__h3_last_p2 })); throw e; }`,
    );
    const headers = { ...res.headers() };
    delete headers["content-length"];
    delete headers["content-encoding"];
    console.log("[ROUTE] patched snapshot-compiler.mjs patchCheck=" + body.includes("H3SNAP_FAIL"));
    await route.fulfill({ status: res.status(), headers, body });
  });

  await probeCtx.route("**/run/worker.mjs", async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = `self.addEventListener('error', e => postMessage({ type: 'klog', value: 'WORKER_ERR ' + (e.message || e) }));
self.addEventListener('unhandledrejection', e => postMessage({ type: 'klog', value: 'WORKER_REJ ' + (e.reason?.stack || e.reason || e) }));
` + body;
    body = body.replace(
      "log: () => {},",
      `log: (m) => send('klog', String(m)),`,
    );
    body = body.replace(
      "const { code } = await vm.exited;",
      `send('klog', 'PATCH_ACTIVE=1');
       const exitObj = await vm.exited;
       const { code } = exitObj;
       send('diag_exit', { exitObj, compilerClosedClean: vm.compilerClosedClean, slotStats: vm.slotStats, ready, serialTail: serial.slice(-2000) });`,
    );
    body = body.replace(
      "await vm.close();",
      `await vm.close();
       send('diag_closed', { compilerClosedClean: vm.compilerClosedClean, slotStats: vm.slotStats, ready, serialTail: serial.slice(-2000), hasPowerDown: serial.replaceAll('\\r','').includes('reboot: Power down') });`,
    );
    const headers = { ...res.headers() };
    delete headers["content-length"];
    delete headers["content-encoding"];
    console.log("[ROUTE] patched worker.mjs len=" + body.length + " patchCheck=" + body.includes("PATCH_ACTIVE=1"));
    await route.fulfill({ status: res.status(), headers, body });
  });

  await page.addInitScript(() => {
    window.serial = "";
    window.klogs = [];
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
          if (data.type === "output") {
            if (window.armed) window.serial += data.value.replaceAll("\r", "");
            else window.bootLog = ((window.bootLog || "") + data.value).slice(-4000);
          }
          if (data.type === "klog") {
            window.klogs.push(data.value);
            if (window.klogs.length <= 200) console.info("H3KLOG " + data.value);
          }
          if (data.type === "diag_exit" || data.type === "diag_closed" || data.type === "error" || data.type === "done") {
            window.diag[data.type] = data.value;
            console.info("H3DIAG_" + data.type.toUpperCase() + " " + JSON.stringify(data.value));
          }
        });
      }
    };
  });

  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("H3KLOG ")) {
      klogs.push(t.slice(7));
      console.log("[KLOG]", t.slice(7));
    } else if (t.startsWith("H3DIAG_")) {
      workerMsgs.push(t);
      console.log("[DIAG]", t);
    } else if (m.type() === "error" || m.type() === "warning") {
      werrors.push(`[${m.type()}] ${t}`);
      console.log(`[CONSOLE:${m.type()}]`, t);
    }
  });
  page.on("pageerror", (e) => {
    werrors.push("[pageerror] " + e.message);
    console.log("[PAGEERROR]", e.message);
  });

  try {
    await page.goto("https://playground.wasys.dev/run/", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    await page.waitForSelector(".xterm-helper-textarea", {
      state: "attached",
      timeout: 20000,
    });
    await page.fill("#name", "redis:8.0-alpine");
    await page
      .locator("details")
      .first()
      .evaluate((e) => (e.open = true));
    await page.fill("#args", '["/bin/sh","-l"]');
    await page.click("#run");

    await page.waitForFunction(
      () =>
        window.armed &&
        /# (?:\x1b\[[0-9;?]*[a-zA-Z])?/.test(window.serial),
      {},
      { timeout: 120000, polling: 50 },
    );
    console.log("[SHELL READY]");

    const offset = await page.evaluate(() => window.serial.length);
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText(cmd + "; echo H3_END_$?");
    await page.keyboard.press("Enter");

    const deadline = Date.now() + timeoutMs;
    let doneReason = "timeout";
    while (Date.now() < deadline) {
      const state = await page.evaluate((off) => {
        const s = window.serial.slice(off);
        return {
          hasEnd: /H3_END_\d+/.test(s),
          hasErr: !!window.diag.error || !!window.diag.diag_exit,
          hasDone: !!window.diag.done,
          len: s.length,
        };
      }, offset);
      if (state.hasEnd) {
        doneReason = "marker";
        break;
      }
      if (state.hasErr || state.hasDone) {
        doneReason = "vm_exit";
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    // Give a brief moment for diag_closed/error messages to flush
    await new Promise((r) => setTimeout(r, 500));

    const snap = await page.evaluate((off) => ({
      bootLogTail: (window.bootLog || "").slice(-1500),
      serialAfterCmd: window.serial.slice(off),
      diag: window.diag,
      klogCount: window.klogs.length,
      klogsTail: window.klogs.slice(-60),
    }), offset);

    console.log(`[DONE REASON] ${doneReason}`);
    console.log("[SERIAL AFTER CMD]\n" + snap.serialAfterCmd);
    console.log("[DIAG SNAP]", JSON.stringify(snap.diag, null, 2));
    console.log("[KLOG COUNT]", snap.klogCount);
    if (snap.klogsTail.length > 0) {
      console.log("[KLOG TAIL]\n" + snap.klogsTail.join("\n"));
    }
    if (werrors.length > 0) {
      console.log("[ERRORS]\n" + werrors.join("\n"));
    }

    writeFileSync(
      `h3-diag-${name}.json`,
      JSON.stringify({ name, doneReason, snap, klogs, werrors, workerMsgs }, null, 2),
    );
  } catch (e) {
    console.log("[PROBE EXCEPTION]", e.message);
  } finally {
    await page.close();
    await probeCtx.close();
  }
}

try {
  for (const name of selected) {
    await runProbe(name);
  }
} finally {
  await browser.close();
}
