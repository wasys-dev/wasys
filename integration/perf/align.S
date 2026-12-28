# SPDX-License-Identifier: MIT
# Standalone Linux x86-64 SSE alignment and wait4 probe.

.equ SYS_write, 1
.equ SYS_fork, 57
.equ SYS_wait4, 61
.equ SYS_exit, 60
.equ SYS_prctl, 157
.equ PR_SET_DUMPABLE, 4

.text
.global _start
.type _start,@function
_start:
  # Suppress core files even if the invoking shell left RLIMIT_CORE enabled.
  movl $SYS_prctl, %eax
  movl $PR_SET_DUMPABLE, %edi
  xorl %esi, %esi
  xorl %edx, %edx
  xorl %r10d, %r10d
  xorl %r8d, %r8d
  syscall
  testq %rax, %rax
  jnz .Lfail_prctl

  # MOVAPS with a naturally aligned source; verify all 16 bytes.
  movaps .Ldata(%rip), %xmm0
  movdqu %xmm0, .Lgot(%rip)
  leaq .Ldata(%rip), %rsi
  leaq .Lgot(%rip), %rdi
  call .Lcompare16
  testl %eax, %eax
  jnz .Lfail_aligned_aps

  # MOVDQA with the same aligned source; verify all 16 bytes.
  movdqa .Ldata(%rip), %xmm0
  movdqu %xmm0, .Lgot(%rip)
  leaq .Ldata(%rip), %rsi
  leaq .Lgot(%rip), %rdi
  call .Lcompare16
  testl %eax, %eax
  jnz .Lfail_aligned_dqa

  # MOVDQU accepts a one-byte-misaligned source and must match exactly.
  leaq .Ldata+1(%rip), %rdi
  movdqu (%rdi), %xmm0
  movdqu %xmm0, .Lgot(%rip)
  leaq .Ldata+1(%rip), %rsi
  leaq .Lgot(%rip), %rdi
  call .Lcompare16
  testl %eax, %eax
  jnz .Lfail_unaligned_dqu

  # Each aligned-only instruction runs in a different child. The parent
  # requires wait4 status 0x000b (SIGSEGV, with no core-dump bit).
  leaq .Lfault_movaps(%rip), %rdi
  call .Lrun_fault_probe
  testl %eax, %eax
  jnz .Lexit_fail

  leaq .Lfault_movdqa(%rip), %rdi
  call .Lrun_fault_probe
  testl %eax, %eax
  jnz .Lexit_fail

  leaq .Lmsg_ok(%rip), %rsi
  movl $.Lmsg_ok_len, %edx
  call .Lwrite_stdout
  xorl %edi, %edi
  jmp .Lexit

.Lrun_fault_probe:
  pushq %r12
  pushq %r13
  movq %rdi, %r12
  movl $SYS_fork, %eax
  syscall
  testq %rax, %rax
  jz .Lfault_child
  cmpq $-4095, %rax
  jae .Lfork_failed

  movq %rax, %r13
  movl $0, .Lwait_status(%rip)
  movl $SYS_wait4, %eax
  movq %r13, %rdi
  leaq .Lwait_status(%rip), %rsi
  xorl %edx, %edx
  xorl %r10d, %r10d
  syscall
  cmpq %r13, %rax
  jne .Lwait_failed
  cmpl $11, .Lwait_status(%rip)
  jne .Lwait_status_failed
  xorl %eax, %eax
  popq %r13
  popq %r12
  ret

.Lfault_child:
  leaq .Ldata+1(%rip), %rdi
  call *%r12
  # Returning means the alignment check did not fault.
  movl $SYS_exit, %eax
  movl $42, %edi
  syscall
  ud2

.Lfork_failed:
  leaq .Lmsg_fork_failed(%rip), %rsi
  movl $.Lmsg_fork_failed_len, %edx
  jmp .Lprobe_failed
.Lwait_failed:
  leaq .Lmsg_wait_failed(%rip), %rsi
  movl $.Lmsg_wait_failed_len, %edx
  jmp .Lprobe_failed
.Lwait_status_failed:
  # Include the raw wait status so signal/core-bit differences are visible.
  leaq .Lfault_movaps(%rip), %rax
  cmpq %rax, %r12
  jne .Lwait_dqa_message
  leaq .Lmsg_aps_status(%rip), %rsi
  movl $.Lmsg_aps_status_len, %edx
  jmp .Lprint_wait_status
.Lwait_dqa_message:
  leaq .Lmsg_dqa_status(%rip), %rsi
  movl $.Lmsg_dqa_status_len, %edx
.Lprint_wait_status:
  call .Lwrite_stdout
  movl .Lwait_status(%rip), %eax
  call .Lwrite_hex16
  leaq .Lnewline(%rip), %rsi
  movl $1, %edx
  call .Lwrite_stdout
  jmp .Lprobe_failed_return
