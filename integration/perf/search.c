// SPDX-License-Identifier: MIT
// Freestanding native SSE2 memchr reference for steady search measurements.

typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;

typedef struct {
  long seconds;
  long nanoseconds;
} Timespec;

typedef struct {
  u32 bytes;
  u32 offset;
  u8 needle;
  long expected;
} SearchCase;

static u8 data[65536 + 64] __attribute__((aligned(64)));
static u8 needle_vector[16] __attribute__((aligned(16)));
static char output[192];

static long syscall_write(long fd, const void *buffer, u64 length) {
  long result;
  __asm__ volatile("syscall"
                   : "=a"(result)
                   : "0"(1L), "D"(fd), "S"(buffer), "d"(length)
                   : "rcx", "r11", "memory");
  return result;
}

static void write_all(long fd, const char *buffer, u64 length) {
  while (length != 0) {
    long written = syscall_write(fd, buffer, length);
    if (written <= 0) {
      break;
    }
    buffer += (u64)written;
    length -= (u64)written;
  }
}

static __attribute__((noreturn)) void exit_now(long status) {
  __asm__ volatile("syscall"
                   :
                   : "a"(60L), "D"(status)
                   : "rcx", "r11", "memory");
  __builtin_unreachable();
}

static long clock_monotonic(Timespec *time) {
  long result;
  __asm__ volatile("syscall"
                   : "=a"(result)
                   : "0"(228L), "D"(1L), "S"(time)
                   : "rcx", "r11", "memory");
  return result;
}

static long find_byte(const u8 *bytes, u64 length) {
  u64 position = 0;
  while (length >= 16) {
    u32 mask;
    __asm__ volatile("movdqu (%1), %%xmm0\n\t"
                     "pcmpeqb %2, %%xmm0\n\t"
                     "pmovmskb %%xmm0, %0"
                     : "=r"(mask)
                     : "r"(bytes), "m"(needle_vector)
                     : "xmm0", "cc", "memory");
    if (mask != 0) {
      u32 first;
      __asm__ volatile("bsfl %1, %0" : "=r"(first) : "r"(mask) : "cc");
      return (long)(position + first);
    }
    bytes += 16;
    length -= 16;
    position += 16;
  }

  for (u64 tail = 0; tail < length; ++tail) {
    if (bytes[tail] == needle_vector[0]) {
      return (long)(position + tail);
    }
  }
  return -1;
}

static int run_rounds(const u8 *bytes, u32 length, long expected, u64 rounds, u64 seed, u64 *digest_out) {
  u64 digest = seed;
  for (u64 round = 0; round < rounds; ++round) {
    long found = find_byte(bytes, length);
    if (found != expected) {
      return 0;
    }
    digest = (digest ^ (u64)found ^ (round + 0x9e3779b97f4a7c15ULL)) * 0x100000001b3ULL;
  }
  *digest_out = digest;
  return 1;
}

static __attribute__((noinline)) int timed_sample(const u8 *bytes, u32 length, long expected,
                                                   u64 loops, u64 seed, u64 *elapsed_out,
                                                   u64 *digest_out) {
  Timespec before;
  Timespec after;
  if (clock_monotonic(&before) != 0) {
    return 0;
  }
  if (!run_rounds(bytes, length, expected, loops, seed, digest_out)) {
    return 0;
  }
  if (clock_monotonic(&after) != 0) {
    return 0;
  }

  const u64 start_ns = (u64)before.seconds * 1000000000ULL + (u64)before.nanoseconds;
  const u64 end_ns = (u64)after.seconds * 1000000000ULL + (u64)after.nanoseconds;
  *elapsed_out = end_ns - start_ns;
  return 1;
}

static char *append_text(char *cursor, const char *text) {
  while (*text != '\0') {
    *cursor++ = *text++;
  }
  return cursor;
}

static char *append_number(char *cursor, u64 value) {
  char reverse[24];
  u32 count = 0;
  do {
    reverse[count++] = (char)('0' + value % 10);
    value /= 10;
  } while (value != 0);
  while (count != 0) {
    *cursor++ = reverse[--count];
  }
  return cursor;
}

static void fail(void) {
  static const char message[] = "FIXED_SEARCH_FAIL\n";
  write_all(2, message, sizeof(message) - 1);
  exit_now(1);
}

static void emit_case(const SearchCase *test, u64 loops, u64 elapsed, u64 digest, const char *phase) {
  char *cursor = output;
  cursor = append_text(cursor, "FIXED_SEARCH bytes=");
  cursor = append_number(cursor, test->bytes);
  cursor = append_text(cursor, " offset=");
  cursor = append_number(cursor, test->offset);
  cursor = append_text(cursor, " loops=");
  cursor = append_number(cursor, loops);
  cursor = append_text(cursor, " ns=");
  cursor = append_number(cursor, elapsed);
  cursor = append_text(cursor, " digest=");
  cursor = append_number(cursor, digest);
  cursor = append_text(cursor, " phase=");
  cursor = append_text(cursor, phase);
  *cursor++ = '\n';
  write_all(1, output, (u64)(cursor - output));
}

__attribute__((force_align_arg_pointer, noreturn)) void _start(void) {
  static const SearchCase cases[] = {
    {4096, 0, 0xff, -1},
    {4096, 1, 0xff, 4095},
    {4096, 15, 0xff, 4080},
    {65536, 3, 0xff, -1},
    {65536, 7, 0xff, 65535},
    {65536, 15, 0xff, 65520},
  };
  const u64 warmups = 16;
  const u64 loops = 80;
  const u32 sample_count = 7;
  const u32 case_count = sizeof(cases) / sizeof(cases[0]);

  for (u32 phase_index = 0; phase_index < 2; ++phase_index) {
    const char *phase = phase_index == 0 ? "first" : "repeat";
    for (u32 sequence_index = 0; sequence_index < case_count; ++sequence_index) {
      const u32 test_index = phase_index == 0 ? sequence_index : case_count - 1 - sequence_index;
      const SearchCase *test = &cases[test_index];
      u8 *start = data + test->offset;
      for (u32 i = 0; i < test->bytes; ++i) {
        start[i] = (u8)(0x80 + (i % 127));
      }
      if (test->expected >= 0) {
        start[test->expected] = test->needle;
      }
      for (u32 i = 0; i < 16; ++i) {
        needle_vector[i] = test->needle;
      }

      u64 ignored_digest;
      const u64 seed = ((u64)test->bytes << 32) | test->offset;
      if (!run_rounds(start, test->bytes, test->expected, warmups, seed, &ignored_digest)) {
        fail();
      }

      u64 sample_ns[7];
      u64 sample_digest[7];
      for (u32 sample = 0; sample < sample_count; ++sample) {
        if (!timed_sample(start, test->bytes, test->expected, loops, seed,
                          &sample_ns[sample], &sample_digest[sample])) {
          fail();
        }
      }

      for (u32 index = 1; index < sample_count; ++index) {
        const u64 elapsed = sample_ns[index];
        const u64 digest = sample_digest[index];
        u32 insertion = index;
        while (insertion != 0 && sample_ns[insertion - 1] > elapsed) {
          sample_ns[insertion] = sample_ns[insertion - 1];
          sample_digest[insertion] = sample_digest[insertion - 1];
          --insertion;
        }
        sample_ns[insertion] = elapsed;
        sample_digest[insertion] = digest;
      }
      const u32 median = sample_count / 2;
      emit_case(test, loops, sample_ns[median], sample_digest[median], phase);
    }
  }

  static const char success[] = "FIXED_SEARCH_OK\n";
  write_all(1, success, sizeof(success) - 1);
  exit_now(0);
}
