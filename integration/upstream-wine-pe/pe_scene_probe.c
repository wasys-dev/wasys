// SPDX-License-Identifier: MIT
// Small redistributable x86-64 (PE32+) scene & capability probe for Wine64 baseline validation.
// Zero proprietary assets, zero spoofing of Vulkan/OpenGL/DXVK capabilities.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <GL/gl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Minimal Vulkan types/constants for runtime LoadLibraryA("vulkan-1.dll") probing without link dependency. */
typedef uint32_t VkFlags;
typedef uint32_t VkBool32;
typedef int32_t VkResult;
typedef void *VkInstance;
typedef void *VkPhysicalDevice;
typedef void (*PFN_vkVoidFunction)(void);

#define VK_SUCCESS 0
#define VK_STRUCTURE_TYPE_APPLICATION_INFO 0
#define VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO 1
#define VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2 1000059000
#define VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES 53
#define VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DYNAMIC_RENDERING_FEATURES 1000044000
#define VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SYNCHRONIZATION_2_FEATURES 1000314000
#define VK_API_VERSION_1_2 (((uint32_t)1 << 22) | ((uint32_t)2 << 12))

typedef struct {
    int sType;
    const void *pNext;
    const char *pApplicationName;
    uint32_t applicationVersion;
    const char *pEngineName;
    uint32_t engineVersion;
    uint32_t apiVersion;
} MiniVkAppInfo;

typedef struct {
    int sType;
    const void *pNext;
    VkFlags flags;
    const MiniVkAppInfo *pApplicationInfo;
    uint32_t enabledLayerCount;
    const char *const *ppEnabledLayerNames;
    uint32_t enabledExtensionCount;
    const char *const *ppEnabledExtensionNames;
} MiniVkInstanceCreateInfo;

typedef struct {
    uint32_t apiVersion;
    uint32_t driverVersion;
    uint32_t vendorID;
    uint32_t deviceID;
    int deviceType;
    char deviceName[256];
    uint8_t pipelineCacheUUID[16];
    uint8_t pad[1024]; /* generous padding for limits/sparse properties */
} MiniVkPhysProps;

typedef struct {
    VkBool32 robustBufferAccess;
    VkBool32 fullDrawIndexUint32;
    VkBool32 imageCubeArray;
    VkBool32 independentBlend;
    VkBool32 geometryShader;
    VkBool32 tessellationShader;
    VkBool32 sampleRateShading;
    VkBool32 dualSrcBlend;
    VkBool32 logicOp;
    VkBool32 multiDrawIndirect;
    VkBool32 drawIndirectFirstInstance;
    VkBool32 depthClamp;
    VkBool32 depthBiasClamp;
    VkBool32 fillModeNonSolid;
    VkBool32 wideLines;
    VkBool32 largePoints;
    VkBool32 alphaToOne;
    VkBool32 multiViewport;
    VkBool32 samplerAnisotropy;
    VkBool32 textureCompressionETC2;
    VkBool32 textureCompressionASTC_LDR;
    VkBool32 textureCompressionBC;
    VkBool32 occlusionQueryPrecise;
    VkBool32 pipelineStatisticsQuery;
    VkBool32 vertexPipelineStoresAndAtomics;
    VkBool32 fragmentStoresAndAtomics;
    VkBool32 shaderTessellationAndGeometryPointSize;
    VkBool32 shaderImageGatherExtended;
    VkBool32 shaderStorageImageExtendedFormats;
    VkBool32 shaderStorageImageMultisample;
    VkBool32 shaderStorageImageReadWithoutFormat;
    VkBool32 shaderStorageImageWriteWithoutFormat;
    VkBool32 shaderUniformBufferArrayDynamicIndexing;
    VkBool32 shaderSampledImageArrayDynamicIndexing;
    VkBool32 shaderStorageBufferArrayDynamicIndexing;
    VkBool32 shaderStorageImageArrayDynamicIndexing;
    VkBool32 shaderClipDistance;
    VkBool32 shaderCullDistance;
    VkBool32 shaderFloat64;
    VkBool32 shaderInt64;
    VkBool32 shaderInt16;
    VkBool32 shaderResourceResidency;
    VkBool32 shaderResourceMinLod;
    VkBool32 sparseBinding;
    VkBool32 sparseResidencyBuffer;
    VkBool32 sparseResidencyImage2D;
    VkBool32 sparseResidencyImage3D;
    VkBool32 sparseResidency2Samples;
    VkBool32 sparseResidency4Samples;
    VkBool32 sparseResidency8Samples;
    VkBool32 sparseResidency16Samples;
    VkBool32 sparseResidencyAliased;
    VkBool32 variableMultisampleRate;
    VkBool32 inheritedQueries;
} MiniVkFeatures;

