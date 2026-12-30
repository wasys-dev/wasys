// SPDX-License-Identifier: MIT
// Shared x86-64 Vulkan + Wayland browser validation fixture for pinned
// pithings/unkernel @ 3aa13b15 test/vk/x86-game-check.mjs (--wayland, --click,
// externalImage, --capture-shaders).
//
// Geometry: real vertex buffer (4 vec2 vertices) + index buffer (6 uint16 indices)
// drawn via vkCmdBindVertexBuffers + vkCmdBindIndexBuffer + vkCmdDrawIndexed:
//   - Clear background: RGB(24, 32, 48)   (dark slate)
//   - Quad before click: RGB(24, 144, 232) (bright blue)
//   - Quad after  click: RGB(232, 144, 24) (bright amber)
// Quad occupies NDC [-0.5, 0.5] x [-0.5, 0.5] (center 25% of viewport) so the
// oracle can verify distinct background AND foreground geometry pixels.
#define _POSIX_C_SOURCE 200809L
#define VK_USE_PLATFORM_WAYLAND_KHR

#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <vulkan/vulkan.h>
#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"

#define PROBE_W 256u
#define PROBE_H 256u
#define MAX_TIMED_FRAMES 512u
#define AUDIO_RATE 48000u
#define AUDIO_CHANNELS 2u
#define AUDIO_FRAMES 4800u

static const uint8_t BG_RGB[3] = { 24u, 32u, 48u };
static const uint8_t BEFORE_RGB[3] = { 24u, 144u, 232u };
static const uint8_t AFTER_RGB[3] = { 232u, 144u, 24u };

// Deterministic stereo S16_LE tone (non-zero triangle wave) for optional --audio-tone.
static size_t fill_deterministic_tone(int16_t *pcm, size_t frames) {
  size_t non_zero = 0u;
  for (size_t i = 0u; i < frames; ++i) {
    // 480 Hz triangle wave at 48 kHz (period = 100 samples), amplitude 8000.
    const int phase = (int)(i % 100u);
    const int tri = (phase < 50) ? (-8000 + phase * 320) : (8000 - (phase - 50) * 320);
    const int16_t sample = (tri == 0) ? 160 : (int16_t)tri;
    pcm[i * 2u] = sample;
    pcm[i * 2u + 1u] = (int16_t)(-sample);
    if (pcm[i * 2u] != 0) ++non_zero;
    if (pcm[i * 2u + 1u] != 0) ++non_zero;
  }
  return non_zero;
}

// Runtime dlopen("libasound.so.2") so DT_NEEDED stays strictly
// libc.so.6 libvulkan.so.1 libwayland-client.so.0 (zero hard ALSA dep).
static int run_optional_alsa_tone(void) {
  void *lib = dlopen("libasound.so.2", RTLD_LAZY);
  if (lib == NULL) {
    printf("VK_PROBE_AUDIO mode=alsa_tone opened=0 frames=0 non_zero=0 err=no_libasound\n");
    fflush(stdout);
    return -1;
  }
  typedef int (*pcm_open_fn)(void **, const char *, int, int);
  typedef int (*pcm_set_params_fn)(void *, int, int, unsigned int, unsigned int, int, unsigned int);
  typedef long (*pcm_writei_fn)(void *, const void *, unsigned long);
  typedef int (*pcm_op_fn)(void *);

  pcm_open_fn fn_open = (pcm_open_fn)(uintptr_t)dlsym(lib, "snd_pcm_open");
  pcm_set_params_fn fn_set = (pcm_set_params_fn)(uintptr_t)dlsym(lib, "snd_pcm_set_params");
  pcm_writei_fn fn_write = (pcm_writei_fn)(uintptr_t)dlsym(lib, "snd_pcm_writei");
  pcm_op_fn fn_drain = (pcm_op_fn)(uintptr_t)dlsym(lib, "snd_pcm_drain");
  pcm_op_fn fn_close = (pcm_op_fn)(uintptr_t)dlsym(lib, "snd_pcm_close");
  if (!fn_open || !fn_set || !fn_write || !fn_drain || !fn_close) {
    dlclose(lib);
    printf("VK_PROBE_AUDIO mode=alsa_tone opened=0 frames=0 non_zero=0 err=missing_sym\n");
    fflush(stdout);
    return -1;
  }
  void *pcm_handle = NULL;
  // SND_PCM_STREAM_PLAYBACK = 0
  int rc = fn_open(&pcm_handle, "default", 0, 0);
  if (rc < 0 || pcm_handle == NULL) {
    dlclose(lib);
    printf("VK_PROBE_AUDIO mode=alsa_tone opened=0 frames=0 non_zero=0 err=%d\n", rc);
    fflush(stdout);
    return rc ? rc : -1;
  }
  // SND_PCM_FORMAT_S16_LE = 2, SND_PCM_ACCESS_RW_INTERLEAVED = 3
  rc = fn_set(pcm_handle, 2, 3, AUDIO_CHANNELS, AUDIO_RATE, 1, 50000u);
  if (rc < 0) {
    fn_close(pcm_handle);
    dlclose(lib);
    printf("VK_PROBE_AUDIO mode=alsa_tone opened=0 frames=0 non_zero=0 err=%d\n", rc);
    fflush(stdout);
    return rc;
  }
  int16_t *buf = (int16_t *)malloc(AUDIO_FRAMES * AUDIO_CHANNELS * sizeof(int16_t));
  if (buf == NULL) {
    fn_close(pcm_handle);
    dlclose(lib);
    printf("VK_PROBE_AUDIO mode=alsa_tone opened=0 frames=0 non_zero=0 err=oom\n");
    fflush(stdout);
    return -1;
  }
  const size_t non_zero = fill_deterministic_tone(buf, AUDIO_FRAMES);
  const long wrote = fn_write(pcm_handle, buf, AUDIO_FRAMES);
  free(buf);
  (void)fn_drain(pcm_handle);
  (void)fn_close(pcm_handle);
  dlclose(lib);
  if (wrote < 0) {
    printf("VK_PROBE_AUDIO mode=alsa_tone opened=1 frames=0 non_zero=0 err=%ld\n", wrote);
    fflush(stdout);
    return (int)wrote;
  }
  printf("VK_PROBE_AUDIO mode=alsa_tone opened=1 frames=%ld non_zero=%zu err=0\n", wrote, non_zero);
  fflush(stdout);
  return 0;
}

