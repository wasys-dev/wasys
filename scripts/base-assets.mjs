// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

const requiredComponents = ["wafex", "fex", "busybox", "wasys-agent", "wasys-wasi"];
const optionalComponents = ["glibc"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
function publicSource(value) {
  try {
    const url = new URL(value);
    return typeof value === "string" && url.protocol === "https:" && !url.username &&
      !url.password && !url.search && !url.hash;
  } catch { return false; }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function archiveName(raw, allowRoot = false) {
  if (allowRoot && (raw === "." || raw === "./")) return ".";
  const name = raw.startsWith("./") ? raw.slice(2) : raw;
  if (!name || /[\\\\:\x00-\x1f\x7f]/.test(name) ||
      name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe newc path: ${JSON.stringify(raw)}`);
  }
  return name;
}

// Validate the module first, then inspect its export section without compiling it.
function executableWasm(data, name, requireStart) {
  if (!WebAssembly.validate(data)) throw new Error(`Invalid Wasm entry: ${name}`);
  if (!requireStart) return;
  let p = 8;
  function leb() {
    let value = 0, shift = 0, byte;
    do {
      if (p >= data.length || shift >= 35) throw new Error(`Invalid Wasm length: ${name}`);
      byte = data[p++];
      value += (byte & 127) * 2 ** shift;
      shift += 7;
    } while (byte & 128);
    return value;
  }
  while (p < data.length) {
    const id = data[p++], size = leb(), end = p + size;
    if (end > data.length) throw new Error(`Invalid Wasm section: ${name}`);
    if (id === 7) {
      const count = leb();
      for (let i = 0; i < count; i++) {
        const length = leb();
        const exportName = utf8.decode(data.subarray(p, p + length));
        p += length;
        const kind = data[p++];
        leb();
        if (exportName === "_start" && kind === 0) return;
      }
      break;
    }
    p = end;
  }
  throw new Error(`Wasm executable lacks _start: ${name}`);
}

// Read and validate newc records without extracting paths onto the host.
export function inspectCpio(bytes, arch, busyboxVersion) {
  const machine = arch === "x86_64" ? 62 : arch === "arm64" ? 183 : 0;
  if (!machine) throw new Error(`Unsupported architecture: ${arch}`);
  const required = new Set(["bin/busybox", "usr/bin/wasys-agent", "usr/bin/wasys-wasi", "FEX", "FEXServer"]);
  const entries = {};
  const paths = new Map(), links = new Map();
  let offset = 0, trailer = false;
  while (offset + 110 <= bytes.length) {
    const header = bytes.toString("latin1", offset, offset + 110);
    if (!/^(070701|070702)[0-9a-fA-F]{104}$/.test(header)) throw new Error(`Invalid newc header at ${offset}`);
    const fields = Array.from({ length: 13 }, (_, i) => Number.parseInt(header.slice(6 + i * 8, 14 + i * 8), 16));
    const [, mode, , , nlink, , size, , , , , nameSize, checksum] = fields;
    const nameEnd = offset + 110 + nameSize;
    if (!nameSize || nameSize > 4096 || nameEnd > bytes.length || bytes[nameEnd - 1] !== 0 ||
        bytes.subarray(offset + 110, nameEnd - 1).includes(0)) throw new Error("Invalid newc name");
    const raw = utf8.decode(bytes.subarray(offset + 110, nameEnd - 1));
    const start = Math.ceil(nameEnd / 4) * 4;
    const end = start + size, next = Math.ceil(end / 4) * 4;
    if (next > bytes.length) throw new Error(`Truncated newc entry: ${raw}`);
    if (bytes.subarray(nameEnd, start).some(Boolean) || bytes.subarray(end, next).some(Boolean)) {
      throw new Error(`Nonzero newc padding: ${raw}`);
    }
    const data = bytes.subarray(start, end);
    if (header.startsWith("070702")) {
      let sum = 0;
      for (const byte of data) sum = (sum + byte) >>> 0;
      if (sum !== checksum) throw new Error(`Invalid newc checksum: ${raw}`);
    } else if (checksum !== 0) throw new Error(`Invalid newc checksum: ${raw}`);
    if (raw === "TRAILER!!!") {
      if (fields.some((v, i) => v !== (i === 4 ? 1 : i === 11 ? 11 : 0)) ||
          bytes.subarray(next).some(Boolean)) throw new Error("Invalid newc trailer or trailing data");
      trailer = true;
      break;
    }
    const name = archiveName(raw, true);
    if (paths.has(name)) throw new Error(`Duplicate newc entry: ${name}`);
    if (name !== ".") {
      const slash = name.lastIndexOf("/");
      const parent = slash < 0 ? "." : name.slice(0, slash);
      if (paths.get(parent) !== 0o040000) throw new Error(`Invalid newc parent: ${name}`);
    }
    const type = mode & 0o170000;
    if (mode > 0o177777 || ![0o040000, 0o100000, 0o120000, 0o020000, 0o060000, 0o010000].includes(type) ||
        !nlink || (type !== 0o040000 && nlink !== 1) ||
        (type !== 0o100000 && type !== 0o120000 && size !== 0) ||
        (name === "." && type !== 0o040000)) throw new Error(`Invalid newc structure: ${name}`);
    paths.set(name, type);
    if (type === 0o120000) {
      const target = utf8.decode(data);
      const absolute = target.startsWith("/");
      const clean = archiveName(absolute ? target.slice(1) : target);
      const parent = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
      links.set(name, absolute || !parent ? clean : `${parent}/${clean}`);
    }
    if (required.has(name)) {
      if (type !== 0o100000 || !(mode & 0o111)) throw new Error(`Expected executable regular file: ${name}`);
      if (name === "bin/busybox") {
        if (size < 20 || !data.subarray(0, 4).equals(Buffer.from([0x7f, 69, 76, 70])) ||
            data[4] !== 2 || data[5] !== 1 || data.readUInt16LE(18) !== machine) {
          throw new Error(`BusyBox ELF does not match ${arch}`);
        }
        if (busyboxVersion && !data.includes(Buffer.from(busyboxVersion))) {
          throw new Error(`BusyBox version does not match ${busyboxVersion} in ${arch}`);
        }
      } else executableWasm(data, name, name === "FEX" || name === "FEXServer");
      entries[name] = { bytes: size, sha256: hash(data) };
    }
    offset = next;
  }
  if (!trailer || [...required].some(name => !entries[name])) throw new Error(`Incomplete ${arch} initramfs`);
  for (const [name, target] of links) {
    const visited = new Set([name]);
    let current = target;
    while (links.has(current)) {
      if (visited.has(current)) throw new Error(`Cyclic newc symlink: ${name}`);
      visited.add(current); current = links.get(current);
    }
    if (!paths.has(current)) throw new Error(`Dangling newc symlink: ${name}`);
  }
  return { bytes: bytes.length, sha256: hash(bytes), entries };
}

export async function stageBaseAssets(dir, inputs) {
  const provenance = JSON.parse(await fs.readFile(inputs.provenance, "utf8"));
  if (!Array.isArray(provenance.components)) throw new Error("Base provenance requires components");
  const components = [];
  const seen = new Set();
  const licenseRoot = await fs.realpath(inputs.licenses);
  for (const c of provenance.components) {
    if (!c || ![...requiredComponents, ...optionalComponents].includes(c.id) || seen.has(c.id) ||
        !publicSource(c.source) ||
        typeof c.revision !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:+-]*$/.test(c.revision) ||
        typeof c.license !== "string" || !/^[A-Za-z0-9 .()+:-]+$/.test(c.license) || !c.license.trim() ||
        ((c.id === "busybox" || c.version !== undefined) &&
          (typeof c.version !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:+-]*$/.test(c.version))) ||
        !Array.isArray(c.licenseFiles) || !c.licenseFiles.length) {
      throw new Error("Invalid or duplicate base provenance component");
    }
    seen.add(c.id);
    const licenseFiles = [];
    for (const name of c.licenseFiles) {
      if (typeof name !== "string" || !/^[A-Za-z0-9_./-]+$/.test(name) ||
          name.split("/").some(part => !part || part === "." || part === "..")) {
        throw new Error("Invalid base license filename");
      }
      const src = await fs.realpath(path.join(licenseRoot, name));
      if (!src.startsWith(licenseRoot + path.sep) || !(await fs.stat(src)).isFile()) throw new Error("Invalid base license path");
      const data = await fs.readFile(src);
      if (!data.length) throw new Error("Empty base license file");
      const dest = path.join(dir, "licenses", name);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, data);
      licenseFiles.push({ path: `licenses/${name}`, sha256: hash(data) });
    }
    components.push({ id: c.id, source: c.source, revision: c.revision, ...(c.version !== undefined ? { version: c.version } : {}), license: c.license, licenseFiles });
  }
  if (requiredComponents.some(id => !seen.has(id))) throw new Error("Base provenance is missing required components");
  await fs.mkdir(path.join(dir, "dist"), { recursive: true });
  const assets = {};
  for (const arch of ["x86_64", "arm64"]) {
    const bytes = await fs.readFile(inputs[arch]);
    assets[arch] = { path: `dist/${arch}.cpio`, ...inspectCpio(bytes, arch, components.find(c => c.id === "busybox").version) };
    await fs.writeFile(path.join(dir, "dist", `${arch}.cpio`), bytes);
  }
  const manifest = { packageName: "@wasys-dev/base-assets", version: "0.1.0", components, assets };
  await fs.writeFile(path.join(dir, "dist/manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  const pkg = {
    name: manifest.packageName, version: manifest.version,
    license: "SEE LICENSE IN LICENSES.json",
    exports: { "./x86_64.cpio": "./dist/x86_64.cpio", "./arm64.cpio": "./dist/arm64.cpio", "./manifest.json": "./dist/manifest.json" },
    files: ["dist", "licenses", "LICENSES.json"],
  };
  await fs.writeFile(path.join(dir, "LICENSES.json"), JSON.stringify(components.map(({ id, license, licenseFiles }) => ({ id, license, licenseFiles })), null, 2) + "\n");
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}
