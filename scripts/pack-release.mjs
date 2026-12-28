#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Stage existing runtime builds and pack into a new directory. No publishing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageBaseAssets } from "./base-assets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The default is the vmlinux.wasm built by linux-wasm-builder 61fd3c6.
// Keep this in sync with packages/core/src/assets.ts. Alternate builds require
// an explicitly supplied trusted digest; never infer trust from the input file.
const defaultLinuxRevision = "3bd582f3114a8c52766f471842da463a42a19028";
const defaultKernelSha256 = "3b6d422e2aa917d2283855ab4132d532773d1d31d22004650078700d326d2f02";
const distro = path.resolve(root, "../linux-wasm-builder/sources/distro");
const unkernel = path.resolve(root, "../unkernel");
const args = process.argv.slice(2);
const flags = new Map();
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (key === "--sdk-only" || key === "--base-only") flags.set(key, true);
  else if (["--out", "--kernel-wasm", "--kernel-sha256", "--kernel-runtime", "--linux-source-url", "--linux-revision", "--linux-license",
    "--base-x86_64", "--base-arm64", "--base-provenance", "--base-licenses"].includes(key) && args[i + 1] && !args[i + 1].startsWith("--")) flags.set(key, args[++i]);
  else throw new Error(`Unknown or incomplete argument: ${key}`);
}
const baseFlags = ["--base-x86_64", "--base-arm64", "--base-provenance", "--base-licenses"];
const includeBase = flags.has("--base-only") || baseFlags.some(k => flags.has(k));
if (flags.has("--base-only") && flags.has("--sdk-only")) throw new Error("Choose one of --base-only and --sdk-only");
if (includeBase && baseFlags.some(k => !flags.has(k))) {
  throw new Error("Base assets require --base-x86_64 FILE --base-arm64 FILE --base-provenance JSON --base-licenses DIR");
}
if (!flags.has("--out") || (!flags.has("--sdk-only") && !flags.has("--base-only") &&
  ["--kernel-wasm", "--kernel-runtime", "--linux-source-url", "--linux-revision", "--linux-license"].some(k => !flags.has(k)))) {
  throw new Error("Usage: pack-release.mjs --out NEW_DIR [--sdk-only | --base-only | --kernel-wasm FILE --kernel-runtime DIR --linux-source-url URL --linux-revision REV --linux-license FILE [--kernel-sha256 TRUSTED_HEX]] [--base-x86_64 FILE --base-arm64 FILE --base-provenance JSON --base-licenses DIR]");
}
const out = path.resolve(flags.get("--out"));
const sdkOnly = flags.has("--sdk-only");
const baseOnly = flags.has("--base-only");
if ((sdkOnly || baseOnly) && flags.has("--kernel-sha256")) throw new Error("--kernel-sha256 requires a kernel release");
const kernelSha256 = String(flags.get("--kernel-sha256") ?? defaultKernelSha256).toLowerCase();
if (!sdkOnly && !baseOnly) {
  const url = new URL(flags.get("--linux-source-url"));
  if (url.protocol !== "https:" || !/^[0-9a-f]{40}$/i.test(flags.get("--linux-revision"))) {
    throw new Error("Provide an HTTPS source URL and a full Linux commit ID");
  }
  if (!/^[0-9a-f]{64}$/.test(kernelSha256)) throw new Error("Provide a trusted SHA256 with --kernel-sha256");
  if (!flags.has("--kernel-sha256") && flags.get("--linux-revision").toLowerCase() !== defaultLinuxRevision) {
    throw new Error("Alternate Linux revisions require an explicit trusted --kernel-sha256");
  }
  const file = await fs.open(flags.get("--kernel-wasm"), "r");
  try {
    const magic = Buffer.alloc(8);
    const { bytesRead } = await file.read(magic, 0, 8, 0);
    if (bytesRead !== 8 || !magic.equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))) throw new Error("Invalid Wasm header");
  } finally { await file.close(); }
  if (await hash(flags.get("--kernel-wasm")) !== kernelSha256) {
    throw new Error("Kernel SHA256 does not match the trusted digest; supply --kernel-sha256 for an intentional alternate build");
  }
  await fs.access(flags.get("--linux-license"));
}
const stage = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-pack-"));
const readJson = async p => JSON.parse(await fs.readFile(p, "utf8"));
const writeJson = async (p, data) => fs.writeFile(p, JSON.stringify(data, null, 2) + "\n");
const copy = async (src, dst) => fs.cp(src, dst, { recursive: true, filter: p => !p.endsWith(".map") });
async function copyRuntime(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const entry of (await fs.readdir(src, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const from = path.join(src, entry.name), to = path.join(dst, entry.name);
    if (entry.isDirectory()) { await copyRuntime(from, to); continue; }
    if (!entry.isFile()) throw new Error(`Unexpected runtime link or special file: ${entry.name}`);
    if (entry.name.endsWith(".map")) continue;
    if (!/\.(?:js|d\.ts)$/.test(entry.name) && entry.name !== "THIRD_PARTY_NOTICES.md") {
      throw new Error(`Unexpected runtime file: ${entry.name}`);
    }
    const data = await fs.readFile(from);
    if (/\/home\/[^/\s]+\/|\/(?:symlink-)?mnt\/[a-zA-Z]\/|file:\/\/\/|sourceMappingURL=/.test(data.toString("utf8"))) {
      throw new Error(`Machine path or source map in runtime: ${entry.name}`);
    }
    await fs.writeFile(to, data);
  }
}
async function checkRuntimeSource(runtime) {
  const manifest = await readJson(path.join(runtime, "code-arena-build.json"));
  if (!manifest.workingTreeSources || !manifest.workingTreeSourceSha256 || !manifest.runtimeDistSha256 || !manifest.genericWorkerImportProviders) {
    throw new Error("Kernel runtime must be built by build-current-kernel.py with generic worker imports");
  }
  const digest = createHash("sha256");
  async function files(dir) {
    const all = [];
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) all.push(...await files(p));
      else if (e.isFile()) all.push(p);
      else throw new Error("Unexpected source link");
    }
    return all;
  }
  for (const dir of ["packages/kernel/src", "packages/code-arena/src"]) {
    for (const file of (await files(path.join(distro, dir))).sort()) {
      digest.update(path.relative(distro, file).split(path.sep).join("/") + "\0");
      digest.update(await fs.readFile(file));
    }
  }
  if (digest.digest("hex") !== manifest.workingTreeSourceSha256) throw new Error("Kernel runtime is stale; rebuild from current sources");
  const dist = path.join(runtime, "kernel/dist");
  const distDigest = createHash("sha256");
  for (const file of (await files(dist)).sort()) {
    distDigest.update(path.relative(dist, file).split(path.sep).join("/") + "\0");
    distDigest.update(await fs.readFile(file));
  }
  if (distDigest.digest("hex") !== manifest.runtimeDistSha256) throw new Error("Kernel runtime output changed; rebuild before packing");
}
async function hash(file) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest("hex");
}
const results = [];
async function packageDir(name, source, files, edit, compileConfig) {
  const dir = path.join(stage, name);
  await fs.mkdir(dir);
  const pkg = await readJson(path.join(source, "package.json"));
  delete pkg.devDependencies;
  delete pkg.scripts;
  delete pkg.workspaces;
  delete pkg.packageManager;
  edit?.(pkg);
  for (const f of files) await copy(path.join(source, f), path.join(dir, f));
  if (compileConfig) {
    execFileSync(path.join(root, "node_modules/.bin/tsc"), [
      "-p", compileConfig, "--outDir", path.join(dir, "dist"),
      "--sourceMap", "false", "--declarationMap", "false", "--declaration", "true",
    ], { cwd: root, stdio: "inherit" });
  }
  await writeJson(path.join(dir, "package.json"), pkg);
  return dir;
}
async function pack(dir) {
  async function inspectFiles(folder) {
    for (const e of await fs.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, e.name);
      if (e.isDirectory()) { await inspectFiles(file); continue; }
      if (!e.isFile()) throw new Error(`Unexpected package link: ${e.name}`);
      if (e.name.endsWith(".map")) throw new Error(`Unexpected source map: ${e.name}`);
      if (/\.(?:js|mjs|ts|mts)$/.test(e.name)) {
        const text = await fs.readFile(file, "utf8");
        if (/\/home\/[^/\s]+\/|\/(?:symlink-)?mnt\/[a-zA-Z]\/|\/tmp\/(?:wasys|wafex)|file:\/\/\/|sourceMappingURL=/.test(text)) {
          throw new Error(`Machine path or source map in package: ${e.name}`);
        }
      }
    }
  }
  await inspectFiles(dir);
  const json = execFileSync("npm", ["pack", "--offline", "--userconfig=/dev/null", "--ignore-scripts", "--json", "--pack-destination", out], { cwd: dir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const [entry] = JSON.parse(json);
  const pkg = await readJson(path.join(dir, "package.json"));
  results.push({ name: entry.name, version: entry.version, license: pkg.license, filename: entry.filename, sha256: await hash(path.join(out, entry.filename)) });
}
try {
  let base;
  if (includeBase) {
    base = path.join(stage, "base-assets");
    await fs.mkdir(base);
    await stageBaseAssets(base, { x86_64: flags.get("--base-x86_64"), arm64: flags.get("--base-arm64"),
      provenance: flags.get("--base-provenance"), licenses: flags.get("--base-licenses") });
  }
  if (!sdkOnly && !baseOnly) await checkRuntimeSource(path.resolve(flags.get("--kernel-runtime")));
  // Refuse existing output, including an empty directory.
  await fs.mkdir(out);
  if (!baseOnly) {
  const core = await packageDir("core", path.join(root, "packages/core"), ["LICENSE", "README.md"], null, "packages/core/tsconfig.json");
  // A deliberately selected alternate kernel must also be the SDK's default
  // for self-hosting. Check the compiled default even for the standard build.
  const coreAssets = path.join(core, "dist/assets.js");
  const coreAssetsText = await fs.readFile(coreAssets, "utf8");
  if (coreAssetsText.split(defaultKernelSha256).length !== 2) throw new Error("Core kernel digest differs from the release pin");
  if (!sdkOnly && kernelSha256 !== defaultKernelSha256) {
    await fs.writeFile(coreAssets, coreAssetsText.replace(defaultKernelSha256, kernelSha256));
  }
  // The historical offline kit resolves its own private archive as wasys/node.
  const sdk = await packageDir("wasys", root, ["LICENSE", "THIRD-PARTY.md", "README.md"], pkg => {
    pkg.name = "wasys";
    pkg.private = true;
  }, "tsconfig.json");
  const compat = await packageDir("unkernel", unkernel, ["LICENSE-MIT", "THIRD-PARTY.md", "README.md"], null, path.join(unkernel, "tsconfig.build.json"));
  for (const [name, target] of [["node", "node"], ["web", "web"], ["core/index", "index"],
    ["core-internals", "core-internals"], ["tailscale-internals", "tailscale-internals"],
    ["node-internals", "node-internals"], ["web-internals", "web-internals"]]) {
    await fs.writeFile(path.join(compat, "dist", name + ".mjs"), `export * from "./${target}.js";\n`);
    await fs.writeFile(path.join(compat, "dist", name + ".d.mts"), `export * from "./${target}.js";\n`);
  }
  await fs.writeFile(path.join(compat, "dist/cli.mjs"), '#!/usr/bin/env node\nimport "./cli.js";\n', { mode: 0o755 });
  await pack(core);
  await pack(compat);
  await pack(sdk);
  if (!sdkOnly) {
    const bytes = await packageDir("bytes", path.join(distro, "packages/bytes"), [], p => {
      p.private = false; p.version = "0.1.0"; p.files = ["dist", "LICENSE"];
    }, path.join(distro, "packages/bytes/tsconfig.json"));
    await copy(path.join(distro, "packages/bytes/LICENSE"), path.join(bytes, "LICENSE"));
    const kernel = await packageDir("kernel", path.join(distro, "packages/kernel"), ["LICENSE", "THIRD_PARTY_NOTICES.md"], p => {
      p.dependencies["@wasys-dev/bytes"] = "0.1.0";
      p.dependencies["@wasys-dev/kernel-assets"] = "0.1.0";
      delete p.bundledDependencies;
      p.version = "0.1.0";
      p.license = "MIT";
      p.exports["./package.json"] = "./package.json";
      delete p.exports["./vmlinux.wasm"];
      p.exports["./code-arena"] = { types: "./dist/node-code-arena.d.ts", default: "./dist/node-code-arena.js" };
      p.files = ["dist", "LICENSE", "THIRD_PARTY_NOTICES.md", "src/virtio/ninep/LICENSE.MIT"];
    });
    const arenaNotices = await fs.readFile(path.join(distro, "packages/code-arena/THIRD_PARTY_NOTICES.md"), "utf8");
    await fs.appendFile(path.join(kernel, "THIRD_PARTY_NOTICES.md"), "\n" + arenaNotices);
    await copyRuntime(path.resolve(flags.get("--kernel-runtime"), "kernel/dist"), path.join(kernel, "dist"));
    const indexJs = path.join(kernel, "dist/index.js");
    const indexText = await fs.readFile(indexJs, "utf8");
    const oldUrl = 'new URL("../vmlinux.wasm", import.meta.url)';
    if (indexText.split(oldUrl).length !== 2) throw new Error("Unexpected kernel asset URL");
    await fs.writeFile(indexJs, indexText.replace(oldUrl, 'new URL(import.meta.resolve("@wasys-dev/kernel-assets/dist/vmlinux.wasm"))'));
    await fs.writeFile(path.join(kernel, "dist/node-code-arena.d.ts"), 'export * from "./index.js";\n');
    await fs.access(path.join(kernel, "dist/node-code-arena.js"));
    await fs.mkdir(path.join(kernel, "src/virtio/ninep"), { recursive: true });
    await copy(path.join(distro, "packages/kernel/src/virtio/ninep/LICENSE.MIT"), path.join(kernel, "src/virtio/ninep/LICENSE.MIT"));
    const assets = path.join(stage, "kernel-assets");
    await fs.mkdir(path.join(assets, "dist"), { recursive: true });
    const stagedKernel = path.join(assets, "dist/vmlinux.wasm");
    await copy(flags.get("--kernel-wasm"), stagedKernel);
    if (await hash(stagedKernel) !== kernelSha256) throw new Error("Staged kernel SHA256 differs from the trusted digest");
    await copy(flags.get("--linux-license"), path.join(assets, "LICENSE"));
    const manifest = {
      packageName: "@wasys-dev/kernel-assets", version: "0.1.0",
      sourceRepo: flags.get("--linux-source-url"), sourceCommit: flags.get("--linux-revision"),
      assets: { "wasys-kernel": { filename: "vmlinux.wasm", packageSubpath: "dist/vmlinux.wasm",
        license: "GPL-2.0-only", bytes: (await fs.stat(stagedKernel)).size,
        sha256: kernelSha256 } },
    };
    await writeJson(path.join(assets, "dist/manifest.json"), manifest);
    await writeJson(path.join(assets, "package.json"), {
      name: manifest.packageName, version: manifest.version, license: "GPL-2.0-only",
      exports: { "./manifest.json": "./dist/manifest.json", "./dist/*": "./dist/*" },
      files: ["dist", "LICENSE"],
    });
    await pack(bytes);
    await pack(kernel);
    await pack(assets);
  }
  }
  if (base) await pack(base);
  await writeJson(path.join(out, "tarballs.json"), { sdkOnly, baseOnly, packages: results });
  console.log(JSON.stringify({ out, packages: results }, null, 2));
} finally {
  await fs.rm(stage, { recursive: true, force: true });
}
