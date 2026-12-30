// SPDX-License-Identifier: MIT
// Tiny redistributable open-source 64-bit Windows PE (PE32+) arcade game: Breakout / Paddle-Ball.
// Zero proprietary assets, zero Steam, zero GPU feature-gating risk (32-bit DIB software framebuffer
// + optional --renderer opengl). Audio uses dynamic winmm.dll waveOut with strict bounded
// WHDR_DONE && !WHDR_INQUEUE completion waiting and checked waveOutUnprepareHeader / waveOutClose.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <mmsystem.h>
#include <GL/gl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FB_W 320
#define FB_H 240
#define BRICK_COLS 6
#define BRICK_ROWS 3
#define BRICK_W 46
#define BRICK_H 14
#define BRICK_GAP 4
#define BRICK_OX 12
#define BRICK_OY 20
#define PADDLE_W 56
#define PADDLE_H 8
#define PADDLE_Y 216
#define BALL_SIZE 6
#define SFX_SLOTS 8
#define SFX_FRAMES 1200

typedef UINT (WINAPI *PFN_waveOutGetNumDevs)(void);
typedef MMRESULT (WINAPI *PFN_waveOutOpen)(LPHWAVEOUT, UINT, LPCWAVEFORMATEX, DWORD_PTR, DWORD_PTR, DWORD);
typedef MMRESULT (WINAPI *PFN_waveOutPrepareHeader)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutWrite)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutUnprepareHeader)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutReset)(HWAVEOUT);
typedef MMRESULT (WINAPI *PFN_waveOutClose)(HWAVEOUT);
typedef const char *(__cdecl *PFN_wine_get_version)(void);

typedef struct {
    HMODULE wm;
    PFN_waveOutGetNumDevs fn_num;
    PFN_waveOutOpen fn_open;
    PFN_waveOutPrepareHeader fn_prep;
    PFN_waveOutWrite fn_write;
    PFN_waveOutUnprepareHeader fn_unprep;
    PFN_waveOutReset fn_reset;
    PFN_waveOutClose fn_close;
    UINT devs;
    int opened;
    HWAVEOUT hwo;
    WAVEFORMATEX fmt;
    WAVEHDR hdrs[SFX_SLOTS];
    int16_t *bufs[SFX_SLOTS];
    int active[SFX_SLOTS];
    DWORD sfx_played;
    DWORD accepted_frames;
    DWORD completed_frames;
    int timed_out;
    int queued_leak;
    MMRESULT last_err;
    MMRESULT unprepare_err;
    MMRESULT close_err;
} SfxEngine;

typedef struct {
    uint32_t *pixels;
    HBITMAP dib;
    HDC mem_dc;
    HDC wnd_dc;
    HGLRC hglrc;
    int use_gl;
    int running;
    int scripted;
    int max_frames;
    int frame_count;
    int paddle_x;
    int paddle_x_start;
    int key_events;
    int key_left;
    int key_right;
    int ball_x;
    int ball_y;
    int ball_vx;
    int ball_vy;
    int bricks[BRICK_ROWS][BRICK_COLS];
    int bricks_hit;
    int score;
    int non_blank;
    uint64_t hashes[128];
    int distinct_hashes;
    double frame_ms[128];
    LARGE_INTEGER qpc_freq;
    SfxEngine sfx;
} GameState;

static GameState g_game;

static int hdr_done_dequeued(const WAVEHDR *h) {
    return (h->dwFlags & WHDR_DONE) && !(h->dwFlags & WHDR_INQUEUE);
}

