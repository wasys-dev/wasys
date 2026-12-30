# Open MIT 64-Bit Windows PE Arcade Game (`open_pe64_arcade.exe`, Z3)

Tiny (`< 100 KB`), 100% MIT-licensed, zero-asset **PE32+ (`x86-64`) Breakout / Paddle-Ball** game designed as an open, redistributable Step-2a playable target under Wine64 + `winewayland.drv` + `winealsa.drv`.

- **Graphics**: 320×240 32-bit `CreateDIBSection` software framebuffer (zero GPU feature-gating risk), optional `--renderer opengl`.
- **Gameplay**: 6×3 brick grid, moving ball, cyan paddle controlled by real Win32 keyboard (`WM_KEYDOWN` Left/Right/A/D) or mouse move, live score, per-frame FNV-1a framebuffer hashes.
- **Audio**: Dynamic `winmm.dll` `waveOut` SFX using bounded `WHDR_DONE && !WHDR_INQUEUE` completion draining, timeout `waveOutReset`, checked `waveOutUnprepareHeader`/`waveOutClose`, and zero-UAF buffer ownership (never frees queued buffers).
- **CI Mode**: `--scripted-play --frames 36` emits `OPEN_GAME_INIT`, `OPEN_GAME_FRAME_STATS`, `OPEN_GAME_INPUT`, `OPEN_GAME_AUDIO`, `OPEN_GAME_EXIT`.
- **Scope**: Host-control CI verification only (`scope=ci_debian_trixie_wine64_zero_x11_control_only`, `perfClaimAllowed=false`). Zero guest Wine/browser runners here.
