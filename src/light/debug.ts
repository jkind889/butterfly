import * as THREE from 'three';
import { SUN_SHADOW_GLSL, sunShadowUniforms } from '../core/shadow';
import { LAYER_WORLD, type Ctx } from '../core/types';

/**
 * Dev-only helpers (not imported by the app). From the console / shot harness:
 *   const d = await import('/src/light/debug.ts'); d.shadowProbe(__imago.ctx)
 * adds a custom-ShaderMaterial floor that shows sunShadow() as a red/green checker, to verify the shadow contract.
 */
export function shadowProbe(ctx: Ctx, y = 0.12) {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...sunShadowUniforms(ctx) },
    vertexShader: /* glsl */ `varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: /* glsl */ `
      varying vec3 vW;
      ${SUN_SHADOW_GLSL}
      void main(){
        float soft = sunShadow(vW);
        float hard = sunShadowHard(vW);
        float chk = mod(floor(vW.x) + floor(vW.z), 2.0);
        vec3 c = mix(vec3(0.6, 0.02, 0.02), vec3(0.1, 1.2, 0.2), vW.x < 0.0 ? soft : hard) * (0.8 + 0.2 * chk);
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2), mat);
  m.position.y = y;
  m.layers.set(LAYER_WORLD);
  ctx.scene.add(m);
  return m;
}
