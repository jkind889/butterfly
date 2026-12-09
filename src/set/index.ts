import * as THREE from 'three';
import { LAYER_WORLD, type Ctx, type Module } from '../core/types';
import { buildFloor } from './floor';
import { merge, type Geo } from './geom';
import { createMaterials } from './materials';
import { buildRocks, buildRubble } from './rocks';
import { buildRotunda } from './rotunda';
import { buildArcade, buildColumn, buildPier } from './supports';

/**
 * SET — architecture + rocks. Everything solid is procedural and merged per material
 * (plaster, pale stone, white trim, gold leaf, floor, basalt): a handful of draw calls.
 */
export default function createSet(): Module {
  let goldMat: THREE.MeshStandardMaterial | null = null;
  return {
    name: 'set',
    update(_dt: number, ctx: Ctx) {
      // scene.environmentIntensity overrides per-material env strength; gold leaf needs the full sky reflection,
      // so it takes the environment explicitly (re-synced when the light module refreshes it).
      const g = goldMat;
      if (g && g.envMap !== ctx.scene.environment) {
        const had = !!g.envMap;
        g.envMap = ctx.scene.environment;
        if (had !== !!g.envMap) g.needsUpdate = true;
      }
    },
    init(ctx: Ctx) {
      const t0 = performance.now();
      const root = new THREE.Group();
      root.name = 'set';
      const mats = createMaterials(ctx);
      goldMat = mats.gold;

      const rot = buildRotunda();
      const arcade = buildArcade();
      const plaster: Geo[] = [...rot.plaster, buildRubble()];
      const pale: Geo[] = [...rot.pale, ...arcade.pale, ...buildPier(), ...buildColumn()];
      const gold: Geo[] = [...rot.gold, ...arcade.gold];
      const trim: Geo[] = [...rot.trim];

      const add = (name: string, geo: THREE.BufferGeometry, mat: THREE.Material) => {
        geo.computeBoundingSphere();
        geo.computeBoundingBox();
        const m = new THREE.Mesh(geo, mat);
        m.name = `set-${name}`;
        m.castShadow = true;
        m.receiveShadow = true;
        m.layers.set(LAYER_WORLD);
        m.matrixAutoUpdate = false;
        m.updateMatrix();
        root.add(m);
        return m;
      };
      add('plaster', merge(plaster), mats.plaster);
      add('pale', merge(pale), mats.pale);
      add('gold', merge(gold), mats.gold);
      add('trim', merge(trim), mats.trim);
      add('rock', merge([buildRocks()], true), mats.rock);
      const floor = add('floor', buildFloor(ctx.quality.tier), mats.floor);
      floor.castShadow = false;

      ctx.scene.add(root);
      let tris = 0;
      root.traverse((o) => {
        const g = (o as THREE.Mesh).geometry;
        if (g) tris += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
      });
      (window as any).__set = { root, mats, tris, ms: performance.now() - t0 };
    },
  };
}
