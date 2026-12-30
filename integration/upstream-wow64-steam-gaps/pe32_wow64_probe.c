// SPDX-License-Identifier: MIT
// Tiny open MIT 32-bit Windows PE (PE32 / IMAGE_FILE_MACHINE_I386) WoW64 diagnostic probe.
// Default (console) mode tests:
//   - IsWow64Process / GetNativeSystemInfo / direct FS:[0x18] TEB self-pointer
//   - VirtualAlloc in 32-bit user VA (< 2 GiB: NULL, 0x10000000, 0x60000000) with RW verify
//   - LoadLibraryA("winmm.dll"), LoadLibraryA("opengl32.dll"), LoadLibraryA("vulkan-1.dll")
// --gui mode additionally tests under zero-X11 winewayland.drv + ALSA:
//   - Win32 320x240 window + CreateDIBSection triangle contrast render
//   - Real WM_LBUTTONDOWN click color delta
//   - Safe bounded WHDR_DONE && !WHDR_INQUEUE winmm.dll waveOut audio (zero UAF)
//   - Clean window teardown and exit
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <mmsystem.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define GUI_W 320
#define GUI_H 240
#define AUDIO_FRAMES 2400

typedef BOOL (WINAPI *PFN_IsWow64Process)(HANDLE, PBOOL);
typedef const char *(__cdecl *PFN_wine_get_version)(void);
typedef UINT (WINAPI *PFN_waveOutGetNumDevs)(void);
typedef MMRESULT (WINAPI *PFN_waveOutOpen)(LPHWAVEOUT, UINT, LPCWAVEFORMATEX, DWORD_PTR, DWORD_PTR, DWORD);
typedef MMRESULT (WINAPI *PFN_waveOutPrepareHeader)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutWrite)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutUnprepareHeader)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutReset)(HWAVEOUT);
typedef MMRESULT (WINAPI *PFN_waveOutClose)(HWAVEOUT);

typedef struct {
    int clicked;
    int close_req;
    uint32_t *pixels;
} GuiState;

static GuiState g_gui;