static void sfx_init(SfxEngine *s) {
    memset(s, 0, sizeof(*s));
    s->wm = LoadLibraryA("winmm.dll");
    if (!s->wm) {
        s->last_err = (MMRESULT)GetLastError();
        return;
    }
    FARPROC fp;
    fp = GetProcAddress(s->wm, "waveOutGetNumDevs"); memcpy(&s->fn_num, &fp, sizeof(s->fn_num));
    fp = GetProcAddress(s->wm, "waveOutOpen"); memcpy(&s->fn_open, &fp, sizeof(s->fn_open));
    fp = GetProcAddress(s->wm, "waveOutPrepareHeader"); memcpy(&s->fn_prep, &fp, sizeof(s->fn_prep));
    fp = GetProcAddress(s->wm, "waveOutWrite"); memcpy(&s->fn_write, &fp, sizeof(s->fn_write));
    fp = GetProcAddress(s->wm, "waveOutUnprepareHeader"); memcpy(&s->fn_unprep, &fp, sizeof(s->fn_unprep));
    fp = GetProcAddress(s->wm, "waveOutReset"); memcpy(&s->fn_reset, &fp, sizeof(s->fn_reset));
    fp = GetProcAddress(s->wm, "waveOutClose"); memcpy(&s->fn_close, &fp, sizeof(s->fn_close));
    if (s->fn_num) s->devs = s->fn_num();
    if (s->devs > 0 && s->fn_open && s->fn_prep && s->fn_write && s->fn_unprep && s->fn_close) {
        s->fmt.wFormatTag = WAVE_FORMAT_PCM;
        s->fmt.nChannels = 2;
        s->fmt.nSamplesPerSec = 48000;
        s->fmt.wBitsPerSample = 16;
        s->fmt.nBlockAlign = (WORD)(s->fmt.nChannels * (s->fmt.wBitsPerSample / 8));
        s->fmt.nAvgBytesPerSec = s->fmt.nSamplesPerSec * s->fmt.nBlockAlign;
        s->last_err = s->fn_open(&s->hwo, WAVE_MAPPER, &s->fmt, 0, 0, CALLBACK_NULL);
        if (s->last_err == MMSYSERR_NOERROR && s->hwo) s->opened = 1;
    }
}

static void sfx_reap_slot(SfxEngine *s, int i) {
    if (!s->active[i]) return;
    if (!hdr_done_dequeued(&s->hdrs[i])) return;
    s->completed_frames += SFX_FRAMES;
    if (s->hdrs[i].dwFlags & WHDR_PREPARED) {
        MMRESULT u = s->fn_unprep(s->hwo, &s->hdrs[i], sizeof(s->hdrs[i]));
        if (u != MMSYSERR_NOERROR || (s->hdrs[i].dwFlags & WHDR_INQUEUE)) {
            s->queued_leak = 1;
            if (s->unprepare_err == MMSYSERR_NOERROR) s->unprepare_err = (u != MMSYSERR_NOERROR) ? u : WAVERR_STILLPLAYING;
            s->active[i] = 0;
            return; /* NEVER free a buffer still owned by driver! */
        }
    }
    free(s->bufs[i]);
    s->bufs[i] = NULL;
    memset(&s->hdrs[i], 0, sizeof(s->hdrs[i]));
    s->active[i] = 0;
}

static void sfx_play_tone(SfxEngine *s, int pitch_period) {
    if (!s->opened) return;
    int slot = -1;
    for (int i = 0; i < SFX_SLOTS; i++) {
        sfx_reap_slot(s, i);
        if (!s->active[i] && !s->bufs[i] && slot < 0) slot = i;
    }
    if (slot < 0) return;
    int16_t *pcm = (int16_t *)calloc((size_t)SFX_FRAMES * 2, sizeof(int16_t));
    if (!pcm) return;
    int per = pitch_period > 8 ? pitch_period : 80;
    for (int i = 0; i < SFX_FRAMES; i++) {
        int16_t v = (int16_t)(((i % per) < (per / 2) ? 1 : -1) * 6000);
        pcm[i * 2] = v;
        pcm[i * 2 + 1] = v;
    }
    s->bufs[slot] = pcm;
    memset(&s->hdrs[slot], 0, sizeof(s->hdrs[slot]));
    s->hdrs[slot].lpData = (LPSTR)pcm;
    s->hdrs[slot].dwBufferLength = SFX_FRAMES * s->fmt.nBlockAlign;
    MMRESULT r = s->fn_prep(s->hwo, &s->hdrs[slot], sizeof(s->hdrs[slot]));
    if (r != MMSYSERR_NOERROR) {
        s->last_err = r;
        free(pcm);
        s->bufs[slot] = NULL;
        return;
    }
    r = s->fn_write(s->hwo, &s->hdrs[slot], sizeof(s->hdrs[slot]));
    if (r != MMSYSERR_NOERROR) {
        s->last_err = r;
        MMRESULT u = s->fn_unprep(s->hwo, &s->hdrs[slot], sizeof(s->hdrs[slot]));
        if (u == MMSYSERR_NOERROR && !(s->hdrs[slot].dwFlags & WHDR_INQUEUE)) {
            free(pcm);
            s->bufs[slot] = NULL;
        } else {
            s->queued_leak = 1;
            if (s->unprepare_err == MMSYSERR_NOERROR) s->unprepare_err = (u != MMSYSERR_NOERROR) ? u : WAVERR_STILLPLAYING;
        }
        return;
    }
    s->active[slot] = 1;
    s->sfx_played++;
    s->accepted_frames += SFX_FRAMES;
}

