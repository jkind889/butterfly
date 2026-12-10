import * as THREE from 'three';
import { FLOOR_GLSL, FULLSCREEN_VERT, NOISE_GLSL, WATER_GLSL } from '../core/glsl';
import { FullscreenPass } from '../core/pipeline';
import type { Ctx } from '../core/types';
import { SPLASH } from './config';
import { obstaclesGlsl, perimeterSamples } from './obstacles';

/** Particle kinds (vel.w = kind + radius·10). */
export const K_SHEET = 0;
export const K_DROP = 1;
export const K_MIST = 2;
export const K_FILM = 3;

/** Emitter types understood by the update shader. */
export const EM = { FAN_SHEET: 1, FAN_DROPS: 2, CROWN_SHEET: 3, CROWN_JET: 4, SPRAY: 5, SWEEP: 6, MIST: 7, SIDE: 8, ROOSTER: 9, RAKE: 10 } as const;
export type EmitterType = (typeof EM)[keyof typeof EM];

export interface Emitter {
  type: EmitterType;
  count: number;
  x: number; y: number; z: number;
  width: number;
  dirX: number; dirZ: number;
  speed: number; power: number;
  /** type-specific: sweep end (bx,bz) + body velocity (bvx,bvz); spray: elevation, cone half-angle */
  e3?: [number, number, number, number];
}

const MAX_EM = 16;

/** Shared GLSL: particle kinds + unpacking helpers. */
export const PARTICLE_GLSL = /* glsl */ `
#define K_SHEET 0.0
#define K_DROP 1.0
#define K_MIST 2.0
#define K_FILM 3.0
float pKind(vec4 V){ return floor(V.w + 1e-4); }
float pRad(vec4 V){ return fract(V.w + 1e-4) * 0.1; }
float pPack(float kind, float rad){ return kind + clamp(rad, 0.0005, 0.0995) * 10.0; }
`;

/**
 * GPU particle state: side² particles in ping-ponged float MRT targets.
 *   0 pos  xyz, age (s; < 0 = dead)
 *   1 vel  xyz, kind + radius·10
 *   2 aux  r = breakup time / lifetime (s), g = membrane stretch rate (m/s; sheets render as growing patches), b = seed
 *   3 land xyz/w written only on the frame a particle re-enters the pool: (volume ∝ r³, vx, vz, |vy|)
 * Emission is a ring buffer of contiguous index ranges; each range is spawned procedurally in the update shader from
 * an emitter descriptor, so a sheet is a smooth function of its (u, v) coordinates rather than CPU-side noise.
 */
export class ParticleSim {
  readonly side: number;
  readonly count: number;
  private rt: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private cur = 0;
  private fsq = new FullscreenPass();
  private updateMat: THREE.ShaderMaterial;
  private initMat: THREE.ShaderMaterial;
  private emUniform: THREE.Vector4[] = [];
  private queue: Array<Emitter & { start: number }> = [];
  private cursor = 0;
  /** scene time until which something may still be airborne */
  activeUntil = -1;
  /** particles in the emission ring, and the reserved obstacle-spray slots after it */
  readonly ring: number;
  readonly obsSlots: number;
  private obsN: number;
  private obsTex: THREE.DataTexture;
  private obsPts: Float32Array;
  private agitatedUntil = -1;
  private agitX = 1e9;
  private agitZ = 1e9;
  /** rough live-particle estimate (sum of recent emissions not yet expired) */
  private recent: Array<{ n: number; until: number }> = [];
  /** conservative world-space boxes of recent emissions (for scissoring the screen-space passes) */
  private boxes: Array<{ min: THREE.Vector3; max: THREE.Vector3; until: number }> = [];
  private time = 0;

