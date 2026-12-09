import * as THREE from 'three';
import { DEPTH_GLSL, FULLSCREEN_VERT } from '../core/glsl';
import { FullscreenPass, makeTarget } from '../core/pipeline';
import { SUN_SHADOW_GLSL, sunShadowUniforms } from '../core/shadow';
import type { Ctx, Effect } from '../core/types';

/**
 * Volumetric sun shafts + aerial perspective (effect order 200).
 *  1. low-res march (½ res, or ⅓ at mid): from the camera through reconstructed depth, sampling the sun shadow map
 *     with per-pixel jitter (interleaved gradient noise, rotated per frame) → in-scattered light + transmittance.
 *     Density is thicker inside the rotunda volume (so shafts read under the canopy) and falls off with height.
 *     Beyond the march range: analytic exponential height fog toward the horizon.
 *  2. full-res composite: depth-aware (bilateral) 3×3 upsample of the low-res result, scene × T + inscatter.
 */
export interface VolumetricParams {
  inside: { value: number };
  outside: { value: number };
  g: { value: number };
  gain: { value: number };
  ambient: { value: number };
  fogHeight: { value: number };
}

export function createVolumetric(ctx: Ctx, params: VolumetricParams): Effect & { debug: { value: number } } {
  const fsq = new FullscreenPass();
  // q=low (volumetrics off): no shadow march, analytic height fog only, at ¼ res
  const march = ctx.quality.volumetrics;
  const scale = !march ? 4 : ctx.quality.tier === 'high' ? 2 : 3;
  const steps = !march ? 0 : ctx.quality.tier === 'high' ? 30 : 20;
  let low = makeTarget(1, 1);
  let low2 = makeTarget(1, 1);
  let lowW = 1;
  let lowH = 1;

  const marchMat = new THREE.ShaderMaterial({
    defines: { STEPS: steps, SCALE: scale },
    uniforms: {
      tDepth: { value: null },
      uProjInverse: ctx.u.projInverse,
      uViewInverse: ctx.u.viewInverse,
      uCameraPos: ctx.u.cameraPos,
      uSunDir: ctx.u.sunDir,
      uSunColor: ctx.u.sunColor,
      uFogColor: ctx.u.fogColor,
      uFogDensity: ctx.u.fogDensity,
      uAmbientSky: ctx.u.ambientSky,
      uFrame: { value: 0 },
      uInside: params.inside,
      uOutside: params.outside,
      uG: params.g,
      uGain: params.gain,
      uAmbient: params.ambient,
      uFogHeight: params.fogHeight,
      ...sunShadowUniforms(ctx),
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D tDepth;
      uniform vec3 uCameraPos, uSunDir, uSunColor, uFogColor, uAmbientSky;
      uniform float uFogDensity, uFrame, uInside, uOutside, uG, uGain, uAmbient, uFogHeight;
      varying vec2 vUv;
      ${DEPTH_GLSL}
      ${SUN_SHADOW_GLSL}
      float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
      float hg(float mu, float g){ float g2 = g * g; return (1.0 - g2) / (12.566 * pow(1.0 + g2 - 2.0 * g * mu, 1.5)); }
      // density per metre at p
      float density(vec3 p){
        float r = length(p.xz);
        // the rotunda volume: under the canopy, inside the arcade ring
        float inside = (1.0 - smoothstep(10.5, 14.0, r)) * (1.0 - smoothstep(8.5, 11.0, p.y));
        float hfall = exp(-max(p.y, 0.0) / uFogHeight);
        return mix(uOutside * hfall, uInside * (0.55 + 0.45 * hfall), inside);
      }
      void main(){
        ivec2 full = ivec2(gl_FragCoord.xy) * SCALE;
        float depth = texelFetch(tDepth, full, 0).r;
        vec2 uv = (vec2(full) + 0.5) / vec2(textureSize(tDepth, 0));
        bool sky = depth >= 0.999999;
        vec3 wp = worldPosFromDepth(uv, sky ? 0.9999 : depth);
        vec3 rd = normalize(wp - uCameraPos);
        float dist = sky ? 1e5 : length(wp - uCameraPos);
        float tMax = STEPS > 0 ? min(dist, 75.0) : 0.0;
        float mu = dot(rd, uSunDir);
        float phase = mix(hg(mu, uG), hg(mu, -0.25), 0.35) * 12.566;  // normalised so isotropic = 1
        float jit = ign(gl_FragCoord.xy + vec2(uFrame * 5.588, uFrame * 3.17));
        float dt = tMax / float(max(STEPS, 1));
        vec3 scat = vec3(0.0);
        float T = 1.0;
        vec3 sunS = uSunColor * phase * uGain;
        vec3 ambS = (uFogColor * 0.7 + uAmbientSky * 0.3) * uAmbient;
        for (int i = 0; i < STEPS; i++){
          float t = (float(i) + jit) * dt;
          vec3 p = uCameraPos + rd * t;
          float sig = density(p);
          float lit = sunShadowHard(p);
          float a = sig * dt;
          scat += T * a * (sunS * lit + ambS);
          T *= exp(-a);
        }
        // analytic height fog for the rest of the ray (to the horizon)
        float rest = sky ? 260.0 : max(dist - tMax, 0.0);
        if (rest > 0.0){
          vec3 p0 = uCameraPos + rd * tMax;
          float k = rd.y * rest / uFogHeight;
          float od = uFogDensity * rest * exp(-max(p0.y, 0.0) / uFogHeight) * (abs(k) > 1e-3 ? (1.0 - exp(-k)) / k : 1.0);
          float Tf = exp(-od);
          float fwd = 1.0 + 1.5 * pow(max(mu, 0.0), 6.0);
          scat += T * (1.0 - Tf) * uFogColor * fwd;
          T *= Tf;
        }
        gl_FragColor = vec4(scat, T);
      }`,
    depthTest: false,
    depthWrite: false,
  });

  // low-res depth-aware 3×3 blur: removes the interleaved-gradient jitter pattern before upsampling
  const blurMat = new THREE.ShaderMaterial({
    defines: { SCALE: scale },
    uniforms: { tVol: { value: null }, tDepth: { value: null }, uNear: ctx.u.cameraNear, uFar: ctx.u.cameraFar },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D tVol, tDepth;
      uniform float uNear, uFar;
      float linz(float d){ float z = d * 2.0 - 1.0; return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear)); }
      void main(){
        ivec2 c = ivec2(gl_FragCoord.xy);
        ivec2 lmax = textureSize(tVol, 0) - 1;
        ivec2 dmax = textureSize(tDepth, 0) - 1;
        float z0 = linz(texelFetch(tDepth, min(c * SCALE, dmax), 0).r);
        vec4 acc = vec4(0.0);
        float wsum = 0.0;
        for (int y = -1; y <= 1; y++){
          for (int x = -1; x <= 1; x++){
            ivec2 q = clamp(c + ivec2(x, y), ivec2(0), lmax);
            float zq = linz(texelFetch(tDepth, min(q * SCALE, dmax), 0).r);
            float w = (x == 0 && y == 0 ? 2.0 : (x == 0 || y == 0 ? 1.0 : 0.6)) / (0.02 + abs(zq - z0) / max(z0, 0.5) * 40.0);
            acc += texelFetch(tVol, q, 0) * w;
            wsum += w;
          }
        }
        gl_FragColor = acc / wsum;
      }`,
    depthTest: false,
    depthWrite: false,
  });

  const compMat = new THREE.ShaderMaterial({
    defines: { SCALE: scale },
    uniforms: {
      tColor: { value: null },
      tVol: { value: null },
      tDepth: { value: null },
      uLowSize: { value: new THREE.Vector2(1, 1) },
      uDebug: { value: 0 },
      uNear: ctx.u.cameraNear,
      uFar: ctx.u.cameraFar,
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D tColor, tVol, tDepth;
      uniform vec2 uLowSize;
      uniform float uNear, uFar, uDebug;
      varying vec2 vUv;
      float linz(float d){ float z = d * 2.0 - 1.0; return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear)); }
      void main(){
        ivec2 fc = ivec2(gl_FragCoord.xy);
        float z0 = linz(texelFetch(tDepth, fc, 0).r);
        vec2 lp = gl_FragCoord.xy / float(SCALE) - 0.5;
        ivec2 base = ivec2(floor(lp));
        vec2 f = fract(lp);
        ivec2 lmax = ivec2(uLowSize) - 1;
        vec4 acc = vec4(0.0);
        float wsum = 0.0;
        for (int y = 0; y <= 1; y++){
          for (int x = 0; x <= 1; x++){
            ivec2 q = clamp(base + ivec2(x, y), ivec2(0), lmax);
            float zq = linz(texelFetch(tDepth, q * SCALE, 0).r);
            vec2 d = vec2(float(x), float(y)) - f;
            float ws = max(0.0, (1.0 - abs(d.x)) * (1.0 - abs(d.y)));     // bilinear
            float wz = 1.0 / (0.02 + abs(zq - z0) / max(z0, 0.5) * 40.0); // depth similarity
            float w = ws * wz + 1e-4;
            acc += texelFetch(tVol, q, 0) * w;
            wsum += w;
          }
        }
        vec4 v = acc / max(wsum, 1e-5);
        vec3 c = texture2D(tColor, vUv).rgb;
        gl_FragColor = vec4(c * v.a + v.rgb, 1.0);
        if (uDebug > 0.5) gl_FragColor = vec4(uDebug > 1.5 ? vec3(v.a) : v.rgb * 3.0, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });

  return {
    name: 'volumetric',
    debug: compMat.uniforms.uDebug,
    order: 200,
    enabled: true,
    resize(width, height) {
      lowW = Math.max(1, Math.ceil(width / scale));
      lowH = Math.max(1, Math.ceil(height / scale));
      low.dispose();
      low2.dispose();
      low = makeTarget(lowW, lowH, { filter: THREE.NearestFilter });
      low2 = makeTarget(lowW, lowH, { filter: THREE.NearestFilter });
      compMat.uniforms.uLowSize.value.set(lowW, lowH);
    },
    render({ renderer, input, output }) {
      const depth = ctx.pipeline.main.depthTexture;
      marchMat.uniforms.tDepth.value = depth;
      marchMat.uniforms.uFrame.value = ctx.reducedMotion ? 0 : ctx.clock.frame % 64;
      fsq.render(renderer, low, marchMat);
      blurMat.uniforms.tVol.value = low.texture;
      blurMat.uniforms.tDepth.value = depth;
      fsq.render(renderer, low2, blurMat);
      compMat.uniforms.tColor.value = input;
      compMat.uniforms.tVol.value = low2.texture;
      compMat.uniforms.tDepth.value = depth;
      fsq.render(renderer, output, compMat);
    },
  };
}
