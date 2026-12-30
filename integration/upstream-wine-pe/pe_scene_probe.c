// SPDX-License-Identifier: MIT
// Small redistributable x86-64 (PE32+) scene & capability probe for Wine64 baseline validation.
// Zero proprietary assets, zero spoofing of Vulkan/OpenGL/DXVK capabilities.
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
#include "pe_vk_draw.h"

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
#define VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES 51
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
    VkBool32 samplerMirrorClampToEdge;
    VkBool32 drawIndirectCount;
    VkBool32 storageBuffer8BitAccess;
    VkBool32 uniformAndStorageBuffer8BitAccess;
    VkBool32 storagePushConstant8;
    VkBool32 shaderBufferInt64Atomics;
    VkBool32 shaderSharedInt64Atomics;
    VkBool32 shaderFloat16;
    VkBool32 shaderInt8;
    VkBool32 descriptorIndexing;
    VkBool32 shaderInputAttachmentArrayDynamicIndexing;
    VkBool32 shaderUniformTexelBufferArrayDynamicIndexing;
    VkBool32 shaderStorageTexelBufferArrayDynamicIndexing;
    VkBool32 shaderUniformBufferArrayNonUniformIndexing;
    VkBool32 shaderSampledImageArrayNonUniformIndexing;
    VkBool32 shaderStorageBufferArrayNonUniformIndexing;
    VkBool32 shaderStorageImageArrayNonUniformIndexing;
    VkBool32 shaderInputAttachmentArrayNonUniformIndexing;
    VkBool32 shaderUniformTexelBufferArrayNonUniformIndexing;
    VkBool32 shaderStorageTexelBufferArrayNonUniformIndexing;
    VkBool32 descriptorBindingUniformBufferUpdateAfterBind;
    VkBool32 descriptorBindingSampledImageUpdateAfterBind;
    VkBool32 descriptorBindingStorageImageUpdateAfterBind;
    VkBool32 descriptorBindingStorageBufferUpdateAfterBind;
    VkBool32 descriptorBindingUniformTexelBufferUpdateAfterBind;
    VkBool32 descriptorBindingStorageTexelBufferUpdateAfterBind;
    VkBool32 descriptorBindingUpdateUnusedWhilePending;
    VkBool32 descriptorBindingPartiallyBound;
    VkBool32 descriptorBindingVariableDescriptorCount;
    VkBool32 runtimeDescriptorArray;
    VkBool32 samplerFilterMinmax;
    VkBool32 scalarBlockLayout;
    VkBool32 imagelessFramebuffer;
    VkBool32 uniformBufferStandardLayout;
    VkBool32 shaderSubgroupExtendedTypes;
    VkBool32 separateDepthStencilLayouts;
    VkBool32 hostQueryReset;
    VkBool32 timelineSemaphore;
    VkBool32 bufferDeviceAddress;
    VkBool32 bufferDeviceAddressCaptureReplay;
    VkBool32 bufferDeviceAddressMultiDevice;
    VkBool32 vulkanMemoryModel;
    VkBool32 vulkanMemoryModelDeviceScope;
    VkBool32 vulkanMemoryModelAvailabilityVisibilityChains;
    VkBool32 shaderOutputViewportIndex;
    VkBool32 shaderOutputLayer;
    VkBool32 subgroupBroadcastDynamicId;
} MiniVkVulkan12Features;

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
typedef VkResult (*PFN_vkEnumerateInstanceVersion)(uint32_t *);
typedef VkResult (*PFN_vkCreateInstance)(const MiniVkInstanceCreateInfo *, const void *, VkInstance *);
typedef void (*PFN_vkDestroyInstance)(VkInstance, const void *);
typedef VkResult (*PFN_vkEnumeratePhysicalDevices)(VkInstance, uint32_t *, VkPhysicalDevice *);
typedef void (*PFN_vkGetPhysicalDeviceProperties)(VkPhysicalDevice, MiniVkPhysProps *);
typedef void (*PFN_vkGetPhysicalDeviceFeatures)(VkPhysicalDevice, MiniVkFeatures *);
typedef void (*PFN_vkGetPhysicalDeviceFeatures2)(VkPhysicalDevice, MiniVkFeatures2 *);
typedef void *VkDevice;
typedef uint64_t VkBuffer;
typedef struct {
    int sType;
    const void *pNext;
    VkFlags flags;
    uint32_t queueFamilyIndex;
    uint32_t queueCount;
    const float *pQueuePriorities;
} MiniVkDevQueueInfo;
typedef struct {
    int sType;
    const void *pNext;
    VkFlags flags;
    uint32_t queueCreateInfoCount;
    const MiniVkDevQueueInfo *pQueueCreateInfos;
    uint32_t enabledLayerCount;
    const char *const *ppEnabledLayerNames;
    uint32_t enabledExtensionCount;
    const char *const *ppEnabledExtensionNames;
    const MiniVkFeatures *pEnabledFeatures;
} MiniVkDevCreateInfo;
typedef struct {
    int sType;
    const void *pNext;
    VkFlags flags;
    uint64_t size;
    VkFlags usage;
    int sharingMode;
    uint32_t queueFamilyIndexCount;
    const uint32_t *pQueueFamilyIndices;
} MiniVkBufCreateInfo;
typedef VkResult (*PFN_vkCreateDevice)(VkPhysicalDevice, const MiniVkDevCreateInfo *, const void *, VkDevice *);
typedef void (*PFN_vkDestroyDevice)(VkDevice, const void *);
typedef VkResult (*PFN_vkDeviceWaitIdle)(VkDevice);
typedef VkResult (*PFN_vkCreateBuffer)(VkDevice, const MiniVkBufCreateInfo *, const void *, VkBuffer *);
typedef void (*PFN_vkDestroyBuffer)(VkDevice, VkBuffer, const void *);
typedef const char *(__cdecl *PFN_wine_get_version)(void);
typedef UINT (WINAPI *PFN_waveOutGetNumDevs)(void);
typedef MMRESULT (WINAPI *PFN_waveOutOpen)(LPHWAVEOUT, UINT, LPCWAVEFORMATEX, DWORD_PTR, DWORD_PTR, DWORD);
typedef MMRESULT (WINAPI *PFN_waveOutPrepareHeader)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutWrite)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutUnprepareHeader)(HWAVEOUT, LPWAVEHDR, UINT);
typedef MMRESULT (WINAPI *PFN_waveOutReset)(HWAVEOUT);
typedef MMRESULT (WINAPI *PFN_waveOutClose)(HWAVEOUT);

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
    uint32_t inst_maj = 0, inst_min = 0, inst_pat = 0;
    int dev_ok = 0, buf_ok = 0, wait_ok = 0, vk_smoke_err = 0;
    uint32_t api_major = 0, api_minor = 0, api_patch = 0;
    int dyn_render = -1, sync2 = -1, geom = -1, fill_non_solid = -1, logic_op = -1, vpipe_stores = -1, i64 = -1;
    int timeline_sem = -1, desc_idx = -1, bda = -1;
    char dev_name[256];
    strcpy(dev_name, "none");

    if (vk) {
        PFN_vkGetInstanceProcAddr gipa = NULL;
        FARPROC fp_gipa = GetProcAddress(vk, "vkGetInstanceProcAddr");
        memcpy(&gipa, &fp_gipa, sizeof(gipa));
        PFN_vkEnumerateInstanceVersion enum_iv = NULL;
        PFN_vkCreateInstance create_inst = NULL;
        if (gipa) {
            PFN_vkVoidFunction fn = gipa(NULL, "vkEnumerateInstanceVersion");
            memcpy(&enum_iv, &fn, sizeof(enum_iv));
            fn = gipa(NULL, "vkCreateInstance");
            memcpy(&create_inst, &fn, sizeof(create_inst));
        }
        if (enum_iv) {
            uint32_t iv = 0;
            if (enum_iv(&iv) == VK_SUCCESS) {
                inst_maj = (iv >> 22) & 0x7fu;
                inst_min = (iv >> 12) & 0x3ffu;
                inst_pat = iv & 0xfffu;
            }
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
                PFN_vkCreateDevice create_dev = NULL;
                PFN_vkDestroyDevice destroy_dev = NULL;
                PFN_vkDeviceWaitIdle dev_wait = NULL;
                PFN_vkCreateBuffer create_buf = NULL;
                PFN_vkDestroyBuffer destroy_buf = NULL;
                PFN_vkDestroyInstance destroy_inst = NULL;
                PFN_vkVoidFunction fn;
                fn = gipa(inst, "vkEnumeratePhysicalDevices"); memcpy(&enum_pd, &fn, sizeof(enum_pd));
                fn = gipa(inst, "vkGetPhysicalDeviceProperties"); memcpy(&get_props, &fn, sizeof(get_props));
                fn = gipa(inst, "vkGetPhysicalDeviceFeatures"); memcpy(&get_feat, &fn, sizeof(get_feat));
                fn = gipa(inst, "vkGetPhysicalDeviceFeatures2"); memcpy(&get_feat2, &fn, sizeof(get_feat2));
                fn = gipa(inst, "vkCreateDevice"); memcpy(&create_dev, &fn, sizeof(create_dev));
                fn = gipa(inst, "vkDestroyDevice"); memcpy(&destroy_dev, &fn, sizeof(destroy_dev));
                fn = gipa(inst, "vkDeviceWaitIdle"); memcpy(&dev_wait, &fn, sizeof(dev_wait));
                fn = gipa(inst, "vkCreateBuffer"); memcpy(&create_buf, &fn, sizeof(create_buf));
                fn = gipa(inst, "vkDestroyBuffer"); memcpy(&destroy_buf, &fn, sizeof(destroy_buf));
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
                            MiniVkVulkan12Features v12;
                            memset(&v12, 0, sizeof(v12));
                            v12.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES;
                            MiniVkVulkan13Features v13;
                            memset(&v13, 0, sizeof(v13));
                            v13.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES;
                            v13.pNext = &v12;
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
                            desc_idx = v12.descriptorIndexing ? 1 : 0;
                            timeline_sem = v12.timelineSemaphore ? 1 : 0;
                            bda = v12.bufferDeviceAddress ? 1 : 0;
                        } else if (get_feat) {
                            get_feat(pd, &f);
                        }
                        geom = f.geometryShader ? 1 : 0;
                        fill_non_solid = f.fillModeNonSolid ? 1 : 0;
                        logic_op = f.logicOp ? 1 : 0;
                        vpipe_stores = f.vertexPipelineStoresAndAtomics ? 1 : 0;
                        i64 = f.shaderInt64 ? 1 : 0;

                        /* Minimal independent Vulkan device + buffer + waitIdle smoke check (zero spoofing). */
                        if (create_dev && destroy_dev) {
                            float prio = 1.0f;
                            MiniVkDevQueueInfo qi = {2 /* QUEUE_CREATE_INFO */, NULL, 0, 0, 1, &prio};
                            MiniVkDevCreateInfo di = {3 /* DEVICE_CREATE_INFO */, NULL, 0, 1, &qi, 0, NULL, 0, NULL, NULL};
                            VkDevice dev = NULL;
                            VkResult dr = create_dev(pd, &di, NULL, &dev);
                            if (dr == VK_SUCCESS && dev) {
                                dev_ok = 1;
                                if (create_buf && destroy_buf) {
                                    MiniVkBufCreateInfo bi = {12 /* BUFFER_CREATE_INFO */, NULL, 0, 256, 0x10 /* TRANSFER_DST */, 0, 0, NULL};
                                    VkBuffer buf = 0;
                                    VkResult br = create_buf(dev, &bi, NULL, &buf);
                                    if (br == VK_SUCCESS && buf) {
                                        buf_ok = 1;
                                        destroy_buf(dev, buf, NULL);
                                    } else {
                                        vk_smoke_err = (int)br;
                                    }
                                }
                                if (dev_wait) {
                                    VkResult wr = dev_wait(dev);
                                    if (wr == VK_SUCCESS) wait_ok = 1;
                                    else if (!vk_smoke_err) vk_smoke_err = (int)wr;
                                }
                                destroy_dev(dev, NULL);
                            } else {
                                vk_smoke_err = (int)dr;
                            }
                        }
                    }
                }
                if (destroy_inst) destroy_inst(inst, NULL);
            }
        }
    }

    printf("WINE_PE_CAPS opengl=%d vulkan_loader=%d vk_devices=%d api_version=%u.%u.%u device_name=%s dyn_render=%d sync2=%d geom=%d fill_non_solid=%d logic_op=%d vpipe_stores=%d shader_int64=%d desc_idx=%d timeline_sem=%d bda=%d\n",
           gl ? 1 : 0,
           vk ? 1 : 0,
           vk_devices,
           api_major, api_minor, api_patch,
           dev_name,
           dyn_render, sync2, geom, fill_non_solid, logic_op, vpipe_stores, i64, desc_idx, timeline_sem, bda);
    printf("WINE_PE_VK_SMOKE inst_ver=%u.%u.%u dev_ok=%d buf_ok=%d wait_ok=%d err=%d\n",
           inst_maj, inst_min, inst_pat, dev_ok, buf_ok, wait_ok, vk_smoke_err);
    if (vk) FreeLibrary(vk);
    if (gl) FreeLibrary(gl);
}

