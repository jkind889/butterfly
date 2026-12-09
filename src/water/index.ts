import * as THREE from 'three';
import { SIM_DOMAIN, WATER_LEVEL } from '../core/layout';
import { LAYER_WATER, type Ctx, type Impulse, type Module, type Stroke, type WaterAPI } from '../core/types';

/**
 * PLACEHOLDER — replaced by the water module's real implementation.
 * A flat tinted sheet that satisfies WaterAPI so dependants can be developed against it.
 */
export default function createWater(): Module {
  return {
    name: 'water',
    init(ctx: Ctx) {
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(1600, 1600).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: 0x3a78b8, roughness: 0.08, metalness: 0.0, transparent: true, opacity: 0.72 }),
      );
      mesh.position.y = WATER_LEVEL;
      mesh.layers.set(LAYER_WATER);
      ctx.scene.add(mesh);

      const blank = new THREE.DataTexture(new Float32Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
      blank.needsUpdate = true;
      const one = new THREE.DataTexture(new Float32Array([1, 1, 1, 1]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
      one.needsUpdate = true;
      ctx.u.waterState.value = blank;
      ctx.u.waterCaustics.value = one;

      const api: WaterAPI = {
        level: WATER_LEVEL,
        domain: { ...SIM_DOMAIN, res: ctx.quality.simRes },
        splats: new THREE.Scene(),
        addStroke(_s: Stroke) {},
        addImpulse(_i: Impulse) {},
        heightAt: () => WATER_LEVEL,
      };
      ctx.water = api;
    },
  };
}