typedef struct {
    int sType;
    void *pNext;
    MiniVkFeatures features;
} MiniVkFeatures2;

typedef struct {
    int sType;
    void *pNext;
    VkBool32 robustImageAccess;
    VkBool32 inlineUniformBlock;
    VkBool32 descriptorBindingInlineUniformBlockUpdateAfterBind;
    VkBool32 pipelineCreationCacheControl;
    VkBool32 privateData;
    VkBool32 shaderDemoteToHelperInvocation;
    VkBool32 shaderTerminateInvocation;
    VkBool32 subgroupSizeControl;
    VkBool32 computeFullSubgroups;
    VkBool32 synchronization2;
    VkBool32 textureCompressionASTC_HDR;
    VkBool32 shaderZeroInitializeWorkgroupMemory;
    VkBool32 dynamicRendering;
    VkBool32 shaderIntegerDotProduct;
    VkBool32 maintenance4;
} MiniVkVulkan13Features;

typedef struct {
    int sType;
    void *pNext;
    VkBool32 dynamicRendering;
} MiniVkDynRenderFeat;

typedef struct {
    int sType;
    void *pNext;
    VkBool32 synchronization2;
} MiniVkSync2Feat;

typedef PFN_vkVoidFunction (*PFN_vkGetInstanceProcAddr)(VkInstance, const char *);
typedef VkResult (*PFN_vkCreateInstance)(const MiniVkInstanceCreateInfo *, const void *, VkInstance *);
typedef void (*PFN_vkDestroyInstance)(VkInstance, const void *);
typedef VkResult (*PFN_vkEnumeratePhysicalDevices)(VkInstance, uint32_t *, VkPhysicalDevice *);
typedef void (*PFN_vkGetPhysicalDeviceProperties)(VkPhysicalDevice, MiniVkPhysProps *);
typedef void (*PFN_vkGetPhysicalDeviceFeatures)(VkPhysicalDevice, MiniVkFeatures *);
typedef void (*PFN_vkGetPhysicalDeviceFeatures2)(VkPhysicalDevice, MiniVkFeatures2 *);
typedef const char *(__cdecl *PFN_wine_get_version)(void);

typedef struct {
    int state;
    int got_input;
    int width;
    int height;
    int use_gl;
    HGLRC hglrc;
    HDC hdc;
    unsigned char before_bg[3];
    unsigned char before_fg[3];
    unsigned char after_bg[3];
    unsigned char after_fg[3];
    int drew_before;
    int drew_after;
} SceneState;

static SceneState g_scene;

static void probe_init_info(void) {
    HMODULE self = GetModuleHandleA(NULL);
    HMODULE ntdll = GetModuleHandleA("ntdll.dll");
    const char *wine_ver = "native";
    if (ntdll) {
        PFN_wine_get_version wgv = NULL;
        FARPROC fp = GetProcAddress(ntdll, "wine_get_version");
        memcpy(&wgv, &fp, sizeof(wgv));
        if (wgv) {
            const char *v = wgv();
            if (v && *v) wine_ver = v;
        }
    }
    DWORD ver = GetVersion();
    DWORD major = (DWORD)(LOBYTE(LOWORD(ver)));
    DWORD minor = (DWORD)(HIBYTE(LOWORD(ver)));
    DWORD build = (ver < 0x80000000u) ? (DWORD)(HIWORD(ver)) : 0;
    printf("WINE_PE_INIT machine=x86_64 image_base=0x%llx os=%lu.%lu.%lu wine_version=%s ptr_bits=%zu\n",
           (unsigned long long)(uintptr_t)self,
           (unsigned long)major,
           (unsigned long)minor,
           (unsigned long)build,
           wine_ver,
           sizeof(void *) * 8);
}

