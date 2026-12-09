import * as THREE from 'three';
import { FLOOR_GLSL, FULLSCREEN_VERT } from '../core/glsl';
import { DEG, SIM_DOMAIN, WATER_LEVEL, obstacles } from '../core/layout';
import { FullscreenPass } from '../core/pipeline';
import type { Ctx, Impulse, Stroke } from '../core/types';
import { RIPPLE, SIM } from './params';
import {
  BED_FRAG, CAUSTIC_FRAG, EXPORT_FRAG, HEIGHT_FRAG, IMPULSE_FRAG, IMPULSE_VERT, READ_FRAG, RIPPLE_FRAG, VELOCITY_FRAG,
} from './simShaders';

const G = 9.81;
const MAX_STROKES = 8;
const MAX_IMPULSES = 128;
const READ_RES = 128;

type RT = THREE.WebGLRenderTarget;

function target(n: number, type: THREE.TextureDataType, filter: THREE.MagnificationTextureFilter) {
  const rt = new THREE.WebGLRenderTarget(n, n, {
    type, format: THREE.RGBAFormat, minFilter: filter, magFilter: filter,
    depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
  });
  rt.texture.colorSpace = THREE.NoColorSpace;
  return rt;
}

function mat(frag: string, uniforms: Record<string, THREE.IUniform>, extra: Partial<THREE.ShaderMaterialParameters> = {}) {
  return new THREE.ShaderMaterial({
    uniforms, vertexShader: FULLSCREEN_VERT, fragmentShader: frag,
    depthTest: false, depthWrite: false, toneMapped: false, ...extra,
  });
}

export class WaterSim {
  readonly N: number;
  readonly dx: number;
  readonly g = G * SIM.gScale;
  readonly precision: string;
  private dtFixed: number;
  private acc = 0;
  private ripDt: number;
  private ripAcc = 0;
  private time = 0;

  private state: [RT, RT];
  private rip: [RT, RT];
  readonly bed: RT;
  private force: RT;
  readonly exported: RT;
  readonly caustics: RT;
  private readRT: RT;

  private fsq = new FullscreenPass();
  private velMat: THREE.ShaderMaterial;
  private hMat: THREE.ShaderMaterial;
  private ripMat: THREE.ShaderMaterial;
  private expMat: THREE.ShaderMaterial;
  private causMat: THREE.ShaderMaterial;
  private readMat: THREE.ShaderMaterial;
  private initMat: THREE.ShaderMaterial;

  private strokes: Stroke[] = [];
  private impulses: Impulse[] = [];
  private impulseMesh: THREE.Mesh;
  private impulseGeo: THREE.InstancedBufferGeometry;
  private impA: THREE.InstancedBufferAttribute;
  private impB: THREE.InstancedBufferAttribute;
  private impScene = new THREE.Scene();
  private splatCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  readonly splats = new THREE.Scene();

  private strokeA = Array.from({ length: MAX_STROKES }, () => new THREE.Vector4());
  private strokeB = Array.from({ length: MAX_STROKES }, () => new THREE.Vector4());
  private strokeU: Record<string, THREE.IUniform>;
  readonly swellU: THREE.Vector4[];
  readonly swellC: number;

  // CPU mirror for heightAt()
  private readBuf = new Uint8Array(READ_RES * READ_RES * 4);
  readonly cpuEta = new Float32Array(READ_RES * READ_RES);
  private reading = false;
  private frame = 0;
  hasCpu = false;

  /** number of sub-steps run during the last update (for diagnostics) */
  lastSteps = 0;

