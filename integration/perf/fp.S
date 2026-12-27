# SPDX-License-Identifier: MIT
# Fixed x86-64 SSE throughput and MXCSR reference; no libc required.
# Each timed pass executes 333,333 dependent ADDPS/MULPS/SUBPS triplets
# (999,999 vector arithmetic instructions), after one warmup pass.

.global _start
.text

_start:
  # One warmup establishes the exact vector reference for all timed passes.
  xor %r12d, %r12d
  call run_one
  movdqu vector_after(%rip), %xmm4
  movdqu %xmm4, expected_vector(%rip)
  call print_report

  mov $1, %r12d
.Lsample_loop:
  call run_one
  movdqu vector_after(%rip), %xmm4
  pcmpeqd expected_vector(%rip), %xmm4
  pmovmskb %xmm4, %eax
  cmp $0xffff, %eax
  jne .Lfail
  call print_report
  inc %r12d
  cmp $6, %r12d
  jne .Lsample_loop

  lea success_text(%rip), %rdi
  mov $(success_text_end-success_text), %esi
  call write_all
  xor %edi, %edi
  mov $60, %eax
  syscall

run_one:
  ldmxcsr mxcsr_initial(%rip)
  movaps initial_vector(%rip), %xmm0
  movaps addend(%rip), %xmm1
  movaps multiplier(%rip), %xmm2
  movaps subtractor(%rip), %xmm3

  mov $228, %eax
  mov $1, %edi
  lea time_before(%rip), %rsi
  syscall
  test %rax, %rax
  js .Lfail

  mov $333333, %ecx
  .balign 16
.Larith_loop:
#ifdef FP_F64
  addpd %xmm1, %xmm0
  mulpd %xmm2, %xmm0
  subpd %xmm3, %xmm0
#else
  addps %xmm1, %xmm0
  mulps %xmm2, %xmm0
  subps %xmm3, %xmm0
#endif
  dec %ecx
  jne .Larith_loop

  mov $228, %eax
  mov $1, %edi
  lea time_after(%rip), %rsi
  syscall
  test %rax, %rax
  js .Lfail

  stmxcsr mxcsr_after(%rip)
  cmpl $0x1fa0, mxcsr_after(%rip)
  jne .Lfail
  movaps %xmm0, vector_after(%rip)

  # Reject zero, subnormal, infinity, and NaN results in every lane.
  mov time_after(%rip), %rax
  sub time_before(%rip), %rax
  imul $1000000000, %rax, %rax
  mov time_after+8(%rip), %rdx
  sub time_before+8(%rip), %rdx
  add %rdx, %rax
  mov %rax, elapsed_ns(%rip)
  ret

print_report:
  test %r12d, %r12d
  jne .Lsample_prefix
  lea warm_prefix(%rip), %rdi
  mov $(warm_prefix_end-warm_prefix), %esi
  call write_all
  jmp .Lreport_values

.Lsample_prefix:
  lea sample_prefix(%rip), %rdi
  mov $(sample_prefix_end-sample_prefix), %esi
  call write_all
  mov %r12b, %al
  add $'0', %al
  mov %al, sample_digit(%rip)
  lea sample_digit(%rip), %rdi
  mov $1, %esi
  call write_all
  lea ns_prefix(%rip), %rdi
  mov $(ns_prefix_end-ns_prefix), %esi
  call write_all

.Lreport_values:
  mov elapsed_ns(%rip), %rax
  call write_hex64
  lea mxcsr_prefix(%rip), %rdi
  mov $(mxcsr_prefix_end-mxcsr_prefix), %esi
  call write_all
  mov mxcsr_after(%rip), %eax
  call write_hex64
  lea vector_prefix(%rip), %rdi
  mov $(vector_prefix_end-vector_prefix), %esi
  call write_all
  mov vector_after+8(%rip), %rax
  call write_hex64
  mov vector_after(%rip), %rax
  call write_hex64
  lea newline(%rip), %rdi
  mov $1, %esi
  call write_all
  ret

write_hex64:
  mov %rax, %r8
  lea hex_digits(%rip), %r9
  lea hex_buffer(%rip), %r10
  mov $16, %ecx
.Lhex_loop:
  mov %r8, %rdx
  shr $60, %rdx
  movb (%r9,%rdx), %dl
  mov %dl, (%r10)
  inc %r10
  shl $4, %r8
  dec %ecx
  jne .Lhex_loop
  lea hex_buffer(%rip), %rdi
  mov $16, %esi
  call write_all
  ret

write_all:
  mov %rdi, %r8
  mov %rsi, %r9
.Lwrite_loop:
  test %r9, %r9
  jz .Lwrite_done
  mov $1, %eax
  mov $1, %edi
  mov %r8, %rsi
  mov %r9, %rdx
  syscall
  test %rax, %rax
  jle .Lfail
  add %rax, %r8
  sub %rax, %r9
  jmp .Lwrite_loop
.Lwrite_done:
  ret

.Lfail:
  mov $1, %edi
  mov $60, %eax
  syscall

.data
.balign 16
initial_vector:
#ifdef FP_F64
  .double 1.23456789012345, 2.34567890123456
addend:
  .double 0.25, 0.375
multiplier:
  .quad 0x3ff0000000000001, 0x3ff0000000000001
subtractor:
  .double 0.25000000000000006, 0.37500000000000006
#else
  .float 1.234567, 2.345678, 3.456789, 4.567891
addend:
  .long 0x3e800000, 0x3e800000, 0x3e800000, 0x3e800000
multiplier:
  .long 0x3f800001, 0x3f800001, 0x3f800001, 0x3f800001
subtractor:
  .long 0x3e800001, 0x3e800001, 0x3e800001, 0x3e800001
#endif
mxcsr_initial:
  .long 0x1f80
mxcsr_after:
  .long 0
.balign 16
vector_after:
  .zero 16
expected_vector:
  .zero 16
elapsed_ns:
  .quad 0
time_before:
  .quad 0, 0
time_after:
  .quad 0, 0
sample_digit:
  .byte '0'
hex_buffer:
  .zero 16

.section .rodata
hex_digits:
  .ascii "0123456789abcdef"
warm_prefix:
#ifdef FP_F64
  .ascii "FP_F64 sample=warmup ns=0x"
#else
  .ascii "FP_ONLY sample=warmup ns=0x"
#endif
warm_prefix_end:
sample_prefix:
#ifdef FP_F64
  .ascii "FP_F64 sample="
#else
  .ascii "FP_ONLY sample="
#endif
sample_prefix_end:
ns_prefix:
  .ascii " ns=0x"
ns_prefix_end:
mxcsr_prefix:
  .ascii " mxcsr=0x"
mxcsr_prefix_end:
vector_prefix:
  .ascii " bits=0x"
vector_prefix_end:
newline:
  .byte 10
success_text:
#ifdef FP_F64
  .ascii "FP_F64_OK\n"
#else
  .ascii "FP_ONLY_OK\n"
#endif
success_text_end:

.section .note.GNU-stack,"",@progbits
