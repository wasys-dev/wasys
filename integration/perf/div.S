# SPDX-License-Identifier: MIT
# Minimal freestanding Linux x86-64 DIV and wait4/SIGFPE probe.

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
  # Suppress core files; the documented runner also uses ulimit -c 0.
  movl $SYS_prctl, %eax
  movl $PR_SET_DUMPABLE, %edi
  xorl %esi, %esi
  xorl %edx, %edx
  xorl %r10d, %r10d
  xorl %r8d, %r8d
  syscall
  testq %rax, %rax
  jnz .Lfail_prctl

  # DIV r/m32 uses EDX:EAX and zero-extends its EAX/EDX outputs.
  # Dividend 0x00000002_00000011 / 3 = 0xaaaaaab0 remainder 1.
  # Poison the ignored high halves first, then verify they were cleared.
  movl $17, %eax
  movl $2, %edx
  movabsq $0xdeadbeef00000000, %r10
  orq %r10, %rax
  movabsq $0xcafebabe00000000, %r10
  orq %r10, %rdx
  movl $3, %ecx
  divl %ecx
  movabsq $0x00000000aaaaaab0, %r11
  cmpq %r11, %rax
  jne .Lfail_div32_result
  cmpq $1, %rdx
  jne .Lfail_div32_result

  # DIV r/m64 uses RDX:RAX. 2^64 / 3 = 0x5555...5555 remainder 1.
  xorl %eax, %eax
  movl $1, %edx
  movl $3, %ecx
  divq %rcx
  movabsq $0x5555555555555555, %r11
  cmpq %r11, %rax
  jne .Lfail_div64_result
  cmpq $1, %rdx
  jne .Lfail_div64_result

  # Each #DE case runs in an independent child with the default signal path.
  leaq .Lfault_div32_zero(%rip), %rdi
  call .Lrun_expect_sigfpe
  testl %eax, %eax
  jnz .Lexit_fail

  leaq .Lfault_div32_overflow(%rip), %rdi
  call .Lrun_expect_sigfpe
  testl %eax, %eax
  jnz .Lexit_fail

  leaq .Lfault_div64_zero(%rip), %rdi
  call .Lrun_expect_sigfpe
  testl %eax, %eax
  jnz .Lexit_fail

  leaq .Lfault_div64_overflow(%rip), %rdi
  call .Lrun_expect_sigfpe
  testl %eax, %eax
  jnz .Lexit_fail

  leaq .Lmsg_ok(%rip), %rsi
  movl $.Lmsg_ok_len, %edx
  call .Lwrite_stdout
  xorl %edi, %edi
  jmp .Lexit

.Lrun_expect_sigfpe:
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
  # Raw status 0x0008 is SIGFPE with the core-dump bit clear.
  cmpl $8, .Lwait_status(%rip)
  jne .Lwait_status_failed
  xorl %eax, %eax
  popq %r13
  popq %r12
  ret

.Lfault_child:
  call *%r12
  # Returning means the expected divide exception did not occur.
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
  leaq .Lfault_div32_zero(%rip), %rax
  cmpq %rax, %r12
  je .Lwait_msg_div32_zero
  leaq .Lfault_div32_overflow(%rip), %rax
  cmpq %rax, %r12
  je .Lwait_msg_div32_overflow
  leaq .Lfault_div64_zero(%rip), %rax
  cmpq %rax, %r12
  je .Lwait_msg_div64_zero
  leaq .Lmsg_div64_overflow_status(%rip), %rsi
  movl $.Lmsg_div64_overflow_status_len, %edx
  jmp .Lprint_wait_status
.Lwait_msg_div32_zero:
  leaq .Lmsg_div32_zero_status(%rip), %rsi
  movl $.Lmsg_div32_zero_status_len, %edx
  jmp .Lprint_wait_status
.Lwait_msg_div32_overflow:
  leaq .Lmsg_div32_overflow_status(%rip), %rsi
  movl $.Lmsg_div32_overflow_status_len, %edx
  jmp .Lprint_wait_status
.Lwait_msg_div64_zero:
  leaq .Lmsg_div64_zero_status(%rip), %rsi
  movl $.Lmsg_div64_zero_status_len, %edx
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

.Lfault_div32_zero:
  movl $7, %eax
  xorl %edx, %edx
  xorl %ecx, %ecx
  divl %ecx
  ret
.Lfault_div32_overflow:
  xorl %eax, %eax
  movl $3, %edx
  movl $3, %ecx
  divl %ecx
  ret
.Lfault_div64_zero:
  movq $7, %rax
  xorl %edx, %edx
  xorl %ecx, %ecx
  divq %rcx
  ret
.Lfault_div64_overflow:
  xorl %eax, %eax
  movl $1, %edx
  movl $1, %ecx
  divq %rcx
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
.Lfail_div32_result:
  leaq .Lmsg_div32_result(%rip), %rsi
  movl $.Lmsg_div32_result_len, %edx
  jmp .Lfail
.Lfail_div64_result:
  leaq .Lmsg_div64_result(%rip), %rsi
  movl $.Lmsg_div64_result_len, %edx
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
.Lmsg_ok: .ascii "CIR_DIV_OK\n"
.set .Lmsg_ok_len, .-.Lmsg_ok
.Lmsg_prctl: .ascii "CIR_DIV_FAIL PR_SET_DUMPABLE\n"
.set .Lmsg_prctl_len, .-.Lmsg_prctl
.Lmsg_div32_result: .ascii "CIR_DIV_FAIL DIV32_RESULT\n"
.set .Lmsg_div32_result_len, .-.Lmsg_div32_result
.Lmsg_div64_result: .ascii "CIR_DIV_FAIL DIV64_RESULT\n"
.set .Lmsg_div64_result_len, .-.Lmsg_div64_result
.Lmsg_fork_failed: .ascii "CIR_DIV_FAIL FORK\n"
.set .Lmsg_fork_failed_len, .-.Lmsg_fork_failed
.Lmsg_wait_failed: .ascii "CIR_DIV_FAIL WAIT4\n"
.set .Lmsg_wait_failed_len, .-.Lmsg_wait_failed
.Lmsg_div32_zero_status: .ascii "CIR_DIV_FAIL DIV32_ZERO_WAIT=0x"
.set .Lmsg_div32_zero_status_len, .-.Lmsg_div32_zero_status
.Lmsg_div32_overflow_status: .ascii "CIR_DIV_FAIL DIV32_OVERFLOW_WAIT=0x"
.set .Lmsg_div32_overflow_status_len, .-.Lmsg_div32_overflow_status
.Lmsg_div64_zero_status: .ascii "CIR_DIV_FAIL DIV64_ZERO_WAIT=0x"
.set .Lmsg_div64_zero_status_len, .-.Lmsg_div64_zero_status
.Lmsg_div64_overflow_status: .ascii "CIR_DIV_FAIL DIV64_OVERFLOW_WAIT=0x"
.set .Lmsg_div64_overflow_status_len, .-.Lmsg_div64_overflow_status
.Lnewline: .ascii "\n"
.Lhex_digits: .ascii "0123456789abcdef"

.bss
.balign 4
.Lwait_status: .zero 4
.Lhexbuf: .zero 4

.section .note.GNU-stack,"",@progbits
