// DATA2X Liquid Glass Demo — shared fullscreen pass (one WebGL context).
// A single oversized triangle covers the viewport; the fragment shader discards
// everything outside each registered rounded glass panel.
attribute vec2 a_position;

void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
