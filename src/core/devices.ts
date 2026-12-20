import type { SoundEvent, SoundInOption, SoundSource } from "@wasys-dev/unkernel/core/internals";
import {
	codeArenaStatsToJitStats,
	createModuleGcTracker,
	probeJitCapabilities,
	type JitStats as UnkernelJitStats,
	type ModuleGcTracker,
	type ProbedJitCapabilities,
} from "./jit-host.ts";
import type {
	CodeArenaOption,
	DisplayFrame,
	DisplayMode,
	DisplayOption,
	DisplaySize,
	Evdev,
	GpuOption,
	GpuStats,
	InputState,
	SoundOption,
	SoundState,
	VkOption,
	VkStats,
} from "./types.ts";

export const DEFAULT_DISPLAY_SIZE: DisplaySize = { width: 640, height: 480 };

/** DRM fourcc XR24: packed XRGB8888 rows, the unused alpha byte is undefined. */
export const FOURCC_XRGB8888 = 0x34325258;
/** DRM fourcc AR24: ARGB8888 with straight alpha in the high byte (kwfb.alpha=1). */
export const FOURCC_ARGB8888 = 0x34324142;

/** Parity with unkernel's kwfb host side: frames the guest attached to, and the last close. */
export interface DisplayStats {
	attaches: number;
	detaches: number;
}

/** Parity with unkernel's kwinput host side: events the kernel took, and those it did not. */
export interface InputStats {
	delivered: number;
	dropped: number;
}

/** Parity with unkernel's kwsnd playback host side. */
export interface SoundStats {
	opens: number;
	starts: number;
	stops: number;
	chunks: number;
	frames: number;
	maxLagMs: number;
}

/** Parity with unkernel's kwsnd capture host side. */
export interface SoundInStats {
	opens: number;
	starts: number;
	stops: number;
	frames: number;
	silentFrames: number;
}

/** Cap on the evdev event queue; over it events count as dropped, like unkernel's kwinput. */
const EVDEV_QUEUE_MAX = 8192;

export class DisplayHost {
	readonly enabled = true;
	stats: DisplayStats = { attaches: 0, detaches: 0 };
	/** The pixel format the guest's framebuffer carries (kwfb's AR24 straight alpha by default). */
	format: number = FOURCC_ARGB8888;
	/** The framebuffer's row stride in bytes; defaults to width * 4. */
	stride: number | null = null;
	/** An attached scanout source (parity with unkernel's DisplayHost.setScanout): another pixels provider taking the display over. */
	private scanout: {
		mode: { width: number; height: number; stride: number; format: number };
		pixels: () => Uint8Array;
	} | null = null;
	mode: DisplayMode | null = null;
	private attached = false;
	private currentSize: DisplaySize;
	private fb: Uint8ClampedArray | null = null;
	private readonly onDisplay?: (mode: DisplayMode | null) => void;
	private readonly frameListeners = new Set<(frame: DisplayFrame) => void>();

	constructor(opt?: DisplayOption, onDisplay?: (mode: DisplayMode | null) => void) {
		this.onDisplay = onDisplay;
		if (typeof opt === "function") {
			this.currentSize = opt();
		} else if (typeof opt === "object" && opt !== null) {
			this.currentSize = { ...opt };
		} else {
			this.currentSize = { ...DEFAULT_DISPLAY_SIZE };
		}
		if (opt) {
			this.mode = {
				width: this.currentSize.width,
				height: this.currentSize.height,
				format: "xrgb8888",
			};
			this.fb = new Uint8ClampedArray(this.currentSize.width * this.currentSize.height * 4);
		}
	}

	updateSize(size?: DisplaySize): void {
		if (!size) return;
		this.currentSize = { ...size };
		if (this.mode) {
			this.mode = { ...this.mode, width: size.width, height: size.height };
			this.fb = new Uint8ClampedArray(size.width * size.height * 4);
			this.onDisplay?.(this.mode);
		}
	}

	/** Tell the host which format/stride the guest's framebuffer rows carry (kwfb's attach info). */
	setFramebufferFormat(format: number, stride?: number): void {
		this.format = format;
		this.stride = stride ?? null;
	}