struct vertex2d {
  float x;
  float y;
};

static const struct vertex2d k_quad_verts[4] = {
  { -0.5f, -0.5f },
  {  0.5f, -0.5f },
  {  0.5f,  0.5f },
  { -0.5f,  0.5f },
};

static const uint16_t k_quad_indices[6] = { 0u, 1u, 2u, 2u, 3u, 0u };

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

static int cmp_double(const void *a, const void *b) {
  const double da = *(const double *)a;
  const double db = *(const double *)b;
  return (da > db) - (da < db);
}

struct probe_state {
  struct wl_display *display;
  struct wl_registry *registry;
  struct wl_compositor *compositor;
  struct xdg_wm_base *wm_base;
  struct wl_seat *seat;
  struct wl_pointer *pointer;
  struct wl_surface *surface;
  struct xdg_surface *xdg_surface;
  struct xdg_toplevel *xdg_toplevel;
  int configured;
  int clicked;
  int closed;
  double pointer_x;
  double pointer_y;
};

static void on_xdg_wm_ping(void *data, struct xdg_wm_base *wm, uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(wm, serial);
}

static const struct xdg_wm_base_listener k_wm_listener = { .ping = on_xdg_wm_ping };

static void on_xdg_surface_configure(void *data, struct xdg_surface *surf, uint32_t serial) {
  struct probe_state *st = (struct probe_state *)data;
  xdg_surface_ack_configure(surf, serial);
  st->configured = 1;
}

static const struct xdg_surface_listener k_xdg_surface_listener = { .configure = on_xdg_surface_configure };

static void on_toplevel_configure(void *data, struct xdg_toplevel *tl, int32_t w, int32_t h, struct wl_array *states) {
  (void)data; (void)tl; (void)w; (void)h; (void)states;
}

static void on_toplevel_close(void *data, struct xdg_toplevel *tl) {
  (void)tl;
  ((struct probe_state *)data)->closed = 1;
}

static const struct xdg_toplevel_listener k_toplevel_listener = {
  .configure = on_toplevel_configure,
  .close = on_toplevel_close,
};

static void on_ptr_enter(void *data, struct wl_pointer *p, uint32_t serial, struct wl_surface *s, wl_fixed_t x, wl_fixed_t y) {
  (void)p; (void)serial; (void)s;
  struct probe_state *st = (struct probe_state *)data;
  st->pointer_x = wl_fixed_to_double(x);
  st->pointer_y = wl_fixed_to_double(y);
}
static void on_ptr_leave(void *data, struct wl_pointer *p, uint32_t serial, struct wl_surface *s) {
  (void)data; (void)p; (void)serial; (void)s;
}
static void on_ptr_motion(void *data, struct wl_pointer *p, uint32_t time, wl_fixed_t x, wl_fixed_t y) {
  (void)p; (void)time;
  struct probe_state *st = (struct probe_state *)data;
  st->pointer_x = wl_fixed_to_double(x);
  st->pointer_y = wl_fixed_to_double(y);
}
static void on_ptr_button(void *data, struct wl_pointer *p, uint32_t serial, uint32_t time, uint32_t button, uint32_t state) {
  (void)p; (void)serial; (void)time; (void)button;
  struct probe_state *st = (struct probe_state *)data;
  if (state == WL_POINTER_BUTTON_STATE_PRESSED && !st->clicked) {
    st->clicked = 1;
    printf("VK_PROBE_CLICK state=1 x=%.1f y=%.1f\n", st->pointer_x, st->pointer_y);
    fflush(stdout);
  }
}
static void on_ptr_axis(void *data, struct wl_pointer *p, uint32_t t, uint32_t a, wl_fixed_t v) {
  (void)data; (void)p; (void)t; (void)a; (void)v;
}
static void on_ptr_frame(void *data, struct wl_pointer *p) { (void)data; (void)p; }
static void on_ptr_axis_src(void *data, struct wl_pointer *p, uint32_t s) { (void)data; (void)p; (void)s; }
static void on_ptr_axis_stop(void *data, struct wl_pointer *p, uint32_t t, uint32_t a) { (void)data; (void)p; (void)t; (void)a; }
static void on_ptr_axis_disc(void *data, struct wl_pointer *p, uint32_t a, int32_t d) { (void)data; (void)p; (void)a; (void)d; }

