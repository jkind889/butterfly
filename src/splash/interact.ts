import * as THREE from 'three';
import { WATER_LEVEL } from '../core/layout';
import type { Ctx, KickEvent } from '../core/types';
import { SPLASH } from './config';
import { kickResponse, type Choreo } from './kick';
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
  /** gesture velocity (m/s, compressed) and its world direction, from the latest move */
  eff: number;
  dirX: number;
  dirZ: number;
  /** body path swept since the last frame: one stroke per frame (the water sim treats a stroke as one frame) */
  pathA: Sample | null;
  pathB: Sample | null;
  pathEff: number;
  /** spray path accumulated over short frames until there is enough to lift */
  sprayA: Sample | null;
  /** press: the kick this gesture is building (fires once at the speed peak) */
  track: { t0: number; peak: number; x: number; z: number; dx: number; dz: number } | null;
  /** one gesture, one kick: set when it fires, cleared on release (hover: after a calm spell) */
  spent: boolean;
  calmSince: number;
  lastKick: number;
  lastPulse: number;
}

export interface KickLog { t: number; src: string; speed: number; power: number; dx: number; dz: number; size: number; launch: number }

const now = () => performance.now() / 1000;
const G = SPLASH.gesture;

/** Perceptual compression: the pointer is a hand or foot, not a projectile. */
const effSpeed = (v: number) => G.speedCap * (1 - Math.exp(-v / G.speedCap));

/**
 * Primary pointer = a hand or foot in the water. Response is continuous in the gesture speed:
 *   hover / slow drag    → a hand trailing through the pool: a stroke every frame (scoops water forward, leaves a
 *                          shallow trough); above sweep.sprayThreshold a low curl of water lifts off, growing with speed
 *   press-drag / touch   → ONE kick per gesture, fired at the speed peak (or on release), sized by that peak: a
 *                          gentle press-drag throws a low lip, a hard one a full sheet
 *   very fast hover flick→ one kick, re-armed after a calm spell
 *   click / tap          → a stomp (crown + ring wave); hold, then release winds it up
 * Kick bus events go through the same `kick()`.
 */
export class Interaction {
  private pointers = new Map<number, PointerState>();
  private p = new THREE.Vector3();
  private v = new THREE.Vector3();
  interacted = false;
  /** debug: kicks / stomps fired so far, and the last few kicks */
  kicks = 0;
  stomps = 0;
  log: KickLog[] = [];

