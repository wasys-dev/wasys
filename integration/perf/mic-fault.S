# SPDX-License-Identifier: MIT
# Expected: MIC_ARMED followed by SIGSEGV. Run under a harness that
# checks both the marker and the signal. The target is first warmed RX,
# then made inaccessible before the same indirect jump is taken.
.text
.global _start
_start:
  # Disable core dumps for this intentionally faulting probe.
  mov $160, %eax
  mov $4, %edi
  lea .Lzero_limit(%rip), %rsi
  syscall
  test %rax, %rax
  jne .Lfail

  xor %edi, %edi
  mov $4096, %esi
  mov $3, %edx
  mov $0x22, %r10d
  mov $-1, %r8
  xor %r9d, %r9d
  mov $9, %eax
  syscall
  cmp $-4095, %rax
  jae .Lfail
  mov %rax, %r15
  movb $0xb8, 0(%r15)
  movl $42, 1(%r15)
  movb $0xc3, 5(%r15)
  mov %r15, %rdi
  mov $4096, %esi
  mov $5, %edx
  mov $10, %eax
  syscall
  test %rax, %rax
  jne .Lfail

  mov $512, %r12d
.Lwarm:
  mov %r15, %r8
  call .Ljump
  cmp $42, %eax
  jne .Lfail
  dec %r12d
  jne .Lwarm

  mov %r15, %rdi
  mov $4096, %esi
  xor %edx, %edx
  mov $10, %eax
  syscall
  test %rax, %rax
  jne .Lfail
  mov $1, %eax
  mov $1, %edi
  lea .Larmed(%rip), %rsi
  mov $10, %edx
  syscall
  cmp $10, %rax
  jne .Lfail
  mov %r15, %r8
  call .Ljump
  # Reaching this point means the old executable target was reused.
.Lfail:
  mov $60, %eax
  mov $1, %edi
  syscall
.Ljump:
  jmp *%r8

.section .rodata
.Lzero_limit:
  .quad 0, 0
.Larmed:
  .ascii "MIC_ARMED\n"

.section .note.GNU-stack,"",@progbits
