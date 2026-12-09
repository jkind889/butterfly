import * as THREE from 'three';
import { sunShadowGLSL } from './shadow';
import type { Ctx } from './types';

export interface WorldFxOptions {
  /** receives light bounced off the moving water (rippling caustic light on walls and soffits). default true */
  waterBounce?: boolean;
  /** darker, glossier band near the waterline + splash-wet look. default true */
  wetness?: boolean;
}

/**
 * Uniforms owned by the light module that only enhanced materials read (beyond SharedUniforms).
 * One set per Ctx; the light module writes them every frame via `worldFxUniforms(ctx)`.
 */
export interface WorldFxUniforms {
  /** colour × intensity of sunlight bounced off the water (already includes the sun colour) */
  uFxBounce: { value: THREE.Color };
  /** light thrown up from the pale floor / water onto walls and soffits */
  uFxFloorBounce: { value: THREE.Color };
}

const registry = new WeakMap<Ctx, WorldFxUniforms>();
export function worldFxUniforms(ctx: Ctx): WorldFxUniforms {
  let u = registry.get(ctx);
  if (!u) {
    u = { uFxBounce: { value: new THREE.Color(1.2, 1.15, 1.05) }, uFxFloorBounce: { value: new THREE.Color(0.35, 0.32, 0.45) } };
    registry.set(ctx, u);
  }
  return u;
}

const VERT_PARS = /* glsl */ `
varying vec3 vFxWorld;
`;
const VERT_MAIN = /* glsl */ `
{
  vec4 fxW = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    fxW = batchingMatrix * fxW;
  #endif
  #ifdef USE_INSTANCING
    fxW = instanceMatrix * fxW;
  #endif
  vFxWorld = (modelMatrix * fxW).xyz;
}
`;

const FRAG_PARS = /* glsl */ `
varying vec3 vFxWorld;
uniform vec3 uFxSunDir;
uniform vec3 uFxBounce;
uniform vec3 uFxFloorBounce;
uniform float uFxTime;
uniform sampler2D uFxWaterState;
uniform sampler2D uFxCaustics;
uniform vec4 uFxWaterBounds;
${sunShadowGLSL('uFxShadowMap', 'uFxShadowMatrix', 'fxSunShadow')}
vec2 fxWaterUv(vec2 xz){ return (xz - uFxWaterBounds.xy) * uFxWaterBounds.z; }
float fxDomain(vec2 uv){ vec2 d = min(uv, 1.0 - uv); return smoothstep(0.0, 0.06, min(d.x, d.y)); }
float fxHash(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float fxNoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(fxHash(i), fxHash(i + vec2(1, 0)), f.x), mix(fxHash(i + vec2(0, 1)), fxHash(i + vec2(1, 1)), f.x), f.y);
}
// Procedural caustic web (bright filaments where three warped ridge families cross), animated.
// Translation-invariant; mean ≈ 0.32, peaks ≈ 3.
float fxCausticPattern(vec2 p, float t){
  vec2 w = p + 0.55 * vec2(sin(p.y * 1.7 + t * 1.1) + sin(p.y * 0.6 - t * 0.7), sin(p.x * 1.5 - t * 0.9) + sin(p.x * 0.7 + t * 0.6));
  float r = pow(1.0 - abs(sin(w.x * 1.6 + t * 0.5)), 6.0)
          + pow(1.0 - abs(sin(dot(w, vec2(-0.5, 0.866)) * 1.6 - t * 0.4)), 6.0)
          + pow(1.0 - abs(sin(dot(w, vec2(-0.5, -0.866)) * 1.6 + t * 0.3)), 6.0);
  return r * r * 1.6;
}
`;

/** after <roughnessmap_fragment>: diffuseColor and roughnessFactor exist, lighting not yet evaluated */
const FRAG_WET = /* glsl */ `
#ifdef FX_WETNESS
{
  vec3 gN = normalize(cross(dFdx(vFxWorld), dFdy(vFxWorld)));
  vec2 wuv = fxWaterUv(vFxWorld.xz);
  vec4 ws = texture2D(uFxWaterState, wuv) * fxDomain(wuv);
  float surf = uFxWaterBounds.w + ws.r;
  float above = vFxWorld.y - surf;
  float n = fxNoise(vec2(vFxWorld.x + vFxWorld.z, vFxWorld.x - vFxWorld.z) * 0.9);
  // band height: wetter where the water is churned (foam) or moving fast
  float band = 0.14 + 0.16 * n + 0.6 * ws.a + 0.06 * length(ws.gb);
  float wet = 1.0 - smoothstep(0.0, band, above);
  wet *= wet;
  wet *= 1.0 - smoothstep(0.55, 0.9, abs(gN.y)); // floors and soffits stay as they are
  wet *= step(-1.2, above);
  diffuseColor.rgb *= mix(1.0, 0.68, wet);
  roughnessFactor = mix(roughnessFactor, 0.1, wet * 0.9);
}
#endif
`;

