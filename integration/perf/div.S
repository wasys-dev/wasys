# SPDX-License-Identifier: MIT
# Fixed x86-64 integer-division throughput workload for the Wasm JIT.
# Each timed pass executes 20,000 divisions and consumes both RAX and RDX.
# High halves are loaded from guest data on every iteration, separated from
# DIV/IDIV by low-half and divisor loads; no adjacent XOR EDX,EDX or CQO exists.

.global _start
.text
_start:
  # One warmup establishes the expected accumulated outputs for every kind.
  xor %r12d, %r12d
  mov $0, %r13d
  call run_one
  call validate_result
  call print_report
  mov $1, %r12d
.Lzero_samples:
  mov $0, %r13d
  call run_one
  call validate_result
  call print_report
  inc %r12d
  cmp $7, %r12d
  jne .Lzero_samples

  xor %r12d, %r12d
  mov $1, %r13d
  call run_one
  call validate_result
  call print_report
  mov $1, %r12d
.Lsign_samples:
  mov $1, %r13d
  call run_one
  call validate_result
  call print_report
  inc %r12d
  cmp $7, %r12d
  jne .Lsign_samples

  xor %r12d, %r12d
  mov $2, %r13d
  call run_one
  call validate_result
  call print_report
  mov $1, %r12d
.Lwide_samples:
  mov $2, %r13d
  call run_one
  call validate_result
  call print_report
  inc %r12d
  cmp $7, %r12d
  jne .Lwide_samples

  lea success_text(%rip), %rdi
  mov $(success_text_end-success_text), %esi
  call write_all
  xor %edi, %edi
  mov $60, %eax
  syscall

# r13d selects the case. Inputs are guest-memory loads and remain dynamic in
# IR; both quotient and remainder feed loop-carried accumulators.
run_one:
  mov $228, %eax
  mov $1, %edi
  lea time_before(%rip), %rsi
  syscall
  test %rax, %rax
  js .Lfail

  xor %r10d, %r10d
  xor %r11d, %r11d
  mov $20000, %ecx
  cmp $0, %r13d
  je .Lrun_unsigned_zero
  cmp $1, %r13d
  je .Lrun_signed_signext
  jmp .Lrun_unsigned_wide

  .balign 16
.Lrun_unsigned_zero:
.Lloop_unsigned_zero:
  movq udiv_zero_high(%rip), %rdx
  movq udiv_zero_low(%rip), %rax
  movq udiv_zero_divisor(%rip), %r8
  divq %r8
  add %rax, %r10
  add %rdx, %r11
  dec %ecx
  jne .Lloop_unsigned_zero
  jmp .Lafter_loop

  .balign 16
.Lrun_signed_signext:
.Lloop_signed_signext:
  movq idiv_sign_high(%rip), %rdx
  movq idiv_sign_low(%rip), %rax
  movq idiv_sign_divisor(%rip), %r8
  idivq %r8
  add %rax, %r10
  add %rdx, %r11
  dec %ecx
  jne .Lloop_signed_signext
  jmp .Lafter_loop

  .balign 16
.Lrun_unsigned_wide:
.Lloop_unsigned_wide:
  movq udiv_wide_high(%rip), %rdx
  movq udiv_wide_low(%rip), %rax
  movq udiv_wide_divisor(%rip), %r8
  divq %r8
  add %rax, %r10
  add %rdx, %r11
  dec %ecx
  jne .Lloop_unsigned_wide

.Lafter_loop:
  # Save RDX's accumulated result before clock_gettime clobbers R11.
  mov %r10, qsum(%rip)
  mov %r11, rsum(%rip)
  mov $228, %eax
  mov $1, %edi
  lea time_after(%rip), %rsi
  syscall
  test %rax, %rax
  js .Lfail

  mov time_after(%rip), %rax
  sub time_before(%rip), %rax
  imul $1000000000, %rax, %rax
  mov time_after+8(%rip), %rdx
  sub time_before+8(%rip), %rdx
  add %rdx, %rax
  mov %rax, elapsed_ns(%rip)
  ret

# Check warmup and every sample against exact native quotient/remainder sums.
validate_result:
  cmp $0, %r13d
  jne .Lcheck_sign
  movabs $0x445c184cbca2ffa0, %rax
  cmp %rax, qsum(%rip)
  jne .Lfail
  movabs $0x0000000051455be0, %rax
  cmp %rax, rsum(%rip)
  jne .Lfail
  ret
.Lcheck_sign:
  cmp $1, %r13d
  jne .Lcheck_wide
  movabs $0x156819ce261f34e0, %rax
  cmp %rax, qsum(%rip)
  jne .Lfail
  movabs $0xfffffffffff46740, %rax
  cmp %rax, rsum(%rip)
  jne .Lfail
  ret
.Lcheck_wide:
  movabs $0xbd85684bda12cb00, %rax
  cmp %rax, qsum(%rip)
  jne .Lfail
  movabs $0x0000000000004e20, %rax
  cmp %rax, rsum(%rip)
  jne .Lfail
  ret

print_report:
  lea case_prefix(%rip), %rdi
  mov $(case_prefix_end-case_prefix), %esi
  call write_all
  mov %r13b, %al
  add $'0', %al
  mov %al, kind_digit(%rip)
  lea kind_digit(%rip), %rdi
  mov $1, %esi
  call write_all
  test %r12d, %r12d
  jne .Lreport_numbered_sample
  lea warm_prefix(%rip), %rdi
  mov $(warm_prefix_end-warm_prefix), %esi
  call write_all
  jmp .Lreport_values
.Lreport_numbered_sample:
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
  lea qsum_prefix(%rip), %rdi
  mov $(qsum_prefix_end-qsum_prefix), %esi
  call write_all
  mov qsum(%rip), %rax
  call write_hex64
  lea rsum_prefix(%rip), %rdi
  mov $(rsum_prefix_end-rsum_prefix), %esi
  call write_all
  mov rsum(%rip), %rax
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
.balign 8
udiv_zero_high:
  .quad 0
udiv_zero_low:
  .quad 0xfedcba9876543210
udiv_zero_divisor:
  .quad 0x12345
idiv_sign_high:
  .quad -1
idiv_sign_low:
  .quad 0xfedcba9876543211
idiv_sign_divisor:
  .quad 97
udiv_wide_high:
  .quad 1
udiv_wide_low:
  .quad 0xabcdef0123456789
udiv_wide_divisor:
  .quad 3
time_before:
  .quad 0, 0
time_after:
  .quad 0, 0
elapsed_ns:
  .quad 0
qsum:
  .quad 0
rsum:
  .quad 0
kind_digit:
  .byte '0'
sample_digit:
  .byte '0'
hex_buffer:
  .zero 16

.section .rodata
hex_digits:
  .ascii "0123456789abcdef"
case_prefix:
  .ascii "DIV64 case="
case_prefix_end:
warm_prefix:
  .ascii " sample=warmup ns=0x"
warm_prefix_end:
sample_prefix:
  .ascii " sample="
sample_prefix_end:
ns_prefix:
  .ascii " ns=0x"
ns_prefix_end:
qsum_prefix:
  .ascii " qsum=0x"
qsum_prefix_end:
rsum_prefix:
  .ascii " rsum=0x"
rsum_prefix_end:
newline:
  .byte 10
success_text:
  .ascii "DIV64_OK\n"
success_text_end:

.section .note.GNU-stack,"",@progbits