typedef struct {
    DWORD completed_count;
    int timed_out;
    MMRESULT unprepare_err;
    MMRESULT close_err;
    int queued_leak;
} WaveDrainResult;

static int hdr_is_done_and_dequeued(const WAVEHDR *h) {
    return (h->dwFlags & WHDR_DONE) && !(h->dwFlags & WHDR_INQUEUE);
}

static WaveDrainResult drain_and_free_waveout(
    HWAVEOUT hwo,
    WAVEHDR *hdrs,
    int16_t **bufs,
    DWORD submitted,
    DWORD total_bufs,
    DWORD timeout_ms,
    PFN_waveOutReset fn_reset,
    PFN_waveOutUnprepareHeader fn_unprep,
    PFN_waveOutClose fn_close
) {
    WaveDrainResult res;
    memset(&res, 0, sizeof(res));

    /* Bounded completion wait using wrap-safe tick difference (never fixed sleep!). */
    DWORD start = GetTickCount();
    while (res.completed_count < submitted) {
        DWORD done = 0;
        for (DWORD b = 0; b < submitted; b++) {
            if (hdr_is_done_and_dequeued(&hdrs[b])) done++;
        }
        res.completed_count = done;
        if (done >= submitted) break;
        if ((DWORD)(GetTickCount() - start) >= timeout_ms) {
            res.timed_out = 1;
            break;
        }
        Sleep(5);
    }

    /* On timeout, call waveOutReset and re-wait so driver releases ownership before unprepare. */
    if (res.timed_out && fn_reset) {
        (void)fn_reset(hwo);
        DWORD rstart = GetTickCount();
        for (;;) {
            DWORD done = 0;
            for (DWORD b = 0; b < submitted; b++) {
                if (hdr_is_done_and_dequeued(&hdrs[b])) done++;
            }
            if (done >= submitted || (DWORD)(GetTickCount() - rstart) >= 2000u) break;
            Sleep(5);
        }
    }

    /* Unprepare strictly checked buffers; NEVER free(buf) if still queued or unprepare failed! */
    for (DWORD b = 0; b < total_bufs; b++) {
        if (!bufs[b]) continue;
        int safe_to_free = 1;
        if (hdrs[b].dwFlags & WHDR_PREPARED) {
            if (hdrs[b].dwFlags & WHDR_INQUEUE) {
                safe_to_free = 0;
                res.queued_leak = 1;
                if (res.unprepare_err == MMSYSERR_NOERROR) res.unprepare_err = WAVERR_STILLPLAYING;
            } else {
                MMRESULT u = fn_unprep(hwo, &hdrs[b], sizeof(hdrs[b]));
                if (u != MMSYSERR_NOERROR) {
                    safe_to_free = 0;
                    res.queued_leak = 1;
                    if (res.unprepare_err == MMSYSERR_NOERROR) res.unprepare_err = u;
                } else if (hdrs[b].dwFlags & WHDR_INQUEUE) {
                    safe_to_free = 0;
                    res.queued_leak = 1;
                    if (res.unprepare_err == MMSYSERR_NOERROR) res.unprepare_err = WAVERR_STILLPLAYING;
                }
            }
        }
        if (safe_to_free) {
            free(bufs[b]);
            bufs[b] = NULL;
        }
    }

    res.close_err = fn_close(hwo);
    return res;
}

