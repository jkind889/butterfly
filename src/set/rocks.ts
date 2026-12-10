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

// ------------------------------------------------------------------------------------------------------------------
// Columnar-jointed basalt. A rock group (all ROCKS entries sharing a prefix) is a Voronoi tessellation of jittered
// seed points: each cell is a convex prism (a column), shrunk a few cm so the joints read as dark cracks. Columns
// get broken, tilted heads, bedding joints with small shifts (ledges), chipped edges, and the whole group is cut by
// a few big cleavage planes that span many columns (the large flat faces of the reference). Heights follow the
// entries' footprints (max of per-entry profiles), so the solids stay inside the circles obstacles() reports.
// ------------------------------------------------------------------------------------------------------------------

interface Style {
  /** seed spacing (column width), metres */
  spacing: number;
  /** joint gap between columns */
  gap: number;
  /** column height jitter range (fraction of the profile height) */
  jitter: [number, number];
  /** bedding joint spacing range (metres) */
  bed: [number, number];
  /** max head tilt (radians) */
  tilt: number;
  /** vertex tint */
  tint: number;
  /** horizontal shear per metre of height (columns lean) */
  lean: [number, number];
  /** profile exponent: higher = flatter top, steeper sides */
  flat: number;
  /** number of group-wide cleavage cuts */
  cleave: number;
  chip: number;
  /** chamfer cuts per block */
  chipN: number;
  /** how strongly column heads follow the slope of the mass (0 = flat tops) */
  follow: number;
  /** column width variety: 0 = uniform; 1 = cells range ~0.55×–1.8× the spacing in broad patches */
  widthVar?: number;
  /** max random lean of a single column (radians), rotated about its waterline */
  colTilt?: number;
  /** number of slumped groups: patches whose columns have keeled over outward and sagged */
  slump?: number;
  /** chance that a column has no bedding joints at all (one long prism) */
  bedSkip?: number;
  /** talus blocks per rock entry */
  talus?: number;
}

const STYLES: Record<string, Style> = {
  cliff: { spacing: 0.78, gap: 0.05, jitter: [0.72, 1.06], bed: [1.0, 2.6], tilt: 0.55, tint: 0.95, lean: [0.05, -0.03], flat: 2.4, cleave: 10, chip: 0.16, chipN: 2, follow: 0.5 },
  shelf: { spacing: 1.7, gap: 0.04, jitter: [0.62, 1.05], bed: [0.5, 1.0], tilt: 0.5, tint: 1.25, lean: [0.0, 0.0], flat: 2.2, cleave: 3, chip: 0.28, chipN: 7, follow: 0.9 },
  'mass-left': { spacing: 0.72, gap: 0.05, jitter: [0.7, 1.05], bed: [0.8, 3.4], tilt: 0.5, tint: 0.85, lean: [-0.03, 0.02], flat: 1.7, cleave: 9, chip: 0.2, chipN: 2, follow: 0.8, widthVar: 1, colTilt: 0.08, slump: 3, bedSkip: 0.35, talus: 9 },
  'mass-back': { spacing: 0.85, gap: 0.05, jitter: [0.66, 1.05], bed: [0.8, 2.6], tilt: 0.45, tint: 0.9, lean: [0.03, 0.03], flat: 1.8, cleave: 5, chip: 0.17, chipN: 2, follow: 0.9, widthVar: 0.6, colTilt: 0.08, slump: 2, bedSkip: 0.25, talus: 4 },
};

function groupOf(name: string) {
  if (name.startsWith('cliff')) return 'cliff';
  if (name.startsWith('shelf')) return 'shelf';
  if (name.startsWith('mass-left')) return 'mass-left';
  if (name.startsWith('mass-back')) return 'mass-back';
  return 'boulder';
}

