# SPDX-License-Identifier: MIT
# Freestanding x86-64 Linux SSE2 timing/checksum probe. This is ordinary
# machine code for native Linux; it does not test or claim CIR execution.
.section .text
.global _start
.type _start,@function
_start:
  movl $8, %edi
  leaq low_prefix(%rip), %rsi
  movl $LOW_PREFIX_LEN, %edx
  call run_case
  testl %eax, %eax
  jne fail

  movl $200001, %edi
  leaq steady_prefix(%rip), %rsi
  movl $STEADY_PREFIX_LEN, %edx
  call run_case
  testl %eax, %eax
  jne fail

  movl $60, %eax
  xorl %edi, %edi
  syscall

.type run_case,@function
run_case:
  movl %edi, %r12d
  movq %rsi, %r13
  movl %edx, %r14d

  movdqa initial_words(%rip), %xmm0
  movdqa add_words_a(%rip), %xmm1
  movdqa add_words_b(%rip), %xmm2
  movdqa add_words_c(%rip), %xmm3
  movdqa toggle_words(%rip), %xmm4
  pxor %xmm7, %xmm7
  leaq simd_kernel(%rip), %r11
  cmpl $8, %r12d
  je .Lkernel_selected
  leaq simd_kernel_steady(%rip), %r11
.Lkernel_selected:

  lfence
  rdtsc
  shlq $32, %rdx
  orq %rdx, %rax
  movq %rax, start_tsc(%rip)
  movl %r12d, %edi
  call *%r11
  lfence
  rdtsc
  shlq $32, %rdx
  orq %rdx, %rax
  subq start_tsc(%rip), %rax
  movq %rax, measured_cycles(%rip)
  movdqu %xmm0, simd_result(%rip)

  movl %r12d, %edi
  call scalar_reference

  xorl %ecx, %ecx
  xorq %r15, %r15
.Lcompare_lanes:
  movzwl simd_result(,%rcx,2), %eax
  cmpw ref_state(,%rcx,2), %ax
  jne .Lcase_failed
  addq %rax, %r15
  incl %ecx
  cmpl $8, %ecx
  jne .Lcompare_lanes
  movq %r15, measured_checksum(%rip)

  movq %r13, %rsi
  movl %r14d, %edx
  call write_buffer
  movq measured_cycles(%rip), %rax
  call write_hex64
  leaq checksum_separator(%rip), %rsi
  movl $CHECKSUM_SEPARATOR_LEN, %edx
  call write_buffer
  movq measured_checksum(%rip), %rax
  call write_hex64
  leaq pass_suffix(%rip), %rsi
  movl $PASS_SUFFIX_LEN, %edx
  call write_buffer
  xorl %eax, %eax
  ret
.Lcase_failed:
  movl $1, %eax
  ret

.section .cirprobe,"ax",@progbits
.p2align 4
.globl simd_kernel
.type simd_kernel,@function
simd_kernel:
  # Keep the measured entry block well below the CIR3 guest/record limits.
  # Only its first iteration is in the distinctive executable range.
  paddw %xmm1, %xmm0
  psllw $3, %xmm0
  psrlw $2, %xmm0
  paddw %xmm2, %xmm0
  packuswb %xmm0, %xmm0
  punpcklbw %xmm7, %xmm0
  psllw $1, %xmm0
  paddw %xmm3, %xmm0
  pxor %xmm4, %xmm3
  jmp simd_kernel_remaining
.size simd_kernel, .-simd_kernel

.section .text
.type simd_kernel_remaining,@function
simd_kernel_remaining:
  decl %edi
.size simd_kernel_remaining, .-simd_kernel_remaining

.type simd_kernel_steady,@function
simd_kernel_steady:
  movl %edi, %ecx
.Lsimd_steady_loop:
  paddw %xmm1, %xmm0
  psllw $3, %xmm0
  psrlw $2, %xmm0
  paddw %xmm2, %xmm0
  packuswb %xmm0, %xmm0
  punpcklbw %xmm7, %xmm0
  psllw $1, %xmm0
  paddw %xmm3, %xmm0
  pxor %xmm4, %xmm3
  decl %ecx
  jnz .Lsimd_steady_loop
  ret
.size simd_kernel_steady, .-simd_kernel_steady

