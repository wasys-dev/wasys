#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Build disposable x86-64 lab disks in CI. Never alter the release disk.
set -euo pipefail
case "$1" in
  x11) packages='xvfb xsetroot xcalc xeyes xdpyinfo libxtst';;
  gimp|gimp-script) packages='gimp font-dejavu xvfb xdpyinfo';;
  blender) packages='blender font-dejavu';;
  *) exit 2;;
esac
mkdir -p dist/lab
docker run --rm --platform linux/amd64 -v "$PWD/dist/lab:/out" -v "$PWD/x11:/inputs:ro" \
  -v "$PWD/public/desktop/x11.png:/fixture.png:ro" alpine:3.21 \
  sh -eu -c '
    apk add --no-cache e2fsprogs
    mkdir -p /rootfs/etc/apk/keys
    cp /etc/apk/keys/* /rootfs/etc/apk/keys/
    cp /etc/apk/repositories /rootfs/etc/apk/
    apk --root /rootfs --initdb --no-cache --keys-dir /etc/apk/keys \
      --repositories-file /etc/apk/repositories add alpine-baselayout busybox musl $1
    mkdir -p /rootfs/usr/local/bin /rootfs/proc /rootfs/dev /rootfs/tmp /rootfs/sys
    cp /inputs/probe.sh /inputs/session /rootfs/usr/local/bin/
    chmod +x /rootfs/usr/local/bin/*
    if [ "$2" = gimp-script ]; then touch /rootfs/usr/local/bin/use-script-fu; fi
    if [ "$2" = gimp ]; then
      apk add --no-cache gcc musl-dev gimp-dev libpng-dev pkgconf
      cc -Os -Wall -Wextra /inputs/image-batch.c $(pkg-config --cflags --libs gimp-2.0 libpng) -o /rootfs/usr/local/bin/image-batch
      mkdir -p /rootfs/usr/local/share/wasys
      cp /fixture.png /rootfs/usr/local/share/wasys/source.png
    fi
    if [ "$2" = x11 ]; then
      apk add --no-cache gcc musl-dev linux-headers libxtst-dev libx11-dev
      cc -O2 -Wall -Wextra -Werror /inputs/display.c -lX11 -lXtst -o /rootfs/usr/local/bin/display
    fi
    cp /rootfs/lib/apk/db/installed /out/installed
    size=$(du -sm /rootfs | cut -f1)
    truncate -s "$((size+size/5+32))M" /out/apps.ext4
    mkfs.ext4 -q -F -O ^has_journal -d /rootfs /out/apps.ext4
  ' sh "$packages" "$1"
ls -lh dist/lab/apps.ext4
