#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Local, offline entry point for the browser regression page
// (examples/browser-regression.html) in a real Chrome.
//
//   node test/browser-regression.mjs            # serves and prints the URL
//   node test/browser-regression.mjs --port 8123
//
// It serves only what the page needs (dist/, the @wasys-dev node_modules and
// the page itself) from 127.0.0.1 — never the whole repo — plus a synthetic
// Range-served disk image at /__wasys-regression__/fake-disk.img
// (byte[i] = (i*31+7) & 0xff). No external service, no device permission,
// no automation: open the printed URL in Chrome yourself and read the
// PASS/FAIL report on the page.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) || 0 : 0;

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".map": "application/json",
	".json": "application/json",
	".wasm": "application/wasm",
};

// Import maps do not apply inside module workers, while dist/*.js imports
// the packages by bare specifier. Served dist files are rewritten, on the
// way out, from those specifiers to the same local package files — the only
// transform; bytes are otherwise the compiled dist.
const BARE = [
	["@wasys-dev/core/node", "/node_modules/@wasys-dev/core/dist/node.js"],
	["@wasys-dev/core", "/node_modules/@wasys-dev/core/dist/index.js"],
	["@wasys-dev/unkernel/core/internals", "/node_modules/@wasys-dev/unkernel/dist/core-internals.mjs"],
	["@wasys-dev/unkernel/node/internals", "/node_modules/@wasys-dev/unkernel/dist/node-internals.mjs"],
	["@wasys-dev/unkernel/tailscale", "/node_modules/@wasys-dev/unkernel/dist/tailscale-internals.mjs"],
	["@wasys-dev/unkernel/web/internals", "/node_modules/@wasys-dev/unkernel/dist/web-internals.mjs"],
	["@wasys-dev/unkernel/web", "/node_modules/@wasys-dev/unkernel/dist/web.mjs"],
];
const rewriteBare = (code) => {
	for (const [spec, path] of BARE) code = code.replaceAll(`"${spec}"`, `"${path}"`);
	return code;
};

// Synthetic disk image: deterministic, supports byte-level spot checks.
const IMG_SIZE = 64 * 1024;
const imgByte = (i) => (i * 31 + 7) & 0xff;
const IMG_ETAG = '"wasys-regression-fake-disk-v1"';

const serveImage = (req, res) => {
	const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
	const end = IMG_SIZE - 1;
	if (!range) {
		res.writeHead(200, { "content-length": IMG_SIZE, "accept-ranges": "bytes", etag: IMG_ETAG });
		res.end(Buffer.from(Array.from({ length: IMG_SIZE }, (_, i) => imgByte(i))));
		return;
	}
	const start = Number(range[1]);
	const stop = range[2] === "" ? end : Math.min(Number(range[2]), end);
	if (start > stop || start >= IMG_SIZE) {
		res.writeHead(416, { "content-range": `bytes */${IMG_SIZE}` });
		res.end();
		return;
	}
	const buf = Buffer.alloc(stop - start + 1);
	for (let i = start; i <= stop; i++) buf[i - start] = imgByte(i);
	res.writeHead(206, {
		"content-type": "application/octet-stream",
		"content-range": `bytes ${start}-${stop}/${IMG_SIZE}`,
		"content-length": buf.length,
		"accept-ranges": "bytes",
		etag: IMG_ETAG,
	});
	res.end(buf);
};

// The allowlist: the page itself, the compiled dist it imports, and the
// @wasys-dev packages the dist's bare imports resolve to. Nothing else —
// notably no tests, no src/, no scripts, no other examples.
const PAGE = join(root, "examples", "browser-regression.html");
const allowed = (abs) =>
	abs === PAGE ||
	abs.startsWith(join(root, "dist") + "/") ||
	["core", "unkernel"].some(name => abs.startsWith(join(root, "node_modules", "@wasys-dev", name, "dist") + "/"));

const server = createServer(async (req, res) => {
	if (req.headers.host !== "127.0.0.1:" + server.address().port) return res.writeHead(403).end();
	if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
	let pathname;
	try {
		pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
	} catch {
		res.writeHead(400).end("bad request");
		return;
	}
	if (pathname === "/__wasys-regression__/fake-disk.img") return serveImage(req, res);
	if (pathname.includes("\0")) {
		res.writeHead(400).end("bad request");
		return;
	}
	const abs = normalize(join(root, pathname));
	if (!allowed(abs) || !abs.startsWith(root + "/")) {
		res.writeHead(403).end("forbidden");
		return;
	}
	if (!existsSync(abs) || !statSync(abs).isFile() || !(extname(abs) in MIME)) {
		res.writeHead(404).end("not found");
		return;
	}
	res.writeHead(200, { "content-type": MIME[extname(abs)] });
	if ([".js", ".mjs"].includes(extname(abs))) {
		try {
			res.end(rewriteBare(await readFile(abs, "utf8")));
		} catch (err) {
			res.destroy(err);
		}
		return;
	}
	createReadStream(abs).on("error", (err) => res.destroy(err)).pipe(res);
});

// Loopback only, and keep it that way.
server.on("error", (e) => {
	console.error(e.message);
	process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
	const addr = `http://127.0.0.1:${server.address().port}/examples/browser-regression.html`;
	// Warn when dist/ predates src/web/: the page exercises the compiled dist.
	const newestSrc = statSync(join(root, "src", "web")).mtimeMs;
	const distWorker = join(root, "dist", "web", "worker.js");
	if (existsSync(distWorker) && statSync(distWorker).mtimeMs < newestSrc) {
		console.warn("NOTE: dist/ is older than src/web/ — run `npm run build` to exercise the current sources.");
	}
	console.log("Open in Chrome (no automation, no device permissions used):\n");
	console.log(`  google-chrome "${addr}"\n`);
	console.log("The page never calls getUserMedia/USB/Bluetooth; it only uses in-page mocks,");
	console.log("this local server's Range requests, and permissionless storage detection.");
});