  constructor(private ctx: Ctx) {
    const { renderer } = ctx;
    const ext = renderer.extensions;
    // Half-float state everywhere (η-encoded, see simShaders.ts): renderable + filterable on every WebGL2
    // device once EXT_color_buffer_float or EXT_color_buffer_half_float is present (main.ts requires one).
    const simType = THREE.HalfFloatType;
    this.precision = ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float') ? 'half' : 'half (unverified)';
    this.N = ctx.quality.simRes;
    this.dx = SIM_DOMAIN.size / this.N;

    // wave speed over the resting pool; piled-up water is handled by the flux-depth cap (uHCap), not by margin here
    const cMax = Math.sqrt(this.g * (WATER_LEVEL + 0.85 + SIM.depthBoost));
    this.dtFixed = Math.min(1 / 90, (SIM.cfl * this.dx) / cMax);
    const dx2 = this.dx * this.dx;
    // symplectic Euler is stable for ω·Δt < 2, but near that limit the grid-scale modes get aliased frequencies and
    // near-zero damping (standing chequerboard lines); stay well inside it
    this.ripDt = Math.min(1 / 60, Math.sqrt(2.0 / ((8 * RIPPLE.c * RIPPLE.c) / dx2 + (64 * RIPPLE.beta) / (dx2 * dx2))), (0.2 * dx2) / Math.max(RIPPLE.visc, 1e-6));

    const N = this.N;
    this.state = [target(N, simType, THREE.LinearFilter), target(N, simType, THREE.LinearFilter)];
    this.rip = [target(N, simType, THREE.NearestFilter), target(N, simType, THREE.NearestFilter)];
    this.bed = target(N, THREE.HalfFloatType, THREE.LinearFilter);
    this.force = target(N, THREE.HalfFloatType, THREE.NearestFilter);
    this.exported = target(N, THREE.HalfFloatType, THREE.LinearFilter);
    this.caustics = target(Math.max(128, N >> 1), THREE.HalfFloatType, THREE.LinearFilter);
    this.readRT = target(READ_RES, THREE.UnsignedByteType, THREE.NearestFilter);

    const domain = new THREE.Vector4(SIM_DOMAIN.minX, SIM_DOMAIN.minZ, SIM_DOMAIN.size, 0);
    const nU = { value: new THREE.Vector2(N, N) };
    const common = () => ({
      tState: { value: null as THREE.Texture | null },
      tBed: { value: this.bed.texture },
      uN: nU,
      uDx: { value: this.dx },
      uDt: { value: this.dtFixed },
      uG: { value: this.g },
      uRest: { value: WATER_LEVEL },
      uTime: { value: 0 },
      uDomain: { value: domain },
      uSwell: { value: this.swellU },
      uSwellC: { value: 0 },
      uSwellH: { value: 1 },
    });

    // swell components (long waves on the deep carrier depth, consistent with the solver's linear dispersion)
    const carrier = WATER_LEVEL + 0.85 + SIM.depthBoost;
    const swellC = Math.sqrt(this.g * carrier);
    this.swellC = swellC;
    this.swellU = SIM.swell.map((s) => {
      const a = (180 + s.dir) * DEG; // travelling toward -Z (from the open sea in front, toward the stage)
      return new THREE.Vector4(Math.sin(a), Math.cos(a), (2 * Math.PI) / s.len, ctx.reducedMotion ? s.amp * 0.5 : s.amp);
    });

    this.strokeU = {
      uStrokeA: { value: this.strokeA },
      uStrokeB: { value: this.strokeB },
      uStrokeN: { value: 0 },
      uStrokeT: { value: new THREE.Vector2(0, 1) },
      uBowGain: { value: SIM.bowGain },
    };

    const withSwell = (u: Record<string, THREE.IUniform>) => {
      u.uSwell.value = this.swellU;
      u.uSwellC.value = swellC;
      u.uSwellH.value = carrier;
      return u;
    };

    this.velMat = mat(VELOCITY_FRAG, withSwell({
      ...common(), ...this.strokeU,
      tForce: { value: this.force.texture }, uForceScale: { value: 0 },
      uFricLin: { value: SIM.fricLin }, uFricQuad: { value: SIM.fricQuad }, uVMax: { value: SIM.vMax }, uDryEps: { value: SIM.dryEps },
      uBodyRate: { value: SIM.bodyRate }, uBodyGain: { value: SIM.bodyGain }, uBodyPush: { value: SIM.bodyPush }, uFoamStroke: { value: SIM.foamStroke }, uBodyDig: { value: SIM.bodyDig }, uBoostV: { value: SIM.depthBoost },
      uSpongeRate: { value: SIM.spongeRate },
    }));
    this.hMat = mat(HEIGHT_FRAG, withSwell({
      ...common(),
      uBoost: { value: SIM.depthBoost }, uHCap: { value: Math.pow((0.55 * this.dx) / this.dtFixed, 2) / this.g }, uHyper: { value: SIM.hyper }, uDryEps: { value: SIM.dryEps }, uSmooth: { value: SIM.smooth }, uSpongeRate: { value: SIM.spongeRate },
      uFoamDecay: { value: SIM.foamDecay }, uFoamSteep: { value: SIM.foamSteep }, uFoamSteepT: { value: SIM.foamSteepT },
      uFoamConv: { value: SIM.foamConv }, uFoamConvT: { value: SIM.foamConvT }, uFoamSpeed: { value: SIM.foamSpeed }, uFoamSpeedT: { value: SIM.foamSpeedT },
    }));
    this.ripMat = mat(RIPPLE_FRAG, withSwell({
      ...common(), ...this.strokeU,
      tRip: { value: null }, tForce: { value: this.force.texture }, uForceScale: { value: 0 }, uShare: { value: RIPPLE.forceShare },
      uC2: { value: RIPPLE.c * RIPPLE.c }, uBeta: { value: RIPPLE.beta }, uDamp: { value: RIPPLE.damp }, uVisc: { value: RIPPLE.visc },
      uDryEps: { value: SIM.dryEps }, uThinDamp: { value: RIPPLE.thinDamp }, uRimGain: { value: RIPPLE.rimGain }, uMaxEta: { value: RIPPLE.maxEta },
      uWind: { value: new THREE.Vector2() }, uWindForce: { value: ctx.reducedMotion ? RIPPLE.wind * 0.4 : RIPPLE.wind }, uShelter: { value: RIPPLE.shelter }, uChurn: { value: RIPPLE.churn },
    }));
    // the ripple pass needs its own stroke-T / dt; share arrays but not the vec2
    this.ripMat.uniforms.uStrokeT = { value: new THREE.Vector2(0, 1) };
    this.expMat = mat(EXPORT_FRAG, withSwell({ ...common(), tRip: { value: null }, uDryEps: { value: SIM.dryEps } }));
    this.causMat = mat(CAUSTIC_FRAG, {
      tWater: { value: this.exported.texture }, uN: nU, uDomain: { value: domain }, uDx: { value: this.dx },
      uTime: { value: 0 }, uGain: { value: 1 }, uRest: { value: WATER_LEVEL }, uWind: { value: new THREE.Vector2() },
    });
    this.readMat = mat(READ_FRAG, { tWater: { value: this.exported.texture } });
    this.initMat = mat(/* glsl */ `
      precision highp float;
      uniform float uRest; uniform vec4 uDomain; varying vec2 vUv;
      ${FLOOR_GLSL}
      void main(){ float b = floorHeight(uDomain.xy + vUv * uDomain.z); gl_FragColor = vec4(max(b - uRest, 0.0), 0.0, 0.0, 0.0); }`,
      { uRest: { value: WATER_LEVEL }, uDomain: { value: domain } });

    // impulses → forcing buffer
    this.impulseGeo = new THREE.InstancedBufferGeometry();
    this.impulseGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    this.impulseGeo.setIndex([0, 1, 2, 0, 2, 3]);
    this.impA = new THREE.InstancedBufferAttribute(new Float32Array(MAX_IMPULSES * 4), 4);
    this.impB = new THREE.InstancedBufferAttribute(new Float32Array(MAX_IMPULSES * 4), 4);
    this.impA.setUsage(THREE.DynamicDrawUsage);
    this.impB.setUsage(THREE.DynamicDrawUsage);
    this.impulseGeo.setAttribute('iA', this.impA);
    this.impulseGeo.setAttribute('iB', this.impB);
    this.impulseGeo.instanceCount = 0;
    this.impulseMesh = new THREE.Mesh(this.impulseGeo, new THREE.ShaderMaterial({
      uniforms: { uBounds: ctx.u.waterBounds },
      vertexShader: IMPULSE_VERT, fragmentShader: IMPULSE_FRAG,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
      depthTest: false, depthWrite: false, toneMapped: false,
    }));
    this.impulseMesh.frustumCulled = false;
    this.impScene.add(this.impulseMesh);
    this.splatCam.layers.enableAll();

    this.buildBed();
    this.reset();
  }

