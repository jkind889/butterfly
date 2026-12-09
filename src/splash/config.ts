/**
 * Tuning knobs for the splash module. Everything that changes the look/feel of thrown water lives here.
 * Units: metres, seconds, m/s.
 */
export const SPLASH = {
  // ---------------------------------------------------------------- flight
  gravity: 9.81,
  /** quadratic air drag: a = dragK / radius · |v_rel| · v_rel  (radius = render radius in m). Physical for a drop is
   *  ~0.0002; a little more keeps the descent steeper than the climb, which is what makes a throw read as an arc. */
  dragK: 0.00055,
  /** mist is light and slow: it hangs and drifts */
  mistDragK: 0.0014,
  /** fraction of the wind each particle feels (scaled further by size inside the shader) */
  windGain: 0.55,
  /** turbulent acceleration (m/s²) for the finest particles; big ones feel less */
  turbulence: 2.2,
  /** max particle age before it is recycled, s */
  maxAge: 6.0,

  // ---------------------------------------------------------------- kick (thrown arc)
  kick: {
    /** launch speed = body speed × this */
    speedGain: 1.22,
    /** the stroke: water leaves over this long, in this many sub-emissions, while the foot travels strokeTravel m.
     *  Early water goes low and fast, late water steep and slow, so one snapshot shows the whole arc. */
    duration: 0.13,
    steps: 7,
    strokeTravel: 0.7,
    /** particles in a full-power kick, as fractions of the pool */
    sheetFrac: 0.27,
    dropFrac: 0.07,
    sideFrac: 0.06,
    roosterFrac: 0.018,
    mistFrac: 0.01,
    /** half-angle of the fan, radians */
    spread: 0.36,
    /** sheet elevation at the start / end of the stroke, radians (rim a little lower, edges lower still) */
    elevLow: 0.6,
    elevHigh: 1.02,
    /** rim fingers across the fan */
    fingers: 9,
    /** sheet particle render radius, m */
    sheetRadius: 0.02,
    /** membrane growth: velocity-space area of the sheet (bigger = patches grow faster as the sheet stretches) */
    membArea: 0.42,
    /** water dug up when the kick lands (stroke length along travel) */
    strokeLen: 1.5,
    strokeRadius: 0.32,
    /** secondary splashes raked along where the arc comes down */
    rakeEvents: 14,
    rakeFrac: 0.0035,
  },

  // ---------------------------------------------------------------- stomp (crown)
  crown: {
    speedGain: 0.95,
    sheetFrac: 0.14,
    jetFrac: 0.03,
    dropFrac: 0.03,
    mistFrac: 0.012,
    /** the central jet rises this long after the crown, at this fraction of the stomp speed */
    jetDelay: 0.2,
    jetSpeed: 0.95,
    fingers: 14,
    radius: 0.32,
    sheetRadius: 0.017,
  },

  // ---------------------------------------------------------------- hand sweep
  sweep: {
    /** effective pointer speed (m/s) above which a trailing hand lifts spray; full curl at threshold + fullSpeed */
    sprayThreshold: 0.6,
    fullSpeed: 7,
    /** particles per metre of path at full speed, and the share of that a slow trail still gets */
    perMetre: 1800,
    slowShare: 0.3,
    /** cap per frame, as a fraction of the particle pool */
    maxPerFrame: 0.01,
    radius: 0.3,
  },

  // ---------------------------------------------------------------- spray the water throws by itself
  obstacle: {
    /** share of the pool (as rows of the state texture) reserved for it */
    slotRows: 0.0625,
    /** spacing of the sample points along solid faces, m */
    step: 0.16,
    /** per frame, the chance a free slot looks at a face */
    tryRate: 0.8,
    /** flow into a face (m/s) where spray starts, and the extra speed for certain spray */
    minSpeed: 0.3,
    rangeSpeed: 1.1,
    /** a heap of water piling against a face counts as this much inflow per metre of height */
    heapGain: 3,
    /** launch speed up the face per m/s of inflow */
    lift: 2.6,
    /** how long (s) after an interaction the solids are watched, and how far from it (m) */
    watch: 7,
    reach: 10,
  },

  // ---------------------------------------------------------------- gestures
  gesture: {
    /** perceptual compression of pointer world speed: eff = cap · (1 − exp(−v / cap)) */
    speedCap: 13,
    /** m/s per (viewport height / s) of pointer travel: caps world speed where the water is foreshortened */
    screenScale: 13,
    /** effective speed (m/s) that turns a press-drag or hover flick into a kick */
    kickSpeed: 6.5,
    hoverKickSpeed: 10.5,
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
    minPx: { high: 2.1, mid: 1.9, low: 1.6 },
    /** fluid depth/blur resolution relative to the drawing buffer */
    scale: { high: 1, mid: 0.75, low: 0.5 },
    /** smoothing kernel radius in particle radii */
    blurRadius: 2.2,
    blurTaps: { high: 9, mid: 7, low: 5 },
    /** light absorption through the water body per metre (scaled by 1 − waterTint): thin water is clear */
    absorb: 10,
    /** film thickness of one sheet patch, m (overlaps add up) */
    sheetThickness: 0.004,
    /** how white thick, aerated cores become 0..1 (thin water never whitens) */
    aeration: 0.55,
    refraction: 0.06,
    /** sun glint gain on the fluid surface (GGX) */
    glint: 0.8,
    /** drops smaller than this many pixels (radius) leave the fluid surface and become beads/glints */
    beadPx: 1.1,
    /** bead pass: brightness of sun glints on single drops, how many twinkle at once, lens-body opacity */
    beadGlint: 2.6,
    beadTwinkle: 0.97,
    /** 1 in (beadSparse + 1) drops flares at any instant, (beadSparse + 1)× brighter */
    beadSparse: 36,
    beadBody: 0.6,
    /** minimum lens-body opacity of a distant bead (so flying beads stay legible as glassy specks) */
    beadFloor: 0.1,
    /** glint from the sky reflected in a drop (keeps beads sparkling in shade), relative to the sun term */
    beadSkyGlint: 0.2,
    /** mist sprite size in droplet radii and brightness */
    mistSize: 14,
    mistGain: 0.12,
  },

  /** the unprompted kick after the reveal (seconds of scene time) */
  attract: { at: 2.6, x: 2.4, z: 4.6, dx: -0.78, dz: 0.62, speed: 8.5 },
};
