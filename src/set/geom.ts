import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DEG } from '../core/layout';

/**
 * Geometry toolkit for the set.
 *
 * Curved walls are authored FLAT in "bay space" and then bent onto a cylinder:
 *   u — along the wall, to the right as seen from the rotunda centre (increasing polar angle)
 *   y — up
 *   z — toward the centre (inward). z = 0 lies on the bend radius.
 * `bend(geo, R, aDeg)` maps (u, y, z) → polar angle a = aDeg + u / R, radius ρ = R − z.
 * The mapping is orientation-preserving, so faces keep their winding and normals stay correct.
 * Before bending, `tessellateU` splits triangles so nothing spans more than ~0.2 m along u (chord sag < 1 mm).
 */

export type Geo = THREE.BufferGeometry;

/** Keep only position + normal (+ color if asked) as non-indexed float attributes so everything merges. */
export function clean(g: Geo, keepColor = false): Geo {
  let out = g.index ? g.toNonIndexed() : g;
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  const res = new THREE.BufferGeometry();
  res.setAttribute('position', out.getAttribute('position').clone());
  res.setAttribute('normal', out.getAttribute('normal').clone());
  if (keepColor) {
    const c = out.getAttribute('color');
    if (c) res.setAttribute('color', c.clone());
    else {
      const n = res.getAttribute('position').count;
      res.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3));
    }
  }
  if (out !== g) out.dispose();
  return res;
}

export function merge(list: Geo[], keepColor = false): Geo {
  const parts = list.filter((g) => g.getAttribute('position')?.count).map((g) => clean(g, keepColor));
  if (!parts.length) return new THREE.BufferGeometry();
  const m = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return m;
}

/** Flat-shaded triangle soup builder. */
export class Soup {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] | null = null;
  private c: [number, number, number] = [1, 1, 1];
  color(r: number, g: number, b: number) {
    if (!this.col) this.col = new Array((this.pos.length / 3) * 3).fill(1);
    this.c = [r, g, b];
    return this;
  }
  tri(a: THREE.Vector3Like, b: THREE.Vector3Like, c: THREE.Vector3Like, n?: THREE.Vector3Like) {
    let nx: number, ny: number, nz: number;
    if (n) ({ x: nx, y: ny, z: nz } = n);
    else {
      const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
      const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
      nx = uy * vz - uz * vy; ny = uz * vx - ux * vz; nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
    }
    this.pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    this.nor.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    if (this.col) for (let i = 0; i < 3; i++) this.col.push(...this.c);
    return this;
  }
  /** quad a-b-c-d counter-clockwise when seen from the front */
  quad(a: THREE.Vector3Like, b: THREE.Vector3Like, c: THREE.Vector3Like, d: THREE.Vector3Like, n?: THREE.Vector3Like) {
    this.tri(a, b, c, n);
    this.tri(a, c, d, n);
    return this;
  }
  build(): Geo {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    if (this.col) g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    return g;
  }
}

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

export type Faces = Partial<Record<'px' | 'nx' | 'py' | 'ny' | 'pz' | 'nz', boolean>>;

/** Axis-aligned box between two corners. `skip` omits faces that are buried against neighbours. */
export function box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, skip: Faces = {}): Geo {
  const s = new Soup();
  if (!skip.pz) s.quad(V(x0, y0, z1), V(x1, y0, z1), V(x1, y1, z1), V(x0, y1, z1), V(0, 0, 1));
  if (!skip.nz) s.quad(V(x1, y0, z0), V(x0, y0, z0), V(x0, y1, z0), V(x1, y1, z0), V(0, 0, -1));
  if (!skip.px) s.quad(V(x1, y0, z1), V(x1, y0, z0), V(x1, y1, z0), V(x1, y1, z1), V(1, 0, 0));
  if (!skip.nx) s.quad(V(x0, y0, z0), V(x0, y0, z1), V(x0, y1, z1), V(x0, y1, z0), V(-1, 0, 0));
  if (!skip.py) s.quad(V(x0, y1, z1), V(x1, y1, z1), V(x1, y1, z0), V(x0, y1, z0), V(0, 1, 0));
  if (!skip.ny) s.quad(V(x0, y0, z0), V(x1, y0, z0), V(x1, y0, z1), V(x0, y0, z1), V(0, -1, 0));
  return s.build();
}

/**
 * Extrude a 2D outline (in the u/y plane) between z0 and z1, with optional holes. Front cap faces +z.
 * Side walls get hard per-edge normals.
 */
