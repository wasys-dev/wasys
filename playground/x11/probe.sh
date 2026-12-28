#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
mount -t devtmpfs devtmpfs /dev
mount -t sysfs sysfs /sys
mkdir -p /dev/shm /dev/pts /tmp/home /tmp/run /tmp/frames
mount -t tmpfs -o size=96m tmpfs /dev/shm
mount -t devpts devpts /dev/pts
export HOME=/tmp/home XDG_RUNTIME_DIR=/tmp/run DISPLAY=:1 LC_ALL=C
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
chmod 700 "$XDG_RUNTIME_DIR"
cd /tmp
echo "CPU $(uname -m)"
case "$1" in
  blender)
    blender --background --factory-startup --python-expr 'import bpy; print("BLENDER_SCENE", bpy.app.version_string, sorted(o.name for o in bpy.context.scene.objects))'
    ;;
  gimp|x11)
    ls -l /dev/fb0 /dev/input
    echo START_XVFB
    exec /usr/local/bin/session "$1"
    ;;
esac
