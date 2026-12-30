// SPDX-License-Identifier: MIT
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>

#define C3_ROUNDS 300000u
#define C3_WORDS (2u * C3_ROUNDS)

#if defined(__GNUC__)
#define C3_NOINLINE __attribute__((noinline, noclone))
#else
#define C3_NOINLINE
#endif

#define C3_LOAD(site, destination, pointer)                                      \
  __asm__ __volatile__(                                                         \
      ".globl c3_" #site "_begin\n"                                             \
      "c3_" #site "_begin:\n\t"                                                 \
      "movq (%1), %0\n\t"                                                       \
      ".globl c3_" #site "_end\n"                                               \
      "c3_" #site "_end:\n"                                                     \
      : "=r"(destination)                                                       \
      : "r"(pointer)                                                            \
      : "memory")

static volatile uint64_t same_a[C3_WORDS] __attribute__((aligned(4096)));
static volatile uint64_t same_b[C3_WORDS] __attribute__((aligned(4096)));
static volatile uint64_t split_a[C3_WORDS] __attribute__((aligned(4096)));
static volatile uint64_t split_b[C3_WORDS] __attribute__((aligned(4096)));

extern char c3_same_a0_begin[], c3_same_a0_end[];
extern char c3_same_b0_begin[], c3_same_b0_end[];
extern char c3_same_a1_begin[], c3_same_a1_end[];
extern char c3_same_b1_begin[], c3_same_b1_end[];
extern char c3_split_a0_begin[], c3_split_a0_end[];
extern char c3_split_b0_begin[], c3_split_b0_end[];
extern char c3_split_a1_begin[], c3_split_a1_end[];
extern char c3_split_a1_alt_begin[], c3_split_a1_alt_end[];
extern char c3_split_b1_begin[], c3_split_b1_end[];
extern char c3_split_b1_alt_begin[], c3_split_b1_alt_end[];

static C3_NOINLINE uint64_t dual_same_region(
    const volatile uint64_t *a, const volatile uint64_t *b, uint64_t rounds) {
  uint64_t result = 0;
  for (uint64_t i = 0; i < rounds; ++i) {
    uint64_t a0, b0, a1, b1;
    C3_LOAD(same_a0, a0, a);
    C3_LOAD(same_b0, b0, b);
    C3_LOAD(same_a1, a1, a + 1);
    C3_LOAD(same_b1, b1, b + 1);
    result += a0 + b0 + a1 + b1;
    a += 2;
    b += 2;
  }
  return result;
}

static C3_NOINLINE uint64_t split_a0(const volatile uint64_t *pointer) {
  uint64_t value;
  C3_LOAD(split_a0, value, pointer);
  return value;
}

static C3_NOINLINE uint64_t split_b0(const volatile uint64_t *pointer) {
  uint64_t value;
  C3_LOAD(split_b0, value, pointer);
  return value;
}

static C3_NOINLINE uint64_t split_a1(const volatile uint64_t *pointer) {
  uint64_t value;
  C3_LOAD(split_a1, value, pointer);
  return value;
}

static C3_NOINLINE uint64_t split_a1_alt(const volatile uint64_t *pointer) {
  uint64_t value;
  C3_LOAD(split_a1_alt, value, pointer);
  return value;
}

static C3_NOINLINE uint64_t split_b1(const volatile uint64_t *pointer) {
  uint64_t value;
  C3_LOAD(split_b1, value, pointer);
  return value;
}

static C3_NOINLINE uint64_t split_b1_alt(const volatile uint64_t *pointer) {
  uint64_t value;
  C3_LOAD(split_b1_alt, value, pointer);
  return value;
}

typedef uint64_t (*c3_load_fn)(const volatile uint64_t *);
static c3_load_fn volatile split_b1_targets[2] = {split_b1, split_b1_alt};

static C3_NOINLINE uint64_t dual_split_regions(
    const volatile uint64_t *a, const volatile uint64_t *b, uint64_t rounds) {
  uint64_t result = 0;
  for (uint64_t i = 0; i < rounds; ++i) {
    result += split_a0(a);
    result += split_b0(b);
    if ((i & 1u) == 0) {
      result += split_a1(a + 1);
    } else {
      result += split_a1_alt(a + 1);
    }
    result += split_b1_targets[(i >> 1) & 1u](b + 1);
    a += 2;
    b += 2;
  }
  return result;
}

