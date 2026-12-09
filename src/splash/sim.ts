import * as THREE from 'three';
import { FLOOR_GLSL, FULLSCREEN_VERT, NOISE_GLSL, WATER_GLSL } from '../core/glsl';
import { FullscreenPass } from '../core/pipeline';
import type { Ctx } from '../core/types';
import { SPLASH } from './config';
import { obstaclesGlsl } from './obstacles';

/** Particle kinds (vel.w = kind + radius·10). */
export const K_SHEET = 0;
export const K_DROP = 1;
export const K_MIST = 2;
export const K_FILM = 3;

/** Emitter types understood by the update shader. */
export const EM = { FAN_SHEET: 1, FAN_DROPS: 2, CROWN_SHEET: 3, CROWN_JET: 4, SPRAY: 5, SWEEP: 6, MIST: 7 } as const;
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
  /** rough live-particle estimate (sum of recent emissions not yet expired) */
  private recent: Array<{ n: number; until: number }> = [];
  /** conservative world-space boxes of recent emissions (for scissoring the screen-space passes) */
  private boxes: Array<{ min: THREE.Vector3; max: THREE.Vector3; until: number }> = [];
  private time = 0;

  constructor(private ctx: Ctx) {
    this.side = ctx.quality.particleSide;
    this.count = this.side * this.side;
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

    const k = SPLASH.kick, c = SPLASH.crown;
    this.updateMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      defines: { MAX_EM },
      uniforms: {
        tPos: { value: null }, tVel: { value: null }, tAux: { value: null },
        uDt: { value: 0 }, uTime: ctx.u.time, uSide: { value: this.side }, uCount: { value: this.count },
        uEm: { value: this.emUniform }, uEmCount: { value: 0 },
        uWind: ctx.u.wind,
        uWaterState: ctx.u.waterState, uWaterBounds: ctx.u.waterBounds,
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        layout(location = 0) out vec4 oPos; layout(location = 1) out vec4 oVel;
        layout(location = 2) out vec4 oAux; layout(location = 3) out vec4 oLand;
        uniform sampler2D tPos, tVel, tAux;
        uniform float uDt, uTime, uSide, uCount;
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

        void spawn(int e, float i, float n, out vec3 p, out vec3 v, out float kind, out float rad, out float brk, out float memb){
          vec4 E0 = uEm[e * 4], E1 = uEm[e * 4 + 1], E2 = uEm[e * 4 + 2], E3 = uEm[e * 4 + 3];
          gI = i; gSeed = E0.w;
          float type = E0.z;
          vec3 o = E1.xyz; float width = E1.w;
          vec2 d = normalize(E2.xy + 1e-5); vec2 l = vec2(-d.y, d.x);
          float speed = E2.z, power = E2.w;
          // low-discrepancy (R2) coordinates across the emitter: an even, coherent sheet rather than noise
          float u = fract(gSeed + i * 0.7548776662), w = fract(gSeed * 1.618 + i * 0.5698402910);
          kind = K_DROP; rad = 0.01; brk = 1.0; memb = 0.;
          p = o; v = vec3(0.);

          if (type < 1.5) { // FAN_SHEET — the thrown sheet of a kick
            float uL = u * 2. - 1.;
            float rim = smoothstep(0.72, 1.0, w);
            float fing = pow(max(0., sin((u * ${k.fingers.toFixed(1)} + gSeed * 3.) * PI)), 3.);
            // the sheet is a fan: narrow where it leaves the foot, wide at the rim; ragged side edges
            float side = smoothstep(0.7, 1.0, abs(uL));
            float spd = speed * (0.5 + 0.5 * pow(w, 0.75));          // tail slow, leading rim fast → it stretches
            spd *= 1. + rim * (0.06 + 0.24 * fing);                   // fingers shoot ahead of the rim
            spd *= 1. - 0.25 * uL * uL - 0.12 * side * vnoise(vec2(w * 9. + gSeed * 7., 3.));
            float phi = uL * ${k.spread.toFixed(3)} * (0.55 + 0.6 * w);
            float th = mix(${k.elevCentre.toFixed(3)}, ${k.elevEdge.toFixed(3)}, uL * uL) + 0.16 * (w - 0.6);
            // undulation: a smooth low-frequency perturbation of the velocity field → a curved, wavy membrane
            vec2 nq = vec2(u * 2.3 + gSeed * 11., w * 1.7 + gSeed * 5.);
            vec3 wav = vec3(vnoise(nq), vnoise(nq + 17.3), vnoise(nq + 41.7)) - .5;
            vec2 hd = rot2(d, phi + wav.x * 0.22);
            th += wav.y * 0.3;
            v = spd * (1. + wav.z * 0.18) * vec3(hd.x * cos(th), sin(th), hd.y * cos(th));
            v += (vec3(rnd(1.), rnd(2.), rnd(3.)) - .5) * spd * 0.006;
            p = vec3(o.x + d.x * (w * 0.45 - 0.2) + l.x * uL * width * 0.5, o.y + 0.03 + 0.1 * w, o.z + d.y * (w * 0.45 - 0.2) + l.y * uL * width * 0.5);
            p += (vec3(rnd(4.), rnd(5.), rnd(6.)) - .5) * 0.008;
            kind = K_SHEET;
            rad = ${k.sheetRadius.toFixed(4)} * (0.8 + 0.4 * rnd(7.)) * (1. + 0.3 * rim);
            // tearing: break-up time is a smooth noise over the sheet so holes open in patches, rim and sides first
            brk = 0.22 + 0.6 * vnoise(vec2(u * 7. + gSeed * 31., w * 6.)) + 0.3 * (1. - w) - 0.12 * rim - 0.15 * side;
            // membrane: neighbours in (u,w) drift apart at ~ speed·sqrt(velocity-space area / n)
            memb = speed * sqrt(0.45 / n);
          } else if (type < 2.5) { // FAN_DROPS — beads shed from the sheet's edges and underside, same flow field
            float uL = u * 2. - 1.;
            float edge = rnd(11.);
            uL = edge < 0.5 ? sign(uL) * mix(0.75, 1.15, abs(uL)) : uL;   // half of them along the side edges
            float spd = speed * (0.4 + 0.6 * pow(w, 0.75)) * (0.85 + 0.25 * rnd(1.));
            float phi = uL * ${k.spread.toFixed(3)} + (rnd(2.) - .5) * 0.12;
            float th = mix(${k.elevCentre.toFixed(3)}, ${k.elevEdge.toFixed(3)}, min(uL * uL, 1.)) + (rnd(3.) - .5) * 0.22 - 0.08;
            vec2 hd = rot2(d, phi);
            v = spd * vec3(hd.x * cos(th), sin(th), hd.y * cos(th));
            p = vec3(o.x + l.x * uL * width * 0.5, o.y + 0.05, o.z + l.y * uL * width * 0.5) + rndSphere(4.) * 0.06;
            rad = mix(0.006, 0.016, pow(rnd(8.), 2.));
            brk = 0.4 + rnd(9.);
          } else if (type < 3.5) { // CROWN_SHEET — the ring wall of a stomp
            float a = u * 2. * PI;
            vec2 rd = vec2(cos(a), sin(a));
            float rim = smoothstep(0.7, 1.0, w);
            float fing = pow(max(0., cos(a * ${c.fingers.toFixed(1)} + gSeed * 6.283)), 4.);
            float spd = speed * (0.35 + 0.65 * pow(w, 0.8)) * (1. + rim * (0.05 + 0.3 * fing));
            float th = mix(1.36, 1.14, w) + (rnd(1.) - .5) * 0.05;
            v = spd * vec3(rd.x * cos(th), sin(th), rd.y * cos(th));
            v += (vec3(rnd(2.), rnd(3.), rnd(4.)) - .5) * spd * 0.006;
            p = vec3(o.x + rd.x * width * (0.55 + 0.45 * w), o.y + 0.02 + 0.06 * w, o.z + rd.y * width * (0.55 + 0.45 * w));
            kind = K_SHEET;
            rad = ${c.sheetRadius.toFixed(4)} * (0.8 + 0.4 * rnd(5.)) * (1. + 0.35 * rim * fing);
            brk = 0.18 + 0.45 * vnoise(vec2(u * 18. + gSeed * 17., w * 5.)) + 0.25 * (1. - w);
            memb = speed * sqrt(1.0 / n);
          } else if (type < 4.5) { // CROWN_JET — the column that rises from the crater
            vec3 j = rndSphere(1.);
            v = vec3(j.x * 0.35, speed * (0.45 + 0.75 * pow(w, 1.4)), j.z * 0.35);
            p = o + vec3(j.x * 0.07, 0.02, j.z * 0.07);
            kind = K_SHEET;
            rad = 0.024 * (0.8 + 0.4 * rnd(5.));
            brk = 0.35 + 0.5 * rnd(6.);
            memb = speed * sqrt(0.08 / n);
          } else if (type < 5.5) { // SPRAY — a loose cone of droplets (E3.x elevation, E3.y half-angle)
            float el = E3.x, ha = E3.y;
            vec3 ax = vec3(d.x * cos(el), sin(el), d.y * cos(el));
            vec3 dir = normalize(ax + rndSphere(1.) * tan(ha) * 1.4);
            v = dir * speed * (0.3 + 0.8 * rnd(4.));
            p = o + rndSphere(5.) * width * 0.5 + vec3(0., 0.04, 0.);
            rad = mix(0.005, 0.016, pow(rnd(6.), 2.2));
            brk = 0.4 + rnd(7.);
            if (rnd(8.) < 0.28) { kind = K_MIST; rad = 0.0025 + 0.002 * rnd(9.); brk = 1.4 + 1.8 * rnd(10.); v *= 0.8; }
          } else if (type < 6.5) { // SWEEP — water flung off a hand dragged through the pool
            vec3 b = vec3(E3.x, o.y, E3.y);
            vec2 bv = E3.zw;
            p = mix(o, b, u) + vec3(l.x, 0., l.y) * (rnd(1.) - .5) * width * 0.6 + vec3(0., 0.03, 0.);
            float lift = (0.5 + 1.9 * pow(rnd(2.), 0.7)) * power;
            v = vec3(bv.x, 0., bv.y) * (0.35 + 0.6 * rnd(3.)) + vec3(0., lift, 0.) + rndSphere(4.) * 0.5 * power;
            rad = mix(0.006, 0.016, pow(rnd(5.), 2.));
            brk = 0.5 + rnd(6.);
            if (rnd(7.) < 0.2) { kind = K_MIST; rad = 0.0025; brk = 1.2 + 1.5 * rnd(8.); }
          } else { // MIST — fine droplets that hang: E3.x = 0 cloud, 1 along a kick's fan, 2 around a crown
            vec3 s = rndSphere(1.);
            kind = K_MIST;
            rad = 0.002 + 0.0025 * rnd(5.);
            brk = 1.4 + 2.2 * rnd(6.);
            float mode = E3.x;
            if (mode > 1.5) {
              float a = u * 2. * PI; vec2 rd = vec2(cos(a), sin(a));
              float th = 1.0 + 0.4 * rnd(2.);
              float spd = speed * (0.25 + 0.8 * rnd(3.));
              v = spd * vec3(rd.x * cos(th), sin(th), rd.y * cos(th)) + s * 0.6;
              p = o + vec3(rd.x, 0., rd.y) * width * (0.6 + 0.6 * rnd(4.)) + vec3(0., 0.05, 0.);
            } else if (mode > 0.5) {
              float uL = u * 2. - 1.;
              float phi = uL * ${k.spread.toFixed(3)} * 1.15;
              float th = mix(${k.elevCentre.toFixed(3)}, ${k.elevEdge.toFixed(3)}, uL * uL) + (rnd(2.) - .5) * 0.4;
              vec2 hd = rot2(d, phi);
              float spd = speed * (0.15 + 0.85 * pow(rnd(3.), 0.8));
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
            if (e >= uEmCount) break;
            vec4 E0 = uEm[e * 4];
            float local = idx - E0.x;
            if (local < 0.) local += uCount;
            if (local < E0.y) {
              vec3 p, v; float kind, rad, brk, memb;
              spawn(e, local, E0.y, p, v, kind, rad, brk, memb);
              oPos = vec4(p, 0.); oVel = vec4(v, pPack(kind, rad)); oAux = vec4(brk, memb, E0.w, 0.); oLand = vec4(0.);
              return;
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
          if (kind == K_SHEET && age > A.x) {
            kind = K_DROP;
            float r = rnd(21.);
            v += rndSphere(22.) * (0.08 + 0.3 * r);
            if (r < 0.1) { kind = K_MIST; rad = 0.0028; A.x = age + 1.2 + 1.6 * rnd(23.); }
            else { rad *= mix(0.42, 0.72, rnd(24.)); A.x = age + 0.5 + rnd(25.); }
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
            float k = ${SPLASH.dragK.toFixed(5)} / max(rad, 0.0015) * (kind == K_MIST ? 0.9 : 1.0);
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
            float vol = rad * rad * rad;
            float imp = -v.y;
            float spd = length(v);
            L = vec4(kind == K_MIST ? vol * 0.1 : vol, v.x, v.z, imp);
            if (kind != K_MIST && kind != K_FILM && spd > ${SPLASH.landing.secondarySpeed.toFixed(2)} && rad > 0.005
                && h < ${SPLASH.landing.secondaryChance.toFixed(2)} * clamp((spd - 2.) / 5., 0., 1.)) {
              // bounce up as a smaller droplet: a corona of secondary spray around the impact
              vec3 s = rndSphere(30.);
              v = vec3(v.x * 0.3 + s.x * imp * 0.35, imp * (0.25 + 0.35 * h2), v.z * 0.3 + s.z * imp * 0.35);
              rad *= 0.5; kind = K_DROP;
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
  get active() { return this.time <= this.activeUntil; }

  get liveEstimate() {
    let n = 0;
    for (const r of this.recent) if (r.until > this.time) n += r.n;
    return Math.min(n, this.count);
  }

  /** queue an emission; particles are allocated from the ring immediately and spawned on the next update */
  emit(e: Emitter, life = 3.5) {
    const n = Math.min(Math.floor(e.count), this.count);
    if (n <= 0) return;
    const start = this.cursor;
    this.cursor = (this.cursor + n) % this.count;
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
  }
}
