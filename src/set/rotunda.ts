import * as THREE from 'three';
import { CANOPY, DEG, ROTUNDA, canopyUnderside } from '../core/layout';
import { Soup, archOutline, band, bend, box, extrude, fixWinding, lathe, latheVar, rectOutline, type Geo } from './geom';
import { Hull, chamfer, footprint, rng } from './rocks';

/**
 * The rotunda: three stepped tiers on a C-shaped arc, the canopy ring and its crown.
 * Returns geometry lists per material bucket.
 */
export interface Buckets {
  plaster: Geo[];
  pale: Geo[];
  trim: Geo[];
  gold: Geo[];
}

const v2 = (x: number, y: number) => new THREE.Vector2(x, y);
const SPAN = ROTUNDA.arcEnd - ROTUNDA.arcStart;
/** depth of the end blocks (antae) that close each tier's wall ends, in metres along the wall */
const ANTA = 0.42;
/** walls overlap the ledges above/below by this much so joints never open in the shadow map */
const OV = 0.05;

/** polygon going around a round-headed notch that opens at the bottom edge (y = 0) of a w × h panel. CCW. */
function notchedPanel(w: number, h: number, cx: number, nw: number, spring: number, segs = 20): THREE.Vector2[] {
  const r = nw / 2;
  const pts = [v2(0, 0), v2(cx - r, 0)];
  for (let i = segs; i >= 0; i--) {
    const t = (i / segs) * Math.PI; // from left (π) over the top to right (0)
    pts.push(v2(cx + Math.cos(t) * r, spring + Math.sin(t) * r));
  }
  pts.push(v2(cx + r, 0), v2(w, 0), v2(w, h), v2(0, h));
  return pts;
}

/** path following a round-headed outline (open at the bottom) offset by `off` outside the opening */
function archPath(cx: number, nw: number, y0: number, spring: number, off: number, segs = 24): THREE.Vector2[] {
  const r = nw / 2 + off;
  const pts = [v2(cx - r, y0)];
  for (let i = segs; i >= 0; i--) {
    const t = (i / segs) * Math.PI;
    pts.push(v2(cx + Math.cos(t) * r, spring + Math.sin(t) * r));
  }
  pts.push(v2(cx + r, y0));
  return pts;
}

/** segmental-arch-headed rectangle outline (CCW) */
function segmentalOutline(x0: number, x1: number, y0: number, y1: number, rise: number, segs = 10): THREE.Vector2[] {
  const pts = [v2(x0, y0), v2(x1, y0), v2(x1, y1)];
  const half = (x1 - x0) / 2;
  const cx = (x0 + x1) / 2;
  // circle through (x0,y1), (x1,y1), (cx, y1+rise)
  const R = (half * half + rise * rise) / (2 * rise);
  const cy = y1 + rise - R;
  const a0 = Math.atan2(y1 - cy, x1 - cx), a1 = Math.atan2(y1 - cy, x0 - cx);
  for (let i = 1; i < segs; i++) {
    const a = a0 + ((a1 - a0) * i) / segs;
    pts.push(v2(cx + Math.cos(a) * R, cy + Math.sin(a) * R));
  }
  pts.push(v2(x0, y1));
  return pts;
}

