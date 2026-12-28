// SPDX-License-Identifier: MIT
// Lightweight runtime profiler injected via initrd for Z2 W525 (node:26-alpine npm -v crawl).
'use strict';
const Module = require('module');
const v8 = require('v8');
const fs = require('fs');
const cp = require('child_process');

const t0 = Date.now();
const el = () => Math.round(Date.now() - t0);
let loads = 0;
let lastMod = '<init>';
const stack = [];
let lastEnterLog = t0;
const slowMods = [];

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  loads++;
  const n = loads;
  const req = String(request);
  const s = Date.now();
  lastMod = req;
  stack.push(req);
  if (n <= 5 || n % 25 === 0 || s - lastEnterLog >= 3000) {
    lastEnterLog = s;
    const cs = v8.getHeapCodeStatistics();
    const codeMiB = (cs.code_and_metadata_size / 1048576).toFixed(2);
    console.log(`[MOD_ENTER n=${n} t=${el()}ms depth=${stack.length} code=${codeMiB}MiB] ${req}`);
  }
  try {
    const r = origLoad.apply(this, arguments);
    const dt = Date.now() - s;
    if (dt >= 1000) {
      lastEnterLog = Date.now();
      slowMods.push({ n, dt, req });
      console.log(`[MOD_SLOW n=${n} t=${el()}ms dt=${dt}ms depth=${stack.length}] ${req}`);
    }
    return r;
  } finally {
    stack.pop();
  }
};

for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const orig = cp[fn];
  if (typeof orig !== 'function') continue;
  cp[fn] = function (...args) {
    const s = Date.now();
    console.log(`[CP_${fn} t=${el()}ms] ${String(args[0])} ${JSON.stringify(Array.isArray(args[1]) ? args[1] : '').slice(0, 120)}`);
    const r = orig.apply(this, args);
    if (fn.endsWith('Sync')) {
      console.log(`[CP_${fn}_DONE t=${el()}ms dt=${Date.now() - s}ms]`);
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
        console.log(`[FS_SLOW ${fn} t=${el()}ms dt=${dt}ms] ${String(args[0]).slice(0, 160)}`);
      }
    }
  };
}

const emitHb = (tag) => {
  const mu = process.memoryUsage();
  const cu = process.cpuUsage();
  const cs = v8.getHeapCodeStatistics();
  const inFlight = stack.slice(-3).join(' > ') || '<idle>';
  console.log(
    `[HB_${tag} t_s=${(el() / 1000).toFixed(1)} mods=${loads} cpu_u_ms=${Math.round(cu.user / 1000)} cpu_s_ms=${Math.round(cu.system / 1000)} ` +
    `rss_mib=${(mu.rss / 1048576).toFixed(1)} heap_mib=${(mu.heapUsed / 1048576).toFixed(1)} v8_code_mib=${(cs.code_and_metadata_size / 1048576).toFixed(2)} ` +
    `last=${lastMod} in_flight=${inFlight}]`
  );
};

const hb = setInterval(() => emitHb('TICK'), 5000);
hb.unref();

process.on('exit', (code) => {
  emitHb('EXIT');
  slowMods.sort((a, b) => b.dt - a.dt);
  console.log(`[TOP_SLOW] ${JSON.stringify(slowMods.slice(0, 12))}`);
  console.log(`[TRACE_DONE code=${code} t=${el()}ms mods=${loads}]`);
});

console.log(`[TRACE_ARMED pid=${process.pid} argv=${JSON.stringify(process.argv)}]`);
