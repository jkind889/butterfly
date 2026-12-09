import * as THREE from 'three';
import { CANOPY, COLUMN, DEG, PIER, ROCKS, ROTUNDA, STAGE } from '../core/layout';
import { enhanceMaterial } from '../core/materialFx';
import type { Ctx, Module } from '../core/types';

/**
 * PLACEHOLDER — replaced by the set module's real implementation.
 * Blocks out the masses from core/layout.ts so the other modules have something to light, reflect and collide with.
 */
export default function createSet(): Module {
  return {
    name: 'set',
    init(ctx: Ctx) {
      const root = new THREE.Group();
      root.name = 'set';
      const plaster = enhanceMaterial(new THREE.MeshStandardMaterial({ color: 0xb5a8e6, roughness: 0.85, side: THREE.DoubleSide }), ctx);
      const pale = enhanceMaterial(new THREE.MeshStandardMaterial({ color: 0xe4e0f4, roughness: 0.6 }), ctx);
      const rock = enhanceMaterial(new THREE.MeshStandardMaterial({ color: 0x27303f, roughness: 0.95, flatShading: true }), ctx);
      const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x = 0, y = 0, z = 0) => {
        const m = new THREE.Mesh(geo, mat);
        m.position.set(x, y, z);
        m.castShadow = m.receiveShadow = true;
        root.add(m);
        return m;
      };
      // stage plinth + sea floor
      add(new THREE.CylinderGeometry(STAGE.radius, STAGE.radius + STAGE.lipWidth, STAGE.poolDepth, 96), pale, 0, -STAGE.poolDepth / 2, 0);
      add(new THREE.CircleGeometry(400, 64).rotateX(-Math.PI / 2), pale, 0, -STAGE.poolDepth, 0);
      // rotunda wall tiers. CylinderGeometry thetaStart is measured from +Z toward +X; our polar a is from -Z toward +X.
      const tier = (r: number, y0: number, y1: number) => {
        const thetaStart = Math.PI - ROTUNDA.arcEnd * DEG;
        const thetaLength = (ROTUNDA.arcEnd - ROTUNDA.arcStart) * DEG;
        add(new THREE.CylinderGeometry(r, r, y1 - y0, 96, 1, true, thetaStart, thetaLength), plaster, 0, (y0 + y1) / 2, 0);
      };
      tier(ROTUNDA.lower.r, ROTUNDA.lower.y0, ROTUNDA.cornice1.y1);
      tier(ROTUNDA.gallery1.r, ROTUNDA.gallery1.y0, ROTUNDA.cornice2.y1);
      tier(ROTUNDA.gallery2.r, ROTUNDA.gallery2.y0, CANOPY.y0);
      // canopy ring
      const ring = new THREE.Shape();
      ring.absarc(0, 0, CANOPY.outerR, 0, Math.PI * 2, false);
      const hole = new THREE.Path();
      hole.absarc(0, 0, CANOPY.innerR, 0, Math.PI * 2, true);
      ring.holes.push(hole);
      add(new THREE.ExtrudeGeometry(ring, { depth: CANOPY.y1 - CANOPY.y0, bevelEnabled: false, curveSegments: 96 }).rotateX(-Math.PI / 2), plaster, 0, CANOPY.y0, 0);
      // column, pier
      add(new THREE.CylinderGeometry(COLUMN.radius, COLUMN.radius, CANOPY.y0, 48), pale, COLUMN.x, CANOPY.y0 / 2, COLUMN.z);
      add(new THREE.BoxGeometry(PIER.sx, CANOPY.y0 + 1, PIER.sz), pale, PIER.x, (CANOPY.y0 - 1) / 2, PIER.z);
      // rocks
      for (const k of ROCKS) {
        const g = new THREE.IcosahedronGeometry(1, 1);
        add(g, rock, k.x, 0, k.z).scale.set(k.r, k.h, k.r);
      }
      ctx.scene.add(root);
    },
  };
}
