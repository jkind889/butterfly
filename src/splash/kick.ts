import { WATER_LEVEL } from '../core/layout';
import type { Ctx } from '../core/types';
import { SPLASH } from './config';
import { EM, type ParticleSim } from './sim';

interface Timed { at: number; run: () => void }

/**
 * Gesture → throw. The foot's speed (m/s) sets both how much water leaves (size 0..1) and how fast: around
 * gesture.kickMin a low lazy lip (~0.4 m), a medium drag a waist-high sheet, kickFull and above a full sheet ~2.5–3 m up.
 */
export function kickResponse(speed: number, power: number) {
  const G = SPLASH.gesture;
  const t = Math.min(1, Math.max(0, (speed - G.kickMin * 0.8) / (G.kickFull - G.kickMin * 0.8)));
  const p = Math.max(0, Math.min(1, power));
  const size = Math.pow(t, 1.25) * (0.55 + 0.45 * p);
  const launch = G.maxLaunch * (SPLASH.kick.minLaunch + (1 - SPLASH.kick.minLaunch) * t) * (0.85 + 0.15 * p);
  return { size, launch };
}
interface Body { t0: number; dur: number; ax: number; az: number; dx: number; dz: number; travel: number; radius: number; power: number; done: number }

/**
 * Choreography of thrown water over time. A kick is not one burst: the foot moves through the water for ~0.13 s and
 * throws continuously — first a low sheet with ropes peeling off its rim, then steeper water, side curtains, and
 * finally the tail pulled up as the foot lifts out. Emitting that as a short timeline means a single frame shows the
 * whole arc (early water already ahead and low, late water steep behind it).
 *
 * The foot itself is a body moving through the water at a believable speed, one stroke per frame (scripted kicks;
 * pointer kicks are driven by the pointer). Water returns to the pool only through the particles that land.
 */
export class Choreo {
  private queue: Timed[] = [];
  private bodies: Body[] = [];

  constructor(private ctx: Ctx, private sim: ParticleSim) {}

  private at(t: number, run: () => void) {
    this.queue.push({ at: t, run });
  }

  update(time: number) {
    if (this.bodies.length) this.driveBodies(time);
    if (!this.queue.length) return;
    const due = this.queue.filter((q) => q.at <= time);
    if (!due.length) return;
    this.queue = this.queue.filter((q) => q.at > time);
    due.sort((a, b) => a.at - b.at).forEach((q) => q.run());
  }

  get busy() { return this.queue.length > 0 || this.bodies.length > 0; }

  /** the foot sweeping through the water: one stroke per frame along the part of its path covered this frame */
  private driveBodies(time: number) {
    const w = this.ctx.water;
    for (const b of this.bodies) {
      const s = Math.min(1, Math.max(0, (time - b.t0) / b.dur));
      if (s <= b.done) continue;
      const v = b.travel / b.dur;
      w?.addStroke({
        ax: b.ax + b.dx * b.travel * b.done, az: b.az + b.dz * b.travel * b.done,
        bx: b.ax + b.dx * b.travel * s, bz: b.az + b.dz * b.travel * s,
        radius: b.radius, vx: b.dx * v, vz: b.dz * v, power: b.power,
      });
      b.done = s;
    }
    this.bodies = this.bodies.filter((b) => b.done < 1);
  }

