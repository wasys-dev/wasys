# SPDX-License-Identifier: MIT
# Fixed-address, read-only code. Thirteen continuations share one callee.
# The last call changes its stack return address to a non-continuation.
.section .callprobe,"ax",@progbits
.global _start
_start:
  xor %r12d, %r12d
  xor %r13d, %r13d
.Lround:
  xor %eax, %eax
  test %rsp, %rsp
  jz .Lleaf
.macro site n
  call .Lleaf
  .global return_site_\n
return_site_\n:
.endm
  site 0
  site 1
  site 2
  site 3
  site 4
  site 5
  site 6
  site 7
  site 8
  site 9
  site 10
  site 11
  cmp $12, %eax
  jne .Lfail
  inc %r13d
  cmp $10000, %r13d
  jne .Lround
  xor %eax, %eax
  mov $1, %r12d
  site 12
  jmp .Lfail
.Lland:
  cmp $1, %eax
  jne .Lfail
  mov $1, %eax
  mov $1, %edi
  lea .Lmessage(%rip), %rsi
  mov $15, %edx
  syscall
  xor %edi, %edi
  mov $60, %eax
  syscall
.Lleaf:
  inc %eax
  test %r12d, %r12d
  jz .Lret
  lea .Lland(%rip), %rdx
  mov %rdx, (%rsp)
.Lret:
  ret
.Lfail:
  mov $1, %edi
  mov $60, %eax
  syscall
.section .rodata
.Lmessage:
  .ascii "CALL_RETURN_OK\n"
.section .note.GNU-stack,"",@progbits