.Lprobe_failed:
  call .Lwrite_stdout
.Lprobe_failed_return:
  movl $1, %eax
  popq %r13
  popq %r12
  ret

.Lfault_movaps:
  movaps (%rdi), %xmm0
  ret
.Lfault_movdqa:
  movdqa (%rdi), %xmm0
  ret

.Lcompare16:
  movl $16, %ecx
.Lcompare_loop:
  movb (%rsi), %al
  cmpb (%rdi), %al
  jne .Lcompare_bad
  incq %rsi
  incq %rdi
  loop .Lcompare_loop
  xorl %eax, %eax
  ret
.Lcompare_bad:
  movl $1, %eax
  ret

.Lwrite_hex16:
  leaq .Lhexbuf(%rip), %r9
  movl $3, %ecx
.Lhex_loop:
  movl %eax, %r8d
  andl $0xf, %r8d
  movzbl .Lhex_digits(%r8), %r8d
  movb %r8b, (%r9,%rcx)
  shrl $4, %eax
  loop .Lhex_loop
  leaq .Lhexbuf(%rip), %rsi
  movl $4, %edx
  jmp .Lwrite_stdout

.Lwrite_stdout:
  movl $SYS_write, %eax
  movl $1, %edi
  syscall
  ret

.Lfail_prctl:
  leaq .Lmsg_prctl(%rip), %rsi
  movl $.Lmsg_prctl_len, %edx
  jmp .Lfail
.Lfail_aligned_aps:
  leaq .Lmsg_aligned_aps(%rip), %rsi
  movl $.Lmsg_aligned_aps_len, %edx
  jmp .Lfail
.Lfail_aligned_dqa:
  leaq .Lmsg_aligned_dqa(%rip), %rsi
  movl $.Lmsg_aligned_dqa_len, %edx
  jmp .Lfail
.Lfail_unaligned_dqu:
  leaq .Lmsg_unaligned_dqu(%rip), %rsi
  movl $.Lmsg_unaligned_dqu_len, %edx
.Lfail:
  call .Lwrite_stdout
.Lexit_fail:
  movl $1, %edi
.Lexit:
  movl $SYS_exit, %eax
  syscall
  ud2
.size _start, .-_start

.section .rodata
.balign 16
.Ldata:
  .byte 0x10,0x21,0x32,0x43,0x54,0x65,0x76,0x87
  .byte 0x98,0xa9,0xba,0xcb,0xdc,0xed,0xfe,0x0f
  .byte 0x1f,0x2e,0x3d,0x4c,0x5b,0x6a,0x79,0x88
  .byte 0x97,0xa6,0xb5,0xc4,0xd3,0xe2,0xf1,0x00
.Lmsg_ok: .ascii "CIR_ALIGN_OK\n"
.set .Lmsg_ok_len, .-.Lmsg_ok
.Lmsg_prctl: .ascii "CIR_ALIGN_FAIL PR_SET_DUMPABLE\n"
.set .Lmsg_prctl_len, .-.Lmsg_prctl
.Lmsg_aligned_aps: .ascii "CIR_ALIGN_FAIL MOVAPS_ALIGNED_DATA\n"
.set .Lmsg_aligned_aps_len, .-.Lmsg_aligned_aps
.Lmsg_aligned_dqa: .ascii "CIR_ALIGN_FAIL MOVDQA_ALIGNED_DATA\n"
.set .Lmsg_aligned_dqa_len, .-.Lmsg_aligned_dqa
.Lmsg_unaligned_dqu: .ascii "CIR_ALIGN_FAIL MOVDQU_UNALIGNED_DATA\n"
.set .Lmsg_unaligned_dqu_len, .-.Lmsg_unaligned_dqu
.Lmsg_fork_failed: .ascii "CIR_ALIGN_FAIL FORK\n"
.set .Lmsg_fork_failed_len, .-.Lmsg_fork_failed
.Lmsg_wait_failed: .ascii "CIR_ALIGN_FAIL WAIT4\n"
.set .Lmsg_wait_failed_len, .-.Lmsg_wait_failed
.Lmsg_aps_status: .ascii "CIR_ALIGN_FAIL MOVAPS_WAIT=0x"
.set .Lmsg_aps_status_len, .-.Lmsg_aps_status
.Lmsg_dqa_status: .ascii "CIR_ALIGN_FAIL MOVDQA_WAIT=0x"
.set .Lmsg_dqa_status_len, .-.Lmsg_dqa_status
.Lnewline: .ascii "\n"
.Lhex_digits: .ascii "0123456789abcdef"

.bss
.balign 16
.Lgot: .zero 16
.balign 2
.Lwait_status: .zero 4
.Lhexbuf: .zero 4

.section .note.GNU-stack,"",@progbits
