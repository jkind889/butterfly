import { STAGE } from './layout';

const f = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** Hash / value-noise / fbm helpers. */
export const NOISE_GLSL = /* glsl */ `
float hash11(float p){ p = fract(p * .1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2  hash22(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float hash13(vec3 p3){ p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), f.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), f.x), f.y);
}
float vnoise3(vec3 p){
  vec3 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  float a = mix(mix(hash13(i), hash13(i + vec3(1,0,0)), f.x), mix(hash13(i + vec3(0,1,0)), hash13(i + vec3(1,1,0)), f.x), f.y);
  float b = mix(mix(hash13(i + vec3(0,0,1)), hash13(i + vec3(1,0,1)), f.x), mix(hash13(i + vec3(0,1,1)), hash13(i + vec3(1,1,1)), f.x), f.y);
  return mix(a, b, f.z);
}
float fbm(vec2 p){ float a = .5, s = 0.; for (int i = 0; i < 5; i++){ s += a * vnoise(p); p = p * 2.03 + 17.7; a *= .5; } return s; }
float fbm3(vec3 p){ float a = .5, s = 0.; for (int i = 0; i < 4; i++){ s += a * vnoise3(p); p = p * 2.03 + 17.7; a *= .5; } return s; }
`;

/** `float floorHeight(vec2 xz)` — identical to layout.floorHeight(). */
export const FLOOR_GLSL = /* glsl */ `
float floorHeight(vec2 xz){
  float r = length(xz);
  return -${f(STAGE.poolDepth)} * smoothstep(${f(STAGE.radius)}, ${f(STAGE.radius + STAGE.lipWidth)}, r);
}
`;

/**
 * Sampling the water simulation from any shader.
 * Requires uniforms:  uWaterState (ctx.u.waterState)  and  uWaterBounds (ctx.u.waterBounds).
 */
export const WATER_GLSL = /* glsl */ `
uniform sampler2D uWaterState;
uniform vec4 uWaterBounds; // minX, minZ, 1/size, rest level
vec2 waterUv(vec2 xz){ return (xz - uWaterBounds.xy) * uWaterBounds.z; }
/** clip-space position for drawing into WaterAPI.splats */
vec4 waterClip(vec2 xz){ return vec4(waterUv(xz) * 2.0 - 1.0, 0.0, 1.0); }
/** 1 inside the simulated domain, fading to 0 across its outer 6% */
float waterDomainMask(vec2 uv){ vec2 d = min(uv, 1.0 - uv); return smoothstep(0.0, 0.06, min(d.x, d.y)); }
/** r = elevation above rest (m), g = vx, b = vz, a = foam. Zero outside the domain. */
vec4 waterState(vec2 xz){ vec2 uv = waterUv(xz); return texture2D(uWaterState, uv) * waterDomainMask(uv); }
float waterSurfaceY(vec2 xz){ return uWaterBounds.w + waterState(xz).r; }
`;

/** Reconstruct world position from a depth texture sample. Requires uProjInverse + uViewInverse. */
export const DEPTH_GLSL = /* glsl */ `
uniform mat4 uProjInverse;
uniform mat4 uViewInverse;
vec3 viewPosFromDepth(vec2 uv, float depth){
  vec4 clip = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 v = uProjInverse * clip;
  return v.xyz / v.w;
}
vec3 worldPosFromDepth(vec2 uv, float depth){ return (uViewInverse * vec4(viewPosFromDepth(uv, depth), 1.0)).xyz; }
`;

/** Minimal fullscreen-triangle vertex shader (use with FullscreenPass). Provides `vUv`. */
export const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
