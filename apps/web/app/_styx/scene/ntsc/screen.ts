import { createProgram, uniformLocations } from '../gl'

// One oversized triangle covers the whole screen; no vertex buffer needed.
const VERTEX = /* glsl */ `#version 300 es
const vec2 CORNERS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
  vec2 corner = CORNERS[gl_VertexID];
  vUv = corner * 0.5 + 0.5;
  gl_Position = vec4(corner, 0.0, 1.0);
}
`

const FRAGMENT = /* glsl */ `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uPicture;
uniform float uAlpha;
out vec4 outColor;
void main() {
  outColor = vec4(texture(uPicture, vUv).rgb, uAlpha);
}
`

/**
 * The NTSC stage's two ends: an offscreen picture at broadcast resolution that the scene is filmed into and read back
 * from, and the canvas the filtered picture comes back to, stretched up softly the way a TV would show it.
 */
export function createScreen(gl: WebGL2RenderingContext) {
  const program = createProgram(gl, VERTEX, FRAGMENT)
  const uniforms = uniformLocations(gl, program, ['uPicture', 'uAlpha'])
  const filmed = createTexture(gl)
  const shown = createTexture(gl)
  const framebuffer = gl.createFramebuffer()
  let width = 0
  let height = 0
  let hasPicture = false

  /** Keeps a filtered picture for the next `draw`, without drawing it. */
  function upload(pixels: ArrayBuffer, pictureWidth: number, pictureHeight: number) {
    gl.bindTexture(gl.TEXTURE_2D, shown)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, pictureWidth, pictureHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels))
    hasPicture = true
  }

  /**
   * Draws the last filtered picture over the whole canvas: opaque by default, or at `alpha` over what is already drawn
   * (the note-state blur fading in or out, ../noteState.ts).
   */
  function draw(canvasWidth: number, canvasHeight: number, alpha = 1) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, canvasWidth, canvasHeight)
    if (alpha >= 1) gl.blendFunc(gl.ONE, gl.ZERO)
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.useProgram(program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, shown)
    gl.uniform1i(uniforms.uPicture, 0)
    gl.uniform1f(uniforms.uAlpha, Math.min(1, Math.max(0, alpha)))
    gl.bindVertexArray(null)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  return {
    get width() {
      return width
    },
    get height() {
      return height
    },
    resize(nextWidth: number, nextHeight: number) {
      if (nextWidth === width && nextHeight === height) return
      width = nextWidth
      height = nextHeight
      gl.bindTexture(gl.TEXTURE_2D, filmed)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, filmed, 0)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    },
    /** Makes the offscreen picture the render target. */
    film() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.viewport(0, 0, width, height)
    },
    /** Reads the offscreen picture into `pixels` (RGBA, rows bottom-up). */
    capture(pixels: ArrayBuffer) {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels))
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    },
    /** Uploads a filtered picture and draws it over the whole canvas. */
    show(pixels: ArrayBuffer, pictureWidth: number, pictureHeight: number, canvasWidth: number, canvasHeight: number) {
      upload(pixels, pictureWidth, pictureHeight)
      draw(canvasWidth, canvasHeight)
    },
    upload,
    draw,
    /** Whether a filtered picture has been uploaded since the last `forget`. */
    get hasPicture() {
      return hasPicture
    },
    /** Drops the kept picture, so a filter opened again never shows a stale one. */
    forget() {
      hasPicture = false
    },
    dispose() {
      gl.deleteFramebuffer(framebuffer)
      gl.deleteTexture(filmed)
      gl.deleteTexture(shown)
      gl.deleteProgram(program)
    },
  }
}

export type Screen = ReturnType<typeof createScreen>

function createTexture(gl: WebGL2RenderingContext) {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return texture
}