  constructor(private ctx: Ctx, private sim: ParticleSim, private choreo: Choreo) {
    const el = ctx.canvas;
    el.addEventListener('pointerdown', (e) => this.onDown(e));
    window.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', (e) => this.onUp(e));
    window.addEventListener('pointercancel', (e) => this.pointers.delete(e.pointerId));
    el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { const s = this.pointers.get(e.pointerId); if (s && !s.down) { s.last = null; s.hist = []; } } });
    ctx.bus.on('kick', (k) => this.kick(k, 'bus'));
  }

  private state(e: PointerEvent): PointerState {
    let s = this.pointers.get(e.pointerId);
    if (!s) {
      s = { id: e.pointerId, type: e.pointerType, down: false, downT: 0, downX: 0, downY: 0, travel: 0, last: null, hist: [],
        eff: 0, dirX: 0, dirZ: 0, pathA: null, pathB: null, pathEff: 0, sprayA: null, track: null, spent: false, calmSince: 0, lastKick: -1, lastPulse: 0 };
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
    s.track = null;
    s.spent = false;
    s.eff = 0;
    if (this.pick(e)) {
      s.last = { x: this.p.x, z: this.p.z, t: now(), sx: e.clientX, sy: e.clientY };
      s.hist.push(s.last);
    } else s.last = null;
  }

  /**
   * Gesture speed (m/s) of the pointer over the recent window, the same for every direction on screen: pixel speed
   * × the lateral size of a pixel at the water point (so a drag toward / away from the camera, where the water is
   * foreshortened, counts like a sideways one), capped by on-screen speed (far field: a gesture is a gesture).
   */
  private gestureSpeed(a: Sample, b: Sample, span: number) {
    const cam = this.ctx.camera;
    const h = Math.max(1, this.ctx.canvas.clientHeight || innerHeight);
    // screen-vertical motion maps to depth: people flick shorter distances up/down than across, so weight it a little
    const px = Math.hypot(b.sx - a.sx, (b.sy - a.sy) * G.verticalGain) / span;
    const focal = cam.projectionMatrix.elements[5] * h * 0.5;
    const dist = this.v.set(b.x, WATER_LEVEL, b.z).distanceTo(cam.position);
    const iso = (px * dist) / focal;
    return Math.min(iso, (px / h) * G.screenScale);
  }

  private onMove(e: PointerEvent) {
    if (e.target !== this.ctx.canvas && !this.pointers.get(e.pointerId)?.down) return;
    const s = this.state(e);
    if (this.ctx.rig.gesturing) { s.last = null; s.down = false; s.hist = []; s.track = null; return; }
    if (e.pointerType !== 'mouse' && !s.down) return;
    if (s.down) s.travel = Math.max(s.travel, Math.hypot(e.clientX - s.downX, e.clientY - s.downY));
    if (!this.pick(e)) { s.last = null; s.hist = []; return; }
    const t = now();
    const cur: Sample = { x: this.p.x, z: this.p.z, t, sx: e.clientX, sy: e.clientY };
    if (!s.last) { s.last = cur; s.hist = [cur]; return; }
    // far field: a few pixels can span metres of foreshortened water. Keep the samples; only a jump the eye would
    // call a teleport (a fast move across the horizon) restarts the gesture.
    if (Math.hypot(cur.x - s.last.x, cur.z - s.last.z) > 25) { s.last = cur; s.hist = [cur]; return; }
    s.hist.push(cur);
    while (s.hist.length > 2 && t - s.hist[1].t > G.window) s.hist.shift();
    const h0 = s.hist[0];
    // at least ~3 frames of history: bunched events (or a burst after a stall) must not read as a flick
    const span = Math.max(0.045, t - h0.t);
    const wx = cur.x - h0.x, wz = cur.z - h0.z;
    const wl = Math.hypot(wx, wz);
    if (wl < 1e-4) { s.last = cur; return; }
    const eff = effSpeed(this.gestureSpeed(h0, cur, span));
    s.eff = eff;
    s.dirX = wx / wl;
    s.dirZ = wz / wl;
    if (!s.pathA) s.pathA = s.last;
    s.pathB = cur;
    s.pathEff = Math.max(s.pathEff, eff);
    if (!s.sprayA) s.sprayA = s.last;
    s.last = cur;

    if (s.down) {
      // press-drag: track the gesture past kickMin, fire once at its peak
      if (!s.spent && s.travel >= G.tapSlop) {
        if (!s.track && eff > G.kickMin) s.track = { t0: t, peak: 0, x: cur.x, z: cur.z, dx: s.dirX, dz: s.dirZ };
        const k = s.track;
        if (k) {
          if (eff >= k.peak) { k.peak = eff; k.x = cur.x; k.z = cur.z; k.dx = s.dirX; k.dz = s.dirZ; }
          if (eff < k.peak * G.peakDrop || t - k.t0 > G.trackMax) this.fireTrack(s, t);
        }
      }
    } else {
      // hover: only a genuinely fast flick kicks; it re-arms once the hand has been calm for a moment
      if (eff < G.hoverKickSpeed * 0.4) { if (!s.calmSince) s.calmSince = t; if (t - s.calmSince > G.rearm) s.spent = false; }
      else s.calmSince = 0;
      if (!s.spent && eff > G.hoverKickSpeed) {
        s.spent = true;
        s.lastKick = t;
        this.interacted = true;
        this.kick({ x: cur.x, z: cur.z, dx: s.dirX, dz: s.dirZ, speed: eff * 0.85, power: 0.75 }, 'hover');
      }
    }
  }

  private fireTrack(s: PointerState, t: number) {
    const k = s.track;
    if (!k || s.spent) return;
    s.track = null;
    s.spent = true;
    s.lastKick = t;
    const wind = this.windup(s, k.t0);
    this.interacted = true;
    this.kick({ x: k.x, z: k.z, dx: k.dx, dz: k.dz, speed: k.peak * (1 + G.windupGain * wind), power: s.type === 'mouse' ? 1 : 0.9 }, s.type === 'mouse' ? 'drag' : 'touch');
  }

  private windup(s: PointerState, t: number) {
    return Math.min(1, Math.max(0, (t - s.downT - 0.15) / G.windup));
  }

  private onUp(e: PointerEvent) {
    const s = this.pointers.get(e.pointerId);
    if (!s || !s.down) return;
    s.down = false;
    const t = now();
    if (s.travel < G.tapSlop * (e.pointerType === 'mouse' ? 1 : 1.8) && !s.track) {
      const wind = this.windup(s, t);
      if (this.pick(e)) this.stomp(this.p.x, this.p.z, 0.6 + 0.4 * wind, wind);
    } else if (s.track) {
      // released while still accelerating: the kick leaves with the release
      this.fireTrack(s, t);
    }
    s.track = null;
    s.spent = false;
    if (e.pointerType !== 'mouse') this.pointers.delete(e.pointerId);
    else { s.hist = []; s.calmSince = t; s.spent = true; } // a mouse released mid-flick must not then hover-kick
  }

  private record(src: string, k: KickEvent, size: number, launch: number) {
    this.log.push({ t: +this.ctx.clock.time.toFixed(2), src, speed: +k.speed.toFixed(2), power: +k.power.toFixed(2), dx: +k.dx.toFixed(2), dz: +k.dz.toFixed(2), size: +size.toFixed(2), launch: +launch.toFixed(2) });
    if (this.log.length > 40) this.log.shift();
  }

  /**
   * A kick. speed = the foot's speed (m/s), power 0..1. Its size grows continuously with speed: around kickMin a
   * low lip of water, at kickFull a full sheet rising ~3 m. Scripted kicks (bus) also drive the foot through the water;
   * pointer kicks already did, frame by frame.
   */
  kick(k: KickEvent, src = 'api') {
    this.kicks++;
    const l = Math.hypot(k.dx, k.dz) || 1;
    const dx = k.dx / l, dz = k.dz / l;
    const p = Math.max(0, Math.min(1, k.power));
    const speed = Math.max(0, k.speed);
    const { size, launch } = kickResponse(speed, p);
    this.record(src, { ...k, dx, dz }, size, launch);
    this.choreo.kick(k.x, k.z, dx, dz, launch, size, src === 'bus' || src === 'api');
  }

  /** a foot coming straight down: crater, crown, ring wave */
  stomp(x: number, z: number, power: number, wind = 0) {
    this.stomps++;
    const w = this.ctx.water;
    const speed = SPLASH.crown.tapSpeed * (1 + G.windupGain * wind);
    if (w) {
      w.addImpulse({ x, z, radius: 0.35 + 0.15 * wind, dh: -0.025 * power, radial: 0.9 * power * (1 + wind * 0.5), foam: 0.5 * power });
    }
    this.choreo.crown(x, z, speed * SPLASH.crown.speedGain, power, SPLASH.crown.radius * (1 + 0.3 * wind));
  }

  /** per frame: one stroke per moving pointer, spray along faster sweeps, wind-up tremor while a press is held */
  update() {
    const t = now();
    const S = SPLASH.sweep;
    const w = this.ctx.water;
    for (const s of this.pointers.values()) {
      // a press that stopped moving: settle the pending kick at its peak
      if (s.track && t - (s.last?.t ?? 0) > 0.06) this.fireTrack(s, t);

      if (s.pathA && s.pathB) {
        const eff = s.pathEff;
        const f = Math.min(1, eff / S.fullSpeed);
        const pressed = s.down;
        const power = pressed ? S.pressPower[0] + S.pressPower[1] * f : S.hoverPower[0] + S.hoverPower[1] * f;
        const radius = (pressed ? S.pressRadius : S.hoverRadius) * (0.75 + 0.5 * f);
        w?.addStroke({ ax: s.pathA.x, az: s.pathA.z, bx: s.pathB.x, bz: s.pathB.z, radius, vx: s.dirX * eff, vz: s.dirZ * eff, power });

        // a curl of water lifted off the sweep, growing with speed (not right after a kick: it threw this water).
        // Short frames accumulate their path until there is enough to emit, so slow trails still answer.
        const thr = pressed ? S.sprayThreshold * 0.8 : S.sprayThreshold;
        if (s.sprayA && eff > thr && t - s.lastKick > 0.4) {
          const len = Math.hypot(s.pathB.x - s.sprayA.x, s.pathB.z - s.sprayA.z);
          const g = Math.min(1, (eff - thr) / (S.fullSpeed - thr));
          const count = Math.round(Math.min(S.perMetre * Math.min(len, 2.5) * g * g, S.maxPerFrame * 65536) * (this.sim.ring / 65536));
          if (count >= 8) {
            const y = w?.heightAt(s.sprayA.x, s.sprayA.z) ?? WATER_LEVEL;
            this.sim.emit({
              type: EM.SWEEP, count, x: s.sprayA.x, y, z: s.sprayA.z, width: radius,
              dirX: s.dirX, dirZ: s.dirZ, speed: eff, power: g,
              e3: [s.pathB.x, s.pathB.z, s.dirX * eff, s.dirZ * eff],
            }, 2.0);
            if (g > 0.3) this.sim.agitate(s.pathB.x, s.pathB.z, g);
            s.sprayA = null;
          } else if (len > 1.5) s.sprayA = null;
        } else s.sprayA = null;
      }
      s.pathA = s.pathB = null;
      s.pathEff = 0;

      // wind-up: the water trembles around a held press
      if (s.down && s.travel < G.tapSlop && s.last && t - s.lastPulse > 0.11) {
        s.lastPulse = t;
        const wind = this.windup(s, t);
        if (wind > 0) w?.addImpulse({ x: s.last.x, z: s.last.z, radius: 0.25 + 0.3 * wind, dh: -0.006 * wind, radial: 0.12 * wind, foam: 0.03 * wind });
      }
    }
  }
}
