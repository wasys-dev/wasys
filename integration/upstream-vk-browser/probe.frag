#version 450
// SPDX-License-Identifier: MIT
// Deterministic solid-color output toggled by push constant on Wayland click.
layout(location = 0) in vec2 vUv;
layout(location = 0) out vec4 outColor;

layout(push_constant) uniform Push {
  vec4 color;
} pc;

void main() {
  outColor = pc.color;
}
