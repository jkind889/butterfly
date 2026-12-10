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
    /** launch speed of the sheet for the gentlest kick, as a share of gesture.maxLaunch (grows linearly to 1 at kickFull) */
    minLaunch: 0.3,
    /** the stroke: water leaves over this long, in this many sub-emissions, while the foot travels strokeTravel m.
     *  Early water goes low and fast, late water steep and slow, so one snapshot shows the whole arc. */
    duration: 0.13,
    steps: 7,
    strokeTravel: 0.8,
    /** the foot as a body in the water (scripted kicks), m */
    footRadius: 0.2,
    /** depth of the hollow left where the thrown water came from, m at full size */
    hollow: 0.012,
    /** particles in a full-size kick, as fractions of the pool; a size-0 lip still gets minAmount of that */
    minAmount: 0.05,
    sheetFrac: 0.34,
    dropFrac: 0.018,
    sideFrac: 0.05,
    roosterFrac: 0.02,
    mistFrac: 0.003,
    /** half-angle of the fan, radians */
    spread: 0.42,
    /** lateral width of the sheet at the foot, m, from the smallest to a full-size kick */
    width: [0.35, 1.25] as [number, number],
    /** sheet elevation at the start / end of the stroke, radians (rim a little lower, edges lower still) */
    elevLow: 1.0,
    elevHigh: 1.3,
    /** rim fingers across the fan */
    fingers: 7,
    /** sheet particle render radius, m */
    sheetRadius: 0.022,
    /** membrane growth: velocity-space area of the sheet (bigger = patches grow faster as the sheet stretches) */
    membArea: 1.0,
    /** speed of the sheet's base relative to its rim (the sheet spans base → rim, a connected curtain) */
    baseSpeed: 0.35,
    /** after tearing, a patch lives on as a rope of water this long (s, ±50%) before it beads up */
    ropeLife: 0.7,
    /** share of rope pieces that live on as visible drops when a rope beads up (they carry the others' water) */
    dropKeep: 0.45,
    /** sheet lifetime before it tears (s): base + noise range; the rim and side edges tear earlier */
    tearBase: 0.32,
    tearRange: 0.5,
    /** secondary skid splashes where the arc comes down (at full size) */
    rakeEvents: 8,
    rakeFrac: 0.0015,
  },

  // ---------------------------------------------------------------- stomp (crown)
  crown: {
    /** launch speed of a tap (m/s, before wind-up) and the crown-sheet speed per unit of that */
    tapSpeed: 5.2,
    speedGain: 0.95,
    sheetFrac: 0.12,
    jetFrac: 0.03,
    dropFrac: 0.012,
    mistFrac: 0.004,
    /** the central jet rises this long after the crown, at this fraction of the stomp speed */
    jetDelay: 0.2,
    jetSpeed: 0.95,
    fingers: 14,
    radius: 0.3,
    sheetRadius: 0.018,
  },

  // ---------------------------------------------------------------- hand sweep
  sweep: {
    /** gesture speed (m/s) above which a trailing hand lifts water (a press-drag: 0.8 of that); full curl at fullSpeed */
    sprayThreshold: 2.4,
    fullSpeed: 10,
    /** particles per metre of path at full speed (scaled by ((v − threshold)/(full − threshold))²) */
    perMetre: 1400,
    /** cap per frame, as a fraction of the particle pool */
    maxPerFrame: 0.008,
    /** body radius (m) of a hovering hand / a pressed foot, and stroke power [at rest, extra at full speed] */
    hoverRadius: 0.17,
    pressRadius: 0.22,
    hoverPower: [0.05, 0.27] as [number, number],
    pressPower: [0.12, 0.48] as [number, number],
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
    /** perceptual compression of pointer speed: eff = cap · (1 − exp(−v / cap)) */
    speedCap: 13,
    /** m/s per (viewport height / s) of pointer travel: caps speed in the far field */
    screenScale: 13,
    /** weight of screen-vertical pointer motion (toward / away from the camera) relative to sideways */
    verticalGain: 1.35,
    /** velocity window, s */
    window: 0.07,
    /** press-drag: peak speed (m/s) where a kick starts (a low lip) and where it is full size */
    kickMin: 2.2,
    kickFull: 11.5,
    /** a tracked press-drag fires when its speed falls below this share of the peak, or after trackMax s */
    peakDrop: 0.6,
    trackMax: 0.16,
    /** a hover flick faster than this kicks (once; re-armed after rearm s below 0.4 of it) */
    hoverKickSpeed: 10.5,
    rearm: 0.3,
    /** no sheet leaves faster than this (m/s): a 2.2–2.6 m apex, landing 3–5 m ahead */
    maxLaunch: 8.2,
    /** seconds of hold that fully wind up a hit, and how much stronger it gets */
    windup: 0.9,
    windupGain: 0.5,
    /** screen travel (px) below which a press is a stomp */
    tapSlop: 10,
  },

  // ---------------------------------------------------------------- landing → water
  landing: {
    /** water volume a particle carries back to the pool, m³ (for a 65536 pool; scaled to the real pool so a kick
     *  returns the same water at every quality). A full kick is ~27k particles → ~16 L, about 4× a real kick. */
    unitVolume: 0.6e-6,
    /** per unit of landed water depth (volume / footprint area, m): surface rise, outward shove ∝ impact speed,
     *  horizontal momentum (≈ 1 / film depth is physical), foam. Overlapping landings add up. */
    etaGain: 1.6,
    radialGain: 10,
    momentumGain: 10,
    foamGain: 140,
    /** splat footprint radius = droplet radius × this + speed term, m */
    footprint: 2.6,
    /** impacts faster than this (m/s) may throw secondary spray */
    secondarySpeed: 3.6,
    secondaryChance: 0.22,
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
    /** thrown water's sun shadow on the floor / water: optical depth per particle (0 disables the pass), and the
     *  darkest it gets (water is mostly clear: a dense sheet dims the sunlit floor, it never blacks it out) */
    shadow: 0.08,
    shadowMax: 0.35,
    /** drops smaller than this many pixels (radius) leave the fluid surface and become beads/glints */
    beadPx: 1.0,
    /** bead pass: brightness of sun glints on single drops, how many twinkle at once, lens-body opacity */
    beadGlint: 1.1,
    beadTwinkle: 0.35,
    /** 1 in (beadSparse + 1) drops flares at any instant, (beadSparse + 1)× brighter */
    beadSparse: 5,
    beadBody: 0.5,
    /** minimum lens-body opacity of a distant bead (so flying beads stay legible as glassy specks) */
    beadFloor: 0.1,
    /** glint from the sky reflected in a drop (keeps beads sparkling in shade), relative to the sun term */
    beadSkyGlint: 0.12,
    /** mist sprite size in droplet radii and brightness */
    mistSize: 14,
    mistGain: 0.12,
  },

  /** the unprompted kick after the reveal (seconds of scene time) */
  attract: { at: 2.6, x: 2.4, z: 4.6, dx: -0.78, dz: 0.62, speed: 11 },
};