static int probe_alloc(const char *label, uintptr_t hint, SIZE_T size) {
    void *p = VirtualAlloc((LPVOID)hint, size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
    DWORD err = p ? 0 : GetLastError();
    int rw_ok = 0;
    uintptr_t addr = (uintptr_t)p;
    if (p) {
        volatile uint32_t *w = (volatile uint32_t *)p;
        w[0] = 0x574f5736u;
        w[size / 4 - 1] = 0x33324f4bu;
        rw_ok = (w[0] == 0x574f5736u && w[size / 4 - 1] == 0x33324f4bu);
        VirtualFree(p, 0, MEM_RELEASE);
    }
    printf("WOW64_PE32_VA name=%s hint=0x%08lx addr=0x%08lx below_2g=%d below_4g=%d rw_ok=%d err=%lu\n",
           label, (unsigned long)hint, (unsigned long)addr,
           (p && addr < 0x80000000UL) ? 1 : 0,
           (p && addr < 0xffffffffUL) ? 1 : 0,
           rw_ok, (unsigned long)err);
    return (p && rw_ok) ? 1 : 0;
}

static int probe_dll(const char *name) {
    SetLastError(0);
    HMODULE m = LoadLibraryA(name);
    DWORD err = m ? 0 : GetLastError();
    printf("WOW64_PE32_DLL name=%s loaded=%d base=0x%08lx err=%lu\n",
           name, m ? 1 : 0, (unsigned long)(uintptr_t)m, (unsigned long)err);
    if (m) FreeLibrary(m);
    return m ? 1 : 0;
}

static int hdr_done_dequeued(const WAVEHDR *h) {
    return (h->dwFlags & WHDR_DONE) && !(h->dwFlags & WHDR_INQUEUE);
}

static int probe_winmm_safe(DWORD timeout_ms) {
    int winmm_loaded = 0, opened = 0, timed_out = 0, queued_leak = 0;
    UINT devs = 0;
    DWORD accepted = 0, completed = 0;
    MMRESULT last_err = 0, unprep_err = 0, close_err = 0;

    HMODULE wm = LoadLibraryA("winmm.dll");
    if (!wm) {
        last_err = (MMRESULT)GetLastError();
        printf("WOW64_PE32_AUDIO winmm=0 devs=0 opened=0 accepted_frames=0 completed_frames=0 timed_out=0 unprepare_err=0 close_err=0 queued_leak=0 err=%lu\n",
               (unsigned long)last_err);
        return 0;
    }
    winmm_loaded = 1;

    PFN_waveOutGetNumDevs fn_num = NULL;
    PFN_waveOutOpen fn_open = NULL;
    PFN_waveOutPrepareHeader fn_prep = NULL;
    PFN_waveOutWrite fn_write = NULL;
    PFN_waveOutUnprepareHeader fn_unprep = NULL;
    PFN_waveOutReset fn_reset = NULL;
    PFN_waveOutClose fn_close = NULL;
    FARPROC fp;
    fp = GetProcAddress(wm, "waveOutGetNumDevs"); memcpy(&fn_num, &fp, sizeof(fn_num));
    fp = GetProcAddress(wm, "waveOutOpen"); memcpy(&fn_open, &fp, sizeof(fn_open));
    fp = GetProcAddress(wm, "waveOutPrepareHeader"); memcpy(&fn_prep, &fp, sizeof(fn_prep));
    fp = GetProcAddress(wm, "waveOutWrite"); memcpy(&fn_write, &fp, sizeof(fn_write));
    fp = GetProcAddress(wm, "waveOutUnprepareHeader"); memcpy(&fn_unprep, &fp, sizeof(fn_unprep));
    fp = GetProcAddress(wm, "waveOutReset"); memcpy(&fn_reset, &fp, sizeof(fn_reset));
    fp = GetProcAddress(wm, "waveOutClose"); memcpy(&fn_close, &fp, sizeof(fn_close));

    if (fn_num) devs = fn_num();
    if (devs > 0 && fn_open && fn_prep && fn_write && fn_unprep && fn_close) {
        WAVEFORMATEX fmt;
        memset(&fmt, 0, sizeof(fmt));
        fmt.wFormatTag = WAVE_FORMAT_PCM;
        fmt.nChannels = 2;
        fmt.nSamplesPerSec = 48000;
        fmt.wBitsPerSample = 16;
        fmt.nBlockAlign = (WORD)(fmt.nChannels * (fmt.wBitsPerSample / 8));
        fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;

        HWAVEOUT hwo = NULL;
        last_err = fn_open(&hwo, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL);
        if (last_err == MMSYSERR_NOERROR && hwo) {
            opened = 1;
            int16_t *pcm = (int16_t *)calloc((size_t)AUDIO_FRAMES * 2, sizeof(int16_t));
            WAVEHDR hdr;
            memset(&hdr, 0, sizeof(hdr));
            if (pcm) {
                for (int i = 0; i < AUDIO_FRAMES; i++) {
                    int16_t v = (int16_t)(((i % 100) < 50 ? 1 : -1) * 6000);
                    pcm[i * 2] = v;
                    pcm[i * 2 + 1] = v;
                }
                hdr.lpData = (LPSTR)pcm;
                hdr.dwBufferLength = (DWORD)(AUDIO_FRAMES * fmt.nBlockAlign);
                last_err = fn_prep(hwo, &hdr, sizeof(hdr));
                if (last_err == MMSYSERR_NOERROR) {
                    last_err = fn_write(hwo, &hdr, sizeof(hdr));
                    if (last_err == MMSYSERR_NOERROR) {
                        accepted = AUDIO_FRAMES;
                        DWORD start = GetTickCount();
                        while (!hdr_done_dequeued(&hdr)) {
                            if ((DWORD)(GetTickCount() - start) >= timeout_ms) {
                                timed_out = 1;
                                break;
                            }
                            Sleep(5);
                        }
                        if (!timed_out && hdr_done_dequeued(&hdr)) completed = AUDIO_FRAMES;
                        if (timed_out && fn_reset) {
                            (void)fn_reset(hwo);
                            DWORD rs = GetTickCount();
                            while (!hdr_done_dequeued(&hdr) && (DWORD)(GetTickCount() - rs) < 2000u) Sleep(5);
                        }
                        if (hdr_done_dequeued(&hdr)) {
                            unprep_err = fn_unprep(hwo, &hdr, sizeof(hdr));
                            if (unprep_err == MMSYSERR_NOERROR && !(hdr.dwFlags & WHDR_INQUEUE)) {
                                free(pcm);
                                pcm = NULL;
                            } else {
                                queued_leak = 1;
                                if (unprep_err == MMSYSERR_NOERROR) unprep_err = WAVERR_STILLPLAYING;
                            }
                        } else {
                            queued_leak = 1;
                            if (unprep_err == MMSYSERR_NOERROR) unprep_err = WAVERR_STILLPLAYING;
                        }
                    } else {
                        unprep_err = fn_unprep(hwo, &hdr, sizeof(hdr));
                        if (unprep_err == MMSYSERR_NOERROR && !(hdr.dwFlags & WHDR_INQUEUE)) {
                            free(pcm);
                            pcm = NULL;
                        } else {
                            queued_leak = 1;
                        }
                    }
                } else {
                    free(pcm);
                    pcm = NULL;
                }
            }
            close_err = fn_close(hwo);
        }
    }
    FreeLibrary(wm);

    int ok = (winmm_loaded && devs > 0 && opened && accepted == AUDIO_FRAMES && completed == AUDIO_FRAMES &&
              !timed_out && !queued_leak && unprep_err == MMSYSERR_NOERROR && close_err == MMSYSERR_NOERROR && last_err == MMSYSERR_NOERROR);
    printf("WOW64_PE32_AUDIO winmm=%d devs=%u opened=%d accepted_frames=%lu completed_frames=%lu timed_out=%d unprepare_err=%lu close_err=%lu queued_leak=%d err=%lu\n",
           winmm_loaded, devs, opened, (unsigned long)accepted, (unsigned long)completed,
           timed_out, (unsigned long)unprep_err, (unsigned long)close_err, queued_leak, (unsigned long)last_err);
    return ok;
}

static uint32_t render_triangle(void) {
    const uint32_t bg = 0x00182438u;
    const uint32_t tri = g_gui.clicked ? 0x0030E090u : 0x00F0C030u;
    for (int y = 0; y < GUI_H; y++) {
        uint32_t *row = g_gui.pixels + y * GUI_W;
        for (int x = 0; x < GUI_W; x++) row[x] = bg;
    }
    for (int y = 40; y < 200; y++) {
        int half = ((y - 40) * 100) / 160;
        int x0 = (GUI_W / 2) - half;
        int x1 = (GUI_W / 2) + half;
        uint32_t *row = g_gui.pixels + y * GUI_W;
        for (int x = x0; x <= x1; x++) {
            if (x >= 0 && x < GUI_W) row[x] = tri;
        }
    }
    return g_gui.pixels[150 * GUI_W + (GUI_W / 2)] & 0x00ffffffu;
}

static LRESULT CALLBACK gui_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_LBUTTONDOWN:
        g_gui.clicked = 1;
        return 0;
    case WM_CLOSE:
        g_gui.close_req = 1;
        DestroyWindow(hwnd);
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProcA(hwnd, msg, wp, lp);
    }
}