export function extrude(
  outline: THREE.Vector2[], holes: THREE.Vector2[][], z0: number, z1: number,
  caps: { front?: boolean; back?: boolean; sides?: boolean; outerSides?: boolean; holeSides?: boolean; skipBoxEdges?: boolean } = {},
): Geo {
  const s = new Soup();
  const { front = true, back = true, sides = true } = caps;
  const outerSides = caps.outerSides ?? sides;
  const holeSides = caps.holeSides ?? sides;
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
  for (const p of outline) { bx0 = Math.min(bx0, p.x); bx1 = Math.max(bx1, p.x); by0 = Math.min(by0, p.y); by1 = Math.max(by1, p.y); }
  const onBox = (p: THREE.Vector2, q: THREE.Vector2) => {
    const e = 1e-5;
    return (Math.abs(p.x - bx0) < e && Math.abs(q.x - bx0) < e) || (Math.abs(p.x - bx1) < e && Math.abs(q.x - bx1) < e)
      || (Math.abs(p.y - by0) < e && Math.abs(q.y - by0) < e) || (Math.abs(p.y - by1) < e && Math.abs(q.y - by1) < e);
  };
  const contour = THREE.ShapeUtils.isClockWise(outline) ? outline.slice().reverse() : outline;
  const hs = holes.map((h) => (THREE.ShapeUtils.isClockWise(h) ? h : h.slice().reverse()));
  const all = [contour, ...hs].flat();
  const tris = THREE.ShapeUtils.triangulateShape(contour, hs);
  for (const [a, b, c] of tris) {
    const A = all[a], B = all[b], C = all[c];
    if (front) s.tri(V(A.x, A.y, z1), V(B.x, B.y, z1), V(C.x, C.y, z1), V(0, 0, 1));
    if (back) s.tri(V(A.x, A.y, z0), V(C.x, C.y, z0), V(B.x, B.y, z0), V(0, 0, -1));
  }
  {
    const ring = (pts: THREE.Vector2[], skipBox: boolean) => {
      // pts CCW for the outer contour (normals outward), CW for holes (normals into the hole = away from material)
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], q = pts[(i + 1) % pts.length];
        const dx = q.x - p.x, dy = q.y - p.y;
        const l = Math.hypot(dx, dy);
        if (l < 1e-6) continue;
        if (skipBox && onBox(p, q)) continue;
        const n = V(dy / l, -dx / l, 0);
        s.quad(V(p.x, p.y, z0), V(q.x, q.y, z0), V(q.x, q.y, z1), V(p.x, p.y, z1), n);
      }
    };
    if (outerSides) ring(contour, !!caps.skipBoxEdges);
    if (holeSides) for (const h of hs) ring(h, false);
  }
  return s.build();
}

/** Round-headed (semicircular) arch outline: rectangle from y0 to the springing line + half circle. CCW. */
export function archOutline(cx: number, w: number, y0: number, spring: number, segs = 18): THREE.Vector2[] {
  const r = w / 2;
  const pts = [new THREE.Vector2(cx - r, y0), new THREE.Vector2(cx + r, y0)];
  for (let i = 0; i <= segs; i++) {
    const t = (i / segs) * Math.PI;
    pts.push(new THREE.Vector2(cx + Math.cos(t) * r, spring + Math.sin(t) * r));
  }
  return pts;
}

/** Segment-rect outline, CCW. */
export function rectOutline(x0: number, x1: number, y0: number, y1: number): THREE.Vector2[] {
  return [new THREE.Vector2(x0, y0), new THREE.Vector2(x1, y0), new THREE.Vector2(x1, y1), new THREE.Vector2(x0, y1)];
}

/**
 * Thin band following a 2D path (u/y plane) — used for gold arch lines, moulding outlines, reveals.
 * `width` is in-plane, the band spans z0..z1. Open path unless `closed`.
 */