  /**
   * A thrown arc of water. launch = launch speed (m/s); size 0..1 scales how much water leaves and how wide the sheet
   * is (a gentle sweep is a low lip, a hard kick a full sheet); drive = also push the foot through the water.
   */
  kick(x: number, z: number, dirX: number, dirZ: number, launch: number, size: number, drive: boolean) {
    const K = SPLASH.kick;
    const N = this.sim.ring;
    const t0 = this.ctx.clock.time;
    const I = Math.max(0, Math.min(1, size));
    const amt = K.minAmount + (1 - K.minAmount) * I;
    const width = K.width[0] + (K.width[1] - K.width[0]) * I;
    const n = K.steps;
    const gap = K.duration / Math.max(1, n - 1);
    const travel = K.strokeTravel * (0.55 + 0.45 * I);

    if (drive) {
      this.bodies.push({ t0, dur: K.duration * 1.25, ax: x - dirX * 0.35, az: z - dirZ * 0.35, dx: dirX, dz: dirZ, travel: travel + 0.35, radius: K.footRadius, power: 0.35 + 0.65 * I, done: 0 });
    }

    const ws = { sheet: [] as number[], drop: [] as number[], side: [] as number[], rooster: [] as number[] };
    ws.sheet.push(0); ws.drop.push(0); ws.side.push(0); ws.rooster.push(0);
    for (let i = 1; i < n; i++) {
      const s = (i - 0.5) / (n - 1);
      ws.sheet.push(1 - 0.35 * s);
      ws.drop.push(Math.pow(1 - s, 1.3) + 0.08);
      ws.side.push(Math.sin(Math.PI * (0.12 + 0.76 * s)));
      ws.rooster.push(s * s);
    }
    const norm = (a: number[]) => { const t = a.reduce((p, c) => p + c, 0); return a.map((v) => v / t); };
    const W = { sheet: norm(ws.sheet), drop: norm(ws.drop), side: norm(ws.side), rooster: norm(ws.rooster) };
    // the bigger the throw, the more of it is coherent sheet (a lip is mostly film, a big kick adds side curtains)
    const sheetTotal = N * K.sheetFrac * amt;
    const memb = launch * Math.sqrt(K.membArea * (0.5 + 0.5 * width) / Math.max(1, sheetTotal));

    const seed = Math.random();
    if (I > 0.25) this.sim.agitate(x + dirX * 3, z + dirZ * 3, I);
    // sub-emission i covers the stroke phases (s_{i-1}, s_i]; phase 0 starts now
    for (let i = 1; i < n; i++) {
      const s = i / (n - 1);
      const along = -0.2 + travel * s;
      const ox = x + dirX * along, oz = z + dirZ * along;
      this.at(t0 + s * K.duration, () => {
        const y = this.surface(ox, oz);
        const base = { x: ox, y, z: oz, dirX, dirZ, width, power: I };
        const e3 = (m: number): [number, number, number, number] => [s, gap, m, seed];
        this.sim.emit({ ...base, type: EM.FAN_SHEET, count: sheetTotal * W.sheet[i], speed: launch, e3: e3(memb) }, 3.2);
        this.sim.emit({ ...base, type: EM.FAN_DROPS, count: N * K.dropFrac * amt * I * W.drop[i], speed: launch * 1.03, e3: e3(0) }, 3.2);
        this.sim.emit({ ...base, type: EM.SIDE, count: N * K.sideFrac * amt * (0.3 + 0.7 * I) * W.side[i], speed: launch, width: width * 1.2, e3: e3(memb) }, 2.6);
        if (W.rooster[i] > 0.01) this.sim.emit({ ...base, type: EM.ROOSTER, count: N * K.roosterFrac * amt * W.rooster[i], speed: launch, width: width * 0.8, e3: e3(memb) }, 2.6);
        if (I > 0.3) this.sim.emit({ ...base, type: EM.MIST, count: (N * K.mistFrac * amt * I) / (n - 1), speed: launch, e3: [1, 0, 0, 0] }, 3.5);
      });
    }

    // the water that left: a shallow hollow where the foot came out (the rest of the trough is the stroke's own)
    const w = this.ctx.water;
    this.at(t0 + K.duration, () => {
      const ex = x + dirX * travel * 0.8, ez = z + dirZ * travel * 0.8;
      w?.addImpulse({ x: ex, z: ez, radius: 0.35 + 0.25 * I, dh: -K.hollow * I, dvx: dirX * 0.4 * I, dvz: dirZ * 0.4 * I, foam: 0.2 * I });
    });

    // skid splashes where the arc comes down (spray only: the landed water itself reaches the pool through landing.ts)
    const R = Math.round(K.rakeEvents * I);
    const lx = -dirZ, lz = dirX;
    for (let j = 0; j < R; j++) {
      const s = Math.random();
      const uL = (Math.random() * 2 - 1) * 0.85;
      const spd = launch * (1 - 0.2 * s) * (1 - 0.14 * uL * uL);
      const th = K.elevLow + (K.elevHigh - K.elevLow) * s - 0.1 * uL * uL;
      const phi = uL * K.spread * (0.85 + 0.3 * s);
      const c = Math.cos(phi), sn = Math.sin(phi);
      const hx = dirX * c - dirZ * sn, hz = dirX * sn + dirZ * c;
      const along = -0.2 + travel * s;
      const px = x + dirX * along + lx * uL * width * 0.5, pz = z + dirZ * along + lz * uL * width * 0.5;
      const land = this.fly(px, pz, hx * Math.cos(th) * spd, Math.sin(th) * spd, hz * Math.cos(th) * spd, K.sheetRadius);
      if (!land) continue;
      const tl = t0 + s * K.duration + land.t;
      const vh = Math.hypot(land.vx, land.vz) || 1;
      const pw = I * Math.min(1, (vh + Math.abs(land.vy)) / 9);
      this.at(tl, () => {
        const y = this.surface(land.x, land.z);
        this.sim.emit({ type: EM.RAKE, count: N * K.rakeFrac * amt, x: land.x, y, z: land.z, width: 0.45, dirX: land.vx / vh, dirZ: land.vz / vh, speed: vh, power: pw }, 2.2);
      });
    }
  }

