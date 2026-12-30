// SPDX-License-Identifier: MIT
// C3 live-bundle integration entrypoint chaining:
//   1. --bundle-manifest <vk-bundle-manifest.json> SHA-256 verification
//   2. Optional --enable-sound-tap non-invasive temp overlay over unmodified
//      pithings/unkernel @ 3aa13b15 test/vk/x86-game-page.js (NEVER mutates checkout)
//   3. Two back-to-back runs via runDualBrowserCheck -> x86-game-check.mjs -> vk-browser-oracle.mjs
//
// Use --dry-run to validate manifest hashes, overlay generation, and exact 2-run plan
// without launching QEMU/Chromium.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildGameCheckArgs,
  loadAndVerifyBundleManifest,
  runDualBrowserCheck,
} from "./vk-browser-driver.mjs";
import { patchGamePageWithAudioTap } from "./vk-game-page-audio-tap.mjs";
import { countCaptureShaderRefusals } from "./vk-browser-oracle.mjs";

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Parses CLI flags into a structured options object.
 */
export function parseCliArgs(argv) {
  const opts = {
    bundleManifest: null,
    bundleBaseDir: null,
    unkernelDir: null,
    outDir: null,
    enableSoundTap: false,
    dryRun: false,
    secs: null,
    memMiB: null,
    program: null,
    clickSpec: null,
    everySecs: null,
  };
  for (let i = 0; i < argv.length; ++i) {
    const a = argv[i];
    if (a === "--bundle-manifest" && i + 1 < argv.length) opts.bundleManifest = argv[++i];
    else if (a === "--bundle-base-dir" && i + 1 < argv.length) opts.bundleBaseDir = argv[++i];
    else if (a === "--unkernel-dir" && i + 1 < argv.length) opts.unkernelDir = argv[++i];
    else if (a === "--out-dir" && i + 1 < argv.length) opts.outDir = argv[++i];
    else if (a === "--secs" && i + 1 < argv.length) opts.secs = Number(argv[++i]);
    else if (a === "--mem" && i + 1 < argv.length) opts.memMiB = Number(argv[++i]);
    else if (a === "--program" && i + 1 < argv.length) opts.program = argv[++i];
    else if (a === "--click" && i + 1 < argv.length) opts.clickSpec = argv[++i];
    else if (a === "--every" && i + 1 < argv.length) opts.everySecs = Number(argv[++i]);
    else if (a === "--enable-sound-tap") opts.enableSoundTap = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

/**
 * Builds a temp overlay containing the patched x86-game-page.js without ever
 * modifying unkernelDir. Returns hashes proving the source file is untouched.
 */
export function createSoundTapOverlay(unkernelDir) {
  const absUnkernel = resolve(unkernelDir);
  const srcPage = join(absUnkernel, "test/vk/x86-game-page.js");
  if (!existsSync(srcPage)) {
    throw new Error(`x86-game-page.js not found under unkernelDir: ${srcPage}`);
  }
  const originalBefore = readFileSync(srcPage, "utf8");
  const originalShaBefore = sha256File(srcPage);
  const patched = patchGamePageWithAudioTap(originalBefore);
  const overlayDir = mkdtempSync(join(tmpdir(), "kw-vk-overlay-"));
  const patchedPagePath = join(overlayDir, "x86-game-page.js");
  writeFileSync(patchedPagePath, patched, "utf8");
  const originalShaAfter = sha256File(srcPage);
  if (originalShaBefore !== originalShaAfter) {
    rmSync(overlayDir, { recursive: true, force: true });
    throw new Error("unkernel x86-game-page.js mutated unexpectedly");
  }
  return {
    overlayDir,
    srcPage,
    patchedPagePath,
    originalSha256: originalShaBefore,
    patchedSha256: sha256File(patchedPagePath),
    cleanup() {
      rmSync(overlayDir, { recursive: true, force: true });
    },
  };
}

function defaultSpawnRun(gameCheckArgs, unkernelDir, outDir, overlay) {
  return new Promise((resolveRun) => {
    const env = { ...process.env };
    if (overlay) env.KW_GAME_PAGE_OVERLAY = overlay.patchedPagePath;
    const child = spawn(process.execPath, gameCheckArgs, {
      cwd: unkernelDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code, signal) => {
      const reportPath = outDir ? join(outDir, "result.json") : null;
      let parsed = null;
      if (reportPath && existsSync(reportPath)) {
        try { parsed = JSON.parse(readFileSync(reportPath, "utf8")); } catch { parsed = null; }
      }
      resolveRun({
        leakedProcesses: 0,
        leakedPages: 0,
        report: {
          exit: { timedOut: signal === "SIGTERM" || signal === "SIGKILL", code, clean: code === 0 && !signal },
          rendererInfo: parsed?.rendererInfo ?? "",
          guestLog: parsed?.guestLog ?? stdout,
          wayland: parsed?.wayland ?? null,
          beforeFrame: parsed?.beforeFrame ?? null,
          afterFrame: parsed?.afterFrame ?? null,
          captureShaders: parsed?.captureShaders ?? countCaptureShaderRefusals(outDir),
          ...(parsed?.stats !== undefined ? { stats: parsed.stats } : {}),
          ...(parsed?.audio !== undefined ? { audio: parsed.audio } : {}),
          stderr,
        },
      });
    });
  });
}

export async function runLiveBundle(opts, spawnRun = defaultSpawnRun) {
  if (!opts.bundleManifest) {
    throw new Error("--bundle-manifest is required");
  }
  const manifest = loadAndVerifyBundleManifest(opts.bundleManifest, opts.bundleBaseDir ?? null);
  const gameCheckScript = opts.unkernelDir
    ? join(resolve(opts.unkernelDir), "test/vk/x86-game-check.mjs")
    : "test/vk/x86-game-check.mjs";

  let overlay = null;
  try {
    if (opts.enableSoundTap) {
      if (!opts.unkernelDir) {
        throw new Error("--unkernel-dir is required when --enable-sound-tap is set");
      }
      overlay = createSoundTapOverlay(opts.unkernelDir);
    }

    const baseCfg = {
      bundleManifest: opts.bundleManifest,
      bundleBaseDir: opts.bundleBaseDir,
      gameCheckScript,
      outDir: opts.outDir ?? undefined,
      secs: opts.secs ?? undefined,
      memMiB: opts.memMiB ?? undefined,
      program: opts.program ?? undefined,
      clickSpec: opts.clickSpec ?? undefined,
      everySecs: opts.everySecs ?? undefined,
    };

    const plan = [1, 2].map((idx) => ({
      run: idx,
      args: buildGameCheckArgs({
        ...baseCfg,
        outDir: baseCfg.outDir ? `${baseCfg.outDir}/run-${idx}` : undefined,
      }),
      soundTapOverlay: overlay ? overlay.patchedPagePath : null,
    }));

    if (opts.dryRun) {
      return {
        mode: "dry_run",
        ok: true,
        manifestPath: manifest.manifestPath,
        verifiedHashes: manifest.verifiedHashes,
        enableSoundTap: opts.enableSoundTap,
        overlay: overlay
          ? {
              patchedPagePath: overlay.patchedPagePath,
              originalSha256: overlay.originalSha256,
              patchedSha256: overlay.patchedSha256,
              unkernelUntouched: true,
            }
          : null,
        plan,
      };
    }

    const result = await runDualBrowserCheck(
      baseCfg,
      (idx, args) => spawnRun(args, opts.unkernelDir ?? process.cwd(), baseCfg.outDir ? `${baseCfg.outDir}/run-${idx}` : null, overlay),
      { requireAudio: opts.enableSoundTap },
    );
    return {
      mode: "live",
      verifiedHashes: manifest.verifiedHashes,
      enableSoundTap: opts.enableSoundTap,
      ...result,
    };
  } finally {
    if (overlay) overlay.cleanup();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  runLiveBundle(opts)
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      if (res.mode === "dry_run" && res.ok) {
        console.log(`VK_LIVE_BUNDLE_DRY_RUN=PASS sound_tap=${res.enableSoundTap ? 1 : 0} runs=${res.plan.length}`);
      }
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(`VK_LIVE_BUNDLE_ERR=${err?.message || err}`);
      process.exit(1);
    });
}
