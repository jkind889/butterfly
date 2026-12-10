import * as THREE from 'three';
import { CANOPY, ROTUNDA } from './layout';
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
  /** sun-side rim: colour × intensity of the light caught by silhouettes turned toward a low sun */
  uFxRim: { value: THREE.Color };
}

const registry = new WeakMap<Ctx, WorldFxUniforms>();
export function worldFxUniforms(ctx: Ctx): WorldFxUniforms {
  let u = registry.get(ctx);
  if (!u) {
    u = {
      uFxBounce: { value: new THREE.Color(1.2, 1.15, 1.05) },
      uFxFloorBounce: { value: new THREE.Color(0.35, 0.32, 0.45) },
      uFxRim: { value: new THREE.Color(0, 0, 0) },
    };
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
uniform vec3 uFxRim;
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
// Soft dappled light reflected off a rippled sheet of water, as seen on a nearby surface: two drifting octaves of
// smooth noise thresholded into soft blobs (no ridges → no "scribble" filaments). Mean ≈ 1, range ≈ 0.25..2.5.
// \`p\` is in metres on the water plane, \`f\` the feature frequency (per metre), \`t\` time.
float fxDapple(vec2 p, float f, float t){
  vec2 q = p * f;
  float a = fxNoise(q + vec2(t * 0.61, t * 0.37));
  float b = fxNoise(mat2(0.8, -0.6, 0.6, 0.8) * q * 1.43 + vec2(-t * 0.45, t * 0.52) + 5.2);
  float c = fxNoise(mat2(0.28, 0.96, -0.96, 0.28) * q * 2.31 + vec2(t * 0.9, t * 0.2) + 11.7);
  float m = a * 0.45 + b * 0.35 + c * 0.2;
  float d = smoothstep(0.44, 0.74, m);
  return 0.25 + 2.2 * d * d;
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
  float r = length(vFxWorld.xz);
  // sky occlusion under the canopy: the hemisphere / env ambient assumes open sky, but under the slab a point sees
  // mostly soffit and walls, with sky only through the oculus overhead and the open front. Without this the floor
  // in shade is nearly as bright as the floor in sun and the shadow pattern washes out.
  {
    float under = (1.0 - smoothstep(${(CANOPY.outerR - 0.4).toFixed(2)}, ${(CANOPY.outerR + 0.8).toFixed(2)}, r))
                * (1.0 - smoothstep(${(CANOPY.soffitIn - 0.2).toFixed(2)}, ${(CANOPY.soffitIn + 0.6).toFixed(2)}, vFxWorld.y));
    float upw = clamp(fxN.y, 0.0, 1.0);
    float inDrum = 1.0 - smoothstep(${(ROTUNDA.gallery2.r - 1.0).toFixed(2)}, ${(ROTUNDA.gallery2.r + 0.5).toFixed(2)}, r);
    float kUp = mix(0.7, 0.45, inDrum);
    float facingOut = clamp(fxN.z / max(length(fxN.xz), 1e-3), 0.0, 1.0) * (1.0 - upw);  // turned toward the open front
    float kSide = mix(0.45, 0.1, facingOut);
    float occ = under * mix(kSide, kUp, upw) * (1.0 - clamp(-fxN.y, 0.0, 1.0));
    reflectedLight.indirectDiffuse *= 1.0 - occ;
    reflectedLight.indirectSpecular *= 1.0 - occ * 0.85;
  }
  // floor bounce: pale stage + water throw light up onto walls, column, and the canopy underside
  float nearSet = 1.0 - smoothstep(13.0, 22.0, r);
  float up = clamp(-fxN.y, 0.0, 1.0);
  float side = (1.0 - abs(fxN.y)) * (1.0 - smoothstep(0.0, 6.0, vFxWorld.y));
  reflectedLight.indirectDiffuse += fxAlbedo * uFxFloorBounce * (0.8 * up + 0.45 * side) * nearSet;
  // sun-side rim: faces seen edge-on that are turned (even slightly) toward a low sun catch a bright glancing edge,
  // strongest when looking into the light. Gated by the shadow map a little way toward the sun, so only silhouettes
  // that are actually open to the sun light up (not the far side of a rock under the canopy).
  if (dot(uFxRim, vec3(1.0)) > 0.0){
    vec3 V = normalize(cameraPosition - vFxWorld);
    float nv = clamp(dot(fxN, V), 0.0, 1.0);
    float edge = (1.0 - nv) * (1.0 - nv);
    float toward = clamp(dot(-V, uFxSunDir) * 0.6 + 0.4, 0.0, 1.0);
    float face = clamp(dot(fxN, uFxSunDir) + 0.35, 0.0, 1.0);
    float rimAmt = edge * toward * face;
    if (rimAmt > 0.003){
      float open = fxSunShadowHard(vFxWorld + uFxSunDir * 0.8 + fxN * 0.08);
      reflectedLight.directDiffuse += (fxAlbedo * 0.7 + 0.03) * uFxRim * rimAmt * open;
    }
  }
  #if defined(FX_WATER_BOUNCE) && !defined(FX_NO_WB)
  {
    // Sunlight mirrored up off the water. For this point, walk back along the reflected sun ray to the water plane,
    // and look at the real simulation there: the caustics texture (focus from surface curvature, ~10 cm texels)
    // carries the kicks and wakes; fine drifting dapples add the sub-texel glitter calm water still throws.
    vec3 L = uFxSunDir;
    vec3 R = normalize(vec3(-L.x, L.y, -L.z)); // sun ray after reflection, travelling upward
    float h = vFxWorld.y - uFxWaterBounds.w;
    float facing = dot(fxN, -R);
    // screen footprint of the water-plane position this pixel maps to (derivatives taken outside the branch)
    float fxFoot = length(fwidth(vFxWorld.xz - R.xz / max(R.y, 0.03) * vFxWorld.y));
    float s = min(h / max(R.y, 0.03), 40.0);         // throw distance from the water to this point
    // strongest within a few metres of the waterline; only a faint, broad wash reaches the canopy soffit
    float fade = (0.05 + 0.95 * exp(-h * 0.55)) * exp(-s * 0.05) * smoothstep(0.02, 0.15, h);
    // grazing sun → stronger mirror reflection (Fresnel-ish), boosted for art direction
    float fres = 0.5 + 0.5 * pow(1.0 - clamp(L.y, 0.0, 1.0), 3.0);
    float wgt = fade * fres * facing;
    // skip the texture work where the result would be invisible (high walls, soffits, faces turned away)
    if (h > 0.02 && R.y > 0.03 && wgt > 0.03){
      vec3 W = vFxWorld - R * s;                     // where the light left the water
      vec2 wuv = fxWaterUv(W.xz);
      float dom = fxDomain(wuv);
      vec4 ws = texture2D(uFxWaterState, wuv) * dom;
      // the surface tilt deflects the reflected ray by twice its slope; over a throw of s that displaces the light
      vec2 du = 1.5 / vec2(textureSize(uFxWaterState, 0));
      vec2 slope = (vec2(texture2D(uFxWaterState, wuv + vec2(du.x, 0.0)).r, texture2D(uFxWaterState, wuv + vec2(0.0, du.y)).r) * dom - ws.r)
                 / (du / uFxWaterBounds.z);
      vec2 shift = clamp(2.0 * slope * s, vec2(-1.5), vec2(1.5));
      // caustic focus, blurred more the farther the light travels (the image of a ripple spreads with distance)
      float blur = (0.04 + 0.03 * s) * uFxWaterBounds.z;
      vec2 cuv = wuv + shift * uFxWaterBounds.z;
      float focus = 0.5 * (texture2D(uFxCaustics, cuv + vec2(blur, 0.6 * blur)).r + texture2D(uFxCaustics, cuv - vec2(blur, 0.6 * blur)).r);
      focus = mix(1.0, focus, dom);
      // fine dapples: frequency falls with throw distance; fade them out where they'd alias on screen
      float t = uFxTime;
      float f = 5.5 / (1.0 + 0.35 * s);
      vec2 dp = W.xz + shift;
      float aa = 1.0 - smoothstep(0.35, 0.8, fxFoot * f);
      float dap = mix(1.0, fxDapple(dp, f, t * 1.3), aa * (1.0 - smoothstep(4.0, 14.0, s)) * 0.85);
      float energy = pow(clamp(focus, 0.0, 4.0), 1.5) * dap * (1.0 - 0.75 * clamp(ws.a, 0.0, 1.0));
      float lit = fxSunShadowHard(W + vec3(0.0, 0.03, 0.0));
      reflectedLight.directDiffuse += fxAlbedo * uFxBounce * (energy * lit * wgt * smoothstep(0.03, 0.06, wgt));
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
 *  - sunlight reflected off the water: for each point, walk back along the sun's mirror direction to the water
 *    plane and read the simulation there — the caustics focus texture (blurred with throw distance), the surface
 *    slope (which deflects the reflected light, so kicks visibly throw it around) and foam — plus fine drifting soft
 *    dapples for calm-water shimmer; gated by the sun shadow at that water point, strongest within a few metres of
 *    the waterline and only a faint broad wash at soffit height;
 *  - a darker, glossier wet band just above the (moving) waterline on vertical surfaces;
 *  - floor bounce: warm/cool light thrown up from the pale stage onto walls and the canopy underside;
 *  - sky occlusion under the canopy (analytic, from layout): sky ambient and sky reflections are dimmed under the
 *    slab, so the floor's shade is darker than its sunlit patches and the sun pattern reads;
 *  - sun-side rim: silhouettes turned toward a low sun catch a glancing edge (gated by the shadow map).
 * Dev: a material define FX_NO_WB compiles the water bounce out (used to measure its cost).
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
      uFxRim: fx.uFxRim,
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
