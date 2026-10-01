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

/** Spray: drops that lift off the crests and fade within a few seconds. */
const SPRAY_COUNT = 1000
/**
 * Ascenders: particles that leave the river and rise all the way out of the top of the frame. They're only
 * born behind the boat, so they rise past the ferryman's silhouette instead of speckling across him.
 */
const ASCENDER_COUNT = 120
const ASCENDER_NEAR_Z = -12
/** Share of ascenders that glow, and how much wider their halo is than the dot. */
const GLOW_SHARE = 0.35
const GLOW_SPREAD = 5
/** Share of ascenders drawn pure white rather than the river's cool tint. */
const WHITE_SHARE = 0.4
const NEAR_Z = -7
const FAR_Z = -45
const DEPTH_CURVE = 0.9
const SEED = 0x57f1

const VERTEX = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec4 aRiser; // lane 0..1, world z, random seed, kind (0 spray, 1 ascender)
${POINT_VERTEX_GLSL}
${WAVES_GLSL}
void main() {
  float z = aRiser.y;
  float seed = aRiser.z;
  bool ascender = aRiser.w > 0.5;

  // Each particle loops through lives: born on the surface, rises, fades out, and is reborn somewhere new.
  float period = ascender ? mix(12.0, 25.0, seed) : mix(2.0, 4.0, seed);
  float cycle = uTime / period + seed * 17.0;
  float life = fract(cycle);
  float lane = fract(aRiser.x + floor(cycle) * 0.618034);
  float x = laneX(lane, z, ascender ? uFlow * 0.3 : uFlow);
  float crest = swell(vec2(x, z), uTime).y / SWELL_REACH;
  float stirred = disturbance(vec2(x, z), uTime);
  float surface = waveHeight(vec2(x, z), uTime);

  float y;
  float alpha;
  float worldSize;
  if (ascender) {
    // Climb from the surface to just past the top edge of the screen at this depth, swaying as it goes.
    float top = uEyeY - z * uTopEdgeSlope + 0.5;
    y = mix(surface, top, life);
    x += 0.2 * sin(uTime * 0.6 + seed * 40.0);
    alpha = smoothstep(0.0, 0.08, life) * (1.0 - smoothstep(0.85, 1.0, life)) * mix(1.0, 0.45, life);
    worldSize = 0.075;
  } else {
    // Ease out like thrown spray, only off the crests and where the boat stirs the water.
    float height = mix(0.25, 1.0, fract(seed * 7.13));
    y = surface + height * (1.0 - (1.0 - life) * (1.0 - life));
    float source = max(smoothstep(0.3, 0.9, crest), smoothstep(0.01, 0.04, stirred));
    alpha = smoothstep(0.0, 0.1, life) * (1.0 - smoothstep(0.35, 1.0, life)) * source * 1.3;
    worldSize = 0.05;
  }

  gl_Position = uViewProj * vec4(x, y, z, 1.0);
  float size = worldSize * uPixelsPerUnit / gl_Position.w;
  float dotSize = clamp(size, 1.0, uMaxPointSize);
  // Some of the ascenders glow: the same crisp dot at the centre of a wider sprite that carries a soft halo.
  bool glows = ascender && fract(seed * 23.17) < ${GLOW_SHARE.toFixed(3)};
  gl_PointSize = glows ? dotSize * ${GLOW_SPREAD.toFixed(1)} : dotSize;
  vSize = dotSize;
  vGlow = glows ? ${(1 / GLOW_SPREAD).toFixed(3)} : 0.0;
  vWhite = ascender && fract(seed * 31.7) < ${WHITE_SHARE.toFixed(3)} ? 1.0 : 0.0;
  float twinkle = 0.75 + 0.25 * sin(uTime * 2.3 + seed * 90.0);
  vBrightness = alpha * twinkle * min(size, 1.0);
}
`

/** How many of each kind to draw. The landing uses the defaults; the calm ground behind the app draws fewer. */
export interface RiserCounts {
  spray: number
  ascenders: number
}

export function createRisers(
  gl: WebGL2RenderingContext,
  boatZ: number,
  counts: RiserCounts = { spray: SPRAY_COUNT, ascenders: ASCENDER_COUNT },
) {
  const program = createProgram(gl, VERTEX, POINT_FRAGMENT)
  const uniforms = uniformLocations(gl, program, POINT_UNIFORM_NAMES)
  const points = createVertexArray(gl, 4)
  const data = riserPoints(counts)
  fillVertexArray(gl, points, data)
  const total = counts.spray + counts.ascenders
  // Sorted near → far, like the river, so risers in front of the boat draw over it.
  let nearCount = 0
  while (nearCount < total && data[nearCount * 4 + 1] > boatZ) nearCount++

  function draw(frame: PointFrame, first: number, count: number) {
    gl.blendFunc(gl.ONE, gl.ONE)
    bindPointProgram(gl, program, uniforms, frame)
    gl.bindVertexArray(points.vao)
    gl.drawArrays(gl.POINTS, first, count)
  }

  return {
    drawFar: (frame: PointFrame) => draw(frame, nearCount, total - nearCount),
    drawNear: (frame: PointFrame) => draw(frame, 0, nearCount),
    dispose() {
      deleteVertexArray(gl, points)
      gl.deleteProgram(program)
    },
  }
}

export type Risers = ReturnType<typeof createRisers>

function riserPoints({ spray, ascenders }: RiserCounts): Float32Array {
  const random = mulberry32(SEED)
  const total = spray + ascenders
  const data = new Float32Array(total * 4)
  for (let i = 0; i < total; i++) {
    data[i * 4] = random()
    data[i * 4 + 1] = stratifiedDepth(i, total, random(), NEAR_Z, FAR_Z, DEPTH_CURVE)
    data[i * 4 + 2] = random()
  }
  // Promote an even spread of the particles behind ASCENDER_NEAR_Z to ascenders.
  const firstBehind = data.findIndex((value, index) => index % 4 === 1 && value < ASCENDER_NEAR_Z) / 4
  if (firstBehind < 0 || ascenders === 0) return data
  const stride = (total - firstBehind) / ascenders
  for (let k = 0; k < ascenders; k++) data[Math.floor(firstBehind + k * stride) * 4 + 3] = 1
  return data
}
