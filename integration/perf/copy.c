// SPDX-License-Identifier: MIT
// One freestanding x86-64 Linux binary for native and hosted-Wasm comparisons.

typedef unsigned long usize;
typedef unsigned long long u64;
typedef unsigned int u32;

struct timespec {
  long seconds;
  long nanoseconds;
};

enum {
  SYS_WRITE = 1,
  SYS_EXIT = 60,
  SYS_CLOCK_GETTIME = 228,
  CLOCK_MONOTONIC = 1,
  BUFFER_BYTES = 65536 + 128,
};

static unsigned char Source[BUFFER_BYTES] __attribute__((aligned(64)));
static unsigned char Destination[BUFFER_BYTES] __attribute__((aligned(64)));

static long Syscall2(long Number, long First, long Second) {
  long Result;
  __asm__ volatile("syscall"
                   : "=a"(Result)
                   : "0"(Number), "D"(First), "S"(Second)
                   : "rcx", "r11", "memory");
  return Result;
}

static long Syscall3(long Number, long First, long Second, long Third) {
  long Result;
  __asm__ volatile("syscall"
                   : "=a"(Result)
                   : "0"(Number), "D"(First), "S"(Second), "d"(Third)
                   : "rcx", "r11", "memory");
  return Result;
}

static __attribute__((noreturn)) void Exit(int Status) {
  (void)Syscall2(SYS_EXIT, Status, 0);
  for (;;) {
  }
}

static int WriteAll(const char* Data, usize Length) {
  while (Length) {
    const long Written = Syscall3(SYS_WRITE, 1, (long)Data, (long)Length);
    if (Written <= 0) return -1;
    Data += (usize)Written;
    Length -= (usize)Written;
  }
  return 0;
}

static int WriteText(const char* Text) {
  usize Length = 0;
  while (Text[Length]) ++Length;
  return WriteAll(Text, Length);
}

static char* AppendText(char* Output, const char* Text) {
  while (*Text) *Output++ = *Text++;
  return Output;
}

static char* AppendU64(char* Output, u64 Value) {
  char Digits[24];
  u32 Count = 0;
  do {
    Digits[Count++] = (char)('0' + Value % 10);
    Value /= 10;
  } while (Value);
  while (Count) *Output++ = Digits[--Count];
  return Output;
}

static int MonotonicNanoseconds(u64* Result) {
  struct timespec Time;
  if (Syscall2(SYS_CLOCK_GETTIME, CLOCK_MONOTONIC, (long)&Time) != 0) return -1;
  *Result = (u64)Time.seconds * 1000000000ull + (u64)Time.nanoseconds;
  return 0;
}

// Fixed SysV register direction: RSI=source, RDI=destination, RCX=64-byte
// block count. Each iteration issues all four loads before its four stores.
static __attribute__((noinline)) void FixedCopySSE2(unsigned char* Dst, const unsigned char* Src, usize Bytes) {
  usize Blocks = Bytes >> 6;
  __asm__ volatile(
    "1:\n\t"
    "movdqu  0(%%rsi), %%xmm0\n\t"
    "movdqu 16(%%rsi), %%xmm1\n\t"
    "movdqu 32(%%rsi), %%xmm2\n\t"
    "movdqu 48(%%rsi), %%xmm3\n\t"
    "movdqu %%xmm0,  0(%%rdi)\n\t"
    "movdqu %%xmm1, 16(%%rdi)\n\t"
    "movdqu %%xmm2, 32(%%rdi)\n\t"
    "movdqu %%xmm3, 48(%%rdi)\n\t"
    "addq $64, %%rsi\n\t"
    "addq $64, %%rdi\n\t"
    "decq %%rcx\n\t"
    "jnz 1b\n\t"
    : "+S"(Src), "+D"(Dst), "+c"(Blocks)
    :
    : "xmm0", "xmm1", "xmm2", "xmm3", "cc", "memory");
}

static int Verify(usize Bytes, usize SrcOffset, usize DstOffset, u64* Digest) {
  const unsigned char* Src = Source + SrcOffset;
  const unsigned char* Dst = Destination + DstOffset;
  u64 Hash = 14695981039346656037ull;
  for (usize Index = 0; Index < Bytes; ++Index) {
    if (Dst[Index] != Src[Index]) return -1;
    Hash ^= Dst[Index];
    Hash *= 1099511628211ull;
  }
  if (DstOffset && Destination[DstOffset - 1] != 0xa5) return -1;
  if (Destination[DstOffset + Bytes] != 0xa5) return -1;
  *Digest = Hash;
  return 0;
}

