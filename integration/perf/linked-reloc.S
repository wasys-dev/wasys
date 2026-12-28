# SPDX-License-Identifier: MIT
# Linux x86-64, static ET_EXEC. A and B have the same 80 register moves
# and same relative branch at page offset 0x200. The branch targets a
# different immediate in the prefix of each RX page. The guest verifies
# the returned value and all live registers after each call.
.text
.globl _start
.type _start,@function
_start:
  cmpq $2, (%rsp)
  jne .Lfail
  mov 16(%rsp), %rsi
  cmpb $0, 1(%rsi)
  jne .Lfail
  cmpb $'A', (%rsi)
  je .Lselect_a
  cmpb $'B', (%rsi)
  jne .Lfail
  lea linked_entry_b(%rip), %r12
  mov $0x42b2, %r13d
  mov $1, %ebx
  jmp .Lrun
.Lselect_a:
  lea linked_entry_a(%rip), %r12
  mov $0x41a1, %r13d
  xor %ebx, %ebx
.Lrun:
  mov $32, %r15d
.Lagain:
  mov $0x1111, %r8d
  mov $0x2222, %r9d
  mov $0x3333, %r10d
  mov $0x4444, %r11d
  mov $0x5555, %r14d
  call *%r12
  cmp %r13d, %eax
  jne .Lfail
  cmp $0x1111, %r8
  jne .Lfail
  cmp $0x2222, %r9
  jne .Lfail
  cmp $0x3333, %r10
  jne .Lfail
  cmp $0x4444, %r11
  jne .Lfail
  cmp $0x4444, %r14
  jne .Lfail
  dec %r15d
  jne .Lagain
  test %ebx, %ebx
  jne .Lprint_b
  lea .Lmsg_a(%rip), %rsi
  mov $(.Lmsg_a_end - .Lmsg_a), %edx
  jmp .Lwrite
.Lprint_b:
  lea .Lmsg_b(%rip), %rsi
  mov $(.Lmsg_b_end - .Lmsg_b), %edx
.Lwrite:
  mov $1, %eax
  mov $1, %edi
  syscall
  cmp $15, %rax
  jne .Lfail
  xor %edi, %edi
  jmp .Lexit
.Lfail:
  mov $1, %edi
.Lexit:
  mov $60, %eax
  syscall
.size _start, .-_start

# The target lives before the entry, so entry-to-page-end bytes match
# exactly. The target's distinct result detects a stale absolute exit.
.macro linked_page suffix, result
.p2align 12, 0x90
.globl linked_page_\suffix
linked_page_\suffix:
  .fill 0x1f0, 1, 0x90
.globl linked_target_\suffix
linked_target_\suffix:
.Ltarget_\suffix:
  mov $\result, %eax
  ret
  .fill 0x200 - (. - linked_page_\suffix), 1, 0x90
.globl linked_entry_\suffix
linked_entry_\suffix:
  .rept 16
    mov %r8, %r14
    mov %r9, %r8
    mov %r10, %r9
    mov %r11, %r10
    mov %r14, %r11
  .endr
  jmp .Ltarget_\suffix
.globl linked_end_\suffix
linked_end_\suffix:
  .fill 4096 - (. - linked_page_\suffix), 1, 0x90
.endm

linked_page a, 0x41a1
linked_page b, 0x42b2

.section .rodata
.Lmsg_a:
  .ascii "LINKED_PC_A_OK\n"
.Lmsg_a_end:
.Lmsg_b:
  .ascii "LINKED_PC_B_OK\n"
.Lmsg_b_end:
.section .note.GNU-stack,"",@progbits
