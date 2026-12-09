import * as THREE from 'three';
import { CAMERA, CANOPY, CURTAINS, STAGE, WATER_LEVEL, type CurtainSpec } from '../core/layout';
import { enhanceMaterial } from '../core/materialFx';
import { LAYER_WORLD, type Ctx, type KickEvent, type Module } from '../core/types';
import { buildShapes, footprintDistance } from './colliders';
import { buildHardware, hookPoint, HW, type RailEnd } from './hardware';
import { createVoile } from './material';
import { Refiner } from './refine';
import { ClothSim, type ClothParams } from './sim';
import { WindField, type WindParams } from './wind';

/**
 * CLOTH — sheer curtains hung on real hardware, simulated with XPBD and blown by the scene wind.
 * See sim.ts (dynamics), wind.ts (air field), colliders.ts (architecture), hardware.ts (rail/rings), material.ts.
 *
 * Tuning knobs live in TUNE below.
 */
export const TUNE = {
  wind: { gain: 1.8, minDraft: 1.4, gust: 1.0, turb: 0.7, channel: 0.75, maxMean: 3.2 } as WindParams,
  cloth: {
    density: 0.085,
    hemWeight: 0.16,
    cn: 0.16,
    ct: 0.06,
    cl: 0.08,
    stretchCompliance: 2e-8,
    compressCompliance: 0.1,
    hCompressCompliance: 1e-3,
    shearCompliance: 2e-6,
    bendCompliance: 0.06,
    headerBendCompliance: 0.004,
    damping: 0.25,
    margin: 0.035,
    waterDrag: 22,
    wetMass: 2.5,
    substeps: 5,
  } as ClothParams,
  /** air speed per (kick speed × power), m/s, at the kick point */
  kickGain: 2.6,
  kickRadius: 4.8,
  /** reduced-motion: scale on all air motion */
  calm: 0.35,
};

const STEP = 1 / 60;

interface Curtain {
  spec: CurtainSpec;
  sim: ClothSim;
  ref: Refiner;
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  posAttr: THREE.BufferAttribute;
  nrmAttr: THREE.BufferAttribute;
  wetAttr: THREE.BufferAttribute;
  wind: WindField;
  centre: THREE.Vector3;
  hemCols: number[];
}