  constructor(private ctx: Ctx) {
    this.side = ctx.quality.particleSide;
    this.count = this.side * this.side;
    // the last rows are reserved for spray the water throws up against solids by itself (not part of the ring)
    this.obsSlots = this.side * Math.max(2, Math.round(this.side * SPLASH.obstacle.slotRows));
    this.ring = this.count - this.obsSlots;
    const samples = perimeterSamples(SPLASH.obstacle.step);
    this.obsN = Math.min(4096, samples.length / 4);
    this.obsTex = new THREE.DataTexture(samples.slice(0, this.obsN * 4), this.obsN, 1, THREE.RGBAFormat, THREE.FloatType);
    this.obsTex.needsUpdate = true;
    this.obsPts = samples;
    const gl = ctx.renderer.getContext() as WebGL2RenderingContext;
    const full = !!gl.getExtension('EXT_color_buffer_float');
    const make = () => {
      const rt = new THREE.WebGLRenderTarget(this.side, this.side, {
        count: 4,
        type: full ? THREE.FloatType : THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
      });
      for (const t of rt.textures) t.colorSpace = THREE.NoColorSpace;
      return rt;
    };
    this.rt = [make(), make()];
    for (let i = 0; i < MAX_EM * 4; i++) this.emUniform.push(new THREE.Vector4());

    this.initMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        layout(location = 0) out vec4 oPos; layout(location = 1) out vec4 oVel;
        layout(location = 2) out vec4 oAux; layout(location = 3) out vec4 oLand;
        void main(){ oPos = vec4(0., -50., 0., -1.); oVel = vec4(0.); oAux = vec4(0.); oLand = vec4(0.); }`,
      depthTest: false,
      depthWrite: false,
    });

    const k = SPLASH.kick, c = SPLASH.crown, O = SPLASH.obstacle;
    this.updateMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      defines: { MAX_EM },
      uniforms: {
        tPos: { value: null }, tVel: { value: null }, tAux: { value: null },
        uDt: { value: 0 }, uTime: ctx.u.time, uSide: { value: this.side }, uCount: { value: this.count - this.obsSlots },
        tObs: { value: this.obsTex }, uObsN: { value: this.obsN }, uObsOn: { value: 0 },
        uEm: { value: this.emUniform }, uEmCount: { value: 0 },
        uWind: ctx.u.wind,
        uWaterState: ctx.u.waterState, uWaterBounds: ctx.u.waterBounds,
        uVolUnit: { value: SPLASH.landing.unitVolume * 65536 / (this.count - this.obsSlots) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        layout(location = 0) out vec4 oPos; layout(location = 1) out vec4 oVel;
        layout(location = 2) out vec4 oAux; layout(location = 3) out vec4 oLand;
        uniform sampler2D tPos, tVel, tAux;
        uniform float uDt, uTime, uSide, uCount, uObsN, uObsOn, uVolUnit;
        uniform sampler2D tObs;
        uniform vec4 uEm[MAX_EM * 4];
        uniform int uEmCount;
        uniform vec3 uWind;
        ${NOISE_GLSL}
        ${FLOOR_GLSL}
        ${WATER_GLSL}
        ${PARTICLE_GLSL}
        ${obstaclesGlsl()}
        #define PI 3.14159265
        const float G = ${SPLASH.gravity.toFixed(3)};

        // ---- spawn ---------------------------------------------------------------------------------------
        float gI, gSeed;
        float rnd(float k){ return hash12(vec2(gI * 1.317 + k * 17.17, gSeed * 91.7 + k * 3.1)); }
        vec3 rndSphere(float k){
          float z = rnd(k) * 2. - 1., a = rnd(k + 1.) * 2. * PI, r = sqrt(1. - z * z);
          return vec3(r * cos(a), z, r * sin(a)) * pow(rnd(k + 2.), 0.333);
        }
        vec2 rot2(vec2 d, float a){ float c = cos(a), s = sin(a); return vec2(c * d.x - s * d.y, s * d.x + c * d.y); }

        // ballistic pre-advance by tau seconds: spreads one frame's emission along its paths, so a kick emitted over
        // several frames reads as continuous streams rather than stacked pulses
        void preAdvance(inout vec3 p, inout vec3 v, float tau){ p += v * tau; p.y -= 0.5 * G * tau * tau; v.y -= G * tau; }
        float beadRad(float k){ float r = rnd(k); return 0.0018 + 0.0062 * r * r * r + 0.0025 * rnd(k + 1.); }

        void spawn(int e, float i, float n, out vec3 p, out vec3 v, out float kind, out float rad, out float brk, out float memb, out float age0){
          vec4 E0 = uEm[e * 4], E1 = uEm[e * 4 + 1], E2 = uEm[e * 4 + 2], E3 = uEm[e * 4 + 3];
          gI = i; gSeed = E0.w;
          int type = int(E0.z + 0.5);
          vec3 o = E1.xyz; float width = E1.w;
          vec2 d = normalize(E2.xy + 1e-5); vec2 l = vec2(-d.y, d.x);
          float speed = E2.z, power = E2.w;
          // low-discrepancy (R2) coordinates across the emitter: an even, coherent sheet rather than noise
          float u = fract(gSeed + i * 0.7548776662), w = fract(gSeed * 1.618 + i * 0.5698402910);
          kind = K_DROP; rad = 0.01; brk = 1.0; memb = 0.; age0 = 0.;
          p = o; v = vec3(0.);
          // kick phases: E3 = (phase 0..1 through the stroke, pre-advance gap s, membrane stretch rate, spread scale)
          float ph = E3.x, gap = E3.y;

          if (type == ${EM.FAN_SHEET}) {
            // the thrown sheet is ONE surface parameterised by (lateral position uL, emission phase sp): this
            // sub-emission covers phases (s − ds, s]; water released earlier is pre-advanced by its head start, so
            // consecutive sub-emissions join into a continuous film. Early water: low, fast, long; late: steep, slow.
            // third coordinate (R3 sequence): where across the sheet's height this water is, base (slow) → rim (fast).
            // The sheet stays one connected curtain from the foot up to its rim; the slow base falls back first.
            u = fract(gSeed + i * 0.8191725134); w = fract(gSeed * 1.618 + i * 0.6710436067);
            float q = fract(gSeed * 2.414 + i * 0.5497004779);
            float f = mix(${k.baseSpeed.toFixed(3)}, 1., pow(q, 0.55));
            float ds = gap / ${k.duration.toFixed(4)};
            float sp = clamp(ph - w * ds, 0., 1.);
            float ks = E3.w;                                   // per-kick seed: noise is continuous across sub-emissions
            float uL = (u * 2. - 1.) * (1. + 0.3 * (vnoise(vec2(sp * 7. + ks * 5., u > 0.5 ? 3. : 9.)) - .5)); // ragged side edges
            vec2 nq = vec2(uL * 1.6 + ks * 13., sp * 2.2 + ks * 7.);
            vec3 wav = vec3(vnoise(nq), vnoise(nq + 17.3), vnoise(nq + 41.7)) - .5;
            float edge = max(max(smoothstep(0.7, 1.0, abs(uL)), 1. - smoothstep(0.0, 0.25, sp)), smoothstep(0.93, 1.0, f));
            float fing = pow(max(0., sin((uL * ${k.fingers.toFixed(1)} * 0.5 + ks * 3.) * PI)), 4.) * edge;
            float spd = speed * f * mix(0.96, 0.9, sp) * (1. - 0.1 * uL * uL) * (1. + 0.07 * wav.z) * (1. + 0.25 * fing);
            float phi = uL * ${k.spread.toFixed(3)} * (0.85 + 0.3 * sp) + wav.x * 0.12;
            float th = mix(${k.elevLow.toFixed(3)}, ${k.elevHigh.toFixed(3)}, sp) + 0.12 * (1. - f) - 0.1 * uL * uL + wav.y * 0.1 - 0.08 * fing;
            vec2 hd = rot2(d, phi);
            v = spd * vec3(hd.x * cos(th), sin(th), hd.y * cos(th));
            v += (vec3(rnd(1.), rnd(2.), rnd(3.)) - .5) * spd * 0.004;
            float back = w * ds * ${k.strokeTravel.toFixed(3)};    // where the foot was when this water left
            p = o - vec3(d.x, 0., d.y) * back + vec3(l.x, 0., l.y) * uL * width * 0.5 + vec3(0., 0.03, 0.);
            kind = K_SHEET;
            rad = ${k.sheetRadius.toFixed(4)} * (0.85 + 0.3 * rnd(7.));
            // tearing: holes open in patches (smooth noise over the surface), edges and leading rim first
            brk = (${k.tearBase.toFixed(3)} + ${k.tearRange.toFixed(3)} * vnoise(vec2(uL * 3. + ks * 31., q * 3. + sp * 2. + ks)) + 0.15 * sp - 0.2 * edge - 0.1 * fing) * mix(0.6, 1., f);
            memb = E3.z;
            age0 = w * gap;
            preAdvance(p, v, age0);
          } else if (type == ${EM.FAN_DROPS}) { // beads shot off the leading rim: fastest, lowest, fly furthest
            float uL = u * 2. - 1.;
            float spd = speed * (0.9 + 0.12 * pow(rnd(1.), 0.6)) * (1. - 0.1 * uL * uL);
            float phi = uL * ${k.spread.toFixed(3)} * 0.8 + (rnd(2.) - .5) * 0.1;
            float th = mix(${k.elevLow.toFixed(3)}, ${k.elevHigh.toFixed(3)}, ph) - 0.06 + (rnd(3.) - .5) * 0.2;
            vec2 hd = rot2(d, phi);
            v = spd * vec3(hd.x * cos(th), sin(th), hd.y * cos(th));
            p = o + vec3(d.x, 0., d.y) * 0.1 + vec3(l.x, 0., l.y) * uL * width * 0.5 + rndSphere(4.) * 0.05 + vec3(0., 0.05, 0.);
            rad = beadRad(8.) * 2.0;
            brk = 0.4 + rnd(10.);
            age0 = rnd(9.) * gap;
            preAdvance(p, v, age0);
          } else if (type == ${EM.SIDE}) { // curtains peeling off both sides of the foot, low and slower
            float sgn = u < 0.5 ? -1. : 1.;
            float a = sgn * (0.62 + 0.62 * pow(rnd(1.), 0.8));
            vec2 hd = rot2(d, a);
            float th = 0.32 + 0.4 * rnd(2.) + 0.15 * ph;
            float spd = speed * (0.3 + 0.32 * pow(rnd(3.), 0.7));
            v = spd * vec3(hd.x * cos(th), sin(th), hd.y * cos(th));
            p = o + vec3(l.x, 0., l.y) * sgn * width * (0.3 + 0.25 * rnd(4.)) + vec3(d.x, 0., d.y) * (rnd(5.) - .4) * 0.3 + vec3(0., 0.03, 0.);
            if (rnd(6.) < 0.75) { kind = K_SHEET; rad = 0.013 * (0.8 + 0.4 * rnd(7.)); brk = 0.16 + 0.3 * rnd(8.); memb = E3.z * 0.6; }
            else { rad = beadRad(11.) * 1.6; brk = 0.5 + rnd(12.); }
            age0 = rnd(9.) * gap;
            preAdvance(p, v, age0);
          } else if (type == ${EM.ROOSTER}) { // the tail pulled up behind the foot as it lifts out
            vec3 j = rndSphere(1.);
            float up = speed * (0.32 + 0.26 * pow(w, 1.3));
            v = vec3(d.x, 0., d.y) * speed * (0.04 + 0.16 * rnd(2.)) + vec3(0., up, 0.) + vec3(l.x, 0., l.y) * (u - .5) * speed * 0.18 + j * 0.25;
            p = o + vec3(l.x, 0., l.y) * (u - .5) * width * 0.4 + vec3(0., 0.03, 0.);
            if (rnd(3.) < 0.6) { kind = K_SHEET; rad = 0.013 * (0.8 + 0.4 * rnd(5.)); brk = 0.12 + 0.4 * rnd(6.) * w; memb = E3.z * 0.4; }
            else { rad = beadRad(7.); brk = 0.5 + rnd(8.); }
            age0 = rnd(9.) * gap;
            preAdvance(p, v, age0);
          } else if (type == ${EM.RAKE}) { // where a thrown arc comes down: a skidding splash, beads hopping on along d
            float r = rnd(1.);
            vec3 s = rndSphere(2.);
            vec2 hd = rot2(d, (u - .5) * 1.5);
            p = o + vec3(d.x, 0., d.y) * (w - .5) * width + vec3(l.x, 0., l.y) * (rnd(3.) - .5) * width * 0.6 + vec3(0., 0.02, 0.);
            float sp = sqrt(power);
            if (r < 0.3) { // hopping beads: keep most of the horizontal speed, low hop
              v = vec3(hd.x, 0., hd.y) * speed * (0.35 + 0.4 * rnd(4.)) + vec3(0., (0.5 + 1.4 * rnd(5.)) * sp, 0.);
              rad = beadRad(6.);
              brk = 0.5 + rnd(7.);
            } else if (r < 0.85) { // a little lip of film, leaning forward
              float a = (u - .5) * 2.4;
              vec2 rd = rot2(d, a);
              v = vec3(rd.x, 0., rd.y) * (0.6 + 1.0 * rnd(4.)) * sp * speed * 0.3 + vec3(0., (1.2 + 1.8 * pow(rnd(5.), 0.6)) * sp, 0.);
              kind = K_SHEET; rad = 0.008 + 0.004 * rnd(6.); brk = 0.06 + 0.18 * rnd(7.); memb = 0.15;
            } else if (r < 0.97) { // upward spatter
              v = s * 0.8 * sp + vec3(0., (1.5 + 2.2 * rnd(4.)) * sp, 0.) + vec3(d.x, 0., d.y) * speed * 0.15;
              rad = beadRad(6.) * 0.8;
              brk = 0.5 + rnd(7.);
            } else {
              kind = K_MIST; rad = 0.002 + 0.0015 * rnd(4.); brk = 0.8 + 1.2 * rnd(5.);
              v = s * 1.2 * sp + vec3(0., 0.6 * sp, 0.) + vec3(d.x, 0., d.y) * speed * 0.2;
            }
          } else if (type == ${EM.CROWN_SHEET}) { // the ring wall of a stomp: flares out, rim splits into fingers
            float a = u * 2. * PI;
            vec2 rd = vec2(cos(a), sin(a));
            float rim = smoothstep(0.72, 1.0, w);
            float fing = pow(max(0., cos(a * ${c.fingers.toFixed(1)} + gSeed * 6.283)), 6.);
            float spd = speed * (0.42 + 0.58 * pow(w, 0.8)) * (1. + rim * (0.04 + 0.34 * fing));
            float th = mix(1.32, 1.04, w) + (rnd(1.) - .5) * 0.03 - 0.08 * rim * (1. - fing);
            v = spd * vec3(rd.x * cos(th), sin(th), rd.y * cos(th));
            v += (vec3(rnd(2.), rnd(3.), rnd(4.)) - .5) * spd * 0.004;
            p = vec3(o.x + rd.x * width * (0.6 + 0.4 * w), o.y + 0.02 + 0.05 * w, o.z + rd.y * width * (0.6 + 0.4 * w));
            kind = K_SHEET;
            rad = ${c.sheetRadius.toFixed(4)} * (0.8 + 0.4 * rnd(5.));
            brk = 0.2 + 0.3 * vnoise(vec2(u * 18. + gSeed * 17., w * 5.)) + 0.25 * (1. - w) - 0.1 * rim * fing;
            memb = speed * sqrt(1.0 / n);
          } else if (type == ${EM.CROWN_JET}) { // the Worthington jet that rises from the closing crater
            vec3 j = rndSphere(1.);
            v = vec3(j.x * 0.25, speed * (0.4 + 0.75 * pow(w, 1.6)), j.z * 0.25);
            p = o + vec3(j.x * 0.05, 0.02, j.z * 0.05);
            kind = K_SHEET;
            rad = 0.016 * (0.8 + 0.4 * rnd(5.));
            brk = 0.25 + 0.5 * w * rnd(6.);
            memb = 0.05;
            age0 = rnd(9.) * gap;
            preAdvance(p, v, age0);
          } else if (type == ${EM.SPRAY}) { // a loose cone of droplets (E3.x elevation, E3.y half-angle)
            float el = E3.x, ha = E3.y;
            vec3 ax = vec3(d.x * cos(el), sin(el), d.y * cos(el));
            vec3 dir = normalize(ax + rndSphere(1.) * tan(ha) * 1.4);
            v = dir * speed * (0.3 + 0.8 * rnd(4.));
            p = o + rndSphere(5.) * width * 0.5 + vec3(0., 0.04, 0.);
            rad = beadRad(6.);
            brk = 0.4 + rnd(7.);
            if (rnd(8.) < 0.15) { kind = K_MIST; rad = 0.0025 + 0.002 * rnd(9.); brk = 1.0 + 1.4 * rnd(10.); v *= 0.8; }
          } else if (type == ${EM.SWEEP}) { // a hand trailing through the pool: a curl of water lifted ahead and to the sides
            vec3 b = vec3(E3.x, o.y, E3.y);
            vec2 bv = E3.zw;
            float bs = length(bv);
            float sgn = rnd(1.) < 0.5 ? -1. : 1.;
            p = mix(o, b, u) + vec3(l.x, 0., l.y) * sgn * width * (0.2 + 0.3 * rnd(2.)) + vec3(0., 0.02, 0.);
            float lift = max(0.3, bs * (0.1 + 0.32 * pow(rnd(3.), 0.7)) * (0.45 + 0.55 * power));
            v = vec3(bv.x, 0., bv.y) * (0.45 + 0.5 * rnd(4.)) + vec3(l.x, 0., l.y) * sgn * bs * (0.06 + 0.2 * rnd(5.)) + vec3(0., lift, 0.);
            v += rndSphere(6.) * 0.12 * power;
            float r = rnd(7.);
            if (r < 0.7) { kind = K_SHEET; rad = 0.011 + 0.005 * rnd(8.); brk = 0.12 + 0.25 * rnd(10.) * (0.5 + power); memb = 0.1 + 0.1 * power; }
            else if (r < 0.985) { rad = beadRad(8.) * 1.2; brk = 0.5 + rnd(10.); }
            else { kind = K_MIST; rad = 0.0025; brk = 0.8 + 1.0 * rnd(10.); }
            age0 = rnd(9.) * 0.016;          // one frame of path: fill it continuously
            preAdvance(p, v, age0);
          } else { // MIST — fine droplets that hang: E3.x = 0 cloud, 1 along a kick's fan, 2 around a crown
            vec3 s = rndSphere(1.);
            kind = K_MIST;
            rad = 0.002 + 0.0025 * rnd(5.);
            brk = 1.0 + 1.8 * rnd(6.);
            float mode = E3.x;
            if (mode > 1.5) {
              float a = u * 2. * PI; vec2 rd = vec2(cos(a), sin(a));
              float th = 1.0 + 0.4 * rnd(2.);
              float spd = speed * (0.25 + 0.8 * rnd(3.));
              v = spd * vec3(rd.x * cos(th), sin(th), rd.y * cos(th)) + s * 0.6;
              p = o + vec3(rd.x, 0., rd.y) * width * (0.6 + 0.6 * rnd(4.)) + vec3(0., 0.05, 0.);
            } else if (mode > 0.5) {
              float uL = u * 2. - 1.;
              float phi = uL * ${k.spread.toFixed(3)} * 1.2;
              float th = ${k.elevLow.toFixed(3)} + (rnd(2.) - .3) * 0.6;
              vec2 hd = rot2(d, phi);
              float spd = speed * (0.3 + 0.8 * pow(rnd(3.), 0.7));
              v = spd * vec3(hd.x * cos(th), sin(th), hd.y * cos(th)) + s * 0.5;
              p = vec3(o.x + l.x * uL * width * 0.5, o.y + 0.05, o.z + l.y * uL * width * 0.5) + s * 0.08;
            } else {
              p = o + s * width * 0.5 + vec3(0., 0.08 + 0.3 * rnd(2.), 0.);
              v = vec3(d.x, 0., d.y) * speed * (0.15 + 0.35 * rnd(3.)) + vec3(0., 0.5 + 2.2 * rnd(4.) * power, 0.) + s * 1.3 * power;
            }
          }
        }

        void main(){
          ivec2 c = ivec2(gl_FragCoord.xy);
          vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0), A = texelFetch(tAux, c, 0);
          vec4 L = vec4(0.);
          float idx = float(c.y) * uSide + float(c.x);

          for (int e = 0; e < MAX_EM; e++) {
            if (e >= uEmCount || idx >= uCount) break;
            vec4 E0 = uEm[e * 4];
            float local = idx - E0.x;
            if (local < 0.) local += uCount;
            if (local < E0.y) {
              vec3 p, v; float kind, rad, brk, memb, age0;
              spawn(e, local, E0.y, p, v, kind, rad, brk, memb, age0);
              int type = int(E0.z + 0.5);
              float vw = type == ${EM.FAN_DROPS} ? 0.5 : (type == ${EM.SPRAY} || type == ${EM.SWEEP} || type == ${EM.RAKE}) ? 0.35 : 1.0;
              if (kind == K_MIST) vw = 0.02;
              oPos = vec4(p, age0); oVel = vec4(v, pPack(kind, rad)); oAux = vec4(brk, memb, E0.w, uVolUnit * vw); oLand = vec4(0.);
              return;
            }
          }
          if (P.w < 0. && idx >= uCount && uObsOn > 0.5) {
            // obstacle-spray slot: look at the water flowing into a random point on a solid's face
            gI = idx; gSeed = fract(uTime * 7.31);
            if (rnd(1.) < ${O.tryRate.toFixed(3)}) {
              vec4 S = texelFetch(tObs, ivec2(int(min(rnd(2.) * uObsN, uObsN - 1.)), 0), 0);
              vec2 n = S.zw;
              vec4 ws = waterState(S.xy + n * 0.22);
              vec2 vel = ws.gb;
              float vn = -dot(vel, n) + max(ws.r, 0.) * ${O.heapGain.toFixed(2)};   // flow into the face (+ a heap piling on it)
              float prob = clamp((vn - ${O.minSpeed.toFixed(2)}) / ${O.rangeSpeed.toFixed(2)}, 0., 1.);
              if (rnd(3.) < prob * (0.4 + 0.6 * prob)) {
                vec2 tang = vel - n * dot(vel, n);
                float up = (0.7 + vn * ${O.lift.toFixed(2)}) * (0.45 + 0.75 * pow(rnd(4.), 0.7));
                vec3 p = vec3(S.x + n.x * 0.04, waterSurfaceY(S.xy + n * 0.22) + 0.02, S.y + n.y * 0.04);
                vec3 v = vec3(n.x, 0., n.y) * vn * (0.12 + 0.45 * rnd(5.)) + vec3(tang.x, 0., tang.y) * 0.6 + vec3(0., up, 0.) + rndSphere(6.) * 0.3;
                float kind = K_DROP, rad = beadRad(7.), brk = 0.5 + rnd(8.), memb = 0.;
                float r = rnd(9.);
                if (r < 0.35) { kind = K_SHEET; rad = 0.01 + 0.004 * rnd(10.); brk = 0.08 + 0.25 * rnd(11.); memb = 0.1; }
                else if (r > 0.9) { kind = K_MIST; rad = 0.0022; brk = 0.8 + rnd(11.); }
                float a0 = rnd(12.) * uDt;
                preAdvance(p, v, a0);
                oPos = vec4(p, a0); oVel = vec4(v, pPack(kind, rad)); oAux = vec4(brk, memb, gSeed, uVolUnit * 0.3); oLand = vec4(0.);
                return;
              }
            }
          }
          if (P.w < 0.) { oPos = vec4(P.xyz, -1.); oVel = V; oAux = A; oLand = vec4(0.); return; }

          float dt = uDt;
          vec3 p = P.xyz, v = V.xyz;
          float age = P.w + dt;
          float kind = pKind(V), rad = pRad(V);
          float h = hash12(vec2(idx * 0.61, floor(uTime * 60.) * 0.013 + A.z * 7.));
          float h2 = hash12(vec2(idx * 1.37 + 3.1, A.z * 13. + age));
          gI = idx; gSeed = A.z;

          // ---- break-up: the sheet tears into ligaments and beads
          if (kind == K_SHEET && age > A.x && A.y > 1e-5) {
            // first tear: the membrane patch contracts into a rope of water (still smooth-rendered, still coherent)
            A.y = 0.;
            A.x = age + ${k.ropeLife.toFixed(3)} * (0.5 + rnd(20.));
            v += rndSphere(19.) * 0.06;
          } else if (kind == K_SHEET && age > A.x) {
            // the rope beads up: fewer, larger drops carry its water on (survivors take the volume of the rest)
            if (rnd(18.) > ${k.dropKeep.toFixed(3)}) { oPos = vec4(p, -1.); oVel = V; oAux = A; oLand = vec4(0.); return; }
            A.w /= ${k.dropKeep.toFixed(3)};
            kind = K_DROP;
            float r = rnd(21.);
            v += rndSphere(22.) * (0.05 + 0.18 * r);
            if (r < 0.03) { kind = K_MIST; rad = 0.0028; A.x = age + 1.2 + 1.6 * rnd(23.); }
            else { float q = rnd(24.); rad *= mix(0.32, 0.75, q); A.x = age + 0.35 + 0.6 * rnd(25.); }
          } else if (kind == K_DROP && rad > 0.011 && age > A.x) {
            rad *= 0.78; A.x = age + 0.6 + rnd(26.);
          }

          if (kind == K_FILM) {
            // water clinging to a wall: runs down under gravity, held back by friction, stuck to the surface
            v.y -= G * 0.6 * dt;
            v *= exp(-2.4 * dt);
            p += v * dt;
            float sd = solidSdf(p);
            if (sd > 0.3) kind = K_DROP;
            else { vec2 n = solidNormal(p); p.xz -= n * (sd - rad * 0.4); v.xz -= n * dot(v.xz, n); }
          } else {
            vec3 wind = uWind * ${SPLASH.windGain.toFixed(3)} * (kind == K_MIST ? 1.0 : 0.35);
            vec3 vr = v - wind;
            float k = (kind == K_MIST ? ${SPLASH.mistDragK.toFixed(5)} : ${SPLASH.dragK.toFixed(5)}) / max(rad, 0.0015);
            // turbulence: cheap divergence-ish field, strongest on fine spray
            float tAmt = ${SPLASH.turbulence.toFixed(2)} * clamp(0.004 / rad, 0.05, 1.0);
            vec3 q = p * 1.7 + vec3(0., uTime * 0.9, 0.);
            vec3 turb = vec3(sin(q.y * 2.1 + q.z * 1.3 + 1.7), sin(q.z * 1.9 + q.x * 2.3), sin(q.x * 2.7 + q.y * 1.6 + 4.1)) * tAmt;
            vr += (vec3(0., -G, 0.) + turb) * dt;
            vr /= 1. + k * length(vr) * dt;          // implicit quadratic drag
            if (kind == K_MIST) vr.y = max(vr.y, -0.55); // fine mist sinks slowly (terminal velocity)
            v = vr + wind;
            p += v * dt;

            // ---- solids: splat and run down, or splinter into fine spray
            float sd = solidSdf(p);
            if (sd < rad * 0.5) {
              vec2 n = solidNormal(p);
              p.xz += n * (rad * 0.5 - sd);
              float vn = dot(v.xz, n);
              if (vn < 0.) {
                float imp = -vn;
                v.xz -= n * vn;
                if (kind == K_MIST) { v *= 0.4; }
                else if (h < 0.3 && imp > 1.8) { v.xz += n * imp * (0.15 + 0.35 * h2); v.y += imp * 0.25 * h2; v.xz *= 0.6; rad *= 0.5; kind = K_DROP; }
                else { kind = K_FILM; v *= 0.22; v.y = min(v.y, 0.2); }
              }
            }
          }

          // ---- the pool: hand volume + momentum back to the water, maybe throw secondary spray
          float surf = max(waterSurfaceY(p.xz), floorHeight(p.xz));
          if (p.y < surf && v.y < 0.) {
            float vol = A.w > 0. ? A.w : rad * rad * rad;
            float imp = -v.y;
            float spd = length(v);
            L = vec4(kind == K_MIST ? vol * 0.1 : vol, v.x, v.z, imp);
            if (kind != K_MIST && kind != K_FILM && spd > ${SPLASH.landing.secondarySpeed.toFixed(2)} && rad > 0.005
                && h < ${SPLASH.landing.secondaryChance.toFixed(2)} * clamp((spd - 2.) / 5., 0., 1.)) {
              // bounce up as a smaller droplet: a corona of secondary spray around the impact
              // oblique hits skip on as hopping beads (keep most of the horizontal speed), steep ones splash up
              vec3 s = rndSphere(30.);
              float obl = clamp(length(v.xz) / max(imp, 0.1) * 0.5, 0., 1.);
              v = vec3(v.x * mix(0.25, 0.6, obl) + s.x * imp * 0.3, imp * mix(0.45, 0.2, obl) * (0.6 + 0.8 * h2), v.z * mix(0.25, 0.6, obl) + s.z * imp * 0.3);
              rad *= 0.6; kind = K_DROP;
              p.y = surf + 0.005;
              L.x *= 0.6;
              A.x = age + 0.5;
            } else {
              p.y = surf;
              age = -1.;
            }
          }
          if (kind == K_MIST && age > A.x) age = -1.;
          if (age > ${SPLASH.maxAge.toFixed(1)} || p.y < -2.) age = -1.;
          if (rad < 0.0012) age = -1.;

          oPos = vec4(p, age);
          oVel = vec4(v, pPack(kind, rad));
          oAux = A;
          oLand = L;
        }`,
      depthTest: false,
      depthWrite: false,
    });

    for (const rt of this.rt) this.fsq.render(ctx.renderer, rt, this.initMat);
    ctx.renderer.setRenderTarget(null);
  }

  get read() { return this.rt[this.cur]; }
  get pos() { return this.read.textures[0]; }
  get vel() { return this.read.textures[1]; }
  get aux() { return this.read.textures[2]; }
  get land() { return this.read.textures[3]; }

  /** true while anything may be airborne or still landing (sim + rendering can be skipped otherwise) */
  get active() { return this.time <= this.activeUntil || this.obsOn; }

  /** water is moving near (x, z): let the obstacle-spray slots watch the solids around it for a while */
  agitate(x: number, z: number, strength = 1) {
    const until = this.time + SPLASH.obstacle.watch * Math.min(1, Math.max(0.3, strength));
    if (until <= this.agitatedUntil && Math.hypot(x - this.agitX, z - this.agitZ) < 2) return;
    this.agitatedUntil = Math.max(this.agitatedUntil, until);
    this.agitX = x; this.agitZ = z;
    // screen bounds for whatever the solids near here may throw
    const R = SPLASH.obstacle.reach;
    const box = new THREE.Box3();
    const P = this.obsPts;
    for (let i = 0; i < P.length; i += 4) {
      if (Math.hypot(P[i] - x, P[i + 1] - z) < R) box.expandByPoint(new THREE.Vector3(P[i], -0.5, P[i + 1]));
    }
    if (box.isEmpty()) return;
    box.min.x -= 1.2; box.min.z -= 1.2; box.max.x += 1.2; box.max.z += 1.2; box.max.y = 3.2;
    this.boxes.push({ min: box.min, max: box.max, until: this.agitatedUntil + 2 });
  }

  private get obsOn() { return this.time < this.agitatedUntil + 2; }

  get liveEstimate() {
    let n = 0;
    for (const r of this.recent) if (r.until > this.time) n += r.n;
    return Math.min(n, this.count);
  }

  /** queue an emission; particles are allocated from the ring immediately and spawned on the next update */
  emit(e: Emitter, life = 3.5) {
    const n = Math.min(Math.floor(e.count), this.ring);
    if (n <= 0) return;
    const start = this.cursor;
    this.cursor = (this.cursor + n) % this.ring;
    this.queue.push({ ...e, count: n, start });
    this.activeUntil = Math.max(this.activeUntil, this.time + life + 1.5);
    this.recent.push({ n, until: this.time + life });
    if (this.recent.length > 64) this.recent = this.recent.filter((r) => r.until > this.time);

    // where this emission can possibly reach: ballistic range along its direction, apex height, wind drift
    const sp = Math.max(1, e.speed);
    const drift = this.ctx.u.wind.value.length() * SPLASH.windGain * life + 0.8;
    const radial = e.type === EM.CROWN_SHEET || e.type === EM.CROWN_JET || (e.type === EM.MIST && e.e3?.[0] === 2);
    const fwd = radial ? 0 : sp * 0.32;
    let cx = e.x + e.dirX * fwd, cz = e.z + e.dirZ * fwd;
    let hx = sp * (radial ? 0.38 : 0.45) + drift + e.width, hz = hx;
    if (e.type === EM.SWEEP && e.e3) {
      cx = (e.x + e.e3[0]) / 2; cz = (e.z + e.e3[1]) / 2;
      hx = Math.abs(e.e3[0] - e.x) / 2 + 1.2 + drift; hz = Math.abs(e.e3[1] - e.z) / 2 + 1.2 + drift;
    }
    const top = e.y + (sp * sp) / (2 * SPLASH.gravity) * 1.1 + 0.6;
    this.boxes.push({ min: new THREE.Vector3(cx - hx, -1, cz - hz), max: new THREE.Vector3(cx + hx, top, cz + hz), until: this.time + life + 1.5 });
  }

  /** union of the live emission boxes, or null if nothing is airborne */
  bounds(out: THREE.Box3): THREE.Box3 | null {
    this.boxes = this.boxes.filter((b) => b.until > this.time);
    if (!this.boxes.length) return null;
    out.makeEmpty();
    for (const b of this.boxes) { out.expandByPoint(b.min); out.expandByPoint(b.max); }
    return out;
  }

  update(dt: number) {
    this.time = this.ctx.clock.time;
    if (!this.active && this.queue.length === 0) return false;
    const batch = this.queue.splice(0, MAX_EM);
    batch.forEach((e, i) => {
      const o = i * 4;
      this.emUniform[o].set(e.start, e.count, e.type, Math.random());
      this.emUniform[o + 1].set(e.x, e.y, e.z, e.width);
      this.emUniform[o + 2].set(e.dirX, e.dirZ, e.speed, e.power);
      const e3 = e.e3 ?? [0, 0, 0, 0];
      this.emUniform[o + 3].set(e3[0], e3[1], e3[2], e3[3]);
    });
    const u = this.updateMat.uniforms;
    u.uEmCount.value = batch.length;
    u.uObsOn.value = this.time < this.agitatedUntil ? 1 : 0;
    u.uDt.value = dt;
    u.tPos.value = this.pos;
    u.tVel.value = this.vel;
    u.tAux.value = this.aux;
    const write = this.rt[1 - this.cur];
    this.fsq.render(this.ctx.renderer, write, this.updateMat);
    this.ctx.renderer.setRenderTarget(null);
    this.cur = 1 - this.cur;
    return true;
  }

  dispose() {
    this.rt.forEach((r) => r.dispose());
    this.updateMat.dispose();
    this.initMat.dispose();
    this.obsTex.dispose();
  }
}
