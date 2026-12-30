// SPDX-License-Identifier: MIT
// Self-contained offscreen Vulkan 1.0/1.2 indexed+vertex quad draw + readback probe.
// Dynamically loads vulkan-1.dll (zero hard link dependency) and never spoofs VkResult.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "pe_vk_draw.h"
#include "pe_vk_shaders.h"

/* Minimal ABI-exact Vulkan 1.0 structs (x86-64 LP64/LLP64 compatible; handles are 64-bit). */
typedef uint32_t VkFlags;
typedef uint32_t VkBool32;
typedef int32_t VkResult;
typedef uint64_t VkDeviceSize;
typedef uint64_t VkHandle64;
typedef void *VkInstance;
typedef void *VkPhysicalDevice;
typedef void *VkDevice;
typedef void *VkQueue;
typedef void *VkCommandBuffer;
typedef void (*PFN_vkVoidFunction)(void);

#define VK_SUCCESS 0
#define VK_NULL_H 0ULL
#define VK_WHOLE_SIZE (~0ULL)
#define VK_API_VERSION_1_2 (((uint32_t)1 << 22) | ((uint32_t)2 << 12))
#define VK_FORMAT_R8G8B8A8_UNORM 37
#define VK_FORMAT_R32G32_SFLOAT 103
#define VK_FORMAT_R32G32B32_SFLOAT 106
#define VK_IMAGE_TYPE_2D 1
#define VK_IMAGE_TILING_OPTIMAL 0
#define VK_IMAGE_LAYOUT_UNDEFINED 0
#define VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL 6
#define VK_IMAGE_USAGE_TRANSFER_SRC_BIT 0x01
#define VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT 0x10
#define VK_IMAGE_ASPECT_COLOR_BIT 0x01
#define VK_BUFFER_USAGE_TRANSFER_DST_BIT 0x02
#define VK_BUFFER_USAGE_INDEX_BUFFER_BIT 0x40
#define VK_BUFFER_USAGE_VERTEX_BUFFER_BIT 0x80
#define VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT 0x02
#define VK_MEMORY_PROPERTY_HOST_COHERENT_BIT 0x04
#define VK_QUEUE_GRAPHICS_BIT 0x01
#define VK_ATTACHMENT_LOAD_OP_CLEAR 1
#define VK_ATTACHMENT_STORE_OP_STORE 0
#define VK_ATTACHMENT_LOAD_OP_DONT_CARE 2
#define VK_ATTACHMENT_STORE_OP_DONT_CARE 1
#define VK_PIPELINE_BIND_POINT_GRAPHICS 0
#define VK_SHADER_STAGE_VERTEX_BIT 0x01
#define VK_SHADER_STAGE_FRAGMENT_BIT 0x10
#define VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST 3
#define VK_POLYGON_MODE_FILL 0
#define VK_CULL_MODE_NONE 0
#define VK_FRONT_FACE_COUNTER_CLOCKWISE 0
#define VK_SAMPLE_COUNT_1_BIT 1
#define VK_COLOR_COMPONENT_ALL 0x0F
#define VK_INDEX_TYPE_UINT16 0
#define VK_SUBPASS_CONTENTS_INLINE 0
#define VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT 0x100
#define VK_ACCESS_TRANSFER_READ_BIT 0x800
#define VK_ACCESS_HOST_READ_BIT 0x2000
#define VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT 0x400
#define VK_PIPELINE_STAGE_TRANSFER_BIT 0x1000
#define VK_PIPELINE_STAGE_HOST_BIT 0x4000

