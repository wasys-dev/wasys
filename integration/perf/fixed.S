// SPDX-License-Identifier: MIT
// SysV x86-64. Each function takes a non-zero iteration count and two buffers.
.text
.macro fun name
.p2align 6
.globl \name
.type \name,@function
\name:
.endm
fun alu
mov $0x7461,%eax
1: imul $1664525,%eax
add $1013904223,%eax
rol $7,%eax
dec %edi
jnz 1b
ret
fun branch
mov $37,%eax
xor %ecx,%ecx
1: imul $1664525,%eax
add $1013904223,%eax
cmp $0x50000000,%eax
jb 2f
add %eax,%ecx
2: dec %edi
jnz 1b
mov %ecx,%eax
ret
fun callret
xor %eax,%eax
1: call 2f
dec %edi
jnz 1b
ret
2: add $17,%eax
ret
fun indirect
xor %eax,%eax
lea 2f(%rip),%r8
lea 3f(%rip),%r9
1: xchg %r8,%r9
jmp *%r8
2: add $7,%eax
jmp 4f
3: xor $31,%eax
4: dec %edi
jnz 1b
ret
// Keep the xchg and branch instruction, but point both registers at the same label.
fun mono
xor %eax,%eax
lea 2f(%rip),%r8
lea 2f(%rip),%r9
1: xchg %r8,%r9
jmp *%r8
2: add $7,%eax
jmp 4f
3: xor $31,%eax
4: dec %edi
jnz 1b
ret
// Both use an unaligned 64-bit load straddling a cache line.
// The second input is 4 KiB aligned + 4093, crossing the page.
fun split
xor %eax,%eax
1: add (%rsi),%rax
rol $7,%rax
dec %edi
jnz 1b
ret
fun sseadd
movdqa (%rsi),%xmm0
movdqa 16(%rsi),%xmm1
1: paddd %xmm1,%xmm0
pshufd $0x39,%xmm0,%xmm0
pxor %xmm0,%xmm1
dec %edi
jnz 1b
movq %xmm1,%rax
ret
fun ssecopy
1: xor %ecx,%ecx
2: movdqa (%rsi,%rcx),%xmm0
movdqa 16(%rsi,%rcx),%xmm1
movdqa 32(%rsi,%rcx),%xmm2
movdqa 48(%rsi,%rcx),%xmm3
movdqa %xmm0,(%rdx,%rcx)
movdqa %xmm1,16(%rdx,%rcx)
movdqa %xmm2,32(%rdx,%rcx)
movdqa %xmm3,48(%rdx,%rcx)
add $64,%ecx
cmp $65536,%ecx
jne 2b
dec %edi
jnz 1b
mov 65480(%rdx),%rax
ret
fun repcopy
mov %edi,%r8d
mov %rsi,%r9
cld
1: mov %r9,%rsi
mov %rdx,%rdi
mov $65536,%ecx
rep movsb
dec %r8d
jnz 1b
mov 65480(%rdx),%rax
ret
// Identical scalar dependent load loop for two ring sizes.
fun chase
xor %eax,%eax
1: mov (%rsi,%rax),%eax
dec %edi
jnz 1b
ret
// One indirect JMP instruction site with four round-robin target labels.
fun indirect4
xor %eax,%eax
lea .Lindirect4_targets(%rip),%r8
xor %r9d,%r9d
1: jmp *(%r8,%r9,8)
2: add $7,%eax
jmp 6f
3: xor $31,%eax
jmp 6f
4: add $13,%eax
jmp 6f
5: rol $3,%eax
6: inc %r9d
and $3,%r9d
dec %edi
jnz 1b
ret
.p2align 3
.Lindirect4_targets:
.quad 2b,3b,4b,5b
.section .note.GNU-stack,"",@progbits
