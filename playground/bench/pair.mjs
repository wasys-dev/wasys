// SPDX-License-Identifier: MIT
// Compare command execution after shell readiness. The x86 candidate is
// served by the CI runner, so image and page load times are diagnostics only.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { Readable } from "node:stream";
import registry from "../registry.mjs";
import { serve } from "../server.mjs";
import { appendFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { cpus } from "node:os";
import { stripVTControlCharacters } from "node:util";
const batch = process.argv[2].startsWith("batch-");
const diag = batch || process.argv[2].startsWith("split-");
const key = process.argv[2].replace(/^(split|batch)-/, "");
const tasks = {
  alpine: [
    "alpine:3.24",
    "cat /etc/alpine-release && uname -m",
    /3\.24\.\d+/,
    "awk 'BEGIN{for(i=1;i<=100000;i++)s+=i;printf \"%.0f\\n\",s}'",
    /5000050000/,
  ],
  debian: [
    "debian:13-slim",
    "cat /etc/debian_version && uname -m",
    /13\.\d+/,
    "awk 'BEGIN{for(i=1;i<=100000;i++)s+=i;printf \"%.0f\\n\",s}'",
    /5000050000/,
  ],
  python: [
    "python:3.15-alpine",
    "python3 --version && uname -m",
    /Python 3\.15\.\d+/,
    "python3 -c 'print(sum(i*i for i in range(100000)))'",
    /333328333350000/,
  ],
  ruby: [
    "ruby:4.0-alpine",
    "ruby -v",
    /ruby 4\.0\.\d+/,
    "ruby -e 'p (0...100000).sum{|i|i*i}'",
    /333328333350000/,
  ],
  node: [
    "node:26-alpine",
    "node -v",
    /v26\.\d+\.\d+/,
    "node -e 'let s=0;for(let i=0;i<100000;i++)s+=i*i;console.log(s)'",
    /333328333350000/,
  ],
  postgres: [
    "postgres:17-alpine",
    "postgres --version",
    /PostgreSQL\) 17\.\d+/,
  ],
  redis: [
    "redis:8.0-alpine",
    "redis-server --daemonize yes && (for n in 1 2 3 4 5; do redis-cli ping && exit 0; sleep 1; done; exit 1) && redis-server --version",
    /PONG[\s\S]*Redis server v=8\.0\./,
    "redis-cli ping",
    /PONG/,
  ],
};
const focused = {
  redis: ["redis-server --version", /Redis server v=8\.0\./],
  node: ["node -v", /v26\.\d+\.\d+/],
  python: ["python3 --version", /Python 3\.15\.\d+/],
};
const [image, smoke, test, work, check] =
  diag && focused[key] ? [tasks[key][0], ...focused[key]] : tasks[key];
const browser = await chromium.launch({ channel: "chrome" });
const server = serve(0, async (req, res) => {
  const request = new Request("http://127.0.0.1:" + server.address().port + req.url, {headers:req.headers});
  const response = await registry.fetch(request, {}, {waitUntil() {}});
  res.writeHead(response.status, Object.fromEntries(response.headers));
  Readable.fromWeb(response.body).on("error", err => res.destroy(err)).pipe(res);
});
await once(server, "listening");
console.log(browser.version(), cpus()[0].model, image, smoke, work);
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 950 },
});
const log = (row) => {
  console.log("RESULT", JSON.stringify(row));
  appendFileSync("results.jsonl", JSON.stringify(row) + "\n");
};
const ok = new Set(),
  bad = new Set();