static void SortSamples(u64* Samples) {
  for (u32 Index = 1; Index < 7; ++Index) {
    const u64 Value = Samples[Index];
    u32 Position = Index;
    while (Position && Samples[Position - 1] > Value) {
      Samples[Position] = Samples[Position - 1];
      --Position;
    }
    Samples[Position] = Value;
  }
}

static __attribute__((noinline)) int RunCase(usize Bytes, usize SrcOffset, usize DstOffset,
                                              usize LabelOffset, usize Loops, const char* Phase) {
  for (usize Index = 0; Index < BUFFER_BYTES; ++Index) Destination[Index] = 0xa5;

  // Warm the exact same call site and fixed 64-byte path before timing.
#pragma clang loop unroll(disable)
  for (u32 Warmup = 0; Warmup < 3; ++Warmup) {
    FixedCopySSE2(Destination + DstOffset, Source + SrcOffset, Bytes);
  }
  u64 Digest;
  if (Verify(Bytes, SrcOffset, DstOffset, &Digest) != 0) return -1;

  u64 Samples[7];
  // Keep one loop and one call site for all seven samples in this process.
#pragma clang loop unroll(disable)
  for (u32 Sample = 0; Sample < 7; ++Sample) {
    u64 Start;
    u64 End;
    if (MonotonicNanoseconds(&Start) != 0) return -1;
    for (usize Iteration = 0; Iteration < Loops; ++Iteration) {
      FixedCopySSE2(Destination + DstOffset, Source + SrcOffset, Bytes);
    }
    if (MonotonicNanoseconds(&End) != 0 || End < Start) return -1;
    if (Verify(Bytes, SrcOffset, DstOffset, &Digest) != 0) return -1;
    Samples[Sample] = End - Start;
  }
  SortSamples(Samples);

  char Line[192];
  char* Output = Line;
  Output = AppendText(Output, "FIXED_COPY phase=");
  Output = AppendText(Output, Phase);
  Output = AppendText(Output, " bytes=");
  Output = AppendU64(Output, Bytes);
  Output = AppendText(Output, " offset=");
  Output = AppendU64(Output, LabelOffset);
  Output = AppendText(Output, " loops=");
  Output = AppendU64(Output, Loops);
  Output = AppendText(Output, " ns=");
  Output = AppendU64(Output, Samples[3]);
  Output = AppendText(Output, " digest=");
  Output = AppendU64(Output, Digest);
  *Output++ = '\n';
  return WriteAll(Line, (usize)(Output - Line));
}

__attribute__((force_align_arg_pointer, noreturn)) void _start(void) {
  for (usize Index = 0; Index < BUFFER_BYTES; ++Index) {
    Source[Index] = (unsigned char)(Index * 37u + (Index >> 5) * 19u + 0x5au);
  }

  // Each sample copies 2 MiB; each six-case phase measures 84 MiB.
  // offset=3 is the deliberate different-alignment pair: Source+3 to Destination+7.
  if (RunCase(4096, 0, 0, 0, 512, "first") != 0 || RunCase(4096, 1, 1, 1, 512, "first") != 0 ||
      RunCase(4096, 3, 7, 3, 512, "first") != 0 || RunCase(65536, 0, 0, 0, 32, "first") != 0 ||
      RunCase(65536, 1, 1, 1, 32, "first") != 0 || RunCase(65536, 3, 7, 3, 32, "first") != 0) {
    (void)WriteText("FIXED_COPY_FAIL\n");
    Exit(1);
  }
  if (RunCase(65536, 3, 7, 3, 32, "repeat") != 0 || RunCase(65536, 1, 1, 1, 32, "repeat") != 0 ||
      RunCase(65536, 0, 0, 0, 32, "repeat") != 0 || RunCase(4096, 3, 7, 3, 512, "repeat") != 0 ||
      RunCase(4096, 1, 1, 1, 512, "repeat") != 0 || RunCase(4096, 0, 0, 0, 512, "repeat") != 0) {
    (void)WriteText("FIXED_COPY_FAIL\n");
    Exit(1);
  }
  if (WriteText("FIXED_COPY_OK\n") != 0) Exit(2);
  Exit(0);
}
