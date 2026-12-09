import * as THREE from 'three';
import { FULLSCREEN_VERT } from '../core/glsl';
import { FullscreenPass } from '../core/pipeline';
import type { Ctx, Effect } from '../core/types';

/**
 * Final stage (effect 'output', order 1000).
 *  1. exposure → Khronos PBR Neutral tone map (keeps pastel lilac / cyan saturated and hue-stable up to ~0.8,
 *     only then rolls off and desaturates toward white — unlike ACES, which greys and shifts pastel hues),
 *     per-preset grade (saturation, contrast, lift/gain, highlight tint), vignette; sRGB encode into an LDR target
 *     with luma in alpha.
 *  2. FXAA 3.11-style edge AA on the LDR image, then fine triangular grain/dither against banding → canvas.
 */
export interface GradeParams {
  saturation: { value: number };
  contrast: { value: number };
  gain: { value: THREE.Color };
  lift: { value: THREE.Color };
  highlight: { value: THREE.Color };
  vignette: { value: number };
}

export function createOutput(ctx: Ctx, grade: GradeParams): Effect {
  const fsq = new FullscreenPass();
  let ldr = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false });

  const toneMat = new THREE.ShaderMaterial({
    uniforms: {
      tColor: { value: null },
      uExposure: ctx.u.exposure,
      uSaturation: grade.saturation,
      uContrast: grade.contrast,
      uGain: grade.gain,
      uLift: grade.lift,
      uHighlight: grade.highlight,
      uVignette: grade.vignette,
      uAspect: { value: 1 },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tColor;
      uniform float uExposure, uSaturation, uContrast, uVignette, uAspect;
      uniform vec3 uGain, uLift, uHighlight;
      varying vec2 vUv;
      vec3 pbrNeutral(vec3 color){
        const float startCompression = 0.8 - 0.04;
        const float desaturation = 0.32; // stronger than Khronos' 0.15: sunlit pastel rolls to white like the reference
        float x = min(color.r, min(color.g, color.b));
        float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
        color -= offset;
        float peak = max(color.r, max(color.g, color.b));
        if (peak < startCompression) return color;
        const float d = 1.0 - startCompression;
        float newPeak = 1.0 - d * d / (peak + d - startCompression);
        color *= newPeak / peak;
        float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
        return mix(color, vec3(newPeak), g);
      }
      float luma(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
      vec3 toSRGB(vec3 c){ c = clamp(c, 0.0, 1.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
      void main(){
        vec3 c = max(texture2D(tColor, vUv).rgb, 0.0) * uExposure;
        // saturation in linear, around luminance (pre-tonemap so highlights still roll to white)
        float l = luma(c);
        c = max(mix(vec3(l), c, uSaturation), 0.0);
        c = pbrNeutral(c);
        // highlight tint
        c *= mix(vec3(1.0), uHighlight, smoothstep(0.35, 1.0, luma(c)));
        vec3 s = toSRGB(c);
        // display-space contrast (pivot 0.45), lift, gain
        s = clamp((s - 0.45) * uContrast + 0.45, 0.0, 1.0);
        s = s * uGain + uLift * (1.0 - s);
        // vignette
        vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
        float v = 1.0 - uVignette * smoothstep(0.35, 1.15, length(p) * 1.25);
        s *= v;
        s = clamp(s, 0.0, 1.0);
        gl_FragColor = vec4(s, dot(s, vec3(0.299, 0.587, 0.114)));
      }`,
    depthTest: false,
    depthWrite: false,
  });

  const fxaaMat = new THREE.ShaderMaterial({
    uniforms: { tColor: { value: null }, uTexel: { value: new THREE.Vector2() }, uTime: { value: 0 }, uGrain: { value: 1 } },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tColor; uniform vec2 uTexel; uniform float uTime, uGrain; varying vec2 vUv;
      #define EDGE_MIN 0.0312
      #define EDGE_MAX 0.125
      #define SUBPIX 0.75
      vec4 T(vec2 p){ return texture2D(tColor, p); }
      float L(vec2 p){ return texture2D(tColor, p).a; }
      float h12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
      void main(){
        vec2 uv = vUv;
        vec4 cM = T(uv);
        float lM = cM.a;
        float lN = L(uv + vec2(0, uTexel.y)), lS = L(uv - vec2(0, uTexel.y));
        float lE = L(uv + vec2(uTexel.x, 0)), lW = L(uv - vec2(uTexel.x, 0));
        float mx = max(lM, max(max(lN, lS), max(lE, lW)));
        float mn = min(lM, min(min(lN, lS), min(lE, lW)));
        float range = mx - mn;
        vec3 col = cM.rgb;
        if (range >= max(EDGE_MIN, mx * EDGE_MAX)){
          float lNW = L(uv + vec2(-uTexel.x, uTexel.y)), lNE = L(uv + uTexel);
          float lSW = L(uv - uTexel), lSE = L(uv + vec2(uTexel.x, -uTexel.y));
          float lNS = lN + lS, lWE = lW + lE;
          float sub = (2.0 * (lNS + lWE) + lNW + lNE + lSW + lSE) / 12.0;
          sub = clamp(abs(sub - lM) / range, 0.0, 1.0);
          sub = smoothstep(0.0, 1.0, sub); sub = sub * sub * SUBPIX;
          float edgeH = abs(lNW + lNE - 2.0 * lN) + 2.0 * abs(lW + lE - 2.0 * lM) + abs(lSW + lSE - 2.0 * lS);
          float edgeV = abs(lNW + lSW - 2.0 * lW) + 2.0 * abs(lN + lS - 2.0 * lM) + abs(lNE + lSE - 2.0 * lE);
          bool horz = edgeH >= edgeV;
          float l1 = horz ? lS : lW, l2 = horz ? lN : lE;
          float g1 = abs(l1 - lM), g2 = abs(l2 - lM);
          float step_ = horz ? uTexel.y : uTexel.x;
          float lAvg; float gScaled;
          if (g1 >= g2){ step_ = -step_; lAvg = 0.5 * (l1 + lM); gScaled = 0.25 * g1; }
          else { lAvg = 0.5 * (l2 + lM); gScaled = 0.25 * g2; }
          vec2 cur = uv;
          if (horz) cur.y += step_ * 0.5; else cur.x += step_ * 0.5;
          vec2 off = horz ? vec2(uTexel.x, 0) : vec2(0, uTexel.y);
          vec2 p1 = cur - off, p2 = cur + off;
          float e1 = L(p1) - lAvg, e2 = L(p2) - lAvg;
          bool r1 = abs(e1) >= gScaled, r2 = abs(e2) >= gScaled;
          const float Q[10] = float[10](1.0, 1.0, 1.0, 1.5, 2.0, 2.0, 2.0, 2.0, 4.0, 8.0);
          for (int i = 0; i < 10; i++){
            if (r1 && r2) break;
            if (!r1){ p1 -= off * Q[i]; e1 = L(p1) - lAvg; r1 = abs(e1) >= gScaled; }
            if (!r2){ p2 += off * Q[i]; e2 = L(p2) - lAvg; r2 = abs(e2) >= gScaled; }
          }
          float d1 = horz ? uv.x - p1.x : uv.y - p1.y;
          float d2 = horz ? p2.x - uv.x : p2.y - uv.y;
          bool near1 = d1 < d2;
          float dmin = min(d1, d2);
          float span = d1 + d2;
          bool lMSmaller = lM < lAvg;
          bool good = ((near1 ? e1 : e2) < 0.0) != lMSmaller;
          float pix = good ? 0.5 - dmin / span : 0.0;
          pix = max(pix, sub);
          vec2 fuv = uv;
          if (horz) fuv.y += pix * step_; else fuv.x += pix * step_;
          col = T(fuv).rgb;
        }
        // triangular-PDF grain/dither (±1.5/255 plus a touch of visible film grain in the mids)
        vec2 fc = gl_FragCoord.xy + fract(uTime * 7.31) * 113.0;
        float n = h12(fc) + h12(fc + 17.17) - 1.0;
        float midw = 4.0 * dot(col, vec3(0.333)) * (1.0 - dot(col, vec3(0.333)));
        col += n * (1.5 / 255.0 + 0.012 * uGrain * midw);
        gl_FragColor = vec4(col, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });

  return {
    name: 'output',
    order: 1000,
    resize(width, height) {
      ldr.setSize(Math.max(1, width), Math.max(1, height));
      toneMat.uniforms.uAspect.value = width / Math.max(1, height);
      fxaaMat.uniforms.uTexel.value.set(1 / Math.max(1, width), 1 / Math.max(1, height));
    },
    render({ renderer, input, output }) {
      toneMat.uniforms.tColor.value = input;
      fsq.render(renderer, ldr, toneMat);
      fxaaMat.uniforms.tColor.value = ldr.texture;
      fxaaMat.uniforms.uTime.value = ctx.reducedMotion ? 0 : ctx.clock.time;
      fsq.render(renderer, output, fxaaMat);
    },
  };
}
