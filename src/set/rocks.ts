import * as THREE from 'three';
import { CANOPY, ROCKS, canopyUnderside, floorHeight } from '../core/layout';
import { Soup, type Geo } from './geom';

/**
 * Fractured basalt. Every rock is an aggregate of convex chunks; each chunk is a prism (random convex footprint)
 * clipped by a handful of planes — steep cleavage planes on the sides, tilted planes on the top, small chamfers
 * on edges. Tall masses are split into stacked strata with bedding joints. Flat shading everywhere: crisp facets
 * and silhouettes; the shader adds pitting, strata tint and the sky sheen on up-facing faces.
 */

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Poly = THREE.Vector3[];

/** convex polyhedron as a list of outward CCW faces */
export class Hull {
  faces: Poly[] = [];
  static prism(foot: THREE.Vector2[], y0: number, y1: number): Hull {
    const h = new Hull();
    const n = foot.length;
    // foot is CCW seen from above (+y) when x right, z down... we build explicitly and orient by centroid
    const bottom = foot.map((p) => new THREE.Vector3(p.x, y0, p.y));
    const top = foot.map((p) => new THREE.Vector3(p.x, y1, p.y));
    h.faces.push(top.slice(), bottom.slice().reverse());
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      h.faces.push([bottom[i], bottom[j], top[j], top[i]]);
    }
    h.orient();
    return h;
  }
  centroid() {
    const c = new THREE.Vector3();
    let k = 0;
    for (const f of this.faces) for (const p of f) { c.add(p); k++; }
    return c.multiplyScalar(1 / Math.max(1, k));
  }
  /** make every face wind CCW as seen from outside */
  orient() {
    const c = this.centroid();
    for (const f of this.faces) {
      const n = faceNormal(f);
      const fc = f.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / f.length);
      if (n.dot(fc.sub(c)) < 0) f.reverse();
    }
  }
  /** keep the half-space n·p <= d */
  clip(n: THREE.Vector3, d: number): boolean {
    const out: Poly[] = [];
    const cap: THREE.Vector3[] = [];
    for (const f of this.faces) {
      const res: Poly = [];
      for (let i = 0; i < f.length; i++) {
        const a = f[i], b = f[(i + 1) % f.length];
        const da = n.dot(a) - d, db = n.dot(b) - d;
        if (da <= 0) res.push(a);
        if ((da <= 0) !== (db <= 0)) {
          const t = da / (da - db);
          const p = a.clone().lerp(b, t);
          res.push(p);
          cap.push(p);
        }
      }
      if (res.length >= 3) out.push(res);
    }
    if (out.length === this.faces.length && cap.length === 0) return false;
    if (out.length < 4) return false; // would destroy the chunk; ignore this cut
    // build the cap polygon from the intersection points
    const uniq: THREE.Vector3[] = [];
    for (const p of cap) if (!uniq.some((q) => q.distanceToSquared(p) < 1e-10)) uniq.push(p);
    if (uniq.length >= 3) {
      const c = uniq.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / uniq.length);
      const ax = new THREE.Vector3().subVectors(uniq[0], c).normalize();
      const ay = new THREE.Vector3().crossVectors(n, ax).normalize();
      uniq.sort((p, q) => Math.atan2(p.clone().sub(c).dot(ay), p.clone().sub(c).dot(ax)) - Math.atan2(q.clone().sub(c).dot(ay), q.clone().sub(c).dot(ax)));
      out.push(uniq);
    }
    this.faces = out;
    return true;
  }
  emit(s: Soup) {
    for (const f of this.faces) {
      if (f.length < 3) continue;
      const n = faceNormal(f);
      if (!Number.isFinite(n.x) || n.lengthSq() < 0.5) continue;
      for (let i = 1; i < f.length - 1; i++) s.tri(f[0], f[i], f[i + 1], n);
    }
  }
  bounds() {
    const b = new THREE.Box3();
    for (const f of this.faces) for (const p of f) b.expandByPoint(p);
    return b;
  }
}

function faceNormal(f: Poly) {
  // Newell's method
  const n = new THREE.Vector3();
  for (let i = 0; i < f.length; i++) {
    const a = f[i], b = f[(i + 1) % f.length];
    n.x += (a.y - b.y) * (a.z + b.z);
    n.y += (a.z - b.z) * (a.x + b.x);
    n.z += (a.x - b.x) * (a.y + b.y);
  }
  return n.normalize();
}

