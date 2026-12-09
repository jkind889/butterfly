/**
 * Tuning knobs for the water. Everything art-directable lives here.
 *
 * The simulation is a real shallow-water solver, but a real 7 cm film is slow (√(g·h) ≈ 0.8 m/s) and
 * heavily damped — it reads as timid from a camera 30 m away. Two knobs exaggerate it while keeping the
 * physics coherent (momentum, bathymetry, wet/dry, reflections off walls all still emerge from the PDE):
 *   gScale     — effective gravity multiplier: every wave speed scales by √gScale.
 *   depthBoost — extra "virtual" depth that carries flux on wet cells: compresses the stage:pool speed
 *                ratio (real 0.28) so the stage film is lively without the pool becoming supersonic.
 */
export const SIM = {
  gScale: 3.0,
  depthBoost: 0.22,
  /** linear damping (1/s) and depth-dependent bottom friction (Manning-like, ∝ |u|/h) */
  fricLin: 0.08,
  fricQuad: 0.0035,
  /** velocity cap, m/s (also CFL-capped per sub-step) */
  vMax: 6.0,
  /** cells shallower than this are dry */
  dryEps: 0.0015,
  /** conservative η smoothing between wet neighbours, per second (kills grid-scale noise) */
  smooth: 0.9,
  /** η hyper-diffusion per sub-step (κΔt/Δx⁴); explicit limit is 1/32 */
  hyper: 0.006,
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
  bowGain: 0.05,
  /** radius multiplier: the visible disturbance of a foot is wider than the foot */
  bodyRadiusScale: 2.0,

  // ---- foam
  foamDecay: 1.8, //    seconds (e-folding)
  foamSteep: 5.0, //    per unit slope above threshold, per second
  foamSteepT: 0.2,
  foamConv: 0.25, //    per (1/s) convergence above threshold, per second
  foamConvT: 1.5,
  foamSpeed: 0.35, //   per m/s of flow above threshold in shallow water, per second
  foamSpeedT: 1.4,
  foamStroke: 6.0, //   foam injected by bodies, per second at full power

  // ---- open-sea swell entering through the absorbing edge (amplitude m, wavelength m, direction deg from +Z)
  swell: [
    { amp: 0.022, len: 9.0, dir: 8 },
    { amp: 0.014, len: 5.6, dir: -24 },
    { amp: 0.008, len: 3.7, dir: 38 },
  ],
  /** width of the absorbing / swell-forcing band at the domain edge, metres */
  spongeWidth: 3.2,
  spongeRate: 9.0,
};

/** Dispersive ripple layer: η_tt = c²∇²η − β∇⁴η − γη_t + ν∇²η_t (capillary-gravity-like: short waves run faster). */
export const RIPPLE = {
  c: 1.1,
  beta: 0.0009,
  damp: 0.55,
  visc: 0.0016,
  /** share of body / splat displacement that goes into the ripple layer */
  forceShare: 0.6,
  /** wind-driven stochastic forcing (m/s² per m/s of wind) */
  wind: 0.004,
  /** stochastic roughness where the bulk flow is violent (m/s per step at full churn) */
  churn: 0.35,
  /** interior of the rotunda is sheltered from the wind */
  shelter: 0.35,
};

export const SURFACE = {
  /** geometric displacement multiplier for the simulated η (1 = physical) */
  dispGain: 2.2,
  /** normal exaggeration for shading */
  normalGain: 3.0,
  /** distance (m) of the "typical reflected object" used to turn a normal tilt into a reflection offset */
  reflDist: 13.0,
  /** Fresnel F0 on the shallow stage film and in deep water (physically ≈0.02 — art-directed up) */
  f0Shallow: 0.55,
  f0Deep: 0.12,
  /** grazing-angle cap on the stage film so the pale floor still reads through the mirror */
  fresMaxShallow: 0.72,
  reflGain: 1.05,
  /** absorption per metre of path = (1 − waterTint) · absorb + absorbBase */
  absorb: 1.7,
  absorbBase: 0.42,
  refractStrength: 0.06,
  causticStrength: 0.85,
  glitter: 1.0,
  foam: 1.0,
  windRipple: 1.0,
};
