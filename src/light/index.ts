import * as THREE from 'three';
import { worldFxUniforms } from '../core/materialFx';
import { LAYER_WORLD, type Ctx, type Module, type PresetName } from '../core/types';
import { createBloom } from './bloom';
import { createOutput } from './output';
import { PRESETS, blendPreset, clonePreset, dirFromAngles, type Preset } from './presets';
import { createSky } from './sky';
import { createVolumetric } from './volumetric';

/**
 * LIGHT — sky, sun, fills, presets (lilac ↔ coral), shadows, environment, wind, and the post chain
 * (200 volumetric · 300 bloom · 1000 output). Presets live in ./presets.ts.
 */

/** world-space box that holds everything that should cast / receive crisp sun shadows */
const SHADOW_BOX = new THREE.Box3(new THREE.Vector3(-21.5, -1.0, -13.5), new THREE.Vector3(18.5, 10.6, 16.5));
const BLEND_SECONDS = 2.5;
const SHADOW_RES_MAX = 2048;
const PI = Math.PI;

export default function createLight(): Module {
  let ctx!: Ctx;
  let sun!: THREE.DirectionalLight;
  let fill!: THREE.DirectionalLight;
  let bounce!: THREE.DirectionalLight;
  let hemi!: THREE.HemisphereLight;
  let sky!: ReturnType<typeof createSky>;
  const cur: Preset = clonePreset(PRESETS.lilac);
  let from: Preset = clonePreset(PRESETS.lilac);
  let target: PresetName = 'lilac';
  let blendT = 1; // 0..1 progress
  let fromMix = 0;
  let envDirty = true;
  let envTimer = 0;
  // wind state
  const windDir = new THREE.Vector2(1, 0);
  let windPhase = Math.random() * 100;

  // effect parameter uniforms (written from the blended preset every frame)
  const vol = { inside: { value: 0 }, outside: { value: 0 }, g: { value: 0 }, gain: { value: 0 }, ambient: { value: 0 }, fogHeight: { value: 10 } };
  const bloom = { strength: { value: 0 }, threshold: { value: 1 }, radius: { value: 1 } };
  const grade = {
    saturation: { value: 1 },
    contrast: { value: 1 },
    gain: { value: new THREE.Color(1, 1, 1) },
    lift: { value: new THREE.Color(0, 0, 0) },
    highlight: { value: new THREE.Color(1, 1, 1) },
    vignette: { value: 0.3 },
  };

  const tmpV = new THREE.Vector3();
  const corners = Array.from({ length: 8 }, () => new THREE.Vector3());
  const lightView = new THREE.Matrix4();
  const biasMat = new THREE.Matrix4();

  function fitShadow() {
    const c = sun.shadow.camera;
    const center = tmpV.set(-1.5, 3.5, 1.5);
    sun.position.copy(ctx.u.sunDir.value).multiplyScalar(80).add(center);
    sun.target.position.copy(center);
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    // light view matrix (same as the shadow camera's lookAt)
    c.position.copy(sun.position);
    c.lookAt(center);
    c.updateMatrixWorld();
    lightView.copy(c.matrixWorldInverse);
    const { min, max } = SHADOW_BOX;
    let i = 0;
    for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) corners[i++].set(x, y, z).applyMatrix4(lightView);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of corners) {
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
      y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z);
    }
    // snap extents to whole texels so the map stays stable while the sun moves slowly
    const res = sun.shadow.mapSize.x;
    const texel = Math.max(x1 - x0, y1 - y0) / res;
    const snap = (v: number) => Math.round(v / texel) * texel;
    c.left = snap(x0) - texel; c.right = snap(x1) + texel;
    c.bottom = snap(y0) - texel; c.top = snap(y1) + texel;
    c.near = Math.max(0.5, -z1 - 25); // extend toward the sun to catch casters outside the box
    c.far = -z0 + 2;
    c.updateProjectionMatrix();
    sun.shadow.updateMatrices(sun);
    // world → shadow uv/depth, with a ~4 cm depth bias folded in (see core/shadow.ts)
    const depthBias = 0.04 / (c.far - c.near);
    biasMat.makeTranslation(0, 0, -depthBias);
    ctx.u.sunShadowMatrix.value.multiplyMatrices(biasMat, sun.shadow.matrix);
  }

  function applyPreset(p: Preset, dt: number) {
    const u = ctx.u;
    dirFromAngles(p.sun.elev, p.sun.az, u.sunDir.value);
    u.sunColor.value.copy(p.sun.color);
    u.skyZenith.value.copy(p.sky.zenith);
    u.skyHorizon.value.copy(p.sky.horizon);
    sky.uniforms.uHaze.value.copy(p.sky.haze);
    sky.uniforms.uSunGlow.value.copy(p.sky.sunGlow);
    sky.uniforms.uDisc.value = p.sky.discIntensity;
    sky.uniforms.uClouds.value = 0.15 + 0.5 * u.presetMix.value;
    u.ambientSky.value.copy(p.ambientSky);
    u.ambientGround.value.copy(p.ambientGround);
    u.fogColor.value.copy(p.fog.color);
    u.fogDensity.value = p.fog.density;
    u.waterTint.value.copy(p.water.tint);
    u.waterDeep.value.copy(p.water.deep);
    u.exposure.value = p.exposure;

    // three's BRDF divides by π: intensity π makes `color` the radiance of a white surface facing the light
    sun.color.copy(p.sun.color);
    sun.intensity = PI;
    hemi.color.copy(p.ambientSky);
    hemi.groundColor.copy(p.ambientGround);
    hemi.intensity = PI;
    fill.color.copy(p.fill.color);
    fill.intensity = PI;
    fill.position.copy(dirFromAngles(p.fill.elev, p.fill.az, tmpV)).multiplyScalar(50);
    // bounce: from below, leaning away from the sun (light thrown off the lit floor toward the far side)
    const sd = u.sunDir.value;
    bounce.position.set(sd.x * 0.6, -1, sd.z * 0.6).normalize().multiplyScalar(50);
    bounce.color.copy(p.bounce).multiplyScalar(0.3);
    bounce.intensity = PI;
    ctx.scene.environmentIntensity = p.envIntensity;

    const fx = worldFxUniforms(ctx);
    fx.uFxBounce.value.copy(p.sun.color).lerp(p.water.tint, 0.25).multiplyScalar(0.3 * p.waterBounce);
    fx.uFxFloorBounce.value.copy(p.bounce).multiplyScalar(0.6);
    fx.uFxRim.value.copy(p.sun.color).multiplyScalar(p.rim);

    vol.inside.value = p.vol.inside;
    vol.outside.value = p.vol.outside;
    vol.g.value = p.vol.g;
    vol.gain.value = p.vol.gain;
    vol.ambient.value = p.vol.ambient;
    vol.fogHeight.value = p.fog.height;
    bloom.strength.value = p.bloom.strength;
    bloom.threshold.value = p.bloom.threshold;
    bloom.radius.value = p.bloom.radius;
    grade.saturation.value = p.grade.saturation;
    grade.contrast.value = p.grade.contrast;
    grade.gain.value.copy(p.grade.gain);
    grade.lift.value.copy(p.grade.lift);
    grade.highlight.value.copy(p.grade.highlight);
    grade.vignette.value = p.grade.vignette;
    void dt;
  }

  function updateWind(dt: number, p: Preset) {
    // slowly wandering direction around the preset's prevailing wind, with soft gusts
    const calm = ctx.reducedMotion ? 0.45 : 1;
    windPhase += dt;
    const t = windPhase;
    const wander = (Math.sin(t * 0.071) * 0.6 + Math.sin(t * 0.17 + 1.3) * 0.3 + Math.sin(t * 0.43 + 4.1) * 0.1) * 0.6;
    const a = (p.wind.dirDeg * PI) / 180 + wander;
    windDir.set(Math.sin(a), -Math.cos(a));
    const gustRaw = 0.5 + 0.5 * Math.sin(t * 0.31) * Math.sin(t * 0.113 + 2.0) + 0.25 * Math.sin(t * 1.37 + Math.sin(t * 0.5) * 2.0);
    const gust = Math.max(0, gustRaw) ** 2;
    const speed = p.wind.speed * (0.55 + 0.9 * gust * calm);
    ctx.u.wind.value.set(windDir.x * speed, 0, windDir.y * speed);
  }

  return {
    name: 'light',
    init(c: Ctx) {
      ctx = c;
      target = ctx.preset;
      blendPreset(PRESETS[target], PRESETS[target], 0, cur);
      from = clonePreset(cur);
      ctx.u.presetMix.value = target === 'coral' ? 1 : 0;

      sky = createSky(ctx);

      sun = new THREE.DirectionalLight(0xffffff, PI);
      sun.name = 'sun';
      sun.castShadow = true;
      // capped at 2048: measured on an M3 at 1600×900, 4096 cost ~1.1 ms more per frame (map render + the volumetric
      // march's 30 shadow taps per pixel) for edges that are indistinguishable at a tighter PCF radius
      const shadowRes = Math.min(ctx.quality.shadowRes, SHADOW_RES_MAX);
      sun.shadow.mapSize.set(shadowRes, shadowRes);
      sun.shadow.bias = -0.00015;
      sun.shadow.normalBias = 0.025;
      sun.shadow.radius = ctx.quality.tier === 'low' ? 1.5 : 1.6;
      // layers: render only LAYER_WORLD into the shadow map regardless of which camera triggers it.
      // (three treats a shadow-camera mask containing only layer 0 as "use the camera's layers", so add bit 31.)
      sun.shadow.camera.layers.set(LAYER_WORLD);
      sun.shadow.camera.layers.enable(31);
      sun.layers.enableAll();
      ctx.scene.add(sun, sun.target);

      fill = new THREE.DirectionalLight(0xffffff, PI);
      fill.name = 'fill';
      fill.layers.enableAll();
      ctx.scene.add(fill);
      bounce = new THREE.DirectionalLight(0xffffff, PI);
      bounce.name = 'bounce';
      bounce.layers.enableAll();
      ctx.scene.add(bounce);
      hemi = new THREE.HemisphereLight(0xffffff, 0xffffff, PI);
      hemi.layers.enableAll();
      ctx.scene.add(hemi);

      // the shadow map is rendered once per frame, by the first render of the scene after our prePass
      ctx.renderer.shadowMap.enabled = true;
      ctx.renderer.shadowMap.type = THREE.PCFShadowMap;
      ctx.renderer.shadowMap.autoUpdate = false;
      ctx.renderer.shadowMap.needsUpdate = true;

      applyPreset(cur, 0);
      fitShadow();
      updateWind(0, cur);

      ctx.bus.on('preset', (name) => {
        if (name === target && blendT >= 1) return;
        from = clonePreset(cur);
        fromMix = ctx.u.presetMix.value;
        target = name;
        blendT = 0;
      });

      ctx.pipeline.addEffect(createVolumetric(ctx, vol));
      ctx.pipeline.addEffect(createBloom(ctx, bloom));
      ctx.pipeline.addEffect(createOutput(ctx, grade));
      if (import.meta.env.DEV) {
        (window as any).__light = { PRESETS, cur, sun, fill, bounce, hemi, fx: worldFxUniforms(ctx), refit: fitShadow, apply: () => { applyPreset(cur, 0); fitShadow(); envDirty = true; } };
      }
    },
    update(dt: number) {
      if (blendT < 1) {
        blendT = Math.min(1, blendT + dt / BLEND_SECONDS);
        const e = blendT * blendT * (3 - 2 * blendT);
        blendPreset(from, PRESETS[target], e, cur);
        const goal = target === 'coral' ? 1 : 0;
        ctx.u.presetMix.value = fromMix + (goal - fromMix) * e;
        envTimer += dt;
        if (envTimer > 0.12 || blendT >= 1) { envDirty = true; envTimer = 0; }
        applyPreset(cur, dt);
        fitShadow();
      }
      updateWind(dt, cur);
    },
    prePass() {
      if (envDirty) {
        envDirty = false;
        sky.refreshEnv();
      }
      ctx.renderer.shadowMap.needsUpdate = true;
      const map = sun.shadow.map?.depthTexture ?? null;
      ctx.u.sunShadowMap.value = map;
    },
  };
}