export function footprint(rand: () => number, cx: number, cz: number, rx: number, rz: number, rot: number, sides: number) {
  const pts: THREE.Vector2[] = [];
  const offs = Array.from({ length: sides }, (_, i) => (i + 0.15 + rand() * 0.7) / sides);
  for (const o of offs) {
    const a = o * Math.PI * 2;
    const k = 0.82 + rand() * 0.18;
    const x = Math.cos(a) * rx * k, z = Math.sin(a) * rz * k;
    pts.push(new THREE.Vector2(cx + x * Math.cos(rot) - z * Math.sin(rot), cz + x * Math.sin(rot) + z * Math.cos(rot)));
  }
  return pts;
}

const BASE = -1.3;
const tmpN = new THREE.Vector3();

function cloneHull(h: Hull) {
  const c = new Hull();
  c.faces = h.faces.map((f) => f.map((p) => p.clone()));
  return c;
}

function support(h: Hull, n: THREE.Vector3) {
  let sup = -Infinity;
  for (const f of h.faces) for (const p of f) sup = Math.max(sup, n.dot(p));
  return sup;
}

/** shave edges: shallow planes just inside the hull's support in random directions */
export function chamfer(h: Hull, rand: () => number, count: number, depth: number, upBias = 0.2) {
  for (let i = 0; i < count; i++) {
    tmpN.set(rand() - 0.5, rand() - 0.5 + upBias, rand() - 0.5).normalize();
    h.clip(tmpN.clone(), support(h, tmpN) - depth * (0.4 + rand() * 0.8));
  }
}

/** faceted ellipsoid (semi-axes ax, ay, az, centre c) intersected with a starting box; k = how tight the facets hug */
function facetedEllipsoid(rand: () => number, c: THREE.Vector3, ax: number, ay: number, az: number, planes: number, yMin: number, upBias: number) {
  const h = Hull.prism([
    new THREE.Vector2(c.x - ax, c.z - az), new THREE.Vector2(c.x + ax, c.z - az), new THREE.Vector2(c.x + ax, c.z + az), new THREE.Vector2(c.x - ax, c.z + az),
  ], yMin, c.y + ay);
  for (let i = 0; i < planes; i++) {
    const m = new THREE.Vector3(rand() * 2 - 1, rand() * 2 - 1 + upBias, rand() * 2 - 1).normalize();
    const hs = Math.sqrt((ax * m.x) ** 2 + (ay * m.y) ** 2 + (az * m.z) ** 2);
    const k = i < 3 ? 0.78 + rand() * 0.1 : 0.9 + rand() * 0.1; // the first few are big cleavage faces
    h.clip(m, m.dot(c) + hs * k);
  }
  return h;
}

/** split along a plane through the hull with a small gap: a crack */
function split(h: Hull, rand: () => number, n: THREE.Vector3, gap: number): Hull[] {
  const b = h.bounds();
  const c = b.getCenter(new THREE.Vector3());
  const ext = b.getSize(new THREE.Vector3());
  c.x += (rand() - 0.5) * ext.x * 0.4;
  c.z += (rand() - 0.5) * ext.z * 0.4;
  const d = n.dot(c);
  const a = cloneHull(h), bb = cloneHull(h);
  const okA = a.clip(n.clone(), d - gap / 2);
  const okB = bb.clip(n.clone().negate(), -d - gap / 2);
  return okA && okB ? [a, bb] : [h];
}

function tint(s: Soup, rand: () => number, k: number) {
  const v = k * (0.85 + rand() * 0.3);
  s.color(v * (0.95 + rand() * 0.06), v, v * (1.0 + rand() * 0.1));
}

/** keep rocks clear of the column and pier, and under the canopy soffit */
function heightCap(x: number, z: number) {
  const r = Math.hypot(x, z);
  return r < CANOPY.outerR + 0.4 ? canopyUnderside(Math.max(r - 1.0, CANOPY.innerR)) - 0.06 : Infinity;
}

type Rock = (typeof ROCKS)[number];

