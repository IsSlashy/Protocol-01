import { createProgram, createVertexArray, deleteVertexArray, fillVertexArray, uniformLocations } from './gl'
import type { SceneLayout } from './layout'
import type { Mat4 } from './math'
import { bindWater, WATER_UNIFORM_NAMES, WAVES_GLSL, type WaterFrame } from './waves'

export interface FerrymanFrame {
  viewProj: Mat4
  time: number
  boat: SceneLayout['boat']
  water: WaterFrame
}

const VERTEX = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner; // 0..1 across the quad
uniform mat4 uViewProj;
uniform vec3 uBoat; // bottom y, size, world z
out vec2 vUv;
out vec2 vWorld;
void main() {
  vec3 world = vec3((aCorner.x - 0.5) * uBoat.y, uBoat.x + aCorner.y * uBoat.y, uBoat.z);
  vUv = vec2(aCorner.x, 1.0 - aCorner.y); // video rows run top-down
  vWorld = world.xy;
  gl_Position = uViewProj * vec4(world, 1.0);
}
`

const FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
in vec2 vWorld;
uniform sampler2D uFrame;
uniform vec3 uBoat;
uniform float uTime;
uniform float uOpacity;
out vec4 outColor;
${WAVES_GLSL}
void main() {
  vec3 rgb = texture(uFrame, vUv).rgb;
  // The clip is white on true black, so brightness becomes coverage: the black square vanishes
  // and the soft glow keeps partial coverage.
  float coverage = smoothstep(0.02, 0.2, dot(rgb, vec3(0.2126, 0.7152, 0.0722)));
  // Hide whatever sits below the live water surface at the boat's depth, so passing waves lap the hull.
  float water = waveHeight(vec2(vWorld.x, uBoat.z), uTime);
  float aboveWater = smoothstep(water - 0.03, water + 0.03, vWorld.y);
  // Premultiplied: the figure's light is added, and it covers the water behind it by its coverage.
  outColor = vec4(rgb * aboveWater, coverage * aboveWater) * uOpacity;
}
`

export function createFerryman(gl: WebGL2RenderingContext) {
  const program = createProgram(gl, VERTEX, FRAGMENT)
  const uniforms = uniformLocations(gl, program, [
    'uViewProj',
    'uBoat',
    'uTime',
    'uOpacity',
    'uFrame',
    ...WATER_UNIFORM_NAMES,
  ])
  const quad = createVertexArray(gl, 2)
  fillVertexArray(gl, quad, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]))
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  let hasFrame = false

  return {
    /** Whether a frame (the poster or the video) has been uploaded, so the figure can be drawn at all. */
    get ready() {
      return hasFrame
    },
    /** Uploads a video frame (or the poster still) as the ferryman's texture. */
    setFrame(source: TexImageSource) {
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
      hasFrame = true
    },
    /** `opacity` below 1 lets what's already drawn show through the figure. */
    draw({ viewProj, time, boat, water }: FerrymanFrame, opacity = 1) {
      if (!hasFrame) return
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.useProgram(program)
      gl.uniformMatrix4fv(uniforms.uViewProj, false, viewProj)
      gl.uniform3f(uniforms.uBoat, boat.bottomY, boat.size, boat.z)
      gl.uniform1f(uniforms.uTime, time)
      gl.uniform1f(uniforms.uOpacity, opacity)
      bindWater(gl, uniforms, water)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.uniform1i(uniforms.uFrame, 0)
      gl.bindVertexArray(quad.vao)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    },
    dispose() {
      deleteVertexArray(gl, quad)
      gl.deleteTexture(texture)
      gl.deleteProgram(program)
    },
  }
}

export type Ferryman = ReturnType<typeof createFerryman>
