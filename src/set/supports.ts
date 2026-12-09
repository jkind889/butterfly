import * as THREE from 'three';
import { ARCADE, COLUMN, DEG, PIER, canopyUnderside, floorHeight } from '../core/layout';
import { Soup, bend, box, extrude, fixWinding, lathe, type Geo } from './geom';

const v2 = (x: number, y: number) => new THREE.Vector2(x, y);

/** quads along an open 2D path (flat bay space), from z0 to z1, normals = left-of-travel for a CCW contour */
function strip(path: THREE.Vector2[], z0: number, z1: number): Geo {
  const s = new Soup();
  for (let i = 0; i < path.length - 1; i++) {
    const p = path[i], q = path[i + 1];
    const dx = q.x - p.x, dy = q.y - p.y;
    const l = Math.hypot(dx, dy);
    if (l < 1e-6) continue;
    const n = new THREE.Vector3(dy / l, -dx / l, 0);
    s.quad(new THREE.Vector3(p.x, p.y, z0), new THREE.Vector3(q.x, q.y, z0), new THREE.Vector3(q.x, q.y, z1), new THREE.Vector3(p.x, p.y, z1), n);
  }
  const g = s.build();
  fixWinding(g);
  return g;
}

export const SUPPORT_BASE = -1.05;

/** curved outer arcade on the left: a thick wall following the canopy rim, two tall arches with gold reveals */
export function buildArcade(): { pale: Geo[]; gold: Geo[] } {
  const R = ARCADE.r;
  const L = (ARCADE.aEnd - ARCADE.aStart) * DEG * R;
  const t = ARCADE.thickness;
  const yb = SUPPORT_BASE, yt = canopyUnderside(R + t / 2) + 0.04;
  const ops = [...ARCADE.openings].sort((a, b) => a.a - b.a).map((o) => ({ u: (o.a - ARCADE.aStart) * DEG * R, w: o.width, h: o.height }));
  const contour: THREE.Vector2[] = [v2(0, yb)];
  const reveals: THREE.Vector2[][] = [];
  for (const o of ops) {
    const r = o.w / 2, spring = o.h - r;
    const path = [v2(o.u - r, yb)];
    const segs = 28;
    for (let i = segs; i >= 0; i--) {
      const a = (i / segs) * Math.PI;
      path.push(v2(o.u + Math.cos(a) * r, spring + Math.sin(a) * r));
    }
    path.push(v2(o.u + r, yb));
    contour.push(...path);
    reveals.push(path);
  }
  contour.push(v2(L, yb), v2(L, yt), v2(0, yt));
  const pale: Geo[] = [];
  const gold: Geo[] = [];
  // faces + ends (sides of the outer contour that are not reveals)
  pale.push(bend(extrude(contour, [], -t / 2, t / 2, { outerSides: false }), R, ARCADE.aStart));
  pale.push(bend(box(-0.001, 0.001, yb, yt, -t / 2, t / 2, { px: true, py: true, ny: true, pz: true, nz: true }), R, ARCADE.aStart));
  pale.push(bend(box(L - 0.001, L + 0.001, yb, yt, -t / 2, t / 2, { nx: true, py: true, ny: true, pz: true, nz: true }), R, ARCADE.aStart));
  for (const p of reveals) gold.push(bend(strip(p, -t / 2, t / 2), R, ARCADE.aStart, 0.12));
  return { pale, gold };
}

export function buildPier(): Geo[] {
  const yb = SUPPORT_BASE, yt = canopyUnderside(Math.hypot(PIER.x, PIER.z) + PIER.sz) + 0.04;
  const g = box(PIER.x - PIER.sx / 2, PIER.x + PIER.sx / 2, yb, yt, PIER.z - PIER.sz / 2, PIER.z + PIER.sz / 2, { py: true, ny: true });
  const plinth = box(PIER.x - PIER.sx / 2 - 0.07, PIER.x + PIER.sx / 2 + 0.07, yb, 0.32, PIER.z - PIER.sz / 2 - 0.07, PIER.z + PIER.sz / 2 + 0.07, { ny: true });
  return [g, plinth];
}

export function buildColumn(): Geo[] {
  const { x, z, radius: r, baseRadius: rb, baseHeight: hb } = COLUMN;
  const ground = Math.min(floorHeight(x, z), 0) - 0.15;
  const top = canopyUnderside(Math.hypot(x, z) + r) + 0.04;
  const out: Geo[] = [];
  // drum base with a small chamfer at the top, then a thin fillet ring, then the smooth shaft
  out.push(lathe([[0.0, ground], [rb, ground], [rb, hb - 0.06], [rb - 0.06, hb], [0.0, hb]], 0, 360, 96, false));
  out.push(lathe([[r + 0.06, hb], [r + 0.06, hb + 0.07], [r, hb + 0.11]], 0, 360, 96, false));
  out.push(lathe([[r, hb + 0.11], [r, top]], 0, 360, 96, false));
  for (const g of out) g.translate(x, 0, z);
  return out;
}
