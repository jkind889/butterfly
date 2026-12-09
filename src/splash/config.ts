/**
 * Tuning knobs for the splash module. Everything that changes the look/feel of thrown water lives here.
 * Units: metres, seconds, m/s.
 */
export const SPLASH = {
  // ---------------------------------------------------------------- flight
  gravity: 9.81,
  /** quadratic air drag: a = dragK / radius · |v_rel| · v_rel  (radius = render radius in m) */
  dragK: 0.0016,
  /** fraction of the wind each particle feels (scaled further by size inside the shader) */
  windGain: 0.55,
  /** turbulent acceleration (m/s²) for the finest particles; big ones feel less */
  turbulence: 2.6,
  /** max particle age before it is recycled, s */
  maxAge: 6.0,

  // ---------------------------------------------------------------- kick (fan sheet)
  kick: {
    /** launch speed = body speed × this (a foot moving 8 m/s throws the sheet rim at ~9 m/s) */
    speedGain: 1.12,
    /** particles in a full-power kick (scaled by quality: fraction of the pool) */
    sheetFrac: 0.28,
    dropFrac: 0.035,
    mistFrac: 0.035,
    /** half-angle of the fan, radians */
    spread: 0.46,
    /** elevation of the sheet centre / edges, radians */
    elevCentre: 0.92,
    elevEdge: 0.64,
    /** rim fingers across the fan */
    fingers: 9,
    /** sheet particle render radius, m */
    sheetRadius: 0.024,
    /** water dug up when the kick lands (stroke length along travel) */
    strokeLen: 1.5,
    strokeRadius: 0.32,
  },

  // ---------------------------------------------------------------- stomp (crown)
  crown: {
    speedGain: 0.95,
    sheetFrac: 0.13,
    jetFrac: 0.025,
    dropFrac: 0.05,
    mistFrac: 0.04,
    fingers: 14,
    radius: 0.32,
    sheetRadius: 0.022,
  },

  // ---------------------------------------------------------------- hand sweep
  sweep: {
    /** world speed (m/s) below which a sweep only makes a wake */
    sprayThreshold: 2.6,
    /** particles per metre of path at full speed */
    perMetre: 900,
    /** cap per frame, as a fraction of the particle pool */
    maxPerFrame: 0.012,
    radius: 0.3,
  },

  // ---------------------------------------------------------------- gestures
  gesture: {
    /** perceptual compression of pointer world speed: eff = cap · (1 − exp(−v / cap)) */
    speedCap: 13,
    /** effective speed (m/s) that turns a press-drag or hover flick into a kick */
    kickSpeed: 6.5,
    hoverKickSpeed: 9.5,
    /** no kick (gesture, wind-up or scripted) throws faster than this */
    maxKickSpeed: 11.5,
    /** seconds of hold that fully wind up a hit, and how much stronger it gets */
    windup: 0.9,
    windupGain: 0.7,
    /** screen travel (px) below which a press is a stomp */
    tapSlop: 10,
    cooldown: 0.22,
  },

  // ---------------------------------------------------------------- landing → water
  landing: {
    /** per unit of landed water depth (volume / footprint area, m): surface rise, outward shove ∝ impact speed,
     *  horizontal momentum, foam. Overlapping landings add up, so a sheet coming down makes a line of rings. */
    etaGain: 3.0,
    radialGain: 11,
    momentumGain: 9,
    foamGain: 30,
    /** splat footprint radius = droplet radius × this + speed term, m */
    footprint: 2.6,
    /** impacts faster than this (m/s) may throw secondary spray */
    secondarySpeed: 3.2,
    secondaryChance: 0.42,
  },

  // ---------------------------------------------------------------- rendering
  render: {
    /** smallest on-screen radius of a fluid particle, px (keeps distant sheets legible) */
    minPx: { high: 1.7, mid: 1.6, low: 1.5 },
    /** fluid depth/blur resolution relative to the drawing buffer */
    scale: { high: 1, mid: 0.75, low: 0.5 },
    /** smoothing kernel radius in particle radii */
    blurRadius: 2.2,
    blurTaps: { high: 9, mid: 7, low: 5 },
    /** light absorption through the water body per metre (scaled by 1 − waterTint) */
    absorb: 22,
    /** how white/aerated dense cores become 0..1 */
    aeration: 0.7,
    refraction: 0.05,
    /** mist sprite size in droplet radii and brightness */
    mistSize: 16,
    mistGain: 0.2,
  },

  /** the unprompted kick after the reveal (seconds of scene time) */
  attract: { at: 2.6, x: 2.4, z: 4.6, dx: -0.78, dz: 0.62, speed: 8.5 },
};
