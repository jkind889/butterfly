import { WATER_LEVEL } from '../core/layout';
import type { Ctx } from '../core/types';
import { SPLASH } from './config';
import { EM, type ParticleSim } from './sim';

interface Timed { at: number; run: () => void }

/**
 * Choreography of thrown water over time. A kick is not one burst: the foot moves through the water for ~0.13 s and
 * throws continuously — first a low, fast sheet with beads shooting off its rim, then steeper water, side curtains
 * peeling off, and finally the roostertail pulled up as the foot lifts out. Emitting that as a short timeline means
 * a single frame shows the whole arc (early water already far ahead and low, late water steep behind it).
 *
 * Where the arc comes down is predicted on the CPU with the same ballistics as the shader, and the landing band is
 * raked with secondary splashes + water impulses at the right moments.
 */
export class Choreo {
  private queue: Timed[] = [];

  constructor(private ctx: Ctx, private sim: ParticleSim) {}

  private at(t: number, run: () => void) {
    this.queue.push({ at: t, run });
  }

  update(time: number) {
    if (!this.queue.length) return;
    const due = this.queue.filter((q) => q.at <= time);
    if (!due.length) return;
    this.queue = this.queue.filter((q) => q.at > time);
    due.sort((a, b) => a.at - b.at).forEach((q) => q.run());
  }

  get busy() { return this.queue.length > 0; }

  /** a thrown arc of water. speed = launch speed (m/s), power 0..1 */
  kick(x: number, z: number, dirX: number, dirZ: number, speed: number, power: number, width: number) {
    const K = SPLASH.kick;
    const N = this.sim.count;
    const t0 = this.ctx.clock.time;
    const amt = 0.3 + 0.7 * power;
    const n = K.steps;
    const gap = K.duration / Math.max(1, n - 1);
    const lx = -dirZ, lz = dirX;
    const ws = { sheet: [] as number[], drop: [] as number[], side: [] as number[], rooster: [] as number[] };
    ws.sheet.push(0); ws.drop.push(0); ws.side.push(0); ws.rooster.push(0);
    for (let i = 1; i < n; i++) {
      const s = (i - 0.5) / (n - 1);
      ws.sheet.push(1 - 0.45 * s);
      ws.drop.push(Math.pow(1 - s, 1.3) + 0.08);
      ws.side.push(Math.sin(Math.PI * (0.12 + 0.76 * s)));
      ws.rooster.push(s * s);
    }
    const norm = (a: number[]) => { const t = a.reduce((p, c) => p + c, 0); return a.map((v) => v / t); };
    const W = { sheet: norm(ws.sheet), drop: norm(ws.drop), side: norm(ws.side), rooster: norm(ws.rooster) };
    const sheetTotal = N * K.sheetFrac * amt;
    const memb = speed * Math.sqrt(K.membArea / Math.max(1, sheetTotal));

    const seed = Math.random();
    this.sim.agitate(x + dirX * 3, z + dirZ * 3, power);
    // sub-emission i covers the stroke phases (s_{i-1}, s_i]; phase 0 starts now
    for (let i = 1; i < n; i++) {
      const s = i / (n - 1);
      const along = -0.25 + K.strokeTravel * s;
      const ox = x + dirX * along, oz = z + dirZ * along;
      this.at(t0 + s * K.duration, () => {
        const y = this.surface(ox, oz);
        const base = { x: ox, y, z: oz, dirX, dirZ, width, power };
        const e3 = (m: number): [number, number, number, number] => [s, gap, m, seed];
        this.sim.emit({ ...base, type: EM.FAN_SHEET, count: sheetTotal * W.sheet[i], speed, e3: e3(memb) }, 3.2);
        this.sim.emit({ ...base, type: EM.FAN_DROPS, count: N * K.dropFrac * amt * W.drop[i], speed: speed * 1.04, e3: e3(0) }, 3.2);
        this.sim.emit({ ...base, type: EM.SIDE, count: N * K.sideFrac * amt * W.side[i], speed, width: width * 1.2, e3: e3(memb) }, 2.6);
        if (W.rooster[i] > 0.01) this.sim.emit({ ...base, type: EM.ROOSTER, count: N * K.roosterFrac * amt * W.rooster[i], speed, width: width * 0.8, e3: e3(memb) }, 2.6);
        this.sim.emit({ ...base, type: EM.MIST, count: (N * K.mistFrac * amt) / (n - 1), speed, e3: [1, 0, 0, 0] }, 3.5);
      });
    }

    // rake the landing band
    const R = K.rakeEvents;
    const water = this.ctx.water;
    for (let j = 0; j < R; j++) {
      const s = Math.random();
      const bead = j % 3 === 0;
      const uL = (Math.random() * 2 - 1) * 0.85;
            let spd: number, th: number, phi: number;
      if (bead) {
        spd = speed * 1.04 * (1.02 + 0.12 * Math.random()) * (1 - 0.1 * uL * uL);
        th = K.elevLow + (K.elevHigh - K.elevLow) * s - 0.06;
        phi = uL * K.spread * 0.8;
      } else {
        spd = speed * (1 - 0.3 * s) * (1 - 0.14 * uL * uL);
        th = K.elevLow + (K.elevHigh - K.elevLow) * s - 0.1 * uL * uL;
        phi = uL * K.spread * (0.85 + 0.3 * s);
      }
      const c = Math.cos(phi), sn = Math.sin(phi);
      const hx = dirX * c - dirZ * sn, hz = dirX * sn + dirZ * c;
      const along = -0.25 + K.strokeTravel * s + (bead ? 0.1 : 0);
      const px = x + dirX * along + lx * uL * width * 0.5, pz = z + dirZ * along + lz * uL * width * 0.5;
      const land = this.fly(px, pz, hx * Math.cos(th) * spd, Math.sin(th) * spd, hz * Math.cos(th) * spd, bead ? 0.005 : SPLASH.kick.sheetRadius, bead ? 9 : 0.35, 0.005);
      if (!land) continue;
      const tl = t0 + s * K.duration + land.t;
      const vh = Math.hypot(land.vx, land.vz) || 1;
      const pw = power * (bead ? 0.6 : 1) * Math.min(1, (vh + Math.abs(land.vy)) / 9);
      this.at(tl, () => {
        const y = this.surface(land.x, land.z);
        this.sim.emit({ type: EM.RAKE, count: N * K.rakeFrac * amt * (bead ? 0.6 : 1), x: land.x, y, z: land.z, width: 0.45, dirX: land.vx / vh, dirZ: land.vz / vh, speed: vh, power: pw }, 2.2);
        water?.addImpulse({ x: land.x, z: land.z, radius: 0.32 + 0.1 * pw, dh: -0.018 * pw, dvx: (land.vx / vh) * 0.9 * pw, dvz: (land.vz / vh) * 0.9 * pw, radial: 0.5 * pw, foam: 0.45 * pw });
      });
    }
  }

