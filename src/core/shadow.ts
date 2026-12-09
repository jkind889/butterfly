import type { Ctx } from './types';

/**
 * Sun shadows for CUSTOM shaders (water, spray, volumetric light, cloth …).
 * Standard three.js materials get shadows from the DirectionalLight as usual.
 *
 * OWNER: the light module. This scaffold version is a stub that reports "fully lit" —
 * the light module replaces the GLSL body and feeds `ctx.u.sunShadowMap` / `ctx.u.sunShadowMatrix`.
 * The signature below is the contract and must not change.
 *
 *   uniforms: { ...sunShadowUniforms(ctx) }
 *   fragment: SUN_SHADOW_GLSL + ` ... float lit = sunShadow(worldPos); `   // 1 = in sun, 0 = in shadow
 */
export const SUN_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uSunShadowMap;
uniform mat4 uSunShadowMatrix;
float sunShadow(vec3 worldPos){
  return 1.0;
}
`;

export function sunShadowUniforms(ctx: Ctx) {
  return {
    uSunShadowMap: ctx.u.sunShadowMap,
    uSunShadowMatrix: ctx.u.sunShadowMatrix,
  };
}