static int run_gui_probe(void) {
    memset(&g_gui, 0, sizeof(g_gui));
    WNDCLASSEXA wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.style = CS_OWNDC | CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = gui_wnd_proc;
    wc.hInstance = GetModuleHandleA(NULL);
    wc.lpszClassName = "KwfexWow64Pe32Gui";
    if (!RegisterClassExA(&wc)) {
        printf("WOW64_PE32_GUI ok=0 err=register_class\n");
        return 0;
    }

    RECT wr = {0, 0, GUI_W, GUI_H};
    AdjustWindowRect(&wr, WS_OVERLAPPEDWINDOW, FALSE);
    HWND hwnd = CreateWindowExA(0, wc.lpszClassName, "wow64_pe32_gui", WS_OVERLAPPEDWINDOW,
                                CW_USEDEFAULT, CW_USEDEFAULT, wr.right - wr.left, wr.bottom - wr.top,
                                NULL, NULL, wc.hInstance, NULL);
    if (!hwnd) {
        UnregisterClassA(wc.lpszClassName, wc.hInstance);
        printf("WOW64_PE32_GUI ok=0 err=create_window\n");
        return 0;
    }

    HDC wdc = GetDC(hwnd);
    BITMAPINFO bmi;
    memset(&bmi, 0, sizeof(bmi));
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = GUI_W;
    bmi.bmiHeader.biHeight = -GUI_H;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    HDC mdc = CreateCompatibleDC(wdc);
    HBITMAP dib = CreateDIBSection(wdc, &bmi, DIB_RGB_COLORS, (void **)&g_gui.pixels, NULL, 0);
    if (!mdc || !dib || !g_gui.pixels) {
        if (mdc) DeleteDC(mdc);
        ReleaseDC(hwnd, wdc);
        DestroyWindow(hwnd);
        UnregisterClassA(wc.lpszClassName, wc.hInstance);
        printf("WOW64_PE32_GUI ok=0 err=create_dib\n");
        return 0;
    }
    SelectObject(mdc, dib);
    ShowWindow(hwnd, SW_SHOW);
    UpdateWindow(hwnd);

    uint32_t before = render_triangle();
    uint32_t corner = g_gui.pixels[4 * GUI_W + 4] & 0x00ffffffu;
    BitBlt(wdc, 0, 0, GUI_W, GUI_H, mdc, 0, 0, SRCCOPY);

    PostMessageA(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, MAKELPARAM(GUI_W / 2, 150));
    MSG msg;
    while (PeekMessageA(&msg, NULL, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageA(&msg);
    }

    uint32_t after = render_triangle();
    BitBlt(wdc, 0, 0, GUI_W, GUI_H, mdc, 0, 0, SRCCOPY);

    int audio_ok = probe_winmm_safe(5000);

    PostMessageA(hwnd, WM_CLOSE, 0, 0);
    while (PeekMessageA(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) break;
        TranslateMessage(&msg);
        DispatchMessageA(&msg);
    }

    DeleteObject(dib);
    DeleteDC(mdc);
    ReleaseDC(hwnd, wdc);
    if (IsWindow(hwnd)) DestroyWindow(hwnd);
    UnregisterClassA(wc.lpszClassName, wc.hInstance);

    int non_blank = (before != corner && after != corner);
    int click_delta = (g_gui.clicked && before != after);
    int ok = (non_blank && click_delta && audio_ok && g_gui.close_req);
    printf("WOW64_PE32_GUI ok=%d non_blank=%d click_delta=%d clicked=%d closed=%d corner=0x%06lx before=0x%06lx after=0x%06lx audio_ok=%d\n",
           ok, non_blank, click_delta, g_gui.clicked, g_gui.close_req,
           (unsigned long)corner, (unsigned long)before, (unsigned long)after, audio_ok);
    return ok;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    int want_gui = 0;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--gui")) want_gui = 1;
    }

    const char *wine_ver = "native";
    HMODULE ntdll = GetModuleHandleA("ntdll.dll");
    if (ntdll) {
        PFN_wine_get_version wgv = NULL;
        FARPROC fp = GetProcAddress(ntdll, "wine_get_version");
        memcpy(&wgv, &fp, sizeof(wgv));
        if (wgv && wgv()) wine_ver = wgv();
    }

    BOOL is_wow64 = FALSE;
    int has_api = 0;
    HMODULE k32 = GetModuleHandleA("kernel32.dll");
    if (k32) {
        PFN_IsWow64Process fn = NULL;
        FARPROC fp = GetProcAddress(k32, "IsWow64Process");
        memcpy(&fn, &fp, sizeof(fn));
        if (fn) {
            has_api = 1;
            (void)fn(GetCurrentProcess(), &is_wow64);
        }
    }

    SYSTEM_INFO si;
    memset(&si, 0, sizeof(si));
    GetNativeSystemInfo(&si);

    uint32_t teb_self = 0;
#if defined(__i386__)
    __asm__ __volatile__("movl %%fs:0x18, %0" : "=r"(teb_self));
#endif
    int teb_ok = (teb_self != 0 && teb_self < 0x80000000u);

    printf("WOW64_PE32_INIT machine=i386 ptr_bytes=%u image_base=0x%08lx wine_version=%s is_wow64_api=%d is_wow64=%d native_arch=%u page_size=%lu min_app=0x%08lx max_app=0x%08lx gui=%d\n",
           (unsigned)sizeof(void *),
           (unsigned long)(uintptr_t)GetModuleHandleA(NULL),
           wine_ver, has_api, is_wow64 ? 1 : 0,
           (unsigned)si.wProcessorArchitecture,
           (unsigned long)si.dwPageSize,
           (unsigned long)(uintptr_t)si.lpMinimumApplicationAddress,
           (unsigned long)(uintptr_t)si.lpMaximumApplicationAddress,
           want_gui);

    printf("WOW64_PE32_TEB fs_self=0x%08lx ok=%d\n", (unsigned long)teb_self, teb_ok);

    int va_auto = probe_alloc("auto_64k", 0, 65536);
    int va_256m = probe_alloc("hint_256m", 0x10000000UL, 65536);
    int va_1536m = probe_alloc("hint_1536m", 0x60000000UL, 65536);

    int d_winmm = probe_dll("winmm.dll");
    int d_gl = probe_dll("opengl32.dll");
    int d_vk = probe_dll("vulkan-1.dll");

    int gui_ok = 1;
    if (want_gui) {
        gui_ok = run_gui_probe();
        printf("WOW64_PE32_GUI_PASS=%d\n", gui_ok ? 1 : 0);
    }

    int ok = (sizeof(void *) == 4 && teb_ok && va_auto && va_256m && va_1536m && gui_ok);
    printf("WOW64_PE32_EXIT status=%d va_ok=%d dll_winmm=%d dll_opengl32=%d dll_vulkan1=%d gui=%d gui_ok=%d\n",
           ok ? 0 : 1, (va_auto + va_256m + va_1536m), d_winmm, d_gl, d_vk, want_gui, gui_ok);
    return ok ? 0 : 1;
}