	/**
	 * Attach a pixels source that takes the display over (parity with unkernel's
	 * setScanout: the virtio-gpu scanout replacing kwfb's fb, and back). Null
	 * detaches it. Each takeover counts an attach, each detach a detach.
	 */
	setScanout(src: { mode: { width: number; height: number; stride: number; format: number }; pixels: () => Uint8Array } | null): void {
		if (this.scanout && !src) {
			this.stats.detaches++;
		} else if (!this.scanout && src) {
			this.stats.attaches++;
		}
		this.scanout = src;
		if (src) {
			this.format = src.mode.format;
			this.stride = src.mode.stride;
		}
	}

	pushFrame(frame: DisplayFrame & { stride?: number; format?: number }): void {
		// Bounds: ignore non-positive or empty frames rather than corrupting the buffer.
		if (!(frame.width > 0) || !(frame.height > 0) || !(frame.data.length > 0)) return;
		if (frame.format !== undefined) this.format = frame.format;
		if (frame.stride !== undefined) this.stride = frame.stride;
		if (this.mode && (this.mode.width !== frame.width || this.mode.height !== frame.height)) {
			this.updateSize({ width: frame.width, height: frame.height });
		}
		if (!this.fb || this.fb.length !== frame.data.length) {
			this.fb = new Uint8ClampedArray(frame.data.length);
		}
		this.fb.set(frame.data);
		if (!this.mode) {
			this.mode = { width: frame.width, height: frame.height, format: "xrgb8888" };
			this.onDisplay?.(this.mode);
		}
		// kwfb counts an attach when the guest attaches the fb with pixels; every
		// frame flush carries pixels, so the first one (and any after a close) is it.
		if (!this.attached) {
			this.attached = true;
			this.stats.attaches++;
		}
		for (const listener of this.frameListeners) {
			listener(frame);
		}
	}

	/** The guest closed the framebuffer: the mode goes away (parity with unkernel's kwfb close). */
	detach(): void {
		if (!this.mode) return;
		this.mode = null;
		this.fb = null;
		this.attached = false;
		this.stats.detaches++;
		this.onDisplay?.(null);
	}

	onFrame(listener: (frame: DisplayFrame) => void): () => void {
		this.frameListeners.add(listener);
		return () => {
			this.frameListeners.delete(listener);
		};
	}

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		if (!this.mode || !this.fb) return null;
		// Only reuse `out` when it fits: a stale/short caller buffer must not
		// throw mid-copy at 60 fps after a resolution switch.
		const data = out && out.length === this.fb.length ? out : new Uint8ClampedArray(this.fb.length);
		data.set(this.fb);
		return { width: this.mode.width, height: this.mode.height, data };
	}

	/**
	 * The current picture converted to straight RGBA for ImageData
	 * (parity with unkernel's readRGBA): XRGB rows come out opaque, ARGB
	 * keeps its straight alpha; stride > width * 4 rows are honored.
	 */
	readRGBA(out?: Uint8ClampedArray): DisplayFrame | null {
		// An attached scanout wins over kwfb's fb while it is there.
		if (this.scanout) {
			const m = this.scanout.mode;
			const px = this.scanout.pixels();
			return { width: m.width, height: m.height, data: xrgbToRgba(px, m.width, m.height, out, m.format, m.stride) };
		}
		if (!this.mode || !this.fb) return null;
		return {
			width: this.mode.width,
			height: this.mode.height,
			data: xrgbToRgba(this.fb, this.mode.width, this.mode.height, out, this.format, this.stride ?? undefined),
		};
	}
}

/**
 * Convert a kwfb or scanout frame (packed rows of 0xAARRGGBB, little endian)
 * to straight RGBA for ImageData. Older callers supply XRGB rows whose unused
 * bits must stay opaque (0xff alpha); ARGB carries straight alpha through.
 * `out` is reused when it has the right size.
 */
