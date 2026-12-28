# SPDX-License-Identifier: MIT
# Linux x86-64: the same indirect jump visits 1, 2, 3 and 4 targets
# on distinct pages. Also exercise indirect calls/returns, live flags and
# registers, and retranslation of a warmed target after a code change.
# Build: cc -nostdlib -static -Wl,--build-id=none -o probe this-file.S
.text
.global _start
_start:
  lea .Ltargets(%rip), %r15
  mov $1, %r14d
.Lcase:
  xor %eax, %eax
  xor %ebx, %ebx
  mov $360, %r12d
.Lloop:
  mov (%r15,%rbx,8), %r8
  call .Ljump
  inc %ebx
  cmp %r14d, %ebx
  jne .Lnext
  xor %ebx, %ebx
.Lnext:
  dec %r12d
  jne .Lloop
  # 360 * (number of targets + 1) / 2
  mov %r14d, %ecx
  inc %ecx
  imul $180, %ecx, %ecx
  cmp %ecx, %eax
  jne .Lfail
  inc %r14d
  cmp $5, %r14d
  jne .Lcase

  # An indirect call followed by a return uses its own path.
  xor %eax, %eax
  xor %ebx, %ebx
  mov $360, %r12d
.Lcall_loop:
  mov (%r15,%rbx,8), %r8
  call .Lindirect_call
  xor $1, %ebx
  dec %r12d
  jne .Lcall_loop
  cmp $540, %eax
  jne .Lfail

  # CF, GPRs and stack must survive a tail jump into a returning target.
  movabs $0x123456789abcdef0, %r10
  movabs $0x76543210fedcba98, %r11
  mov %rsp, %r13
  xor %eax, %eax
  mov $100, %r12d
  lea .Lflag_target(%rip), %r8
.Lflag_loop:
  stc
  call .Ljump
  dec %r12d
  jne .Lflag_loop
  cmp $100, %eax
  jne .Lfail
  movabs $0x123456789abcdef0, %rcx
  cmp %rcx, %r10
  jne .Lfail
  movabs $0x76543210fedcba98, %rcx
  cmp %rcx, %r11
  jne .Lfail
  cmp %rsp, %r13
  jne .Lfail

  # Allocate code, warm both jump targets, then change their immediates.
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
  movl $17, 1(%r15)
  movb $0xc3, 5(%r15)
  movb $0xb8, 16(%r15)
  movl $33, 17(%r15)
  movb $0xc3, 21(%r15)
  mov %r15, %rdi
  mov $4096, %esi
  mov $5, %edx
  mov $10, %eax
  syscall
  test %rax, %rax
  jne .Lfail
  call .Lrun_generated
  cmp $12800, %r14d
  jne .Lfail

  mov %r15, %rdi
  mov $4096, %esi
  mov $3, %edx
  mov $10, %eax
  syscall
  test %rax, %rax
  jne .Lfail
  movl $49, 1(%r15)
  movl $65, 17(%r15)
  mov %r15, %rdi
  mov $4096, %esi
  mov $5, %edx
  mov $10, %eax
  syscall
  test %rax, %rax
  jne .Lfail
  call .Lrun_generated
  cmp $29184, %r14d
  jne .Lfail
  mov %r15, %rdi
  mov $4096, %esi
  mov $11, %eax
  syscall
  test %rax, %rax
  jne .Lfail
  mov $1, %eax
  mov $1, %edi
  lea .Lpass(%rip), %rsi
  mov $8, %edx
  syscall
  mov $60, %eax
  xor %edi, %edi
  syscall

.Lrun_generated:
  mov %r15, %r8
  lea 16(%r15), %r9
  xor %r14d, %r14d
  mov $512, %r12d
.Lgenerated_loop:
  call .Ljump
  add %eax, %r14d
  xchg %r8, %r9
  dec %r12d
  jne .Lgenerated_loop
  ret

.Ljump:
  jmp *%r8
.Lindirect_call:
  call *%r8
  ret
.Lflag_target:
  adc $0, %eax
  ret
.Lfail:
  mov $60, %eax
  mov $1, %edi
  syscall

.section .rodata
.Lpass:
  .ascii "MIC_OK!\n"
.Ltargets:
  .quad .Lt0, .Lt1, .Lt2, .Lt3

.text
.p2align 12
.Lt0:
  add $1, %eax
  ret
.p2align 12
.Lt1:
  add $2, %eax
  ret
.p2align 12
.Lt2:
  add $3, %eax
  ret
.p2align 12
.Lt3:
  add $4, %eax
  ret

.section .note.GNU-stack,"",@progbits
