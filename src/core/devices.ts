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

export class DisplayHost {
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
			this.onDisplay?.(this.mode);
		}
		for (const listener of this.frameListeners) {
			listener(frame);
		}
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
	readonly state: InputState = { keyboardOpen: false, mouseOpen: false };
	readonly events: InputEvent[] = [];
	private readonly listeners = new Set<(event: InputEvent) => void>();

	private emit(event: InputEvent): void {
		this.events.push(event);
		for (const listener of this.listeners) {
			listener(event);
		}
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

	key(code: number, pressed: boolean): void {
		this.state.keyboardOpen = true;
		this.emit({ kind: "key", args: [code, pressed ? 1 : 0] });
	}
	mouseMove(dx: number, dy: number): void {
		this.state.mouseOpen = true;
		this.emit({ kind: "mouseMove", args: [dx, dy] });
	}
	mouseButton(button: number, pressed: boolean): void {
		this.state.mouseOpen = true;
		this.emit({ kind: "mouseButton", args: [button, pressed ? 1 : 0] });
	}
	wheel(delta: number): void {
		this.state.mouseOpen = true;
		this.emit({ kind: "wheel", args: [delta] });
	}
}

export class SoundHost {
	readonly state: SoundState = { rate: 48000, channels: 2, format: "s16le" };
	playing = false;
	private readonly opt: SoundOption;

	constructor(opt: SoundOption) {
		this.opt = opt;
	}

	push(pcm: Uint8Array): void {
		this.playing = true;
		if (typeof this.opt === "object" && this.opt !== null) {
			this.opt.onChunk(pcm, this.state);
		}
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
