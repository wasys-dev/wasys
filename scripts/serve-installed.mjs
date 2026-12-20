#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { createReadStream } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import http from "node:http";
import path from "node:path";

const [installDir, portArg = "8080", ...extra] = process.argv.slice(2);
if (!installDir || extra.length || !/^\d+$/.test(portArg) || Number(portArg) > 65535) {
  console.error("Usage: serve-installed.mjs INSTALL_DIR [PORT]");
  process.exit(2);
}
const names = ["wasys", "@wasys-dev/core", "@wasys-dev/unkernel", "@wasys-dev/bytes",
  "@wasys-dev/kernel", "@wasys-dev/kernel-assets", "@wasys-dev/base-assets"];
const types = { ".js": "text/javascript", ".mjs": "text/javascript",
  ".wasm": "application/wasm", ".cpio": "application/octet-stream", ".json": "application/json" };
const files = new Map();
const imports = Object.create(null);

// Select browser exports recursively, including nested default conditions.
function browserTarget(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const key of ["browser", "import", "default"]) {
    const target = browserTarget(value[key]);
    if (target) return target;
  }
}
async function collect(root, short, dir = "dist") {
  const entries = await readdir(path.join(root, dir), { withFileTypes: true });
  for (const entry of entries) {
    const rel = dir + "/" + entry.name;
    if (entry.isDirectory()) await collect(root, short, rel);
    else if (entry.isFile() && types[path.extname(rel)] &&
      !rel.endsWith(".d.ts") && !rel.endsWith(".d.mts") &&
      (path.extname(rel) !== ".json" || entry.name === "manifest.json")) {
      const url = "/pkg/" + short + "/" + rel.split("/").map(encodeURIComponent).join("/");
      files.set(url, { file: path.join(root, rel), rel, short, type: types[path.extname(rel)] });
    }
  }
}
const modules = await realpath(path.resolve(installDir, "node_modules"));
for (const name of names) {
  const root = path.join(modules, name);
  if (await realpath(root) !== root) throw new Error("Package must be installed locally: " + name);
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (pkg.name !== name) throw new Error("Unexpected package: " + name);
  const short = name.split("/").at(-1);
  await collect(root, short);
  for (const [key, value] of Object.entries(pkg.exports ?? {})) {
    const target = browserTarget(value);
    if (!key.startsWith(".") || !target?.startsWith("./dist/")) continue;
    for (const [url, file] of files) {
      if (file.short !== short) continue;
      const relative = "./" + file.rel;
      let subpath = key;
      if (target.includes("*") && key.includes("*")) {
        const [prefix, suffix] = target.split("*");
        if (!relative.startsWith(prefix) || !relative.endsWith(suffix)) continue;
        subpath = key.replace("*", relative.slice(prefix.length, suffix ? -suffix.length : undefined));
      } else if (relative !== target) continue;
      imports[name + subpath.slice(1)] = url;
    }
  }
}
for (const spec of ["wasys/web", "wasys/unkernel", "@wasys-dev/kernel/code-arena",
  "@wasys-dev/kernel-assets/dist/vmlinux.wasm", "@wasys-dev/base-assets/x86_64.cpio",
  "@wasys-dev/base-assets/arm64.cpio"]) {
  if (!imports[spec]) throw new Error("Missing browser export: " + spec);
}

function installedApp() {
  async function main() {
    const { createKernel } = await import("wasys/web");
    const el = id => document.getElementById(id);
    let vm, busy = false;
    const decoder = new TextDecoder();
    function log(value) { el("output").textContent += value + "\n"; }
    function controls() {
      el("start").disabled = busy || !!vm;
      el("arch").disabled = busy || !!vm;
      for (const id of ["echo", "uname", "stop", "message"]) el(id).disabled = busy || !vm;
    }
    async function run(action) {
      if (busy) return;
      busy = true; controls();
      try { await action(); } catch (error) { log(String(error)); }
      finally { busy = false; controls(); }
    }
    async function exec(file, args) {
      const result = await vm.exec(file, args, { signal: AbortSignal.timeout(25000) });
      log(JSON.stringify(result));
    }
    el("start").onclick = () => run(async () => {
      vm = await createKernel({ arch: el("arch").value, onOutput(bytes) {
        el("output").textContent += decoder.decode(bytes, { stream: true });
      } });
      log("Kernel started");
    });
    el("echo").onclick = () => run(() => exec("/bin/echo", [el("message").value]));
    el("uname").onclick = () => run(() => exec("/bin/uname", ["-m"]));
    el("stop").onclick = () => run(async () => {
      const current = vm;
      try { log(JSON.stringify(await current.stop())); log(JSON.stringify(await current.exited)); }
      finally { vm = undefined; }
    });
    window.addEventListener("pagehide", () => { if (vm) void vm.stop(); });
    controls();
  }
  void main().catch(error => { document.getElementById("output").textContent = String(error); });
}
const app = "(" + installedApp.toString() + ")();";
const mapJson = JSON.stringify({ imports }).replaceAll("<", "\\u003c");
const nonce = randomBytes(18).toString("base64");
const html = '<!doctype html><html lang="en"><meta charset="utf-8"><title>wasys installed</title>' +
  '<script type="importmap" nonce="' + nonce + '">' + mapJson + '</script>' +
  '<body><h1>wasys installed</h1><label>Architecture <select id="arch" disabled>' +
  '<option>x86_64</option><option>arm64</option></select></label> ' +
  '<button id="start" disabled>Start</button> <label>Message <input id="message" disabled value="Hello"></label> ' +
  '<button id="echo" disabled>Echo</button> <button id="uname" disabled>Uname</button> ' +
  '<button id="stop" disabled>Stop</button><pre id="output"></pre><script type="module" src="/app.mjs"></script></body></html>';
// Document import maps do not apply to module workers. Rewrite only mapped
// literal module specifiers in served JavaScript; relative imports stay relative.
function rewrite(source) {
  return source.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])([^"'\\\n]+)\2/g,
    (all, prefix, quote, spec) => imports[spec] ? prefix + quote + imports[spec] + quote : all);
}
const server = http.createServer(async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self' 'nonce-" +
    nonce + "' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  const port = server.address().port;
  if (req.headers.host !== "127.0.0.1:" + port && !(port === 80 && req.headers.host === "127.0.0.1")) {
    res.writeHead(403).end(); return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405).end(); return; }
  function send(type, body) {
    res.writeHead(200, { "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
    res.end(req.method === "HEAD" ? undefined : body);
  }
  try {
    if (req.url === "/favicon.ico") return res.writeHead(204).end();
    if (req.url === "/") return send("text/html; charset=utf-8", html);
    if (req.url === "/app.mjs") return send("text/javascript", app);
    if (req.url === "/import-map.json") return send("application/json", mapJson);
    const item = files.get(req.url);
    if (!item) { res.writeHead(404).end(); return; }
    if (item.type === "text/javascript") return send(item.type, rewrite(await readFile(item.file, "utf8")));
    const size = (await stat(item.file)).size;
    res.writeHead(200, { "Content-Type": item.type, "Content-Length": size });
    if (req.method === "HEAD") res.end();
    else createReadStream(item.file).on("error", () => res.destroy()).pipe(res);
  } catch {
    if (res.headersSent) res.destroy();
    else res.writeHead(500).end();
  }
});
server.listen(Number(portArg), "127.0.0.1", () => {
  console.log("Serving http://127.0.0.1:" + server.address().port + "/");
});