static const struct wl_pointer_listener k_ptr_listener = {
  .enter = on_ptr_enter,
  .leave = on_ptr_leave,
  .motion = on_ptr_motion,
  .button = on_ptr_button,
  .axis = on_ptr_axis,
  .frame = on_ptr_frame,
  .axis_source = on_ptr_axis_src,
  .axis_stop = on_ptr_axis_stop,
  .axis_discrete = on_ptr_axis_disc,
};

static void on_seat_caps(void *data, struct wl_seat *seat, uint32_t caps) {
  struct probe_state *st = (struct probe_state *)data;
  if ((caps & WL_SEAT_CAPABILITY_POINTER) && st->pointer == NULL) {
    st->pointer = wl_seat_get_pointer(seat);
    wl_pointer_add_listener(st->pointer, &k_ptr_listener, st);
  }
}
static void on_seat_name(void *data, struct wl_seat *seat, const char *name) {
  (void)data; (void)seat; (void)name;
}
static const struct wl_seat_listener k_seat_listener = { .capabilities = on_seat_caps, .name = on_seat_name };

static void on_reg_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
  (void)ver;
  struct probe_state *st = (struct probe_state *)data;
  if (strcmp(iface, wl_compositor_interface.name) == 0) {
    st->compositor = (struct wl_compositor *)wl_registry_bind(reg, name, &wl_compositor_interface, 4);
  } else if (strcmp(iface, xdg_wm_base_interface.name) == 0) {
    st->wm_base = (struct xdg_wm_base *)wl_registry_bind(reg, name, &xdg_wm_base_interface, 1);
    xdg_wm_base_add_listener(st->wm_base, &k_wm_listener, st);
  } else if (strcmp(iface, wl_seat_interface.name) == 0) {
    st->seat = (struct wl_seat *)wl_registry_bind(reg, name, &wl_seat_interface, 5);
    wl_seat_add_listener(st->seat, &k_seat_listener, st);
  }
}
static void on_reg_remove(void *data, struct wl_registry *reg, uint32_t name) {
  (void)data; (void)reg; (void)name;
}
static const struct wl_registry_listener k_reg_listener = { .global = on_reg_global, .global_remove = on_reg_remove };

static uint8_t *load_file(const char *path, size_t *out_len) {
  FILE *fp = fopen(path, "rb");
  if (fp == NULL) return NULL;
  if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return NULL; }
  long sz = ftell(fp);
  if (sz <= 0 || (sz & 3) != 0) { fclose(fp); return NULL; }
  rewind(fp);
  uint8_t *buf = (uint8_t *)malloc((size_t)sz);
  if (buf == NULL) { fclose(fp); return NULL; }
  if (fread(buf, 1u, (size_t)sz, fp) != (size_t)sz) { free(buf); fclose(fp); return NULL; }
  fclose(fp);
  *out_len = (size_t)sz;
  return buf;
}

static VkShaderModule make_shader(VkDevice dev, const char *path) {
  size_t len = 0u;
  uint8_t *code = load_file(path, &len);
  if (code == NULL) {
    fprintf(stderr, "VK_PROBE_ERR shader_load=%s\n", path);
    return VK_NULL_HANDLE;
  }
  VkShaderModuleCreateInfo ci = {
    .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO,
    .codeSize = len,
    .pCode = (const uint32_t *)code,
  };
  VkShaderModule mod = VK_NULL_HANDLE;
  VkResult rc = vkCreateShaderModule(dev, &ci, NULL, &mod);
  free(code);
  return (rc == VK_SUCCESS) ? mod : VK_NULL_HANDLE;
}

static uint32_t find_mem_type(VkPhysicalDevice pd, uint32_t bits, VkMemoryPropertyFlags want) {
  VkPhysicalDeviceMemoryProperties mp;
  vkGetPhysicalDeviceMemoryProperties(pd, &mp);
  for (uint32_t i = 0u; i < mp.memoryTypeCount; ++i) {
    if ((bits & (1u << i)) && ((mp.memoryTypes[i].propertyFlags & want) == want)) {
      return i;
    }
  }
  return UINT32_MAX;
}

