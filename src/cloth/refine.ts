/**
 * Render-side refinement of the simulation grid: separable Catmull–Rom upsampling (×2) of positions and wetness,
 * then smooth normals from the refined surface. Keeps folds round at close range without simulating more particles.
 */
export class Refiner {
  readonly cols: number;
  readonly rows: number;
  readonly n: number;
  readonly pos: Float32Array;
  readonly nrm: Float32Array;
  readonly wet: Float32Array;
  private tmp: Float64Array; // rows of the sim × refined columns (xyz + wet)

  constructor(readonly sc: number, readonly sr: number, readonly k: 1 | 2) {
    this.cols = k === 2 ? sc * 2 - 1 : sc;
    this.rows = k === 2 ? sr * 2 - 1 : sr;
    this.n = this.cols * this.rows;
    this.pos = new Float32Array(this.n * 3);
    this.nrm = new Float32Array(this.n * 3);
    this.wet = new Float32Array(this.n);
    this.tmp = new Float64Array(sr * this.cols * 4);
  }

  run(spos: Float64Array, swet: Float64Array, snrm: Float64Array) {
    const { sc, sr, cols, rows, pos, wet, tmp } = this;
    if (this.k === 1) {
      pos.set(spos);
      wet.set(swet);
      this.nrm.set(snrm);
      return;
    }
    // 1) along each sim row
    for (let r = 0; r < sr; r++) {
      const base = r * sc;
      for (let c = 0; c < sc; c++) {
        const o = (r * cols + c * 2) * 4, s = (base + c) * 3;
        tmp[o] = spos[s]; tmp[o + 1] = spos[s + 1]; tmp[o + 2] = spos[s + 2]; tmp[o + 3] = swet[base + c];
        if (c === sc - 1) break;
        const c0 = Math.max(0, c - 1), c3 = Math.min(sc - 1, c + 2);
        const a = (base + c0) * 3, b = s, d = (base + c + 1) * 3, e = (base + c3) * 3;
        const oo = o + 4;
        for (let q = 0; q < 3; q++) tmp[oo + q] = (-spos[a + q] + 9 * spos[b + q] + 9 * spos[d + q] - spos[e + q]) * 0.0625;
        tmp[oo + 3] = (swet[base + c] + swet[base + c + 1]) * 0.5;
      }
    }
    // 2) down each refined column
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < sr; r++) {
        const t = (r * cols + c) * 4;
        const o = (r * 2 * cols + c);
        pos[o * 3] = tmp[t]; pos[o * 3 + 1] = tmp[t + 1]; pos[o * 3 + 2] = tmp[t + 2]; wet[o] = tmp[t + 3];
        if (r === sr - 1) break;
        const r0 = Math.max(0, r - 1), r3 = Math.min(sr - 1, r + 2);
        const a = (r0 * cols + c) * 4, b = t, d = ((r + 1) * cols + c) * 4, e = (r3 * cols + c) * 4;
        const oo = o + cols;
        for (let q = 0; q < 3; q++) pos[oo * 3 + q] = (-tmp[a + q] + 9 * tmp[b + q] + 9 * tmp[d + q] - tmp[e + q]) * 0.0625;
        wet[oo] = (tmp[b + 3] + tmp[d + 3]) * 0.5;
      }
    }
    // 3) normals
    const nrm = this.nrm;
    for (let r = 0; r < rows; r++) {
      const r0 = r > 0 ? r - 1 : r, r1 = r < rows - 1 ? r + 1 : r;
      for (let c = 0; c < cols; c++) {
        const c0 = c > 0 ? c - 1 : c, c1 = c < cols - 1 ? c + 1 : c;
        const a = (r * cols + c1) * 3, b = (r * cols + c0) * 3, d = (r1 * cols + c) * 3, e = (r0 * cols + c) * 3;
        const ux = pos[a] - pos[b], uy = pos[a + 1] - pos[b + 1], uz = pos[a + 2] - pos[b + 2];
        const vx = pos[d] - pos[e], vy = pos[d + 1] - pos[e + 1], vz = pos[d + 2] - pos[e + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const l = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
        const o = (r * cols + c) * 3;
        nrm[o] = nx * l; nrm[o + 1] = ny * l; nrm[o + 2] = nz * l;
      }
    }
  }
}
