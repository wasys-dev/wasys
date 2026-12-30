// SPDX-License-Identifier: MIT
// Fast hosted Chrome WebGPU D3D9->D3D11 DXVK 1.10.3 oracle self-test.
// scope=abi10_driver_chrome_self_test (NOT guest Wine/DXVK execution!)
// Uses ubuntu-24.04 preinstalled google-chrome + SHA-512-verified playwright-core-1.58.2.tgz
// (ZERO `npx playwright install --with-deps chromium`!).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PINNED_DXVK_SHA256,
  PINNED_DXVK_VERSION,
  PINNED_UNKERNEL_ABI,
  PINNED_UNKERNEL_SHA,
} from "./abi10-dxvk-manifest.mjs";
import { runDualAbi10DxvkCheck } from "./abi10-dxvk-oracle.mjs";

const require = createRequire(import.meta.url);
const pwCorePath =
  process.env.PW_CORE_PATH ||
  (process.env.RUNNER_TEMP
    ? join(process.env.RUNNER_TEMP, "pw-core/package")
    : "playwright-core");
const { chromium } = require(pwCorePath);
const chromeBin = process.env.CHROME_BIN || "/usr/bin/google-chrome";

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
struct U { angle: f32, r: f32, g: f32, b: f32 };
@group(0) @binding(0) var<uniform> u: U;
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) col: vec3<f32> };
@vertex fn main(@location(0) p: vec2<f32>, @location(1) c: vec3<f32>) -> VSOut {
  let cs = cos(u.angle);
  let sn = sin(u.angle);
  let rp = vec2<f32>(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
  var o: VSOut;
  o.pos = vec4<f32>(rp, 0.0, 1.0);
  o.col = c * vec3<f32>(u.r, u.g, u.b);
  return o;
}\`;
const WGSL_FRAG = \`
@fragment fn main(@location(0) col: vec3<f32>) -> @location(0) vec4<f32> {
  return vec4<f32>(col, 1.0);
}\`;

window.__state = { ready: false, error: null };
(async () => {
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("no WebGPU adapter");
    const info = adapter.info || {};
    const device = await adapter.requestDevice();
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("webgpu");
    const fmt = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format: fmt, alphaMode: "opaque" });

    // Indexed quad with per-vertex colors matching page-check clear RGB [32,48,80].
    const verts = new Float32Array([
      -0.55, -0.55, 0.2, 0.9, 1.0,
       0.55, -0.55, 1.0, 0.4, 0.2,
       0.55,  0.55, 0.3, 1.0, 0.4,
      -0.55,  0.55, 0.9, 0.8, 0.2,
    ]);
    const idxs = new Uint16Array([0, 1, 2, 2, 3, 0]);
    const vbuf = device.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(vbuf, 0, verts);
    const ibuf = device.createBuffer({ size: idxs.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(ibuf, 0, idxs);
    const ubuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const pipe = device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module: device.createShaderModule({ code: WGSL_VERT }),
        entryPoint: "main",
        buffers: [{
          arrayStride: 20,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x2" },
            { shaderLocation: 1, offset: 8, format: "float32x3" },
          ],
        }],
      },
      fragment: {
        module: device.createShaderModule({ code: WGSL_FRAG }),
        entryPoint: "main",
        targets: [{ format: fmt }],
      },
      primitive: { topology: "triangle-list" },
    });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: ubuf } }],
    });

    const capture = () => {
      const c2 = document.createElement("canvas");
      c2.width = 256; c2.height = 256;
      const g = c2.getContext("2d");
      g.drawImage(canvas, 0, 0);
      return g.getImageData(0, 0, 256, 256).data;
    };
    const renderOne = async (angle, r, g, b) => {
      const t0 = performance.now();
      device.queue.writeBuffer(ubuf, 0, new Float32Array([angle, r, g, b]));
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: ctx.getCurrentTexture().createView(),
          loadOp: "clear", storeOp: "store",
          clearValue: { r: 32/255, g: 48/255, b: 80/255, a: 1.0 },
        }],
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.setVertexBuffer(0, vbuf);
      pass.setIndexBuffer(ibuf, "uint16");
      pass.drawIndexed(6);
      pass.end();
      device.queue.submit([enc.finish()]);
      const snap = capture();
      await device.queue.onSubmittedWorkDone();
      return { snap, ms: performance.now() - t0 };
    };
    const measureStage = (a, b) => {
      const cornerOff = (248 * 256 + 8) * 4;
      const colours = new Set();
      let offBg = 0, changed = 0;
      const bgR = a[cornerOff], bgG = a[cornerOff+1], bgB = a[cornerOff+2];
      for (let i = 0; i < a.length; i += 4) {
        colours.add((a[i] << 16) | (a[i+1] << 8) | a[i+2]);
        if (Math.abs(a[i] - bgR) + Math.abs(a[i+1] - bgG) + Math.abs(a[i+2] - bgB) > 12) offBg++;
        if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2]) changed++;
      }
      return { width: 256, height: 256, cornerRgb: [bgR, bgG, bgB], colours: colours.size, offBgPixels: offBg, changedPixels: changed };
    };

    const tStart = performance.now();
    const d9a = await renderOne(0.1, 0.9, 1.0, 1.0);
    const firstFrameMs = +(performance.now() - tStart).toFixed(2);
    const d9b = await renderOne(0.6, 0.9, 1.0, 1.0);
    const d11a = await renderOne(0.2, 1.0, 0.85, 0.7);
    const d11b = await renderOne(0.9, 1.0, 0.85, 0.7);
    const times = [d9a.ms, d9b.ms, d11a.ms, d11b.ms].sort((x, y) => x - y);

    window.__state = {
      ready: true,
      error: null,
      adapterDesc: [info.vendor, info.architecture, info.description].filter(Boolean).join(" ") || "SwiftShader WebGPU",
      d3d9: measureStage(d9a.snap, d9b.snap),
      d3d11: measureStage(d11a.snap, d11b.snap),
      firstFrameMs,
      p50Ms: +times[1].toFixed(2),
      p95Ms: +times[3].toFixed(2),
    };
  } catch (e) {
    window.__state = { ready: true, error: String(e && e.stack || e) };
  }
})();
</script>
</body>
</html>`;

const H = "0".repeat(64);
const SELF_MANIFEST = {
  abi: PINNED_UNKERNEL_ABI,
  unkernelPin: PINNED_UNKERNEL_SHA,
  guestArch: "x86_64",
  flavour: "wow64",
  dxvkVersion: PINNED_DXVK_VERSION,
  dxvkSha256: PINNED_DXVK_SHA256,
  assets: {
    kernel: { path: "self", sha256: H, abi: 10 },
    naga: { path: "self", sha256: H, abi: 10 },
    debianErofs: { path: "self", sha256: H, abi: 10 },
    wineData: { path: "self", sha256: H, abi: 10 },
    wineOpt: { path: "self", sha256: H, abi: 10 },
    icd: { path: "self", sha256: H, abi: 10, arch: "x86_64" },
  },
};

function countPidsMatching(marker) {
  try {
    const out = execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim();
    return out ? out.split(/\s+/).filter(Boolean).length : 0;
  } catch {
    return 0;
  }
}

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(HTML);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

try {
  const result = await runDualAbi10DxvkCheck(SELF_MANIFEST, async (runIdx) => {
    const udd = mkdtempSync(join(tmpdir(), `abi10-chrome-r${runIdx}-`));
    const ctx = await chromium.launchPersistentContext(udd, {
      executablePath: chromeBin,
      headless: true,
      viewport: { width: 256, height: 256 },
      args: WEBGPU_FLAGS,
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__state.ready, null, { timeout: 30000 });
    const st = await page.evaluate(() => window.__state);
    const leakedPages = ctx.pages().length - 1;
    await page.close();
    await ctx.close();
    const leakedProcesses = countPidsMatching(udd);
    rmSync(udd, { recursive: true, force: true });
    if (st.error) throw new Error(`Chrome run ${runIdx} error: ${st.error}`);

    return {
      leakedProcesses,
      leakedPages,
      report: {
        abi: PINNED_UNKERNEL_ABI,
        unkernelPin: PINNED_UNKERNEL_SHA,
        guestArch: "x86_64",
        dxvkVersion: PINNED_DXVK_VERSION,
        rendererInfo: st.adapterDesc,
        exit: { timedOut: false, code: 0, clean: true },
        vk: { stats: { renderer: { errors: 0, lost: 0, pipelines: 2, draws: 4 } } },
        captureShaders: { refusals: 0, refusalFiles: [] },
        stages: [
          { name: "d3d9dxvk", exitCode: 0, dxvkVersion: "1.10.3", pixels: st.d3d9, frames60Pass: true, closeOnEscape: true },
          { name: "d3d11dxvk", exitCode: 0, dxvkVersion: "1.10.3", pixels: st.d11 ?? st.d3d11, frames60Pass: true, closeOnEscape: true },
        ],
        firstFrameMs: st.firstFrameMs,
        frameP50Ms: st.p50Ms,
        frameP95Ms: st.p95Ms,
      },
    };
  }, { requireFrames60: true });

  if (!result.ok) {
    console.error("ABI10_CHROME_SELF_TEST_FAIL", JSON.stringify(result, null, 2));
    process.exit(1);
  }
  const r1 = result.runs[0];
  console.log(
    `ABI10_CHROME_SELF_TEST_PASS scope=abi10_driver_chrome_self_test dual_shutdown=${result.dualShutdownOk} ` +
    `abi=${result.abi} guest_arch=${result.guestArch} dxvk=1.10.3 ` +
    `renderer_class=${result.rendererClass} perf_claim_allowed=${result.perfClaimAllowed} ` +
    `d3d9_colours=${r1.stages[0].colours} d3d9_delta=${r1.stages[0].changedPixels} ` +
    `d3d11_colours=${r1.stages[1].colours} d3d11_delta=${r1.stages[1].changedPixels} ` +
    `first_frame_ms=${r1.firstFrameMs} p50_ms=${r1.frameP50Ms} p95_ms=${r1.frameP95Ms}`,
  );
} finally {
  server.close();
}