static int probe_audio(DWORD timeout_ms) {
    HMODULE wm = LoadLibraryA("winmm.dll");
    UINT devs = 0;
    int opened = 0;
    DWORD accepted_frames = 0;
    DWORD completed_frames = 0;
    int timed_out = 0;
    int queued_leak = 0;
    MMRESULT err = 0;
    MMRESULT unprepare_err = 0;
    MMRESULT close_err = 0;

    if (!wm) {
        printf("WINE_PE_AUDIO winmm=0 devs=0 opened=0 written_frames=0 accepted_frames=0 completed_frames=0 timed_out=0 unprepare_err=0 close_err=0 queued_leak=0 err=%lu\n",
               (unsigned long)GetLastError());
        return 0;
    }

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
        err = fn_open(&hwo, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL);
        if (err == MMSYSERR_NOERROR && hwo) {
            opened = 1;
            const DWORD frames = 4800; /* 100 ms deterministic triangle-wave tone */
            int16_t *pcm = (int16_t *)calloc((size_t)frames * 2, sizeof(int16_t));
            WAVEHDR hdr;
            memset(&hdr, 0, sizeof(hdr));
            DWORD submitted = 0;
            if (pcm) {
                for (DWORD i = 0; i < frames; i++) {
                    int16_t s = (int16_t)(((int)(i % 100) - 50) * 160);
                    pcm[i * 2] = s;
                    pcm[i * 2 + 1] = s;
                }
                hdr.lpData = (LPSTR)pcm;
                hdr.dwBufferLength = frames * fmt.nBlockAlign;
                err = fn_prep(hwo, &hdr, sizeof(hdr));
                if (err == MMSYSERR_NOERROR) {
                    err = fn_write(hwo, &hdr, sizeof(hdr));
                    if (err == MMSYSERR_NOERROR) {
                        accepted_frames = frames;
                        submitted = 1;
                    }
                }
            }
            WaveDrainResult dr = drain_and_free_waveout(hwo, &hdr, &pcm, submitted, 1, timeout_ms, fn_reset, fn_unprep, fn_close);
            completed_frames = dr.completed_count * frames;
            timed_out = dr.timed_out;
            unprepare_err = dr.unprepare_err;
            close_err = dr.close_err;
            queued_leak = dr.queued_leak;
        }
    }
    printf("WINE_PE_AUDIO winmm=1 devs=%u opened=%d written_frames=%lu accepted_frames=%lu completed_frames=%lu timed_out=%d unprepare_err=%u close_err=%u queued_leak=%d err=%u\n",
           devs, opened, (unsigned long)accepted_frames, (unsigned long)accepted_frames, (unsigned long)completed_frames,
           timed_out, (unsigned)unprepare_err, (unsigned)close_err, queued_leak, (unsigned)err);
    FreeLibrary(wm);
    if (queued_leak || unprepare_err != MMSYSERR_NOERROR || close_err != MMSYSERR_NOERROR) return 54;
    return 0;
}

