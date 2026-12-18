// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// PCM audio conversion & WAV header helpers, from unkernel's js/core/sound.ts.

/** ALSA formats the kernel offers (SNDRV_PCM_FORMAT_*). */
export const SOUND_FORMAT_U8 = 1;
export const SOUND_FORMAT_S16_LE = 2;

export interface SoundFormat {
	rate: number;
	channels: number;
	format: number;
	frameBytes: number;
}

export type SoundEvent = "open" | "prepare" | "start" | "stop" | "drain" | "close";

export function floatToPcm(src: Float32Array, frames: number, format: SoundFormat, out: Uint8Array): void {
	const ch = format.channels;
	if (format.format === SOUND_FORMAT_U8) {
		for (let i = 0; i < frames; i++) {
			const v = Math.max(0, Math.min(255, Math.round(src[i]! * 128) + 128));
			for (let c = 0; c < ch; c++) out[i * ch + c] = v;
		}
		return;
	}
	const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
	for (let i = 0; i < frames; i++) {
		const v = Math.max(-32768, Math.min(32767, Math.round(src[i]! * 32768)));
		for (let c = 0; c < ch; c++) dv.setInt16((i * ch + c) * 2, v, true);
	}
}

export function pcmToFloat32(data: Uint8Array, format: SoundFormat, out?: Float32Array): Float32Array {
	const n = format.format === SOUND_FORMAT_U8 ? data.length : data.length >> 1;
	const f = out && out.length === n ? out : new Float32Array(n);
	if (format.format === SOUND_FORMAT_U8) {
		for (let i = 0; i < n; i++) f[i] = (data[i]! - 128) / 128;
	} else {
		const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
		for (let i = 0; i < n; i++) f[i] = dv.getInt16(i * 2, true) / 32768;
	}
	return f;
}

export function wavHeader(format: SoundFormat, dataBytes: number): Uint8Array {
	const h = new Uint8Array(44);
	const dv = new DataView(h.buffer);
	const ascii = (o: number, s: string) => { for (let i = 0; i < 4; i++) h[o + i] = s.charCodeAt(i); };
	ascii(0, "RIFF");
	dv.setUint32(4, 36 + dataBytes, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	dv.setUint32(16, 16, true);
	dv.setUint16(20, 1, true);
	dv.setUint16(22, format.channels, true);
	dv.setUint32(24, format.rate, true);
	dv.setUint32(28, format.rate * format.frameBytes, true);
	dv.setUint16(32, format.frameBytes, true);
	dv.setUint16(34, (format.frameBytes / format.channels) * 8, true);
	ascii(36, "data");
	dv.setUint32(40, dataBytes, true);
	return h;
}

export function convertPcm(data: Uint8Array, from: SoundFormat, to: SoundFormat): Uint8Array {
	if (from.rate === to.rate && from.channels === to.channels && from.format === to.format) return data;
	const src = pcmToFloat32(data, from);
	const inFrames = Math.floor(src.length / from.channels);
	const outFrames = Math.floor(inFrames * to.rate / from.rate);
	const out = new Uint8Array(outFrames * to.frameBytes);
	const dv = new DataView(out.buffer);
	const sample = (frame: number, ch: number): number => {
		const c = Math.min(ch, from.channels - 1);
		if (to.channels === 1 && from.channels === 2) return (src[frame * 2]! + src[frame * 2 + 1]!) / 2;
		return src[frame * from.channels + c]!;
	};
	for (let i = 0; i < outFrames; i++) {
		const x = i * from.rate / to.rate;
		const i0 = Math.floor(x), i1 = Math.min(i0 + 1, inFrames - 1), t = x - i0;
		for (let ch = 0; ch < to.channels; ch++) {
			const v = Math.max(-1, Math.min(1, sample(i0, ch) * (1 - t) + sample(i1, ch) * t));
			const o = i * to.frameBytes + ch * (to.frameBytes / to.channels);
			if (to.format === SOUND_FORMAT_U8) out[o] = Math.round(v * 127 + 128);
			else dv.setInt16(o, Math.round(v * 32767), true);
		}
	}
	return out;
}