static void sfx_shutdown(SfxEngine *s, DWORD timeout_ms) {
    if (s->opened && s->hwo) {
        DWORD start = GetTickCount();
        for (;;) {
            int pending = 0;
            for (int i = 0; i < SFX_SLOTS; i++) {
                sfx_reap_slot(s, i);
                if (s->active[i]) pending++;
            }
            if (!pending) break;
            if ((DWORD)(GetTickCount() - start) >= timeout_ms) {
                s->timed_out = 1;
                break;
            }
            Sleep(5);
        }
        if (s->timed_out && s->fn_reset) {
            (void)s->fn_reset(s->hwo);
            DWORD rstart = GetTickCount();
            for (;;) {
                int pending = 0;
                for (int i = 0; i < SFX_SLOTS; i++) {
                    if (s->active[i] && hdr_done_dequeued(&s->hdrs[i])) {
                        if (s->hdrs[i].dwFlags & WHDR_PREPARED) {
                            MMRESULT u = s->fn_unprep(s->hwo, &s->hdrs[i], sizeof(s->hdrs[i]));
                            if (u == MMSYSERR_NOERROR && !(s->hdrs[i].dwFlags & WHDR_INQUEUE)) {
                                free(s->bufs[i]);
                                s->bufs[i] = NULL;
                                s->active[i] = 0;
                            } else {
                                s->queued_leak = 1;
                                if (s->unprepare_err == MMSYSERR_NOERROR) s->unprepare_err = (u != MMSYSERR_NOERROR) ? u : WAVERR_STILLPLAYING;
                                s->active[i] = 0;
                            }
                        }
                    } else if (s->active[i]) {
                        pending++;
                    }
                }
                if (!pending || (DWORD)(GetTickCount() - rstart) >= 2000u) break;
                Sleep(5);
            }
        }
        for (int i = 0; i < SFX_SLOTS; i++) {
            if (s->active[i]) s->queued_leak = 1;
        }
        s->close_err = s->fn_close(s->hwo);
        s->hwo = NULL;
    }
    if (s->wm) {
        FreeLibrary(s->wm);
        s->wm = NULL;
    }
}

static void fill_rect_fb(int x0, int y0, int w, int h, uint32_t bgra) {
    int x1 = x0 + w, y1 = y0 + h;
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > FB_W) x1 = FB_W;
    if (y1 > FB_H) y1 = FB_H;
    for (int y = y0; y < y1; y++) {
        uint32_t *row = g_game.pixels + y * FB_W;
        for (int x = x0; x < x1; x++) row[x] = bgra;
    }
}

static uint64_t hash_fb(void) {
    uint64_t h = 14695981039346656037ULL;
    for (int i = 0; i < FB_W * FB_H; i++) {
        uint32_t px = g_game.pixels[i];
        h ^= (px & 0xffu); h *= 1099511628211ULL;
        h ^= ((px >> 8) & 0xffu); h *= 1099511628211ULL;
        h ^= ((px >> 16) & 0xffu); h *= 1099511628211ULL;
    }
    return h;
}

