# Third-Party Notices

`wasys` is licensed under the MIT License (`LICENSE`). It reuses only MIT-licensed JavaScript/TypeScript SDK modules from `pithings/unkernel` (`js/`), and ships zero GPL source code or GPL binaries.

## `pithings/unkernel` (MIT License)

The following files in `src/core/` and helpers in `src/node.ts`, `src/web.ts`, and `src/core/load.ts` are reused or adapted from the MIT-licensed JavaScript SDK (`js/`) of [pithings/unkernel](https://github.com/pithings/unkernel):

- `src/core/posix-fs.ts` (from `js/core/fs.ts`)
- `src/core/memfs.ts` (from `js/core/memfs.ts`)
- `src/core/simd.ts` (from `js/core/simd.ts`, `Copyright (C) 2026 mizchi`, `Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>`)
- `src/core/zero-scan.ts` (from `js/core/zero-scan.ts`)
- `src/core/kwsparse.ts` (from `js/core/kwsparse.ts`)
- `src/core/console.ts` (from `js/core/console.ts`)
- `src/core/console-ring.ts` (from `js/core/console-ring.ts`)
- `src/core/virtio.ts` (from `js/core/virtio.ts`)
- `src/core/virtio-display.ts` (from `js/core/display.ts`)
- `src/core/virtio-gpu.ts` (from `js/core/virtio-gpu.ts`)
- `src/core/gl-gpu.ts` (from `js/core/gl-gpu.ts`)
- `src/core/vk-host.ts` (from `js/core/vk-host.ts`)
- `src/core/vk-exec.ts` (from `js/core/vk-exec.ts`)
- `src/core/vk-shader.ts` (from `js/core/vk-shader.ts`)
- `src/core/sound.ts` (from `js/core/sound.ts`)
- `src/core/block.ts` (from `js/core/block.ts`)
- `src/core/opfs-disk.ts` (from `js/core/opfs-disk.ts`)
- `src/core/virtio-input.ts` (from `js/core/input.ts`)
- `src/core/kremap.ts` (from `js/core/kremap.ts`)
- `src/core/kpatch.ts` (from `js/core/kpatch.ts`)
- `src/core/vsock-protocol.ts` (from `js/core/vsock.ts`)
- `src/core/tty.ts` (from `js/core/tty.ts`)
- `src/core/9p.ts` (from `js/core/9p.ts`)
- `src/core/mounts.ts` (from `js/core/mounts.ts`)
- `src/core/commands.ts` (from `js/core/commands.ts`)
- `src/core/va.ts` (from `js/core/va.ts`)
- `src/core/vk.ts` (from `js/core/vk.ts`)
- `src/core/gl.ts` (from `js/core/gl.ts`)
- `src/core/tailscale/*.ts` (`bytes.ts`, `client.ts`, `control-hpack.ts`, `control-netmap.ts`, `control-noise.ts`, `control-types.ts`, `control.ts`, `crypto.ts`, `derp.ts`, `disco.ts`, `filter.ts`, `guest.ts`, `h2.ts`, `peers.ts`, `wireguard.ts`)
- `src/core/tailscale-load.ts` (from `js/core/tailscale-load.ts`)
- `src/core/wasi-exec.ts` (from `js/core/wasi-exec.ts`)
- `src/core/distro.ts` (from `js/core/distro.ts`)
- `src/core/support.ts` (from `js/core/support.ts`)
- `src/core/http.ts` (from `js/core/http.ts`)
- `src/core/input-codes.ts` (from `js/core/input.ts`)
- `src/core/display-pixels.ts` (from `js/core/display.ts`)
- `src/core/sound-pcm.ts` (from `js/core/sound.ts`)
- `src/core/sound-ring.ts` (from `js/core/sound-ring.ts`)
- `src/core/sound-in-ring.ts` (from `js/core/sound-in-ring.ts`)
- `src/core/camera-pixels.ts` (from `js/core/camera-pixels.ts`)
- `src/core/camera-chunks.ts` (from `js/core/camera-chunks.ts`)
- `src/core/camera-h264.ts` (from `js/core/camera-h264.ts`)
- `src/core/net-checksum.ts` (from `js/core/net-checksum.ts`)
- `src/core/net-tunnel.ts` (from `js/core/net-tunnel.ts`)
- `src/core/net.ts` (from `js/core/net.ts`)
- `src/core/net-policy.ts` (from `js/core/net-policy.ts`)
- `src/core/net-fetch.ts` (from `js/core/net-fetch.ts`)
- `src/core/net-wisp.ts` (from `js/core/net-wisp.ts`)
- `src/core/camera.ts` (from `js/core/camera.ts`)
- `src/core/va-codec.ts` (from `js/core/va-codec.ts`)
- `src/core/va-h264.ts` (from `js/core/va-h264.ts`)
- `src/core/va-hevc.ts` (from `js/core/va-hevc.ts`)
- `src/core/va-vp9.ts` (from `js/core/va-vp9.ts`)
- `src/core/va-av1.ts` (from `js/core/va-av1.ts`)
- `src/core/va-enc.ts` (from `js/core/va-enc.ts`)
- `src/core/vk-formats.ts` (from `js/core/vk-formats.ts`)
- `src/core/wasi-program.ts` (from `js/core/wasi-program.ts`)
- `src/core/tty-protocol.ts` (from `js/core/tty.ts`)
- `src/core/bluetooth-gatt.ts` (from `js/core/bluetooth-gatt.ts`)
- `src/core/bluetooth.ts` (from `js/core/bluetooth.ts`)
- `src/core/bluetooth-le.ts` (from `js/core/bluetooth-le.ts`)
- `src/core/serial.ts` (from `js/core/serial.ts`)
- `src/core/usb.ts` (from `js/core/usb.ts`)
- `src/core/usb-fake.ts` (from `js/core/usb-fake.ts`)
- `src/core/shm.ts` (from `js/core/shm.ts`)
- `src/core/gl-stream.ts` (from `js/core/gl-stream.ts`)
- `src/core/ws.ts` (from `js/core/ws.ts`)
- `src/core/output.ts` (from `js/core/output.ts`)
- `src/core/profile.ts` (from `js/core/profile.ts`)
- `src/node/net.ts` (from `js/node/net.ts`)
- `src/node/camera.ts` (from `js/node/camera.ts`)
- `src/node/posix-nodefs.ts` (from `js/node/nodefs.ts`)
- `src/node/sound.ts` (from `js/node/sound.ts`)
- `src/node/fd-read.ts` (from `js/node/fd-read.ts`)
- `src/node/sampler.ts` (from `js/node/sampler.ts`)
- `src/node/distro-fetch.ts` (from `js/node/distro-fetch.ts`)
- `src/node/tailscale-args.ts` (from `js/node/tailscale-args.ts`)
- `src/node/wasi.ts` (from `js/node/wasi.ts`)
- `src/node/wasi-entry.ts` (from `js/node/wasi-entry.ts`)
- `src/node/disk.ts` (from `js/node/disk.ts`)
- `src/web/serial.ts` (from `js/web/serial.ts`)
- `src/web/bluetooth.ts` (from `js/web/bluetooth.ts`)
- `src/web/usb.ts` (from `js/web/usb.ts`)
- `src/web/user-media.ts` (from `js/web/user-media.ts`)
- `src/web/camera-encoder.ts` (from `js/web/camera-encoder.ts`)
- `src/web/camera.ts` (from `js/web/camera.ts`)
- `src/web/audio.ts` (from `js/web/audio.ts`)
- `src/web/audio-in.ts` (from `js/web/audio-in.ts`)
- `src/web/opfs.ts` (from `js/web/opfs.ts`)
- `src/web/wasi.ts` (from `js/web/wasi.ts`)
- `src/web/web-wasi-entry.ts` (from `js/web/web-wasi-entry.ts`)
- `src/web/disk.ts` (from `js/web/disk.ts`)
- `src/web/memory.ts` (from `js/web/memory.ts`)
- `src/core/devices-registry.ts` (from `js/core/devices.ts`)
- `src/node/devices.ts` (from `js/node/devices.ts`)
- `src/web/devices.ts` (from `js/web/devices.ts`)
- `src/core/kernel-snapshot.ts` (from `js/core/snapshot.ts`)
- `src/core/wasi-host.ts` (from `js/core/wasi.ts`)
- `src/core/cpu.ts` (from `js/core/cpu.ts`)
- `src/core/worker-protocol.ts` (from `js/core/worker-protocol.ts`)
- `src/core/worker-shared.ts` (from `js/core/worker-shared.ts`)
- `src/core/worker-devices.ts` (from `js/core/worker-devices.ts`)
- `src/node/platform.ts`, `src/web/platform.ts` (from `js/node/platform.ts`, `js/web/platform.ts`)
- `src/node/cpu-entry.ts`, `src/web/web-cpu-entry.ts` (from `js/node/cpu-entry.ts`, `js/web/web-cpu-entry.ts`)
- `src/core/worker-serve.ts`, `src/node/worker-entry.ts`, `src/web/web-worker-entry.ts` (from `js/core/worker-serve.ts`, `js/node/worker-entry.ts`, `js/web/web-worker-entry.ts`)
- `src/node/worker.ts` (from `js/node/worker.ts`)
- `src/node/cpu.ts` (from `js/node/cpu.ts`)
- `src/web/worker.ts` (from `js/web/worker.ts`)
- `src/web/cpu.ts` (from `js/web/cpu.ts`)
- `src/core/worker-host.ts` (adapted from `js/core/worker-host.ts` / `WorkerProtocol`)
- `src/cli.ts` (adapted from `js/cli.ts`)
- `src/jspi.d.ts` (from `js/jspi.d.ts`)
- `src/core/jit-host.ts` (adapted from `js/core/jit.ts`: capability probes, GC nudge tracker, and compile-cost hysteresis)
- `src/core/boot-types.ts` (adapted from `js/core/instance.ts` / `js/core/create-kernel.ts`)
- `src/core/kernel.ts` (`zram`/`zswap` boot cmdline alignment from `js/core/instance.ts`)
- `src/node/cli-imports.ts` (adapted from `js/node/cli-imports.ts`)

```text
MIT License

Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
