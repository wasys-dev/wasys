// SPDX-License-Identifier: MIT
// Contract test against read-only checkout of pithings/unkernel @ 3aa13b15
// (js/core/sound.ts and test/vk/x86-game-page.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { patchGamePageWithAudioTap, wrapCreateKernelWithSoundTap } from "./vk-game-page-audio-tap.mjs";

const unkernelDir = process.env.UNKERNEL_DIR;
if (!unkernelDir) {
  throw new Error("UNKERNEL_DIR must point to read-only unkernel@3aa13b15 checkout");
}

test("unkernel@3aa13b15 js/core/sound.ts defines expected SoundSink constants", () => {
  const soundTs = readFileSync(join(unkernelDir, "js/core/sound.ts"), "utf8");
  assert.match(soundTs, /export const SOUND_FORMAT_U8\s*=\s*1;/);
  assert.match(soundTs, /export const SOUND_FORMAT_S16_LE\s*=\s*2;/);
  assert.match(soundTs, /export interface SoundSink\s*\{/);
  assert.match(soundTs, /onChunk\?:\s*\(chunk:\s*SoundChunk\)/);
  assert.match(soundTs, /onState\?:\s*\(state:\s*SoundState,\s*event:\s*SoundEvent\)/);
});

test("patchGamePageWithAudioTap cleanly injects sound: and audio: into unmodified x86-game-page.js", () => {
  const pageSrc = readFileSync(join(unkernelDir, "test/vk/x86-game-page.js"), "utf8");
  assert.doesNotMatch(pageSrc, /createKernel\(\{[\s\S]*?\bsound\s*:/);
  const patched = patchGamePageWithAudioTap(pageSrc);
  assert.match(patched, /sound:\s*__kwAudioTap/);
  assert.match(patched, /audio:\s*__kwAudioTap\.getTelemetry\(\)/);
  assert.throws(() => patchGamePageWithAudioTap(patched), /already specifies sound:/);

  const tmp = mkdtempSync(join(tmpdir(), "kw-tap-"));
  try {
    const f = join(tmp, "x86-game-page-patched.mjs");
    writeFileSync(f, patched);
    execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("wrapCreateKernelWithSoundTap captures S16_LE PCM without duplicating device", async () => {
  let receivedSound = null;
  const fakeCreateKernel = async (opts) => {
    receivedSound = opts.sound;
    const pcm = new Uint8Array(4);
    new DataView(pcm.buffer).setInt16(0, 500, true);
    new DataView(pcm.buffer).setInt16(2, -500, true);
    opts.sound.onState({ open: true, playing: true, format: null }, "start");
    opts.sound.onChunk({ format: { rate: 48000, channels: 2, format: 2, frameBytes: 4 }, data: pcm, frames: 1 });
    return { fake: true };
  };
  const wrapped = wrapCreateKernelWithSoundTap(fakeCreateKernel);
  const { vm, audioTap } = await wrapped({ vk: true });
  assert.equal(vm.fake, true);
  assert.equal(typeof receivedSound.onChunk, "function");
  const tel = audioTap.getTelemetry();
  assert.equal(tel.capturedSamples, 2);
  assert.equal(tel.nonZeroSamples, 2);
  assert.equal(tel.chunks, 1);
  assert.deepEqual(tel.events, ["start"]);
});