export function xrgbToRgba(src: Uint8Array | Uint8ClampedArray, width: number, height: number, out?: Uint8ClampedArray,
	format: number = FOURCC_XRGB8888, stride?: number): Uint8ClampedArray {
	if (!(width > 0) || !(height > 0)) {
		return out && out.length === 0 ? out : new Uint8ClampedArray(0);
	}
	const n = width * height;
	const data = out && out.length === n * 4 ? out : new Uint8ClampedArray(n * 4);
	const dst = new Uint32Array(data.buffer, data.byteOffset, n);
	// Little endian: 0xAARRGGBB in, 0xAABBGGRR out.
	const rowStride = Math.max(1, Math.floor((stride ?? width * 4) / 4));
	const opaque = format === FOURCC_ARGB8888 ? 0 : 0xff000000;
	const alignedSrc = (src.byteOffset & 3) === 0 ? src : src.slice();
	const pixels = new Uint32Array(
		alignedSrc.buffer,
		alignedSrc.byteOffset,
		Math.min(Math.floor(alignedSrc.byteLength / 4), (height - 1) * rowStride + width),
	);
	const columns = Math.min(width, pixels.length);
	let y = 0;
	for (; y < height; y++) {
		const sourceRow = y * rowStride;
		if (sourceRow >= pixels.length) break;
		const destRow = y * width;
		const columnsThisRow = Math.min(columns, pixels.length - sourceRow);
		for (let x = 0; x < columnsThisRow; x++) {
			const p = pixels[sourceRow + x]!;
			dst[destRow + x] = opaque | (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff);
		}
		if (columnsThisRow < width) {
			dst.fill(0, destRow + columnsThisRow, destRow + width);
		}
	}
	if (y < height) {
		dst.fill(0, y * width, n);
	}
	return data;
}

export interface InputEvent {
	kind: "key" | "mouseMove" | "mouseButton" | "wheel";
	args: number[];
}

export class InputHost implements Evdev {
	readonly enabled = true;
	/** Did the kernel ask for the input device (parity with unkernel's kwinput probe). */
	probed = false;
	/** Open mask from the kernel: bit 0 keyboard, bit 1 mouse. */
	mask = 0;
	stats: InputStats = { delivered: 0, dropped: 0 };
	readonly state: InputState = { keyboardOpen: false, mouseOpen: false };
	readonly events: InputEvent[] = [];
	private readonly listeners = new Set<(event: InputEvent) => void>();

	/** The kernel asked for the device (wasm_driver_input_init): record the open mask. */
	probe(mask = 0): void {
		this.probed = true;
		this.mask = mask;
	}

	/** Whether the host took the event (false only when the queue was full). */
	private emit(event: InputEvent): boolean {
		if (this.events.length >= EVDEV_QUEUE_MAX) {
			this.stats.dropped++;
			return false;
		}
		this.events.push(event);
		this.stats.delivered++;
		for (const listener of this.listeners) {
			listener(event);
		}
		return true;
	}