static void step_game(void) {
    if (g_game.key_left) g_game.paddle_x -= 6;
    if (g_game.key_right) g_game.paddle_x += 6;
    if (g_game.paddle_x < 4) g_game.paddle_x = 4;
    if (g_game.paddle_x + PADDLE_W > FB_W - 4) g_game.paddle_x = FB_W - 4 - PADDLE_W;

    g_game.ball_x += g_game.ball_vx;
    g_game.ball_y += g_game.ball_vy;

    if (g_game.ball_x <= 2) { g_game.ball_x = 2; g_game.ball_vx = -g_game.ball_vx; sfx_play_tone(&g_game.sfx, 100); }
    if (g_game.ball_x + BALL_SIZE >= FB_W - 2) { g_game.ball_x = FB_W - 2 - BALL_SIZE; g_game.ball_vx = -g_game.ball_vx; sfx_play_tone(&g_game.sfx, 100); }
    if (g_game.ball_y <= 2) { g_game.ball_y = 2; g_game.ball_vy = -g_game.ball_vy; sfx_play_tone(&g_game.sfx, 85); }

    /* Paddle bounce */
    if (g_game.ball_vy > 0 &&
        g_game.ball_y + BALL_SIZE >= PADDLE_Y &&
        g_game.ball_y <= PADDLE_Y + PADDLE_H &&
        g_game.ball_x + BALL_SIZE >= g_game.paddle_x &&
        g_game.ball_x <= g_game.paddle_x + PADDLE_W) {
        g_game.ball_y = PADDLE_Y - BALL_SIZE;
        g_game.ball_vy = -g_game.ball_vy;
        sfx_play_tone(&g_game.sfx, 70);
    }

    /* Brick collisions */
    for (int r = 0; r < BRICK_ROWS; r++) {
        for (int c = 0; c < BRICK_COLS; c++) {
            if (!g_game.bricks[r][c]) continue;
            int bx = BRICK_OX + c * (BRICK_W + BRICK_GAP);
            int by = BRICK_OY + r * (BRICK_H + BRICK_GAP);
            if (g_game.ball_x + BALL_SIZE > bx && g_game.ball_x < bx + BRICK_W &&
                g_game.ball_y + BALL_SIZE > by && g_game.ball_y < by + BRICK_H) {
                g_game.bricks[r][c] = 0;
                g_game.ball_vy = -g_game.ball_vy;
                g_game.bricks_hit++;
                g_game.score += 10;
                sfx_play_tone(&g_game.sfx, 55 + r * 12);
                return;
            }
        }
    }

    if (g_game.ball_y > FB_H) {
        g_game.ball_x = g_game.paddle_x + PADDLE_W / 2;
        g_game.ball_y = PADDLE_Y - 12;
        g_game.ball_vy = -4;
    }
}

