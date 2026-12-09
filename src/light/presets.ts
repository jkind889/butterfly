import * as THREE from 'three';
import type { PresetName } from '../core/types';

/**
 * LIGHTING PRESETS — the tuning knobs for the whole look.
 *
 * Conventions (match core/types.ts SharedUniforms):
 *  - colours are LINEAR and include intensity. `sun` is the radiance a white Lambert surface facing the sun gets
 *    (the DirectionalLight runs at intensity π so three's BRDF matches this).
 *  - `ambientSky/Ground`, `fill`, `bounce` likewise: radiance of a white surface fully facing them.
 *  - sun direction: `elev` degrees above the horizon, `az` polar degrees (layout.ts convention: from −Z toward +X;
 *    −90 = from the left of the hero frame, ±180 = from behind the camera).
 */
export interface Preset {
  sun: { elev: number; az: number; color: THREE.Color };
  sky: { zenith: THREE.Color; horizon: THREE.Color; haze: THREE.Color; sunGlow: THREE.Color; discIntensity: number };
  ambientSky: THREE.Color;
  ambientGround: THREE.Color;
  /** non-shadowed coloured fill from the side opposite the sun (pushes shadowed plaster violet / magenta) */
  fill: { color: THREE.Color; az: number; elev: number };
  /** light thrown up off the pale floor and water onto walls, column and canopy underside */
  bounce: THREE.Color;
  /** scene.environmentIntensity: how much the sky env contributes to diffuse + specular */
  envIntensity: number;
  fog: { color: THREE.Color; density: number; height: number };
  /** volumetric shafts: density per metre inside the set, outside, anisotropy, sun scatter gain */
  vol: { inside: number; outside: number; g: number; gain: number; ambient: number };
  water: { tint: THREE.Color; deep: THREE.Color };
  /** caustic light bounced off the water onto walls (multiplier) and floor-bounce for enhanceMaterial */
  waterBounce: number;
  exposure: number;
  bloom: { strength: number; threshold: number; radius: number };
  grade: {
    saturation: number;
    contrast: number;
    /** multiply in display space (after tone map) */
    gain: THREE.Color;
    /** added to shadows in display space */
    lift: THREE.Color;
    /** tint of highlights */
    highlight: THREE.Color;
    vignette: number;
  };
  wind: { speed: number; dirDeg: number };
}

const c = (r: number, g: number, b: number) => new THREE.Color(r, g, b);

export const PRESETS: Record<PresetName, Preset> = {
  // The reference still: clear saturated blue sky, hard white-gold sun from the upper left/front,
  // deep violet shade under the canopy, glossy pale floor.
  lilac: {
    sun: { elev: 18, az: -136, color: c(2.4, 2.22, 1.9) },
    sky: { zenith: c(0.05, 0.42, 0.95), horizon: c(0.4, 0.84, 1.05), haze: c(0.62, 0.92, 1.08), sunGlow: c(1.0, 0.95, 0.8), discIntensity: 90 },
    ambientSky: c(0.36, 0.38, 0.68),
    ambientGround: c(0.52, 0.49, 0.62),
    fill: { color: c(0.14, 0.06, 0.22), az: 70, elev: 20 },
    bounce: c(0.62, 0.58, 0.6),
    envIntensity: 0.3,
    fog: { color: c(0.55, 0.82, 0.98), density: 0.0006, height: 14 },
    vol: { inside: 0.001, outside: 0.00012, g: 0.6, gain: 1.0, ambient: 0.008 },
    water: { tint: c(0.5, 0.78, 0.92), deep: c(0.015, 0.14, 0.32) },
    waterBounce: 2.6,
    exposure: 0.82,
    bloom: { strength: 0.6, threshold: 1.6, radius: 0.85 },
    grade: {
      saturation: 1.02,
      contrast: 1.06,
      gain: c(1.0, 1.0, 1.02),
      lift: c(0.012, 0.004, 0.03),
      highlight: c(1.0, 0.99, 0.97),
      vignette: 0.16,
    },
    wind: { speed: 2.2, dirDeg: 70 },
  },
  // A different hour: sun low on the left, raking; peach horizon into coral/mauve; walls pushed pink-magenta
  // by the fill, floor glowing orange from the bounce, thick warm backlit haze.
  coral: {
    sun: { elev: 19, az: -34, color: c(3.0, 1.12, 0.26) },
    sky: { zenith: c(0.62, 0.22, 0.28), horizon: c(1.65, 0.66, 0.38), haze: c(2.0, 1.05, 0.62), sunGlow: c(4.0, 1.7, 0.6), discIntensity: 60 },
    ambientSky: c(0.32, 0.12, 0.13),
    ambientGround: c(0.26, 0.08, 0.13),
    fill: { color: c(0.26, 0.09, 0.14), az: 150, elev: 20 },
    bounce: c(0.42, 0.17, 0.08),
    envIntensity: 0.12,
    fog: { color: c(1.0, 0.5, 0.36), density: 0.0007, height: 9 },
    vol: { inside: 0.0042, outside: 0.00006, g: 0.7, gain: 1.4, ambient: 0.006 },
    water: { tint: c(1.0, 0.62, 0.38), deep: c(0.12, 0.05, 0.14) },
    waterBounce: 2.4,
    exposure: 1.15,
    bloom: { strength: 0.6, threshold: 1.5, radius: 0.85 },
    grade: {
      saturation: 1.0,
      contrast: 1.1,
      gain: c(1.03, 0.97, 0.95),
      lift: c(0.012, 0.0, 0.016),
      highlight: c(1.0, 0.95, 0.88),
      vignette: 0.26,
    },
    wind: { speed: 3.2, dirDeg: 95 },
  },
};

/** sun direction (toward the sun) from elevation / polar azimuth in degrees */
export function dirFromAngles(elevDeg: number, azDeg: number, out = new THREE.Vector3()) {
  const e = (elevDeg * Math.PI) / 180;
  const a = (azDeg * Math.PI) / 180;
  return out.set(Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e)).normalize();
}

/** Blend helper: writes mix(a, b, t) of every numeric / colour leaf into `out`. */
export function blendPreset(a: Preset, b: Preset, t: number, out: Preset): Preset {
  const walk = (x: any, y: any, o: any) => {
    for (const k of Object.keys(x)) {
      const xv = x[k];
      const yv = y[k];
      if (typeof xv === 'number') o[k] = xv + (yv - xv) * t;
      else if (xv instanceof THREE.Color) (o[k] as THREE.Color).copy(xv).lerp(yv, t);
      else walk(xv, yv, o[k]);
    }
  };
  walk(a, b, out);
  return out;
}

export function clonePreset(p: Preset): Preset {
  const walk = (x: any): any => {
    if (typeof x === 'number') return x;
    if (x instanceof THREE.Color) return x.clone();
    const o: any = {};
    for (const k of Object.keys(x)) o[k] = walk(x[k]);
    return o;
  };
  return walk(p);
}
