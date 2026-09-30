import { createProgram, createVertexArray, deleteVertexArray, fillVertexArray, uniformLocations } from './gl'
import {
  bindPointProgram,
  mulberry32,
  POINT_FRAGMENT,
  POINT_UNIFORM_NAMES,
  POINT_VERTEX_GLSL,
  stratifiedDepth,
  type PointFrame,
} from './points'
import { WAVES_GLSL } from './waves'

/** Water depth range in world z. The near edge sits just below the bottom of the screen. */
const NEAR_Z = -2.5
const FAR_Z = -80
/** Below 1, this spends more particles toward the horizon than an even spread down the screen would. */
const DEPTH_CURVE = 0.75
/** Particle width in world units, before perspective. */
const POINT_SIZE = 0.045
const SEED = 0x5717

const VERTEX = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPoint; // lane 0..1, world z, random seed
${POINT_VERTEX_GLSL}
${WAVES_GLSL}
void main() {
  float z = aPoint.y;
  float x = laneX(aPoint.x, z, uFlow);
  vec2 wave = swell(vec2(x, z), uTime);
  float stirred = disturbance(vec2(x, z), uTime);
  gl_Position = uViewProj * vec4(x + wave.x, wave.y * swellAmplitude(z) + stirred, z, 1.0);
  float size = ${POINT_SIZE.toFixed(3)} * uPixelsPerUnit / gl_Position.w;
  gl_PointSize = clamp(size, 1.0, uMaxPointSize);
  vSize = gl_PointSize;
  vGlow = 0.0;
  vWhite = 0.0;
  float crest = smoothstep(-SWELL_REACH, SWELL_REACH, wave.y);
  // From this low camera the wake and the pole's rings flatten into thin lines, so they read through light:
  // churned water sparkles on its crests and its troughs alike.
  float stirLight = 1.0 + 2.0 * smoothstep(0.004, 0.05, abs(stirred));
  float fog = 1.0 - smoothstep(35.0, 80.0, gl_Position.w);
  float twinkle = 0.8 + 0.2 * sin(uTime * 1.7 + aPoint.z * 60.0);
  // Sub-pixel particles still draw 1px wide, so dim them by their true size instead.
  vBrightness = mix(0.25, 1.3, crest * crest) * stirLight * fog * twinkle * min(size, 1.0);
}
`

export function createRiver(gl: WebGL2RenderingContext, count: number, boatZ: number) {
  const program = createProgram(gl, VERTEX, POINT_FRAGMENT)
  const uniforms = uniformLocations(gl, program, POINT_UNIFORM_NAMES)
  const points = createVertexArray(gl, 3)
  let total = 0
  let nearCount = 0

  function rebuild(n: number) {
    const data = riverPoints(n)
    fillVertexArray(gl, points, data)
    total = n
    // Points are sorted near → far, so everything in front of the boat is one leading range.
    nearCount = 0
    while (nearCount < n && data[nearCount * 3 + 1] > boatZ) nearCount++
  }

  rebuild(count)

  return {
    get count() {
      return total
    },
    rebuild,
    /** Water behind the boat. */
    drawFar(frame: PointFrame) {
      gl.blendFunc(gl.ONE, gl.ONE)
      bindPointProgram(gl, program, uniforms, frame)
      gl.bindVertexArray(points.vao)
      gl.drawArrays(gl.POINTS, nearCount, total - nearCount)
    },
    /** Water between the camera and the boat, drawn over the hull. */
    drawNear(frame: PointFrame) {
      gl.blendFunc(gl.ONE, gl.ONE)
      bindPointProgram(gl, program, uniforms, frame)
      gl.bindVertexArray(points.vao)
      gl.drawArrays(gl.POINTS, 0, nearCount)
    },
    dispose() {
      deleteVertexArray(gl, points)
      gl.deleteProgram(program)
    },
  }
}

export type River = ReturnType<typeof createRiver>

function riverPoints(count: number): Float32Array {
  const random = mulberry32(SEED)
  const data = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    data[i * 3] = random()
    data[i * 3 + 1] = stratifiedDepth(i, count, random(), NEAR_Z, FAR_Z, DEPTH_CURVE)
    data[i * 3 + 2] = random()
  }
  return data
}
