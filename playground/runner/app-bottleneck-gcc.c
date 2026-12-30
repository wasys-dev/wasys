// SPDX-License-Identifier: MIT
#define _GNU_SOURCE
#include <pthread.h>
#include <stdatomic.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

#define THREADS 4
#define ITERATIONS 10000
static _Atomic uint64_t fetched;
static _Atomic uint64_t compare_exchanged;
static volatile sig_atomic_t signals_seen;

static void emit_maps(void) {
  FILE *maps = fopen("/proc/self/maps", "r");
  if (!maps) exit(12);
  char line[512];
  while (fgets(line, sizeof(line), maps)) printf("C3_MAP_TEXT|gcc15|%ld|%s", (long)getpid(), line);
  fclose(maps);
}

static void signal_handler(int signal_number) {
  if (signal_number == SIGUSR1) signals_seen++;
}

static void *worker(void *unused) {
  (void)unused;
  for (unsigned i = 0; i < ITERATIONS; ++i) {
    atomic_fetch_add_explicit(&fetched, 1, memory_order_relaxed);
    uint64_t current = atomic_load_explicit(&compare_exchanged, memory_order_relaxed);
    while (!atomic_compare_exchange_weak_explicit(&compare_exchanged, &current, current + 1,
                                                   memory_order_relaxed, memory_order_relaxed)) {}
  }
  return NULL;
}

static int compare_ints(const void *left, const void *right) {
  int a = *(const int *)left;
  int b = *(const int *)right;
  return (a > b) - (a < b);
}

int main(void) {
  emit_maps();
  printf("C3_PHASE|gcc15|compute_begin\n");
  pthread_t threads[THREADS];
  for (unsigned i = 0; i < THREADS; ++i) if (pthread_create(&threads[i], NULL, worker, NULL) != 0) return 2;
  for (unsigned i = 0; i < THREADS; ++i) if (pthread_join(threads[i], NULL) != 0) return 3;
  if (atomic_load(&fetched) != THREADS * ITERATIONS ||
      atomic_load(&compare_exchanged) != THREADS * ITERATIONS) return 4;

  struct sigaction action = {0};
  action.sa_handler = signal_handler;
  sigemptyset(&action.sa_mask);
  if (sigaction(SIGUSR1, &action, NULL) != 0 || raise(SIGUSR1) != 0 || signals_seen != 1) return 5;

  long page_size = sysconf(_SC_PAGESIZE);
  unsigned char *page = mmap(NULL, (size_t)page_size, PROT_READ | PROT_WRITE,
                             MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (page == MAP_FAILED) return 6;
  page[0] = 7;
  if (mprotect(page, (size_t)page_size, PROT_READ) != 0 || page[0] != 7) return 7;
  if (mprotect(page, (size_t)page_size, PROT_READ | PROT_WRITE) != 0) return 8;
  page[0] = 11;
  if (page[0] != 11 || munmap(page, (size_t)page_size) != 0) return 9;

  int values[100];
  for (int i = 0; i < 100; ++i) values[i] = 100 - i;
  qsort(values, 100, sizeof(values[0]), compare_ints);
  int sorted_sum = 0;
  for (int i = 0; i < 100; ++i) {
    if (values[i] != i + 1) return 10;
    sorted_sum += values[i];
  }

  double left[8][8], right[8][8], product[8][8];
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) {
    left[i][j] = (double)(i * 8 + j + 1);
    right[i][j] = i == j ? 1.0 : 0.0;
  }
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) {
    double sum = 0.0;
    for (int k = 0; k < 8; ++k) sum += left[i][k] * right[k][j];
    product[i][j] = sum;
  }
  double checksum = 0.0;
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) checksum += product[i][j];
  if (sorted_sum != 5050 || checksum != 2080.0) return 11;
  printf("C3_PHASE|gcc15|compute_complete\n");
  printf("GCC_OK threads=%llu cas=%llu signals=%d mmap=verified qsort=%d matrix=%.1f\n",
         (unsigned long long)atomic_load(&fetched),
         (unsigned long long)atomic_load(&compare_exchanged), (int)signals_seen, sorted_sum, checksum);
  return 0;
}
