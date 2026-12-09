import type { Ctx } from './types';

/**
 * Sun shadows for CUSTOM shaders (water, spray, volumetric light, cloth …).
 * Standard three.js materials get shadows from the DirectionalLight as usual.
 *
 * OWNER: the light module. It feeds `ctx.u.sunShadowMap` (the sun's depth texture) and `ctx.u.sunShadowMatrix`
 * (world → shadow UV + depth, with a small depth bias already folded in) every frame, before anything renders.
 *
 *   uniforms: { ...sunShadowUniforms(ctx) }
 *   fragment: SUN_SHADOW_GLSL + ` ... float lit = sunShadow(worldPos); `   // 1 = in sun, 0 = in shadow
 *
 * three r187 stores PCF shadow maps as a DEPTH texture with hardware comparison (LessEqual, linear filtering),
 * so the map is a `sampler2DShadow`: each `texture(map, vec3(uv, depth))` is already a bilinear 4-tap PCF.
 * `sunShadow()` takes 6 rotated Vogel-disk taps (~1.8 texels) on top for a soft, stable penumbra.
 * `sunShadowHard()` is a single filtered tap (cheap; fine for spray, volumetrics, blurred effects).
 * Both work in vertex and fragment shaders. Outside the shadow frustum they return 1 (lit).
 */
export function sunShadowGLSL(map: string, matrix: string, fn = 'sunShadow') {
  return /* glsl */ `
uniform sampler2DShadow ${map};
uniform mat4 ${matrix};
vec3 ${fn}Coord(vec3 worldPos){
  vec4 sc = ${matrix} * vec4(worldPos, 1.0);
  return sc.xyz / sc.w;
}
float ${fn}Hard(vec3 worldPos){
  vec3 c = ${fn}Coord(worldPos);
  if (c.x <= 0.0 || c.x >= 1.0 || c.y <= 0.0 || c.y >= 1.0 || c.z >= 1.0) return 1.0;
  return texture(${map}, c);
}
float ${fn}(vec3 worldPos){
  vec3 c = ${fn}Coord(worldPos);
  if (c.x <= 0.0 || c.x >= 1.0 || c.y <= 0.0 || c.y >= 1.0 || c.z >= 1.0) return 1.0;
  vec2 texel = 1.8 / vec2(textureSize(${map}, 0));
  // rotation from a world-space hash: stable under camera motion, usable in any shader stage
  vec3 h3 = fract(worldPos * vec3(.1031, .1030, .0973) * 37.0);
  h3 += dot(h3, h3.yzx + 33.33);
  float phi = fract((h3.x + h3.y) * h3.z) * 6.2831853;
  float s = 0.0;
  for (int i = 0; i < 6; i++){
    float r = sqrt((float(i) + 0.5) / 6.0);
    float th = float(i) * 2.39996323 + phi;
    s += texture(${map}, vec3(c.xy + vec2(cos(th), sin(th)) * r * texel, c.z));
  }
  return s / 6.0;
}
`;
}

export const SUN_SHADOW_GLSL = sunShadowGLSL('uSunShadowMap', 'uSunShadowMatrix');

export function sunShadowUniforms(ctx: Ctx) {
  return {
    uSunShadowMap: ctx.u.sunShadowMap,
    uSunShadowMatrix: ctx.u.sunShadowMatrix,
  };
}
