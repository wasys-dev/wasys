// SPDX-License-Identifier: MIT
// Non-invasive SoundSink tap wrapper for pinned pithings/unkernel @ 3aa13b15
// test/vk/x86-game-page.js (zero edits to unkernel, zero duplicate audio stack).
//
// Fills the exact gap found in Wave 16: x86-game-page.js calls createKernel({
//   kernel, disks, vk: true, memoryMiB, log
// }) without passing `sound:`, even though js/core/sound.ts and js/web/audio.ts
// implement the full kwsnd SoundSink interface.
import { createSoundTapSink } from "./vk-browser-driver.mjs";

/**
 * Programmatic wrapper around unkernel's createKernel() that attaches a
 * non-invasive SoundSink tap (forwarding to an optional downstream sink).
 */
export function wrapCreateKernelWithSoundTap(createKernelFn, downstreamSink = null) {
  if (typeof createKernelFn !== "function") {
    throw new Error("createKernelFn must be a function");
  }
  return async function createKernelWithAudioTap(opts = {}) {
    const existing = opts.sound && typeof opts.sound === "object" ? opts.sound : downstreamSink;
    const tap = createSoundTapSink(existing);
    const vm = await createKernelFn({ ...opts, sound: tap });
    return { vm, audioTap: tap };
  };
}

/**
 * Inline browser-safe source patcher for a Playwright route intercepting
 * `/test/x86-game-page.js` from unmodified pithings/unkernel @ 3aa13b15.
 * Injects a minimal SoundSink tap into `createKernel({ ... })` and attaches
 * `audio: __kwAudioTap.getTelemetry()` to the `/result` payload.
 */
export function patchGamePageWithAudioTap(pageSource) {
  const src = String(pageSource);
  const ckRe = /(const\s+vm\s*=\s*await\s+createKernel\(\s*\{)([\s\S]*?)(\n\t\}\);)/;
  const ckMatch = src.match(ckRe);
  if (!ckMatch) {
    throw new Error("expected createKernel({ ... }) call site not found in x86-game-page.js");
  }
  if (/\bsound\s*:/.test(ckMatch[2])) {
    throw new Error("createKernel() already specifies sound:; refusing duplicate injection");
  }
  const resRe = /(post\("\/result",\s*JSON\.stringify\(\{\s*exitCode:\s*r\.exitCode,\s*signal:\s*r\.signal,\s*status:\s*vm\.vk\?\.status,\s*stats:\s*vm\.vk\?\.stats,\s*wayland:\s*wlEnd\s*\?\s*wl\s*:\s*undefined)/;
  if (!resRe.test(src)) {
    throw new Error("expected /result JSON payload not found in x86-game-page.js");
  }

  const tapPreamble = `
const __kwAudioTap = (() => {
\tlet capturedSamples = 0, nonZeroSamples = 0, chunks = 0, underruns = 0, dropped = 0, format = null;
\tconst events = [];
\treturn {
\t\tonChunk(c) {
\t\t\tchunks++;
\t\t\tconst f = c && c.format, d = c && c.data;
\t\t\tif (f) format = { rate: f.rate, channels: f.channels, format: f.format, frameBytes: f.frameBytes };
\t\t\tif (d && d.length > 0 && f) {
\t\t\t\tif (f.format === 2) {
\t\t\t\t\tconst dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
\t\t\t\t\tfor (let i = 0; i + 1 < d.byteLength; i += 2) { capturedSamples++; if (dv.getInt16(i, true) !== 0) nonZeroSamples++; }
\t\t\t\t} else if (f.format === 1) {
\t\t\t\t\tfor (let i = 0; i < d.length; i++) { capturedSamples++; if (d[i] !== 128) nonZeroSamples++; }
\t\t\t\t}
\t\t\t}
\t\t},
\t\tonState(_s, ev) { events.push(ev); },
\t\tgetTelemetry() { return { capturedSamples, nonZeroSamples, chunks, underruns, dropped, format, events }; },
\t};
})();
`;

  let patched = tapPreamble + src.replace(ckRe, `$1$2\n\t\tsound: __kwAudioTap,$3`);
  patched = patched.replace(resRe, `$1, audio: __kwAudioTap.getTelemetry()`);
  return patched;
}