.type scalar_reference,@function
scalar_reference:
  movl %edi, %r8d
  leaq initial_words(%rip), %rsi
  leaq ref_state(%rip), %rdi
  movl $8, %ecx
  rep movsw
  leaq add_words_a(%rip), %r9
  leaq add_words_b(%rip), %r10
  leaq add_words_c(%rip), %r11
  leaq add_words_c_alt(%rip), %rsi
  xorl %ebp, %ebp
.Lscalar_iteration:
  xorl %ebx, %ebx
.Lscalar_lane:
  movzwl ref_state(,%rbx,2), %eax
  movzwl (%r9,%rbx,2), %edx
  addl %edx, %eax
  andl $0xffff, %eax
  shll $3, %eax
  andl $0xffff, %eax
  shrl $2, %eax
  movzwl (%r10,%rbx,2), %edx
  addl %edx, %eax
  andl $0xffff, %eax
  cmpl $255, %eax
  jbe .Lscalar_packed
  movl $255, %eax
.Lscalar_packed:
  shll $1, %eax
  andl $0xffff, %eax
  testl %ebp, %ebp
  jnz .Lscalar_alt_add
  movzwl (%r11,%rbx,2), %edx
  jmp .Lscalar_add_ready
.Lscalar_alt_add:
  movzwl (%rsi,%rbx,2), %edx
.Lscalar_add_ready:
  addl %edx, %eax
  andl $0xffff, %eax
  movw %ax, ref_state(,%rbx,2)
  incq %rbx
  cmpq $8, %rbx
  jne .Lscalar_lane
  xorl $1, %ebp
  decl %r8d
  jnz .Lscalar_iteration
  ret

.type write_buffer,@function
write_buffer:
  movl $1, %eax
  movl $1, %edi
  syscall
  ret

.type write_hex64,@function
write_hex64:
  movq %rax, %r8
  movl $16, %r9d
.Lhex_digit:
  decl %r9d
  movq %r8, %rdx
  andl $15, %edx
  cmpl $9, %edx
  jbe .Lhex_numeric
  addb $87, %dl
  jmp .Lhex_store
.Lhex_numeric:
  addb $48, %dl
.Lhex_store:
  movb %dl, hex_buffer(,%r9,1)
  shrq $4, %r8
  testl %r9d, %r9d
  jne .Lhex_digit
  leaq hex_buffer(%rip), %rsi
  movl $16, %edx
  movl $1, %eax
  movl $1, %edi
  syscall
  ret

fail:
  movl $1, %eax
  movl $1, %edi
  leaq fail_text(%rip), %rsi
  movl $FAIL_TEXT_LEN, %edx
  syscall
  movl $60, %eax
  movl $1, %edi
  syscall

.section .rodata
.p2align 4
initial_words:
  .word 1, 2, 3, 4, 5, 6, 7, 8
add_words_a:
  .word 3, 5, 7, 9, 11, 13, 15, 17
add_words_b:
  .word 7, 11, 15, 19, 23, 27, 31, 35
add_words_c:
  .word 1, 1, 1, 1, 1, 1, 1, 1
add_words_c_alt:
  .word 2, 2, 2, 2, 2, 2, 2, 2
toggle_words:
  .word 3, 3, 3, 3, 3, 3, 3, 3

low_prefix:
  .ascii "SSE2_LINUX phase=low iters=8 cycles=0x"
.equ LOW_PREFIX_LEN, .-low_prefix
steady_prefix:
  .ascii "SSE2_LINUX phase=steady iters=200001 cycles=0x"
.equ STEADY_PREFIX_LEN, .-steady_prefix
checksum_separator:
  .ascii " checksum=0x"
.equ CHECKSUM_SEPARATOR_LEN, .-checksum_separator
pass_suffix:
  .ascii " PASS\n"
.equ PASS_SUFFIX_LEN, .-pass_suffix
fail_text:
  .ascii "SSE2_LINUX FAIL\n"
.equ FAIL_TEXT_LEN, .-fail_text

.section .bss
.p2align 4
simd_result:
  .zero 16
ref_state:
  .zero 16
start_tsc:
  .zero 8
measured_cycles:
  .zero 8
measured_checksum:
  .zero 8
hex_buffer:
  .zero 16

.section .note.GNU-stack,"",@progbits
