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

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		if (!this.mode || !this.fb) return null;
		const data = out ?? new Uint8ClampedArray(this.fb.length);
		data.set(this.fb);
		return { width: this.mode.width, height: this.mode.height, data };
	}
}

export class InputHost implements Evdev {
	readonly state: InputState = { keyboardOpen: false, mouseOpen: false };
	readonly events: Array<{ kind: string; args: number[] }> = [];

	key(code: number, pressed: boolean): void {
		this.events.push({ kind: "key", args: [code, pressed ? 1 : 0] });
	}
	mouseMove(dx: number, dy: number): void {
		this.events.push({ kind: "mouseMove", args: [dx, dy] });
	}
	mouseButton(button: number, pressed: boolean): void {
		this.events.push({ kind: "mouseButton", args: [button, pressed ? 1 : 0] });
	}
	wheel(delta: number): void {
		this.events.push({ kind: "wheel", args: [delta] });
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
	stats?: Record<string, unknown>;
}

export function createCodeArenaBridge(opt?: boolean | CodeArenaOption): CodeArenaBridge {
	const enabled = typeof opt === "boolean" ? opt : (opt?.enabled ?? false);
	const cacheKey = typeof opt === "object" ? opt.cacheKey : undefined;
	return {
		enabled,
		cacheKey,
		moduleCache: new Map(),
	};
}
