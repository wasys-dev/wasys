// SPDX-License-Identifier: MIT
typedef unsigned long U;
typedef unsigned char B;
typedef U fn(unsigned,B*,B*);
extern fn alu,branch,callret,indirect,indirect4,mono,split,sseadd,ssecopy,repcopy,chase;
static B a[512*4096] __attribute__((aligned(4096))),b[65536] __attribute__((aligned(4096)));
static long sys(long nr,long x,long y,long z) {
  __asm__ volatile("syscall":"+a"(nr):"D"(x),"S"(y),"d"(z):"memory","rcx","r11","cc");
  return nr;
}
static U ns(void){
  long ts[2];
  if(sys(228,1,(long)ts,0)) __builtin_trap();
  return ts[0]*1000000000ul+ts[1];
}
static void say(const char *s) {
  long n=0;while(s[n]) ++n;
  if(sys(1,1,(long)s,n)!=n) __builtin_trap();
}
static void num(U n){
  char buf[24];int i=24;do{buf[--i]='0'+n%10;n/=10;}while(n);
  if(sys(1,1,(long)(buf+i),24-i)!=24-i)__builtin_trap();
}
static const struct {const char *name;fn *body;unsigned count, pages;} tests[]={
 {"alu",alu,3000001,0},{"branch",branch,400001,0},{"callret",callret,100001,0},
 {"indirect",indirect,150001,0},{"sseadd",sseadd,1200001,0},
 {"ssecopy",ssecopy,256,0},{"repcopy",repcopy,256,0},
 {"mono",mono,150001,0},{"line",split,30001,0},{"page",split,30001,0},
 {"ring16",chase,500003,16},{"ring512",chase,500003,512},
 {"indirect4",indirect4,150001,0}
};
__attribute__((used)) static void run(void) {
  for(unsigned i=0;i<65536;i++)a[i]=(i*53u+i/107u+13u)&255;
  for(unsigned k=0;k<sizeof(tests)/sizeof(*tests);++k){
    const unsigned p=tests[k].pages;
    if(k==8)for(unsigned i=0;i<8;++i)a[4029+i]=a[4093+i];
    for(unsigned i=0;i<p;i++){
      unsigned j=(i+173)&(p-1);
      *(unsigned*)(a+4096*i+64*(i%64))=4096*j+64*(j%64);
    }
    for(unsigned r=0;r<17;r++){
      if(k==5 || k==6) for(unsigned i=0;i<65536;i++)b[i]=(B)~a[i];
      say("GO ");say(tests[k].name);say(" ");num(r);say("\n");
      B *src=a+(k==8 ? 4032-3 : k==9 ? 4096-3 : 0);
      U start=ns();
      U result=tests[k].body(tests[k].count,src,b);
      U end=ns();
      say("DONE ");num(end-start);say(" ");num(result);say("\n");
      if(k==5 || k==6)for(unsigned i=0;i<65536;i++)if(b[i]!=a[i])__builtin_trap();
    }
  }
  say("FIXED_PASS\n");
  if (sys(39,0,0,0)==1)sys(169,0xfee1dead,0x28121969,0x4321fedc);
  sys(60,0,0,0);
}
__asm__(".globl _start\n_start:\n and $-16,%rsp\n call run\nud2\n");
