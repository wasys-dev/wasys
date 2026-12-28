// SPDX-License-Identifier: MIT

typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long u64;

enum {
  SYS_write = 1,
  SYS_mmap = 9,
  SYS_mprotect = 10,
  SYS_munmap = 11,
  SYS_fork = 57,
  SYS_exit = 60,
  SYS_wait4 = 61,
  PROT_READ = 1,
  PROT_WRITE = 2,
  PROT_EXEC = 4,
  MAP_PRIVATE = 2,
  MAP_FIXED = 0x10,
  MAP_ANONYMOUS = 0x20,
  MAP_FIXED_NOREPLACE = 0x100000,
  PAGE_SIZE = 4096,
};

static inline long syscall6(long number, long a1, long a2, long a3,
                            long a4, long a5, long a6) {
  register long r10 __asm__("r10") = a4;
  register long r8 __asm__("r8") = a5;
  register long r9 __asm__("r9") = a6;
  long result;
  __asm__ volatile("syscall"
                   : "=a"(result)
                   : "a"(number), "D"(a1), "S"(a2), "d"(a3),
                     "r"(r10), "r"(r8), "r"(r9)
                   : "rcx", "r11", "memory");
  return result;
}

static __attribute__((noreturn)) void exit_now(int status) {
  (void)syscall6(SYS_exit, status, 0, 0, 0, 0, 0);
  for (;;) __asm__ volatile("pause");
}

static void emit_failure(unsigned stage, u64 code) {
  static const char prefix[] = "CIR_REMAP_FAIL stage=";
  static const char middle[] = " code=";
  static const char digits[] = "0123456789abcdef";
  char line[64];
  unsigned length = 0;
  for (unsigned i = 0; i < sizeof(prefix) - 1; ++i) line[length++] = prefix[i];
  line[length++] = (char)('0' + (stage / 10) % 10);
  line[length++] = (char)('0' + stage % 10);
  for (unsigned i = 0; i < sizeof(middle) - 1; ++i) line[length++] = middle[i];
  for (int shift = 60; shift >= 0; shift -= 4)
    line[length++] = digits[(code >> shift) & 15];
  line[length++] = '\n';
  long written = 0;
  while (written < (long)length) {
    long count = syscall6(SYS_write, 1, (long)(line + written),
                          (long)length - written, 0, 0, 0);
    if (count <= 0) break;
    written += count;
  }
  exit_now(1);
}

static void write_return_code(void *address, u32 value) {
  volatile u8 *code = (volatile u8 *)address;
  code[0] = 0xb8; // mov eax, imm32
  code[1] = (u8)value;
  code[2] = (u8)(value >> 8);
  code[3] = (u8)(value >> 16);
  code[4] = (u8)(value >> 24);
  code[5] = 0xc3; // ret
}

static u32 run_page(void *address) {
  typedef u32 (*guest_function)(void);
  guest_function function = (guest_function)address;
  return function();
}

// Separate, low canonical guest addresses; NOREPLACE never overwrites an
// existing mapping. Check the returned address for older kernels that ignore it.
static const u64 jump_a = 0x4000000000UL;
static const u64 jump_b = 0x5000000000UL;

