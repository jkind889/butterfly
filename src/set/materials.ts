import * as THREE from 'three';
import { CANOPY, ROTUNDA, STAGE, WATER_LEVEL } from '../core/layout';
import { NOISE_GLSL } from '../core/glsl';
import { enhanceMaterial } from '../core/materialFx';
import type { Ctx } from '../core/types';

/**
 * Set materials. Albedo only (no baked light or sky colour) — the light module's two presets drive the look.
 * Each material gets a small world-space procedural patch (mottling, staining, joints, bump) and is then routed
 * through enhanceMaterial() for water-bounce light + wetness.
 */

const VERT_PARS = /* glsl */ `
varying vec3 vSetPos;
varying vec3 vSetNrm;
`;
const VERT_MAIN = /* glsl */ `
{
  vec4 sw = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    sw = instanceMatrix * sw;
  #endif
  vSetPos = (modelMatrix * sw).xyz;
  vSetNrm = normalize(mat3(modelMatrix) * objectNormal);
}
`;

const FRAG_COMMON = /* glsl */ `
varying vec3 vSetPos;
varying vec3 vSetNrm;
${NOISE_GLSL}
// perturb a view-space normal by the screen-space gradient of a scalar height (three's perturbNormalArb)
vec3 setBump(vec3 surfPos, vec3 surfNorm, float h, float scale){
  vec3 vSigmaX = dFdx(surfPos);
  vec3 vSigmaY = dFdy(surfPos);
  vec3 vN = surfNorm;
  vec3 R1 = cross(vSigmaY, vN);
  vec3 R2 = cross(vN, vSigmaX);
  float fDet = dot(vSigmaX, R1);
  vec2 dH = vec2(dFdx(h), dFdy(h)) * scale;
  vec3 vGrad = sign(fDet) * (dH.x * R1 + dH.y * R2);
  return normalize(abs(fDet) * surfNorm - vGrad);
}
float setRidge(float v, float w){ return 1.0 - smoothstep(0.0, w, abs(v - 0.5)); }
`;

/** plaster / stone: mottling, vertical rain streaks, tide line, a few hairline cracks */
const FRAG_PLASTER_COLOR = /* glsl */ `
{
  vec3 p = vSetPos;
  float mott = vnoise3(p * 0.55) * 0.6 + vnoise3(p * 1.4 + 7.0) * 0.4 - 0.5;
  float fine = vnoise3(p * 7.0) - 0.5;
  float streak = vnoise3(vec3(p.x * 2.6, p.y * 0.18, p.z * 2.6)) * 0.65 + vnoise3(vec3(p.x * 6.3, p.y * 0.42, p.z * 6.3)) * 0.35 - 0.5;
  float lowMask = 1.0 - smoothstep(0.4, 4.5, p.y);
  float vert = 1.0 - abs(vSetNrm.y);
  // tide line: water staining that rises a little above the present waterline, with a ragged top
  vec2 tq = vec2(p.x + p.z, p.x - p.z);
  float tideTop = ${WATER_LEVEL.toFixed(3)} + 0.42 + 0.22 * (vnoise(tq * 0.7) * 0.65 + vnoise(tq * 1.9) * 0.35);
  float tide = (1.0 - smoothstep(tideTop - 0.08, tideTop, p.y)) * vert;
  float saltLine = setRidge(clamp((p.y - tideTop) * 6.0 + 0.5, 0.0, 1.0), 0.18) * vert;
  // hairline cracks: thin ridges of a warped noise, only in a few patches
  vec3 cq = p * vec3(0.9, 0.55, 0.9);
  float cn = vnoise3(cq + vnoise3(p * 1.7) * 0.6) * 0.62 + vnoise3(cq * 2.3 + 3.1) * 0.38;
  float crack = setRidge(cn, 0.012) * smoothstep(0.62, 0.78, vnoise3(p * 0.33 + 4.0)) * vert;
  vec3 c = diffuseColor.rgb;
  c *= 1.0 + uSetMott * (0.11 * mott + 0.035 * fine);
  c *= 1.0 - uSetMott * (0.16 * max(streak, 0.0) * (0.35 + 0.65 * lowMask) * vert);
  c = mix(c, c * vec3(0.72, 0.74, 0.80), tide * 0.55 * uSetMott);
  c += saltLine * 0.05 * uSetMott;
  c *= 1.0 - crack * 0.45 * uSetMott;
  diffuseColor.rgb = c;
  setRough = 0.06 * mott + 0.12 * tide;
  // cheap ambient occlusion on vertical faces: floor contact and the zones tucked under each overhang
  float r = length(p.xz);
  float inRot = 1.0 - smoothstep(${(ROTUNDA.lower.r + ROTUNDA.wallThickness).toFixed(2)}, ${(ROTUNDA.lower.r + ROTUNDA.wallThickness + 0.3).toFixed(2)}, r);
  float soffit = ${CANOPY.soffitIn.toFixed(3)} + ${(CANOPY.y0 - CANOPY.soffitIn).toFixed(3)} * clamp((r - ${CANOPY.innerR.toFixed(2)}) / ${(CANOPY.outerR - CANOPY.innerR).toFixed(2)}, 0.0, 1.0);
  float occ = 0.38 * exp(-max(p.y, 0.0) / 0.3);
  occ += inRot * 0.32 * exp(-abs(${ROTUNDA.cornice1.y0.toFixed(3)} - p.y) / 0.35) * step(p.y, ${ROTUNDA.cornice1.y0.toFixed(3)});
  occ += inRot * 0.32 * exp(-abs(${ROTUNDA.cornice2.y0.toFixed(3)} - p.y) / 0.35) * step(p.y, ${ROTUNDA.cornice2.y0.toFixed(3)});
  occ += 0.3 * exp(-max(soffit - p.y, 0.0) / 0.45) * step(p.y, soffit) * step(${CANOPY.innerR.toFixed(2)} - 0.6, r);
  setAO = 1.0 - clamp(occ, 0.0, 0.6) * vert;
}
`;
const FRAG_PLASTER_BUMP = /* glsl */ `
{
  vec3 p = vSetPos;
  float h = vnoise3(p * 2.2) * 0.6 + vnoise3(p * 9.0) * 0.25;
  normal = setBump(-vViewPosition, normal, h, 0.018 * uSetMott);
}
`;