typedef struct { int sType; const void *pNext; const char *app; uint32_t av; const char *eng; uint32_t ev; uint32_t api; } VAppInfo;
typedef struct { int sType; const void *pNext; VkFlags f; const VAppInfo *ai; uint32_t lc; const char *const *ln; uint32_t ec; const char *const *en; } VInstCI;
typedef struct { VkFlags queueFlags; uint32_t queueCount; uint32_t tsBits; uint32_t gran[3]; } VQueueFamProps;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t qfi; uint32_t qc; const float *prio; } VDevQueueCI;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t qcc; const VDevQueueCI *qci; uint32_t lc; const char *const *ln; uint32_t ec; const char *const *en; const void *feat; } VDevCI;
typedef struct { VkFlags propertyFlags; uint32_t heapIndex; } VMemType;
typedef struct { VkDeviceSize size; VkFlags flags; } VMemHeap;
typedef struct { uint32_t memoryTypeCount; VMemType memoryTypes[32]; uint32_t memoryHeapCount; VMemHeap memoryHeaps[16]; } VMemProps;
typedef struct { VkDeviceSize size; VkDeviceSize alignment; uint32_t memoryTypeBits; } VMemReq;
typedef struct { int sType; const void *pNext; VkDeviceSize allocationSize; uint32_t memoryTypeIndex; } VMemAlloc;
typedef struct { int sType; const void *pNext; VkFlags f; VkDeviceSize size; VkFlags usage; int sharing; uint32_t qfc; const uint32_t *qfi; } VBufCI;
typedef struct { uint32_t w, h, d; } VExt3D;
typedef struct { int sType; const void *pNext; VkFlags f; int type; int fmt; VExt3D ext; uint32_t mips, layers; int samples; int tiling; VkFlags usage; int sharing; uint32_t qfc; const uint32_t *qfi; int layout; } VImgCI;
typedef struct { uint32_t r, g, b, a; } VCompMap;
typedef struct { VkFlags aspect; uint32_t baseMip, levelCount, baseLayer, layerCount; } VSubRange;
typedef struct { int sType; const void *pNext; VkFlags f; VkHandle64 img; int viewType; int fmt; VCompMap comp; VSubRange range; } VImgViewCI;
typedef struct { VkFlags f; int fmt; int samples; int loadOp; int storeOp; int stLoadOp; int stStoreOp; int initLayout; int finalLayout; } VAttDesc;
typedef struct { uint32_t att; int layout; } VAttRef;
typedef struct { VkFlags f; int bindPt; uint32_t inCnt; const VAttRef *inAtt; uint32_t colCnt; const VAttRef *colAtt; const VAttRef *resAtt; const VAttRef *dsAtt; uint32_t presCnt; const uint32_t *pres; } VSubpassDesc;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t attCnt; const VAttDesc *atts; uint32_t subCnt; const VSubpassDesc *subs; uint32_t depCnt; const void *deps; } VRenderPassCI;
typedef struct { int sType; const void *pNext; VkFlags f; VkHandle64 rp; uint32_t attCnt; const VkHandle64 *atts; uint32_t w, h, layers; } VFbCI;
typedef struct { int sType; const void *pNext; VkFlags f; size_t codeSize; const uint32_t *pCode; } VShaderCI;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t setCnt; const VkHandle64 *sets; uint32_t pushCnt; const void *pushes; } VPipeLayoutCI;
typedef struct { int sType; const void *pNext; VkFlags f; int stage; VkHandle64 module; const char *name; const void *spec; } VPipeStageCI;
typedef struct { uint32_t binding, stride; int inputRate; } VVtxBind;
typedef struct { uint32_t location, binding; int fmt; uint32_t offset; } VVtxAttr;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t bindCnt; const VVtxBind *binds; uint32_t attrCnt; const VVtxAttr *attrs; } VVtxInputCI;
typedef struct { int sType; const void *pNext; VkFlags f; int topology; VkBool32 restart; } VIAStateCI;
typedef struct { float x, y, w, h, minD, maxD; } VViewport;
typedef struct { int32_t x, y; uint32_t w, h; } VRect2D;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t vpCnt; const VViewport *vps; uint32_t scCnt; const VRect2D *scs; } VVpStateCI;
typedef struct { int sType; const void *pNext; VkFlags f; VkBool32 dc, rd; int poly; VkFlags cull; int front; VkBool32 db; float dbc, dbcl, dbs; float lw; } VRastStateCI;
typedef struct { int sType; const void *pNext; VkFlags f; int samples; VkBool32 sS; float mSS; const uint32_t *sm; VkBool32 a2c, a2o; } VMSStateCI;
typedef struct { VkBool32 en; int sf, df, op, saf, daf, aop; VkFlags mask; } VBlendAtt;
typedef struct { int sType; const void *pNext; VkFlags f; VkBool32 loEn; int lo; uint32_t attCnt; const VBlendAtt *atts; float bc[4]; } VBlendCI;
typedef struct {
    int sType; const void *pNext; VkFlags f;
    uint32_t stageCount; const VPipeStageCI *stages;
    const VVtxInputCI *vi; const VIAStateCI *ia; const void *tess;
    const VVpStateCI *vp; const VRastStateCI *rast; const VMSStateCI *ms;
    const void *ds; const VBlendCI *cb; const void *dyn;
    VkHandle64 layout; VkHandle64 rp; uint32_t subpass; VkHandle64 basePipe; int32_t baseIdx;
} VGfxPipeCI;
typedef struct { int sType; const void *pNext; VkFlags f; uint32_t qfi; } VCmdPoolCI;
typedef struct { int sType; const void *pNext; VkHandle64 pool; int level; uint32_t count; } VCmdAlloc;
typedef struct { int sType; const void *pNext; VkFlags f; const void *inh; } VCmdBegin;
typedef struct { float rgba[4]; } VClearCol;
typedef struct { int sType; const void *pNext; VkHandle64 rp; VkHandle64 fb; VRect2D area; uint32_t clrCnt; const VClearCol *clrs; } VRpBegin;
typedef struct { VkFlags aspect; uint32_t mip, baseLayer, layerCount; } VSubLayers;
typedef struct { VkDeviceSize bufOff; uint32_t rowLen, imgH; VSubLayers sub; int32_t ox, oy, oz; VExt3D ext; } VBufImgCopy;
typedef struct { int sType; const void *pNext; VkFlags srcA, dstA; int oldL, newL; uint32_t srcQ, dstQ; VkHandle64 img; VSubRange range; } VImgBar;
typedef struct { int sType; const void *pNext; uint32_t waitCnt; const VkHandle64 *waits; const VkFlags *stages; uint32_t cmdCnt; const VkHandle64 *cmds; uint32_t sigCnt; const VkHandle64 *sigs; } VSubmit;
typedef struct { float x, y, r, g, b; } ProbeVertex;

