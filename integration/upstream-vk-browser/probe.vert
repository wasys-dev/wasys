#version 450
// SPDX-License-Identifier: MIT
// Indexed vertex-buffer quad over contrasting clear color.
layout(location = 0) in vec2 inPos;

void main() {
  gl_Position = vec4(inPos, 0.0, 1.0);
}
