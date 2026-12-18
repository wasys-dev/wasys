// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Framebuffer pixel helpers (XRGB8888/ARGB8888 -> RGBA, PPM encoding), from unkernel's js/core/display.ts.

import { getSimd } from "@wasys-dev/unkernel/core/internals";
import type { DisplayFrame } from "./types.ts";

/** DRM fourcc of XRGB8888 ("XR24"): 32-bit pixels, little endian B, G, R, X. */
export const FOURCC_XRGB8888 = 0x34325258;
/** DRM fourcc AR24, with straight alpha in the high byte. */
export const FOURCC_ARGB8888 = 0x34325241;

/**
 * Convert a kwfb or scanout frame to straight RGBA for ImageData.
 * Older callers supply packed XRGB rows, whose unused bits must stay opaque.
 */
export function xrgbToRgba(src: Uint8Array, width: number, height: number, out?: Uint8ClampedArray,
	format = FOURCC_XRGB8888, stride = width * 4): Uint8ClampedArray {
	const n = width * height;
	const data = out && out.length === n * 4 ? out : new Uint8ClampedArray(n * 4);
	const dst = new Uint32Array(data.buffer, data.byteOffset, n);
	// Little endian, with 4-byte aligned rows: 0xAARRGGBB in, 0xAABBGGRR out.
	const rowStride = stride / 4;
	const packed = rowStride === width;
	const pixels = new Uint32Array(src.buffer, src.byteOffset, n ? (height - 1) * rowStride + width : 0);
	const opaque = format === FOURCC_ARGB8888 ? 0 : 0xff000000;
	const rows = packed ? 1 : height;
	const columns = packed ? n : width;
	for (let y = 0; y < rows; y++) {
		const sourceRow = y * rowStride;
		const destRow = y * width;
		const start = packed ? simdToRgba(pixels, dst, opaque) : 0;
		for (let x = start; x < columns; x++) {
			const p = pixels[sourceRow + x]!;
			dst[destRow + x] = opaque | (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff);
		}
	}
	return data;
}

function simdToRgba(src: Uint32Array, dst: Uint32Array, opaque: number): number {
	if (src.length < 1024 || src.buffer === dst.buffer) return 0;
	const simd = getSimd();
	if (!simd) return 0;
	const length = src.byteLength - (src.byteLength % 16);
	const input = new Uint8Array(src.buffer, src.byteOffset, length);
	const output = new Uint8Array(dst.buffer, dst.byteOffset, length);
	for (let i = 0; i < length; i += simd.scratch.length) {
		const chunk = input.subarray(i, i + simd.scratch.length);
		simd.scratch.set(chunk);
		simd.rgba(chunk.length, opaque);
		output.set(simd.scratch.subarray(0, chunk.length), i);
	}
	return length / 4;
}

/** A frame as a binary PPM (P6) image. */
export function frameToPpm(frame: DisplayFrame): Uint8Array {
	const header = new TextEncoder().encode(`P6\n${frame.width} ${frame.height}\n255\n`);
	const n = frame.width * frame.height;
	const out = new Uint8Array(header.length + n * 3);
	out.set(header);
	for (let i = 0, o = header.length; i < n; i++, o += 3) {
		out[o] = frame.data[i * 4]!;
		out[o + 1] = frame.data[i * 4 + 1]!;
		out[o + 2] = frame.data[i * 4 + 2]!;
	}
	return out;
}
