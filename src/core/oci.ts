import { MemFs } from "./fs.ts";
import type { GuestArch } from "./types.ts";

export interface OciDescriptor {
	mediaType: string;
	digest: string;
	size: number;
	platform?: {
		architecture: string;
		os: string;
		variant?: string;
	};
}

export interface OciManifest {
	schemaVersion: number;
	mediaType?: string;
	config: OciDescriptor;
	layers: OciDescriptor[];
}

export interface OciImageIndex {
	schemaVersion: number;
	mediaType?: string;
	manifests: OciDescriptor[];
}

export interface OciImageConfig {
	architecture?: string;
	os?: string;
	config?: {
		Cmd?: string[];
		Entrypoint?: string[];
		Env?: string[];
		WorkingDir?: string;
		User?: string;
		ExposedPorts?: Record<string, unknown>;
	};
}

export interface OciBootPlan {
	guestArch: GuestArch;
	argv: string[];
	env: Record<string, string>;
	workdir: string;
	cmdline: string;
}

export function parseOciManifest(json: string): OciManifest {
	const parsed = JSON.parse(json) as Partial<OciManifest>;
	if (!parsed || typeof parsed.schemaVersion !== "number" || !parsed.config || !Array.isArray(parsed.layers)) {
		throw new Error("Invalid OCI manifest");
	}
	return parsed as OciManifest;
}

export function parseOciImageConfig(json: string): OciImageConfig {
	const parsed = JSON.parse(json) as OciImageConfig;
	if (!parsed || typeof parsed !== "object") {
		throw new Error("Invalid OCI image config");
	}
	return parsed;
}

function ociArchToGuestArch(arch: string | undefined, variant?: string): GuestArch {
	switch (arch) {
	case "amd64":
	case "x86_64":
		return "x86_64";
	case "386":
	case "x86":
		return "x86_32";
	case "arm64":
	case "aarch64":
		return "arm64";
	case "arm":
		return variant === "v7" || variant === "v8" ? "arm32" : "arm32";
	case "riscv64":
		return "riscv64";
	case "riscv32":
		return "riscv32";
	default:
		return "x86_64";
	}
}

function guestArchToOciArch(arch: GuestArch): string {
	switch (arch) {
	case "x86_64":
		return "amd64";
	case "x86_32":
		return "386";
	case "arm64":
		return "arm64";
	case "arm32":
		return "arm";
	case "riscv64":
		return "riscv64";
	case "riscv32":
		return "riscv32";
	}
}

export function selectOciPlatformDescriptor(
	index: OciImageIndex,
	preferredArch: GuestArch = "x86_64",
): OciDescriptor | undefined {
	const wantOciArch = guestArchToOciArch(preferredArch);
	const exact = index.manifests.find(
		(m) => m.platform?.os === "linux" && m.platform?.architecture === wantOciArch,
	);
	if (exact) return exact;
	return index.manifests.find((m) => m.platform?.os === "linux") ?? index.manifests[0];
}

function readAscii(buf: Uint8Array, start: number, len: number): string {
	let end = start;
	const limit = start + len;
	while (end < limit && buf[end] !== 0) end++;
	return new TextDecoder().decode(buf.subarray(start, end));
}

function readOctal(buf: Uint8Array, start: number, len: number): number {
	const s = readAscii(buf, start, len).trim();
	if (!s) return 0;
	return Number.parseInt(s, 8) || 0;
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
	for (let i = 0; i < 512; i++) {
		if (buf[offset + i] !== 0) return false;
	}
	return true;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
	const out: Record<string, string> = {};
	const text = new TextDecoder().decode(data);
	let pos = 0;
	while (pos < text.length) {
		const sp = text.indexOf(" ", pos);
		if (sp < 0) break;
		const len = Number.parseInt(text.slice(pos, sp), 10);
		if (!len || pos + len > text.length) break;
		const record = text.slice(sp + 1, pos + len).replace(/\n$/, "");
		const eq = record.indexOf("=");
		if (eq > 0) {
			out[record.slice(0, eq)] = record.slice(eq + 1);
		}
		pos += len;
	}
	return out;
}

function safeRemove(fs: MemFs, targetPath: string): void {
	try {
		fs.unlink(targetPath);
	} catch {
		// ignore missing whiteout target
	}
}

