# Open MIT 64-Bit Windows PE Arcade Game (`open_pe64_arcade.exe`, Z3)

Tiny (`< 100 KB`), 100% MIT-licensed, zero-asset **PE32+ (`x86-64`) Breakout / Paddle-Ball** game designed as an open, redistributable Step-2a playable target under Wine64 + `winewayland.drv` + `winealsa.drv`.

- **Graphics**:
  - Default `--renderer gdi`: 320×240 32-bit `CreateDIBSection` software framebuffer (zero GPU feature-gating risk).
  - Optional `--renderer opengl`: WGL OpenGL 1.1+ (`glOrtho` + `GL_QUADS`) scene rendering with `glReadPixels` readback hashing and non-blank contrast check. Fails loudly if WGL initialization fails (no silent fallback).
- **Input & Gameplay**: 6×3 brick grid, moving ball, cyan paddle controlled by real Win32 keyboard (`WM_KEYDOWN` Left/Right/A/D, `VK_ESCAPE` to exit), mouse move (`WM_MOUSEMOVE`), and left-click (`WM_LBUTTONDOWN`), updating window title on score changes (`open_pe64_arcade score=N`).
- **Modes**:
  - `--scripted-play --frames 36`: deterministic self-driven verification.
  - `--interactive --max-frames N`: real external Win32 input mode (verified in CI by a separate `input_driver.exe` process sending `WM_MOUSEMOVE`, `WM_LBUTTONDOWN`/`UP`, `WM_KEYDOWN`/`UP` `VK_RIGHT`/`VK_LEFT`, polling title `score>=10`, and exiting via `VK_ESCAPE`).
- **Audio**: Dynamic `winmm.dll` `waveOut` SFX using bounded `WHDR_DONE && !WHDR_INQUEUE` completion draining, timeout `waveOutReset`, checked `waveOutUnprepareHeader`/`waveOutClose`, accurate `winmm=1` latch recorded before `FreeLibrary`, and zero-UAF buffer ownership (never frees queued buffers).
- **Scope**: Host-control CI verification only (`scope=ci_debian_trixie_wine64_zero_x11_control_only`, `perfClaimAllowed=false`). Zero guest Wine/browser runners here.