static void probe_reserve_one(const char *label, void *hint, SIZE_T size, DWORD extra_flags) {
    SetLastError(0);
    void *p = VirtualAlloc(hint, size, MEM_RESERVE | extra_flags, PAGE_NOACCESS);
    DWORD err = GetLastError();
    int ok = (p != NULL);
    printf("WINE_PE_RESERVE label=%s hint=0x%llx base=0x%llx size=%llu ok=%d err=%lu\n",
           label,
           (unsigned long long)(uintptr_t)hint,
           (unsigned long long)(uintptr_t)p,
           (unsigned long long)size,
           ok,
           (unsigned long)err);
    if (p) {
        VirtualFree(p, 0, MEM_RELEASE);
    }
}

static void probe_reservations(void) {
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    printf("WINE_PE_VA_LIMITS min_app=0x%llx max_app=0x%llx page_size=%lu alloc_gran=%lu\n",
           (unsigned long long)(uintptr_t)si.lpMinimumApplicationAddress,
           (unsigned long long)(uintptr_t)si.lpMaximumApplicationAddress,
           (unsigned long)si.dwPageSize,
           (unsigned long)si.dwAllocationGranularity);
    probe_reserve_one("default_64m", NULL, (SIZE_T)64 * 1024 * 1024, 0);
    probe_reserve_one("top_down_64m", NULL, (SIZE_T)64 * 1024 * 1024, MEM_TOP_DOWN);
    probe_reserve_one("high_64g_64m", (void *)(uintptr_t)0x0000001000000000ULL, (SIZE_T)64 * 1024 * 1024, 0);
    probe_reserve_one("high_512g_64m", (void *)(uintptr_t)0x0000008000000000ULL, (SIZE_T)64 * 1024 * 1024, 0);
    probe_reserve_one("near_ceiling_64k", (void *)(uintptr_t)0x00007fff00000000ULL, (SIZE_T)65536, 0);
}

