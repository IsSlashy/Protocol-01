import { MAX_RIPPLES } from './stroke'

/** Per-frame state of the water that every surface-following shader needs. */
export interface WaterFrame {
  /** Distance the river has carried past the boat so far (world units). */
  flow: number
  /** MAX_RIPPLES × (x in the water's frame = world x − flow at birth, world z, birth time, strength). */
  ripples: Float32Array
  /** Bow x, boat z, and wake strength (boat speed relative to its gliding speed). */
  wake: readonly [number, number, number]
}

/**
 * Gerstner swells: the physically based model of water waves. Each is (direction x, direction z, wavelength,
 * amplitude) in world units (1 unit ≈ 1.35 m); deep-water dispersion sets its speed, so longer waves run faster.
 * Most roll toward the viewer, so their crests read as ridges across the screen; some chop runs downstream.
 */
const SWELLS = [
  [0.25, 1.0, 5.0, 0.09],
  [-0.5, 1.0, 3.3, 0.06],
  [0.6, 1.0, 2.1, 0.04],
  [1.0, 0.35, 1.4, 0.025],
  [-0.3, 1.0, 0.9, 0.015],
] as const
/** World units per second² (9.8 m/s² at 1 unit ≈ 1.35 m). */
const GRAVITY = 7.3
const STEEPNESS = 0.6
/** Points along the hull the boat's heave averages over. */
const HULL_SAMPLES = 9

/** Height of the swells at a world position (the JS twin of the GLSL `swell(...).y * swellAmplitude(z)`). */
export function swellHeight(x: number, z: number, t: number, flow: number) {
  let height = 0
  for (const [dx, dz, wavelength, amplitude] of SWELLS) {
    const k = (2 * Math.PI) / wavelength
    const along = (dx * (x - flow) + dz * z) / Math.hypot(dx, dz)
    height += amplitude * Math.sin(k * along - Math.sqrt(GRAVITY * k) * t)
  }
  return height * swellAmplitude(z)
}

/**
 * How far the floating boat rises above mean water level: the average surface height along its keel. A boat
 * rides waves longer than itself and bridges shorter chop, which this averaging reproduces.
 */
export function hullHeave(bowX: number, sternX: number, z: number, t: number, flow: number) {
  let sum = 0
  for (let i = 0; i < HULL_SAMPLES; i++) {
    sum += swellHeight(bowX + ((sternX - bowX) * i) / (HULL_SAMPLES - 1), z, t, flow)
  }
  return sum / HULL_SAMPLES
}

function swellAmplitude(z: number) {
  const t = Math.min(1, Math.max(0, (-z - 12) / 48))
  return 1 + 2 * t * t * (3 - 2 * t)
}

const glslFloat = (value: number) => value.toFixed(4)

export const WATER_UNIFORM_NAMES = ['uFlow', 'uRipples', 'uWake'] as const
type WaterUniforms = Record<(typeof WATER_UNIFORM_NAMES)[number], WebGLUniformLocation | null>

export function bindWater(gl: WebGL2RenderingContext, uniforms: WaterUniforms, water: WaterFrame) {
  gl.uniform1f(uniforms.uFlow, water.flow)
  gl.uniform4fv(uniforms.uRipples, water.ripples)
  gl.uniform3f(uniforms.uWake, ...water.wake)
}

/**
 * GLSL for the water surface, shared by the river particles, the risers and the ferryman's waterline mask so
 * they always agree:
 * - `swell(xz, t)`: Gerstner swells carried downstream by the flow: (sideways displacement, height)
 * - `swellAmplitude(z)`: how tall the swells stand at a depth
 * - `disturbance(xz, t)`: what the boat does to the water: its wake and the pole's rings
 * - `waveHeight(xz, t)`: the actual surface height
 */
export const WAVES_GLSL = /* glsl */ `
#define MAX_RIPPLES ${MAX_RIPPLES}
uniform float uFlow;
uniform vec4 uRipples[MAX_RIPPLES];
uniform vec3 uWake;

// Gerstner swells; see SWELLS in waves.ts.
const float GRAVITY = ${glslFloat(GRAVITY)};
const float STEEPNESS = ${glslFloat(STEEPNESS)};
const float SWELL_REACH = 0.18; // typical crest height, for shading
#define SWELL_COUNT ${SWELLS.length}
const vec4 SWELLS[SWELL_COUNT] = vec4[SWELL_COUNT](
  ${SWELLS.map((swell) => `vec4(${swell.map(glslFloat).join(', ')})`).join(',\n  ')}
);

// Returns (sideways displacement, height). Water particles circle as each wave passes; the displacement is kept
// to x so particles never cross the boat's plane (the near/far draw split depends on it).
vec2 swell(vec2 xz, float t) {
  vec2 p = xz - vec2(uFlow, 0.0);
  vec2 result = vec2(0.0);
  for (int i = 0; i < SWELL_COUNT; i++) {
    vec2 direction = normalize(SWELLS[i].xy);
    float k = 6.2831853 / SWELLS[i].z;
    float phase = k * dot(direction, p) - sqrt(GRAVITY * k) * t;
    result.x += STEEPNESS / (k * float(SWELL_COUNT)) * direction.x * cos(phase);
    result.y += SWELLS[i].w * sin(phase);
  }
  return result;
}

// Distant swells run taller so their ridges still read near the horizon; ≈1 up to the boat. Mirrors the JS.
float swellAmplitude(float z) {
  return 1.0 + 2.0 * smoothstep(12.0, 60.0, -z);
}

// Kelvin wake: a standing pattern in the boat's frame (the water flows through it). Arms leave the bow at
// ±19.47° and trail downstream, feathered with diverging crests, with transverse waves inside the V.
float wake(vec2 xz) {
  vec2 d = xz - uWake.xy;
  float bow = exp(-(d.x * d.x * 4.0 + d.y * d.y * 6.0)); // water heaped against the bow
  if (d.x <= 0.0) return uWake.z * 0.12 * bow;
  float side = abs(d.y);
  float spread = d.x * 0.3541;
  float width = 0.12 + 0.05 * d.x;
  float arm = exp(-pow((side - spread) / width, 2.0));
  float inside = 1.0 - smoothstep(spread - width, spread + width, side);
  float divergent = arm * (0.55 + 0.45 * cos(d.x * 5.0 - side * 3.0));
  float transverse = inside * 0.5 * cos(d.x * 3.2);
  return uWake.z * (0.12 * bow + 0.1 * exp(-d.x / 9.0) * (divergent + transverse));
}

// Rings from the pole: each spreads from where the shaft dragged through the surface, drifting downstream
// with the current, its crests trailing the front, fading with age and thinning as it widens.
float ripples(vec2 xz, float t) {
  float h = 0.0;
  for (int i = 0; i < MAX_RIPPLES; i++) {
    vec4 ring = uRipples[i];
    float age = t - ring.z;
    if (ring.w <= 0.0 || age < 0.0 || age > 2.5) continue;
    float radius = length(xz - vec2(ring.x + uFlow, ring.y));
    float behindFront = radius - 0.9 * age;
    float envelope = exp(-pow(behindFront / (0.08 + 0.12 * age), 2.0));
    h += ring.w * 0.16 * envelope * cos(behindFront * 9.0) * exp(-age * 1.4) / (1.0 + 2.0 * radius);
  }
  return h;
}

float disturbance(vec2 xz, float t) {
  return wake(xz) + ripples(xz, t);
}

float waveHeight(vec2 xz, float t) {
  return swell(xz, t).y * swellAmplitude(xz.y) + disturbance(xz, t);
}
`