/** after <lights_fragment_end>: add light bounced off the water and floor */
const FRAG_BOUNCE = /* glsl */ `
{
  vec3 fxN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
  vec3 fxAlbedo = material.diffuseContribution;
  // floor bounce: pale stage + water throw light up onto walls, column, and the canopy underside
  float r = length(vFxWorld.xz);
  float nearSet = 1.0 - smoothstep(13.0, 22.0, r);
  float up = clamp(-fxN.y, 0.0, 1.0);
  float side = (1.0 - abs(fxN.y)) * (1.0 - smoothstep(0.0, 6.0, vFxWorld.y));
  reflectedLight.indirectDiffuse += fxAlbedo * uFxFloorBounce * (0.4 * up + 0.45 * side) * nearSet;
  #ifdef FX_WATER_BOUNCE
  {
    vec3 L = uFxSunDir;
    vec3 R = normalize(vec3(-L.x, L.y, -L.z)); // sunlight after mirror reflection off the water (travelling upward)
    float h = vFxWorld.y - uFxWaterBounds.w;
    float facing = dot(fxN, -R);
    if (h > 0.02 && R.y > 0.03 && facing > 0.0){
      float s = h / R.y;                            // path length from the water to this point
      vec3 W = vFxWorld - R * s;                    // where on the water the light bounced
      vec2 wuv = fxWaterUv(W.xz);
      float dom = fxDomain(wuv);
      vec4 ws = texture2D(uFxWaterState, wuv) * dom;
      float focus = mix(1.0, texture2D(uFxCaustics, wuv).r, dom);
      // ripple slopes bend the reflected rays: shift the lookup proportionally to the throw distance
      vec2 p = W.xz + ws.gb * 0.06 * s;
      float spread = 1.0 + s * 0.07;                // caustics blur & grow with distance
      float t = uFxTime * 0.6;
      vec2 cp = p * (2.6 / spread) + vec2(13.1, 7.7);
      float pat = fxCausticPattern(cp, t);
      // fade contrast where the pattern would alias (screen-space footprint) and with throw distance
      float aa = clamp(1.4 - length(fwidth(cp)) * 1.2, 0.0, 1.0) * (1.0 - smoothstep(3.0, 17.0, s));
      pat = mix(0.32, pat, aa);
      pat *= 0.45 + 1.1 * fxNoise(p * 0.35 + vec2(t * 0.11, -t * 0.07));
      float energy = pat * pow(max(focus, 0.0), 1.6) * (1.0 - ws.a * 0.7);
      float lit = fxSunShadowHard(W + vec3(0.0, 0.03, 0.0));
      float fade = exp(-s * 0.06) * smoothstep(0.02, 0.12, h);
      // grazing sun → stronger mirror reflection (Fresnel-ish), boosted for art direction
      float fres = 0.55 + 0.45 * pow(1.0 - clamp(L.y, 0.0, 1.0), 3.0);
      reflectedLight.directDiffuse += fxAlbedo * uFxBounce * (energy * lit * fade * fres * facing);
    }
  }
  #endif
}
`;

/**
 * Hook every lit world material through this (set, rocks, cloth hardware …):
 *
 *     const plaster = enhanceMaterial(new THREE.MeshStandardMaterial({ … }), ctx);
 *
 * It patches the material (onBeforeCompile) so the surface reacts to the environment:
 *  - water-bounced caustic light: for each point, walk back along the sun's mirror direction to the water plane,
 *    read the water simulation there (focus factor + slopes + foam), gate by the sun shadow at that water point
 *    and by distance → rippling light on lower walls, column, pier and soffits;
 *  - a darker, glossier wet band just above the (moving) waterline on vertical surfaces;
 *  - floor bounce: warm/cool light thrown up from the pale stage onto walls and the canopy underside.
 * Contract: returns the same material instance; safe to call once per material; works for
 * MeshStandardMaterial and MeshPhysicalMaterial (other material types are returned untouched).
 */
export function enhanceMaterial<T extends THREE.Material>(material: T, ctx: Ctx, opts: WorldFxOptions = {}): T {
  const m = material as unknown as THREE.MeshStandardMaterial;
  if (!m.isMeshStandardMaterial) return material;
  if ((m.userData as any).__fx) return material;
  (m.userData as any).__fx = true;
  const waterBounce = opts.waterBounce !== false;
  const wetness = opts.wetness !== false;
  const fx = worldFxUniforms(ctx);
  const prev = m.onBeforeCompile;
  const prevKey = m.customProgramCacheKey;
  m.onBeforeCompile = function (shader, renderer) {
    prev.call(this, shader, renderer);
    Object.assign(shader.uniforms, {
      uFxSunDir: ctx.u.sunDir,
      uFxTime: ctx.u.time,
      uFxWaterState: ctx.u.waterState,
      uFxCaustics: ctx.u.waterCaustics,
      uFxWaterBounds: ctx.u.waterBounds,
      uFxShadowMap: ctx.u.sunShadowMap,
      uFxShadowMatrix: ctx.u.sunShadowMatrix,
      uFxBounce: fx.uFxBounce,
      uFxFloorBounce: fx.uFxFloorBounce,
    });
    const defs = `${waterBounce ? '#define FX_WATER_BOUNCE\n' : ''}${wetness ? '#define FX_WETNESS\n' : ''}`;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${VERT_MAIN}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `${defs}#include <common>\n${FRAG_PARS}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${FRAG_WET}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>\n${FRAG_BOUNCE}`);
  };
  m.customProgramCacheKey = function () {
    return `${prevKey.call(this)}|fx${waterBounce ? 1 : 0}${wetness ? 1 : 0}`;
  };
  m.needsUpdate = true;
  return material;
}
