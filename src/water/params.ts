/**
 * Tuning knobs for the water. Everything art-directable lives here.
 *
 * The simulation is a real shallow-water solver at real gravity. A 7 cm film is genuinely slow (√(g·h) ≈ 0.8 m/s)
 * and the 0.9 m pool carries long waves at ≈ 3 m/s; that weight is what makes it read as water at this scale (an
 * earlier pass ran gravity ×3 and it looked like sped-up footage of a tank). Two knobs remain:
 *   gScale     — effective gravity multiplier: every wave speed scales by √gScale (1 = real).
 *   depthBoost — extra "virtual" depth that carries flux on wet cells. Kept small: it only lifts the film a little
 *                off its frictional crawl (stage ≈ 1.05 m/s, pool ≈ 3.1 m/s).
 */
export const SIM = {
  gScale: 1.0,
  depthBoost: 0.04,
  /** linear damping (1/s) and depth-dependent bottom friction (Manning-like, ∝ |u|/h) */
  fricLin: 0.06,
  fricQuad: 0.003,
  /** velocity cap, m/s (also CFL-capped per sub-step) */
  vMax: 4.5,
  /** cells shallower than this are dry */
  dryEps: 0.0015,
  /** conservative η smoothing between wet neighbours, per second (kills grid-scale noise) */
  smooth: 0.9,
  /** η hyper-diffusion per sub-step (κΔt/Δx⁴); explicit limit is 1/32 */
  hyper: 0.005,
  /** Courant number for the fixed sub-step */
  cfl: 0.62,
  maxSubSteps: 10,

  // ---- bodies (Stroke)
  /** how fast water inside a body is dragged to the body's velocity (1/s) */
  bodyRate: 260,
  /** fraction of body velocity handed to the water */
  bodyGain: 1.0,
  /** water shoved sideways/ahead around the body (fraction of body speed) */
  bodyPush: 0.55,
  /** how deep a body stirs the column (m): depth-averaged momentum handed over = v · dig / depth */
  bodyDig: 0.6,
  /** direct bow-wave / trough displacement: metres of heave per body-radius swept (at 5 m/s) */
  bowGain: 0.065,
  /** radius multiplier: the visible disturbance of a foot is wider than the foot */
  bodyRadiusScale: 2.0,

  // ---- foam
  foamDecay: 1.8, //    seconds (e-folding)
  foamSteep: 3.8, //    per unit slope above threshold, per second
  foamSteepT: 0.2,
  foamConv: 0.18, //    per (1/s) convergence above threshold, per second
  foamConvT: 1.5,
  foamSpeed: 0.35, //   per m/s of flow above threshold in shallow water, per second
  foamSpeedT: 1.4,
  foamStroke: 3.8, //   foam injected by bodies, per second at full power

  // ---- open-sea swell entering through the absorbing edge (amplitude m, wavelength m, direction deg from +Z)
  // (at real gravity a 12 m swell on the pool has a ≈ 4 s period: long, slow heave rather than chop)
  swell: [
    { amp: 0.02, len: 12.0, dir: 8 },
    { amp: 0.011, len: 7.5, dir: -24 },
    { amp: 0.005, len: 4.6, dir: 38 },
  ],
  /** width of the absorbing / swell-forcing band at the domain edge, metres */
  spongeWidth: 3.2,
  spongeRate: 9.0,
};

/**
 * Dispersive ripple layer: η_tt = c²∇²η − β∇⁴η − γη_t + ν∇²η_t (capillary-gravity-like: short waves run faster).
 * This is what makes a kick an event across the whole stage: a crisp ring train that runs out at ~c, reflects off
 * the walls / column / pier and comes back. The bulk solver above carries the mass (heaps, bores, drainage); the
 * ripple layer carries the slope that shears the reflection.
 */