  /** a stomp: crown wall now, central jet as the crater closes */
  crown(x: number, z: number, speed: number, power: number, width: number) {
    const C = SPLASH.crown;
    const N = this.sim.ring;
    const t0 = this.ctx.clock.time;
    const amt = 0.35 + 0.65 * power;
    const y = this.surface(x, z);
    const base = { x, y, z, dirX: 1, dirZ: 0, width, power };
    this.sim.agitate(x, z, power * 0.6);
    this.sim.emit({ ...base, type: EM.CROWN_SHEET, count: N * C.sheetFrac * amt, speed }, 2.8);
    this.sim.emit({ ...base, type: EM.SPRAY, count: N * C.dropFrac * amt, speed: speed * 0.8, e3: [1.12, 0.32, 0, 0] }, 2.8);
    this.sim.emit({ ...base, type: EM.MIST, count: N * C.mistFrac * amt, speed: speed * 0.6, e3: [2, 0, 0, 0] }, 3.5);
    this.at(t0 + C.jetDelay, () => {
      this.sim.emit({ ...base, y: this.surface(x, z), type: EM.CROWN_JET, count: N * C.jetFrac * amt, speed: speed * C.jetSpeed, e3: [0, 0.09, 0, 0] }, 2.6);
    });
  }

  private surface(x: number, z: number) {
    return this.ctx.water?.heightAt(x, z) ?? WATER_LEVEL;
  }

  /** ballistic flight with the shader's drag (turbulence/wind ignored) */
  private fly(x: number, z: number, vx: number, vy: number, vz: number, r: number) {
    const g = SPLASH.gravity;
    let y = WATER_LEVEL + 0.05, t = 0;
    const dt = 1 / 120;
    while (t < 4) {
      vy -= g * dt;
      const sp = Math.hypot(vx, vy, vz);
      const f = 1 / (1 + (SPLASH.dragK / r) * sp * dt);
      vx *= f; vy *= f; vz *= f;
      x += vx * dt; y += vy * dt; z += vz * dt;
      t += dt;
      if (vy < 0 && y < WATER_LEVEL) return { x, z, t, vx, vy, vz };
    }
    return null;
  }
}
