import { collide, floorAt, shapeBounds, type HitOut, type Shape } from './colliders';
import type { WindField } from './wind';

/**
 * Position-based cloth (XPBD with small steps: many substeps × one constraint sweep each).
 *
 * A rectangular grid (cols × rows), row 0 at the top. Constraints:
 *   stretch  — horizontal + vertical neighbours (near-inextensible)
 *   shear    — both diagonals
 *   bend     — distance over two cells, horizontal + vertical (soft; stiffer in the header band)
 * Forces per substep: gravity, aerodynamic drag on each particle's patch of fabric (implicit, from relative air
 * velocity split into normal / tangential parts — so it bellies, then snaps back), water drag on submerged hem
 * particles. Collisions: analytic solids + the floor. Pins: particles with inverse mass 0 (hooks under the rings).
 */

export interface ClothParams {
  /** areal density of the fabric (kg/m²) — voile ≈ 0.05–0.08 */
  density: number;
  /** weight tape sewn into the hem (kg per metre of hem) — makes it belly instead of flagging */
  hemWeight: number;
  /** aerodynamic normal / tangential drag coefficients (porosity folded in) */
  cn: number;
  ct: number;
  /** lift: sideways push when air slides across a tilted panel */
  cl: number;
  stretchCompliance: number;
  /** compliance used when a vertical/shear link is SHORTER than rest: fabric buckles instead of pushing back
   * (a hem resting on the floor must not stand the column up like a stack of rods) */
  compressCompliance: number;
  /** same for the horizontal links (across the pleats) — firmer, so the pleats keep their width */
  hCompressCompliance: number;
  shearCompliance: number;
  bendCompliance: number;
  headerBendCompliance: number;
  /** velocity damping per second (air drag already damps; this is the fabric's internal loss) */
  damping: number;
  /** collision margin (m) */
  margin: number;
  /** water drag rate on submerged particles (1/s) and how much heavier a soaked particle gets */
  waterDrag: number;
  wetMass: number;
  substeps: number;
}

const RHO_AIR = 1.2;
const G = -9.81;

export class ClothSim {
  readonly n: number;
  pos: Float64Array;
  prev: Float64Array;
  vel: Float64Array;
  invMass: Float64Array;
  baseInvMass: Float64Array;
  nrm: Float64Array;
  air: Float64Array;
  wet: Float64Array;
  submerged: Uint8Array;
  pinned: Uint8Array;
  /** fraction of time each particle spent in contact during the last frame (for friction) */
  private contact: Uint8Array;
  private cA: Int32Array;
  private cB: Int32Array;
  private cRest: Float64Array;
  private cAlpha: Float64Array;
  private cAlphaC: Float64Array;
  private nc: number;
  private bounds: Float64Array;
  /** long-range attachments: each free particle may not drift further from its two nearest pins than its rest distance */
  private tP: Int32Array;
  private tPin: Int32Array;
  private tLen: Float64Array;
  private substep = 0;
  private area: number;
  private hit: HitOut = { nx: 0, ny: 0, nz: 0 };
  waterLevel = 0.07;
  /** header tape: the top row is held level at this height (stiff buckram), row 1 loosely below it */
  headerY = NaN;
  /** inside this radius² the floor is the flat stage top (y = 0) */
  flatR2 = 0;
  waterY: ((x: number, z: number) => number) | null = null;