  private pass(m: THREE.ShaderMaterial, out: RT) {
    this.fsq.render(this.ctx.renderer, out, m);
  }

  private buildBed() {
    const obs = obstacles();
    const A: THREE.Vector4[] = [], B: THREE.Vector4[] = [];
    for (const o of obs.slice(0, 24)) {
      if (o.kind === 'circle') { A.push(new THREE.Vector4(0, o.x, o.z, o.r)); B.push(new THREE.Vector4()); }
      else if (o.kind === 'box') { A.push(new THREE.Vector4(1, o.x, o.z, o.hx)); B.push(new THREE.Vector4(o.hz, o.rot, 0, 0)); }
      else { A.push(new THREE.Vector4(2, o.r0, o.r1, o.a0)); B.push(new THREE.Vector4(o.a1, 0, 0, 0)); }
    }
    while (A.length < 24) { A.push(new THREE.Vector4(0, 1e4, 1e4, 0)); B.push(new THREE.Vector4()); }
    const m = mat(BED_FRAG, {
      uObsA: { value: A }, uObsB: { value: B }, uObsN: { value: Math.min(obs.length, 24) },
      uN: { value: new THREE.Vector2(this.N, this.N) },
      uDomain: { value: new THREE.Vector4(SIM_DOMAIN.minX, SIM_DOMAIN.minZ, SIM_DOMAIN.size, 0) },
      uSponge: { value: SIM.spongeWidth },
    });
    const r = this.ctx.renderer;
    const prev = r.getRenderTarget();
    this.pass(m, this.bed);
    r.setRenderTarget(prev);
    m.dispose();
  }