export function band(path: THREE.Vector2[], width: number, z0: number, z1: number, closed = false): Geo {
  const parts: Geo[] = [];
  const n = path.length;
  const segCount = closed ? n : n - 1;
  // compute mitred offset points
  const off = (i: number) => {
    const p = path[i];
    const prev = path[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const next = path[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    const t1 = new THREE.Vector2().subVectors(p, prev);
    const t2 = new THREE.Vector2().subVectors(next, p);
    if (t1.lengthSq() < 1e-12) t1.copy(t2);
    if (t2.lengthSq() < 1e-12) t2.copy(t1);
    t1.normalize(); t2.normalize();
    const t = t1.add(t2).normalize();
    const nrm = new THREE.Vector2(-t.y, t.x);
    const cos = nrm.dot(new THREE.Vector2(-t2.y, t2.x));
    const k = (width / 2) / Math.max(0.35, cos);
    return [p.clone().addScaledVector(nrm, k), p.clone().addScaledVector(nrm, -k)];
  };
  const o = path.map((_, i) => off(i));
  for (let i = 0; i < segCount; i++) {
    const a = o[i], b = o[(i + 1) % n];
    // quad between left/right offsets
    const outline = [a[1], b[1], b[0], a[0]];
    parts.push(extrude(outline, [], z0, z1, { back: false }));
  }
  return merge(parts);
}

/**
 * Smooth lining of an opening: quads along an open 2D path (bay space) from z0 to z1, facing left of travel (into
 * the opening for a CCW contour). Normals are averaged at each path vertex, so a reveal that runs up a straight jamb
 * and round an arch head reflects as one continuous surface (no facet bands, no seam at the springing).
 */
export function lining(path: THREE.Vector2[], z0: number, z1: number): Geo {
  const pts = path.filter((p, i) => i === 0 || p.distanceToSquared(path[i - 1]) > 1e-12);
  const segN = pts.slice(0, -1).map((p, i) => {
    const q = pts[i + 1];
    const l = Math.hypot(q.x - p.x, q.y - p.y);
    return new THREE.Vector2((q.y - p.y) / l, -(q.x - p.x) / l);
  });
  const vN = pts.map((_, i) => {
    const a = segN[Math.max(0, i - 1)], b = segN[Math.min(segN.length - 1, i)];
    return a.clone().add(b).normalize();
  });
  const pos: number[] = [], nor: number[] = [];
  const put = (k: number, z: number) => { pos.push(pts[k].x, pts[k].y, z); nor.push(vN[k].x, vN[k].y, 0); };
  for (let i = 0; i < pts.length - 1; i++) {
    put(i, z0); put(i + 1, z0); put(i + 1, z1);
    put(i, z0); put(i + 1, z1); put(i, z1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  fixWinding(g);
  return g;
}

/**
 * Slice every triangle by the planes u = k·step (global grid) so nothing spans more than `step` along u.
 * Because the grid is shared, neighbouring triangles are split at the same places (no T-junction cracks).
 */
export function tessellateU(g: Geo, step = 0.2): Geo {
  const src = g.index ? g.toNonIndexed() : g;
  const P = src.getAttribute('position');
  const N = src.getAttribute('normal');
  const C = src.getAttribute('color');
  const stride = C ? 9 : 6;
  const out: number[] = [];
  const vert = (i: number) => {
    const v = [P.getX(i), P.getY(i), P.getZ(i), N.getX(i), N.getY(i), N.getZ(i)];
    if (C) v.push(C.getX(i), C.getY(i), C.getZ(i));
    return v;
  };
  const lerp = (a: number[], b: number[], t: number) => a.map((x, k) => x + (b[k] - x) * t);
  const clip = (poly: number[][], u: number, keepAbove: boolean) => {
    const res: number[][] = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const ina = keepAbove ? a[0] >= u : a[0] <= u;
      const inb = keepAbove ? b[0] >= u : b[0] <= u;
      if (ina) res.push(a);
      if (ina !== inb) res.push(lerp(a, b, (u - a[0]) / (b[0] - a[0])));
    }
    return res;
  };
  for (let t = 0; t < P.count; t += 3) {
    const tri = [vert(t), vert(t + 1), vert(t + 2)];
    const u0 = Math.min(tri[0][0], tri[1][0], tri[2][0]);
    const u1 = Math.max(tri[0][0], tri[1][0], tri[2][0]);
    const k0 = Math.floor(u0 / step), k1 = Math.ceil(u1 / step);
    if (k1 - k0 <= 1) { for (const v of tri) out.push(...v); continue; }
    for (let k = k0; k < k1; k++) {
      let poly = clip(tri, k * step, true);
      if (poly.length < 3) continue;
      poly = clip(poly, (k + 1) * step, false);
      if (poly.length < 3) continue;
      for (let i = 1; i < poly.length - 1; i++) out.push(...poly[0], ...poly[i], ...poly[i + 1]);
    }
  }
  const n = out.length / stride;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = C ? new Float32Array(n * 3) : null;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) { pos[i * 3 + k] = out[i * stride + k]; nor[i * 3 + k] = out[i * stride + 3 + k]; if (col) col[i * 3 + k] = out[i * stride + 6 + k]; }
  }
  const res = new THREE.BufferGeometry();
  res.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  res.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  if (col) res.setAttribute('color', new THREE.BufferAttribute(col, 3));
  if (src !== g) src.dispose();
  return res;
}

/** Bend flat bay-space geometry onto a cylinder of radius R. `aDeg` is the polar angle at u = 0. */
export function bend(g: Geo, R: number, aDeg: number, maxU = 0.2): Geo {
  const t = tessellateU(g, maxU);
  const P = t.getAttribute('position') as THREE.BufferAttribute;
  const N = t.getAttribute('normal') as THREE.BufferAttribute;
  const a0 = aDeg * DEG;
  for (let i = 0; i < P.count; i++) {
    const u = P.getX(i), y = P.getY(i), z = P.getZ(i);
    const a = a0 + u / R;
    const s = Math.sin(a), c = Math.cos(a);
    const rho = R - z;
    P.setXYZ(i, rho * s, y, -rho * c);
    const nu = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
    // tangent t = (cos a, 0, sin a); inward = (-sin a, 0, cos a)
    const nx = nu * c - nz * s;
    const nzz = nu * s + nz * c;
    const l = Math.hypot(nx, ny, nzz) || 1;
    N.setXYZ(i, nx / l, ny / l, nzz / l);
  }
  return t;
}

/**
 * Surface of revolution from a 2D profile of (ρ, y) points, swept between polar angles a0..a1 (degrees).
 * Each profile edge gets its own hard normal (crisp architectural mouldings); smooth around the sweep.
 * Profile order: counter-clockwise when drawn with ρ to the right and y up (solid on the left of each edge).
 */
export function lathe(profile: [number, number][], a0: number, a1: number, segs: number, closeProfile = true, endCaps = false): Geo {
  const s = new Soup();
  const n = profile.length;
  const edges = closeProfile ? n : n - 1;
  const A = (k: number) => (a0 + ((a1 - a0) * k) / segs) * DEG;
  const P = (r: number, y: number, a: number) => V(r * Math.sin(a), y, -r * Math.cos(a));
  for (let e = 0; e < edges; e++) {
    const [r0, y0] = profile[e];
    const [r1, y1] = profile[(e + 1) % n];
    const dr = r1 - r0, dy = y1 - y0;
    const l = Math.hypot(dr, dy);
    if (l < 1e-6) continue;
    // in-profile normal for clockwise traversal: rotate tangent by -90°: (dy, -dr)
    const pr = dy / l, py = -dr / l;
    for (let k = 0; k < segs; k++) {
      const aa = A(k), ab = A(k + 1);
      const na = V(pr * Math.sin(aa), py, -pr * Math.cos(aa));
      const nb = V(pr * Math.sin(ab), py, -pr * Math.cos(ab));
      const p00 = P(r0, y0, aa), p01 = P(r0, y0, ab), p11 = P(r1, y1, ab), p10 = P(r1, y1, aa);
      // winding: front face along the computed normal
      const pos = s.pos, nor = s.nor;
      const push = (p: THREE.Vector3, nn: THREE.Vector3) => { pos.push(p.x, p.y, p.z); nor.push(nn.x, nn.y, nn.z); };
      push(p00, na); push(p10, na); push(p11, nb);
      push(p00, na); push(p11, nb); push(p01, nb);
    }
  }
  const g = s.build();
  fixWinding(g);
  if (endCaps && closeProfile) return merge([g, profileCap(profile, a0, -1), profileCap(profile, a1, 1)]);
  return g;
}

/** flat cap closing a swept profile at polar angle `ang` (sign −1 faces decreasing angle) */
export function profileCap(profile: [number, number][], ang: number, sign: number): Geo {
  const pts = profile.map(([r, y]) => new THREE.Vector2(r, y));
  const cap = extrude(pts, [], 0, 0, { back: false, sides: false });
  const P2 = cap.getAttribute('position') as THREE.BufferAttribute;
  const N2 = cap.getAttribute('normal') as THREE.BufferAttribute;
  const a = ang * DEG;
  const tx = Math.cos(a), tz = Math.sin(a);
  for (let i = 0; i < P2.count; i++) {
    const r = P2.getX(i), y = P2.getY(i);
    P2.setXYZ(i, r * Math.sin(a), y, -r * Math.cos(a));
    N2.setXYZ(i, tx * sign, 0, tz * sign);
  }
  fixWinding(cap);
  return cap;
}

/** Make every triangle's winding agree with its stored normals (front face = normal side). */
export function fixWinding(g: Geo) {
  const P = g.getAttribute('position') as THREE.BufferAttribute;
  const N = g.getAttribute('normal') as THREE.BufferAttribute;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < P.count; i += 3) {
    a.fromBufferAttribute(P, i); b.fromBufferAttribute(P, i + 1); c.fromBufferAttribute(P, i + 2);
    n.fromBufferAttribute(N, i).add(new THREE.Vector3().fromBufferAttribute(N, i + 1)).add(new THREE.Vector3().fromBufferAttribute(N, i + 2));
    const f = b.clone().sub(a).cross(c.clone().sub(a));
    if (f.dot(n) < 0) {
      // swap vertices 1 and 2 (positions + normals)
      for (const attr of [P, N]) {
        const x = attr.getX(i + 1), y = attr.getY(i + 1), z = attr.getZ(i + 1);
        attr.setXYZ(i + 1, attr.getX(i + 2), attr.getY(i + 2), attr.getZ(i + 2));
        attr.setXYZ(i + 2, x, y, z);
      }
      const C = g.getAttribute('color') as THREE.BufferAttribute | undefined;
      if (C) {
        const x = C.getX(i + 1), y = C.getY(i + 1), z = C.getZ(i + 1);
        C.setXYZ(i + 1, C.getX(i + 2), C.getY(i + 2), C.getZ(i + 2));
        C.setXYZ(i + 2, x, y, z);
      }
    }
  }
}

