import * as THREE from 'three';
import { WATER_LEVEL } from '../core/layout';
import type { Ctx, KickEvent, SplashAPI } from '../core/types';
import { SPLASH } from './config';
import { EM, type ParticleSim } from './sim';

interface Sample { x: number; z: number; t: number; sx: number; sy: number }
interface PointerState {
  id: number;
  type: string;
  down: boolean;
  downT: number;
  downX: number;
  downY: number;
  travel: number;
  last: Sample | null;
  hist: Sample[];
  lastKick: number;
  /** path swept since the last frame (for spray emission) */
  frameA: Sample | null;
  frameB: Sample | null;
  frameSpeed: number;
  frameVx: number;
  frameVz: number;
  lastPulse: number;
}

const now = () => performance.now() / 1000;
const G = SPLASH.gesture;

/** Perceptual compression: the pointer is a hand or foot, not a projectile. */
const effSpeed = (v: number) => G.speedCap * (1 - Math.exp(-v / G.speedCap));

/**
 * Primary pointer = a hand or foot in the water.
 *   hover / touch-drag   → a hand trailing through the pool (continuous strokes; spray once it moves fast)
 *   press-drag / flick   → a kick in the direction of travel, scaled by speed
 *   click / tap          → a stomp (crown + ring wave)
 *   hold, then release   → winds the hit up (up to +windupGain)
 * Kick bus events go through the same `kick()` as a real full-strength kick.
 */
export class Interaction {
  private pointers = new Map<number, PointerState>();
  private p = new THREE.Vector3();
  interacted = false;
  /** debug: kicks / stomps fired so far */
  kicks = 0;
  stomps = 0;