/** floor: pale terrazzo on the stage with large faint slab joints and a coping ring; sandy stone beyond */
const FRAG_FLOOR_COLOR = /* glsl */ `
{
  vec3 p = vSetPos;
  float r = length(p.xz);
  float stage = 1.0 - smoothstep(${(STAGE.radius - 0.05).toFixed(3)}, ${(STAGE.radius + 0.35).toFixed(3)}, r);
  // large slabs: radial rings + angular joints, offset per ring
  float ring = r / 2.4;
  float ri = floor(ring);
  float ang = atan(p.x, -p.z);
  float per = max(6.0, floor(6.2831 * (ri + 0.5) * 2.4 / 2.6));
  float aj = fract(ang / 6.2831 * per + hash11(ri * 7.1) );
  float jr = min(fract(ring), 1.0 - fract(ring)) * 2.4;
  float ja = min(aj, 1.0 - aj) * 6.2831 * max(r, 0.5) / per;
  float joint = (1.0 - smoothstep(0.004, 0.018, min(jr, ja))) * step(1.2, r);
  // centre medallion disc joint
  joint = max(joint, 1.0 - smoothstep(0.004, 0.018, abs(r - 1.2)));
  float slabTone = hash12(vec2(ri, floor(ang / 6.2831 * per + hash11(ri * 7.1)))) - 0.5;
  // coping ring at the stage edge
  float cope = smoothstep(${(STAGE.radius - 0.42).toFixed(3)}, ${(STAGE.radius - 0.38).toFixed(3)}, r) * (1.0 - smoothstep(${(STAGE.radius - 0.02).toFixed(3)}, ${(STAGE.radius + 0.02).toFixed(3)}, r));
  float speck = hash12(floor(p.xz * 140.0));
  float terr = smoothstep(0.86, 1.0, speck) * 0.10 - smoothstep(0.0, 0.08, speck) * 0.0 ;
  float mott = fbm(p.xz * 0.35) - 0.5;
  vec3 c = diffuseColor.rgb;
  c *= 1.0 + 0.05 * slabTone * stage + 0.07 * mott;
  c += terr * stage * vec3(0.9, 0.85, 1.0) * 0.6;
  c *= 1.0 - 0.06 * cope;
  c *= 1.0 - joint * 0.28 * stage;
  // beyond the stage: worn, sandier, darker stone with ripples of sediment
  float sed = fbm(p.xz * 0.6 + fbm(p.xz * 0.15) * 2.0);
  vec3 sea = diffuseColor.rgb * vec3(0.78, 0.8, 0.84) * (0.82 + 0.3 * sed);
  c = mix(sea, c, stage);
  // stains near rock and walls are handled by the water module's caustics; keep albedo clean
  diffuseColor.rgb = c;
  setRough = mix(0.32, 0.0, stage) + 0.06 * mott + joint * 0.2;
}
`;

