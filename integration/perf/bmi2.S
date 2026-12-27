# SPDX-License-Identifier: MIT
# Fixed x86-64 BMI2 PDEP/PEXT paired throughput probe.
# Each timed sample runs 250,000 dependent PDEP+PEXT pairs. The mask is loaded
# from a rotating eight-entry table on every iteration; the source is rotated
# after each pair, so neither operand is a fixed immediate.

.global _start
.text
_start:
  # CPUID.7.0:EBX[8] is BMI2. Never execute PDEP/PEXT without it.
  xor %eax, %eax
  cpuid
  cmp $7, %eax
  jb .Lunsupported
  mov $7, %eax
  xor %ecx, %ecx
  cpuid
  bt $8, %ebx
  jnc .Lunsupported

  xor %r13d, %r13d
.Lcase_loop:
  xor %r12d, %r12d
  call run_one
  call print_report
  mov $1, %r12d
.Lsample_loop:
  call run_one
  call print_report
  inc %r12d
  cmp $7, %r12d
  jne .Lsample_loop
  inc %r13d
  cmp $4, %r13d
  jne .Lcase_loop

  lea success_text(%rip), %rdi
  mov $(success_text_end-success_text), %esi
  call write_all
  xor %edi, %edi
  mov $60, %eax
  syscall

.Lunsupported:
  lea unsupported_text(%rip), %rdi
  mov $(unsupported_text_end-unsupported_text), %esi
  call write_all
  mov $77, %edi
  mov $60, %eax
  syscall

# r13d case: 0=32-contig, 1=32-sparse, 2=64-contig, 3=64-sparse.
run_one:
  cmp $0, %r13d
  je .Lselect_32_contig
  cmp $1, %r13d
  je .Lselect_32_sparse
  cmp $2, %r13d
  je .Lselect_64_contig
  lea masks64_sparse(%rip), %r15
  jmp .Lrun64
.Lselect_32_contig:
  lea masks32_contig(%rip), %r15
  jmp .Lrun32
.Lselect_32_sparse:
  lea masks32_sparse(%rip), %r15
  jmp .Lrun32
.Lselect_64_contig:
  lea masks64_contig(%rip), %r15

.Lrun64:
  mov $228, %eax
  mov $1, %edi
  lea time_before(%rip), %rsi
  syscall
  test %rax, %rax
  js .Lfail
  movabs $0x0123456789abcdef, %r8
  xor %r10d, %r10d
  xor %r11d, %r11d
  xor %r14d, %r14d
  mov $250000, %ecx
  .balign 16
.Lloop64:
  mov %r14d, %eax
  and $7, %eax
  mov (%r15,%rax,8), %rdx
  pdep %rdx, %r8, %rax
  pext %rdx, %rax, %rbx
  add %rax, %r10
  add %rbx, %r11
  rol $13, %r8
  inc %r14d
  dec %ecx
  jne .Lloop64
  jmp .Lafter_loop

.Lrun32:
  mov $228, %eax
  mov $1, %edi
  lea time_before(%rip), %rsi
  syscall
  test %rax, %rax
  js .Lfail
  mov $0x89abcdef, %r8d
  xor %r10d, %r10d
  xor %r11d, %r11d
  xor %r14d, %r14d
  mov $250000, %ecx
  .balign 16
.Lloop32:
  mov %r14d, %eax
  and $7, %eax
  mov (%r15,%rax,4), %edx
  pdep %edx, %r8d, %eax
  pext %edx, %eax, %ebx
  add %eax, %r10d
  add %ebx, %r11d
  rol $7, %r8d
  inc %r14d
  dec %ecx
  jne .Lloop32

.Lafter_loop:
  mov %r10, pdep_total(%rip)
  mov %r11, pext_total(%rip)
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

print_report:
  lea line_prefix(%rip), %rdi
  mov $(line_prefix_end-line_prefix), %esi
  call write_all
  lea case_names(%rip), %rax
  mov (%rax,%r13,8), %rdi
  mov $9, %esi
  call write_all
  test %r12d, %r12d
  jne .Lreport_numbered
  lea warmup_text(%rip), %rdi
  mov $(warmup_text_end-warmup_text), %esi
  call write_all
  jmp .Lreport_values
.Lreport_numbered:
  lea sample_text(%rip), %rdi
  mov $(sample_text_end-sample_text), %esi
  call write_all
  mov %r12b, %al
  add $'0', %al
  mov %al, sample_digit(%rip)
  lea sample_digit(%rip), %rdi
  mov $1, %esi
  call write_all
  lea ns_text(%rip), %rdi
  mov $(ns_text_end-ns_text), %esi
  call write_all
.Lreport_values:
  mov elapsed_ns(%rip), %rax
  call write_hex64
  lea pdep_text(%rip), %rdi
  mov $(pdep_text_end-pdep_text), %esi
  call write_all
  mov pdep_total(%rip), %rax
  call write_hex64
  lea pext_text(%rip), %rdi
  mov $(pext_text_end-pext_text), %esi
  call write_all
  mov pext_total(%rip), %rax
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
time_before:
  .quad 0, 0
time_after:
  .quad 0, 0
elapsed_ns:
  .quad 0
pdep_total:
  .quad 0
pext_total:
  .quad 0
sample_digit:
  .byte '0'
hex_buffer:
  .zero 16

# Each table changes the effective mask every iteration without making the
# mask generation itself part of the measured code. The contiguous controls
# are 16-bit runs; sparse controls have one selected bit in each byte.
.balign 8
masks32_contig:
  .long 0x0000ffff, 0x0003fffc, 0x000ffff0, 0x003fffc0
  .long 0x00ffff00, 0x03fffc00, 0x0ffff000, 0x3fffc000
masks32_sparse:
  .long 0x01010101, 0x02020202, 0x04040404, 0x08080808
  .long 0x10101010, 0x20202020, 0x40404040, 0x80808080
masks64_contig:
  .quad 0x000000000000ffff, 0x00000000003fffc0
  .quad 0x000000000ffff000, 0x00000003fffc0000
  .quad 0x000000ffff000000, 0x00003fffc0000000
  .quad 0x000ffff000000000, 0x03fffc0000000000
masks64_sparse:
  .quad 0x0101010101010101, 0x0202020202020202
  .quad 0x0404040404040404, 0x0808080808080808
  .quad 0x1010101010101010, 0x2020202020202020
  .quad 0x4040404040404040, 0x8080808080808080

.section .rodata
hex_digits:
  .ascii "0123456789abcdef"
case_names:
  .quad name32_contig, name32_sparse, name64_contig, name64_sparse
name32_contig:
  .ascii "32-contig"
name32_sparse:
  .ascii "32-sparse"
name64_contig:
  .ascii "64-contig"
name64_sparse:
  .ascii "64-sparse"
line_prefix:
  .ascii "BMI2 case="
line_prefix_end:
warmup_text:
  .ascii " sample=warmup ns=0x"
warmup_text_end:
sample_text:
  .ascii " sample="
sample_text_end:
ns_text:
  .ascii " ns=0x"
ns_text_end:
pdep_text:
  .ascii " pdep=0x"
pdep_text_end:
pext_text:
  .ascii " pext=0x"
pext_text_end:
newline:
  .byte 10
success_text:
  .ascii "BMI2_OK\n"
success_text_end:
unsupported_text:
  .ascii "BMI2_UNSUPPORTED\n"
unsupported_text_end:

.section .note.GNU-stack,"",@progbits
