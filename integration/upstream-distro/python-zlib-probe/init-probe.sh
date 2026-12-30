#!/bin/sh
# SPDX-License-Identifier: MIT
# Guest rdinit=/init for Z3 Wave 4 dynamic Python zlib.crc32/adler32 proof.
# Mounts /proc, /sys, /tmp cleanly without ever writing through /proc symlinks.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

mount -t proc proc /proc 2>/dev/null || true
mount -t sysfs sysfs /sys 2>/dev/null || true
mount -t tmpfs tmpfs /tmp 2>/dev/null || true

MODE=disabled
PRELOAD_SO=/opt/z3-probe/libkwfex_zlib_preload_probe.so
if [ -r /proc/cmdline ]; then
  for arg in $(cat /proc/cmdline); do
    case "$arg" in
      z3_mode=enabled) MODE=enabled ;;
      z3_mode=disabled) MODE=disabled ;;
      z3_preload=*) PRELOAD_SO=${arg#z3_preload=} ;;
    esac
  done
fi

OS_VER=$(cat /etc/alpine-release 2>/dev/null || echo unknown)
ARCH_NAME=$(uname -m 2>/dev/null || echo unknown)
MTAB_TARGET=$(readlink /etc/mtab 2>/dev/null || echo none)
MTAB_READABLE=0
if [ -r /etc/mtab ]; then MTAB_READABLE=1; fi

echo "Z3_BOOT_OS=$OS_VER"
echo "Z3_BOOT_ARCH=$ARCH_NAME"
echo "Z3_MTAB_TARGET=$MTAB_TARGET"
echo "Z3_MTAB_READABLE=$MTAB_READABLE"
echo "Z3_MODE=$MODE"

PRELOAD_PRESENT=0
if [ -r "$PRELOAD_SO" ]; then PRELOAD_PRESENT=1; fi
echo "Z3_PRELOAD_PRESENT=$PRELOAD_PRESENT"

RC=1
if [ "$MODE" = "enabled" ]; then
  if [ "$PRELOAD_PRESENT" = "1" ]; then
    LD_PRELOAD="$PRELOAD_SO" KWFEX_THUNK_ZLIB=1 /usr/bin/python3 /opt/z3-probe/probe.py
    RC=$?
  else
    KWFEX_THUNK_ZLIB=1 /usr/bin/python3 /opt/z3-probe/probe.py
    RC=$?
  fi
else
  if [ "$PRELOAD_PRESENT" = "1" ]; then
    LD_PRELOAD="$PRELOAD_SO" KWFEX_THUNK_ZLIB=0 /usr/bin/python3 /opt/z3-probe/probe.py
    RC=$?
  else
    KWFEX_THUNK_ZLIB=0 /usr/bin/python3 /opt/z3-probe/probe.py
    RC=$?
  fi
fi

echo "PY_ZLIB_EXIT=$RC"
echo "Z3_POWERDOWN=1"
sync 2>/dev/null || true
poweroff -f 2>/dev/null || /sbin/poweroff -f 2>/dev/null || true
