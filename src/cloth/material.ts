import * as THREE from 'three';
import { enhanceMaterial } from '../core/materialFx';
import { sunShadowGLSL } from '../core/shadow';
import type { Ctx } from '../core/types';

/**
 * Sheer white voile.
 *
 * Coverage (alpha) follows the optical path through a thin sheet: α = 1 − exp(−σ / |N·V|), so the fabric is faintly
 * see-through face-on and turns dense white where pleats are seen edge-on or folds stack. Hems, side hems and the
 * header tape are doubled fabric (σ × ~2.5); a fine slub/weave modulation keeps large flat areas from looking like
 * tinted glass. Wet fabric (hem in the water) goes darker and clearer.
 *
 * Light: the stock physical model (with sheen) for the front, plus a translucency term injected into RE_Direct:
 * light arriving from behind the sheet passes through (diffuse transmission ∝ |N·L|, plus a forward-scatter lobe
 * when looking toward the sun through the cloth). The sun's shadow is already folded into `directLight.color`,
 * so the hard window light lands on the fabric and glows through it.
 *
 * Blending: normal alpha blending WITH depth write. three draws a double-sided transparent mesh back faces first,
 * then front faces, so the sheet composites over the set correctly, and writing depth keeps the water pass (drawn
 * later over a copy of the world pass) from painting over the hem.
 */
export interface VoileUniforms {
  uSigma: { value: number };
  uTrans: { value: number };
  uFwd: { value: number };
}

export function createVoile(ctx: Ctx, clothWidth: number, drop: number) {
  const uniforms: VoileUniforms & Record<string, { value: unknown }> = {
    uSigma: { value: 0.55 },
    uTrans: { value: 0.55 },
    uFwd: { value: 1.2 },
    uClothSize: { value: new THREE.Vector2(clothWidth, drop) },
    uClothSunW: ctx.u.sunDir,
    uClothShadowMap: ctx.u.sunShadowMap,
    uClothShadowMatrix: ctx.u.sunShadowMatrix,
    uClothShadowLift: { value: 0.22 },
  };
  const mat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(0.92, 0.91, 0.9),
    roughness: 0.82,
    metalness: 0,
    sheen: 0.45,
    sheenRoughness: 0.45,
    sheenColor: new THREE.Color(1, 1, 1),
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: true,
    opacity: 1,
  });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
attribute float aWet;
varying float vWet;
varying vec2 vClothUv;
varying vec3 vClothWorld;`)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
vWet = aWet;
vClothUv = uv;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
vClothWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform float uSigma;
uniform float uTrans;
uniform float uFwd;
uniform vec2 uClothSize;
uniform vec3 uClothSunW;
uniform float uClothShadowLift;
varying float vWet;
varying vec2 vClothUv;
varying vec3 vClothWorld;
${sunShadowGLSL('uClothShadowMap', 'uClothShadowMatrix', 'clothSun')}
float clothHash(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float clothNoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(clothHash(i), clothHash(i + vec2(1, 0)), f.x), mix(clothHash(i + vec2(0, 1)), clothHash(i + vec2(1, 1)), f.x), f.y); }`)
      .replace('#include <lights_physical_pars_fragment>', `#include <lights_physical_pars_fragment>
void RE_Direct_Voile( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  IncidentLight L = directLight;
  // the sun: our own shadow lookup, lifted toward the sun so the sheet doesn't shadow itself (acne), while folds
  // further than ~20 cm in front of it and the architecture (window light) still do
  vec3 sunV = normalize( ( viewMatrix * vec4( uClothSunW, 0.0 ) ).xyz );
  if ( dot( sunV, L.direction ) > 0.995 ) L.color *= clothSun( vClothWorld + uClothSunW * uClothShadowLift );
  RE_Direct_Physical( L, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  float back = saturate( -dot( geometryNormal, directLight.direction ) );
  // forward scattering: looking at the light through the sheet
  float fwd = pow( saturate( dot( -geometryViewDir, directLight.direction ) ), 6.0 );
  reflectedLight.directDiffuse += L.color * material.diffuseColor * ( uTrans * back + uFwd * fwd * (0.35 + back) );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Voile`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
{
  vec2 cm = vClothUv * uClothSize;          // metres across / down the fabric
  float distT = cm.y, distB = uClothSize.y - cm.y, distS = min(cm.x, uClothSize.x - cm.x);
  float dens = 1.0;
  dens += 1.6 * (1.0 - smoothstep(0.075, 0.085, distT));   // header tape
  dens += 1.3 * (1.0 - smoothstep(0.10, 0.11, distB));     // deep weighted hem
  dens += 1.2 * (1.0 - smoothstep(0.025, 0.032, distS));   // side hems
  // slubs and faint warp stripes
  float slub = clothNoise(vec2(cm.x * 38.0, cm.y * 3.0)) * 0.5 + clothNoise(vec2(cm.x * 9.0, cm.y * 0.7)) * 0.5;
  dens *= 0.82 + 0.36 * slub;
  dens *= 1.0 - 0.45 * vWet;
  float nv = max(abs(dot(normal, normalize(vViewPosition))), 0.2);
  diffuseColor.a = 1.0 - exp(-uSigma * dens / nv);
  diffuseColor.rgb *= mix(1.0, 0.72, vWet);
}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.35, vWet);`);
  };
  mat.customProgramCacheKey = () => 'imago-voile-1';
  // water-bounced caustic light on the fabric; our own wet look replaces the generic wet band
  enhanceMaterial(mat, ctx, { wetness: false });

  // shadow: stochastic coverage → after PCF filtering a soft, partial shadow (sheer fabric doesn't black out the sun)
  // ordered (Bayer 4×4) coverage in shadow-map texels: the PCF filter averages it to an even ~half shadow
  const depth = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide });
  const cov = { value: 0.35 };
  depth.onBeforeCompile = (sh) => {
    sh.uniforms.uCov = cov;
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform float uCov;
float bayer4(vec2 p){ ivec2 i = ivec2(mod(p, 4.0)); int m[16] = int[16](0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5); return (float(m[i.y * 4 + i.x]) + 0.5) / 16.0; }`)
      .replace('void main() {', `void main() {
  if (bayer4(gl_FragCoord.xy) > uCov) discard;`);
  };
  depth.customProgramCacheKey = () => 'imago-voile-depth';
  return { mat, depth, uniforms, shadowCoverage: cov };
}