static void probe_caps(void) {
    HMODULE gl = LoadLibraryA("opengl32.dll");
    HMODULE vk = LoadLibraryA("vulkan-1.dll");
    int vk_devices = 0;
    uint32_t api_major = 0, api_minor = 0, api_patch = 0;
    int dyn_render = -1, sync2 = -1, geom = -1, fill_non_solid = -1, logic_op = -1, vpipe_stores = -1, i64 = -1;
    char dev_name[256];
    strcpy(dev_name, "none");

    if (vk) {
        PFN_vkGetInstanceProcAddr gipa = NULL;
        FARPROC fp_gipa = GetProcAddress(vk, "vkGetInstanceProcAddr");
        memcpy(&gipa, &fp_gipa, sizeof(gipa));
        PFN_vkCreateInstance create_inst = NULL;
        if (gipa) {
            PFN_vkVoidFunction fn = gipa(NULL, "vkCreateInstance");
            memcpy(&create_inst, &fn, sizeof(create_inst));
        }
        if (create_inst) {
            MiniVkAppInfo app = {VK_STRUCTURE_TYPE_APPLICATION_INFO, NULL, "pe_scene_probe", 1, "pe_scene_probe", 1, VK_API_VERSION_1_2};
            MiniVkInstanceCreateInfo ci = {VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, NULL, 0, &app, 0, NULL, 0, NULL};
            VkInstance inst = NULL;
            VkResult r = create_inst(&ci, NULL, &inst);
            if (r == VK_SUCCESS && inst) {
                PFN_vkEnumeratePhysicalDevices enum_pd = NULL;
                PFN_vkGetPhysicalDeviceProperties get_props = NULL;
                PFN_vkGetPhysicalDeviceFeatures get_feat = NULL;
                PFN_vkGetPhysicalDeviceFeatures2 get_feat2 = NULL;
                PFN_vkDestroyInstance destroy_inst = NULL;
                PFN_vkVoidFunction fn;
                fn = gipa(inst, "vkEnumeratePhysicalDevices"); memcpy(&enum_pd, &fn, sizeof(enum_pd));
                fn = gipa(inst, "vkGetPhysicalDeviceProperties"); memcpy(&get_props, &fn, sizeof(get_props));
                fn = gipa(inst, "vkGetPhysicalDeviceFeatures"); memcpy(&get_feat, &fn, sizeof(get_feat));
                fn = gipa(inst, "vkGetPhysicalDeviceFeatures2"); memcpy(&get_feat2, &fn, sizeof(get_feat2));
                fn = gipa(inst, "vkDestroyInstance"); memcpy(&destroy_inst, &fn, sizeof(destroy_inst));
                uint32_t n = 0;
                if (enum_pd && enum_pd(inst, &n, NULL) == VK_SUCCESS && n > 0) {
                    VkPhysicalDevice pd = NULL;
                    uint32_t one = 1;
                    vk_devices = (int)n;
                    if (enum_pd(inst, &one, &pd) >= VK_SUCCESS && pd) {
                        if (get_props) {
                            MiniVkPhysProps props;
                            memset(&props, 0, sizeof(props));
                            get_props(pd, &props);
                            api_major = (props.apiVersion >> 22) & 0x7fu;
                            api_minor = (props.apiVersion >> 12) & 0x3ffu;
                            api_patch = props.apiVersion & 0xfffu;
                            strncpy(dev_name, props.deviceName, sizeof(dev_name) - 1);
                            dev_name[sizeof(dev_name) - 1] = '\0';
                            for (char *c = dev_name; *c; c++) {
                                if (*c == ' ' || *c == '=') *c = '_';
                            }
                        }
                        MiniVkFeatures f;
                        memset(&f, 0, sizeof(f));
                        if (get_feat2) {
                            MiniVkVulkan13Features v13;
                            memset(&v13, 0, sizeof(v13));
                            v13.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES;
                            MiniVkSync2Feat s2 = {VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SYNCHRONIZATION_2_FEATURES, &v13, 0};
                            MiniVkDynRenderFeat dr = {VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DYNAMIC_RENDERING_FEATURES, &s2, 0};
                            MiniVkFeatures2 f2;
                            memset(&f2, 0, sizeof(f2));
                            f2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2;
                            f2.pNext = &dr;
                            get_feat2(pd, &f2);
                            f = f2.features;
                            dyn_render = (dr.dynamicRendering || v13.dynamicRendering) ? 1 : 0;
                            sync2 = (s2.synchronization2 || v13.synchronization2) ? 1 : 0;
                        } else if (get_feat) {
                            get_feat(pd, &f);
                        }
                        geom = f.geometryShader ? 1 : 0;
                        fill_non_solid = f.fillModeNonSolid ? 1 : 0;
                        logic_op = f.logicOp ? 1 : 0;
                        vpipe_stores = f.vertexPipelineStoresAndAtomics ? 1 : 0;
                        i64 = f.shaderInt64 ? 1 : 0;
                    }
                }
                if (destroy_inst) destroy_inst(inst, NULL);
            }
        }
    }

    printf("WINE_PE_CAPS opengl=%d vulkan_loader=%d vk_devices=%d api_version=%u.%u.%u device_name=%s dyn_render=%d sync2=%d geom=%d fill_non_solid=%d logic_op=%d vpipe_stores=%d shader_int64=%d\n",
           gl ? 1 : 0,
           vk ? 1 : 0,
           vk_devices,
           api_major, api_minor, api_patch,
           dev_name,
           dyn_render, sync2, geom, fill_non_solid, logic_op, vpipe_stores, i64);
    if (vk) FreeLibrary(vk);
    if (gl) FreeLibrary(gl);
}