function hasPath(fs: MemFs, targetPath: string): boolean {
	try {
		fs.stat(targetPath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Extract an uncompressed POSIX ustar TAR layer into a `MemFs`, handling OCI
 * `.wh.<name>` whiteouts and `.wh..wh..opq` opaque directory markers.
 */
export function extractTarLayerToFs(
	tarBytes: Uint8Array,
	fs: MemFs,
	opts: { stripComponents?: number } = {},
): { filesExtracted: number; whiteoutsApplied: number } {
	let offset = 0;
	let filesExtracted = 0;
	let whiteoutsApplied = 0;
	let nextPaxPath: string | undefined;
	const strip = opts.stripComponents ?? 0;

	while (offset + 512 <= tarBytes.byteLength) {
		if (isZeroBlock(tarBytes, offset)) break;

		const rawName = readAscii(tarBytes, offset, 100);
		const prefix = readAscii(tarBytes, offset + 345, 155);
		const size = readOctal(tarBytes, offset + 124, 12);
		const typeFlag = String.fromCharCode(tarBytes[offset + 156] || 0);
		const linkName = typeFlag === "2" ? readAscii(tarBytes, offset + 157, 100) : "";
		offset += 512;

		const dataEnd = offset + size;
		const payload = tarBytes.subarray(offset, Math.min(dataEnd, tarBytes.byteLength));
		offset += Math.ceil(size / 512) * 512;

		if (typeFlag === "x") {
			const pax = parsePaxRecords(payload);
			if (pax["path"]) nextPaxPath = pax["path"];
			continue;
		}

		let fullPath = nextPaxPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
		nextPaxPath = undefined;

		const parts = fullPath.split("/").filter((s) => s.length > 0 && s !== ".");
		if (strip > 0) {
			parts.splice(0, strip);
		}
		if (parts.length === 0) continue;

		const base = parts[parts.length - 1]!;
		const parentParts = parts.slice(0, -1);
		const parentDir = "/" + parentParts.join("/");
		const guestPath = "/" + parts.join("/");

		// Handle OCI whiteouts
		if (base === ".wh..wh..opq") {
			if (hasPath(fs, parentDir)) {
				for (const child of fs.readdir(parentDir)) {
					safeRemove(fs, parentDir === "/" ? `/${child}` : `${parentDir}/${child}`);
				}
			} else {
				fs.mkdir(parentDir, { recursive: true });
			}
			whiteoutsApplied++;
			continue;
		}
		if (base.startsWith(".wh.")) {
			const targetName = base.slice(4);
			const targetPath = parentDir === "/" ? `/${targetName}` : `${parentDir}/${targetName}`;
			safeRemove(fs, targetPath);
			whiteoutsApplied++;
			continue;
		}

		if (typeFlag === "5") {
			fs.mkdir(guestPath, { recursive: true });
			filesExtracted++;
		} else if (typeFlag === "2") {
			if (parentDir !== "/") {
				fs.mkdir(parentDir, { recursive: true });
			}
			fs.writeFile(guestPath, new TextEncoder().encode(linkName));
			filesExtracted++;
		} else if (typeFlag === "0" || typeFlag === "\0") {
			if (parentDir !== "/") {
				fs.mkdir(parentDir, { recursive: true });
			}
			fs.writeFile(guestPath, payload);
			filesExtracted++;
		}
	}

	return { filesExtracted, whiteoutsApplied };
}

export function planOciContainerBoot(
	imageConfig: OciImageConfig,
	overrides: { cmd?: string[]; env?: Record<string, string>; arch?: GuestArch } = {},
): OciBootPlan {
	const guestArch = overrides.arch ?? ociArchToGuestArch(imageConfig.architecture);
	const entrypoint = imageConfig.config?.Entrypoint ?? [];
	const cmd = overrides.cmd ?? imageConfig.config?.Cmd ?? [];
	const argv = [...entrypoint, ...cmd];

	const env: Record<string, string> = {};
	for (const entry of imageConfig.config?.Env ?? []) {
		const eq = entry.indexOf("=");
		if (eq > 0) {
			env[entry.slice(0, eq)] = entry.slice(eq + 1);
		}
	}
	if (overrides.env) {
		Object.assign(env, overrides.env);
	}

	const workdir = imageConfig.config?.WorkingDir || "/";
	const cmdline = "console=hvc0 quiet";
	return { guestArch, argv, env, workdir, cmdline };
}
