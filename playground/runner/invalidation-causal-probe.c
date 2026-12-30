// SPDX-License-Identifier: MIT
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

enum { HOT_ROUNDS = 10000, PAGE_BYTES = 4096, RW_BYTES = 256 * 1024, MAX_MAPS = 120 };

static volatile uint64_t branch_sink;
static uintptr_t break_base;

__attribute__((noinline)) static uint64_t branch_left(uint64_t value) {
  return value * 3u + 1u;
}

__attribute__((noinline)) static uint64_t branch_right(uint64_t value) {
  return value * 5u + 7u;
}

__attribute__((noinline)) static uint64_t branch_mix(uint64_t value) {
  return (value << 3) ^ (value >> 2) ^ UINT64_C(0x9e3779b97f4a7c15);
}

__attribute__((noinline)) static uint64_t hot_branch_loop(uint64_t rounds) {
  uint64_t checksum = 0;
  for (uint64_t i = 0; i < rounds; ++i) {
    if ((i & 1u) == 0) branch_sink += branch_left(i ^ branch_sink);
    else branch_sink ^= branch_right(i + branch_sink);
    if ((i & 7u) == 0) branch_sink = branch_mix(branch_sink);
    checksum += i;
  }
  return checksum;
}

static void phase(const char *name) {
  if (printf("C3_PHASE|probe|%s\n", name) < 0 || fflush(stdout) != 0) {
    fputs("PROBE_FAIL phase_output\n", stderr);
    exit(80);
  }
}

static int fail(const char *operation) {
  fprintf(stderr, "PROBE_FAIL operation=%s errno=%d\n", operation, errno);
  return 2;
}

