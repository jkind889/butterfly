import { ARCADE, CANOPY, COLUMN, DEG, PIER, ROTUNDA, floorHeight } from '../core/layout';

/**
 * Analytic solids built from core/layout.ts (read at run time, so they follow the set agent's numbers).
 * Each shape pushes a point out to its nearest face plus a margin (the cloth's half-thickness + safety).
 */

type Sector = { kind: 'sector'; r0: number; r1: number; a0: number; a1: number; y0: number; y1: number; holes?: Hole[] };
type Hole = { a: number; halfW: number; h: number }; // round-headed opening in a sector wall (arcade)
type Cyl = { kind: 'cyl'; x: number; z: number; r: number; y0: number; y1: number };
type Box = { kind: 'box'; x: number; z: number; hx: number; hz: number; y0: number; y1: number };
export type Shape = Sector | Cyl | Box;

export function buildShapes(): Shape[] {
  const t = ROTUNDA.wallThickness;
  const L = ROTUNDA;
  const s: Shape[] = [
    // lower wall (+ ~10 cm for pilasters) + its cornice (the cornice projects a little both ways)
    { kind: 'sector', r0: L.lower.r - 0.1, r1: L.lower.r + t, a0: L.arcStart, a1: L.arcEnd, y0: -2, y1: L.cornice1.y0 },
    // end blocks (antae) closing the wall at both ends: ~0.42 m long, standing ~0.13 m proud of the inner face
    { kind: 'sector', r0: L.lower.r - 0.16, r1: L.lower.r + t, a0: L.arcStart - 0.45 / L.lower.r / DEG, a1: L.arcStart, y0: -2, y1: L.cornice1.y1 },
    { kind: 'sector', r0: L.lower.r - 0.16, r1: L.lower.r + t, a0: L.arcEnd, a1: L.arcEnd + 0.45 / L.lower.r / DEG, y0: -2, y1: L.cornice1.y1 },
    { kind: 'sector', r0: L.lower.r - 0.18, r1: L.lower.r + t + 0.12, a0: L.arcStart, a1: L.arcEnd, y0: L.cornice1.y0, y1: L.cornice1.y1 },
    { kind: 'sector', r0: L.gallery1.r, r1: L.lower.r + t, a0: L.arcStart, a1: L.arcEnd, y0: L.gallery1.y0, y1: L.cornice2.y1 },
    { kind: 'sector', r0: L.gallery2.r, r1: L.lower.r + t, a0: L.arcStart, a1: L.arcEnd, y0: L.gallery2.y0, y1: CANOPY.y0 },
    {
      kind: 'sector', r0: ARCADE.r - ARCADE.thickness / 2, r1: ARCADE.r + ARCADE.thickness / 2, a0: ARCADE.aStart, a1: ARCADE.aEnd,
      y0: -2, y1: CANOPY.y0, holes: ARCADE.openings.map((o) => ({ a: o.a, halfW: o.width / 2, h: o.height })),
    },
    { kind: 'cyl', x: COLUMN.x, z: COLUMN.z, r: COLUMN.radius, y0: COLUMN.baseHeight, y1: CANOPY.y0 },
    { kind: 'cyl', x: COLUMN.x, z: COLUMN.z, r: COLUMN.baseRadius, y0: -2, y1: COLUMN.baseHeight },
    { kind: 'box', x: PIER.x, z: PIER.z, hx: PIER.sx / 2, hz: PIER.sz / 2, y0: -2, y1: CANOPY.y0 },
  ];
  return s;
}

/** rough distance from a horizontal point to a shape's footprint (for pre-filtering per curtain) */
export function footprintDistance(sh: Shape, x: number, z: number): number {
  if (sh.kind === 'cyl') return Math.hypot(x - sh.x, z - sh.z) - sh.r;
  if (sh.kind === 'box') return Math.max(Math.abs(x - sh.x) - sh.hx, Math.abs(z - sh.z) - sh.hz, 0);
  const r = Math.hypot(x, z);
  const a = Math.atan2(x, -z) / DEG;
  const da = Math.max(sh.a0 - a, a - sh.a1, 0) * DEG * r;
  const dr = Math.max(sh.r0 - r, r - sh.r1, 0);
  return Math.hypot(da, dr);
}

export interface HitOut { nx: number; ny: number; nz: number }

/**
 * Push p (in pos[o..o+2]) out of the shape. Returns true if it moved; the push normal goes to `hit`.
 */
