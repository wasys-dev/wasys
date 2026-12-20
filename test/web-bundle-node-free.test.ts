import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Bare Node builtins that must never appear as static imports in a browser bundle.
const NODE_BUILTINS = new Set([
	"fs", "path", "crypto", "http", "https", "os", "worker_threads", "child_process",
	"net", "url", "util", "stream", "zlib", "tty", "tls", "dns", "events", "assert",
	"buffer", "process", "perf_hooks", "readline", "repl", "vm", "v8", "async_hooks",
	"inspector", "module", "cluster", "dgram", "querystring", "string_decoder", "timers",
]);

// Browser entrypoints whose static ESM import graph must stay node-free.
const BROWSER_ENTRYPOINTS = [
	"dist/web.js",
	"dist/unkernel-web.js",
	"dist/web/web-worker-entry.js",
	"packages/core/dist/index.js",
];

function resolveBareSpecifier(spec: string): string | undefined {
	const m = /^(@[^/]+\/[^/]+|[^@][^/]*)(\/.*)?$/.exec(spec);
	if (!m) return undefined;
	const pkgDir = join(REPO_ROOT, "node_modules", m[1]!);
	const pkgJsonPath = join(pkgDir, "package.json");
	if (!existsSync(pkgJsonPath)) return undefined;
	const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
		main?: string;
		exports?: Record<string, unknown>;
	};
	let entry: string = pkg.main ?? "index.js";
	const sub = m[2] ?? "";
	const exportsMap = pkg.exports;
	if (exportsMap && typeof exportsMap === "object") {
		let map: unknown = exportsMap[sub] ?? exportsMap[`./${sub.replace(/^\//, "")}`];
		if (sub === "" && map === undefined) map = exportsMap["."];
		entry = pickExportTarget(map) ?? entry;
	}
	const file = join(pkgDir, entry.replace(/^\.\//, ""));
	return existsSync(file) ? file : undefined;
}

function pickExportTarget(map: unknown, depth = 0): string | undefined {
	if (typeof map === "string") return map;
	if (!map || typeof map !== "object" || depth > 3) return undefined;
	const obj = map as Record<string, unknown>;
	// Browser-appropriate conditions only: never resolve "node".
	for (const cond of ["browser", "default"]) {
		if (cond in obj) {
			const t = pickExportTarget(obj[cond], depth + 1);
			if (t) return t;
		}
	}
	for (const t of Object.values(obj)) {
		const r = pickExportTarget(t, depth + 1);
		if (r) return r;
	}
	return undefined;
}

function staticImports(src: string): string[] {
	const specs: string[] = [];
	const re =
		/(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(src))) {
		const spec = m[1] ?? m[2] ?? m[3];
		if (spec) specs.push(spec);
	}
	return specs;
}

function walkGraph(entryFile: string, seen: Set<string>, offenders: Array<{ file: string; spec: string }>): void {
	if (seen.has(entryFile)) return;
	seen.add(entryFile);
	if (!existsSync(entryFile)) {
		offenders.push({ file: entryFile, spec: "<missing file>" });
		return;
	}
	const src = readFileSync(entryFile, "utf8");
	for (const spec of staticImports(src)) {
		if (spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
			offenders.push({ file: entryFile, spec });
			continue;
		}
		if (spec.startsWith(".")) {
			const resolved = resolve(dirname(entryFile), spec);
			const candidates = [resolved, `${resolved}.js`, join(resolved, "index.js")];
			const file = candidates.find((c) => existsSync(c) && statSync(c).isFile());
			if (file) walkGraph(file, seen, offenders);
		} else if (spec.startsWith("@wasys-dev/") || spec === "wasys" || spec.startsWith("wasys/")) {
			const file = resolveBareSpecifier(spec);
			if (file) walkGraph(file, seen, offenders);
		}
		// other bare specifiers are treated as external environment-provided deps
	}
}

for (const entrypoint of BROWSER_ENTRYPOINTS) {
	test(`browser entrypoint ${entrypoint} has zero static node imports across its import graph`, () => {
		const entryFile = join(REPO_ROOT, entrypoint);
		assert.ok(existsSync(entryFile), `entrypoint must be built first: ${entrypoint} (run npm run build)`);
		const seen = new Set<string>();
		const offenders: Array<{ file: string; spec: string }> = [];
		walkGraph(entryFile, seen, offenders);
		assert.deepEqual(
			offenders,
			[],
			`node imports leaked into the ${entrypoint} browser graph (${seen.size} files): ${offenders.map((o) => `${o.spec} in ${o.file}`).join("; ")}`,
		);
	});
}