/** thinnest extent of a convex hull, measured along its own face normals */
function thickness(h: Hull) {
  let t = Infinity;
  for (const f of h.faces) {
    if (f.length < 3) continue;
    const n = faceNormal(f);
    if (!Number.isFinite(n.x)) continue;
    let lo = Infinity, hi = -Infinity;
    for (const g of h.faces) for (const p of g) { const v = n.dot(p); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    t = Math.min(t, hi - lo);
  }
  return t;
}

/** remove the part of h above plane n·p = d; returns false when nothing is left */
function cut(h: Hull, n: THREE.Vector3, d: number): boolean {
  let lo = Infinity, hi = -Infinity;
  for (const f of h.faces) for (const p of f) { const v = n.dot(p) - d; lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (lo >= -1e-4) return false;
  if (hi <= 0) return true;
  h.clip(n, d);
  return true;
}

function profile(k: Rock, st: Style, x: number, z: number) {
  const t = Math.hypot(x - k.x, z - k.z) / k.r;
  if (t >= 1) return 0;
  return k.h * Math.pow(1 - Math.pow(t, st.flat), 0.55);
}

/** convex Voronoi cell of seed i, clipped to a jittered disc of radius rMax, shrunk by gap/2 */
function cell(seeds: THREE.Vector2[], i: number, near: number[], rMax: number, gap: number, rand: () => number): THREE.Vector2[] {
  const c = seeds[i];
  let poly: THREE.Vector2[] = [];
  const n0 = 9;
  const a0 = rand() * Math.PI * 2;
  for (let k = 0; k < n0; k++) {
    const a = a0 + (k / n0) * Math.PI * 2;
    const r = rMax * (0.85 + rand() * 0.25);
    poly.push(new THREE.Vector2(c.x + Math.cos(a) * r, c.y + Math.sin(a) * r));
  }
  for (const j of near) {
    if (j === i) continue;
    const o = seeds[j];
    const nx = o.x - c.x, nz = o.y - c.y;
    const l = Math.hypot(nx, nz);
    if (l < 1e-6) continue;
    const ux = nx / l, uz = nz / l;
    const d = (c.x + o.x) / 2 * ux + (c.y + o.y) / 2 * uz - gap / 2; // keep u·p <= d
    const next: THREE.Vector2[] = [];
    for (let k = 0; k < poly.length; k++) {
      const p = poly[k], q = poly[(k + 1) % poly.length];
      const dp = p.x * ux + p.y * uz - d, dq = q.x * ux + q.y * uz - d;
      if (dp <= 0) next.push(p);
      if ((dp <= 0) !== (dq <= 0)) next.push(p.clone().lerp(q, dp / (dp - dq)));
    }
    poly = next;
    if (poly.length < 3) return [];
  }
  return poly;
}

function basaltGroup(entries: Rock[], st: Style, seed: number, s: Soup) {
  const rand = rng(seed);
  // ---- seeds: jittered hex grid over the union of the entries' circles, thinned in patches (bigger blocks there)
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const k of entries) { x0 = Math.min(x0, k.x - k.r); x1 = Math.max(x1, k.x + k.r); z0 = Math.min(z0, k.z - k.r); z1 = Math.max(z1, k.z + k.r); }
  const sp = st.spacing;
  const seeds: THREE.Vector2[] = [];
  const heights: number[] = [];
  const owner: Rock[] = [];
  const sizeOf: number[] = [];
  const thin = (x: number, z: number) => 0.5 + 0.5 * Math.sin(x * 1.3 + Math.sin(z * 0.9) * 2.0) * Math.cos(z * 1.1 - x * 0.4);
  // local column width (× spacing): broad patches of thick columns among thin ones
  const wv = st.widthVar ?? 0;
  const ph = rand() * 10;
  const sizeF = (x: number, z: number) => {
    const n = 0.5 + 0.5 * Math.sin(x * 0.83 + ph + Math.sin(z * 0.61 + ph) * 1.7) * Math.cos(z * 0.77 - x * 0.35 + ph * 0.5);
    return Math.exp(wv * (n - 0.45) * 1.2);
  };
  const gsp = wv > 0 ? sp * 0.62 : sp;
  for (let row = 0, z = z0; z <= z1; row++, z += gsp * 0.866) {
    for (let x = x0 + (row % 2) * gsp * 0.5; x <= x1; x += gsp) {
      const px = x + (rand() - 0.5) * gsp * 0.8, pz = z + (rand() - 0.5) * gsp * 0.8;
      if (wv > 0) {
        const f = sizeF(px, pz);
        if (rand() > (gsp / (sp * f)) ** 2) continue;
      } else if (rand() < 0.35 * thin(px, pz)) continue;
      let h = 0, who: Rock | null = null;
      for (const k of entries) { const v = profile(k, st, px, pz); if (v > h) { h = v; who = k; } }
      if (!who || h < 0.25) continue;
      seeds.push(new THREE.Vector2(px, pz));
      heights.push(h);
      owner.push(who);
      sizeOf.push(wv > 0 ? sizeF(px, pz) : 1);
    }
  }
  // ---- spatial hash for neighbours
  const cellSz = sp * (wv > 0 ? 2.2 : 1.6);
  const grid = new Map<string, number[]>();
  seeds.forEach((p, i) => { const k = `${Math.floor(p.x / cellSz)},${Math.floor(p.y / cellSz)}`; if (!grid.has(k)) grid.set(k, []); grid.get(k)!.push(i); });
  const neighbours = (x: number, z: number) => {
    const out: number[] = [];
    const gx = Math.floor(x / cellSz), gz = Math.floor(z / cellSz);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const l = grid.get(`${gx + a},${gz + b}`); if (l) out.push(...l); }
    return out;
  };
  const tops = heights.map((h, i) => {
    const c = seeds[i];
    return Math.min(h * (st.jitter[0] + rand() * (st.jitter[1] - st.jitter[0])), heightCap(c.x, c.y) + 0.5);
  });
  // ---- slumped groups (whole patches keeled over outward and sagged) + a small random lean on every column.
  // Columns rotate about their waterline point, so the footprint obstacles() reports stays where it is.
  const gc = new THREE.Vector2();
  for (const k of entries) gc.add(new THREE.Vector2(k.x * k.r, k.z * k.r));
  gc.multiplyScalar(1 / entries.reduce((a, k) => a + k.r, 0));
  const slumpC: { c: THREE.Vector2; r: number; ang: number; dir: THREE.Vector2 }[] = [];
  for (let i = 0; i < (st.slump ?? 0) && seeds.length; i++) {
    const c = seeds[Math.floor(rand() * seeds.length)].clone();
    const out = c.clone().sub(gc);
    const a = Math.atan2(out.y, out.x) + (rand() - 0.5) * 1.2;
    slumpC.push({ c, r: sp * (1.4 + rand() * 1.6), ang: 0.1 + rand() * 0.14, dir: new THREE.Vector2(Math.cos(a), Math.sin(a)) });
  }
  const tiltOf = seeds.map((c, i) => {
    const a = rand() * Math.PI * 2, m = (st.colTilt ?? 0) * Math.sqrt(rand());
    const t = new THREE.Vector2(Math.cos(a) * m, Math.sin(a) * m);
    for (const sc of slumpC) {
      const d = c.distanceTo(sc.c) / sc.r;
      if (d < 1) {
        const w = 1 - d * d;
        t.addScaledVector(sc.dir, sc.ang * w);
        tops[i] *= 1 - 0.2 * w * (0.5 + rand() * 0.5);
      }
    }
    // columns capped under the canopy rim stay upright, so nothing leans into the soffit or the arcade
    if (Number.isFinite(heightCap(c.x, c.y))) t.set(0, 0);
    return t; // horizontal direction × angle (radians) the head leans toward
  });
  // ---- no lone spires: a column may stand at most a little above its tallest neighbour
  if (st.slump) {
    const t0 = tops.slice();
    seeds.forEach((c, i) => {
      let m = 0;
      for (const j of neighbours(c.x, c.y)) if (j !== i && c.distanceTo(seeds[j]) < sp * 1.6 * Math.max(1, sizeOf[i])) m = Math.max(m, t0[j]);
      if (m > 0) tops[i] = Math.min(tops[i], m + 0.9);
    });
  }
  // ---- near-vertical cleavage planes slicing the outer columns flush: big flat faces across several columns
  const planes: { n: THREE.Vector3; d: number; y0: number; y1: number }[] = [];
  for (let i = 0; i < st.cleave; i++) {
    const a = rand() * Math.PI * 2;
    const steep = (rand() - 0.35) * 0.18;
    const n = new THREE.Vector3(Math.cos(a) * Math.cos(steep), Math.sin(steep), Math.sin(a) * Math.cos(steep)).normalize();
    let sup = -Infinity, hAt = 0;
    seeds.forEach((p, j) => { const v = n.x * p.x + n.z * p.y; if (v > sup) { sup = v; hAt = heights[j]; } });
    const d = sup - sp * (0.15 + rand() * 1.1) + n.y * hAt * 0.5;
    const y0 = rand() < 0.5 ? -9 : hAt * rand() * 0.6, y1 = rand() < 0.5 ? 99 : hAt * (0.4 + rand() * 0.6);
    planes.push({ n, d, y0, y1 });
  }
  // ---- oblique shear fractures: split the columns they cross; the upper piece slumps a little down the plane
  const slumps: { n: THREE.Vector3; d: number; move: THREE.Vector3 }[] = [];
  const nSl = Math.round(st.cleave * 0.5);
  for (let i = 0; i < nSl; i++) {
    const k = entries[Math.floor(rand() * entries.length)];
    const a = rand() * Math.PI * 2, t = 0.55 + rand() * 0.5;
    const n = new THREE.Vector3(Math.cos(a) * Math.sin(t), Math.cos(t), Math.sin(a) * Math.sin(t));
    const p0 = new THREE.Vector3(k.x, k.h * (0.25 + rand() * 0.55), k.z);
    const down = new THREE.Vector3(0, -1, 0).addScaledVector(n, n.y).normalize(); // down the plane
    slumps.push({ n, d: n.dot(p0), move: down.multiplyScalar(0.04 + rand() * 0.09) });
  }
  // ---- crevice occlusion baked into the vertex colour: a side face is dark where a neighbouring column stands
  // in front of it and rises above that point; undersides of overhangs are dark too
  const occl = (self: number, v: THREE.Vector3, n: THREE.Vector3) => {
    let ao = 1;
    if (n.y < -0.35) ao *= 0.5;
    if (n.y > 0.6) return ao;
    const hx = Math.hypot(n.x, n.z) || 1;
    const qx = v.x + (n.x / hx) * sp * 0.5, qz = v.z + (n.z / hx) * sp * 0.5;
    let best = -1, bd = sp * 0.6;
    for (const j of neighbours(qx, qz)) {
      if (j === self) continue;
      const d = Math.hypot(seeds[j].x - qx, seeds[j].y - qz);
      if (d < bd) { bd = d; best = j; }
    }
    if (best >= 0) {
      const above = tops[best] - v.y;
      ao *= 1 - 0.72 * Math.min(1, Math.max(0, above / 1.2 + 0.15));
    }
    return ao;
  };
  const emit = (self: number, h: Hull, k: number) => {
    const r0 = k * (0.95 + rand() * 0.06), g0 = k, b0 = k * (1.0 + rand() * 0.1);
    for (const f of h.faces) {
      if (f.length < 3) continue;
      const n = faceNormal(f);
      if (!Number.isFinite(n.x) || n.lengthSq() < 0.5) continue;
      const cols = f.map((v) => (self < 0 ? 1 : occl(self, v, n)));
      for (let i = 1; i < f.length - 1; i++) {
        for (const vi of [0, i, i + 1]) {
          const v = f[vi], o = cols[vi];
          s.pos.push(v.x, v.y, v.z);
          s.nor.push(n.x, n.y, n.z);
          s.col!.push(r0 * o, g0 * o, b0 * o);
        }
      }
    }
  };
  const tmp = new THREE.Vector3();
  seeds.forEach((c, i) => {
    const poly = cell(seeds, i, neighbours(c.x, c.y), sp * 0.85 * sizeOf[i], st.gap * (0.6 + rand() * 0.9), rand);
    if (poly.length < 3) return;
    const k = owner[i];
    const top = tops[i];
    const cap = heightCap(c.x, c.y);
    if (top < 0.2) return;
    const yMin = k.name.startsWith('boulder') ? Math.min(floorHeight(c.x, c.y), 0) - 0.15 : BASE;
    const h = Hull.prism(poly, yMin, top);
    if (thickness(Hull.prism(poly, 0, 50)) < 0.22) return; // knife-thin cells at the group's rim read as loose plates
    // head: first plane follows the mass's own surface (slope of the height field, so heaps read as one sloping
    // body, not stacked crates), then one or two randomly tilted breaks
    {
      const e = sp * 0.5;
      const H = (x: number, z: number) => { let v = 0; for (const q of entries) v = Math.max(v, profile(q, st, x, z)); return v; };
      const gx = (H(c.x + e, c.y) - H(c.x - e, c.y)) / (2 * e), gz = (H(c.x, c.y + e) - H(c.x, c.y - e)) / (2 * e);
      const n = new THREE.Vector3(-gx * st.follow, 1, -gz * st.follow).normalize();
      if (!cut(h, n, n.dot(new THREE.Vector3(c.x, top, c.y)))) return;
    }
    const nh = 1 + (rand() < 0.6 ? 1 : 0);
    for (let j = 0; j < nh; j++) {
      const a = rand() * Math.PI * 2, t = rand() * st.tilt;
      tmp.set(Math.cos(a) * Math.sin(t), Math.cos(t), Math.sin(a) * Math.sin(t));
      if (!cut(h, tmp.clone(), tmp.dot(new THREE.Vector3(c.x, top - rand() * sp * 0.4 * (j + 0.3), c.y)))) return;
    }
    // under the canopy: slope down toward the rotunda so nothing pokes through the soffit
    if (Number.isFinite(cap)) {
      const toC = new THREE.Vector3(-c.x, 0, -c.y).normalize();
      tmp.set(toC.x * 0.35, 1, toC.z * 0.35).normalize();
      if (!cut(h, tmp.clone(), tmp.dot(new THREE.Vector3(c.x, cap, c.y)))) return;
    }
    for (const pl of planes) if (top > pl.y0 && top < pl.y1 + 2 && !cut(h, pl.n, pl.d)) return;
    // bedding joints → stacked blocks
    let parts: { h: Hull; move: THREE.Vector3 }[] = [{ h, move: new THREE.Vector3() }];
    const splitBy = (n: THREE.Vector3, d: number, gap: number, move: THREE.Vector3) => {
      parts = parts.flatMap(({ h: p, move: m }) => {
        const lo = cloneHull(p), hi = cloneHull(p);
        const okLo = cut(lo, n, d - gap / 2);
        const okHi = cut(hi, n.clone().negate(), -d - gap / 2);
        const out: { h: Hull; move: THREE.Vector3 }[] = [];
        if (okLo) out.push({ h: lo, move: m });
        if (okHi) out.push({ h: hi, move: okLo ? m.clone().add(move) : m });
        return out;
      });
    };
    const b = h.bounds();
    let y = b.min.y < -0.5 ? -0.3 - rand() * 0.4 : b.min.y;
    if (rand() < (st.bedSkip ?? 0)) y = Infinity;
    for (;;) {
      y += st.bed[0] + rand() * (st.bed[1] - st.bed[0]);
      if (y > b.max.y - 0.3) break;
      const n = new THREE.Vector3((rand() - 0.5) * 0.7, 1, (rand() - 0.5) * 0.7).normalize();
      splitBy(n, n.dot(new THREE.Vector3(c.x, y, c.y)), 0.035, new THREE.Vector3((rand() - 0.5) * 0.06, 0, (rand() - 0.5) * 0.06));
    }
    for (const sl of slumps) splitBy(sl.n, sl.d, 0.03, sl.move);
    // bottom to top; once a piece is culled (slivers left by the cuts read as floating plates), everything stacked
    // above it would float, so the column ends there
    parts.sort((a, b) => a.h.bounds().min.y - b.h.bounds().min.y);
    let culled = false;
    for (const { h: p, move } of parts) {
      if (culled || thickness(p) < 0.15) { culled = true; continue; }
      chamfer(p, rand, st.chipN + Math.floor(rand() * 2), st.chip * (0.4 + rand()), 0.15);
      if (thickness(p) < 0.1) { culled = true; continue; }
      // faces share vertex objects: move each vertex once
      const verts = new Set<THREE.Vector3>();
      for (const f of p.faces) for (const q of f) verts.add(q);
      const tl = tiltOf[i], ta = tl.length();
      const axis = new THREE.Vector3(tl.y, 0, -tl.x).normalize(); // rotating +y toward (tl.x, 0, tl.y)
      const pivot = new THREE.Vector3(c.x, Math.max(0, floorHeight(c.x, c.y)), c.y);
      for (const q of verts) {
        q.x += move.x + st.lean[0] * Math.max(0, q.y);
        q.y += move.y;
        q.z += move.z + st.lean[1] * Math.max(0, q.y);
        if (ta > 1e-4) q.sub(pivot).applyAxisAngle(axis, ta).add(pivot);
      }
      emit(i, p, st.tint * (0.88 + 0.24 * rand()));
    }
  });
  // ---- talus: loose fallen blocks around the foot
  const nT = Math.round(entries.length * (st.talus ?? 3));
  for (let i = 0; i < nT; i++) {
    const k = entries[Math.floor(rand() * entries.length)];
    const a = rand() * Math.PI * 2, d = k.r * (0.8 + rand() * 0.4);
    const x = k.x + Math.cos(a) * d, z = k.z + Math.sin(a) * d;
    const g = floorHeight(x, z);
    // mostly small, a few big fallen column sections
    const big = rand() < 0.2;
    const size = Math.min(sp, 0.9) * (big ? 0.9 + rand() * 0.6 : 0.3 + rand() * 0.5);
    const long = big && rand() < 0.6 ? 1.6 + rand() * 1.2 : 1;
    const h = Hull.prism(footprint(rand, x, z, size * long, size * (0.5 + rand() * 0.4), rand() * Math.PI, big ? 6 : 5), g - 0.35, g + size * (0.4 + rand() * 0.6));
    chamfer(h, rand, 6, size * 0.25, 0.4);
    // tumbled: tipped about its own centre
    const cen = h.centroid();
    const ax = new THREE.Vector3(rand() - 0.5, 0, rand() - 0.5).normalize(), ang = (rand() - 0.3) * 0.6;
    const vs = new Set<THREE.Vector3>();
    for (const f of h.faces) for (const q of f) vs.add(q);
    for (const q of vs) q.sub(cen).applyAxisAngle(ax, ang).add(cen);
    emit(-1, h, st.tint * (0.8 + rand() * 0.25));
  }
}

export function buildRocks(): Geo {
  const s = new Soup();
  s.color(1, 1, 1);
  const groups = new Map<string, Rock[]>();
  ROCKS.forEach((k) => {
    const g = groupOf(k.name);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(k);
  });
  let seed = 4000;
  for (const [g, list] of groups) {
    if (g === 'boulder') list.forEach((k, i) => boulderMass(k, rng(1000 + i * 97), s, 'boulder'));
    else basaltGroup(list, STYLES[g], seed++, s);
  }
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