static uintptr_t c3_address(const void *address) { return (uintptr_t)address; }

int main(void) {
  const uint64_t expected = 4 * (uint64_t)C3_WORDS * ((uint64_t)C3_WORDS + 1);
  for (uint64_t i = 0; i < C3_WORDS; ++i) {
    same_a[i] = i * 3 + 1;
    same_b[i] = i * 5 + 7;
    split_a[i] = i * 3 + 1;
    split_b[i] = i * 5 + 7;
  }
  printf("C3_SYMBOLS|dual_same_region=0x%" PRIxPTR "|dual_split_regions=0x%" PRIxPTR
         "|same_a0_begin=0x%" PRIxPTR "|same_a0_end=0x%" PRIxPTR
         "|same_b0_begin=0x%" PRIxPTR "|same_b0_end=0x%" PRIxPTR
         "|same_a1_begin=0x%" PRIxPTR "|same_a1_end=0x%" PRIxPTR
         "|same_b1_begin=0x%" PRIxPTR "|same_b1_end=0x%" PRIxPTR
         "|split_a0_begin=0x%" PRIxPTR "|split_a0_end=0x%" PRIxPTR
         "|split_b0_begin=0x%" PRIxPTR "|split_b0_end=0x%" PRIxPTR
         "|split_a1_begin=0x%" PRIxPTR "|split_a1_end=0x%" PRIxPTR
         "|split_a1_alt_begin=0x%" PRIxPTR "|split_a1_alt_end=0x%" PRIxPTR
         "|split_b1_begin=0x%" PRIxPTR "|split_b1_end=0x%" PRIxPTR
         "|split_b1_alt_begin=0x%" PRIxPTR "|split_b1_alt_end=0x%" PRIxPTR "\n",
         (uintptr_t)dual_same_region, (uintptr_t)dual_split_regions,
         c3_address(c3_same_a0_begin), c3_address(c3_same_a0_end),
         c3_address(c3_same_b0_begin), c3_address(c3_same_b0_end),
         c3_address(c3_same_a1_begin), c3_address(c3_same_a1_end),
         c3_address(c3_same_b1_begin), c3_address(c3_same_b1_end),
         c3_address(c3_split_a0_begin), c3_address(c3_split_a0_end),
         c3_address(c3_split_b0_begin), c3_address(c3_split_b0_end),
         c3_address(c3_split_a1_begin), c3_address(c3_split_a1_end),
         c3_address(c3_split_a1_alt_begin), c3_address(c3_split_a1_alt_end),
         c3_address(c3_split_b1_begin), c3_address(c3_split_b1_end),
         c3_address(c3_split_b1_alt_begin), c3_address(c3_split_b1_alt_end));
  puts("C3_PHASE|dual_setup|complete");

  const uint64_t same = dual_same_region(same_a, same_b, C3_ROUNDS);
  if (same != expected) {
    fprintf(stderr, "DUAL_READ_FAIL phase=same expected=%" PRIu64 " actual=%" PRIu64 "\n", expected, same);
    return 1;
  }
  printf("DUAL_PHASE_OK phase=same result=%" PRIu64 " reads=1200000 stride=8 unique=1\n", same);
  puts("C3_PHASE|dual_same|complete");

  const uint64_t split = dual_split_regions(split_a, split_b, C3_ROUNDS);
  if (split != expected) {
    fprintf(stderr, "DUAL_READ_FAIL phase=split expected=%" PRIu64 " actual=%" PRIu64 "\n", expected, split);
    return 2;
  }
  printf("DUAL_PHASE_OK phase=split result=%" PRIu64 " reads=1200000 stride=8 unique=1\n", split);
  puts("C3_PHASE|dual_split|complete");
  printf("DUAL_READ_STREAM_OK loops=%u reads_per_phase=1200000 stride=8 exact_address_repeats=0 streams=2 result=%" PRIu64 "\n",
         C3_ROUNDS, split);
  return 0;
}
