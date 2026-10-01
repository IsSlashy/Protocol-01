import type { Mat4 } from './math'
import { bindWater, WATER_UNIFORM_NAMES, type WaterFrame } from './waves'

/** Per-frame values every particle layer (river, risers) draws with. */
export interface PointFrame {
  viewProj: Mat4
  time: number
  halfWidthSlope: number
  /** Device pixels per world unit at camera depth 1. */
  pixelsPerUnit: number
  maxPointSize: number
  eyeY: number
  topEdgeSlope: number
  water: WaterFrame
}

export const POINT_UNIFORM_NAMES = [
  'uViewProj',
  'uTime',
  'uHalfWidthSlope',
  'uPixelsPerUnit',
  'uMaxPointSize',
  'uEyeY',
  'uTopEdgeSlope',
  ...WATER_UNIFORM_NAMES,
] as const
export type PointUniforms = Record<(typeof POINT_UNIFORM_NAMES)[number], WebGLUniformLocation | null>

/**
 * Uniforms, outputs, and lane math shared by the particle vertex shaders. Each must set `vSize` (the crisp dot's
 * width in pixels), `vGlow` (0 for a plain dot, else the dot's share of a larger sprite carrying a halo) and
 * `vWhite` (0 for the river's cool tint, 1 for pure white).
 */
export const POINT_VERTEX_GLSL = /* glsl */ `
uniform mat4 uViewProj;
uniform float uTime;
uniform float uHalfWidthSlope;
uniform float uPixelsPerUnit;
uniform float uMaxPointSize;
uniform float uEyeY;
uniform float uTopEdgeSlope;
out float vBrightness;
out float vSize;
out float vGlow;
out float vWhite;

// Particles live on normalized lanes (0..1) that stretch to just past the visible width at their depth,
// so a resize never needs new buffers and the wrap-around always happens off-screen. \`travelled\` is how far
// the particle has drifted downstream.
float laneX(float lane, float z, float travelled) {
  float halfWidth = -z * uHalfWidthSlope * 1.15 + 2.0;
  return (fract(lane + travelled / (2.0 * halfWidth)) - 0.5) * 2.0 * halfWidth;
}
`

/** A crisp square dot tinted cold white, drawn additively, optionally inside a soft round glowing halo. */
export const POINT_FRAGMENT = /* glsl */ `#version 300 es
precision mediump float;
in float vBrightness;
in float vSize;
in float vGlow;
in float vWhite;
out vec4 outColor;
void main() {
  // A plain dot is the whole point sprite: a square with hard pixel edges.
  float light = 1.0;
  if (vGlow > 0.0) {
    // A glowing dot is a smaller square at the centre of its sprite, with a one-pixel anti-aliased edge, lit
    // inside a soft round halo.
    vec2 offset = abs(gl_PointCoord - 0.5);
    float edge = 0.5 * vGlow;
    float rim = min(vGlow / vSize, edge);
    float core = 1.0 - smoothstep(edge - rim, edge, max(offset.x, offset.y));
    float halo = 0.45 * pow(1.0 - smoothstep(0.0, 0.5, length(gl_PointCoord - 0.5)), 2.0);
    light = max(core, halo);
  }
  if (light <= 0.0) discard;
  vec3 tint = mix(vec3(0.82, 0.9, 1.0), vec3(1.0), vWhite);
  outColor = vec4(tint * vBrightness * light, 1.0);
}
`

export function bindPointProgram(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  uniforms: PointUniforms,
  frame: PointFrame,
) {
  gl.useProgram(program)
  gl.uniformMatrix4fv(uniforms.uViewProj, false, frame.viewProj)
  gl.uniform1f(uniforms.uTime, frame.time)
  gl.uniform1f(uniforms.uHalfWidthSlope, frame.halfWidthSlope)
  gl.uniform1f(uniforms.uPixelsPerUnit, frame.pixelsPerUnit)
  gl.uniform1f(uniforms.uMaxPointSize, frame.maxPointSize)
  gl.uniform1f(uniforms.uEyeY, frame.eyeY)
  gl.uniform1f(uniforms.uTopEdgeSlope, frame.topEdgeSlope)
  bindWater(gl, uniforms, frame.water)
}

/**
 * Depths from `near` to `far` (both negative world z), stratified and strictly decreasing so a layer's buffer
 * stays sorted near → far. Stepping evenly in 1/z spreads particles evenly down the screen; a curve below 1
 * leans toward the horizon.
 */
export function stratifiedDepth(i: number, count: number, jitter: number, near: number, far: number, curve: number) {
  const t = ((i + jitter) / count) ** curve
  return -1 / (1 / -near + (1 / -far - 1 / -near) * t)
}

/** Small seeded PRNG, so particle fields are identical on every load. */
export function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