  constructor(
    readonly cols: number,
    readonly rows: number,
    readonly dx: number,
    readonly dy: number,
    init: (c: number, r: number, out: number[]) => void,
    pins: number[],
    public shapes: Shape[],
    public params: ClothParams,
  ) {
    const n = (this.n = cols * rows);
    this.pos = new Float64Array(n * 3);
    this.prev = new Float64Array(n * 3);
    this.vel = new Float64Array(n * 3);
    this.nrm = new Float64Array(n * 3);
    this.air = new Float64Array(n * 3);
    this.invMass = new Float64Array(n);
    this.baseInvMass = new Float64Array(n);
    this.wet = new Float64Array(n);
    this.submerged = new Uint8Array(n);
    this.pinned = new Uint8Array(n);
    this.contact = new Uint8Array(n);
    this.area = dx * dy;
    const tmp = [0, 0, 0];
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        init(c, r, tmp);
        this.pos[i * 3] = tmp[0]; this.pos[i * 3 + 1] = tmp[1]; this.pos[i * 3 + 2] = tmp[2];
        // edge particles carry half/quarter patches; hems are doubled fabric
        let a = 1;
        if (c === 0 || c === cols - 1) a *= 0.5 * 2.0;
        if (r === 0) a *= 0.5 * 3.0; // header tape
        if (r === rows - 1) a *= 0.5 * 2.5; // weighted hem
        let m = params.density * this.area * a;
        if (r === rows - 1) m += params.hemWeight * dx * (c === 0 || c === cols - 1 ? 0.5 : 1);
        this.baseInvMass[i] = 1 / m;
      }
    for (const p of pins) { this.pinned[p] = 1; this.baseInvMass[p] = 0; }
    this.invMass.set(this.baseInvMass);
    this.prev.set(this.pos);