export const RIPPLE = {
  /** phase speed (m/s): long gravity waves on the 7 cm film run at ≈ 0.85 m/s; metre-scale ripples on the pool ≈ 1.2 */
  c: 0.95,
  /** weak dispersion only (the resolvable ripples here are gravity waves, not capillary ones) */
  beta: 0.00004,
  /** γ (1/s): amplitude e-folds in 2/γ seconds */
  damp: 0.16,
  visc: 0.0016,
  /** extra damping where the film is thinner than ~3 cm (wet/dry edges) */
  thinDamp: 3.0,
  /** share of body / splat displacement that goes into the ripple layer */
  forceShare: 0.85,
  /** sharp rim ring seeded by a body (m per sub-step at full power, 5 m/s) */
  rimGain: 0.06,
  /** wind-driven stochastic forcing (m/s² per m/s of wind) */
  wind: 0.0026,
  /** stochastic roughness where the bulk flow is violent (m/s per step at full churn) */
  churn: 0.18,
  /** interior of the rotunda is sheltered from the wind */
  shelter: 0.1,
  /** amplitude clamp (m) */
  maxEta: 0.07,
};

export const SURFACE = {
  /** geometric displacement multiplier for the simulated η (1 = physical) */
  dispGain: 1.5,
  /** the displaced mesh never gets steeper than this (rise/run); steeper detail lives in the normals only */
  maxDispSlope: 0.32,
  /** normal exaggeration for shading, and an extra factor on the shallow film (its waves are short and steep) */
  normalGain: 2.2,
  filmNormal: 1.6,
  /** distance (m) of the "typical reflected object" used to turn a normal tilt into a reflection offset */
  reflDist: 13.0,
  /**
   * Fresnel, art-directed. The hero camera looks at the stage at 2–5° above the surface, where physical Fresnel is
   * a near-total mirror: the pale floor that defines the reference vanishes. On the shallow film the mirror is held
   * to a sheen: `f0Shallow` looking straight down rising to `fresMaxShallow` at grazing, so the floor reads first and
   * the arcade's reflection lies over it like the gloss on polished marble. Disturbed water (`fresAct`) breaks into
   * a brighter, choppier mirror — that is what makes a kick read from 34 m away. The pool keeps a strong mirror.
   */
  f0Shallow: 0.02,
  fresMaxShallow: 0.3,
  fresAct: 0.62,
  f0Deep: 0.04,
  fresMaxDeep: 0.93,
  fresPow: 3.0,
  /** pool falloff: closer to Schlick (5), so looking down into it shows its colour; grazing it is still a mirror */
  fresPowDeep: 4.2,
  reflGain: 1.0,
  /** absorption per metre of path = (1 − waterTint) · absorb + absorbBase */
  absorb: 1.9,
  absorbBase: 0.32,
  /** how thick the stage film *looks* (multiplies its optical depth: absorption, refraction parallax, caustic blur).
   *  The film is 7 cm at rest; 0.4 makes it read as a few-millimetre skin of clear water on the stone. */
  filmLook: 0.4,
  /** colour the film adds to the stone under it (0 = none); the pool beyond the lip uses `poolTint` */
  filmTint: 0.03,
  poolTint: 0.36,
  /** absorption multiplier beyond the lip: the pool floor fades out fast, so the pool reads deep and saturated */
  poolAbsorb: 2.2,
  /** depth (m) over which the water goes from clear film to deep saturated pool */
  deepFrom: 0.095,
  deepTo: 0.26,
  /** pool colour: extra saturation (toward the water tint) and brightness of the deep in-scatter */
  poolSat: 0.7,
  poolGain: 0.8,
  /** the pool's reflection is pulled toward the water colour (0 = untinted mirror): keeps it reading as deep water */
  poolReflTint: 0.32,
  /** broken white line where the film meets the pool at the stage lip */
  lipFoam: 1.0,
  refractStrength: 0.06,
  /** caustics: contrast of the fine sun net on the stage floor, and of the simulated (wave-focused) light */
  causticStrength: 0.6,
  causticSim: 1.0,
  /** size (m) of the fine caustic cells */
  causticScale: 0.11,
  /** crest lines / trough shadows: response to surface curvature (per 1/m) */
  crest: 2.2,
  glitter: 1.0,
  foam: 1.0,
  /** foam bubble size (m) */
  foamScale: 0.07,
  /** wind chop on the simulated pool (normals only; 1 = same as the open sea) */
  chop: 0.45,
  /** idle breathing of the stage mirror (slope of the slow swell + wind ripple) */
  breath: 0.8,
  windRipple: 0.8,
  /** pace of the procedural (non-simulated) detail on the surface: wind-ripple drift, caustic net, glints, foam lace */
  pace: 0.6,
};