  constructor(private ctx: Ctx, private sim: ParticleSim, private api: SplashAPI) {
    const el = ctx.canvas;
    el.addEventListener('pointerdown', (e) => this.onDown(e));
    window.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', (e) => this.onUp(e));
    window.addEventListener('pointercancel', (e) => this.pointers.delete(e.pointerId));
    el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { const s = this.pointers.get(e.pointerId); if (s && !s.down) s.last = null; } });
    ctx.bus.on('kick', (k) => this.kick(k));
  }

  private state(e: PointerEvent): PointerState {
    let s = this.pointers.get(e.pointerId);
    if (!s) {
      s = { id: e.pointerId, type: e.pointerType, down: false, downT: 0, downX: 0, downY: 0, travel: 0, last: null, hist: [], lastKick: -1,
        frameA: null, frameB: null, frameSpeed: 0, frameVx: 0, frameVz: 0, lastPulse: 0 };
      this.pointers.set(e.pointerId, s);
    }
    return s;
  }

  private pick(e: PointerEvent) {
    return this.ctx.pickWater(e.clientX, e.clientY, this.p);
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const s = this.state(e);
    if (this.ctx.rig.gesturing) { s.down = false; return; }
    this.interacted = true;
    s.down = true;
    s.downT = now();
    s.downX = e.clientX;
    s.downY = e.clientY;
    s.travel = 0;
    s.hist = [];
    if (this.pick(e)) {
      s.last = { x: this.p.x, z: this.p.z, t: now(), sx: e.clientX, sy: e.clientY };
      s.hist.push(s.last);
    } else s.last = null;
  }

  private onMove(e: PointerEvent) {
    if (e.target !== this.ctx.canvas && !this.pointers.get(e.pointerId)?.down) return;
    const s = this.state(e);
    if (this.ctx.rig.gesturing) { s.last = null; s.down = false; s.hist = []; return; }
    if (e.pointerType !== 'mouse' && !s.down) return;
    if (s.down) s.travel = Math.max(s.travel, Math.hypot(e.clientX - s.downX, e.clientY - s.downY));
    if (!this.pick(e)) { s.last = null; return; }
    const t = now();
    const cur: Sample = { x: this.p.x, z: this.p.z, t, sx: e.clientX, sy: e.clientY };
    s.hist.push(cur);
    while (s.hist.length > 2 && t - s.hist[0].t > 0.1) s.hist.shift();
    if (!s.last) { s.last = cur; return; }
    const dx = cur.x - s.last.x, dz = cur.z - s.last.z;
    const len = Math.hypot(dx, dz);
    if (len > 7) { s.last = cur; s.hist = [cur]; return; } // jumped across the foreshortened far field
    if (len < 1e-4) return;

    // world velocity over the recent window (robust to uneven event timing)
    const h0 = s.hist[0];
    // at least ~3 frames of history: bunched events (or a burst after a stall) must not read as a flick
    const span = Math.max(0.045, t - h0.t);
    const vx = (cur.x - h0.x) / span, vz = (cur.z - h0.z) / span;
    const raw = this.gestureSpeed(Math.hypot(vx, vz), cur, h0, span);
    const eff = effSpeed(raw);
    const sc = raw > 1e-3 ? eff / raw : 0;
    const evx = vx * sc, evz = vz * sc;

    const pressed = s.down && s.type === 'mouse';
    const touch = s.down && s.type !== 'mouse';
    const speedT = Math.min(1, eff / 8);
    const power = pressed ? 0.75 + 0.25 * speedT : touch ? 0.5 + 0.4 * speedT : 0.3 + 0.45 * speedT;
    const radius = SPLASH.sweep.radius * (pressed ? 1.15 : 1);
    // resample so a fast move leaves no gaps
    const steps = Math.min(24, Math.max(1, Math.ceil(len / (radius * 0.6))));
    for (let i = 0; i < steps; i++) {
      const a = i / steps, b = (i + 1) / steps;
      this.ctx.water?.addStroke({
        ax: s.last.x + dx * a, az: s.last.z + dz * a, bx: s.last.x + dx * b, bz: s.last.z + dz * b,
        radius, vx: evx, vz: evz, power,
      });
    }
    if (!s.frameA) s.frameA = s.last;
    s.frameB = cur;
    s.frameSpeed = Math.max(s.frameSpeed, eff);
    s.frameVx = evx;
    s.frameVz = evz;
    s.last = cur;

    // kicks: press-drag past the kick speed, a touch flick, or a very fast hover flick
    const kickAt = s.down ? G.kickSpeed : G.hoverKickSpeed;
    if (eff > kickAt && t - s.lastKick > G.cooldown * (s.down ? 1.6 : 2.5)) {
      s.lastKick = t;
      const wind = s.down ? this.windup(s, t) : 0;
      this.interacted = true;
      this.kick({ x: cur.x, z: cur.z, dx: evx / eff, dz: evz / eff, speed: eff * (1 + G.windupGain * wind), power: s.down ? Math.min(1, 0.7 + 0.3 * speedT + wind * 0.3) : 0.7 });
      s.downT = t; // the wind-up is spent
    }
  }

  /** world speed, capped by on-screen speed: near the horizon a pixel spans metres, and a gesture is a gesture */
  private gestureSpeed(world: number, b: Sample, a: Sample, span: number) {
    const screen = Math.hypot(b.sx - a.sx, b.sy - a.sy) / span / Math.max(1, this.ctx.canvas.clientHeight || innerHeight);
    return Math.min(world, screen * G.screenScale);
  }

  private windup(s: PointerState, t: number) {
    return Math.min(1, Math.max(0, (t - s.downT - 0.15) / G.windup));
  }

  private onUp(e: PointerEvent) {
    const s = this.pointers.get(e.pointerId);
    if (!s || !s.down) return;
    s.down = false;
    const t = now();
    const wind = this.windup(s, t);
    if (s.travel < G.tapSlop * (e.pointerType === 'mouse' ? 1 : 1.8)) {
      if (this.pick(e)) this.stomp(this.p.x, this.p.z, 0.75 + 0.25 * wind, wind);
    } else if (s.hist.length >= 2 && t - s.lastKick > 0.18) {
      // a flick that ends on release: speed over the last few events
      const a = s.hist[0], b = s.hist[s.hist.length - 1];
      const span = Math.max(1 / 120, b.t - a.t);
      if (t - b.t < 0.08) {
        const vx = (b.x - a.x) / span, vz = (b.z - a.z) / span;
        const eff = effSpeed(this.gestureSpeed(Math.hypot(vx, vz), b, a, span));
        if (eff > G.kickSpeed * 0.7) {
          s.lastKick = t;
          this.kick({ x: b.x, z: b.z, dx: vx / (Math.hypot(vx, vz) || 1), dz: vz / (Math.hypot(vx, vz) || 1), speed: eff * (1 + G.windupGain * wind), power: Math.min(1, 0.8 + 0.2 * wind) });
        }
      }
    }
    if (e.pointerType !== 'mouse') this.pointers.delete(e.pointerId);
    else { s.hist = []; }
  }

  /** a full kick: the foot digs a trench along its travel and throws a sheet ahead of it */
  kick(k: KickEvent) {
    this.kicks++;
    const w = this.ctx.water;
    const K = SPLASH.kick;
    const l = Math.hypot(k.dx, k.dz) || 1;
    const dx = k.dx / l, dz = k.dz / l;
    const p = Math.max(0, Math.min(1, k.power));
    k = { ...k, speed: Math.min(G.maxKickSpeed, Math.max(2, k.speed)) };
    if (w) {
      const a0 = -0.6, a1 = K.strokeLen;
      const n = 6;
      for (let i = 0; i < n; i++) {
        const s0 = a0 + ((a1 - a0) * i) / n, s1 = a0 + ((a1 - a0) * (i + 1)) / n;
        w.addStroke({ ax: k.x + dx * s0, az: k.z + dz * s0, bx: k.x + dx * s1, bz: k.z + dz * s1, radius: K.strokeRadius, vx: dx * k.speed, vz: dz * k.speed, power: p });
      }
      w.addImpulse({ x: k.x + dx * 0.9, z: k.z + dz * 0.9, radius: 0.7, dh: 0.05 * p, dvx: dx * k.speed * 0.35 * p, dvz: dz * k.speed * 0.35 * p, foam: 0.25 * p });
      w.addImpulse({ x: k.x - dx * 0.2, z: k.z - dz * 0.2, radius: 0.45, dh: -0.06 * p, foam: 0.3 * p });
    }
    this.api.emit({ kind: 'fan', x: k.x + dx * 0.35, z: k.z + dz * 0.35, dirX: dx, dirZ: dz, speed: k.speed, power: p, width: 0.6 });
  }

  /** a foot coming straight down: crater, crown, ring wave */
  stomp(x: number, z: number, power: number, wind = 0) {
    this.stomps++;
    const w = this.ctx.water;
    const speed = 6.5 * (1 + G.windupGain * wind);
    if (w) {
      w.addImpulse({ x, z, radius: 0.5 + 0.2 * wind, dh: -0.09 * power, radial: 2.8 * power * (1 + wind * 0.5), foam: 0.8 * power });
    }
    this.api.emit({ kind: 'crown', x, z, dirX: 0, dirZ: 0, speed, power, width: SPLASH.crown.radius * (1 + 0.3 * wind) });
  }

  /** per frame: spray along fast sweeps, wind-up tremor while a press is held still */
  update() {
    const t = now();
    for (const s of this.pointers.values()) {
      // a curl of spray lifted off every sweep, growing with speed (not right after a kick: it threw this water).
      // Short frames accumulate their path until there is enough to emit, so slow trails still answer.
      const S = SPLASH.sweep;
      let consumed = true;
      if (s.frameA && s.frameB && s.frameSpeed > S.sprayThreshold && t - s.lastKick > 0.35) {
        const len = Math.hypot(s.frameB.x - s.frameA.x, s.frameB.z - s.frameA.z);
        const f = Math.min(1, (s.frameSpeed - S.sprayThreshold) / S.fullSpeed);
        const count = Math.round(Math.min(S.perMetre * Math.min(len, 3) * (S.slowShare + (1 - S.slowShare) * f), S.maxPerFrame * 65536) * (this.sim.count / 65536));
        if (count >= 6) {
          const y = this.ctx.water?.heightAt(s.frameA.x, s.frameA.z) ?? WATER_LEVEL;
          const sp = Math.hypot(s.frameVx, s.frameVz) || 1;
          this.sim.emit({
            type: EM.SWEEP, count, x: s.frameA.x, y, z: s.frameA.z, width: S.radius,
            dirX: s.frameVx / sp, dirZ: s.frameVz / sp, speed: s.frameSpeed, power: 0.25 + 0.75 * f,
            e3: [s.frameB.x, s.frameB.z, s.frameVx, s.frameVz],
          }, 2.2);
          this.sim.agitate(s.frameB.x, s.frameB.z, f);
        } else if (len < 1.5) consumed = false;
      }
      if (consumed) s.frameA = null;
      s.frameB = null;
      s.frameSpeed = 0;
      // wind-up: the water trembles around a held press
      if (s.down && s.travel < G.tapSlop && s.last && t - s.lastPulse > 0.11) {
        s.lastPulse = t;
        const wind = this.windup(s, t);
        if (wind > 0) this.ctx.water?.addImpulse({ x: s.last.x, z: s.last.z, radius: 0.25 + 0.35 * wind, dh: -0.012 * wind, radial: 0.25 * wind, foam: 0.04 * wind });
      }
    }
  }
}
