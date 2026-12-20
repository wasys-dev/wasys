import { MemFs } from "./fs.ts";
import type { CreateKernelOptions, GuestArch, HostFs } from "./types.ts";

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
	let parsed: Partial<OciManifest>;
	try {
		parsed = JSON.parse(json) as Partial<OciManifest>;
	} catch (err) {
		throw new Error(`Invalid OCI manifest: body is not valid JSON (${(err as Error).message})`, { cause: err });
	}
	if (!parsed || typeof parsed.schemaVersion !== "number" || !parsed.config || !Array.isArray(parsed.layers)) {
		throw new Error("Invalid OCI manifest");
	}
	return parsed as OciManifest;
}

export function parseOciImageConfig(json: string): OciImageConfig {
	let parsed: OciImageConfig;
	try {
		parsed = JSON.parse(json) as OciImageConfig;
	} catch (err) {
		throw new Error(`Invalid OCI image config: body is not valid JSON (${(err as Error).message})`, { cause: err });
	}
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
		// A corrupt header (negative or non-numeric size field) would move the
		// cursor backwards or by garbage amounts: stop instead of looping forever.
		if (!Number.isSafeInteger(size) || size < 0) break;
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

		// Drop "." and ".." components so a layer entry can never climb above the guest root.
		const parts = fullPath.split("/").filter((s) => s.length > 0 && s !== "." && s !== "..");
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

export interface ParsedImageReference {
	scheme?: "http" | "https";
	registry: string;
	repository: string;
	reference: string;
	isDigest: boolean;
}

export interface OciPullProgress {
	stage: "auth" | "manifest" | "config" | "layer";
	layerIndex?: number;
	layerCount?: number;
	digest?: string;
}

export interface OciPullOptions {
	arch?: GuestArch;
	fetch?: typeof globalThis.fetch;
	headers?: Record<string, string>;
	onProgress?: (p: OciPullProgress) => void;
}

export interface PulledOciImage {
	reference: ParsedImageReference;
	manifest: OciManifest;
	config: OciImageConfig;
	plan: OciBootPlan;
	fs: MemFs;
	layersPulled: number;
}

const OCI_MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export function parseImageReference(ref: string): ParsedImageReference {
	let rest = ref.trim();
	if (!rest) {
		throw new Error("OCI image reference must be non-empty");
	}
	let scheme: "http" | "https" | undefined;
	if (rest.startsWith("http://")) {
		scheme = "http";
		rest = rest.slice("http://".length);
	} else if (rest.startsWith("https://")) {
		scheme = "https";
		rest = rest.slice("https://".length);
	}
	let reference = "latest";
	let isDigest = false;
	const atIdx = rest.indexOf("@");
	if (atIdx !== -1) {
		reference = rest.slice(atIdx + 1);
		rest = rest.slice(0, atIdx);
		isDigest = true;
	} else {
		const lastSlash = rest.lastIndexOf("/");
		const lastColon = rest.lastIndexOf(":");
		if (lastColon > lastSlash) {
			reference = rest.slice(lastColon + 1);
			rest = rest.slice(0, lastColon);
		}
	}

	const firstSlash = rest.indexOf("/");
	let registry = "registry-1.docker.io";
	let repository = rest;
	if (firstSlash === -1) {
		repository = `library/${rest}`;
	} else {
		const firstPart = rest.slice(0, firstSlash);
		if (firstPart.includes(".") || firstPart.includes(":") || firstPart === "localhost") {
			registry = firstPart;
			repository = rest.slice(firstSlash + 1);
		}
	}
	return { ...(scheme ? { scheme } : {}), registry, repository, reference, isDigest };
}

function parseBearerChallenge(header: string | null): { realm: string; service?: string; scope?: string } | undefined {
	if (!header || !/^bearer\s+/i.test(header)) return undefined;
	const params: Record<string, string> = {};
	const re = /([a-zA-Z0-9_]+)="([^"]*)"/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(header)) !== null) {
		params[match[1].toLowerCase()] = match[2];
	}
	if (!params.realm) return undefined;
	return { realm: params.realm, service: params.service, scope: params.scope };
}