export function collide(sh: Shape, pos: Float64Array, o: number, m: number, hit: HitOut): boolean {
  const x = pos[o], y = pos[o + 1], z = pos[o + 2];
  if (y < sh.y0 - m || y > sh.y1 + m) return false;
  if (sh.kind === 'cyl') {
    const dx = x - sh.x, dz = z - sh.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const R = sh.r + m;
    if (d >= R) return false;
    const top = sh.y1 + m - y;
    if (top < R - d) { pos[o + 1] = sh.y1 + m; hit.nx = 0; hit.ny = 1; hit.nz = 0; return true; }
    const inv = d > 1e-6 ? 1 / d : 0;
    const nx = inv ? dx * inv : 1, nz = inv ? dz * inv : 0;
    pos[o] = sh.x + nx * R; pos[o + 2] = sh.z + nz * R;
    hit.nx = nx; hit.ny = 0; hit.nz = nz;
    return true;
  }
  if (sh.kind === 'box') {
    const px = sh.hx + m - Math.abs(x - sh.x);
    const pz = sh.hz + m - Math.abs(z - sh.z);
    if (px <= 0 || pz <= 0) return false;
    const py = sh.y1 + m - y;
    if (py < px && py < pz) { pos[o + 1] = sh.y1 + m; hit.nx = 0; hit.ny = 1; hit.nz = 0; return true; }
    if (px < pz) { const s = Math.sign(x - sh.x) || 1; pos[o] += s * px; hit.nx = s; hit.ny = 0; hit.nz = 0; }
    else { const s = Math.sign(z - sh.z) || 1; pos[o + 2] += s * pz; hit.nx = 0; hit.ny = 0; hit.nz = s; }
    return true;
  }
  // sector (annular wall segment)
  const r = Math.sqrt(x * x + z * z);
  if (r < sh.r0 - m || r > sh.r1 + m || r < 1e-4) return false;
  const a = Math.atan2(x, -z) / DEG;
  const mA = m / r / DEG;
  if (a < sh.a0 - mA || a > sh.a1 + mA) return false;
  if (sh.holes) {
    for (const h of sh.holes) {
      const s = (a - h.a) * DEG * sh.r1; // arc length from opening centre
      const half = h.halfW - m;
      if (Math.abs(s) < half) {
        // inside the opening's footprint: free below the arch
        const spring = h.h - h.halfW;
        const archY = y <= spring ? Infinity : spring + Math.sqrt(Math.max(0, half * half - s * s));
        if (y < archY - m) return false;
      }
    }
  }
  // candidate exits: inner face, outer face, the two end faces, the top
  const dIn = r - (sh.r0 - m);
  const dOut = sh.r1 + m - r;
  const dA0 = (a - (sh.a0 - mA)) * DEG * r;
  const dA1 = (sh.a1 + mA - a) * DEG * r;
  const dTop = sh.y1 + m - y;
  const best = Math.min(dIn, dOut, dA0, dA1, dTop);
  const cx = x / r, cz = z / r; // radial unit
  if (best === dTop) { pos[o + 1] = sh.y1 + m; hit.nx = 0; hit.ny = 1; hit.nz = 0; }
  else if (best === dIn) { const R = sh.r0 - m; pos[o] = cx * R; pos[o + 2] = cz * R; hit.nx = -cx; hit.ny = 0; hit.nz = -cz; }
  else if (best === dOut) { const R = sh.r1 + m; pos[o] = cx * R; pos[o + 2] = cz * R; hit.nx = cx; hit.ny = 0; hit.nz = cz; }
  else {
    // tangent direction of increasing a is (cos a, sin a) in (x, z)
    const ux = -z / r, uz = x / r;
    const s = best === dA0 ? -1 : 1;
    const d = best === dA0 ? dA0 : dA1;
    pos[o] += ux * s * d; pos[o + 2] += uz * s * d;
    hit.nx = ux * s; hit.ny = 0; hit.nz = uz * s;
  }
  return true;
}

/** broadphase record: AABB (inflated by m) + squared radial band for sectors → [minX,maxX,minY,maxY,minZ,maxZ,rr0,rr1] */
export function shapeBounds(sh: Shape, m: number): number[] {
  if (sh.kind === 'cyl') return [sh.x - sh.r - m, sh.x + sh.r + m, sh.y0 - m, sh.y1 + m, sh.z - sh.r - m, sh.z + sh.r + m, 0, 1e9];
  if (sh.kind === 'box') return [sh.x - sh.hx - m, sh.x + sh.hx + m, sh.y0 - m, sh.y1 + m, sh.z - sh.hz - m, sh.z + sh.hz + m, 0, 1e9];
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i <= 48; i++) {
    const a = (sh.a0 + ((sh.a1 - sh.a0) * i) / 48) * DEG;
    for (const r of [sh.r0, sh.r1]) {
      const x = r * Math.sin(a), z = -r * Math.cos(a);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
  }
  const ra = Math.max(0, sh.r0 - m), rb = sh.r1 + m;
  return [x0 - m - 0.1, x1 + m + 0.1, sh.y0 - m, sh.y1 + m, z0 - m - 0.1, z1 + m + 0.1, ra * ra, rb * rb];
}

/** floor under the water (stage / slope / pool) */
export function floorAt(x: number, z: number) {
  return floorHeight(x, z);
}