static void *map_jump_page(u64 address, unsigned stage) {
  long mapped = syscall6(SYS_mmap, (long)address, PAGE_SIZE,
                         PROT_READ | PROT_WRITE,
                         MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
  if ((u64)mapped != address) {
    if (mapped >= 0) (void)syscall6(SYS_munmap, mapped, PAGE_SIZE, 0, 0, 0, 0);
    emit_failure(stage, (u64)mapped);
  }
  return (void *)mapped;
}

static void protect_jump_page(void *page, long protection, unsigned stage) {
  long result = syscall6(SYS_mprotect, (long)page, PAGE_SIZE,
                         protection, 0, 0, 0);
  if (result < 0) emit_failure(stage, (u64)result);
}

static void write_jump_code(void *page, u32 value) {
  volatile u8 *code = (volatile u8 *)page;
  code[0] = 0xeb; // jmp short +0x12, target at page + 0x14
  code[1] = 0x12;
  for (unsigned i = 2; i < 20; ++i) code[i] = 0x90;
  write_return_code((u8 *)page + 20, value); // mov eax, imm32; ret
}

// The first execution of a newly populated mapping can require a forced
// one-instruction retry. Revisit the *unchanged* bytes in a fresh RX epoch
// before fork or modification, without bypassing the dispatcher's policy.
static void revisit_original(void *page) {
  protect_jump_page(page, PROT_READ, 52);
  protect_jump_page(page, PROT_READ | PROT_EXEC, 53);
  u32 value = run_page(page);
  if (value != 0x51515151u) emit_failure(54, value);
}

static void child_jump_probe(void) {
  void *page = map_jump_page(jump_b, 43);
  write_jump_code(page, 0x51515151u);
  protect_jump_page(page, PROT_READ | PROT_EXEC, 44);
  u32 value = run_page(page);
  if (value != 0x51515151u) emit_failure(45, value);
  revisit_original(page);
  protect_jump_page(page, PROT_READ | PROT_WRITE, 46);
  write_jump_code(page, 0x62626262u);
  protect_jump_page(page, PROT_READ | PROT_EXEC, 47);
  value = run_page(page);
  if (value != 0x62626262u) emit_failure(48, value);
  long result = syscall6(SYS_munmap, (long)page, PAGE_SIZE, 0, 0, 0, 0);
  if (result < 0) emit_failure(49, (u64)result);
}

static int child_update_and_run(void *page) {
  if (syscall6(SYS_mprotect, (long)page, PAGE_SIZE,
               PROT_READ | PROT_WRITE, 0, 0, 0) < 0)
    return 31;
  write_return_code(page, 0x33333333u);
  if (syscall6(SYS_mprotect, (long)page, PAGE_SIZE,
               PROT_READ | PROT_EXEC, 0, 0, 0) < 0)
    return 32;
  return run_page(page) == 0x33333333u ? 0 : 33;
}

static __attribute__((noreturn)) void start(void) {
  long mapped = syscall6(SYS_mmap, 0, PAGE_SIZE,
                         PROT_READ | PROT_WRITE,
                         MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (mapped < 0) emit_failure(1, (u64)mapped);
  void *page = (void *)mapped;

  write_return_code(page, 0x11111111u);
  long result = syscall6(SYS_mprotect, mapped, PAGE_SIZE,
                         PROT_READ | PROT_EXEC, 0, 0, 0);
  if (result < 0) emit_failure(2, (u64)result);
  u32 first_value = run_page(page);
  if (first_value != 0x11111111u) emit_failure(3, first_value);

  result = syscall6(SYS_mprotect, mapped, PAGE_SIZE,
                    PROT_READ | PROT_WRITE, 0, 0, 0);
  if (result < 0) emit_failure(4, (u64)result);
  write_return_code(page, 0x22222222u);
  result = syscall6(SYS_mprotect, mapped, PAGE_SIZE,
                    PROT_READ | PROT_EXEC, 0, 0, 0);
  if (result < 0) emit_failure(5, (u64)result);
  u32 second_value = run_page(page);
  if (second_value != 0x22222222u) emit_failure(6, second_value);

  // Execute the first copy before fork; the child will execute identical
  // bytes at jump_b and then modify only its own second mapping.
  void *probe_a = map_jump_page(jump_a, 40);
  write_jump_code(probe_a, 0x51515151u);
  protect_jump_page(probe_a, PROT_READ | PROT_EXEC, 41);
  u32 probe_value = run_page(probe_a);
  if (probe_value != 0x51515151u) emit_failure(42, probe_value);
  revisit_original(probe_a);

  long child = syscall6(SYS_fork, 0, 0, 0, 0, 0, 0);
  if (child < 0) emit_failure(7, (u64)child);
  if (child == 0) {
    child_jump_probe();
    exit_now(child_update_and_run(page));
  }

  int status = 0;
  result = syscall6(SYS_wait4, child, (long)&status, 0, 0, 0, 0);
  if (result != child) emit_failure(8, (u64)result);
  if (status != 0) emit_failure(9, (u64)(unsigned int)status);
  probe_value = run_page(probe_a);
  if (probe_value != 0x51515151u) emit_failure(50, probe_value);
  result = syscall6(SYS_munmap, (long)probe_a, PAGE_SIZE, 0, 0, 0, 0);
  if (result < 0) emit_failure(51, (u64)result);
  u32 parent_value = run_page(page);
  if (parent_value != 0x22222222u) emit_failure(10, parent_value);

  result = syscall6(SYS_munmap, mapped, PAGE_SIZE, 0, 0, 0, 0);
  if (result < 0) emit_failure(11, (u64)result);
  long remapped = syscall6(SYS_mmap, mapped, PAGE_SIZE,
                           PROT_READ | PROT_WRITE,
                           MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
  if (remapped != mapped) emit_failure(12, (u64)remapped);
  write_return_code((void *)remapped, 0x44444444u);
  result = syscall6(SYS_mprotect, remapped, PAGE_SIZE,
                    PROT_READ | PROT_EXEC, 0, 0, 0);
  if (result < 0) emit_failure(13, (u64)result);
  u32 remap_value = run_page((void *)remapped);
  if (remap_value != 0x44444444u) emit_failure(14, remap_value);

  static const char success[] =
      "CIR_REMAP_OK first=11111111 second=22222222 child=33333333 "
      "parent=22222222 remap=44444444\n";
  (void)syscall6(SYS_write, 1, (long)success, sizeof(success) - 1, 0, 0, 0);
  exit_now(0);
}

__attribute__((noreturn, used, section(".text.start"))) void _start(void) {
  start();
}
