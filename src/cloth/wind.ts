/**
 * Air velocity field for the cloth.
 *
 *   air(p, t) = mean wind (ctx.u.wind, with a minimum draft)  ×  travelling gusts
 *             + turbulence (a handful of incommensurate travelling modes)
 *             + local blasts (a kick in the water throws a burst of air + spray outward)
 *
 * Gusts are a sum of 1-D value noises evaluated at retarded time τ = t − along/U, so each gust visibly sweeps across
 * the fabric from the upwind edge instead of the whole curtain pulsing in phase.
 */

const hash = (n: number) => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
};
/** smooth 1-D value noise in [-1, 1] */
export function vnoise1(x: number) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return (hash(i) * (1 - u) + hash(i + 1) * u) * 2 - 1;
}

interface Mode { kx: number; ky: number; kz: number; w: number; ph: number; ux: number; uy: number; uz: number; amp: number }

export interface Blast { x: number; y: number; z: number; dx: number; dz: number; strength: number; t0: number; radius: number }

export interface WindParams {
  /** multiplies the scene wind */
  gain: number;
  /** floor on the mean wind speed (m/s) so the fabric is never dead calm */
  minDraft: number;
  /** gust depth (fraction of the mean) */
  gust: number;
  /** turbulence amplitude (fraction of the mean) */
  turb: number;
  /**
   * 0..1 — how much of the wind is turned into a draft THROUGH the bay the curtain hangs across. The rotunda's open
   * oculus works like a chimney: air is drawn in through the side bays whatever way the wind blows outside, so a
   * curtain hung across a bay sees flow along its normal, toward the stage.
   */
  channel: number;
  /** cap on the mean speed after gain (m/s) */
  maxMean: number;
}

export class WindField {
  private modes: Mode[] = [];
  blasts: Blast[] = [];
  // per-frame derived state
  private dx = 1; private dy = 0; private dz = 0; private speed = 1; private U = 1.5; private t = 0;

  constructor(seed: number, public params: WindParams) {
    let s = seed * 9.13 + 1.7;
    const rnd = () => (s = hash(s * 1.37 + 0.11));
    // turbulence: wavelengths 1.5 – 7 m, periods 0.6 – 4 s
    for (let i = 0; i < 7; i++) {
      const th = rnd() * Math.PI * 2;
      const ph = (rnd() - 0.5) * 1.2;
      const k = (2 * Math.PI) / (1.5 + rnd() * 5.5);
      const ux = rnd() - 0.5, uy = (rnd() - 0.5) * 0.7, uz = rnd() - 0.5;
      const ul = Math.hypot(ux, uy, uz) || 1;
      this.modes.push({
        kx: Math.cos(th) * Math.cos(ph) * k, ky: Math.sin(ph) * k, kz: Math.sin(th) * Math.cos(ph) * k,
        w: (2 * Math.PI) / (0.6 + rnd() * 3.4), ph: rnd() * 6.283,
        ux: ux / ul, uy: uy / ul, uz: uz / ul, amp: 0.5 + rnd() * 0.5,
      });
    }
  }

  /** draft direction through the bay (horizontal unit vector) */
  draftX = 0; draftZ = 1;

  /** call once per frame before sampling */
  begin(base: { x: number; y: number; z: number }, t: number) {
    const p = this.params;
    const s0 = Math.hypot(base.x, base.y, base.z);
    let wx = 0.92, wy = 0, wz = 0.39;
    if (s0 > 1e-3) { wx = base.x / s0; wy = base.y / s0; wz = base.z / s0; }
    // blend the free wind with the bay draft (same speed), then renormalise to a direction + mean speed
    const c = p.channel;
    let mx = wx * (1 - c) + this.draftX * c, my = wy * (1 - c), mz = wz * (1 - c) + this.draftZ * c;
    const ml = Math.hypot(mx, my, mz) || 1;
    this.dx = mx / ml; this.dy = my / ml; this.dz = mz / ml;
    const s = Math.min(p.maxMean, Math.max(s0 * p.gain * Math.max(ml, 0.6), p.minDraft));
    this.speed = s;
    this.U = Math.max(1.6, s);
    this.t = t;
    // drop finished blasts
    this.blasts = this.blasts.filter((b) => t - b.t0 < 2.5);
  }

  /** air velocity at a point → out[o..o+2] */
  sample(x: number, y: number, z: number, out: Float64Array, o: number) {
    const { dx, dy, dz, speed, U, t, params } = this;
    const along = x * dx + z * dz;
    const tau = t - along / U;
    // gusts: slow swells + quicker puffs, travelling downwind
    const g = 0.6 * vnoise1(tau * 0.31 + 3.1) + 0.28 * vnoise1(tau * 0.93 + 11.7) + 0.12 * vnoise1(tau * 2.3 + 29.3);
    // occasional strong gust events (positive-skewed)
    const ev = Math.max(0, vnoise1(tau * 0.17 + 51.0)) ** 2 * 0.8;
    const m = speed * Math.max(0.12, 1 + params.gust * (g + ev));
    let vx = dx * m, vy = dy * m, vz = dz * m;
    // turbulence, strongest when gusting
    const ta = speed * params.turb * (0.7 + 0.5 * Math.abs(g));
    for (const md of this.modes) {
      const s = Math.sin(md.kx * x + md.ky * y + md.kz * z - md.w * tau + md.ph) * md.amp * ta;
      vx += md.ux * s; vy += md.uy * s; vz += md.uz * s;
    }
    // blasts from kicks: a front that expands from the kick point at ~6 m/s, then decays
    for (const b of this.blasts) {
      const rx = x - b.x, ry = y - b.y, rz = z - b.z;
      const d = Math.hypot(rx, ry, rz) + 1e-3;
      const age = t - b.t0 - d / 6.5;
      if (age <= 0) continue;
      const env = (1 - Math.exp(-age / 0.05)) * Math.exp(-age / 0.55);
      const fall = Math.exp(-(d * d) / (b.radius * b.radius));
      // outward from the kick, biased along the kick direction and upward (the thrown sheet of water)
      const fwd = Math.max(0, (rx * b.dx + rz * b.dz) / d);
      const k = b.strength * env * fall * (0.45 + 0.9 * fwd);
      vx += (rx / d * 0.6 + b.dx * 0.6) * k;
      vy += (ry / d * 0.5 + 0.25) * k;
      vz += (rz / d * 0.6 + b.dz * 0.6) * k;
    }
    out[o] = vx; out[o + 1] = vy; out[o + 2] = vz;
  }
}
