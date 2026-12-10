import * as THREE from 'three';
import { SIM_DOMAIN } from '../core/layout';
import { sunShadowUniforms } from '../core/shadow';
import { LAYER_WATER, type Ctx } from '../core/types';
import { SURFACE } from './params';
import type { Reflection } from './reflection';
import type { WaterSim } from './sim';
import { SURFACE_FRAG, SURFACE_VERT } from './surfaceShaders';

/**
 * One seamless mesh: a regular grid over the simulated patch, then concentric square rings that share the
 * patch's boundary vertices and grow geometrically out to the horizon. Displacement is one function in the
 * vertex shader (sim η inside, the same swell outside), so there is no crack and no visible seam.
 */
function buildGeometry(G: number, maxR: number, growth: number) {
  const { minX, minZ, size } = SIM_DOMAIN;
  const cx = minX + size / 2, cz = minZ + size / 2;
  const pos: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) pos.push(minX + (size * i) / G, 0, minZ + (size * j) / G);
  const id = (i: number, j: number) => j * (G + 1) + i;
  for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
    const a = id(i, j), b = id(i + 1, j), c = id(i + 1, j + 1), d = id(i, j + 1);
    idx.push(a, d, b, b, d, c);
  }
  // boundary loop (counter-clockwise seen from above)
  const loop: number[] = [];
  for (let i = 0; i < G; i++) loop.push(id(i, 0));
  for (let j = 0; j < G; j++) loop.push(id(G, j));
  for (let i = G; i > 0; i--) loop.push(id(i, G));
  for (let j = G; j > 0; j--) loop.push(id(0, j));
  const L = loop.length;
  let prev = loop.slice();
  let scale = 1;
  let step = growth;
  while (scale * (size / 2) < maxR) {
    scale *= step;
    step = Math.min(step * 1.004, 1.12);
    const ring: number[] = [];
    for (let k = 0; k < L; k++) {
      const v = loop[k];
      const x = pos[v * 3], z = pos[v * 3 + 2];
      ring.push(pos.length / 3);
      pos.push(cx + (x - cx) * scale, 0, cz + (z - cz) * scale);
    }
    for (let k = 0; k < L; k++) {
      const a = prev[k], b = prev[(k + 1) % L], c = ring[(k + 1) % L], d = ring[k];
      idx.push(a, b, d, b, c, d);
    }
    prev = ring;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, 0, cz), maxR * 1.5);
  return g;
}

export class Surface {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;

  constructor(ctx: Ctx, sim: WaterSim, refl: Reflection, swell: { u: THREE.Vector4[]; c: number }) {
    const G = ctx.quality.tier === 'high' ? 384 : ctx.quality.tier === 'mid' ? 256 : 160;
    const geo = buildGeometry(G, 820, 1.035);
    const u = ctx.u;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uWaterState: u.waterState,
        uWaterBounds: u.waterBounds,
        uTime: u.time,
        uWind: u.wind,
        uSwell: { value: swell.u },
        uSwellC: { value: swell.c },
        uDispGain: { value: SURFACE.dispGain },
        uMaxSlope: { value: SURFACE.maxDispSlope },
        uMeshDx: { value: SIM_DOMAIN.size / G },
        tRefl: { value: refl.rt.texture },
        uReflMatrix: { value: refl.textureMatrix },
        uSceneColor: u.sceneColor,
        uSceneDepth: u.sceneDepth,
        tCaustics: u.waterCaustics,
        tBed: { value: sim.bed.texture },
        uProjInverse: u.projInverse,
        uViewInverse: u.viewInverse,
        uViewMatrix: u.viewMatrix,
        uCamPos: u.cameraPos,
        uRes: u.resolution,
        uSunDir: u.sunDir,
        uSunColor: u.sunColor,
        uSkyZenith: u.skyZenith,
        uSkyHorizon: u.skyHorizon,
        uAmbSky: u.ambientSky,
        uFogColor: u.fogColor,
        uFogDensity: u.fogDensity,
        uWaterTint: u.waterTint,
        uWaterDeep: u.waterDeep,
        uSimN: { value: sim.N },
        uDx: { value: sim.dx },
        uNormalGain: { value: SURFACE.normalGain },
        uReflDist: { value: SURFACE.reflDist },
        uF0Shallow: { value: SURFACE.f0Shallow },
        uF0Deep: { value: SURFACE.f0Deep },
        uFresMaxShallow: { value: SURFACE.fresMaxShallow },
        uChop: { value: SURFACE.chop },
        uFilmNormal: { value: SURFACE.filmNormal },
        uFresPowDeep: { value: SURFACE.fresPowDeep },
        uPoolAbsorb: { value: SURFACE.poolAbsorb },
        uFresMaxDeep: { value: SURFACE.fresMaxDeep },
        uFresAct: { value: SURFACE.fresAct },
        uFilmLook: { value: SURFACE.filmLook },
        uFilmTint: { value: SURFACE.filmTint },
        uPoolTint: { value: SURFACE.poolTint },
        uPoolReflTint: { value: SURFACE.poolReflTint },
        uPace: { value: ctx.reducedMotion ? SURFACE.pace * 0.6 : SURFACE.pace },
        uFresPow: { value: SURFACE.fresPow },
        uCrest: { value: SURFACE.crest },
        uPoolSat: { value: SURFACE.poolSat },
        uPoolGain: { value: SURFACE.poolGain },
        uLipFoam: { value: SURFACE.lipFoam },
        uDeepFrom: { value: SURFACE.deepFrom },
        uDeepTo: { value: SURFACE.deepTo },
        uCausticSim: { value: SURFACE.causticSim },
        uCausticScale: { value: SURFACE.causticScale },
        uFoamScale: { value: SURFACE.foamScale },
        uBreath: { value: ctx.reducedMotion ? SURFACE.breath * 0.6 : SURFACE.breath },
        uReflGain: { value: SURFACE.reflGain },
        uAbsorb: { value: SURFACE.absorb },
        uAbsorbBase: { value: SURFACE.absorbBase },
        uRefract: { value: SURFACE.refractStrength },
        uCaustic: { value: SURFACE.causticStrength },
        uGlitter: { value: SURFACE.glitter },
        uFoam: { value: SURFACE.foam },
        uWindRipple: { value: ctx.reducedMotion ? SURFACE.windRipple * 0.5 : SURFACE.windRipple },
        uDebug: { value: 0 },
        ...sunShadowUniforms(ctx),
      },
      vertexShader: SURFACE_VERT,
      fragmentShader: SURFACE_FRAG,
      depthTest: true,
      depthWrite: true,
      toneMapped: false,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.layers.set(LAYER_WATER);
    this.mesh.name = 'water-surface';
    ctx.scene.add(this.mesh);
  }

  setReflection(refl: Reflection) {
    this.material.uniforms.tRefl.value = refl.rt.texture;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