async function fetchWithBearerAuth(
	fetchFn: typeof globalThis.fetch,
	url: string,
	baseHeaders: Record<string, string>,
	tokenCache: { token?: string },
	onAuth?: () => void,
): Promise<Response> {
	const makeHeaders = () => ({
		...baseHeaders,
		...(tokenCache.token ? { Authorization: `Bearer ${tokenCache.token}` } : {}),
	});
	let res = await fetchFn(url, { headers: makeHeaders() });
	if (res.status === 401) {
		const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
		if (challenge) {
			onAuth?.();
			const tokenUrl = new URL(challenge.realm);
			if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
			if (challenge.scope) tokenUrl.searchParams.set("scope", challenge.scope);
			const tokenRes = await fetchFn(tokenUrl.toString(), { headers: baseHeaders });
			if (!tokenRes.ok) {
				throw new Error(`OCI auth failed (${tokenRes.status}) for ${tokenUrl.toString()}`);
			}
			const body = (await tokenRes.json()) as { token?: string; access_token?: string };
			const token = body.token ?? body.access_token;
			if (token) {
				tokenCache.token = token;
				res = await fetchFn(url, { headers: makeHeaders() });
			}
		}
	}
	if (!res.ok) {
		throw new Error(`OCI registry request failed (${res.status}) for ${url}`);
	}
	return res;
}

/**
 * Check a blob against its `sha256:<hex>` content digest when the platform
 * provides WebCrypto and the digest names SHA-256; other algorithms are not
 * enforced (a mismatch is fatal: the bytes are not what the manifest vouches for).
 */
async function verifyBlobDigest(bytes: Uint8Array, digest: string, what: string): Promise<void> {
	const match = /^sha256:([0-9a-fA-F]{64})$/.exec(digest);
	if (!match || typeof globalThis.crypto?.subtle?.digest !== "function") return;
	const sum = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
	const hex = Array.from(new Uint8Array(sum), (b) => b.toString(16).padStart(2, "0")).join("");
	if (hex !== match[1]!.toLowerCase()) {
		throw new Error(`OCI ${what} content digest mismatch: manifest says ${digest}, blob is sha256:${hex}`);
	}
}

async function maybeGunzip(bytes: Uint8Array): Promise<Uint8Array> {
	if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
		if (typeof DecompressionStream === "undefined") {
			throw new Error("DecompressionStream('gzip') is unavailable to gunzip OCI layer");
		}
		const ds = new DecompressionStream("gzip");
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		const stream = new Response(copy).body!.pipeThrough(ds);
		return new Uint8Array(await new Response(stream).arrayBuffer());
	}
	return bytes;
}

