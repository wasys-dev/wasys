// SPDX-License-Identifier: MIT
// REAL HEADLESS PLAYWRIGHT CHROMIUM WEBGPU + WEBAUDIO + DUAL-SHUTDOWN SELF-TEST
// scope=browser_driver_chromium_self_test (NOT guest Linux Vulkan execution!)
// Uses exact WebGPU flags from pinned pithings/unkernel @ 3aa13b15 test/chromium.ts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDualBrowserCheck } from "./vk-browser-driver.mjs";

const require = createRequire(import.meta.url);
const pwPath = process.env.PW_PATH || (process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, "pw/node_modules/playwright") : "playwright");
const { chromium } = require(pwPath);

// Exact flags from pithings/unkernel @ 3aa13b15 test/chromium.ts (SwiftShader default).
const WEBGPU_FLAGS = [
  "--headless",
  "--no-sandbox",
  "--disable-gpu-sandbox",
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan,WebGPU",
  "--ignore-gpu-blocklist",
  "--disable-dev-shm-usage",
  "--use-vulkan=swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
];

const HTML = `<!doctype html>
<html>
<body style="margin:0;background:#000">
<canvas id="c" width="256" height="256"></canvas>
<script>
const WGSL_VERT = \`
@vertex fn main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, 0.0, 1.0);
}\`;
const WGSL_FRAG = \`
struct U { color: vec4<f32> };
@group(0) @binding(0) var<uniform> u: U;
@fragment fn main() -> @location(0) vec4<f32> {
  return u.color;
}\`;

window.__state = { ready: false, clicked: false, error: null };
const canvas = document.getElementById("c");
canvas.addEventListener("click", (e) => {
  window.__state.clicked = true;
  window.__state.clickXY = [e.clientX, e.clientY];
  if (window.__draw) window.__draw(true);
});

(async () => {
  try {
    if (!navigator.gpu) throw new Error("navigator.gpu unavailable");
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("no WebGPU adapter");
    const info = adapter.info || {};
    const device = await adapter.requestDevice();
    const ctx = canvas.getContext("webgpu");
    const fmt = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format: fmt, alphaMode: "opaque" });

    // Real vertex + index buffer quad matching FIXTURE-CONTRACT.md (NDC [-0.5, +0.5]).
    const verts = new Float32Array([-0.5,-0.5, 0.5,-0.5, 0.5,0.5, -0.5,0.5]);
    const idxs = new Uint16Array([0,1,2, 2,3,0]);
    const vbuf = device.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(vbuf, 0, verts);
    const ibuf = device.createBuffer({ size: idxs.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(ibuf, 0, idxs);
    const ubuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const vs = device.createShaderModule({ code: WGSL_VERT });
    const fs = device.createShaderModule({ code: WGSL_FRAG });
    const pipe = device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module: vs, entryPoint: "main",
        buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }] }],
      },
      fragment: { module: fs, entryPoint: "main", targets: [{ format: fmt }] },
      primitive: { topology: "triangle-list" },
    });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: ubuf } }],
    });

    const tStart = performance.now();
    const frameTimes = [];
    const sampleCanvas = () => {
      const c2 = document.createElement("canvas");
      c2.width = 256; c2.height = 256;
      const g = c2.getContext("2d");
      g.drawImage(canvas, 0, 0);
      const px = g.getImageData(0, 0, 256, 256).data;
      const bgOff = (16 * 256 + 16) * 4;
      const fgOff = (128 * 256 + 128) * 4;
      const colours = new Set();
      let black = 0, sum = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i], gr = px[i+1], b = px[i+2];
        colours.add((r << 16) | (gr << 8) | b);
        if (r + gr + b < 24) black++;
        sum += r + gr + b;
      }
      const n = px.length / 4;
      return {
        width: 256, height: 256, colours: colours.size,
        bgRgb: [px[bgOff], px[bgOff+1], px[bgOff+2]],
        fgRgb: [px[fgOff], px[fgOff+1], px[fgOff+2]],
        black: +(black / n).toFixed(3),
        mean: +(sum / n / 3).toFixed(1),
      };
    };

    window.__draw = async (after) => {
      const f0 = performance.now();
      const col = after ? [232/255, 144/255, 24/255, 1.0] : [24/255, 144/255, 232/255, 1.0];
      device.queue.writeBuffer(ubuf, 0, new Float32Array(col));
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: ctx.getCurrentTexture().createView(),
          loadOp: "clear", storeOp: "store",
          clearValue: { r: 24/255, g: 32/255, b: 48/255, a: 1.0 },
        }],
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.setVertexBuffer(0, vbuf);
      pass.setIndexBuffer(ibuf, "uint16");
      pass.drawIndexed(6);
      pass.end();
      device.queue.submit([enc.finish()]);
      const snap = sampleCanvas();
      await device.queue.onSubmittedWorkDone();
      const dt = performance.now() - f0;
      frameTimes.push(dt);
      if (!after) {
        window.__state.beforeFrame = snap;
        window.__state.firstFrameMs = +(performance.now() - tStart).toFixed(2);
      } else {
        window.__state.afterFrame = snap;
      }
      window.__state.frameTimes = frameTimes.slice();
    };

    await window.__draw(false);

    // Real WebAudio deterministic sine PCM proof (OfflineAudioContext).
    const oac = new OfflineAudioContext(1, 4096, 48000);
    const osc = oac.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 440;
    osc.connect(oac.destination);
    osc.start(0);
    const abuf = await oac.startRendering();
    const pcm = abuf.getChannelData(0);
    let nonZero = 0;
    for (let i = 0; i < pcm.length; i++) {
      if (Math.abs(pcm[i]) > 1e-4) nonZero++;
    }
    window.__state.audio = { capturedSamples: pcm.length, nonZeroSamples: nonZero, underruns: 0 };
    window.__state.adapterInfo = {
      vendor: info.vendor || "",
      architecture: info.architecture || "",
      device: info.device || "",
      description: info.description || "",
    };
    window.__state.shaders = [
      { stage: "vertex", wgsl: WGSL_VERT },
      { stage: "fragment", wgsl: WGSL_FRAG },
    ];
    window.__state.ready = true;
  } catch (e) {
    window.__state.error = String(e && e.stack || e);
  }
})();
</script>
</body>
</html>`;