static int anon_map(size_t length, int protection, void **result) {
  void *address = mmap(NULL, length, protection, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (address == MAP_FAILED) return -1;
  *result = address;
  return 0;
}

static int do_anon_unmap(unsigned count) {
  for (unsigned i = 0; i < count; ++i) {
    void *address = NULL;
    if (anon_map(RW_BYTES, PROT_READ | PROT_WRITE, &address) != 0) return -1;
    ((volatile unsigned char *)address)[0] = (unsigned char)i;
    if (munmap(address, RW_BYTES) != 0) return -1;
  }
  return 0;
}

static void *retained_maps[MAX_MAPS];
static unsigned retained_count;
static void *fixed_page;

static int do_mmap_only(unsigned count) {
  for (unsigned i = 0; i < count; ++i) {
    void *address = NULL;
    if (retained_count >= MAX_MAPS || anon_map(RW_BYTES, PROT_READ | PROT_WRITE, &address) != 0) return -1;
    ((volatile unsigned char *)address)[0] = (unsigned char)(i + 17u);
    retained_maps[retained_count++] = address;
  }
  return 0;
}

static int do_map_fixed(unsigned count) {
  for (unsigned i = 0; i < count; ++i) {
    void *address = mmap(fixed_page, PAGE_BYTES, PROT_READ | PROT_WRITE,
                         MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
    if (address == MAP_FAILED || address != fixed_page) return -1;
    ((volatile unsigned char *)address)[0] = (unsigned char)(i + 29u);
  }
  return 0;
}

static int do_brk_and_small_alloc(unsigned count) {
  for (unsigned i = 0; i < count; ++i) {
    uintptr_t grown = break_base + PAGE_BYTES;
    if ((uintptr_t)syscall(SYS_brk, grown) != grown) return -1;
    if ((uintptr_t)syscall(SYS_brk, break_base) != break_base) return -1;

    void *small = malloc(32);
    if (small == NULL) return -1;
    memset(small, (int)i, 32);
    free(small);
  }
  return 0;
}

static int do_mprotect(unsigned count, void *address) {
  for (unsigned i = 0; i < count; ++i) {
    if (mprotect(address, PAGE_BYTES, PROT_READ) != 0) return -1;
    if (mprotect(address, PAGE_BYTES, PROT_READ | PROT_WRITE) != 0) return -1;
    ((volatile unsigned char *)address)[0] = (unsigned char)i;
  }
  return 0;
}

static int do_madvise(unsigned count, void *address) {
  for (unsigned i = 0; i < count; ++i) {
    if (madvise(address, PAGE_BYTES, MADV_DONTNEED) != 0) return -1;
  }
  return 0;
}

static int do_file_map_unmap(unsigned count, int fd) {
  for (unsigned i = 0; i < count; ++i) {
    void *address = mmap(NULL, PAGE_BYTES, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (address == MAP_FAILED) return -1;
    ((volatile unsigned char *)address)[0] = (unsigned char)i;
    if (munmap(address, PAGE_BYTES) != 0) return -1;
  }
  return 0;
}

static int do_rwx_map_unmap(unsigned count) {
  static const unsigned char code[] = { 0xb8, 0x2a, 0x00, 0x00, 0x00, 0xc3 };
  typedef int (*guest_fn)(void);
  for (unsigned i = 0; i < count; ++i) {
    void *address = NULL;
    if (anon_map(PAGE_BYTES, PROT_READ | PROT_WRITE | PROT_EXEC, &address) != 0) return -1;
    memcpy(address, code, sizeof(code));
    if (((guest_fn)address)() != 42) return -1;
    if (munmap(address, PAGE_BYTES) != 0) return -1;
  }
  return 0;
}

static void arm_line(const char *name, unsigned count, unsigned maps, unsigned unmaps,
                     unsigned mprotects, unsigned advises, unsigned brk_pairs,
                     unsigned malloc_pairs, unsigned rwx_returns) {
  printf("PROBE_ARM|%s|n=%u|mmap=%u|munmap=%u|mprotect=%u|madvise=%u|brk_pairs=%u|malloc_pairs=%u|rwx_returns=%u\n",
         name, count, maps, unmaps, mprotects, advises, brk_pairs, malloc_pairs, rwx_returns);
  fflush(stdout);
}

static int run_measured(const char *name, unsigned count, int (*operation)(unsigned),
                        unsigned maps, unsigned unmaps, unsigned mprotects, unsigned advises,
                        unsigned brk_pairs, unsigned malloc_pairs, unsigned rwx_returns,
                        uint64_t *checksum) {
  char begin[80];
  char complete[80];
  if (snprintf(begin, sizeof(begin), "%s%u_begin", name, count) >= (int)sizeof(begin) ||
      snprintf(complete, sizeof(complete), "%s%u_complete", name, count) >= (int)sizeof(complete)) {
    return fail("phase_name");
  }
  phase(begin);
  if (operation(count) != 0) return fail(name);
  *checksum += hot_branch_loop(HOT_ROUNDS);
  phase(complete);
  arm_line(name, count, maps, unmaps, mprotects, advises, brk_pairs, malloc_pairs, rwx_returns);
  return 0;
}

static void noop(unsigned count) { (void)count; }
static int run_control(const char *name, unsigned count, uint64_t *checksum) {
  char begin[80];
  char complete[80];
  if (snprintf(begin, sizeof(begin), "%s_begin", name) >= (int)sizeof(begin) ||
      snprintf(complete, sizeof(complete), "%s_complete", name) >= (int)sizeof(complete)) return fail("phase_name");
  phase(begin);
  noop(count);
  *checksum += hot_branch_loop(HOT_ROUNDS);
  phase(complete);
  arm_line("control", count, 0, 0, 0, 0, 0, 0, 0);
  return 0;
}

static unsigned active_count;
static int run_anon_arm(unsigned count) { return do_anon_unmap(count); }
static int run_map_only_arm(unsigned count) { return do_mmap_only(count); }
static int run_map_fixed_arm(unsigned count) { return do_map_fixed(count); }
static int run_brk_arm(unsigned count) { return do_brk_and_small_alloc(count); }

static void *protect_page;
static int run_protect_arm(unsigned count) { return do_mprotect(count, protect_page); }
static void *advice_page;
static int run_advice_arm(unsigned count) { return do_madvise(count, advice_page); }
static int file_fd = -1;
static int run_file_arm(unsigned count) { return do_file_map_unmap(count, file_fd); }
static int run_rwx_arm(unsigned count) { return do_rwx_map_unmap(count); }

static int clean_retained_maps(void) {
  for (unsigned i = 0; i < retained_count; ++i) {
    if (munmap(retained_maps[i], RW_BYTES) != 0) return -1;
  }
  active_count = retained_count;
  retained_count = 0;
  return 0;
}

int main(void) {
  uint64_t checksum = 0;
  void *warmup = NULL;
  if (anon_map(PAGE_BYTES, PROT_READ | PROT_WRITE, &protect_page) != 0 ||
      anon_map(PAGE_BYTES, PROT_READ | PROT_WRITE, &advice_page) != 0 ||
      anon_map(PAGE_BYTES, PROT_READ | PROT_WRITE, &fixed_page) != 0) return fail("setup_anon_map");
  file_fd = open("/tmp/test.dat", O_CREAT | O_TRUNC | O_RDWR, 0600);
  if (file_fd < 0 || ftruncate(file_fd, PAGE_BYTES) != 0) return fail("setup_file");
  if (anon_map(PAGE_BYTES, PROT_READ | PROT_WRITE, &warmup) != 0) return fail("warmup_map");
  ((volatile unsigned char *)warmup)[0] = 1;
  for (unsigned i = 0; i < 1000; ++i) {
    void *small = malloc(32);
    if (small == NULL) return fail("allocator_warmup");
    free(small);
  }
  break_base = (uintptr_t)syscall(SYS_brk, 0);
  if (break_base == 0) return fail("setup_brk");
  phase("warmup_begin");
  branch_sink ^= hot_branch_loop(50000);
  phase("warmup_complete");
  if (munmap(warmup, PAGE_BYTES) != 0) return fail("warmup_unmap");

  if (run_control("control20", 20, &checksum) != 0 ||
      run_control("control100", 100, &checksum) != 0) return 2;

#define RUN_ARM(label, function, count, map_count, unmap_count, protect_count, advice_count, brk_count, malloc_count, rwx_count) \
  do { \
    if (run_measured(label, count, function, map_count, unmap_count, protect_count, advice_count, brk_count, malloc_count, rwx_count, &checksum) != 0) return 2; \
  } while (0)

  RUN_ARM("anon_rw_unmap", run_anon_arm, 20, 20, 20, 0, 0, 0, 0, 0);
  RUN_ARM("anon_rw_unmap", run_anon_arm, 100, 100, 100, 0, 0, 0, 0, 0);
  RUN_ARM("anon_mmap_only", run_map_only_arm, 20, 20, 0, 0, 0, 0, 0, 0);
  RUN_ARM("anon_mmap_only", run_map_only_arm, 100, 100, 0, 0, 0, 0, 0, 0);
  RUN_ARM("anon_mmap_fixed", run_map_fixed_arm, 20, 20, 0, 0, 0, 0, 0, 0);
  RUN_ARM("anon_mmap_fixed", run_map_fixed_arm, 100, 100, 0, 0, 0, 0, 0, 0);

  phase("anon_mmap_cleanup_begin");
  if (clean_retained_maps() != 0) return fail("mmap_only_cleanup");
  checksum += hot_branch_loop(HOT_ROUNDS);
  phase("anon_mmap_cleanup_complete");
  arm_line("anon_mmap_cleanup", active_count, 0, active_count, 0, 0, 0, 0, 0);

  phase("anon_mmap_fixed_cleanup_begin");
  if (munmap(fixed_page, PAGE_BYTES) != 0) return fail("mmap_fixed_cleanup");
  phase("anon_mmap_fixed_cleanup_complete");
  arm_line("anon_mmap_fixed_cleanup", 1, 0, 1, 0, 0, 0, 0, 0);

  RUN_ARM("brk_malloc", run_brk_arm, 20, 0, 0, 0, 0, 20, 20, 0);
  RUN_ARM("brk_malloc", run_brk_arm, 100, 0, 0, 0, 0, 100, 100, 0);
  RUN_ARM("mprotect_rw", run_protect_arm, 20, 0, 0, 40, 0, 0, 0, 0);
  RUN_ARM("mprotect_rw", run_protect_arm, 100, 0, 0, 200, 0, 0, 0, 0);
  RUN_ARM("madvise_dontneed", run_advice_arm, 20, 0, 0, 0, 20, 0, 0, 0);
  RUN_ARM("madvise_dontneed", run_advice_arm, 100, 0, 0, 0, 100, 0, 0, 0);
  RUN_ARM("file_rw_unmap", run_file_arm, 20, 20, 20, 0, 0, 0, 0, 0);
  RUN_ARM("file_rw_unmap", run_file_arm, 100, 100, 100, 0, 0, 0, 0, 0);
  RUN_ARM("rwx_exec_unmap", run_rwx_arm, 20, 20, 20, 0, 0, 0, 0, 20);
  RUN_ARM("rwx_exec_unmap", run_rwx_arm, 100, 100, 100, 0, 0, 0, 0, 100);

#undef RUN_ARM

  const uint64_t expected = UINT64_C(19) * HOT_ROUNDS * (HOT_ROUNDS - 1) / 2;
  if (checksum != expected) return fail("checksum");
  phase("final_cleanup_begin");
  if (close(file_fd) != 0) return fail("close_file");
  if (munmap(protect_page, PAGE_BYTES) != 0 || munmap(advice_page, PAGE_BYTES) != 0) return fail("cleanup_pages");
  if (unlink("/tmp/test.dat") != 0) return fail("unlink_file");
  phase("final_cleanup_complete");
  printf("INVALIDATION_PROBE_OK arms=19 checksum=%" PRIu64 " rwx_code_returns=120\n", checksum);
  return 0;
}
