import * as THREE from 'three';
import { LAYER_WORLD, type Ctx, type Module } from '../core/types';

/**
 * PLACEHOLDER — replaced by the light module's real implementation.
 * Flat sky dome + one shadow-casting sun + hemisphere fill, driven by the default shared uniforms.
 */
export default function createLight(): Module {
  return {
    name: 'light',
    init(ctx: Ctx) {
      const sky = new THREE.Mesh(
        new THREE.SphereGeometry(900, 32, 16),
        new THREE.ShaderMaterial({
          side: THREE.BackSide, depthWrite: false, toneMapped: false,
          uniforms: { uZenith: ctx.u.skyZenith, uHorizon: ctx.u.skyHorizon },
          vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
          fragmentShader: `uniform vec3 uZenith; uniform vec3 uHorizon; varying vec3 vDir; void main(){ float h = clamp(vDir.y, 0.0, 1.0); gl_FragColor = vec4(mix(uHorizon, uZenith, pow(h, 0.45)), 1.0); }`,
        }),
      );
      sky.layers.set(LAYER_WORLD);
      sky.frustumCulled = false;
      ctx.scene.add(sky);

      const sun = new THREE.DirectionalLight(0xffffff, 1);
      sun.color.copy(ctx.u.sunColor.value);
      sun.position.copy(ctx.u.sunDir.value).multiplyScalar(60);
      sun.castShadow = true;
      sun.shadow.mapSize.set(ctx.quality.shadowRes, ctx.quality.shadowRes);
      const c = sun.shadow.camera;
      c.left = -26; c.right = 26; c.top = 26; c.bottom = -26; c.near = 1; c.far = 140;
      sun.shadow.bias = -0.0004;
      sun.shadow.normalBias = 0.03;
      sun.layers.enableAll();
      ctx.scene.add(sun, sun.target);

      const hemi = new THREE.HemisphereLight(ctx.u.ambientSky.value, ctx.u.ambientGround.value, 1.6);
      hemi.layers.enableAll();
      ctx.scene.add(hemi);
    },
  };
}