static void render_frame(HWND hwnd) {
    LARGE_INTEGER t0, t1;
    QueryPerformanceCounter(&t0);

    const uint32_t bg = 0x00182030u;
    fill_rect_fb(0, 0, FB_W, FB_H, bg);

    const uint32_t row_colors[BRICK_ROWS] = {0x00E85848u, 0x00F0B030u, 0x0048C870u};
    for (int r = 0; r < BRICK_ROWS; r++) {
        for (int c = 0; c < BRICK_COLS; c++) {
            if (!g_game.bricks[r][c]) continue;
            fill_rect_fb(BRICK_OX + c * (BRICK_W + BRICK_GAP), BRICK_OY + r * (BRICK_H + BRICK_GAP), BRICK_W, BRICK_H, row_colors[r]);
        }
    }
    fill_rect_fb(g_game.paddle_x, PADDLE_Y, PADDLE_W, PADDLE_H, 0x0030C8F0u);
    fill_rect_fb(g_game.ball_x, g_game.ball_y, BALL_SIZE, BALL_SIZE, 0x00FFF8D0u);

    /* Non-blank contrast check: paddle & background differ. */
    if (g_game.pixels[2 * FB_W + 2] != g_game.pixels[(PADDLE_Y + 2) * FB_W + (g_game.paddle_x + 4)]) {
        g_game.non_blank = 1;
    }

    if (g_game.use_gl && g_game.hglrc) {
        wglMakeCurrent(g_game.wnd_dc, g_game.hglrc);
        glClearColor(0.09f, 0.12f, 0.19f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);
        glRasterPos2i(-1, 1);
        glPixelZoom(1.0f, -1.0f);
        glDrawPixels(FB_W, FB_H, GL_BGRA_EXT, GL_UNSIGNED_BYTE, g_game.pixels);
        SwapBuffers(g_game.wnd_dc);
    } else {
        RECT cr;
        GetClientRect(hwnd, &cr);
        int cw = (cr.right - cr.left) > 0 ? (int)(cr.right - cr.left) : FB_W;
        int ch = (cr.bottom - cr.top) > 0 ? (int)(cr.bottom - cr.top) : FB_H;
        StretchBlt(g_game.wnd_dc, 0, 0, cw, ch, g_game.mem_dc, 0, 0, FB_W, FB_H, SRCCOPY);
    }

    QueryPerformanceCounter(&t1);
    if (g_game.frame_count < 128) {
        double ms = ((double)(t1.QuadPart - t0.QuadPart) * 1000.0) / (double)g_game.qpc_freq.QuadPart;
        g_game.frame_ms[g_game.frame_count] = ms;
        uint64_t h = hash_fb();
        int seen = 0;
        for (int i = 0; i < g_game.distinct_hashes; i++) {
            if (g_game.hashes[i] == h) { seen = 1; break; }
        }
        if (!seen) g_game.hashes[g_game.distinct_hashes++] = h;
    }
    g_game.frame_count++;
}

