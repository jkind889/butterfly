import * as THREE from 'three';
import { STAGE, floorHeight } from '../core/layout';

/**
 * Stage + pool/sea floor as one radial mesh whose vertices sit exactly on layout.floorHeight().
 * Rings are dense across the lip so the piecewise-linear surface tracks the smoothstep closely (< 3 mm).
 */
export function buildFloor(quality: 'low' | 'mid' | 'high'): THREE.BufferGeometry {
  const radii: number[] = [];
  const add = (r: number) => { if (!radii.length || r > radii[radii.length - 1] + 1e-6) radii.push(r); };
  add(0);
  for (let r = 0.6; r < STAGE.radius - 0.4; r += 0.6) add(r);
  add(STAGE.radius - 0.4);
  const lipN = quality === 'low' ? 16 : 28;
  for (let i = 0; i <= lipN; i++) add(STAGE.radius + (STAGE.lipWidth * i) / lipN);
  let r = STAGE.radius + STAGE.lipWidth, step = 0.5;
  while (r < 420) { r += step; step *= 1.12; add(Math.min(r, 420)); }
  const seg = quality === 'low' ? 160 : 288;
  const nR = radii.length;
  const pos = new Float32Array(nR * (seg + 1) * 3);
  const nor = new Float32Array(nR * (seg + 1) * 3);
  const e = 0.01;
  let k = 0;
  for (let i = 0; i < nR; i++) {
    for (let j = 0; j <= seg; j++) {
      const a = (j / seg) * Math.PI * 2;
      const x = radii[i] * Math.sin(a), z = -radii[i] * Math.cos(a);
      const y = floorHeight(x, z);
      pos[k] = x; pos[k + 1] = y; pos[k + 2] = z;
      const dx = (floorHeight(x + e, z) - floorHeight(x - e, z)) / (2 * e);
      const dz = (floorHeight(x, z + e) - floorHeight(x, z - e)) / (2 * e);
      const l = Math.hypot(dx, 1, dz);
      nor[k] = -dx / l; nor[k + 1] = 1 / l; nor[k + 2] = -dz / l;
      k += 3;
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < nR - 1; i++) {
    for (let j = 0; j < seg; j++) {
      const a = i * (seg + 1) + j, b = a + 1, c = a + seg + 1, d = c + 1;
      // winding so the face points up (+y)
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setIndex(idx);
  // verify winding once (cheap) — flip if the first face points down
  const p0 = new THREE.Vector3().fromBufferAttribute(g.getAttribute('position'), idx[(nR - 2) * seg * 6]);
  const p1 = new THREE.Vector3().fromBufferAttribute(g.getAttribute('position'), idx[(nR - 2) * seg * 6 + 1]);
  const p2 = new THREE.Vector3().fromBufferAttribute(g.getAttribute('position'), idx[(nR - 2) * seg * 6 + 2]);
  const fn = p1.clone().sub(p0).cross(p2.clone().sub(p0));
  if (fn.y < 0) {
    for (let t = 0; t < idx.length; t += 3) { const tmp = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = tmp; }
    g.setIndex(idx);
  }
  return g;
}