export async function pullOciImage(ref: string, opts: OciPullOptions = {}): Promise<PulledOciImage> {
	const fetchFn = opts.fetch ?? globalThis.fetch;
	if (!fetchFn) {
		throw new Error("fetch is required for pullOciImage");
	}
	const parsed = parseImageReference(ref);
	const baseHeaders = opts.headers ?? {};
	const tokenCache: { token?: string } = {};
	const protocol = parsed.scheme ?? (parsed.registry === "localhost" || parsed.registry.startsWith("127.0.0.1") ? "http" : "https");
	const apiBase = `${protocol}://${parsed.registry}/v2/${parsed.repository}`;

	opts.onProgress?.({ stage: "manifest", digest: parsed.reference });
	const manifestRes = await fetchWithBearerAuth(
		fetchFn,
		`${apiBase}/manifests/${parsed.reference}`,
		{ ...baseHeaders, Accept: OCI_MANIFEST_ACCEPT },
		tokenCache,
		() => opts.onProgress?.({ stage: "auth" }),
	);
	const manifestJson = await manifestRes.text();
	let raw: Partial<OciManifest & OciImageIndex>;
	try {
		raw = JSON.parse(manifestJson) as Partial<OciManifest & OciImageIndex>;
	} catch (err) {
		throw new Error(`Registry returned non-JSON manifest for ${ref} (${manifestRes.status} ${manifestRes.statusText}): ${(err as Error).message}`, { cause: err });
	}
	let manifest: OciManifest;
	if (Array.isArray(raw.manifests)) {
		const selected = selectOciPlatformDescriptor(raw as OciImageIndex, opts.arch ?? "x86_64");
		if (!selected) {
			throw new Error(`No matching platform manifest in OCI index for ${ref}`);
		}
		const childRes = await fetchWithBearerAuth(
			fetchFn,
			`${apiBase}/manifests/${selected.digest}`,
			{ ...baseHeaders, Accept: OCI_MANIFEST_ACCEPT },
			tokenCache,
			() => opts.onProgress?.({ stage: "auth" }),
		);
		manifest = parseOciManifest(await childRes.text());
	} else {
		manifest = parseOciManifest(manifestJson);
	}

	opts.onProgress?.({ stage: "config", digest: manifest.config.digest });
	const cfgRes = await fetchWithBearerAuth(
		fetchFn,
		`${apiBase}/blobs/${manifest.config.digest}`,
		baseHeaders,
		tokenCache,
		() => opts.onProgress?.({ stage: "auth" }),
	);
	const configBytes = new TextEncoder().encode(await cfgRes.text());
	await verifyBlobDigest(configBytes, manifest.config.digest, "image config");
	const config = parseOciImageConfig(new TextDecoder().decode(configBytes));
	const plan = planOciContainerBoot(config, opts.arch ? { arch: opts.arch } : {});

	const fs = new MemFs();
	for (let i = 0; i < manifest.layers.length; i++) {
		const layer = manifest.layers[i]!;
		opts.onProgress?.({
			stage: "layer",
			layerIndex: i + 1,
			layerCount: manifest.layers.length,
			digest: layer.digest,
		});
		const layerRes = await fetchWithBearerAuth(
			fetchFn,
			`${apiBase}/blobs/${layer.digest}`,
			baseHeaders,
			tokenCache,
			() => opts.onProgress?.({ stage: "auth" }),
		);
		const rawBytes = new Uint8Array(await layerRes.arrayBuffer());
		await verifyBlobDigest(rawBytes, layer.digest, "layer");
		const tarBytes = await maybeGunzip(rawBytes);
		extractTarLayerToFs(tarBytes, fs);
	}

	return {
		reference: parsed,
		manifest,
		config,
		plan,
		fs,
		layersPulled: manifest.layers.length,
	};
}

export function prepareOciKernelOptions(
	pulled: PulledOciImage,
	baseOpts: CreateKernelOptions = {},
): CreateKernelOptions {
	let mergedMounts: CreateKernelOptions["mounts"];
	if (Array.isArray(baseOpts.mounts)) {
		mergedMounts = [{ path: "/", fs: pulled.fs }, ...baseOpts.mounts];
	} else {
		const record: Record<string, HostFs> = { "/": pulled.fs };
		if (baseOpts.mounts) {
			Object.assign(record, baseOpts.mounts);
		}
		mergedMounts = record;
	}
	return {
		...baseOpts,
		cmdline: baseOpts.cmdline ?? pulled.plan.cmdline,
		mounts: mergedMounts,
	};
}

export async function pullAndPrepareOci(
	ref: string,
	opts: OciPullOptions & { kernelOptions?: CreateKernelOptions } = {},
): Promise<{ pulled: PulledOciImage; kernelOptions: CreateKernelOptions }> {
	const pulled = await pullOciImage(ref, opts);
	const kernelOptions = prepareOciKernelOptions(pulled, opts.kernelOptions);
	return { pulled, kernelOptions };
}
