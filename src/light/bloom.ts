import * as THREE from 'three';
import { FULLSCREEN_VERT } from '../core/glsl';
import { FullscreenPass, makeTarget } from '../core/pipeline';
import type { Ctx, Effect } from '../core/types';

/**
 * HDR bloom (effect order 300): soft-knee prefilter with Karis averaging (no fireflies from sun glitter),
 * a 13-tap downsample chain over 6 mips, tent-filtered upsample accumulation, then `input + bloom × strength`.
 */
export interface BloomParams {
  strength: { value: number };
  threshold: { value: number };
  radius: { value: number };
}

export function createBloom(ctx: Ctx, params: BloomParams): Effect {
  const fsq = new FullscreenPass();
  const levels = ctx.quality.tier === 'low' ? 5 : 6;
  let down: THREE.WebGLRenderTarget[] = [];
  let up: THREE.WebGLRenderTarget[] = [];

  const downMat = new THREE.ShaderMaterial({
    defines: { PREFILTER: 0 },
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uThreshold: params.threshold },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uThreshold; varying vec2 vUv;
      vec3 s(vec2 o){ return texture2D(tSrc, vUv + o * uTexel).rgb; }
      float luma(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
      vec3 karis(vec3 a, vec3 b, vec3 c, vec3 d){
        float wa = 1.0 / (1.0 + luma(a)), wb = 1.0 / (1.0 + luma(b)), wc = 1.0 / (1.0 + luma(c)), wd = 1.0 / (1.0 + luma(d));
        return (a * wa + b * wb + c * wc + d * wd) / (wa + wb + wc + wd);
      }
      void main(){
        vec3 a = s(vec2(-2, 2)), b = s(vec2(0, 2)), c = s(vec2(2, 2));
        vec3 d = s(vec2(-2, 0)), e = s(vec2(0, 0)), f = s(vec2(2, 0));
        vec3 g = s(vec2(-2, -2)), h = s(vec2(0, -2)), i = s(vec2(2, -2));
        vec3 j = s(vec2(-1, 1)), k = s(vec2(1, 1)), l = s(vec2(-1, -1)), m = s(vec2(1, -1));
        vec3 col;
        #if PREFILTER
          col = karis(j, k, l, m) * 0.5 + karis(a, b, d, e) * 0.125 + karis(b, c, e, f) * 0.125 + karis(d, e, g, h) * 0.125 + karis(e, f, h, i) * 0.125;
          // clamp HDR hot spots (sun glints on the gold reveals, the sun disc) so they glow but never bloom into a disc
          col = min(col, vec3(16.0));
          float br = max(col.r, max(col.g, col.b));
          float knee = uThreshold * 0.6;
          float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
          soft = soft * soft / (4.0 * knee + 1e-4);
          col *= max(soft, br - uThreshold) / max(br, 1e-4);
        #else
          col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
        #endif
        gl_FragColor = vec4(col, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });
  const prefilterMat = downMat.clone();
  prefilterMat.defines = { PREFILTER: 1 };
  prefilterMat.uniforms.uThreshold = params.threshold;

  const upMat = new THREE.ShaderMaterial({
    uniforms: { tSrc: { value: null }, tBase: { value: null }, uTexel: { value: new THREE.Vector2() }, uRadius: params.radius },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tSrc, tBase; uniform vec2 uTexel; uniform float uRadius; varying vec2 vUv;
      vec3 s(vec2 o){ return texture2D(tSrc, vUv + o * uTexel).rgb; }
      void main(){
        vec3 c = s(vec2(0)) * 4.0 + (s(vec2(-1, 0)) + s(vec2(1, 0)) + s(vec2(0, -1)) + s(vec2(0, 1))) * 2.0
               + s(vec2(-1, -1)) + s(vec2(1, -1)) + s(vec2(-1, 1)) + s(vec2(1, 1));
        c /= 16.0;
        gl_FragColor = vec4(texture2D(tBase, vUv).rgb + c * uRadius, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });

  const compMat = new THREE.ShaderMaterial({
    uniforms: { tColor: { value: null }, tBloom: { value: null }, uStrength: params.strength, uNorm: { value: 1 } },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tColor, tBloom; uniform float uStrength, uNorm; varying vec2 vUv;
      void main(){ gl_FragColor = vec4(texture2D(tColor, vUv).rgb + texture2D(tBloom, vUv).rgb * uStrength * uNorm, 1.0); }`,
    depthTest: false,
    depthWrite: false,
  });

  return {
    name: 'bloom',
    order: 300,
    resize(width, height) {
      for (const t of [...down, ...up]) t.dispose();
      down = [];
      up = [];
      let w = width;
      let h = height;
      for (let i = 0; i < levels; i++) {
        w = Math.max(1, Math.floor(w / 2));
        h = Math.max(1, Math.floor(h / 2));
        down.push(makeTarget(w, h));
        if (i < levels - 1) up.push(makeTarget(w, h));
      }
    },
    render({ renderer, input, output }) {
      let src: THREE.Texture = input;
      let sw = ctx.size.width;
      let sh = ctx.size.height;
      for (let i = 0; i < levels; i++) {
        const mat = i === 0 ? prefilterMat : downMat;
        mat.uniforms.tSrc.value = src;
        mat.uniforms.uTexel.value.set(1 / sw, 1 / sh);
        fsq.render(renderer, down[i], mat);
        src = down[i].texture;
        sw = down[i].width;
        sh = down[i].height;
      }
      // upsample: up[i] = down[i] + blur(up[i+1] or down[last])
      let acc: THREE.WebGLRenderTarget = down[levels - 1];
      for (let i = levels - 2; i >= 0; i--) {
        upMat.uniforms.tSrc.value = acc.texture;
        upMat.uniforms.tBase.value = down[i].texture;
        upMat.uniforms.uTexel.value.set(1 / acc.width, 1 / acc.height);
        fsq.render(renderer, up[i], upMat);
        acc = up[i];
      }
      let norm = 0;
      for (let i = 0; i < levels; i++) norm += params.radius.value ** i;
      compMat.uniforms.uNorm.value = 1 / norm;
      compMat.uniforms.tColor.value = input;
      compMat.uniforms.tBloom.value = acc.texture;
      fsq.render(renderer, output, compMat);
    },
  };
}
