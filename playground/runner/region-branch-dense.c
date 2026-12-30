// SPDX-License-Identifier: MIT
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>

#if defined(__GNUC__)
#define C3_NOINLINE __attribute__((noinline, noclone))
#else
#define C3_NOINLINE
#endif

static C3_NOINLINE uint64_t direct_c(uint64_t value) { return value + 3; }
static C3_NOINLINE uint64_t direct_b(uint64_t value) { return value + 2; }
static C3_NOINLINE uint64_t direct_a(uint64_t value) { return value + 1; }
static C3_NOINLINE uint64_t indirect_11(uint64_t value) { return value + 11; }
static C3_NOINLINE uint64_t indirect_17(uint64_t value) { return value + 17; }

typedef uint64_t (*c3_step_fn)(uint64_t);
static c3_step_fn volatile indirect_steps[2] = {indirect_11, indirect_17};

static C3_NOINLINE uint64_t branch_dense(uint64_t rounds) {
  uint64_t result = 0;
  for (uint64_t i = 0; i < rounds; ++i) {
    __asm__ __volatile__("jmp 1f\n1:" ::: "memory");
    if ((i & 1u) == 0) {
      result += direct_a(direct_b(direct_c(i)));
    } else {
      result += indirect_steps[(i >> 1) & 1u](i);
    }
    if ((i & 3u) == 0) {
      result += 3;
    } else if ((i & 3u) == 1) {
      result += 5;
    } else if ((i & 3u) == 2) {
      result += 7;
    } else {
      result += 11;
    }
  }
  return result;
}

int main(void) {
  const uint64_t rounds = 2000000;
  const uint64_t expected =
      rounds * (rounds - 1) / 2 +
      (rounds / 2) * 6 +
      (rounds / 4) * (11 + 17) +
      (rounds / 4) * (3 + 5 + 7 + 11);
  puts("C3_PHASE|branch_dense|begin");
  const uint64_t result = branch_dense(rounds);
  if (result != expected) {
    fprintf(stderr, "BRANCH_DENSE_FAIL expected=%" PRIu64 " actual=%" PRIu64 "\n", expected, result);
    return 1;
  }
  printf("C3_SYMBOLS|branch_dense=0x%" PRIxPTR "|direct_a=0x%" PRIxPTR
         "|direct_b=0x%" PRIxPTR "|direct_c=0x%" PRIxPTR
         "|indirect_11=0x%" PRIxPTR "|indirect_17=0x%" PRIxPTR "\n",
         (uintptr_t)branch_dense, (uintptr_t)direct_a, (uintptr_t)direct_b,
         (uintptr_t)direct_c, (uintptr_t)indirect_11, (uintptr_t)indirect_17);
  printf("BRANCH_DENSE_OK loops=%" PRIu64 " sum=%" PRIu64
         " direct=%" PRIu64 " indirect=%" PRIu64 " diamond=%" PRIu64 "\n",
         rounds, result, rounds / 2, rounds / 2, rounds);
  puts("C3_PHASE|branch_dense|complete");
  return 0;
}