static int make_host_buffer(VkPhysicalDevice pd,
                            VkDevice dev,
                            VkBufferUsageFlags usage,
                            const void *src,
                            VkDeviceSize size,
                            VkBuffer *out_buf,
                            VkDeviceMemory *out_mem) {
  VkBufferCreateInfo bci = {
    .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
    .size = size,
    .usage = usage,
    .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
  };
  if (vkCreateBuffer(dev, &bci, NULL, out_buf) != VK_SUCCESS) {
    return -1;
  }
  VkMemoryRequirements mr;
  vkGetBufferMemoryRequirements(dev, *out_buf, &mr);
  const uint32_t mti = find_mem_type(
      pd, mr.memoryTypeBits,
      VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
  if (mti == UINT32_MAX) {
    vkDestroyBuffer(dev, *out_buf, NULL);
    return -1;
  }
  VkMemoryAllocateInfo mai = {
    .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
    .allocationSize = mr.size,
    .memoryTypeIndex = mti,
  };
  if (vkAllocateMemory(dev, &mai, NULL, out_mem) != VK_SUCCESS) {
    vkDestroyBuffer(dev, *out_buf, NULL);
    return -1;
  }
  if (vkBindBufferMemory(dev, *out_buf, *out_mem, 0u) != VK_SUCCESS) {
    vkFreeMemory(dev, *out_mem, NULL);
    vkDestroyBuffer(dev, *out_buf, NULL);
    return -1;
  }
  void *mapped = NULL;
  if (vkMapMemory(dev, *out_mem, 0u, size, 0u, &mapped) != VK_SUCCESS || mapped == NULL) {
    vkFreeMemory(dev, *out_mem, NULL);
    vkDestroyBuffer(dev, *out_buf, NULL);
    return -1;
  }
  memcpy(mapped, src, (size_t)size);
  vkUnmapMemory(dev, *out_mem);
  return 0;
}

int main(int argc, char **argv) {
  const char *vert_path = "probe.vert.spv";
  const char *frag_path = "probe.frag.spv";
  uint32_t max_frames = 300u;
  int self_check = 0;
  int audio_tone = 0;
  int audio_only = 0;

  for (int i = 1; i < argc; ++i) {
    if (strcmp(argv[i], "--self-check") == 0) {
      self_check = 1;
    } else if (strcmp(argv[i], "--audio-tone") == 0) {
      audio_tone = 1;
    } else if (strcmp(argv[i], "--audio-only") == 0) {
      audio_only = 1;
    } else if (strcmp(argv[i], "--vert") == 0 && i + 1 < argc) {
      vert_path = argv[++i];
    } else if (strcmp(argv[i], "--frag") == 0 && i + 1 < argc) {
      frag_path = argv[++i];
    } else if (strcmp(argv[i], "--max-frames") == 0 && i + 1 < argc) {
      max_frames = (uint32_t)strtoul(argv[++i], NULL, 10);
    }
  }

  if (audio_only && audio_tone) {
    (void)run_optional_alsa_tone();
    return 0;
  }

  if (self_check) {
    size_t vsz = 0u, fsz = 0u;
    uint8_t *vb = load_file(vert_path, &vsz);
    uint8_t *fb = load_file(frag_path, &fsz);
    if (vb == NULL || fb == NULL) {
      free(vb);
      free(fb);
      fprintf(stderr, "VK_PROBE_SELF_CHECK=FAIL\n");
      return 1;
    }
    free(vb);
    free(fb);
    int16_t tone_chk[AUDIO_FRAMES * AUDIO_CHANNELS];
    const size_t tone_nz = fill_deterministic_tone(tone_chk, AUDIO_FRAMES);
    printf("VK_PROBE_SELF_CHECK=PASS geometry=indexed_vertex vertices=4 indices=6 vert_bytes=%zu frag_bytes=%zu bg_rgb=%u,%u,%u before_rgb=%u,%u,%u after_rgb=%u,%u,%u tone_frames=%u tone_non_zero=%zu\n",
           vsz, fsz,
           (unsigned)BG_RGB[0], (unsigned)BG_RGB[1], (unsigned)BG_RGB[2],
           (unsigned)BEFORE_RGB[0], (unsigned)BEFORE_RGB[1], (unsigned)BEFORE_RGB[2],
           (unsigned)AFTER_RGB[0], (unsigned)AFTER_RGB[1], (unsigned)AFTER_RGB[2],
           (unsigned)AUDIO_FRAMES, tone_nz);
    return 0;
  }

  if (audio_tone) {
    (void)run_optional_alsa_tone();
  }

  const double start_ms = now_ms();
  struct probe_state st;
  memset(&st, 0, sizeof(st));
  st.display = wl_display_connect(NULL);
  if (st.display == NULL) { fprintf(stderr, "VK_PROBE_ERR wayland_connect\n"); return 2; }
  st.registry = wl_display_get_registry(st.display);
  wl_registry_add_listener(st.registry, &k_reg_listener, &st);
  wl_display_roundtrip(st.display);
  if (st.compositor == NULL || st.wm_base == NULL) {
    fprintf(stderr, "VK_PROBE_ERR wayland_globals\n");
    return 2;
  }
  st.surface = wl_compositor_create_surface(st.compositor);
  st.xdg_surface = xdg_wm_base_get_xdg_surface(st.wm_base, st.surface);
  xdg_surface_add_listener(st.xdg_surface, &k_xdg_surface_listener, &st);
  st.xdg_toplevel = xdg_surface_get_toplevel(st.xdg_surface);
  xdg_toplevel_add_listener(st.xdg_toplevel, &k_toplevel_listener, &st);
  xdg_toplevel_set_title(st.xdg_toplevel, "kwfex-vk-probe");
  wl_surface_commit(st.surface);
  while (!st.configured && !st.closed) {
    if (wl_display_dispatch(st.display) < 0) break;
  }

  const char *inst_exts[] = { VK_KHR_SURFACE_EXTENSION_NAME, VK_KHR_WAYLAND_SURFACE_EXTENSION_NAME };
  VkApplicationInfo app = {
    .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO,
    .pApplicationName = "kwfex-vk-probe",
    .applicationVersion = VK_MAKE_VERSION(1, 1, 0),
    .apiVersion = VK_API_VERSION_1_0,
  };
  VkInstanceCreateInfo ici = {
    .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
    .pApplicationInfo = &app,
    .enabledExtensionCount = 2u,
    .ppEnabledExtensionNames = inst_exts,
  };
  VkInstance inst = VK_NULL_HANDLE;
  if (vkCreateInstance(&ici, NULL, &inst) != VK_SUCCESS) {
    fprintf(stderr, "VK_PROBE_ERR vkCreateInstance\n");
    return 3;
  }

  uint32_t pd_cnt = 1u;
  VkPhysicalDevice pd = VK_NULL_HANDLE;
  if (vkEnumeratePhysicalDevices(inst, &pd_cnt, &pd) != VK_SUCCESS || pd_cnt == 0u) {
    fprintf(stderr, "VK_PROBE_ERR vkEnumeratePhysicalDevices\n");
    return 3;
  }
  VkPhysicalDeviceProperties props;
  vkGetPhysicalDeviceProperties(pd, &props);
  printf("VK_PROBE_INIT api=%u.%u.%u device=\"%s\" vendor=0x%04x device_id=0x%04x type=%u\n",
         VK_VERSION_MAJOR(props.apiVersion),
         VK_VERSION_MINOR(props.apiVersion),
         VK_VERSION_PATCH(props.apiVersion),
         props.deviceName,
         (unsigned)props.vendorID,
         (unsigned)props.deviceID,
         (unsigned)props.deviceType);
  fflush(stdout);

  VkWaylandSurfaceCreateInfoKHR wsci = {
    .sType = VK_STRUCTURE_TYPE_WAYLAND_SURFACE_CREATE_INFO_KHR,
    .display = st.display,
    .surface = st.surface,
  };
  VkSurfaceKHR surf = VK_NULL_HANDLE;
  if (vkCreateWaylandSurfaceKHR(inst, &wsci, NULL, &surf) != VK_SUCCESS) {
    fprintf(stderr, "VK_PROBE_ERR vkCreateWaylandSurfaceKHR\n");
    return 3;
  }

  uint32_t qf_cnt = 0u;
  vkGetPhysicalDeviceQueueFamilyProperties(pd, &qf_cnt, NULL);
  VkQueueFamilyProperties qfs[16];
  if (qf_cnt > 16u) qf_cnt = 16u;
  vkGetPhysicalDeviceQueueFamilyProperties(pd, &qf_cnt, qfs);
  uint32_t qf = 0u;
  for (uint32_t i = 0u; i < qf_cnt; ++i) {
    if (qfs[i].queueFlags & VK_QUEUE_GRAPHICS_BIT) { qf = i; break; }
  }

  const float prio = 1.0f;
  const char *dev_exts[] = { VK_KHR_SWAPCHAIN_EXTENSION_NAME };
  VkDeviceQueueCreateInfo qci = {
    .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
    .queueFamilyIndex = qf, .queueCount = 1u, .pQueuePriorities = &prio,
  };
  VkDeviceCreateInfo dci = {
    .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
    .queueCreateInfoCount = 1u, .pQueueCreateInfos = &qci,
    .enabledExtensionCount = 1u, .ppEnabledExtensionNames = dev_exts,
  };
  VkDevice dev = VK_NULL_HANDLE;
  if (vkCreateDevice(pd, &dci, NULL, &dev) != VK_SUCCESS) {
    fprintf(stderr, "VK_PROBE_ERR vkCreateDevice\n");
    return 3;
  }
  VkQueue queue = VK_NULL_HANDLE;
  vkGetDeviceQueue(dev, qf, 0u, &queue);

  VkSurfaceCapabilitiesKHR caps;
  vkGetPhysicalDeviceSurfaceCapabilitiesKHR(pd, surf, &caps);
  VkExtent2D ext = { PROBE_W, PROBE_H };
  if (caps.currentExtent.width != UINT32_MAX && caps.currentExtent.width > 0u) {
    ext = caps.currentExtent;
  }
  VkFormat fmt = VK_FORMAT_B8G8R8A8_UNORM;
  uint32_t fmt_cnt = 8u;
  VkSurfaceFormatKHR fmts[8];
  if (vkGetPhysicalDeviceSurfaceFormatsKHR(pd, surf, &fmt_cnt, fmts) == VK_SUCCESS && fmt_cnt > 0u) {
    fmt = fmts[0].format;
  }
  uint32_t img_min = caps.minImageCount < 2u ? 2u : caps.minImageCount;
  if (caps.maxImageCount > 0u && img_min > caps.maxImageCount) img_min = caps.maxImageCount;

  VkSwapchainCreateInfoKHR scci = {
    .sType = VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR,
    .surface = surf, .minImageCount = img_min, .imageFormat = fmt,
    .imageColorSpace = VK_COLOR_SPACE_SRGB_NONLINEAR_KHR, .imageExtent = ext,
    .imageArrayLayers = 1u, .imageUsage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT,
    .imageSharingMode = VK_SHARING_MODE_EXCLUSIVE, .preTransform = caps.currentTransform,
    .compositeAlpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR,
    .presentMode = VK_PRESENT_MODE_FIFO_KHR, .clipped = VK_TRUE,
  };
  VkSwapchainKHR sc = VK_NULL_HANDLE;
  if (vkCreateSwapchainKHR(dev, &scci, NULL, &sc) != VK_SUCCESS) {
    fprintf(stderr, "VK_PROBE_ERR vkCreateSwapchainKHR\n");
    return 3;
  }
  uint32_t sc_cnt = 0u;
  vkGetSwapchainImagesKHR(dev, sc, &sc_cnt, NULL);
  VkImage sc_imgs[8];
  if (sc_cnt > 8u) sc_cnt = 8u;
  vkGetSwapchainImagesKHR(dev, sc, &sc_cnt, sc_imgs);
  printf("VK_PROBE_SWAPCHAIN ok=1 width=%u height=%u images=%u format=%d\n",
         ext.width, ext.height, sc_cnt, (int)fmt);
  fflush(stdout);

  // Create real vertex buffer & index buffer for indexed quad geometry.
  VkBuffer vbuf = VK_NULL_HANDLE, ibuf = VK_NULL_HANDLE;
  VkDeviceMemory vmem = VK_NULL_HANDLE, imem = VK_NULL_HANDLE;
  if (make_host_buffer(pd, dev, VK_BUFFER_USAGE_VERTEX_BUFFER_BIT,
                       k_quad_verts, sizeof(k_quad_verts), &vbuf, &vmem) != 0 ||
      make_host_buffer(pd, dev, VK_BUFFER_USAGE_INDEX_BUFFER_BIT,
                       k_quad_indices, sizeof(k_quad_indices), &ibuf, &imem) != 0) {
    fprintf(stderr, "VK_PROBE_ERR vertex_or_index_buffer\n");
    return 4;
  }
  printf("VK_PROBE_GEOMETRY mode=indexed_vertex vertices=4 indices=6 bg_rgb=%u,%u,%u before_rgb=%u,%u,%u after_rgb=%u,%u,%u\n",
         (unsigned)BG_RGB[0], (unsigned)BG_RGB[1], (unsigned)BG_RGB[2],
         (unsigned)BEFORE_RGB[0], (unsigned)BEFORE_RGB[1], (unsigned)BEFORE_RGB[2],
         (unsigned)AFTER_RGB[0], (unsigned)AFTER_RGB[1], (unsigned)AFTER_RGB[2]);
  fflush(stdout);

  VkShaderModule vs = make_shader(dev, vert_path);
  VkShaderModule fs = make_shader(dev, frag_path);
  if (vs == VK_NULL_HANDLE || fs == VK_NULL_HANDLE) {
    fprintf(stderr, "VK_PROBE_ERR shader_module\n");
    return 4;
  }
  printf("VK_PROBE_SHADERS count=2 vert=%s frag=%s\n", vert_path, frag_path);
  fflush(stdout);

  VkAttachmentDescription att = {
    .format = fmt, .samples = VK_SAMPLE_COUNT_1_BIT,
    .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR, .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
    .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED, .finalLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR,
  };
  VkAttachmentReference aref = { .attachment = 0u, .layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
  VkSubpassDescription sub = {
    .pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS,
    .colorAttachmentCount = 1u, .pColorAttachments = &aref,
  };
  VkRenderPassCreateInfo rpci = {
    .sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO,
    .attachmentCount = 1u, .pAttachments = &att,
    .subpassCount = 1u, .pSubpasses = &sub,
  };
  VkRenderPass rp = VK_NULL_HANDLE;
  vkCreateRenderPass(dev, &rpci, NULL, &rp);

  VkImageView views[8];
  VkFramebuffer fbs[8];
  for (uint32_t i = 0u; i < sc_cnt; ++i) {
    VkImageViewCreateInfo ivci = {
      .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
      .image = sc_imgs[i], .viewType = VK_IMAGE_VIEW_TYPE_2D, .format = fmt,
      .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0u, 1u, 0u, 1u },
    };
    vkCreateImageView(dev, &ivci, NULL, &views[i]);
    VkFramebufferCreateInfo fbci = {
      .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO,
      .renderPass = rp, .attachmentCount = 1u, .pAttachments = &views[i],
      .width = ext.width, .height = ext.height, .layers = 1u,
    };
    vkCreateFramebuffer(dev, &fbci, NULL, &fbs[i]);
  }

  VkPushConstantRange pcr = { .stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT, .offset = 0u, .size = 16u };
  VkPipelineLayoutCreateInfo plci = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
    .pushConstantRangeCount = 1u, .pPushConstantRanges = &pcr,
  };
  VkPipelineLayout pl = VK_NULL_HANDLE;
  vkCreatePipelineLayout(dev, &plci, NULL, &pl);

  VkPipelineShaderStageCreateInfo stages[2] = {
    { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
    { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
  };
  VkVertexInputBindingDescription vbind = {
    .binding = 0u, .stride = sizeof(struct vertex2d), .inputRate = VK_VERTEX_INPUT_RATE_VERTEX,
  };
  VkVertexInputAttributeDescription vattr = {
    .location = 0u, .binding = 0u, .format = VK_FORMAT_R32G32_SFLOAT, .offset = 0u,
  };
  VkPipelineVertexInputStateCreateInfo vi = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO,
    .vertexBindingDescriptionCount = 1u, .pVertexBindingDescriptions = &vbind,
    .vertexAttributeDescriptionCount = 1u, .pVertexAttributeDescriptions = &vattr,
  };
  VkPipelineInputAssemblyStateCreateInfo ia = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
    .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST,
  };
  VkViewport vp = { 0.0f, 0.0f, (float)ext.width, (float)ext.height, 0.0f, 1.0f };
  VkRect2D scissor = { { 0, 0 }, ext };
  VkPipelineViewportStateCreateInfo vps = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
    .viewportCount = 1u, .pViewports = &vp,
    .scissorCount = 1u, .pScissors = &scissor,
  };
  VkPipelineRasterizationStateCreateInfo rs = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
    .polygonMode = VK_POLYGON_MODE_FILL, .cullMode = VK_CULL_MODE_NONE,
    .frontFace = VK_FRONT_FACE_CLOCKWISE, .lineWidth = 1.0f,
  };
  VkPipelineMultisampleStateCreateInfo ms = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
    .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT,
  };
  VkPipelineColorBlendAttachmentState cba = {
    .colorWriteMask = VK_COLOR_COMPONENT_R_BIT | VK_COLOR_COMPONENT_G_BIT | VK_COLOR_COMPONENT_B_BIT | VK_COLOR_COMPONENT_A_BIT,
  };
  VkPipelineColorBlendStateCreateInfo cb = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
    .attachmentCount = 1u, .pAttachments = &cba,
  };
  VkGraphicsPipelineCreateInfo gpci = {
    .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
    .stageCount = 2u, .pStages = stages,
    .pVertexInputState = &vi, .pInputAssemblyState = &ia,
    .pViewportState = &vps, .pRasterizationState = &rs,
    .pMultisampleState = &ms, .pColorBlendState = &cb,
    .layout = pl, .renderPass = rp,
  };
  VkPipeline pipe = VK_NULL_HANDLE;
  if (vkCreateGraphicsPipelines(dev, VK_NULL_HANDLE, 1u, &gpci, NULL, &pipe) != VK_SUCCESS) {
    fprintf(stderr, "VK_PROBE_ERR vkCreateGraphicsPipelines\n");
    return 4;
  }

  VkCommandPoolCreateInfo cpci = {
    .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
    .queueFamilyIndex = qf, .flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT,
  };
  VkCommandPool pool = VK_NULL_HANDLE;
  vkCreateCommandPool(dev, &cpci, NULL, &pool);
  VkCommandBufferAllocateInfo cbai = {
    .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
    .commandPool = pool, .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1u,
  };
  VkCommandBuffer cmd = VK_NULL_HANDLE;
  vkAllocateCommandBuffers(dev, &cbai, &cmd);
  VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO };
  VkSemaphore img_avail = VK_NULL_HANDLE, rnd_done = VK_NULL_HANDLE;
  vkCreateSemaphore(dev, &sci, NULL, &img_avail);
  vkCreateSemaphore(dev, &sci, NULL, &rnd_done);

  double frame_times[MAX_TIMED_FRAMES];
  uint32_t timed_count = 0u;
  double first_frame_ms = 0.0;
  int logged_before = 0, logged_after = 0;
  uint32_t frames = 0u, post_click_frames = 0u;
  while (frames < max_frames && !st.closed) {
    const double f0 = now_ms();
    wl_display_dispatch_pending(st.display);
    wl_display_roundtrip(st.display);

    uint32_t idx = 0u;
    if (vkAcquireNextImageKHR(dev, sc, UINT64_MAX, img_avail, VK_NULL_HANDLE, &idx) != VK_SUCCESS) {
      break;
    }
    const uint8_t *rgb = st.clicked ? AFTER_RGB : BEFORE_RGB;
    const float pc[4] = { (float)rgb[0] / 255.0f, (float)rgb[1] / 255.0f, (float)rgb[2] / 255.0f, 1.0f };
    VkCommandBufferBeginInfo bi = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
    vkBeginCommandBuffer(cmd, &bi);
    VkClearValue cv = { .color = { {
        (float)BG_RGB[0] / 255.0f, (float)BG_RGB[1] / 255.0f, (float)BG_RGB[2] / 255.0f, 1.0f
    } } };
    VkRenderPassBeginInfo rpbi = {
      .sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO,
      .renderPass = rp, .framebuffer = fbs[idx],
      .renderArea = { { 0, 0 }, ext }, .clearValueCount = 1u, .pClearValues = &cv,
    };
    const VkDeviceSize voff = 0u;
    vkCmdBeginRenderPass(cmd, &rpbi, VK_SUBPASS_CONTENTS_INLINE);
    vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, pipe);
    vkCmdBindVertexBuffers(cmd, 0u, 1u, &vbuf, &voff);
    vkCmdBindIndexBuffer(cmd, ibuf, 0u, VK_INDEX_TYPE_UINT16);
    vkCmdPushConstants(cmd, pl, VK_SHADER_STAGE_FRAGMENT_BIT, 0u, sizeof(pc), pc);
    vkCmdDrawIndexed(cmd, 6u, 1u, 0u, 0, 0u);
    vkCmdEndRenderPass(cmd);
    vkEndCommandBuffer(cmd);

    VkPipelineStageFlags wait_stage = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
    VkSubmitInfo si = {
      .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO,
      .waitSemaphoreCount = 1u, .pWaitSemaphores = &img_avail,
      .pWaitDstStageMask = &wait_stage,
      .commandBufferCount = 1u, .pCommandBuffers = &cmd,
      .signalSemaphoreCount = 1u, .pSignalSemaphores = &rnd_done,
    };
    vkQueueSubmit(queue, 1u, &si, VK_NULL_HANDLE);
    VkPresentInfoKHR pi = {
      .sType = VK_STRUCTURE_TYPE_PRESENT_INFO_KHR,
      .waitSemaphoreCount = 1u, .pWaitSemaphores = &rnd_done,
      .swapchainCount = 1u, .pSwapchains = &sc, .pImageIndices = &idx,
    };
    vkQueuePresentKHR(queue, &pi);
    vkQueueWaitIdle(queue);

    const double f1 = now_ms();
    if (frames == 0u) first_frame_ms = f1 - start_ms;
    if (timed_count < MAX_TIMED_FRAMES) frame_times[timed_count++] = f1 - f0;

    if (!st.clicked && !logged_before) {
      printf("VK_PROBE_FRAME idx=%u phase=before bg_rgb=%u,%u,%u fg_rgb=%u,%u,%u\n",
             frames,
             (unsigned)BG_RGB[0], (unsigned)BG_RGB[1], (unsigned)BG_RGB[2],
             (unsigned)rgb[0], (unsigned)rgb[1], (unsigned)rgb[2]);
      fflush(stdout);
      logged_before = 1;
    } else if (st.clicked && !logged_after) {
      printf("VK_PROBE_FRAME idx=%u phase=after bg_rgb=%u,%u,%u fg_rgb=%u,%u,%u\n",
             frames,
             (unsigned)BG_RGB[0], (unsigned)BG_RGB[1], (unsigned)BG_RGB[2],
             (unsigned)rgb[0], (unsigned)rgb[1], (unsigned)rgb[2]);
      fflush(stdout);
      logged_after = 1;
    }
    ++frames;
    if (st.clicked && ++post_click_frames >= 5u) break;
  }

  double p50 = 0.0, p95 = 0.0;
  if (timed_count > 0u) {
    qsort(frame_times, timed_count, sizeof(double), cmp_double);
    p50 = frame_times[(timed_count - 1u) / 2u];
    p95 = frame_times[((timed_count - 1u) * 95u) / 100u];
  }
  printf("VK_PROBE_TIMING frames=%u first_frame_ms=%.2f p50_ms=%.2f p95_ms=%.2f\n",
         frames, first_frame_ms, p50, p95);
  fflush(stdout);

  vkDeviceWaitIdle(dev);
  vkDestroySemaphore(dev, rnd_done, NULL);
  vkDestroySemaphore(dev, img_avail, NULL);
  vkDestroyCommandPool(dev, pool, NULL);
  vkDestroyPipeline(dev, pipe, NULL);
  vkDestroyPipelineLayout(dev, pl, NULL);
  for (uint32_t i = 0u; i < sc_cnt; ++i) {
    vkDestroyFramebuffer(dev, fbs[i], NULL);
    vkDestroyImageView(dev, views[i], NULL);
  }
  vkDestroyRenderPass(dev, rp, NULL);
  vkDestroyShaderModule(dev, fs, NULL);
  vkDestroyShaderModule(dev, vs, NULL);
  vkDestroyBuffer(dev, ibuf, NULL);
  vkFreeMemory(dev, imem, NULL);
  vkDestroyBuffer(dev, vbuf, NULL);
  vkFreeMemory(dev, vmem, NULL);
  vkDestroySwapchainKHR(dev, sc, NULL);
  vkDestroyDevice(dev, NULL);
  vkDestroySurfaceKHR(inst, surf, NULL);
  vkDestroyInstance(inst, NULL);
  if (st.pointer != NULL) wl_pointer_destroy(st.pointer);
  if (st.seat != NULL) wl_seat_destroy(st.seat);
  xdg_toplevel_destroy(st.xdg_toplevel);
  xdg_surface_destroy(st.xdg_surface);
  wl_surface_destroy(st.surface);
  xdg_wm_base_destroy(st.wm_base);
  wl_compositor_destroy(st.compositor);
  wl_registry_destroy(st.registry);
  wl_display_disconnect(st.display);

  printf("VK_PROBE_EXIT status=0 frames=%u clicked=%d clean=1\n", frames, st.clicked);
  fflush(stdout);
  return 0;
}