static int rgb_diff(const unsigned char a[3], const unsigned char b[3]) {
    return (a[0] != b[0]) || (a[1] != b[1]) || (a[2] != b[2]);
}

static void draw_scene(HWND hwnd, int phase) {
    RECT client = {0, 0, g_scene.width, g_scene.height};
    GetClientRect(hwnd, &client);
    int cw = (client.right - client.left) > 16 ? (int)(client.right - client.left) : g_scene.width;
    int ch = (client.bottom - client.top) > 16 ? (int)(client.bottom - client.top) : g_scene.height;

    /* Matching Z2 color contrast contract: distinct background AND non-fullscreen triangle geometry. */
    const unsigned char bg[3] = {
        (unsigned char)(g_scene.state ? 224 : 24),
        (unsigned char)(g_scene.state ? 140 : 96),
        (unsigned char)(g_scene.state ? 24 : 224),
    };
    const unsigned char fg[3] = {
        (unsigned char)(g_scene.state ? 24 : 240),
        (unsigned char)(g_scene.state ? 48 : 240),
        (unsigned char)(g_scene.state ? 160 : 240),
    };
    unsigned char sample_bg[3] = {0, 0, 0};
    unsigned char sample_fg[3] = {0, 0, 0};
    const char *renderer = "gdi_fallback";

    if (g_scene.use_gl && g_scene.hglrc) {
        renderer = "opengl";
        wglMakeCurrent(g_scene.hdc, g_scene.hglrc);
        glViewport(0, 0, cw, ch);
        glClearColor(bg[0] / 255.0f, bg[1] / 255.0f, bg[2] / 255.0f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);
        glMatrixMode(GL_PROJECTION);
        glLoadIdentity();
        glMatrixMode(GL_MODELVIEW);
        glLoadIdentity();
        glBegin(GL_TRIANGLES);
        glColor3ub(fg[0], fg[1], fg[2]);
        glVertex2f(0.0f, 0.55f);
        glVertex2f(-0.55f, -0.50f);
        glVertex2f(0.55f, -0.50f);
        glEnd();
        glFinish();
        glReadPixels(4, 4, 1, 1, GL_RGB, GL_UNSIGNED_BYTE, sample_bg);
        glReadPixels(cw / 2, ch / 2, 1, 1, GL_RGB, GL_UNSIGNED_BYTE, sample_fg);
        SwapBuffers(g_scene.hdc);
    } else {
        HDC hdc = g_scene.hdc ? g_scene.hdc : GetDC(hwnd);
        RECT rc = {0, 0, cw, ch};
        HBRUSH bg_brush = CreateSolidBrush(RGB(bg[0], bg[1], bg[2]));
        FillRect(hdc, &rc, bg_brush);
        DeleteObject(bg_brush);

        POINT tri[3] = {
            {cw / 2, ch / 4},
            {cw / 4, (ch * 3) / 4},
            {(cw * 3) / 4, (ch * 3) / 4},
        };
        HBRUSH fg_brush = CreateSolidBrush(RGB(fg[0], fg[1], fg[2]));
        HPEN fg_pen = CreatePen(PS_SOLID, 1, RGB(fg[0], fg[1], fg[2]));
        HGDIOBJ old_b = SelectObject(hdc, fg_brush);
        HGDIOBJ old_p = SelectObject(hdc, fg_pen);
        Polygon(hdc, tri, 3);
        SelectObject(hdc, old_b);
        SelectObject(hdc, old_p);
        DeleteObject(fg_brush);
        DeleteObject(fg_pen);

        COLORREF cb = GetPixel(hdc, 4, 4);
        COLORREF cf = GetPixel(hdc, cw / 2, ch / 2);
        sample_bg[0] = GetRValue(cb); sample_bg[1] = GetGValue(cb); sample_bg[2] = GetBValue(cb);
        sample_fg[0] = GetRValue(cf); sample_fg[1] = GetGValue(cf); sample_fg[2] = GetBValue(cf);
        if (!g_scene.hdc) ReleaseDC(hwnd, hdc);
    }

    int tri_diff = rgb_diff(sample_bg, sample_fg);
    if (phase == 0 && !g_scene.drew_before) {
        memcpy(g_scene.before_bg, sample_bg, 3);
        memcpy(g_scene.before_fg, sample_fg, 3);
        g_scene.drew_before = 1;
        printf("WINE_PE_DRAW phase=before renderer=%s bg_rgb=%u,%u,%u fg_rgb=%u,%u,%u tri_diff=%d\n",
               renderer, sample_bg[0], sample_bg[1], sample_bg[2], sample_fg[0], sample_fg[1], sample_fg[2], tri_diff);
    } else if (phase == 1 && !g_scene.drew_after) {
        memcpy(g_scene.after_bg, sample_bg, 3);
        memcpy(g_scene.after_fg, sample_fg, 3);
        g_scene.drew_after = 1;
        int click_delta = rgb_diff(g_scene.before_bg, g_scene.after_bg) && rgb_diff(g_scene.before_fg, g_scene.after_fg);
        printf("WINE_PE_DRAW phase=after renderer=%s bg_rgb=%u,%u,%u fg_rgb=%u,%u,%u tri_diff=%d click_delta=%d\n",
               renderer, sample_bg[0], sample_bg[1], sample_bg[2], sample_fg[0], sample_fg[1], sample_fg[2], tri_diff, click_delta);
    }
}

static LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_LBUTTONDOWN:
        g_scene.state ^= 1;
        g_scene.got_input = 1;
        printf("WINE_PE_INPUT kind=lbutton x=%d y=%d state=%d\n",
               (int)(short)LOWORD(lp), (int)(short)HIWORD(lp), g_scene.state);
        draw_scene(hwnd, 1);
        return 0;
    case WM_KEYDOWN:
        if (wp == VK_SPACE || wp == VK_RETURN) {
            g_scene.state ^= 1;
            g_scene.got_input = 1;
            printf("WINE_PE_INPUT kind=keydown vk=%u state=%d\n", (unsigned)wp, g_scene.state);
            draw_scene(hwnd, 1);
            return 0;
        }
        break;
    case WM_PAINT: {
        PAINTSTRUCT ps;
        BeginPaint(hwnd, &ps);
        draw_scene(hwnd, g_scene.state ? 1 : 0);
        EndPaint(hwnd, &ps);
        return 0;
    }
    case WM_TIMER:
        if (wp == 1) {
            KillTimer(hwnd, 1);
            PostMessageA(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, MAKELPARAM(g_scene.width / 2, g_scene.height / 2));
        } else if (wp == 2) {
            KillTimer(hwnd, 2);
            DestroyWindow(hwnd);
        }
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    default:
        break;
    }
    return DefWindowProcA(hwnd, msg, wp, lp);
}