  reset() {
    const r = this.ctx.renderer;
    const prev = r.getRenderTarget();
    const clear = r.getClearColor(new THREE.Color());
    const alpha = r.getClearAlpha();
    this.pass(this.initMat, this.state[0]);
    r.setClearColor(0x000000, 0);
    for (const t of [this.rip[0], this.rip[1], this.force]) { r.setRenderTarget(t); r.clear(true, false, false); }
    r.setClearColor(clear, alpha);
    r.setRenderTarget(prev);
    this.acc = 0;
  }

  addStroke(s: Stroke) {
    if (![s.ax, s.az, s.bx, s.bz, s.radius, s.vx, s.vz, s.power].every(Number.isFinite)) return;
    this.strokes.push({ ...s, power: Math.min(Math.max(s.power, 0), 1.5), radius: Math.min(Math.max(s.radius, 0.05), 3) });
  }

  addImpulse(i: Impulse) {
    if (![i.x, i.z, i.radius].every(Number.isFinite)) return;
    if (this.impulses.length >= MAX_IMPULSES) {
      // full: keep the strongest (a kick must never be evicted by a curtain hem's many small stirs)
      const score = (q: Impulse) => q.radius * q.radius * (Math.abs(q.dh ?? 0) * 20 + Math.abs(q.dvx ?? 0) + Math.abs(q.dvz ?? 0) + Math.abs(q.radial ?? 0) + (q.foam ?? 0));
      let k = 0, min = Infinity;
      for (let j = 0; j < this.impulses.length; j++) { const v = score(this.impulses[j]); if (v < min) { min = v; k = j; } }
      if (score(i) <= min) return;
      this.impulses[k] = i;
      return;
    }
    this.impulses.push(i);
  }

  heightAt(x: number, z: number): number {
    if (!this.hasCpu) return WATER_LEVEL;
    const fx = ((x - SIM_DOMAIN.minX) / SIM_DOMAIN.size) * READ_RES - 0.5;
    const fz = ((z - SIM_DOMAIN.minZ) / SIM_DOMAIN.size) * READ_RES - 0.5;
    if (!(fx > -0.5 && fz > -0.5 && fx < READ_RES - 0.5 && fz < READ_RES - 0.5)) return WATER_LEVEL;
    const i0 = Math.max(0, Math.min(READ_RES - 1, Math.floor(fx))), j0 = Math.max(0, Math.min(READ_RES - 1, Math.floor(fz)));
    const i1 = Math.min(READ_RES - 1, i0 + 1), j1 = Math.min(READ_RES - 1, j0 + 1);
    const tx = Math.min(1, Math.max(0, fx - i0)), tz = Math.min(1, Math.max(0, fz - j0));
    const e = this.cpuEta;
    const a = e[j0 * READ_RES + i0] * (1 - tx) + e[j0 * READ_RES + i1] * tx;
    const b = e[j1 * READ_RES + i0] * (1 - tx) + e[j1 * READ_RES + i1] * tx;
    return WATER_LEVEL + a * (1 - tz) + b * tz;
  }

  /** debug: skip the solver entirely */
  frozen = false;