export default function createCloth(): Module {
  let ctx: Ctx;
  const root = new THREE.Group();
  root.name = 'cloth';
  const curtains: Curtain[] = [];
  let built = false;
  let acc = 0;
  let simT = 0;
  let hwMat: THREE.MeshStandardMaterial;
  const pendingKicks: KickEvent[] = [];
  /** debug: what each rail end snapped to */
  const anchors: unknown[] = [];

  const raycaster = new THREE.Raycaster();
  raycaster.layers.set(LAYER_WORLD);

  /** world meshes of the set, excluding our own */
  const targets = () => {
    const list: THREE.Object3D[] = [];
    ctx.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || o === root) return;
      let p: THREE.Object3D | null = o;
      while (p) { if (p === root) return; p = p.parent; }
      if (!m.layers.test(raycaster.layers)) return;
      const geo = m.geometry as THREE.BufferGeometry;
      if (!geo?.attributes?.position) return;
      if (m.frustumCulled === false && (geo.boundingSphere?.radius ?? 0) > 200) return; // sky dome / sea plane
      list.push(o);
    });
    return list;
  };

  const v3 = (a: readonly number[]) => new THREE.Vector3(a[0], a[1], a[2]);

  /** cast from `from` toward `to`; snap onto the first real surface near `to` */
  function anchor(from: THREE.Vector3, to: THREE.Vector3, objs: THREE.Object3D[]): RailEnd {
    const d = new THREE.Vector3().subVectors(to, from);
    const len = d.length();
    d.normalize();
    raycaster.set(from, d);
    raycaster.near = len * 0.55;
    raycaster.far = len + 0.9;
    const hits = raycaster.intersectObjects(objs, false);
    const hit = hits.find((h) => h.face);
    anchors.push({ to: to.toArray().map((v) => +v.toFixed(2)), hit: hit ? { p: hit.point.toArray().map((v) => +v.toFixed(2)), obj: hit.object.name || hit.object.parent?.name || hit.object.type, d: +hit.distance.toFixed(2), len: +len.toFixed(2) } : null });
    if (hit) {
      const n = hit.face!.normal.clone().transformDirection(hit.object.matrixWorld);
      if (n.dot(d) > 0) n.negate();
      // keep the flange square to the wall but not tilted up/down by bevels
      n.y *= 0.3;
      n.normalize();
      return { p: hit.point.clone(), wallNormal: n, soffitY: null };
    }
    return { p: to.clone(), wallNormal: null, soffitY: soffitAbove(to, objs) };
  }

  function soffitAbove(p: THREE.Vector3, objs: THREE.Object3D[]): number | null {
    raycaster.set(p.clone().add(new THREE.Vector3(0, 0.05, 0)), new THREE.Vector3(0, 1, 0));
    raycaster.near = 0;
    raycaster.far = 8;
    const h = raycaster.intersectObjects(objs, false)[0];
    if (h) return h.point.y;
    // nothing built above yet: fall back to the canopy's underside if we are under it
    const r = Math.hypot(p.x, p.z);
    return r > CANOPY.innerR && r < CANOPY.outerR ? CANOPY.y0 : null;
  }

  function buildCurtain(spec: CurtainSpec, index: number, objs: THREE.Object3D[]) {
    const q = ctx.quality.tier;
    const detail = spec.detail ?? 1;
    const cpr = 2; // cloth columns per ring interval: hook, fold, hook — every horizontal link starts at rest
    const ringTarget = (q === 'low' ? 0.24 : q === 'mid' ? 0.16 : 0.135) / Math.min(1, detail);
    const dyTarget = (q === 'low' ? 0.16 : q === 'mid' ? 0.115 : 0.095) / Math.min(1, detail);

    const A0 = v3(spec.a), B0 = v3(spec.b);
    const mid = A0.clone().lerp(B0, 0.5);
    const ea = anchor(mid, A0, objs);
    const eb = anchor(mid, B0, objs);
    // keep the rail level: both ends at the spec height (snap only moves them along the rail)
    const A = ea.p, B = eb.p;
    A.y = A0.y; B.y = B0.y;
    const dir = new THREE.Vector3().subVectors(B, A);
    const L = dir.length();
    dir.normalize();
    const inset = (e: RailEnd) => (e.wallNormal ? HW.socketL + 0.06 : 0.08);
    const s0 = inset(ea), s1 = L - inset(eb);
    const nR = Math.max(4, Math.round((s1 - s0) / ringTarget) + 1);
    const ringStep = (s1 - s0) / (nR - 1);
    const rings = Array.from({ length: nR }, (_, k) => s0 + k * ringStep);
    const hangers: { s: number; topY: number }[] = [];
    for (let k = 1; k <= spec.hangers; k++) {
      // between two rings, near evenly spaced points
      const want = (L * k) / (spec.hangers + 1);
      const ri = Math.min(nR - 2, Math.max(0, Math.floor((want - s0) / ringStep)));
      const s = s0 + (ri + 0.5) * ringStep;
      const topY = soffitAbove(A.clone().addScaledVector(dir, s), objs);
      if (topY !== null) hangers.push({ s, topY });
    }

    // ---- hardware
    const hwGeo = buildHardware({ a: ea, b: eb, rings, hangers });
    const hw = new THREE.Mesh(hwGeo, hwMat);
    hw.castShadow = true;
    hw.receiveShadow = true;
    hw.name = `curtain-${spec.name}-hardware`;
    root.add(hw);

    // ---- cloth grid
    const cols = (nR - 1) * cpr + 1;
    const dx = (spec.gather * ringStep) / cpr;
    const top = hookPoint(A, dir, 0);
    const rows = Math.max(6, Math.round(spec.drop / dyTarget) + 1);
    const dy = spec.drop / (rows - 1);
    const side = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();
    // pleat depth: the fold column between two hooks sits out to one side (alternating), far enough that each
    // link is exactly dx long — the gathered width is fully taken up by the pleats
    const amp = Math.sqrt(Math.max(0, dx * dx - (ringStep / 2) ** 2));
    const pins: number[] = [];
    for (let k = 0; k < nR; k++) pins.push(k * cpr);
    const init = (c: number, r: number, out: number[]) => {
      const k = Math.floor(c / cpr);
      const f = (c - k * cpr) / cpr;
      const s = s0 + (c / cpr) * ringStep;
      const bow = (k % 2 ? -1 : 1) * amp * Math.sin(Math.PI * f);
      out[0] = A.x + dir.x * s + side.x * bow;
      out[1] = top.y - r * dy;
      out[2] = A.z + dir.z * s + side.z * bow;
    };
    // colliders that could matter for this curtain
    const reach = spec.drop + 1.5;
    const shapes = buildShapes().filter((sh) => {
      for (let t = 0; t <= 1; t += 0.25) {
        const p = A.clone().lerp(B, t);
        if (footprintDistance(sh, p.x, p.z) < reach) return true;
      }
      return false;
    });
    const params: ClothParams = { ...TUNE.cloth, substeps: q === 'low' ? 4 : TUNE.cloth.substeps };
    const sim = new ClothSim(cols, rows, dx, dy, init, pins, shapes, params);
    sim.waterLevel = ctx.water?.level ?? WATER_LEVEL;
    const water = ctx.water;
    if (water) sim.waterY = (x, z) => water.heightAt(x, z); // waves from kicks wet and drag the hem
    sim.flatR2 = STAGE.radius * STAGE.radius;
    // pins hang exactly under the rings
    const hp = new THREE.Vector3();
    for (let k = 0; k < nR; k++) {
      hookPoint(A, dir, rings[k], hp);
      sim.setPin(pins[k], hp.x, hp.y, hp.z);
    }

    sim.headerY = hp.y;
    // ---- render mesh: the sim grid refined ×2 (Catmull–Rom) except at q=low
    const ref = new Refiner(cols, rows, q === 'low' ? 1 : 2);
    const RC = ref.cols, RR = ref.rows;
    const geo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(ref.pos, 3).setUsage(THREE.DynamicDrawUsage);
    const nrmAttr = new THREE.BufferAttribute(ref.nrm, 3).setUsage(THREE.DynamicDrawUsage);
    const wetAttr = new THREE.BufferAttribute(ref.wet, 1).setUsage(THREE.DynamicDrawUsage);
    const uv = new Float32Array(ref.n * 2);
    for (let r = 0; r < RR; r++) for (let c = 0; c < RC; c++) { const i = r * RC + c; uv[i * 2] = c / (RC - 1); uv[i * 2 + 1] = r / (RR - 1); }
    const idx: number[] = [];
    for (let r = 0; r < RR - 1; r++)
      for (let c = 0; c < RC - 1; c++) {
        const a = r * RC + c, b = a + 1, d = a + RC, e = d + 1;
        // alternate the diagonal to avoid a directional bias in the shading
        if ((r + c) % 2) idx.push(a, d, b, b, d, e);
        else idx.push(a, d, e, a, e, b);
      }
    geo.setIndex(idx);
    geo.setAttribute('position', posAttr);
    geo.setAttribute('normal', nrmAttr);
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('aWet', wetAttr);
    const { mat, depth } = createVoile(ctx, dx * (cols - 1), spec.drop);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.customDepthMaterial = depth;
    mesh.castShadow = true;
    mesh.receiveShadow = false; // the voile shader does its own (lifted) sun-shadow lookup
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.name = `curtain-${spec.name}`;
    root.add(mesh);

    const wind = new WindField(index + 1, ctx.reducedMotion ? { ...TUNE.wind, gust: TUNE.wind.gust * 0.4, turb: TUNE.wind.turb * 0.4 } : TUNE.wind);
    // draft through the bay: along the rail's horizontal normal, toward the hero camera / open stage
    const cam = new THREE.Vector3().fromArray(CAMERA.hero.pos as unknown as number[]);
    const toCam = cam.sub(A.clone().lerp(B, 0.5));
    const dn = side.clone().setY(0).normalize();
    if (dn.dot(toCam) < 0) dn.negate();
    wind.draftX = dn.x; wind.draftZ = dn.z;
    const hemCols: number[] = [];
    for (let c = 0; c < cols; c += 2) hemCols.push((rows - 1) * cols + c);
    const cur: Curtain = { spec, sim, ref, mesh, geo, posAttr, nrmAttr, wetAttr, wind, centre: A.clone().lerp(B, 0.5), hemCols };
    curtains.push(cur);
    // settle: hang, then let the breeze take it, so frame 0 already looks lived-in
    for (let i = 0; i < 150; i++) frameStep(cur, STEP, i * STEP - 3);
    upload(cur);
  }

  const kickStrength = () => (ctx.reducedMotion ? TUNE.calm : 1) * TUNE.kickGain;

  function frameStep(c: Curtain, dt: number, t: number) {
    const sim = c.sim;
    const w = ctx.u.wind.value;
    c.wind.begin(w, t);
    sim.sampleWind(c.wind, (ctx.reducedMotion ? TUNE.calm : 1) * (c.spec.wind ?? 1));
    sim.updateWater(dt);
    const n = sim.params.substeps;
    const h = dt / n;
    for (let s = 0; s < n; s++) {
      sim.step(h);
      if (s === (n >> 1)) sim.computeNormals();
    }
    sim.computeNormals();
  }

  function upload(c: Curtain) {
    c.ref.run(c.sim.pos, c.sim.wet, c.sim.nrm);
    c.posAttr.needsUpdate = true;
    c.nrmAttr.needsUpdate = true;
    c.wetAttr.needsUpdate = true;
  }

  /** submerged hem stirs the water */
  function stirWater(c: Curtain) {
    const water = ctx.water;
    if (!water) return;
    const { pos, vel, submerged } = c.sim;
    for (const i of c.hemCols) {
      if (!submerged[i]) continue;
      const o = i * 3;
      const vx = vel[o], vz = vel[o + 2];
      const sp = Math.hypot(vx, vz);
      if (sp < 0.06) continue;
      water.addImpulse({ x: pos[o], z: pos[o + 2], radius: 0.2, dvx: vx * 0.15, dvz: vz * 0.15, foam: Math.min(0.05, sp * 0.02) });
    }
  }

  function build() {
    built = true;
    anchors.length = 0;
    ctx.scene.updateMatrixWorld(true);
    const objs = targets();
    hwMat = enhanceMaterial(
      new THREE.MeshStandardMaterial({ color: new THREE.Color(0.92, 0.79, 0.52), metalness: 0.5, roughness: 0.38 }),
      ctx,
      { wetness: false },
    );
    CURTAINS.forEach((spec, i) => {
      try {
        buildCurtain(spec, i, objs);
      } catch (err) {
        console.error(`[cloth] curtain "${spec.name}" failed`, err);
      }
    });
  }

  return {
    name: 'cloth',
    init(c: Ctx) {
      ctx = c;
      ctx.scene.add(root);
      ctx.bus.on('kick', (k) => pendingKicks.push(k));
      (window as any).__cloth = {
        curtains, TUNE, root, specs: CURTAINS,
        /** ms of CPU per simulated frame (all curtains) */
        bench(n = 120) {
          const t0 = performance.now();
          for (let i = 0; i < n; i++) { simT += STEP; for (const c of curtains) frameStep(c, STEP, simT); }
          return (performance.now() - t0) / n;
        },
        /** dispose and rebuild every curtain (after editing TUNE) */
        rebuild() {
          for (const c of [...root.children]) { root.remove(c); const m = c as THREE.Mesh; m.geometry?.dispose(); }
          curtains.length = 0;
          built = false;
          build();
        },
        anchors,
        rails: () => curtains.map((c) => ({ name: c.spec.name, cols: c.sim.cols, rows: c.sim.rows, centre: c.centre.toArray() })),
      };
    },
    update(dt: number) {
      if (!built) build();
      // metallic hardware needs the sky's radiance once the light module publishes it
      const env = ctx.u.envMap.value;
      if (hwMat && env && hwMat.envMap !== env) { hwMat.envMap = env; hwMat.needsUpdate = true; }
      for (const k of pendingKicks) {
        for (const c of curtains) {
          const d = Math.hypot(k.x - c.centre.x, k.z - c.centre.z);
          if (d > TUNE.kickRadius * 2.2) continue;
          c.wind.blasts.push({ x: k.x, y: 0.35, z: k.z, dx: k.dx, dz: k.dz, strength: k.speed * k.power * kickStrength(), t0: simT, radius: TUNE.kickRadius });
        }
      }
      pendingKicks.length = 0;
      acc = Math.min(acc + dt, STEP * 3);
      let steps = 0;
      while (acc >= STEP - 1e-6 && steps < 3) {
        acc -= STEP;
        simT += STEP;
        steps++;
        for (const c of curtains) frameStep(c, STEP, simT);
      }
      if (steps) for (const c of curtains) { upload(c); stirWater(c); }
    },
  };
}