/** tall fractured mass: a faceted column body broken by vertical joints and bedding planes, pieces slightly shifted */
function cliff(k: Rock, rand: () => number, s: Soup) {
  const top = Math.min(k.h, heightCap(k.x, k.z) + 0.6);
  const c = new THREE.Vector3(k.x, top * 0.08, k.z);
  let h = facetedEllipsoid(rand, c, k.r * 1.12, top - c.y, k.r * 0.95, 34, BASE, 0.0);
  // angular broken head
  for (let i = 0; i < 2; i++) {
    const a = rand() * Math.PI * 2, tilt = 0.3 + rand() * 0.6;
    tmpN.set(Math.cos(a) * Math.sin(tilt), Math.cos(tilt), Math.sin(a) * Math.sin(tilt));
    h.clip(tmpN.clone(), tmpN.dot(new THREE.Vector3(k.x + Math.cos(a) * k.r * 0.4, top * (0.86 + rand() * 0.1), k.z + Math.sin(a) * k.r * 0.4)));
  }
  const cap = heightCap(k.x, k.z);
  if (Number.isFinite(cap)) {
    // under the canopy: slope the top down toward the rotunda so the rock tucks under the soffit
    const toC = new THREE.Vector3(-k.x, 0, -k.z).normalize();
    tmpN.set(toC.x * 0.35, 1, toC.z * 0.35).normalize();
    h.clip(tmpN.clone(), tmpN.dot(new THREE.Vector3(k.x, cap, k.z)));
  }
  chamfer(h, rand, 10, k.r * 0.12, 0.1);
  let parts = [h];
  const nJ = 2 + Math.floor(rand() * 2);
  for (let j = 0; j < nJ; j++) {
    const a = rand() * Math.PI;
    const n = new THREE.Vector3(Math.cos(a), (rand() - 0.5) * 0.15, Math.sin(a)).normalize();
    parts = parts.flatMap((p) => (p.bounds().getSize(new THREE.Vector3()).length() > 1.6 ? split(p, rand, n, 0.05 + rand() * 0.05) : [p]));
  }
  const nB = 1 + Math.floor(top / 2.6);
  for (let j = 0; j < nB; j++) {
    const n = new THREE.Vector3((rand() - 0.5) * 0.3, 1, (rand() - 0.5) * 0.3).normalize();
    parts = parts.flatMap((p) => (p.bounds().getSize(new THREE.Vector3()).y > 1.5 ? split(p, rand, n, 0.04) : [p]));
  }
  for (const p of parts) {
    chamfer(p, rand, 4, k.r * 0.06, 0.1);
    // nudge each block a few cm away from the mass centre: the joints open up
    const bc = p.bounds().getCenter(new THREE.Vector3());
    const d = new THREE.Vector3(bc.x - k.x, 0, bc.z - k.z);
    if (d.lengthSq() > 1e-6) d.normalize().multiplyScalar(0.03 + rand() * 0.06);
    d.y = bc.y > 0.5 ? -0.02 * rand() : 0;
    for (const f of p.faces) for (const q of f) q.add(d);
    tint(s, rand, 0.92);
    p.emit(s);
  }
}