  /** a stomp: crown wall now, central jet as the crater closes */
  crown(x: number, z: number, speed: number, power: number, width: number) {
    const C = SPLASH.crown;
    const N = this.sim.count;
    const t0 = this.ctx.clock.time;
    const amt = 0.35 + 0.65 * power;
    const y = this.surface(x, z);
    const base = { x, y, z, dirX: 1, dirZ: 0, width, power };
    this.sim.agitate(x, z, power);
    this.sim.emit({ ...base, type: EM.CROWN_SHEET, count: N * C.sheetFrac * amt, speed }, 2.8);
    this.sim.emit({ ...base, type: EM.SPRAY, count: N * C.dropFrac * amt, speed: speed * 0.85, e3: [1.12, 0.32, 0, 0] }, 2.8);
    this.sim.emit({ ...base, type: EM.MIST, count: N * C.mistFrac * amt, speed: speed * 0.7, e3: [2, 0, 0, 0] }, 3.5);
    this.at(t0 + C.jetDelay, () => {
      this.sim.emit({ ...base, y: this.surface(x, z), type: EM.CROWN_JET, count: N * C.jetFrac * amt, speed: speed * C.jetSpeed, e3: [0, 0.09, 0, 0] }, 2.6);
    });
  }

  private surface(x: number, z: number) {
    return this.ctx.water?.heightAt(x, z) ?? WATER_LEVEL;
  }

  /** ballistic flight with the shader's drag (turbulence/wind ignored); radius changes to rAfter at tBreak */
  private fly(x: number, z: number, vx: number, vy: number, vz: number, r: number, tBreak: number, rAfter: number) {
    const g = SPLASH.gravity;
    let y = WATER_LEVEL + 0.05, t = 0;
    const dt = 1 / 120;
    while (t < 4) {
      const rad = t < tBreak ? r : rAfter;
      vy -= g * dt;
      const sp = Math.hypot(vx, vy, vz);
      const f = 1 / (1 + (SPLASH.dragK / rad) * sp * dt);
      vx *= f; vy *= f; vz *= f;
      x += vx * dt; y += vy * dt; z += vz * dt;
      t += dt;
      if (vy < 0 && y < WATER_LEVEL) return { x, z, t, vx, vy, vz };
    }
    return null;
  }
}