    // constraints
    const A: number[] = [], B: number[] = [], R: number[] = [], AL: number[] = [], AC: number[] = [];
    const add = (i: number, j: number, rest: number, alpha: number, alphaC = alpha) => {
      if (this.baseInvMass[i] === 0 && this.baseInvMass[j] === 0) return;
      A.push(i); B.push(j); R.push(rest); AL.push(alpha); AC.push(alphaC);
    };
    const id = (c: number, r: number) => r * cols + c;
    const dist = (i: number, j: number) =>
      Math.hypot(this.pos[j * 3] - this.pos[i * 3], this.pos[j * 3 + 1] - this.pos[i * 3 + 1], this.pos[j * 3 + 2] - this.pos[i * 3 + 2]);
    const diag = Math.hypot(dx, dy);
    const P = params;
    const headerRows = 2;
    // interleave by row so a single Gauss–Seidel sweep propagates from the pins downward.
    // The fabric starts in its pleated (gathered) shape with every horizontal link at rest length; horizontal bending
    // remembers that shape (pressed pleats), so nothing starts out compressed.
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (c + 1 < cols) add(id(c, r), id(c + 1, r), dx, P.stretchCompliance, P.hCompressCompliance);
        if (r + 1 < rows) add(id(c, r), id(c, r + 1), dy, P.stretchCompliance, P.compressCompliance);
      }
      for (let c = 0; c < cols; c++) {
        if (c + 1 < cols && r + 1 < rows) {
          // one diagonal per cell, alternating (checkerboard) — isotropic enough, half the cost
          if ((c + r) % 2 === 0) add(id(c, r), id(c + 1, r + 1), dist(id(c, r), id(c + 1, r + 1)), P.shearCompliance, P.compressCompliance);
          else add(id(c + 1, r), id(c, r + 1), dist(id(c + 1, r), id(c, r + 1)), P.shearCompliance, P.compressCompliance);
        }
      }
      for (let c = 0; c < cols; c++) {
        // pleats are pressed in hard at the header and relax down the drop (softer, more fluid toward the hem)
        const hb = r < headerRows ? P.headerBendCompliance : P.bendCompliance * (1 + 2.5 * (r / rows) ** 1.5);
        if (c + 2 < cols) add(id(c, r), id(c + 2, r), dist(id(c, r), id(c + 2, r)), hb);
        if (r + 2 < rows) add(id(c, r), id(c, r + 2), dy * 2, hb, Math.max(hb, P.compressCompliance));
      }
    }
    this.nc = A.length;
    this.cA = Int32Array.from(A);
    this.cB = Int32Array.from(B);
    this.cRest = Float64Array.from(R);
    this.cAlpha = Float64Array.from(AL);
    this.cAlphaC = Float64Array.from(AC);
    // tethers (LRA): built from material-space distances to the two nearest pins in the top row
    const pinCols = pins.filter((p) => p < cols).sort((a, b) => a - b);
    const TP: number[] = [], TQ: number[] = [], TL: number[] = [];
    for (let r = 1; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (this.baseInvMass[i] === 0) continue;
        const near = [...pinCols].sort((a, b) => Math.abs(a - c) - Math.abs(b - c)).slice(0, 2);
        for (const pc of near) { TP.push(i); TQ.push(pc); TL.push(Math.hypot((c - pc) * dx, r * dy) * 1.01); }
      }
    this.tP = Int32Array.from(TP);
    this.tPin = Int32Array.from(TQ);
    this.tLen = Float64Array.from(TL);
    this.bounds = new Float64Array(shapes.length * 8);
    shapes.forEach((sh, k) => this.bounds.set(shapeBounds(sh, params.margin), k * 8));
    this.computeNormals();
  }

  /** move pinned particles (e.g. if rings ever slide); pins keep their current position otherwise */
  setPin(i: number, x: number, y: number, z: number) {
    const o = i * 3;
    this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.prev[o] = x; this.prev[o + 1] = y; this.prev[o + 2] = z;
  }

  computeNormals() {
    const { cols, rows, pos, nrm } = this;
    for (let r = 0; r < rows; r++) {
      const r0 = r > 0 ? r - 1 : r, r1 = r < rows - 1 ? r + 1 : r;
      for (let c = 0; c < cols; c++) {
        const c0 = c > 0 ? c - 1 : c, c1 = c < cols - 1 ? c + 1 : c;
        const a = (r * cols + c1) * 3, b = (r * cols + c0) * 3;
        const d = (r1 * cols + c) * 3, e = (r0 * cols + c) * 3;
        const ux = pos[a] - pos[b], uy = pos[a + 1] - pos[b + 1], uz = pos[a + 2] - pos[b + 2];
        const vx = pos[d] - pos[e], vy = pos[d + 1] - pos[e + 1], vz = pos[d + 2] - pos[e + 2];
        // u (across, +c) × v (down, +r)
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        const o = (r * cols + c) * 3;
        nrm[o] = nx / l; nrm[o + 1] = ny / l; nrm[o + 2] = nz / l;
      }
    }
  }

  /** sample the air field (once per frame) on every other row/column; fill the rest by averaging */
  sampleWind(wind: WindField, scale: number) {
    const { pos, air, cols, rows } = this;
    for (let r = 0; r < rows; r += 2)
      for (let c = 0; c < cols; c += 2) {
        const o = (r * cols + c) * 3;
        wind.sample(pos[o], pos[o + 1], pos[o + 2], air, o);
        air[o] *= scale; air[o + 1] *= scale; air[o + 2] *= scale;
      }
    // odd columns on even rows
    for (let r = 0; r < rows; r += 2)
      for (let c = 1; c < cols; c += 2) {
        const o = (r * cols + c) * 3, a = o - 3, b = c + 1 < cols ? o + 3 : o - 3;
        air[o] = (air[a] + air[b]) * 0.5; air[o + 1] = (air[a + 1] + air[b + 1]) * 0.5; air[o + 2] = (air[a + 2] + air[b + 2]) * 0.5;
      }
    // odd rows
    const stride = cols * 3;
    for (let r = 1; r < rows; r += 2)
      for (let c = 0; c < cols; c++) {
        const o = (r * cols + c) * 3, a = o - stride, b = r + 1 < rows ? o + stride : o - stride;
        air[o] = (air[a] + air[b]) * 0.5; air[o + 1] = (air[a + 1] + air[b + 1]) * 0.5; air[o + 2] = (air[a + 2] + air[b + 2]) * 0.5;
      }
  }

  /** wetness, water level, effective masses (once per frame) */
  updateWater(dt: number) {
    const { pos, n, wet, submerged, invMass, baseInvMass, params } = this;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const y = pos[o + 1];
      if (y > this.waterLevel + 0.4) {
        submerged[i] = 0;
        if (wet[i] > 0) wet[i] = Math.max(0, wet[i] - dt * 0.02);
        invMass[i] = baseInvMass[i] / (1 + params.wetMass * wet[i]);
        continue;
      }
      const wy = this.waterY ? this.waterY(pos[o], pos[o + 2]) : this.waterLevel;
      const sub = y < wy;
      submerged[i] = sub ? 1 : 0;
      if (sub) wet[i] = Math.min(1, wet[i] + dt * 3);
      else if (y < wy + 0.12) wet[i] = Math.max(wet[i], 0.7); // wicking just above the waterline
      else wet[i] = Math.max(0, wet[i] - dt * 0.02);
      invMass[i] = baseInvMass[i] / (1 + params.wetMass * wet[i]);
    }
  }

  step(h: number) {
    this.integrate(h);
    this.solve(h);
    this.tethers();
    this.header();
    this.collideAll();
    this.velocities(h);
  }

  /** gravity + aero (implicit drag) + water drag, then predict positions */
  private integrate(h: number) {
    const { pos, prev, vel, invMass, nrm, air, n, params, submerged, wet } = this;
    const area = this.area;
    const kAir = RHO_AIR * area;
    const wf = 1 - Math.exp(-params.waterDrag * h);
    for (let i = 0; i < n; i++) {
      const w = invMass[i];
      const o = i * 3;
      if (w === 0) { prev[o] = pos[o]; prev[o + 1] = pos[o + 1]; prev[o + 2] = pos[o + 2]; continue; }
      let vx = vel[o], vy = vel[o + 1] + G * h, vz = vel[o + 2];
      const nx = nrm[o], ny = nrm[o + 1], nz = nrm[o + 2];
      // relative air velocity, split along the fabric normal
      const ax = air[o] - vx, ay = air[o + 1] - vy, az = air[o + 2] - vz;
      const vn = ax * nx + ay * ny + az * nz;
      const tx = ax - vn * nx, ty = ay - vn * ny, tz = az - vn * nz;
      const vt = Math.sqrt(tx * tx + ty * ty + tz * tz);
      const dry = 1 - 0.8 * wet[i];
      // implicit:  Δv = rel · (h k)/(1 + h k),   k = ρ A C |rel| · w
      const kn = kAir * params.cn * Math.abs(vn) * w * dry;
      const kt = kAir * params.ct * vt * w * dry;
      const fn = (h * kn) / (1 + h * kn);
      const ft = (h * kt) / (1 + h * kt);
      vx += vn * nx * fn + tx * ft;
      vy += vn * ny * fn + ty * ft;
      vz += vn * nz * fn + tz * ft;
      // lift: air sliding along a tilted panel pushes it along the normal (explicit, small)
      if (params.cl > 0 && vt > 1e-3) {
        const l = kAir * params.cl * vn * vt * w * h * dry;
        const lim = Math.min(Math.abs(l), 0.5) * Math.sign(l);
        vx += nx * lim; vy += ny * lim; vz += nz * lim;
      }
      if (submerged[i]) {
        const f = wf;
        vx -= vx * f; vy -= vy * f * 0.6; vz -= vz * f;
      }
      const d = 1 - params.damping * h;
      vx *= d; vy *= d; vz *= d;
      prev[o] = pos[o]; prev[o + 1] = pos[o + 1]; prev[o + 2] = pos[o + 2];
      pos[o] += vx * h; pos[o + 1] += vy * h; pos[o + 2] += vz * h;
    }
  }

  /** unilateral long-range attachments: only pull back toward the pins when overstretched */
  private tethers() {
    const pos = this.pos;
    {
      const { tP, tPin, tLen } = this;
      for (let k = 0, nt = tP.length; k < nt; k++) {
        const o = tP[k] * 3, q = tPin[k] * 3;
        const dx = pos[o] - pos[q], dy = pos[o + 1] - pos[q + 1], dz = pos[o + 2] - pos[q + 2];
        const d2 = dx * dx + dy * dy + dz * dz;
        const L = tLen[k];
        if (d2 <= L * L) continue;
        const d = Math.sqrt(d2);
        const f = (d - L) / d;
        pos[o] -= dx * f; pos[o + 1] -= dy * f; pos[o + 2] -= dz * f;
      }
    }
  }

  /** header tape keeps the top edge level between the rings (fabric there folds sideways, not down) */
  private header() {
    const { pos, invMass } = this;
    if (this.headerY === this.headerY) {
      const cols = this.cols, hy = this.headerY, hy1 = hy - this.dy * 0.6;
      for (let c = 0; c < cols; c++) {
        if (invMass[c] !== 0) pos[c * 3 + 1] += (hy - pos[c * 3 + 1]) * 0.6;
        const j = (cols + c) * 3;
        if (pos[j + 1] > hy1) pos[j + 1] += (hy1 - pos[j + 1]) * 0.3;
      }
    }
  }

  private collideAll() {
    const { pos, invMass, params, n } = this;
    const m = params.margin;
    const hit = this.hit;
    const shapes = this.shapes;
    const contact = this.contact;
    const B = this.bounds;
    const ns = shapes.length;
    // solids every other substep (cheap enough to catch anything at these speeds), floor every substep
    const solids = (this.substep++ & 1) === 0;
    for (let i = 0; i < n; i++) {
      if (invMass[i] === 0) continue;
      const o = i * 3;
      let touched = 0;
      if (solids) {
        const x = pos[o], y = pos[o + 1], z = pos[o + 2];
        for (let s = 0; s < ns; s++) {
          const b = s * 8;
          if (x < B[b] || x > B[b + 1] || y < B[b + 2] || y > B[b + 3] || z < B[b + 4] || z > B[b + 5]) continue;
          const rr = x * x + z * z;
          if (rr < B[b + 6] || rr > B[b + 7]) continue;
          if (collide(shapes[s], pos, o, m, hit)) touched = 1;
        }
      } else touched = contact[i] === 1 ? 1 : 0;
      const py = pos[o + 1];
      if (py < m + 0.001) {
        const px = pos[o], pz = pos[o + 2];
        const fy = (px * px + pz * pz < this.flatR2 ? 0 : floorAt(px, pz)) + m;
        if (py < fy) { pos[o + 1] = fy; touched = 2; }
      }
      contact[i] = touched;
    }
  }

  /** velocities from positions (+ friction for contacts) */
  private velocities(h: number) {
    const { pos, prev, vel, n } = this;
    const contact = this.contact;
    const ih = 1 / h;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      let vx = (pos[o] - prev[o]) * ih, vy = (pos[o + 1] - prev[o + 1]) * ih, vz = (pos[o + 2] - prev[o + 2]) * ih;
      if (contact[i]) {
        const f = contact[i] === 2 ? 0.35 : 0.7; // floor (wet, clingy) grips harder than plaster
        vx *= f; vz *= f; if (contact[i] === 1) vy *= f; else if (vy < 0) vy = 0;
      }
      vel[o] = vx; vel[o + 1] = vy; vel[o + 2] = vz;
    }
  }

  /** one Gauss–Seidel sweep over the distance constraints (XPBD, λ reset each substep) */
  private solve(h: number) {
    const { pos, invMass } = this;
    const { cA, cB, cRest, cAlpha, cAlphaC, nc } = this;
    const ih2 = 1 / (h * h);
    for (let k = 0; k < nc; k++) {
      const i = cA[k], j = cB[k];
      const wi = invMass[i], wj = invMass[j];
      const ws = wi + wj;
      if (ws === 0) continue;
      const oi = i * 3, oj = j * 3;
      const dx = pos[oj] - pos[oi], dy = pos[oj + 1] - pos[oi + 1], dz = pos[oj + 2] - pos[oi + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len < 1e-9) continue;
      const C = len - cRest[k];
      const s = C / ((ws + (C < 0 ? cAlphaC[k] : cAlpha[k]) * ih2) * len);
      pos[oi] += dx * s * wi; pos[oi + 1] += dy * s * wi; pos[oi + 2] += dz * s * wi;
      pos[oj] -= dx * s * wj; pos[oj + 1] -= dy * s * wj; pos[oj + 2] -= dz * s * wj;
    }
  }
}
