import * as THREE from 'three';
import { WATER_GLSL } from '../core/glsl';
import type { Ctx } from '../core/types';
import { SPLASH } from './config';
import type { ParticleSim } from './sim';

/**
 * Hands landed water back to the pool: one point per particle drawn into `water.splats` (the simulation's forcing
 * buffer). A particle that re-entered the water this frame has its landing record in the sim's `land` attachment;
 * everything else is moved off-screen in the vertex shader.
 *   output = (Δη, Δvx, Δvz, Δfoam), additive.
 */
export class Landing {
  readonly points: THREE.Points;
  private mat: THREE.ShaderMaterial;

  constructor(ctx: Ctx, private sim: ParticleSim) {
    const n = sim.count;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    geo.setDrawRange(0, n);
    const L = SPLASH.landing;
    const res = ctx.water?.domain.res ?? ctx.quality.simRes;
    const size = ctx.water?.domain.size ?? 40;
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tPos: { value: null }, tLand: { value: null }, uSide: { value: sim.side },
        uCell: { value: size / res },
        uWaterState: ctx.u.waterState, uWaterBounds: ctx.u.waterBounds,
      },
      vertexShader: /* glsl */ `
        uniform sampler2D tPos, tLand; uniform float uSide, uCell;
        ${WATER_GLSL}
        out vec4 vSplat;
        void main(){
          int id = gl_VertexID; int side = int(uSide);
          ivec2 c = ivec2(id % side, id / side);
          vec4 L = texelFetch(tLand, c, 0);
          if (L.x <= 0.) { gl_Position = vec4(2., 2., 2., 1.); gl_PointSize = 0.; return; }
          vec4 P = texelFetch(tPos, c, 0);
          float rad = pow(L.x, 1.0 / 3.0);
          float speed = length(vec3(L.y, L.w, L.z));
          // footprint grows with drop size and impact speed; at least ~1.5 sim cells so the grid sees it
          float R = max(rad * ${L.footprint.toFixed(2)} + 0.012 * speed, uCell * 0.85);
          float area = 3.1416 * R * R;
          float amount = L.x / area;                      // ~ landed volume per area (m), exaggerated by gains
          vSplat = vec4(amount, min(L.w, 9.), L.y, L.z);
          gl_Position = waterClip(P.xz);
          gl_PointSize = clamp(2. * R / uCell, 1., 64.);
        }`,
      fragmentShader: /* glsl */ `
        in vec4 vSplat;
        void main(){
          // point-sprite y runs down; the forcing buffer's y is world +z
          vec2 q = (gl_PointCoord * 2. - 1.) * vec2(1., -1.);
          float r2 = dot(q, q);
          if (r2 > 1.) discard;
          float amount = vSplat.x, imp = vSplat.y;
          float prof = exp(-3. * r2) * 1.9;              // integrates to ~1 over the footprint
          float ring = sqrt(r2) * exp(-2. * r2) * 2.4;
          vec2 dir = r2 > 1e-6 ? q / sqrt(r2) : vec2(0.);
          // the impact shoves water outward (rings), adds a little volume, carries the drop's momentum, makes foam
          vec2 dv = dir * ring * amount * imp * ${L.radialGain.toFixed(2)} + vSplat.zw * prof * amount * ${L.momentumGain.toFixed(2)};
          gl_FragColor = vec4(${L.etaGain.toFixed(3)} * amount * prof, dv, ${L.foamGain.toFixed(3)} * amount * imp * prof);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    this.points = new THREE.Points(geo, this.mat);
    this.points.frustumCulled = false;
    this.points.visible = false;
    this.points.name = 'splash-landing';
  }

  /** call after each sim update; `ran` = whether the sim stepped this frame */
  sync(ran: boolean) {
    this.points.visible = ran && !(globalThis as { __splashNoLand?: boolean }).__splashNoLand;
    this.mat.uniforms.tPos.value = this.sim.pos;
    this.mat.uniforms.tLand.value = this.sim.land;
  }
}