/** quads lining an opening along a 2D path (bay space), from z0 to z1, facing into the opening */
function goldLining(path: THREE.Vector2[], z0: number, z1: number): Geo {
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

/** two slim pilaster strips either side of bay boundary u, on a shared base, under a shared capital */
function pilasterPair(u: number, capTop: number, out: Geo[]) {
  out.push(box(u - 0.26, u + 0.26, 0, 0.3, 0, 0.2, { ny: true }));
  out.push(box(u - 0.2, u - 0.06, 0.3, capTop, 0, 0.15, { ny: true, py: true }));
  out.push(box(u + 0.06, u + 0.2, 0.3, capTop, 0, 0.15, { ny: true, py: true }));
  out.push(box(u - 0.28, u + 0.28, capTop, capTop + 0.17, 0, 0.22));
}

function tierBays(R: number, n: number, build: (b: number, i: number) => Partial<Buckets>, out: Buckets) {
  const b = (R * SPAN * DEG) / n;
  for (let i = 0; i < n; i++) {
    const parts = build(b, i);
    const a = ROTUNDA.arcStart + (SPAN * i) / n;
    for (const k of Object.keys(parts) as (keyof Buckets)[]) for (const g of parts[k]!) out[k].push(bend(g, R, a));
  }
  return b;
}

/** end blocks closing a tier at both ends of the arc */
function antae(R: number, y0: number, y1: number, zBack: number, zFront: number, out: Geo[]) {
  const L = R * SPAN * DEG;
  out.push(bend(box(-ANTA, 0, y0, y1, zBack, zFront, { ny: true }), R, ROTUNDA.arcStart));
  out.push(bend(box(L, L + ANTA, y0, y1, zBack, zFront, { ny: true }), R, ROTUNDA.arcStart));
}

export function buildRotunda(): Buckets {
  const out: Buckets = { plaster: [], pale: [], trim: [], gold: [] };
  const { lower, cornice1, gallery1, cornice2, gallery2, wallThickness: T1 } = ROTUNDA;
  const R1 = lower.r, R2 = gallery1.r, R3 = gallery2.r;
  const T2 = gallery1.t, T3 = gallery2.t;
  const aPad = (R: number) => (ANTA / R) / DEG;

  // ---------------------------------------------------------------- stage 1: blind arcade
  const H1 = lower.y1 - lower.y0;
  const capTop = H1 - 0.4;
  tierBays(R1, lower.bays, (b) => {
    const cx = b / 2;
    const nw = Math.min(1.08, b * 0.56);
    const spring = Math.min(2.05, capTop - nw / 2 - 0.62);
    const dN = 0.4;
    const plaster: Geo[] = [];
    const gold: Geo[] = [];
    // face plate with the niche notch (its notch sides are the niche reveals). The notch is 1 cm wider than the
    // niche so the gold lining below sits in front of the plaster reveal (no coplanar faces)
    plaster.push(extrude(notchedPanel(b, H1 + OV, cx, nw + 0.02, spring), [], -dN, 0, { back: false, skipBoxEdges: true }));
    // wall body behind: its front face is the niche back, its back face the exterior
    plaster.push(box(0, b, 0, H1 + OV, -T1, -dN, { px: true, nx: true, py: true, ny: true }));
    // gold border: a lining on the first few cm of the reveal + a narrow band on the face around the opening
    gold.push(goldLining(archPath(cx, nw, 0.0, spring, 0.0, 28), -0.075, 0.0));
    gold.push(band(archPath(cx, nw, 0.0, spring, 0.022, 28), 0.05, 0, 0.018));
    // raised rectangular panel moulding above the niche, and a tall outline framing the bay field
    const top = spring + nw / 2;
    const qx0 = cx - nw / 2 - 0.06, qx1 = cx + nw / 2 + 0.06, qy0 = top + 0.17, qy1 = capTop - 0.12;
    plaster.push(band([v2(qx0, qy0), v2(qx1, qy0), v2(qx1, qy1), v2(qx0, qy1)], 0.075, 0, 0.07, true));
    const px0 = 0.36, px1 = b - 0.36, py1 = top + 0.07;
    plaster.push(band([v2(px0, 0.2), v2(px0, py1), v2(px1, py1), v2(px1, 0.2)], 0.06, 0, 0.045));
    // paired pilaster strips at the bay boundary on a shared base, under a shared capital
    pilasterPair(0, capTop, plaster);
    // plinth strips either side of the niche
    plaster.push(box(0.27, cx - nw / 2 - 0.08, 0, 0.2, 0, 0.05, { ny: true }));
    plaster.push(box(cx + nw / 2 + 0.08, b - 0.27, 0, 0.2, 0, 0.05, { ny: true }));
    return { plaster, gold };
  }, out);
  // last pilaster + frieze band over the full arc
  {
    const L = R1 * SPAN * DEG;
    const last: Geo[] = [];
    pilasterPair(L, capTop, last);
    for (const g of last) out.plaster.push(bend(g, R1, ROTUNDA.arcStart));
    out.plaster.push(bend(box(0, L, capTop + 0.16, H1 + OV, 0, 0.05, { px: true, nx: true, py: true }), R1, ROTUNDA.arcStart));
    antae(R1, 0, H1 + OV, -T1, 0.13, out.plaster);
  }

  // ---------------------------------------------------------------- cornice 1 (broad soffit R1 → R2)
  {
    const y0 = cornice1.y0, y1 = cornice1.y1;
    out.plaster.push(latheVar((a) => {
      const e = damage(a, BREAKS1);
      return [
        [R2 - 0.05 + e * 0.03, y0 + e * 0.16], [R1 + T1 + 0.04, y0], [R1 + T1 + 0.04, y1], [R2 - 0.2 + e * 0.17, y1 - e * 0.07], [R2 - 0.2 + e * 0.17, y0 + 0.2 + e * 0.02], [R2 - 0.05 + e * 0.03, y0 + 0.2 + e * 0.02],
      ];
    }, ROTUNDA.arcStart - aPad(R2), ROTUNDA.arcEnd + aPad(R2), 440, true));
    fallen(BREAKS1, R1 - 0.55, out.plaster);
  }

  // ---------------------------------------------------------------- stage 2: lower window gallery
  const H2 = gallery1.y1 - gallery1.y0;
  mark(out);
  tierBays(R2, gallery1.bays, (b) => {
    const cx = b / 2;
    const ww = Math.min(0.8, b * 0.46), wy0 = 0.34, wy1 = H2 - 0.2;
    const rw = ww / 2 + 0.17;
    const plaster: Geo[] = [];
    const trim: Geo[] = [];
    const dR = 0.1;
    const recess = segmentalOutline(cx - rw, cx + rw, wy0 - 0.1, wy1 + 0.02, 0.13);
    const win = rectOutline(cx - ww / 2, cx + ww / 2, wy0, wy1);
    plaster.push(extrude(rectOutline(0, b, -OV, H2 + OV), [recess], -dR, 0, { back: false, skipBoxEdges: true }));
    plaster.push(extrude(rectOutline(0, b, -OV, H2 + OV), [win], -T2, -dR, { skipBoxEdges: true }));
    windowFrame(cx, ww, wy0, wy1, -T2 * 0.55, trim);
    // sill
    plaster.push(box(cx - rw - 0.02, cx + rw + 0.02, wy0 - 0.16, wy0 - 0.08, -dR, 0.07, { nz: true }));
    // pilaster block between windows with a small console under the ledge
    plaster.push(box(-0.17, 0.17, -OV, H2 + OV, 0, 0.15, { py: true, ny: true }));
    plaster.push(box(-0.2, 0.2, H2 - 0.2, H2 + OV, 0.15, 0.2, { py: true }));
    plaster.push(box(-0.12, 0.12, H2 - 0.5, H2 - 0.2, 0.15, 0.24, {}));
    return { plaster, trim };
  }, out);
  {
    const L = R2 * SPAN * DEG;
    out.plaster.push(bend(box(L - 0.17, L + 0.17, -OV, H2 + OV, 0, 0.15, { py: true, ny: true }), R2, ROTUNDA.arcStart, 0.2));
    antae(R2, -OV, H2 + OV, -T2, 0.15, out.plaster);
  }
  // lift gallery 1 into place
  liftLast(out, gallery1.y0);

  // ---------------------------------------------------------------- cornice 2 (broad soffit R2 → R3)
  {
    const y0 = cornice2.y0, y1 = cornice2.y1;
    out.plaster.push(latheVar((a) => {
      const e = damage(a, BREAKS2);
      return [
        [R3 - 0.05 + e * 0.03, y0 + e * 0.14], [R2 + T2 + 0.04, y0], [R2 + T2 + 0.04, y1], [R3 - 0.2 + e * 0.17, y1 - e * 0.06], [R3 - 0.2 + e * 0.17, y0 + 0.18 + e * 0.02], [R3 - 0.05 + e * 0.03, y0 + 0.18 + e * 0.02],
      ];
    }, ROTUNDA.arcStart - aPad(R3), ROTUNDA.arcEnd + aPad(R3), 440, true));
    fallen(BREAKS2, R1 - 1.1, out.plaster);
  }

  // ---------------------------------------------------------------- stage 3: upper window gallery
  const H3 = gallery2.y1 - gallery2.y0;
  mark(out);
  tierBays(R3, gallery2.bays, (b) => {
    const cx = b / 2;
    const ww = Math.min(0.64, b * 0.46), wy0 = 0.3, wy1 = H3 - 0.24;
    const rw = ww / 2 + 0.14;
    const plaster: Geo[] = [];
    const trim: Geo[] = [];
    const dR = 0.09;
    const recess = segmentalOutline(cx - rw, cx + rw, wy0 - 0.09, wy1 + 0.02, 0.1);
    const win = rectOutline(cx - ww / 2, cx + ww / 2, wy0, wy1);
    plaster.push(extrude(rectOutline(0, b, -OV, H3 + OV), [recess], -dR, 0, { back: false, skipBoxEdges: true }));
    plaster.push(extrude(rectOutline(0, b, -OV, H3 + OV), [win], -T3, -dR, { skipBoxEdges: true }));
    windowFrame(cx, ww, wy0, wy1, -T3 * 0.55, trim);
    plaster.push(box(cx - rw - 0.02, cx + rw + 0.02, wy0 - 0.14, wy0 - 0.07, -dR, 0.06, { nz: true }));
    plaster.push(box(-0.14, 0.14, -OV, H3 + OV, 0, 0.13, { py: true, ny: true }));
    return { plaster, trim };
  }, out);
  {
    const L = R3 * SPAN * DEG;
    out.plaster.push(bend(box(L - 0.14, L + 0.14, -OV, H3 + OV, 0, 0.13, { py: true, ny: true }), R3, ROTUNDA.arcStart));
    antae(R3, -OV, H3 + OV, -T3, 0.13, out.plaster);
  }
  liftLast(out, gallery2.y0);

  // ---------------------------------------------------------------- drum coping (rim of the oculus from inside)
  {
    const y = gallery2.y1;
    out.plaster.push(lathe([
      [R3 - 0.16, y], [R3 + T3 + 0.12, y], [R3 + T3 + 0.12, y + 0.16], [R3 - 0.1, y + 0.16], [R3 - 0.1, y + 0.08], [R3 - 0.16, y + 0.08],
    ], ROTUNDA.arcStart - aPad(R3), ROTUNDA.arcEnd + aPad(R3), 200, true, true));
  }

  // ---------------------------------------------------------------- attic: fills cornice 2 → soffit along the C
  {
    out.plaster.push(lathe([
      [CANOPY.innerR, cornice2.y1], [R2 + T2 + 0.04, cornice2.y1], [R2 + T2 + 0.04, canopyUnderside(R2 + T2 + 0.04) + 0.05], [CANOPY.innerR, CANOPY.soffitIn + 0.05],
    ], ROTUNDA.arcStart - aPad(R2), ROTUNDA.arcEnd + aPad(R2), 200, true, true));
  }

  // ---------------------------------------------------------------- canopy (conical soffit, thick front fascia, slotted crown band)
  {
    const { innerR, outerR, soffitIn, y0, y1, y1Back, slabTop, crown } = CANOPY;
    const smooth = (e0: number, e1: number, x: number) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
    const front = (a: number) => 180 - Math.abs(((a % 360) + 540) % 360 - 180); // 0 at the front centre (a = 180), 180 at the back
    // One swept profile: conical soffit → thick plain fascia → step back (lip) → shadowed neck → second disc → last
    // small tier → roof falling to the hole. Behind the rotunda every tier collapses to the low back rim.
    const C = crown;
    out.plaster.push(latheVar((a) => {
      const f = front(a);
      const k = 1 - smooth(C.halfArc - 30, C.halfArc + 10, f); // 1 over the visible arc, 0 behind
      const L = (v: number) => y1Back + (v - y1Back) * k;
      const chip = damage(a, RIM_CHIPS) * 0.24;
      const yF = L(y1), yN = L(C.y0), yU = L(C.y1), yT = L(C.top);
      const rN = outerR - C.lip * k, rU = outerR - (outerR - C.outerR) * k, rT = outerR - (outerR - C.topR) * k;
      return [
        [innerR, soffitIn], [outerR - chip, y0 - chip * 0.15], [outerR, y0 + chip * 0.9], [outerR, yF],
        [rN, yF], [rN, yN], [rU, yN], [rU, yU], [rT, yU], [rT, yT],
        [innerR + 0.5, Math.max(slabTop + 0.25, yT - 0.6 * k)], [innerR, slabTop],
      ];
    }, 0, 360, 720));
  }
  return out;
}

// --- ruin: where the mouldings have broken away (polar degrees, half-width degrees) ----------------------------
const BREAKS1: [number, number][] = [[-71, 5.5], [16, 3.2], [74, 4.2]];
const BREAKS2: [number, number][] = [[-38, 4.0], [48, 6.0]];
const RIM_CHIPS: [number, number][] = [[148, 2.2], [197, 1.4], [232, 3.0], [-118, 2.5]];

function hashA(a: number) { const x = Math.sin(a * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }
/** 0..1 erosion at polar angle a: soft-edged bumps with a jagged, per-step random profile */
function damage(a: number, spots: [number, number][]) {
  let e = 0;
  for (const [c, w] of spots) {
    const t = 1 - Math.abs(a - c) / w;
    if (t > 0) e = Math.max(e, Math.sqrt(t) * (0.55 + 0.45 * hashA(Math.round(a * 4) + c)));
  }
  return e;
}

/** chipped blocks of fallen moulding lying on the floor below each break */
function fallen(spots: [number, number][], r: number, out: Geo[]) {
  const rand = rng(Math.round(r * 100));
  const s = new Soup();
  for (const [c, w] of spots) {
    const n = 2 + Math.floor(w / 1.5);
    for (let i = 0; i < n; i++) {
      const a = (c + (rand() - 0.5) * w * 1.4) * DEG;
      const rr = r - rand() * 0.9;
      const x = rr * Math.sin(a), z = -rr * Math.cos(a);
      const size = 0.22 + rand() * 0.34;
      const h = Hull.prism(footprint(rand, x, z, size * (1.0 + rand() * 0.8), size * 0.55, rand() * Math.PI, 4), -0.05, size * (0.35 + rand() * 0.35));
      chamfer(h, rand, 5, size * 0.25, 0.4);
      h.emit(s);
    }
  }
  out.push(s.build());
}

// --- helpers to lift the geometry added since the last mark to a tier's base height --------------------------
let marks: Record<keyof Buckets, number> = { plaster: 0, pale: 0, trim: 0, gold: 0 };
function mark(out: Buckets) {
  marks = { plaster: out.plaster.length, pale: out.pale.length, trim: out.trim.length, gold: out.gold.length };
}
function liftLast(out: Buckets, dy: number) {
  for (const k of Object.keys(marks) as (keyof Buckets)[]) {
    for (let i = marks[k]; i < out[k].length; i++) out[k][i].translate(0, dy, 0);
  }
  mark(out);
}

/** white window frame with a mullion cross, set at depth zc inside the reveal */
function windowFrame(cx: number, ww: number, y0: number, y1: number, zc: number, trim: Geo[]) {
  const f = 0.055, d = 0.05;
  const outer = rectOutline(cx - ww / 2 - 0.012, cx + ww / 2 + 0.012, y0 - 0.012, y1 + 0.012);
  const inner = rectOutline(cx - ww / 2 + f, cx + ww / 2 - f, y0 + f, y1 - f);
  trim.push(extrude(outer, [inner], zc - d, zc + d, { outerSides: false }));
  const ty = y0 + (y1 - y0) * 0.7;
  trim.push(box(cx - 0.022, cx + 0.022, y0 + f, y1 - f, zc - d * 0.8, zc + d * 0.8, { py: true, ny: true }));
  trim.push(box(cx - ww / 2 + f, cx - 0.022, ty - 0.02, ty + 0.02, zc - d * 0.8, zc + d * 0.8, { px: true, nx: true }));
  trim.push(box(cx + 0.022, cx + ww / 2 - f, ty - 0.02, ty + 0.02, zc - d * 0.8, zc + d * 0.8, { px: true, nx: true }));
}

export { archOutline };
