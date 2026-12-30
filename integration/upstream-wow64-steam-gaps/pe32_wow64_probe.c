// SPDX-License-Identifier: MIT
// Tiny open MIT 32-bit Windows PE (PE32 / IMAGE_FILE_MACHINE_I386) WoW64 diagnostic probe.
// Empirically tests:
//   - IsWow64Process / GetNativeSystemInfo
//   - Direct FS:[0x18] TEB self-pointer read (32-bit Windows ABI invariant)
//   - VirtualAlloc in 32-bit user VA (< 2 GiB: NULL, 0x10000000, 0x60000000) with RW verify
//   - LoadLibraryA("winmm.dll"), LoadLibraryA("opengl32.dll"), LoadLibraryA("vulkan-1.dll")
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef BOOL (WINAPI *PFN_IsWow64Process)(HANDLE, PBOOL);
typedef const char *(__cdecl *PFN_wine_get_version)(void);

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

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);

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

    printf("WOW64_PE32_INIT machine=i386 ptr_bytes=%u image_base=0x%08lx wine_version=%s is_wow64_api=%d is_wow64=%d native_arch=%u page_size=%lu min_app=0x%08lx max_app=0x%08lx\n",
           (unsigned)sizeof(void *),
           (unsigned long)(uintptr_t)GetModuleHandleA(NULL),
           wine_ver, has_api, is_wow64 ? 1 : 0,
           (unsigned)si.wProcessorArchitecture,
           (unsigned long)si.dwPageSize,
           (unsigned long)(uintptr_t)si.lpMinimumApplicationAddress,
           (unsigned long)(uintptr_t)si.lpMaximumApplicationAddress);

    printf("WOW64_PE32_TEB fs_self=0x%08lx ok=%d\n",
           (unsigned long)teb_self, teb_ok);

    int va_auto = probe_alloc("auto_64k", 0, 65536);
    int va_256m = probe_alloc("hint_256m", 0x10000000UL, 65536);
    int va_1536m = probe_alloc("hint_1536m", 0x60000000UL, 65536);

    int d_winmm = probe_dll("winmm.dll");
    int d_gl = probe_dll("opengl32.dll");
    int d_vk = probe_dll("vulkan-1.dll");

    int ok = (sizeof(void *) == 4 && teb_ok && va_auto && va_256m && va_1536m);
    printf("WOW64_PE32_EXIT status=%d va_ok=%d dll_winmm=%d dll_opengl32=%d dll_vulkan1=%d\n",
           ok ? 0 : 1, (va_auto + va_256m + va_1536m), d_winmm, d_gl, d_vk);
    return ok ? 0 : 1;
}