/** Apply a matrix to positions + normals in place. */
export function xform(g: Geo, m: THREE.Matrix4): Geo {
  g.applyMatrix4(m);
  return g;
}

export const T = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);
export const RY = (a: number) => new THREE.Matrix4().makeRotationY(a);

/**
 * Like `lathe`, but the profile may change with the sweep angle (same point count at every angle).
 * `profileAt(aDeg)` returns CCW (ρ, y) points; edges get analytic hard normals per profile edge.
 */
export function latheVar(profileAt: (aDeg: number) => [number, number][], a0: number, a1: number, segs: number, endCaps = false): Geo {
  const s = new Soup();
  const profs: [number, number][][] = [];
  for (let k = 0; k <= segs; k++) profs.push(profileAt(a0 + ((a1 - a0) * k) / segs));
  const n = profs[0].length;
  const P = (r: number, y: number, a: number) => new THREE.Vector3(r * Math.sin(a), y, -r * Math.cos(a));
  for (let e = 0; e < n; e++) {
    for (let k = 0; k < segs; k++) {
      const aa = (a0 + ((a1 - a0) * k) / segs) * DEG, ab = (a0 + ((a1 - a0) * (k + 1)) / segs) * DEG;
      const [r0a, y0a] = profs[k][e], [r1a, y1a] = profs[k][(e + 1) % n];
      const [r0b, y0b] = profs[k + 1][e], [r1b, y1b] = profs[k + 1][(e + 1) % n];
      const la = Math.hypot(r1a - r0a, y1a - y0a), lb = Math.hypot(r1b - r0b, y1b - y0b);
      if (la < 1e-6 && lb < 1e-6) continue;
      const nrm = (r0: number, y0: number, r1: number, y1: number, a: number) => {
        const l = Math.hypot(r1 - r0, y1 - y0) || 1;
        const pr = (y1 - y0) / l, py = -(r1 - r0) / l;
        return new THREE.Vector3(pr * Math.sin(a), py, -pr * Math.cos(a));
      };
      const na = la > 1e-6 ? nrm(r0a, y0a, r1a, y1a, aa) : nrm(r0b, y0b, r1b, y1b, aa);
      const nb = lb > 1e-6 ? nrm(r0b, y0b, r1b, y1b, ab) : nrm(r0a, y0a, r1a, y1a, ab);
      const p00 = P(r0a, y0a, aa), p10 = P(r1a, y1a, aa), p01 = P(r0b, y0b, ab), p11 = P(r1b, y1b, ab);
      const push = (p: THREE.Vector3, nn: THREE.Vector3) => { s.pos.push(p.x, p.y, p.z); s.nor.push(nn.x, nn.y, nn.z); };
      // skip zero-area triangles
      const area = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => b.clone().sub(a).cross(c.clone().sub(a)).lengthSq();
      if (area(p00, p10, p11) > 1e-12) { push(p00, na); push(p10, na); push(p11, nb); }
      if (area(p00, p11, p01) > 1e-12) { push(p00, na); push(p11, nb); push(p01, nb); }
    }
  }
  const g = s.build();
  fixWinding(g);
  if (endCaps) return merge([g, profileCap(profs[0], a0, -1), profileCap(profs[segs], a1, 1)]);
  return g;
}