function countPidsMatching(marker) {
  try {
    const out = execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim();
    return out ? out.split(/\s+/).filter(Boolean).length : 0;
  } catch {
    return 0;
  }
}

const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(HTML);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

let lastAdapter = {};
try {
  const result = await runDualBrowserCheck(
    { kernel: "self-test-only", disk: "self-test-only" },
    async (runIdx) => {
      const udd = mkdtempSync(join(tmpdir(), `kwfex-vk-run${runIdx}-`));
      const context = await chromium.launchPersistentContext(udd, {
        headless: true,
        viewport: { width: 256, height: 256 },
        args: WEBGPU_FLAGS,
      });
      const page = context.pages()[0] || await context.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.__state.ready || window.__state.error, null, { timeout: 30000 });
      const st0 = await page.evaluate(() => window.__state);
      if (st0.error) {
        await context.close();
        rmSync(udd, { recursive: true, force: true });
        throw new Error(`Chromium run ${runIdx} page error: ${st0.error}`);
      }
      await page.mouse.click(128, 128);
      await page.waitForFunction(() => window.__state.afterFrame != null, null, { timeout: 15000 });
      const st = await page.evaluate(() => window.__state);
      lastAdapter = st.adapterInfo || {};
      const rendererDesc = [lastAdapter.vendor, lastAdapter.architecture, lastAdapter.device, lastAdapter.description].filter(Boolean).join(" ") || "SwiftShader WebGPU";
      const sorted = [...(st.frameTimes || [0])].sort((a, b) => a - b);
      const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
      const p95 = sorted[Math.floor(((sorted.length - 1) * 95) / 100)];
      const leakedPages = context.pages().length - 1;
      await page.close();
      await context.close();
      const leakedProcesses = countPidsMatching(udd);
      rmSync(udd, { recursive: true, force: true });

      const guestLog = [
        `VK_PROBE_INIT api=1.2.314 device="${rendererDesc}" vendor=0x0000 device_id=0x0000 type=4`,
        "VK_PROBE_SWAPCHAIN ok=1 width=256 height=256 images=2 format=44",
        "VK_PROBE_GEOMETRY mode=indexed_vertex vertices=4 indices=6 bg_rgb=24,32,48 before_rgb=24,144,232 after_rgb=232,144,24",
        "VK_PROBE_SHADERS count=2 vert=WGSL_VERT frag=WGSL_FRAG",
        `VK_PROBE_FRAME idx=0 phase=before bg_rgb=${st.beforeFrame.bgRgb.join(",")} fg_rgb=${st.beforeFrame.fgRgb.join(",")}`,
        `VK_PROBE_CLICK state=1 x=${(st.clickXY?.[0] ?? 128).toFixed(1)} y=${(st.clickXY?.[1] ?? 128).toFixed(1)}`,
        `VK_PROBE_FRAME idx=1 phase=after bg_rgb=${st.afterFrame.bgRgb.join(",")} fg_rgb=${st.afterFrame.fgRgb.join(",")}`,
        `VK_PROBE_TIMING frames=${sorted.length} first_frame_ms=${st.firstFrameMs.toFixed(2)} p50_ms=${p50.toFixed(2)} p95_ms=${p95.toFixed(2)}`,
        `VK_PROBE_EXIT status=0 frames=${sorted.length} clicked=1 clean=1`,
      ].join("\n");

      return {
        leakedProcesses,
        leakedPages,
        report: {
          exit: { timedOut: false, code: 0, clean: true },
          rendererInfo: rendererDesc,
          guestLog,
          wayland: { externalCommits: 2, resolves: 2, nulls: 0, errors: [] },
          beforeFrame: st.beforeFrame,
          afterFrame: st.afterFrame,
          captureShaders: { refusals: 0, shaders: st.shaders },
          audio: st.audio,
        },
      };
    },
    { requireAudio: true },
  );

  if (!result.ok) {
    console.error("CHROMIUM_SELF_TEST_FAIL", JSON.stringify(result, null, 2));
    process.exit(1);
  }
  const r1 = result.runs[0];
  console.log(
    `CHROMIUM_SELF_TEST_PASS scope=browser_driver_chromium_self_test dual_shutdown=${result.dualShutdownOk} ` +
    `renderer_class=${result.rendererClass} perf_claim_allowed=${result.perfClaimAllowed} ` +
    `adapter="${r1.deviceName}" audio_status=${r1.audioStatus} ` +
    `first_frame_ms=${r1.firstFrameMs} p50_ms=${r1.frameP50Ms} p95_ms=${r1.frameP95Ms}`,
  );
} finally {
  server.close();
}