#define LOAD_GIPA(var, name) do { PFN_vkVoidFunction _f = gipa(inst, name); memcpy(&(var), &_f, sizeof(var)); } while (0)
#define LOAD_DEV(var, name) do { PFN_vkVoidFunction _f = gdpa(dev, name); memcpy(&(var), &_f, sizeof(var)); } while (0)

typedef struct {
    VkDevice dev;
    VkHandle64 buf;
    VkHandle64 mem;
} OwnedBuf;

static uint32_t find_mem_type(const VMemProps *mp, uint32_t bits, VkFlags want) {
    for (uint32_t i = 0; i < mp->memoryTypeCount; i++) {
        if ((bits & (1u << i)) && ((mp->memoryTypes[i].propertyFlags & want) == want)) return i;
    }
    return UINT32_MAX;
}

static int rgb_ne(const uint8_t *a, const uint8_t *b) {
    return a[0] != b[0] || a[1] != b[1] || a[2] != b[2];
}

int run_vulkan_indexed_draw(void) {
    const uint32_t W = 320, H = 240;
    const VkDeviceSize readback_bytes = (VkDeviceSize)W * H * 4;
    HMODULE vk = LoadLibraryA("vulkan-1.dll");
    if (!vk) {
        printf("WINE_PE_VK_DRAW ok=0 stage=load_library err=%lu\n", (unsigned long)GetLastError());
        return 30;
    }
    PFN_vkVoidFunction (*gipa)(VkInstance, const char *) = NULL;
    FARPROC fp = GetProcAddress(vk, "vkGetInstanceProcAddr");
    memcpy(&gipa, &fp, sizeof(gipa));
    if (!gipa) { FreeLibrary(vk); printf("WINE_PE_VK_DRAW ok=0 stage=gipa err=-1\n"); return 31; }

    VkInstance inst = NULL;
    VkResult (*createInst)(const VInstCI *, const void *, VkInstance *) = NULL;
    LOAD_GIPA(createInst, "vkCreateInstance");
    VAppInfo app = {0, NULL, "pe_scene_probe", 1, "pe_scene_probe", 1, VK_API_VERSION_1_2};
    VInstCI ici = {1, NULL, 0, &app, 0, NULL, 0, NULL};
    VkResult r = createInst ? createInst(&ici, NULL, &inst) : -1;
    if (r != VK_SUCCESS || !inst) {
        printf("WINE_PE_VK_DRAW ok=0 stage=create_instance err=%d\n", (int)r);
        FreeLibrary(vk);
        return 32;
    }

    void (*destroyInst)(VkInstance, const void *) = NULL;
    VkResult (*enumPD)(VkInstance, uint32_t *, VkPhysicalDevice *) = NULL;
    void (*getQFP)(VkPhysicalDevice, uint32_t *, VQueueFamProps *) = NULL;
    void (*getMemP)(VkPhysicalDevice, VMemProps *) = NULL;
    VkResult (*createDev)(VkPhysicalDevice, const VDevCI *, const void *, VkDevice *) = NULL;
    PFN_vkVoidFunction (*gdpa)(VkDevice, const char *) = NULL;
    LOAD_GIPA(destroyInst, "vkDestroyInstance");
    LOAD_GIPA(enumPD, "vkEnumeratePhysicalDevices");
    LOAD_GIPA(getQFP, "vkGetPhysicalDeviceQueueFamilyProperties");
    LOAD_GIPA(getMemP, "vkGetPhysicalDeviceMemoryProperties");
    LOAD_GIPA(createDev, "vkCreateDevice");
    LOAD_GIPA(gdpa, "vkGetDeviceProcAddr");

    uint32_t pdCount = 0;
    VkPhysicalDevice pd = NULL;
    if (!enumPD || enumPD(inst, &pdCount, NULL) != VK_SUCCESS || pdCount == 0) {
        printf("WINE_PE_VK_DRAW ok=0 stage=no_physical_device err=-1\n");
        if (destroyInst) destroyInst(inst, NULL);
        FreeLibrary(vk);
        return 33;
    }
    uint32_t one = 1;
    enumPD(inst, &one, &pd);

    uint32_t qfCount = 0;
    getQFP(pd, &qfCount, NULL);
    VQueueFamProps *qfp = (VQueueFamProps *)calloc(qfCount ? qfCount : 1, sizeof(*qfp));
    getQFP(pd, &qfCount, qfp);
    uint32_t gfxQ = UINT32_MAX;
    for (uint32_t i = 0; i < qfCount; i++) {
        if (qfp[i].queueFlags & VK_QUEUE_GRAPHICS_BIT) { gfxQ = i; break; }
    }
    free(qfp);
    if (gfxQ == UINT32_MAX) {
        printf("WINE_PE_VK_DRAW ok=0 stage=no_graphics_queue err=-1\n");
        destroyInst(inst, NULL);
        FreeLibrary(vk);
        return 34;
    }

    float qprio = 1.0f;
    VDevQueueCI qci = {2, NULL, 0, gfxQ, 1, &qprio};
    VDevCI dci = {3, NULL, 0, 1, &qci, 0, NULL, 0, NULL, NULL};
    VkDevice dev = NULL;
    r = createDev(pd, &dci, NULL, &dev);
    if (r != VK_SUCCESS || !dev) {
        printf("WINE_PE_VK_DRAW ok=0 stage=create_device err=%d\n", (int)r);
        destroyInst(inst, NULL);
        FreeLibrary(vk);
        return 35;
    }

    VMemProps mp;
    getMemP(pd, &mp);

    void (*destroyDev)(VkDevice, const void *) = NULL;
    void (*getQueue)(VkDevice, uint32_t, uint32_t, VkQueue *) = NULL;
    VkResult (*createImg)(VkDevice, const VImgCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyImg)(VkDevice, VkHandle64, const void *) = NULL;
    void (*getImgMR)(VkDevice, VkHandle64, VMemReq *) = NULL;
    VkResult (*bindImgMem)(VkDevice, VkHandle64, VkHandle64, VkDeviceSize) = NULL;
    VkResult (*createImgView)(VkDevice, const VImgViewCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyImgView)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*createBuf)(VkDevice, const VBufCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyBuf)(VkDevice, VkHandle64, const void *) = NULL;
    void (*getBufMR)(VkDevice, VkHandle64, VMemReq *) = NULL;
    VkResult (*bindBufMem)(VkDevice, VkHandle64, VkHandle64, VkDeviceSize) = NULL;
    VkResult (*allocMem)(VkDevice, const VMemAlloc *, const void *, VkHandle64 *) = NULL;
    void (*freeMem)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*mapMem)(VkDevice, VkHandle64, VkDeviceSize, VkDeviceSize, VkFlags, void **) = NULL;
    void (*unmapMem)(VkDevice, VkHandle64) = NULL;
    VkResult (*createRP)(VkDevice, const VRenderPassCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyRP)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*createFB)(VkDevice, const VFbCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyFB)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*createSM)(VkDevice, const VShaderCI *, const void *, VkHandle64 *) = NULL;
    void (*destroySM)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*createPL)(VkDevice, const VPipeLayoutCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyPL)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*createGP)(VkDevice, VkHandle64, uint32_t, const VGfxPipeCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyPipe)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*createPool)(VkDevice, const VCmdPoolCI *, const void *, VkHandle64 *) = NULL;
    void (*destroyPool)(VkDevice, VkHandle64, const void *) = NULL;
    VkResult (*allocCB)(VkDevice, const VCmdAlloc *, VkCommandBuffer *) = NULL;
    VkResult (*beginCB)(VkCommandBuffer, const VCmdBegin *) = NULL;
    VkResult (*endCB)(VkCommandBuffer) = NULL;
    VkResult (*resetCB)(VkCommandBuffer, VkFlags) = NULL;
    void (*cmdBeginRP)(VkCommandBuffer, const VRpBegin *, int) = NULL;
    void (*cmdEndRP)(VkCommandBuffer) = NULL;
    void (*cmdBindPipe)(VkCommandBuffer, int, VkHandle64) = NULL;
    void (*cmdBindVB)(VkCommandBuffer, uint32_t, uint32_t, const VkHandle64 *, const VkDeviceSize *) = NULL;
    void (*cmdBindIB)(VkCommandBuffer, VkHandle64, VkDeviceSize, int) = NULL;
    void (*cmdDrawIdx)(VkCommandBuffer, uint32_t, uint32_t, uint32_t, int32_t, uint32_t) = NULL;
    void (*cmdBarrier)(VkCommandBuffer, VkFlags, VkFlags, VkFlags, uint32_t, const void *, uint32_t, const void *, uint32_t, const VImgBar *) = NULL;
    void (*cmdCopyImgToBuf)(VkCommandBuffer, VkHandle64, int, VkHandle64, uint32_t, const VBufImgCopy *) = NULL;
    VkResult (*qSubmit)(VkQueue, uint32_t, const VSubmit *, VkHandle64) = NULL;
    VkResult (*qWait)(VkQueue) = NULL;

    LOAD_DEV(destroyDev, "vkDestroyDevice"); LOAD_DEV(getQueue, "vkGetDeviceQueue");
    LOAD_DEV(createImg, "vkCreateImage"); LOAD_DEV(destroyImg, "vkDestroyImage");
    LOAD_DEV(getImgMR, "vkGetImageMemoryRequirements"); LOAD_DEV(bindImgMem, "vkBindImageMemory");
    LOAD_DEV(createImgView, "vkCreateImageView"); LOAD_DEV(destroyImgView, "vkDestroyImageView");
    LOAD_DEV(createBuf, "vkCreateBuffer"); LOAD_DEV(destroyBuf, "vkDestroyBuffer");
    LOAD_DEV(getBufMR, "vkGetBufferMemoryRequirements"); LOAD_DEV(bindBufMem, "vkBindBufferMemory");
    LOAD_DEV(allocMem, "vkAllocateMemory"); LOAD_DEV(freeMem, "vkFreeMemory");
    LOAD_DEV(mapMem, "vkMapMemory"); LOAD_DEV(unmapMem, "vkUnmapMemory");
    LOAD_DEV(createRP, "vkCreateRenderPass"); LOAD_DEV(destroyRP, "vkDestroyRenderPass");
    LOAD_DEV(createFB, "vkCreateFramebuffer"); LOAD_DEV(destroyFB, "vkDestroyFramebuffer");
    LOAD_DEV(createSM, "vkCreateShaderModule"); LOAD_DEV(destroySM, "vkDestroyShaderModule");
    LOAD_DEV(createPL, "vkCreatePipelineLayout"); LOAD_DEV(destroyPL, "vkDestroyPipelineLayout");
    LOAD_DEV(createGP, "vkCreateGraphicsPipelines"); LOAD_DEV(destroyPipe, "vkDestroyPipeline");
    LOAD_DEV(createPool, "vkCreateCommandPool"); LOAD_DEV(destroyPool, "vkDestroyCommandPool");
    LOAD_DEV(allocCB, "vkAllocateCommandBuffers"); LOAD_DEV(beginCB, "vkBeginCommandBuffer");
    LOAD_DEV(endCB, "vkEndCommandBuffer"); LOAD_DEV(resetCB, "vkResetCommandBuffer");
    LOAD_DEV(cmdBeginRP, "vkCmdBeginRenderPass"); LOAD_DEV(cmdEndRP, "vkCmdEndRenderPass");
    LOAD_DEV(cmdBindPipe, "vkCmdBindPipeline"); LOAD_DEV(cmdBindVB, "vkCmdBindVertexBuffers");
    LOAD_DEV(cmdBindIB, "vkCmdBindIndexBuffer"); LOAD_DEV(cmdDrawIdx, "vkCmdDrawIndexed");
    LOAD_DEV(cmdBarrier, "vkCmdPipelineBarrier"); LOAD_DEV(cmdCopyImgToBuf, "vkCmdCopyImageToBuffer");
    LOAD_DEV(qSubmit, "vkQueueSubmit"); LOAD_DEV(qWait, "vkQueueWaitIdle");

    VkQueue queue = NULL;
    getQueue(dev, gfxQ, 0, &queue);

    int rc = 40;
    VkHandle64 img = VK_NULL_H, imgMem = VK_NULL_H, view = VK_NULL_H, rp = VK_NULL_H, fb = VK_NULL_H;
    VkHandle64 smV = VK_NULL_H, smF = VK_NULL_H, pl = VK_NULL_H, pipe = VK_NULL_H, pool = VK_NULL_H;
    VkHandle64 vb[2] = {0, 0}, vbMem[2] = {0, 0}, ib = 0, ibMem = 0, rb = 0, rbMem = 0;

    VImgCI imgCI = {14, NULL, 0, VK_IMAGE_TYPE_2D, VK_FORMAT_R8G8B8A8_UNORM, {W, H, 1}, 1, 1, VK_SAMPLE_COUNT_1_BIT, VK_IMAGE_TILING_OPTIMAL, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT, 0, 0, NULL, VK_IMAGE_LAYOUT_UNDEFINED};
    if ((r = createImg(dev, &imgCI, NULL, &img)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_image err=%d\n", (int)r); goto out; }
    VMemReq imr; getImgMR(dev, img, &imr);
    uint32_t imt = find_mem_type(&mp, imr.memoryTypeBits, 0x01 /* DEVICE_LOCAL */);
    if (imt == UINT32_MAX) imt = find_mem_type(&mp, imr.memoryTypeBits, 0);
    VMemAlloc ima = {5, NULL, imr.size, imt};
    if ((r = allocMem(dev, &ima, NULL, &imgMem)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=alloc_image err=%d\n", (int)r); goto out; }
    if ((r = bindImgMem(dev, img, imgMem, 0)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=bind_image err=%d\n", (int)r); goto out; }
    VImgViewCI ivCI = {15, NULL, 0, img, 1, VK_FORMAT_R8G8B8A8_UNORM, {0,0,0,0}, {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1}};
    if ((r = createImgView(dev, &ivCI, NULL, &view)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_view err=%d\n", (int)r); goto out; }

    VAttDesc att = {0, VK_FORMAT_R8G8B8A8_UNORM, VK_SAMPLE_COUNT_1_BIT, VK_ATTACHMENT_LOAD_OP_CLEAR, VK_ATTACHMENT_STORE_OP_STORE, VK_ATTACHMENT_LOAD_OP_DONT_CARE, VK_ATTACHMENT_STORE_OP_DONT_CARE, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL};
    VAttRef cref = {0, 2 /* COLOR_ATTACHMENT_OPTIMAL */};
    VSubpassDesc sub = {0, VK_PIPELINE_BIND_POINT_GRAPHICS, 0, NULL, 1, &cref, NULL, NULL, 0, NULL};
    VRenderPassCI rpCI = {38, NULL, 0, 1, &att, 1, &sub, 0, NULL};
    if ((r = createRP(dev, &rpCI, NULL, &rp)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_rp err=%d\n", (int)r); goto out; }
    VFbCI fbCI = {37, NULL, 0, rp, 1, &view, W, H, 1};
    if ((r = createFB(dev, &fbCI, NULL, &fb)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_fb err=%d\n", (int)r); goto out; }

    VShaderCI vsCI = {16, NULL, 0, sizeof(g_pe_vk_vert_spv), g_pe_vk_vert_spv};
    VShaderCI fsCI = {16, NULL, 0, sizeof(g_pe_vk_frag_spv), g_pe_vk_frag_spv};
    if ((r = createSM(dev, &vsCI, NULL, &smV)) != VK_SUCCESS || (r = createSM(dev, &fsCI, NULL, &smF)) != VK_SUCCESS) {
        printf("WINE_PE_VK_DRAW ok=0 stage=create_shader err=%d\n", (int)r); goto out;
    }
    VPipeLayoutCI plCI = {30, NULL, 0, 0, NULL, 0, NULL};
    if ((r = createPL(dev, &plCI, NULL, &pl)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_pl err=%d\n", (int)r); goto out; }

    VPipeStageCI stages[2] = {
        {18, NULL, 0, VK_SHADER_STAGE_VERTEX_BIT, smV, "main", NULL},
        {18, NULL, 0, VK_SHADER_STAGE_FRAGMENT_BIT, smF, "main", NULL},
    };
    VVtxBind vbind = {0, sizeof(ProbeVertex), 0};
    VVtxAttr vattr[2] = {
        {0, 0, VK_FORMAT_R32G32_SFLOAT, 0},
        {1, 0, VK_FORMAT_R32G32B32_SFLOAT, 8},
    };
    VVtxInputCI viCI = {19, NULL, 0, 1, &vbind, 2, vattr};
    VIAStateCI iaCI = {20, NULL, 0, VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, 0};
    VViewport vp = {0.0f, 0.0f, (float)W, (float)H, 0.0f, 1.0f};
    VRect2D sc = {0, 0, W, H};
    VVpStateCI vpCI = {22, NULL, 0, 1, &vp, 1, &sc};
    VRastStateCI rastCI = {23, NULL, 0, 0, 0, VK_POLYGON_MODE_FILL, VK_CULL_MODE_NONE, VK_FRONT_FACE_COUNTER_CLOCKWISE, 0, 0, 0, 0, 1.0f};
    VMSStateCI msCI = {24, NULL, 0, VK_SAMPLE_COUNT_1_BIT, 0, 0.0f, NULL, 0, 0};
    VBlendAtt batt = {0, 1, 0, 0, 1, 0, 0, VK_COLOR_COMPONENT_ALL};
    VBlendCI cbCI = {26, NULL, 0, 0, 0, 1, &batt, {0,0,0,0}};
    VGfxPipeCI gpCI = {28, NULL, 0, 2, stages, &viCI, &iaCI, NULL, &vpCI, &rastCI, &msCI, NULL, &cbCI, NULL, pl, rp, 0, VK_NULL_H, -1};
    if ((r = createGP(dev, VK_NULL_H, 1, &gpCI, NULL, &pipe)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_pipeline err=%d\n", (int)r); goto out; }

    /* Create host-visible vertex buffers (before & after colors), index buffer (6 u16), and readback buffer. */
    const ProbeVertex verts[2][4] = {
        { {-0.5f,-0.5f, 24/255.0f,144/255.0f,232/255.0f}, {0.5f,-0.5f, 24/255.0f,144/255.0f,232/255.0f}, {0.5f,0.5f, 24/255.0f,144/255.0f,232/255.0f}, {-0.5f,0.5f, 24/255.0f,144/255.0f,232/255.0f} },
        { {-0.5f,-0.5f, 232/255.0f,144/255.0f,24/255.0f}, {0.5f,-0.5f, 232/255.0f,144/255.0f,24/255.0f}, {0.5f,0.5f, 232/255.0f,144/255.0f,24/255.0f}, {-0.5f,0.5f, 232/255.0f,144/255.0f,24/255.0f} },
    };
    const uint16_t indices[6] = {0, 1, 2, 2, 3, 0};
    VkFlags hostVis = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;

    for (int i = 0; i < 2; i++) {
        VBufCI bci = {12, NULL, 0, sizeof(verts[i]), VK_BUFFER_USAGE_VERTEX_BUFFER_BIT, 0, 0, NULL};
        if ((r = createBuf(dev, &bci, NULL, &vb[i])) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_vb err=%d\n", (int)r); goto out; }
        VMemReq mr; getBufMR(dev, vb[i], &mr);
        VMemAlloc ma = {5, NULL, mr.size, find_mem_type(&mp, mr.memoryTypeBits, hostVis)};
        if ((r = allocMem(dev, &ma, NULL, &vbMem[i])) != VK_SUCCESS || (r = bindBufMem(dev, vb[i], vbMem[i], 0)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=bind_vb err=%d\n", (int)r); goto out; }
        void *p = NULL; mapMem(dev, vbMem[i], 0, sizeof(verts[i]), 0, &p); memcpy(p, verts[i], sizeof(verts[i])); unmapMem(dev, vbMem[i]);
    }
    VBufCI ibci = {12, NULL, 0, sizeof(indices), VK_BUFFER_USAGE_INDEX_BUFFER_BIT, 0, 0, NULL};
    if ((r = createBuf(dev, &ibci, NULL, &ib)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_ib err=%d\n", (int)r); goto out; }
    { VMemReq mr; getBufMR(dev, ib, &mr); VMemAlloc ma = {5, NULL, mr.size, find_mem_type(&mp, mr.memoryTypeBits, hostVis)}; if ((r = allocMem(dev, &ma, NULL, &ibMem)) != VK_SUCCESS || (r = bindBufMem(dev, ib, ibMem, 0)) != VK_SUCCESS) goto out; void *p = NULL; mapMem(dev, ibMem, 0, sizeof(indices), 0, &p); memcpy(p, indices, sizeof(indices)); unmapMem(dev, ibMem); }
    VBufCI rbci = {12, NULL, 0, readback_bytes, VK_BUFFER_USAGE_TRANSFER_DST_BIT, 0, 0, NULL};
    if ((r = createBuf(dev, &rbci, NULL, &rb)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_rb err=%d\n", (int)r); goto out; }
    { VMemReq mr; getBufMR(dev, rb, &mr); VMemAlloc ma = {5, NULL, mr.size, find_mem_type(&mp, mr.memoryTypeBits, hostVis)}; if ((r = allocMem(dev, &ma, NULL, &rbMem)) != VK_SUCCESS || (r = bindBufMem(dev, rb, rbMem, 0)) != VK_SUCCESS) goto out; }

    VCmdPoolCI cpCI = {39, NULL, 0x02 /* RESET_COMMAND_BUFFER */, gfxQ};
    if ((r = createPool(dev, &cpCI, NULL, &pool)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=create_pool err=%d\n", (int)r); goto out; }
    VkCommandBuffer cb = NULL;
    VCmdAlloc ca = {40, NULL, pool, 0, 1};
    if ((r = allocCB(dev, &ca, &cb)) != VK_SUCCESS) { printf("WINE_PE_VK_DRAW ok=0 stage=alloc_cb err=%d\n", (int)r); goto out; }

    uint8_t bg_rgb[2][3] = {{0}}, fg_rgb[2][3] = {{0}};
    for (int phase = 0; phase < 2; phase++) {
        resetCB(cb, 0);
        VCmdBegin cbg = {42, NULL, 1 /* ONE_TIME_SUBMIT */, NULL};
        beginCB(cb, &cbg);
        VClearCol cc = {{24/255.0f, 32/255.0f, 48/255.0f, 1.0f}};
        VRpBegin rpb = {43, NULL, rp, fb, sc, 1, &cc};
        cmdBeginRP(cb, &rpb, VK_SUBPASS_CONTENTS_INLINE);
        cmdBindPipe(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe);
        VkDeviceSize off = 0;
        cmdBindVB(cb, 0, 1, &vb[phase], &off);
        cmdBindIB(cb, ib, 0, VK_INDEX_TYPE_UINT16);
        cmdDrawIdx(cb, 6, 1, 0, 0, 0);
        cmdEndRP(cb);
        VImgBar bar = {45, NULL, VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT, VK_ACCESS_TRANSFER_READ_BIT, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, ~0u, ~0u, img, {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1}};
        cmdBarrier(cb, VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &bar);
        VBufImgCopy copy = {0, 0, 0, {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1}, 0, 0, 0, {W, H, 1}};
        cmdCopyImgToBuf(cb, img, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, rb, 1, &copy);
        endCB(cb);
        VkHandle64 cbH = (VkHandle64)(uintptr_t)cb;
        VSubmit subInfo = {4, NULL, 0, NULL, NULL, 1, &cbH, 0, NULL};
        if ((r = qSubmit(queue, 1, &subInfo, VK_NULL_H)) != VK_SUCCESS || (r = qWait(queue)) != VK_SUCCESS) {
            printf("WINE_PE_VK_DRAW ok=0 stage=submit phase=%d err=%d\n", phase, (int)r);
            goto out;
        }
        uint8_t *px = NULL;
        if ((r = mapMem(dev, rbMem, 0, readback_bytes, 0, (void **)&px)) != VK_SUCCESS || !px) {
            printf("WINE_PE_VK_DRAW ok=0 stage=map_rb err=%d\n", (int)r);
            goto out;
        }
        const uint8_t *bg = px + ((size_t)4 * W + 4) * 4;
        const uint8_t *fg = px + ((size_t)(H / 2) * W + (W / 2)) * 4;
        memcpy(bg_rgb[phase], bg, 3);
        memcpy(fg_rgb[phase], fg, 3);
        unmapMem(dev, rbMem);
        int tri_diff = rgb_ne(bg_rgb[phase], fg_rgb[phase]);
        if (phase == 0) {
            printf("WINE_PE_VK_DRAW phase=before bg_rgb=%u,%u,%u fg_rgb=%u,%u,%u tri_diff=%d vertices=4 indices=6\n",
                   bg_rgb[0][0], bg_rgb[0][1], bg_rgb[0][2], fg_rgb[0][0], fg_rgb[0][1], fg_rgb[0][2], tri_diff);
        } else {
            int click_delta = rgb_ne(fg_rgb[0], fg_rgb[1]);
            printf("WINE_PE_VK_DRAW phase=after bg_rgb=%u,%u,%u fg_rgb=%u,%u,%u tri_diff=%d click_delta=%d vertices=4 indices=6\n",
                   bg_rgb[1][0], bg_rgb[1][1], bg_rgb[1][2], fg_rgb[1][0], fg_rgb[1][1], fg_rgb[1][2], tri_diff, click_delta);
            rc = (tri_diff && click_delta && rgb_ne(bg_rgb[0], fg_rgb[0])) ? 0 : 41;
        }
    }
    printf("WINE_PE_VK_DRAW ok=%d readback_bytes=%llu err=%d\n", rc == 0 ? 1 : 0, (unsigned long long)readback_bytes, rc);

out:
    if (pool) destroyPool(dev, pool, NULL);
    if (rb) destroyBuf(dev, rb, NULL);
    if (rbMem) freeMem(dev, rbMem, NULL);
    if (ib) destroyBuf(dev, ib, NULL);
    if (ibMem) freeMem(dev, ibMem, NULL);
    for (int i = 0; i < 2; i++) { if (vb[i]) destroyBuf(dev, vb[i], NULL); if (vbMem[i]) freeMem(dev, vbMem[i], NULL); }
    if (pipe) destroyPipe(dev, pipe, NULL);
    if (pl) destroyPL(dev, pl, NULL);
    if (smV) destroySM(dev, smV, NULL);
    if (smF) destroySM(dev, smF, NULL);
    if (fb) destroyFB(dev, fb, NULL);
    if (rp) destroyRP(dev, rp, NULL);
    if (view) destroyImgView(dev, view, NULL);
    if (img) destroyImg(dev, img, NULL);
    if (imgMem) freeMem(dev, imgMem, NULL);
    destroyDev(dev, NULL);
    destroyInst(inst, NULL);
    FreeLibrary(vk);
    return rc;
}