function boulderMass(k: Rock, rand: () => number, s: Soup, style: 'shelf' | 'mass' | 'boulder') {
  const pieces: { c: THREE.Vector3; ax: number; ay: number; az: number; planes: number; upBias: number }[] = [];
  const cap = (x: number, z: number) => heightCap(x, z);
  if (style === 'shelf') {
    // flat-topped slab: wide, squat ellipsoid whose top is sliced flat (slightly tilted)
    pieces.push({ c: new THREE.Vector3(k.x, k.h * 0.35, k.z), ax: k.r * 1.1, ay: k.h * 1.15, az: k.r * 0.95, planes: 22, upBias: 0.1 });
  } else if (style === 'mass') {
    pieces.push({ c: new THREE.Vector3(k.x, k.h * 0.12, k.z), ax: k.r * 1.0, ay: k.h * 1.0, az: k.r * 0.9, planes: 40, upBias: 0.15 });
    const n = 2 + Math.floor(rand() * 3);
    for (let i = 0; i < n; i++) {
      const a = rand() * Math.PI * 2, d = k.r * (0.5 + rand() * 0.25);
      const sz = k.r * (0.3 + rand() * 0.22);
      pieces.push({ c: new THREE.Vector3(k.x + Math.cos(a) * d, 0, k.z + Math.sin(a) * d), ax: sz * 1.2, ay: Math.min(k.h * 0.6, sz * 1.3), az: sz, planes: 16, upBias: 0.2 });
    }
  } else {
    const y0 = Math.min(floorHeight(k.x, k.z), 0);
    pieces.push({ c: new THREE.Vector3(k.x, y0, k.z), ax: k.r * 1.2, ay: k.h - y0, az: k.r * 0.9, planes: 16, upBias: 0.35 });
    pieces.push({ c: new THREE.Vector3(k.x + k.r * 0.95, y0, k.z + k.r * 0.4), ax: k.r * 0.5, ay: (k.h - y0) * 0.5, az: k.r * 0.4, planes: 12, upBias: 0.3 });
  }
  pieces.forEach((pc, i) => {
    const yMin = style === 'boulder' ? Math.min(floorHeight(pc.c.x, pc.c.z), 0) - 0.15 : BASE;
    let h = facetedEllipsoid(rand, pc.c, pc.ax, pc.ay, pc.az, pc.planes, yMin, pc.upBias);
    if (style === 'shelf' && i === 0) {
      const tilt = 0.06 + rand() * 0.12, a = rand() * Math.PI * 2;
      tmpN.set(Math.cos(a) * Math.sin(tilt), Math.cos(tilt), Math.sin(a) * Math.sin(tilt));
      h.clip(tmpN.clone(), tmpN.dot(new THREE.Vector3(k.x, k.h, k.z)));
    }
    const c = cap(pc.c.x, pc.c.z);
    if (Number.isFinite(c)) h.clip(new THREE.Vector3(0, 1, 0), c);
    chamfer(h, rand, style === 'boulder' ? 6 : 14, Math.min(pc.ax, pc.ay) * 0.1, 0.3);
    chamfer(h, rand, style === 'boulder' ? 4 : 12, Math.min(pc.ax, pc.ay) * 0.035, 0.2);
    let parts = [h];
    if (style !== 'boulder') {
      // joint set: 1–2 steep cracks, then a bedding crack across the bigger pieces
      const a = rand() * Math.PI;
      parts = split(h, rand, new THREE.Vector3(Math.cos(a), (rand() - 0.5) * 0.4, Math.sin(a)).normalize(), 0.05 + rand() * 0.05);
      if (rand() < 0.7) {
        const b = a + Math.PI / 2 + (rand() - 0.5) * 0.6;
        parts = parts.flatMap((p) => split(p, rand, new THREE.Vector3(Math.cos(b), (rand() - 0.5) * 0.3, Math.sin(b)).normalize(), 0.04));
      }
      if (pc.ay > 1.6) {
        const bed = new THREE.Vector3((rand() - 0.5) * 0.35, 1, (rand() - 0.5) * 0.35).normalize();
        parts = parts.flatMap((p) => (p.bounds().getSize(new THREE.Vector3()).y > 1.4 ? split(p, rand, bed, 0.035) : [p]));
      }
      for (const p of parts) chamfer(p, rand, 3, Math.min(pc.ax, pc.ay) * 0.05, 0.1);
    }
    for (const p of parts) { tint(s, rand, style === 'shelf' ? 1.05 : 0.95); p.emit(s); }
  });
}

export function buildRocks(): Geo {
  const s = new Soup();
  s.color(1, 1, 1);
  ROCKS.forEach((k, i) => {
    const rand = rng(1000 + i * 97);
    if (k.name.startsWith('cliff')) cliff(k, rand, s);
    else if (k.name.startsWith('shelf')) boulderMass(k, rand, s, 'shelf');
    else if (k.name.startsWith('boulder')) boulderMass(k, rand, s, 'boulder');
    else boulderMass(k, rand, s, 'mass');
  });
  return s.build();
}

/** fallen masonry: chipped blocks of plaster/stone where rock meets wall and at the foot of the rotunda */
export function buildRubble(): Geo {
  const s = new Soup();
  const rand = rng(71);
  const spots: [number, number, number, number][] = [
    // x, z, spread, count
    [5.9, 5.4, 1.1, 7],
    [-6.9, 4.9, 0.8, 5],
    [-8.7, 6.9, 0.8, 4],
    [6.4, -4.6, 0.7, 3],
    [-4.8, -6.1, 0.7, 3],
  ];
  for (const [x0, z0, spread, count] of spots) {
    for (let i = 0; i < count; i++) {
      const x = x0 + (rand() - 0.5) * spread * 2, z = z0 + (rand() - 0.5) * spread * 2;
      const size = 0.18 + rand() * 0.42;
      const y0 = floorHeight(x, z) - 0.05;
      const h = Hull.prism(footprint(rand, x, z, size * (0.8 + rand() * 0.6), size * 0.6, rand() * 6, 4), y0, y0 + size * (0.45 + rand() * 0.5));
      const c = h.centroid();
      for (let j = 0; j < 4; j++) {
        tmpN.set(rand() - 0.5, rand() * 0.8, rand() - 0.5).normalize();
        let sup = -Infinity;
        for (const f of h.faces) for (const p of f) sup = Math.max(sup, tmpN.dot(p));
        h.clip(tmpN.clone(), sup - size * (0.08 + rand() * 0.2));
      }
      void c;
      h.emit(s);
    }
  }
  return s.build();
}