static int run_audio_stream(DWORD timeout_ms) {
    HMODULE wm = LoadLibraryA("winmm.dll");
    if (!wm) {
        printf("WINE_PE_AUDIO_STREAM devs=0 buffers=8 completed=0 accepted_frames=0 completed_frames=0 expected_frames=9600 timed_out=0 unprepare_err=0 close_err=0 queued_leak=0 err=%lu\n",
               (unsigned long)GetLastError());
        return 50;
    }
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

    UINT devs = fn_num ? fn_num() : 0;
    if (devs == 0 || !fn_open || !fn_prep || !fn_write || !fn_unprep || !fn_reset || !fn_close) {
        printf("WINE_PE_AUDIO_STREAM devs=%u buffers=8 completed=0 accepted_frames=0 completed_frames=0 expected_frames=9600 timed_out=0 unprepare_err=0 close_err=0 queued_leak=0 err=2\n", devs);
        FreeLibrary(wm);
        return 51;
    }

    WAVEFORMATEX fmt;
    memset(&fmt, 0, sizeof(fmt));
    fmt.wFormatTag = WAVE_FORMAT_PCM;
    fmt.nChannels = 2;
    fmt.nSamplesPerSec = 48000;
    fmt.wBitsPerSample = 16;
    fmt.nBlockAlign = (WORD)(fmt.nChannels * (fmt.wBitsPerSample / 8));
    fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;

    HWAVEOUT hwo = NULL;
    MMRESULT err = fn_open(&hwo, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL);
    if (err != MMSYSERR_NOERROR || !hwo) {
        printf("WINE_PE_AUDIO_STREAM devs=%u buffers=8 completed=0 accepted_frames=0 completed_frames=0 expected_frames=9600 timed_out=0 unprepare_err=0 close_err=0 queued_leak=0 err=%u\n",
               devs, (unsigned)err);
        FreeLibrary(wm);
        return 52;
    }

    enum { NBUF = 8, BFRAMES = 1200 };
    WAVEHDR hdrs[NBUF];
    int16_t *bufs[NBUF];
    memset(hdrs, 0, sizeof(hdrs));
    memset(bufs, 0, sizeof(bufs));

    DWORD submitted = 0;
    for (int b = 0; b < NBUF; b++) {
        bufs[b] = (int16_t *)calloc((size_t)BFRAMES * 2, sizeof(int16_t));
        if (!bufs[b]) { err = MMSYSERR_NOMEM; break; }
        for (int i = 0; i < BFRAMES; i++) {
            DWORD g = (DWORD)b * BFRAMES + (DWORD)i;
            int16_t s = (int16_t)(((int)(g % 100) - 50) * 160);
            bufs[b][i * 2] = s;
            bufs[b][i * 2 + 1] = s;
        }
        hdrs[b].lpData = (LPSTR)bufs[b];
        hdrs[b].dwBufferLength = BFRAMES * fmt.nBlockAlign;
        err = fn_prep(hwo, &hdrs[b], sizeof(hdrs[b]));
        if (err != MMSYSERR_NOERROR) break;
        err = fn_write(hwo, &hdrs[b], sizeof(hdrs[b]));
        if (err != MMSYSERR_NOERROR) break;
        submitted++;
    }

    WaveDrainResult dr = drain_and_free_waveout(hwo, hdrs, bufs, submitted, NBUF, timeout_ms, fn_reset, fn_unprep, fn_close);
    FreeLibrary(wm);

    DWORD accepted_frames = submitted * BFRAMES;
    DWORD completed_frames = dr.completed_count * BFRAMES;
    int ok = (err == MMSYSERR_NOERROR &&
              dr.completed_count == NBUF &&
              !dr.timed_out &&
              dr.unprepare_err == MMSYSERR_NOERROR &&
              dr.close_err == MMSYSERR_NOERROR &&
              !dr.queued_leak);
    printf("WINE_PE_AUDIO_STREAM devs=%u buffers=%d completed=%lu frames=%lu accepted_frames=%lu completed_frames=%lu expected_frames=%d timed_out=%d unprepare_err=%u close_err=%u queued_leak=%d err=%u\n",
           devs, NBUF, (unsigned long)dr.completed_count, (unsigned long)completed_frames,
           (unsigned long)accepted_frames, (unsigned long)completed_frames, NBUF * BFRAMES,
           dr.timed_out, (unsigned)dr.unprepare_err, (unsigned)dr.close_err, dr.queued_leak, (unsigned)err);
    return ok ? 0 : 53;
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
    int renderer_vk = 0;
    int audio_stream = 0;
    DWORD auto_click_ms = 150;
    DWORD auto_exit_ms = 400;
    DWORD audio_timeout_ms = 5000;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--headless-diag")) headless_diag = 1;
        else if (!strcmp(argv[i], "--gui")) headless_diag = 0;
        else if (!strcmp(argv[i], "--audio-stream")) audio_stream = 1;
        else if (!strcmp(argv[i], "--audio-timeout-ms") && i + 1 < argc) audio_timeout_ms = (DWORD)strtoul(argv[++i], NULL, 10);
        else if (!strcmp(argv[i], "--renderer") && i + 1 < argc) {
            const char *ren = argv[++i];
            if (!strcmp(ren, "vulkan")) renderer_vk = 1;
            else if (!strcmp(ren, "opengl")) renderer_vk = 0;
            else { printf("WINE_PE_EXIT status=2 err=bad_renderer\n"); return 2; }
        }
        else if (!strcmp(argv[i], "--auto-click-ms") && i + 1 < argc) auto_click_ms = (DWORD)strtoul(argv[++i], NULL, 10);
        else if (!strcmp(argv[i], "--auto-exit-ms") && i + 1 < argc) auto_exit_ms = (DWORD)strtoul(argv[++i], NULL, 10);
        else if (!strcmp(argv[i], "--help")) {
            printf("Usage: pe_scene_probe.exe [--headless-diag | --gui] [--renderer opengl|vulkan] [--auto-click-ms N] [--auto-exit-ms N]\n");
            return 0;
        }
    }

    probe_init_info();
    probe_reservations();
    probe_caps();
    int audio_rc = probe_audio(audio_timeout_ms);
    if (audio_rc != 0) {
        printf("WINE_PE_EXIT status=%d mode=audio-cleanup-error\n", audio_rc);
        return audio_rc;
    }

    if (audio_stream) {
        int rc = run_audio_stream(audio_timeout_ms);
        printf("WINE_PE_EXIT status=%d mode=audio-stream\n", rc);
        return rc;
    }

    if (headless_diag) {
        printf("WINE_PE_EXIT status=0 mode=headless-diag\n");
        return 0;
    }

    if (renderer_vk) {
        int rc = run_vulkan_indexed_draw();
        printf("WINE_PE_EXIT status=%d mode=vulkan\n", rc);
        return rc;
    }

    int rc = run_gui(auto_click_ms, auto_exit_ms);
    printf("WINE_PE_EXIT status=%d mode=gui\n", rc);
    return rc;
}
