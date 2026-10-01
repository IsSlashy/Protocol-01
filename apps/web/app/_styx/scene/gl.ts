/**
 * A WebGL2 context for a scene: opaque, no antialiasing, no depth or stencil buffer (the scenes draw back to front).
 * Throws if WebGL2 is unavailable, so the caller falls back to its still.
 */
export function webgl2(
  canvas: HTMLCanvasElement,
  powerPreference: WebGLPowerPreference = 'high-performance',
): WebGL2RenderingContext {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference,
  })
  if (!gl) throw new Error('WebGL2 is unavailable')
  return gl
}

export interface VertexArray {
  vao: WebGLVertexArrayObject
  buffer: WebGLBuffer
}

export function createProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
  const program = gl.createProgram()
  if (!program) throw new Error('WebGL could not create a program')
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource)
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`WebGL program failed to link: ${log}`)
  }
  return program
}

function compileShader(gl: WebGL2RenderingContext, type: GLenum, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('WebGL could not create a shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`WebGL shader failed to compile: ${log}`)
  }
  return shader
}

export function uniformLocations<Name extends string>(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  names: readonly Name[],
): Record<Name, WebGLUniformLocation | null> {
  return Object.fromEntries(names.map((name) => [name, gl.getUniformLocation(program, name)])) as Record<
    Name,
    WebGLUniformLocation | null
  >
}

/** A VAO whose attribute 0 reads `size` floats per vertex from its own buffer. */
export function createVertexArray(gl: WebGL2RenderingContext, size: number): VertexArray {
  const vao = gl.createVertexArray()
  const buffer = gl.createBuffer()
  if (!vao || !buffer) throw new Error('WebGL could not create a vertex array')
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, size, gl.FLOAT, false, 0, 0)
  gl.bindVertexArray(null)
  return { vao, buffer }
}

export function fillVertexArray(gl: WebGL2RenderingContext, { buffer }: VertexArray, data: Float32Array) {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
}

export function deleteVertexArray(gl: WebGL2RenderingContext, { vao, buffer }: VertexArray) {
  gl.deleteVertexArray(vao)
  gl.deleteBuffer(buffer)
}