	onEvent(listener: (event: InputEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	drainEvents(): InputEvent[] {
		if (this.events.length === 0) return [];
		return this.events.splice(0, this.events.length);
	}

	key(code: number, pressed: boolean): boolean {
		this.state.keyboardOpen = true;
		return this.emit({ kind: "key", args: [code, pressed ? 1 : 0] });
	}
	mouseMove(dx: number, dy: number): boolean {
		this.state.mouseOpen = true;
		return this.emit({ kind: "mouseMove", args: [dx, dy] });
	}
	mouseButton(button: number, pressed: boolean): boolean {
		this.state.mouseOpen = true;
		return this.emit({ kind: "mouseButton", args: [button, pressed ? 1 : 0] });
	}
	wheel(delta: number): boolean {
		this.state.mouseOpen = true;
		return this.emit({ kind: "wheel", args: [delta] });
	}
}

export class SoundHost {
	readonly enabled = true;
	readonly state: SoundState = { rate: 48000, channels: 2, format: "s16le" };
	playing = false;
	/** The last lifecycle event the guest's PCM went through (parity with unkernel's SoundEvent names). */
	lastEvent: "open" | "prepare" | "start" | "stop" | "drain" | "close" | null = null;
	stats: SoundStats = { opens: 0, starts: 0, stops: 0, chunks: 0, frames: 0, maxLagMs: 0 };
	private openAt = 0;
	private readonly opt: SoundOption;

	constructor(opt: SoundOption) {
		this.opt = opt;
	}

	/** The guest opened the PCM (parity with unkernel's kwsnd open/start/stop events). */
	markOpen(): void {
		this.stats.opens++;
		this.openAt = performance.now();
		this.lastEvent = "open";
	}

	/** The guest negotiated the format before starting (kwsnd's prepare). */
	markPrepare(): void {
		this.lastEvent = "prepare";
	}

	/** The guest asked for a drain: everything queued plays out, then the stream stops. */
	markDrain(): void {
		this.lastEvent = "drain";
	}

	/** The guest closed the PCM: the stream ends and the sink is released. */
	close(): void {
		const wasPlaying = this.playing;
		this.lastEvent = "close";
		this.playing = false;
		if (wasPlaying) this.emitState();
	}

	markStart(): void {
		this.stats.starts++;
		this.playing = true;
		this.lastEvent = "start";
		this.emitState();
	}

	markStop(): void {
		this.stats.stops++;
		this.playing = false;
		this.lastEvent = "stop";
		this.emitState();
	}

	private emitState(): void {
		if (typeof this.opt === "object" && this.opt !== null) {
			this.opt.onState?.(this.playing, this.state);
		}
	}

	push(pcm: Uint8Array): void {
		if (!this.playing) {
			this.stats.starts++;
			this.playing = true;
			this.emitState();
		}
		this.stats.chunks++;
		// s16le frames: 2 bytes per sample per channel.
		const frames = Math.floor(pcm.length / (2 * this.state.channels));
		this.stats.frames += frames;
		const lag = this.openAt > 0 ? performance.now() - this.openAt : 0;
		if (lag > this.stats.maxLagMs) this.stats.maxLagMs = lag;
		if (typeof this.opt === "object" && this.opt !== null) {
			this.opt.onChunk?.(pcm, this.state);
		}
	}
}

/**
 * Host side of the capture stream (parity with unkernel's kwsnd soundIn):
 * the state the guest sees, whether a stream runs, and its counters.
 */
export class SoundInHost {
	readonly enabled = true;
	readonly state: SoundState = { rate: 48000, channels: 2, format: "s16le" };
	capturing = false;
	captureStats: SoundInStats = { opens: 0, starts: 0, stops: 0, frames: 0, silentFrames: 0 };
	private open = false;
	private readonly onChunk?: (pcm: Uint8Array, state: SoundState) => void;
	private readonly source?: SoundSource;

	constructor(opt?: SoundInOption | ((pcm: Uint8Array, state: SoundState) => void)) {
		if (typeof opt === "function") {
			this.onChunk = opt;
		} else if (typeof opt === "object" && opt !== null) {
			this.source = opt;
		}
	}

	private emitState(event: SoundEvent): void {
		const sampleBytes = this.state.format === "u8" ? 1 : 2;
		const formatCode = this.state.format === "u8" ? 1 : 2;
		this.source?.onState?.(
			{
				open: this.open,
				playing: this.capturing,
				format: {
					rate: this.state.rate,
					channels: this.state.channels,
					format: formatCode,
					frameBytes: this.state.channels * sampleBytes,
				},
			},
			event,
		);
	}

	markOpen(): void {
		this.open = true;
		this.captureStats.opens++;
		this.emitState("open");
	}

	markStart(): void {
		this.open = true;
		this.captureStats.starts++;
		this.capturing = true;
		this.emitState("start");
	}

	markStop(): void {
		this.captureStats.stops++;
		this.capturing = false;
		this.emitState("stop");
	}

	/** The guest closed the capture substream: the mic is released (kwsnd closeCapture). */
	close(): void {
		const wasActive = this.open || this.capturing;
		this.open = false;
		this.capturing = false;
		if (wasActive || this.source?.onState) {
			this.emitState("close");
		}
	}

	/** Deliver captured audio to the guest; all-zero PCM counts as silent frames. Empty buffers are ignored. */
	capture(pcm: Uint8Array): void {
		if (pcm.length === 0) return;
		if (!this.capturing) {
			this.open = true;
			this.captureStats.starts++;
			this.capturing = true;
			this.emitState("start");
		}
		const frames = Math.floor(pcm.length / (2 * this.state.channels));
		this.captureStats.frames += frames;
		const silent = isSilentPcm(pcm);
		if (silent) this.captureStats.silentFrames += frames;
		this.onChunk?.(pcm, this.state);
	}
}

/** True when every sample byte is zero (all-zero s16le/u8 PCM): silence, not data for the guest. */
function isSilentPcm(pcm: Uint8Array): boolean {
	for (let i = 0; i < pcm.length; i++) {
		if (pcm[i] !== 0) return false;
	}
	return true;
}

export class GpuHost {
	private readonly backend: "webgl2" | "webgpu" | "swrast";
	private readonly virgl: boolean;
	private framesRendered = 0;
	/** The renderer's device-loss bookkeeping (parity with unkernel's gl-gpu host). */
	contextLostNow = false;
	losses = 0;
	renewals = 0;
	lastError: string | null = null;

	constructor(opt: GpuOption) {
		const cfg = typeof opt === "object" && opt !== null ? opt : {};
		this.backend = cfg.backend ?? "webgl2";
		this.virgl = cfg.virgl ?? true;
	}

	submitFrame(): void {
		this.framesRendered++;
	}

	/** The underlying device was lost: frames stop until a renewal. */
	contextLost(err?: string): void {
		if (!this.contextLostNow) this.losses++;
		this.contextLostNow = true;
		if (err) this.lastError = err;
	}

	/** A fresh device took over: rendering resumes. */
	contextRenewed(): void {
		if (this.contextLostNow) this.renewals++;
		this.contextLostNow = false;
	}

	stats(): GpuStats {
		return {
			enabled: true,
			backend: this.backend,
			virgl: this.virgl,
			framesRendered: this.framesRendered,
		};
	}

	/** The renderer's device-loss view (parity with unkernel's gl-gpu host stats extensions). */
	rendererStats(): { contextLost: boolean; losses: number; renewals: number; lastError: string | null } {
		return { contextLost: this.contextLostNow, losses: this.losses, renewals: this.renewals, lastError: this.lastError };
	}
}

export class VkHost {
	private readonly naga: boolean;
	private commandsSubmitted = 0;
	/** Live renderer connections; drops back to 0 when the streams close (parity with unkernel's vk host). */
	connections = 0;
	opened = 0;
	losses = 0;

	constructor(opt: VkOption) {
		const cfg = typeof opt === "object" && opt !== null ? opt : {};
		this.naga = cfg.naga ?? true;
	}

	submitCommandBuffer(): void {
		this.commandsSubmitted++;
	}

	/** A guest opened a renderer stream. */
	openStream(): void {
		this.connections++;
		this.opened++;
	}

	/** A guest's renderer stream closed. */
	closeStream(): void {
		this.connections = Math.max(0, this.connections - 1);
	}

	/** The device was lost: live connections drop, the counter stays. */
	deviceLost(): void {
		this.losses++;
		this.connections = 0;
	}

	stats(): VkStats {
		return {
			enabled: true,
			naga: this.naga,
			commandsSubmitted: this.commandsSubmitted,
		};
	}

	/** The renderer connection view (parity with unkernel's vk host stats extensions). */
	rendererStats(): { connections: number; opened: number; losses: number } {
		return { connections: this.connections, opened: this.opened, losses: this.losses };
	}
}

export interface CodeArenaBridge {
	readonly enabled: boolean;
	readonly cacheKey?: string;
	readonly moduleCache: Map<string, WebAssembly.Module>;
	readonly capabilities: ProbedJitCapabilities;
	readonly gcTracker: ModuleGcTracker;
	stats?: Record<string, unknown>;
	jitStats(): UnkernelJitStats;
}

export function createCodeArenaBridge(opt?: boolean | CodeArenaOption): CodeArenaBridge {
	const enabled = typeof opt === "boolean" ? opt : (opt?.enabled ?? false);
	const cacheKey = typeof opt === "object" ? opt.cacheKey : undefined;
	const capabilities = probeJitCapabilities({ enabled });
	const gcTracker = createModuleGcTracker();
	const bridge: CodeArenaBridge = {
		enabled,
		cacheKey,
		moduleCache: new Map(),
		capabilities,
		gcTracker,
		jitStats(): UnkernelJitStats {
			return codeArenaStatsToJitStats(bridge.stats, {
				enabled: bridge.enabled,
				gc: bridge.gcTracker.snapshot(),
			});
		},
	};
	return bridge;
}