static int cmp_double(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

static LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_KEYDOWN:
        g_game.key_events++;
        if (wp == VK_LEFT || wp == 'A') g_game.key_left = 1;
        else if (wp == VK_RIGHT || wp == 'D') g_game.key_right = 1;
        else if (wp == VK_ESCAPE) { g_game.running = 0; DestroyWindow(hwnd); }
        return 0;
    case WM_KEYUP:
        if (wp == VK_LEFT || wp == 'A') g_game.key_left = 0;
        else if (wp == VK_RIGHT || wp == 'D') g_game.key_right = 0;
        return 0;
    case WM_MOUSEMOVE:
        if (!g_game.scripted) {
            int mx = (int)(short)LOWORD(lp) - PADDLE_W / 2;
            if (mx < 4) mx = 4;
            if (mx + PADDLE_W > FB_W - 4) mx = FB_W - 4 - PADDLE_W;
            g_game.paddle_x = mx;
        }
        return 0;
    case WM_CLOSE:
        g_game.running = 0;
        DestroyWindow(hwnd);
        return 0;
    case WM_DESTROY:
        g_game.running = 0;
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProcA(hwnd, msg, wp, lp);
    }
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    memset(&g_game, 0, sizeof(g_game));
    int want_gl = 0;
    DWORD audio_timeout_ms = 5000;
    g_game.max_frames = 36;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--scripted-play")) g_game.scripted = 1;
        else if (!strcmp(argv[i], "--frames") && i + 1 < argc) g_game.max_frames = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--renderer") && i + 1 < argc) want_gl = !strcmp(argv[++i], "opengl");
        else if (!strcmp(argv[i], "--audio-timeout-ms") && i + 1 < argc) audio_timeout_ms = (DWORD)strtoul(argv[++i], NULL, 10);
        else if (!strcmp(argv[i], "--help")) {
            printf("Usage: open_pe64_arcade.exe [--scripted-play] [--frames N] [--renderer gdi|opengl] [--audio-timeout-ms N]\n");
            return 0;
        }
    }
    if (g_game.max_frames < 8 || g_game.max_frames > 120) g_game.max_frames = 36;

    const char *wine_ver = "native";
    HMODULE ntdll = GetModuleHandleA("ntdll.dll");
    if (ntdll) {
        PFN_wine_get_version wgv = NULL;
        FARPROC fp = GetProcAddress(ntdll, "wine_get_version");
        memcpy(&wgv, &fp, sizeof(wgv));
        if (wgv && wgv()) wine_ver = wgv();
    }
    printf("OPEN_GAME_INIT machine=x86_64 renderer=%s width=%d height=%d image_base=0x%llx wine_version=%s scripted=%d\n",
           want_gl ? "opengl" : "gdi_dib", FB_W, FB_H,
           (unsigned long long)(uintptr_t)GetModuleHandleA(NULL), wine_ver, g_game.scripted);

    QueryPerformanceFrequency(&g_game.qpc_freq);
    for (int r = 0; r < BRICK_ROWS; r++)
        for (int c = 0; c < BRICK_COLS; c++)
            g_game.bricks[r][c] = 1;
    g_game.paddle_x = g_game.paddle_x_start = (FB_W - PADDLE_W) / 2;
    /* Position ball right below bottom brick row heading upward so scripted play deterministically hits bricks & plays SFX! */
    g_game.ball_x = 128;
    g_game.ball_y = 92;
    g_game.ball_vx = 3;
    g_game.ball_vy = -4;

    sfx_init(&g_game.sfx);

    WNDCLASSEXA wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.style = CS_OWNDC | CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = wnd_proc;
    wc.hInstance = GetModuleHandleA(NULL);
    wc.lpszClassName = "KwfexOpenPe64Arcade";
    if (!RegisterClassExA(&wc)) {
        sfx_shutdown(&g_game.sfx, audio_timeout_ms);
        printf("OPEN_GAME_EXIT status=10 err=register_class\n");
        return 10;
    }

    RECT wr = {0, 0, FB_W, FB_H};
    AdjustWindowRect(&wr, WS_OVERLAPPEDWINDOW, FALSE);
    HWND hwnd = CreateWindowExA(0, wc.lpszClassName, "open_pe64_arcade", WS_OVERLAPPEDWINDOW,
                                CW_USEDEFAULT, CW_USEDEFAULT, wr.right - wr.left, wr.bottom - wr.top,
                                NULL, NULL, wc.hInstance, NULL);
    if (!hwnd) {
        UnregisterClassA(wc.lpszClassName, wc.hInstance);
        sfx_shutdown(&g_game.sfx, audio_timeout_ms);
        printf("OPEN_GAME_EXIT status=11 err=create_window\n");
        return 11;
    }

    g_game.wnd_dc = GetDC(hwnd);
    BITMAPINFO bmi;
    memset(&bmi, 0, sizeof(bmi));
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = FB_W;
    bmi.bmiHeader.biHeight = -FB_H;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    g_game.mem_dc = CreateCompatibleDC(g_game.wnd_dc);
    g_game.dib = CreateDIBSection(g_game.wnd_dc, &bmi, DIB_RGB_COLORS, (void **)&g_game.pixels, NULL, 0);
    if (!g_game.mem_dc || !g_game.dib || !g_game.pixels) {
        DestroyWindow(hwnd);
        sfx_shutdown(&g_game.sfx, audio_timeout_ms);
        printf("OPEN_GAME_EXIT status=12 err=create_dib\n");
        return 12;
    }
    SelectObject(g_game.mem_dc, g_game.dib);

    if (want_gl) {
        PIXELFORMATDESCRIPTOR pfd;
        memset(&pfd, 0, sizeof(pfd));
        pfd.nSize = sizeof(pfd);
        pfd.nVersion = 1;
        pfd.dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
        pfd.iPixelType = PFD_TYPE_RGBA;
        pfd.cColorBits = 32;
        int pf = ChoosePixelFormat(g_game.wnd_dc, &pfd);
        if (pf && SetPixelFormat(g_game.wnd_dc, pf, &pfd)) {
            g_game.hglrc = wglCreateContext(g_game.wnd_dc);
            if (g_game.hglrc && wglMakeCurrent(g_game.wnd_dc, g_game.hglrc)) g_game.use_gl = 1;
        }
    }

    ShowWindow(hwnd, SW_SHOW);
    UpdateWindow(hwnd);
    g_game.running = 1;

    while (g_game.running && (!g_game.scripted || g_game.frame_count < g_game.max_frames)) {
        if (g_game.scripted) {
            if (g_game.frame_count == 2) PostMessageA(hwnd, WM_KEYDOWN, VK_RIGHT, 0);
            if (g_game.frame_count == 10) PostMessageA(hwnd, WM_KEYUP, VK_RIGHT, 0);
            if (g_game.frame_count == 12) PostMessageA(hwnd, WM_KEYDOWN, VK_LEFT, 0);
            if (g_game.frame_count == 16) PostMessageA(hwnd, WM_KEYUP, VK_LEFT, 0);
        }
        MSG msg;
        while (PeekMessageA(&msg, NULL, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) { g_game.running = 0; break; }
            TranslateMessage(&msg);
            DispatchMessageA(&msg);
        }
        if (!g_game.running) break;
        step_game();
        render_frame(hwnd);
        if (!g_game.scripted) Sleep(16);
    }

    if (g_game.hglrc) { wglMakeCurrent(NULL, NULL); wglDeleteContext(g_game.hglrc); }
    DeleteObject(g_game.dib);
    DeleteDC(g_game.mem_dc);
    ReleaseDC(hwnd, g_game.wnd_dc);
    DestroyWindow(hwnd);
    UnregisterClassA(wc.lpszClassName, wc.hInstance);

    sfx_shutdown(&g_game.sfx, audio_timeout_ms);

    int n = g_game.frame_count;
    double first_ms = n > 0 ? g_game.frame_ms[0] : 0.0;
    double sorted[128];
    if (n > 0) {
        memcpy(sorted, g_game.frame_ms, (size_t)n * sizeof(double));
        qsort(sorted, (size_t)n, sizeof(double), cmp_double);
    }
    double p50 = n > 0 ? sorted[n / 2] : 0.0;
    double p95 = n > 0 ? sorted[(n * 95) / 100] : 0.0;
    int paddle_moved = (g_game.paddle_x != g_game.paddle_x_start);

    printf("OPEN_GAME_FRAME_STATS frames=%d first_frame_ms=%.3f p50_ms=%.3f p95_ms=%.3f distinct_frame_hashes=%d non_blank=%d\n",
           n, first_ms, p50, p95, g_game.distinct_hashes, g_game.non_blank);
    printf("OPEN_GAME_INPUT key_events=%d paddle_moved=%d paddle_x_start=%d paddle_x_end=%d bricks_hit=%d score_delta=%d\n",
           g_game.key_events, paddle_moved, g_game.paddle_x_start, g_game.paddle_x, g_game.bricks_hit, g_game.score);
    printf("OPEN_GAME_AUDIO winmm=%d devs=%u opened=%d sfx_played=%lu accepted_frames=%lu completed_frames=%lu timed_out=%d unprepare_err=%u close_err=%u queued_leak=%d err=%u\n",
           g_game.sfx.wm ? 1 : 0, g_game.sfx.devs, g_game.sfx.opened,
           (unsigned long)g_game.sfx.sfx_played,
           (unsigned long)g_game.sfx.accepted_frames,
           (unsigned long)g_game.sfx.completed_frames,
           g_game.sfx.timed_out, (unsigned)g_game.sfx.unprepare_err,
           (unsigned)g_game.sfx.close_err, g_game.sfx.queued_leak, (unsigned)g_game.sfx.last_err);

    int ok = (n >= 8 && g_game.distinct_hashes >= 5 && g_game.non_blank &&
              (!g_game.scripted || (paddle_moved && g_game.score >= 10)) &&
              !g_game.sfx.queued_leak &&
              g_game.sfx.unprepare_err == MMSYSERR_NOERROR &&
              g_game.sfx.close_err == MMSYSERR_NOERROR &&
              (!g_game.sfx.opened || (g_game.sfx.sfx_played >= 1 && g_game.sfx.accepted_frames == g_game.sfx.completed_frames && !g_game.sfx.timed_out)));
    printf("OPEN_GAME_EXIT status=%d\n", ok ? 0 : 20);
    return ok ? 0 : 20;
}