static int run_gui(DWORD auto_click_ms, DWORD auto_exit_ms) {
    memset(&g_scene, 0, sizeof(g_scene));
    g_scene.width = 320;
    g_scene.height = 240;

    WNDCLASSEXA wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.style = CS_OWNDC | CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = wnd_proc;
    wc.hInstance = GetModuleHandleA(NULL);
    wc.lpszClassName = "KwfexWinePeProbe";
    if (!RegisterClassExA(&wc)) {
        printf("WINE_PE_EXIT status=10 err=register_class\n");
        return 10;
    }

    HWND hwnd = CreateWindowExA(
        0, wc.lpszClassName, "pe_scene_probe",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT,
        g_scene.width, g_scene.height, NULL, NULL, wc.hInstance, NULL);
    if (!hwnd) {
        printf("WINE_PE_EXIT status=11 err=create_window\n");
        return 11;
    }

    g_scene.hdc = GetDC(hwnd);
    PIXELFORMATDESCRIPTOR pfd;
    memset(&pfd, 0, sizeof(pfd));
    pfd.nSize = sizeof(pfd);
    pfd.nVersion = 1;
    pfd.dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
    pfd.iPixelType = PFD_TYPE_RGBA;
    pfd.cColorBits = 32;
    int pf = g_scene.hdc ? ChoosePixelFormat(g_scene.hdc, &pfd) : 0;
    if (pf && SetPixelFormat(g_scene.hdc, pf, &pfd)) {
        g_scene.hglrc = wglCreateContext(g_scene.hdc);
        if (g_scene.hglrc && wglMakeCurrent(g_scene.hdc, g_scene.hglrc)) {
            g_scene.use_gl = 1;
            const char *gl_ren = (const char *)glGetString(GL_RENDERER);
            const char *gl_ver = (const char *)glGetString(GL_VERSION);
            printf("WINE_PE_GL ok=1 renderer=%s version=%s\n",
                   gl_ren ? gl_ren : "unknown", gl_ver ? gl_ver : "unknown");
        } else {
            if (g_scene.hglrc) { wglDeleteContext(g_scene.hglrc); g_scene.hglrc = NULL; }
            printf("WINE_PE_GL ok=0 fallback=gdi\n");
        }
    } else {
        printf("WINE_PE_GL ok=0 fallback=gdi\n");
    }

    ShowWindow(hwnd, SW_SHOW);
    UpdateWindow(hwnd);
    if (!g_scene.drew_before) draw_scene(hwnd, 0);

    if (auto_click_ms > 0) SetTimer(hwnd, 1, auto_click_ms, NULL);
    if (auto_exit_ms > 0) SetTimer(hwnd, 2, auto_exit_ms, NULL);

    MSG msg;
    while (GetMessageA(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageA(&msg);
    }

    if (g_scene.hglrc) {
        wglMakeCurrent(NULL, NULL);
        wglDeleteContext(g_scene.hglrc);
    }
    if (g_scene.hdc) ReleaseDC(hwnd, g_scene.hdc);
    UnregisterClassA(wc.lpszClassName, wc.hInstance);

    if (!g_scene.drew_before) return 20;
    if (auto_click_ms > 0 && (!g_scene.got_input || !g_scene.drew_after)) return 21;
    if (!rgb_diff(g_scene.before_bg, g_scene.before_fg)) return 22;
    if (auto_click_ms > 0 && (!rgb_diff(g_scene.before_bg, g_scene.after_bg) || !rgb_diff(g_scene.after_bg, g_scene.after_fg))) return 23;
    return 0;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    int headless_diag = 0;
    DWORD auto_click_ms = 150;
    DWORD auto_exit_ms = 400;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--headless-diag")) headless_diag = 1;
        else if (!strcmp(argv[i], "--gui")) headless_diag = 0;
        else if (!strcmp(argv[i], "--auto-click-ms") && i + 1 < argc) auto_click_ms = (DWORD)strtoul(argv[++i], NULL, 10);
        else if (!strcmp(argv[i], "--auto-exit-ms") && i + 1 < argc) auto_exit_ms = (DWORD)strtoul(argv[++i], NULL, 10);
        else if (!strcmp(argv[i], "--help")) {
            printf("Usage: pe_scene_probe.exe [--headless-diag | --gui] [--auto-click-ms N] [--auto-exit-ms N]\n");
            return 0;
        }
    }

    probe_init_info();
    probe_reservations();
    probe_caps();

    if (headless_diag) {
        printf("WINE_PE_EXIT status=0 mode=headless-diag\n");
        return 0;
    }

    int rc = run_gui(auto_click_ms, auto_exit_ms);
    printf("WINE_PE_EXIT status=%d mode=gui\n", rc);
    return rc;
}