async function run(arm, round) {
  const site = arm ? "unoci" : "wasys",
    page = await ctx.newPage(),
    row = { site, round, image };
  const status = arm ? "#status-text" : "#stage";
  const name = arm ? "#image-input" : "#name";
  const launch = arm ? "#btn-pull" : "#run";
  let shutdown;
  page.on("console", (m) => {
    if (m.text().startsWith("Image shutdown "))
      shutdown = JSON.parse(m.text().slice(15));
  });
  page.on("pageerror", (e) =>
    console.log("PAGE", site, e.message.slice(0, 200)),
  );
  page.on("response", (r) => {
    if (!arm && r.ok() && r.url().includes("/preview/")) row.compiler = r.url();
    if (arm && r.request().method() === "HEAD" && r.url().includes("/v0/"))
      row.digest = r.headers()["x-unoci-digest"];
  });
  // Timestamp public terminal output at the frontend, before xterm renders it.
  await page.addInitScript(
    ({ arm, launch }) => {
      window.serial = "";
      window.events = [];
      window.start = 0;
      window.addEventListener(
        "click",
        (e) => {
          if (e.target.closest(launch)) window.start = performance.now();
        },
        true,
      );
      function record(s) {
        if (!window.start || !s) return;
        window.serial += s.replaceAll("\r", "");
        window.events.push([
          window.serial.length,
          performance.now() - window.start,
        ]);
      }
      if (arm) {
        const native = TextDecoder.prototype.decode;
        TextDecoder.prototype.decode = function (...args) {
          const s = native.apply(this, args);
          if (args[1]?.stream && s.length < 8192) record(s);
          return s;
        };
      } else {
        const Native = Worker;
        window.Worker = class extends Native {
          constructor(...args) {
            super(...args);
            this.addEventListener("message", ({ data }) => {
              if (data.type === "running") window.armed = true;
              if (data.type === "output" && window.armed) record(data.value);
              if (
                data.type === "progress" &&
                data.value.stage === "Booting Linux"
              )
                window.prepared = performance.now() - window.start;
            });
          }
        };
      }
    },
    { arm, launch },
  );
  async function marker(rx, offset = 0, timeout = 150000) {
    await page.waitForFunction(
      ({ rx, offset }) =>
        new RegExp(rx).test(window.serial.slice(offset)) ||
        document.querySelector("#stage[data-mode=error],#status-dot.bad"),
      { rx: rx.source, offset },
      { timeout, polling: 40 },
    );
    const found = await page.evaluate(
      ({ rx, offset }) => {
        const match = window.serial.slice(offset).match(new RegExp(rx));
        if (!match) return null;
        const last = offset + match.index + match[0].length;
        return {
          end: last,
          ms: window.events.find((e) => e[0] >= last)[1],
          match: match[0].slice(-135),
        };
      },
      { rx: rx.source, offset },
    );
    if (!found) throw Error(await page.locator(status).innerText());
    return found;
  }
  async function line(cmd) {
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText(cmd);
    const state = await page.evaluate(() => ({
      offset: window.serial.length,
      ms: performance.now() - window.start,
    }));
    await page.keyboard.press("Enter");
    return state;
  }
  async function cmd(script, rx) {
    const s = await line(script + " && echo END''OK || echo END''BAD");
    const m = await marker(/END(OK|BAD)/, s.offset, 180000);
    const result = await page.evaluate(
      ([i, j]) => window.serial.slice(i, j),
      [s.offset, m.end],
    );
    assert.equal(m.match, "ENDOK", result.slice(-195));
    assert.match(stripVTControlCharacters(result), rx);
    return Math.round(m.ms - s.ms);
  }
  try {
    await page.goto(
      arm
        ? "https://unoci.dev/?image=docker.io/library/" + image
        : "http://127.0.0.1:" + server.address().port + "/run/",
      { waitUntil: "domcontentloaded", timeout: 45000 },
    );
    await page.waitForSelector(".xterm-helper-textarea", {
      state: "attached",
      timeout: 17000,
    });
    await page.fill(name, arm ? "docker.io/library/" + image : image);
    if (!arm) {
      await page
        .locator("details")
        .first()
        .evaluate((e) => (e.open = true));
      await page.fill("#args", '["/bin/sh","-l"]');
    }
    await page.click(launch);
    const sh = await marker(/# (?:\x1b\[[0-9;?]*[a-zA-Z])?/);
    row.shellMs = Math.round(sh.ms);
    row.prepMs = await page.evaluate(() => window.prepared);
    row.status = await page.locator(status).innerText();
    console.log("SHELL", JSON.stringify(row), sh.match);
    row.firstMs = await cmd(smoke, test);
    row.totalMs = Math.round(
      await page.evaluate(() => window.events.at(-1)[1]),
    );
    row.proof = await page.evaluate(() => window.serial.slice(-220));
    console.log("FIRST", JSON.stringify(row));
    await cmd("uname -m", arm ? /aarch64/ : /x86_64/);
    row.arch = arm ? "aarch64" : "x86_64";
    if (batch) {
      row.batch = {};
      for (const body of [":", "( : )", "/bin/true"]) {
        const values = (row.batch[body] = []);
        for (let r = 0; r < 3; r++) {
          const start = await line(
            "echo START''NOW; for i in 1 2 3 4 5 6 7 8 9 10; do " +
              body +
              " || { echo STOP''NOW0:1; break; }; done; echo STOP''NOW$i:$?",
          );
          const a = await marker(/STARTNOW/, start.offset);
          const b = await marker(/STOPNOW[0-9]+:[0-9]+/, a.end);
          assert.equal(b.match, "STOPNOW10:0");
          values.push([Math.round(a.ms - start.ms), Math.round(b.ms - a.ms)]);
        }
        console.log("BATCH", site, body, values);
      }
    } else if (diag) {
      row.split = {};
      const scripts =
        key === "alpine" || key === "debian"
          ? [
              ":",
              "( : )",
              "/bin/true",
              "/bin/cat /dev/null",
              "/bin/true && /bin/true",
            ]
          : [smoke];
      for (const script of scripts) {
        const times = (row.split[script] = []);
        for (let i = 0; i < (scripts.length > 1 ? 5 : 2); i++)
          times.push(await cmd(script, scripts.length > 1 ? /ENDOK/ : test));
        console.log("SPLIT", site, script, times);
      }
      if (key === "python") {
        const off = await page.evaluate(() => window.serial.length);
        row.processMs = await cmd(
          "python3 -S -c 'import time; [(t:=time.perf_counter_ns(),s:=sum(i*i for i in range(100000)),print(s,time.perf_counter_ns()-t,flush=True)) for j in range(6)]'",
          /333328333350000/,
        );
        row.loopNs = await page.evaluate(
          (off) =>
            Array.from(
              window.serial.slice(off).matchAll(/333328333350000 (\d+)/g),
              (m) => Number(m[1]),
            ),
          off,
        );
        assert.equal(row.loopNs.length, 6);
      }
    } else {
      row.repeatMs = [];
      for (let i = 0; i < (round === 1 ? 3 : 1); i++)
        row.repeatMs.push(
          await cmd(
            key === "redis" ? "redis-server --version" : smoke,
            key === "redis" ? /Redis server v=8\.0\./ : test,
          ),
        );
      if (work && round === 1) {
        row.workMs = [];
        for (let i = 0; i < 3; i++) {
          row.workMs.push(await cmd(work, check));
          console.log("WORK", site, image, i, row.workMs[i]);
        }
      }
      if (key === "redis") await cmd("redis-cli shutdown nosave", /ENDOK/);
    }
    if (arm) {
      row.read = await page.locator("#range-meta").innerText();
      await line("exit");
      row.closed = "PTY exit requested, browser page closed";
    } else {
      await line("exit");
      await page.waitForSelector(
        "#stage[data-mode=off],#stage[data-mode=error]",
        { timeout: 65000 },
      );
      assert.equal(await page.locator(status).innerText(), "Exited 0");
      assert.ok(
        shutdown?.compilerClosed &&
          shutdown.installed > 0 &&
          !shutdown.active &&
          shutdown.installed === shutdown.released,
      );
      Object.assign(row, {
        digest: shutdown.id,
        cache: shutdown.cache,
        received: shutdown.received,
        read: shutdown.read,
        slots: shutdown.installed,
        reuse: shutdown.reuse,
        closed: true,
      });
    }
    ok.add(site + round);
  } catch (e) {
    row.error = e.message.slice(0, 280);
    row.problem = await page
      .evaluate(() =>
        window.serial
          ?.match(
            /.*(?:\[BUG\]|Segmentation fault|Fatal|Abort|not supported|kernel panic|ERROR|illegal instruction|error:).{0,160}/i,
          )?.[0]
          ?.slice(-245),
      )
      .catch(() => null);
    row.tail = await page
      .evaluate(() => [
        document.querySelector("#status-text,#stage")?.textContent,
        window.serial?.slice(-340),
      ])
      .catch(() => []);
    await page
      .screenshot({ path: site + "-failed.png", timeout: 3500 })
      .catch(() => {});
    bad.add(site);
  } finally {
    await page.close();
    log(row);
  }
}
try {
  for (const round of diag ? [1] : [1, 2])
    for (const arm of round === 1 ? [true, false] : [false, true]) {
      if (!bad.has(arm ? "unoci" : "wasys")) await run(arm, round);
    }
} finally {
  await browser.close();
  server.close();
}
assert.equal(ok.size, diag ? 2 : 4);