/** basalt: per-chunk tint (vertex colour), faint strata, fine grain, lighter weathered crust on upward faces */
const FRAG_ROCK_COLOR = /* glsl */ `
{
  vec3 p = vSetPos;
  // bedding: thin bands along a gently tilted axis, warped a little
  float bedC = dot(p, normalize(vec3(0.12, 1.0, 0.07))) * 1.1 + fbm3(p * 0.3) * 1.8;
  float strata = smoothstep(0.35, 0.65, fract(bedC)) * smoothstep(1.0, 0.75, fract(bedC));
  float grain = vnoise3(p * 23.0);
  float patchy = fbm3(p * 0.7);
  vec3 c = diffuseColor.rgb;
  c *= 0.9 + 0.12 * strata;
  c *= 0.86 + 0.28 * patchy;
  c *= 0.92 + 0.16 * grain;
  float up = smoothstep(0.3, 0.9, vSetNrm.y);
  c = mix(c, c * vec3(1.2, 1.3, 1.45), up * 0.55);
  // dark wet foot just above the water
  float foot = 1.0 - smoothstep(${WATER_LEVEL.toFixed(3)}, ${(WATER_LEVEL + 0.5).toFixed(3)}, p.y + 0.12 * patchy);
  c = mix(c, c * vec3(0.5, 0.56, 0.58), foot * 0.8);
  diffuseColor.rgb = c;
  setRough = -0.12 * up - 0.3 * foot + 0.08 * (patchy - 0.5);
}
`;
const FRAG_ROCK_BUMP = /* glsl */ `
{
  vec3 p = vSetPos;
  float bedC = dot(p, normalize(vec3(0.12, 1.0, 0.07))) * 1.1 + fbm3(p * 0.3) * 1.8;
  // occasional thin bedding grooves (only where a slow mask allows), plus grain and pitting
  float groove = smoothstep(0.0, 0.05, abs(fract(bedC) - 0.5) - 0.44) * smoothstep(0.45, 0.7, vnoise3(p * 0.5 + 3.0));
  float h = vnoise3(p * 9.0) * 0.35 + vnoise3(p * 26.0) * 0.15 + groove * 0.2 + fbm3(p * 2.6) * 0.25;
  normal = setBump(-vViewPosition, normal, h, 0.045);
}
`;

type Kind = 'plaster' | 'floor' | 'rock' | 'plain';

function patch(m: THREE.MeshStandardMaterial, kind: Kind, mott = 1) {
  const uSetMott = { value: mott };
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uSetMott = uSetMott;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${VERT_MAIN}`);
    let color = '';
    let bump = '';
    if (kind === 'plaster') { color = FRAG_PLASTER_COLOR; bump = FRAG_PLASTER_BUMP; }
    if (kind === 'floor') color = FRAG_FLOOR_COLOR;
    if (kind === 'rock') { color = FRAG_ROCK_COLOR; bump = FRAG_ROCK_BUMP; }
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uSetMott;\n${FRAG_COMMON}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\nfloat setRough = 0.0;\nfloat setAO = 1.0;\n${color}`)
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>\nreflectedLight.indirectDiffuse *= setAO;\nreflectedLight.indirectSpecular *= mix(1.0, setAO, 0.7);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + setRough, 0.04, 1.0);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${bump}`);
  };
  m.customProgramCacheKey = () => `set-${kind}`;
}

export interface SetMaterials {
  plaster: THREE.MeshStandardMaterial;
  pale: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  gold: THREE.MeshStandardMaterial;
  floor: THREE.MeshStandardMaterial;
  rock: THREE.MeshStandardMaterial;
}

const srgb = (hex: number) => new THREE.Color().setHex(hex, THREE.SRGBColorSpace);

export function createMaterials(ctx: Ctx): SetMaterials {
  const plaster = new THREE.MeshStandardMaterial({ color: srgb(0xb8b0e0), roughness: 0.86, metalness: 0 });
  patch(plaster, 'plaster', 1);
  const pale = new THREE.MeshStandardMaterial({ color: srgb(0xe2ddf2), roughness: 0.7, metalness: 0 });
  patch(pale, 'plaster', 0.6);
  const trim = new THREE.MeshStandardMaterial({ color: srgb(0xf3f1f8), roughness: 0.5, metalness: 0 });
  patch(trim, 'plain');
  const gold = new THREE.MeshStandardMaterial({ color: srgb(0xe8b65e), roughness: 0.3, metalness: 1.0, envMapIntensity: 1.0 });
  patch(gold, 'plain');
  const floor = new THREE.MeshStandardMaterial({ color: srgb(0xe4e0ee), roughness: 0.2, metalness: 0 });
  patch(floor, 'floor');
  const rock = new THREE.MeshStandardMaterial({ color: srgb(0x262c37), roughness: 0.78, metalness: 0, vertexColors: true });
  patch(rock, 'rock');
  for (const m of [plaster, pale, trim, gold, rock]) enhanceMaterial(m, ctx);
  enhanceMaterial(floor, ctx, { waterBounce: false, wetness: false });
  return { plaster, pale, trim, gold, floor, rock };
}