  update(dt: number) {
    if (this.frozen) return;
    const { renderer: r, u } = this.ctx;
    const prevTarget = r.getRenderTarget();
    const prevAuto = r.autoClear;
    r.autoClear = false;
    this.time += dt;

    // ---- forcing buffer: impulses + external splats, once per frame
    const hasSplats = this.splats.children.length > 0;
    const hasImp = this.impulses.length > 0;
    const forced = hasSplats || hasImp;
    if (forced) {
      const clear = r.getClearColor(new THREE.Color());
      const alpha = r.getClearAlpha();
      r.setRenderTarget(this.force);
      r.setClearColor(0x000000, 0);
      r.clear(true, false, false);
      r.setClearColor(clear, alpha);
      if (hasImp) {
        const n = this.impulses.length;
        for (let k = 0; k < n; k++) {
          const i = this.impulses[k];
          this.impA.setXYZW(k, i.x, i.z, Math.max(0.05, i.radius), i.dh ?? 0);
          this.impB.setXYZW(k, i.dvx ?? 0, i.dvz ?? 0, i.radial ?? 0, i.foam ?? 0);
        }
        this.impA.needsUpdate = this.impB.needsUpdate = true;
        this.impulseGeo.instanceCount = n;
        r.render(this.impScene, this.splatCam);
        this.impulses.length = 0;
      }
      if (hasSplats) r.render(this.splats, this.splatCam);
    }

    // ---- strokes for this frame (strongest first)
    const strokes = this.strokes.splice(0).sort((a, b) => b.power * Math.hypot(b.vx, b.vz) - a.power * Math.hypot(a.vx, a.vz)).slice(0, MAX_STROKES);
    for (let k = 0; k < MAX_STROKES; k++) {
      const s = strokes[k];
      if (s) {
        this.strokeA[k].set(s.ax, s.az, s.bx, s.bz);
        this.strokeB[k].set(s.radius * SIM.bodyRadiusScale, s.vx, s.vz, s.power);
      }
    }

    // ---- fixed sub-steps
    this.acc = Math.min(this.acc + dt, this.dtFixed * SIM.maxSubSteps);
    let steps = Math.floor(this.acc / this.dtFixed);
    if (strokes.length && steps === 0) steps = 1; // never drop a body's motion
    this.acc = Math.max(0, this.acc - steps * this.dtFixed);
    this.lastSteps = steps;
    const vm = this.velMat.uniforms, hm = this.hMat.uniforms;
    vm.uForceScale.value = forced && steps > 0 ? 1 / steps : 0;
    vm.uStrokeN.value = strokes.length;
    for (let k = 0; k < steps; k++) {
      const t = this.time - dt + ((k + 1) / steps) * dt;
      vm.uTime.value = hm.uTime.value = t;
      (vm.uStrokeT.value as THREE.Vector2).set(k / steps, (k + 1) / steps);
      vm.tState.value = this.state[0].texture;
      this.pass(this.velMat, this.state[1]);
      hm.tState.value = this.state[1].texture;
      this.pass(this.hMat, this.state[0]);
    }

    // ---- ripple layer (own stable step)
    const rm = this.ripMat.uniforms;
    this.ripAcc = Math.min(this.ripAcc + dt, this.ripDt * 6);
    let rsteps = Math.floor(this.ripAcc / this.ripDt);
    if ((strokes.length || forced) && rsteps === 0) rsteps = 1;
    this.ripAcc = Math.max(0, this.ripAcc - rsteps * this.ripDt);
    rm.uDt.value = this.ripDt;
    rm.uForceScale.value = forced && rsteps > 0 ? 1 / rsteps : 0;
    rm.uStrokeN.value = strokes.length;
    rm.tState.value = this.state[0].texture;
    (rm.uWind.value as THREE.Vector2).set(u.wind.value.x, u.wind.value.z);
    for (let k = 0; k < rsteps; k++) {
      rm.uTime.value = this.time - dt + ((k + 1) / rsteps) * dt;
      (rm.uStrokeT.value as THREE.Vector2).set(k / rsteps, (k + 1) / rsteps);
      rm.tRip.value = this.rip[0].texture;
      this.pass(this.ripMat, this.rip[1]);
      this.rip.reverse();
    }

    // ---- export + caustics
    const em = this.expMat.uniforms;
    em.tState.value = this.state[0].texture;
    em.tRip.value = this.rip[0].texture;
    this.pass(this.expMat, this.exported);
    const cm = this.causMat.uniforms;
    cm.uTime.value = this.time;
    (cm.uWind.value as THREE.Vector2).set(u.wind.value.x, u.wind.value.z);
    this.pass(this.causMat, this.caustics);

    // ---- CPU mirror (async, every few frames)
    if (++this.frame % 4 === 0 && !this.reading) {
      this.pass(this.readMat, this.readRT);
      this.reading = true;
      r.readRenderTargetPixelsAsync(this.readRT, 0, 0, READ_RES, READ_RES, this.readBuf)
        .then(() => {
          const b = this.readBuf;
          for (let k = 0; k < READ_RES * READ_RES; k++) this.cpuEta[k] = ((b[k * 4] * 256 + b[k * 4 + 1]) / 65535) * 2 - 1;
          this.hasCpu = true;
        })
        .catch(() => {})
        .finally(() => { this.reading = false; });
    }

    r.autoClear = prevAuto;
    r.setRenderTarget(prevTarget);
  }

  dispose() {
    for (const t of [...this.state, ...this.rip, this.bed, this.force, this.exported, this.caustics, this.readRT]) t.dispose();
    for (const m of [this.velMat, this.hMat, this.ripMat, this.expMat, this.causMat, this.readMat, this.initMat]) m.dispose();
  }
}
