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
	mode: DisplayMode | null = null;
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

	pushFrame(frame: DisplayFrame): void {
		if (this.mode && (this.mode.width !== frame.width || this.mode.height !== frame.height)) {
			this.updateSize({ width: frame.width, height: frame.height });
		}
		if (!this.fb || this.fb.length !== frame.data.length) {
			this.fb = new Uint8ClampedArray(frame.data.length);
		}
		this.fb.set(frame.data);
		if (!this.mode) {
			this.mode = { width: frame.width, height: frame.height, format: "xrgb8888" };
			this.stats.attaches++;
			this.onDisplay?.(this.mode);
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
		const data = out ?? new Uint8ClampedArray(this.fb.length);
		data.set(this.fb);
		return { width: this.mode.width, height: this.mode.height, data };
	}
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
	}

	markStart(): void {
		this.stats.starts++;
		this.playing = true;
	}

	markStop(): void {
		this.stats.stops++;
		this.playing = false;
	}

	push(pcm: Uint8Array): void {
		if (!this.playing) {
			this.stats.starts++;
			this.playing = true;
		}
		this.stats.chunks++;
		// s16le frames: 2 bytes per sample per channel.
		const frames = Math.floor(pcm.length / (2 * this.state.channels));
		this.stats.frames += frames;
		const lag = this.openAt > 0 ? performance.now() - this.openAt : 0;
		if (lag > this.stats.maxLagMs) this.stats.maxLagMs = lag;
		if (typeof this.opt === "object" && this.opt !== null) {
			this.opt.onChunk(pcm, this.state);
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
	private readonly onChunk?: (pcm: Uint8Array, state: SoundState) => void;

	constructor(opt?: true | ((pcm: Uint8Array, state: SoundState) => void)) {
		if (typeof opt === "function") this.onChunk = opt;
	}

	markOpen(): void {
		this.captureStats.opens++;
	}

	markStart(): void {
		this.captureStats.starts++;
		this.capturing = true;
	}

	markStop(): void {
		this.captureStats.stops++;
		this.capturing = false;
	}

	/** Deliver captured audio to the guest; an empty buffer counts as silent frames. */
	capture(pcm: Uint8Array): void {
		if (!this.capturing) {
			this.captureStats.starts++;
			this.capturing = true;
		}
		const frames = Math.floor(pcm.length / (2 * this.state.channels));
		this.captureStats.frames += frames;
		if (pcm.length === 0) this.captureStats.silentFrames += frames;
		if (pcm.length > 0) this.onChunk?.(pcm, this.state);
	}
}

export class GpuHost {
	private readonly backend: "webgl2" | "webgpu" | "swrast";
	private readonly virgl: boolean;
	private framesRendered = 0;

	constructor(opt: GpuOption) {
		const cfg = typeof opt === "object" && opt !== null ? opt : {};
		this.backend = cfg.backend ?? "webgl2";
		this.virgl = cfg.virgl ?? true;
	}

	submitFrame(): void {
		this.framesRendered++;
	}

	stats(): GpuStats {
		return {
			enabled: true,
			backend: this.backend,
			virgl: this.virgl,
			framesRendered: this.framesRendered,
		};
	}
}

export class VkHost {
	private readonly naga: boolean;
	private commandsSubmitted = 0;

	constructor(opt: VkOption) {
		const cfg = typeof opt === "object" && opt !== null ? opt : {};
		this.naga = cfg.naga ?? true;
	}

	submitCommandBuffer(): void {
		this.commandsSubmitted++;
	}

	stats(): VkStats {
		return {
			enabled: true,
			naga: this.naga,
			commandsSubmitted: this.commandsSubmitted,
		};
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
