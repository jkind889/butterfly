/**
 * LAYOUT — the single source of truth for where things are.
 *
 * Units: metres. +Y up. The rotunda is centred on the origin.
 * The open front of the set faces +Z (toward the hero camera); the back of the rotunda is at -Z.
 *
 * Polar convention used everywhere ("a"): angle measured from the -Z axis (back-centre),
 * positive toward +X.   x = r * sin(a),  z = -r * cos(a).
 *   a = 0      → back-centre of the rotunda wall
 *   a = ±90°   → right / left sides
 *   a = ±180°  → front-centre (toward the camera)
 *
 * All numbers are estimates read off `.reference/set-wide-lilac.png`. The set module owns
 * tuning them (keep the export names and meanings stable — every other module imports them).
 */

export const DEG = Math.PI / 180;

export const polar = (r: number, aDeg: number): [number, number] => [
  r * Math.sin(aDeg * DEG),
  -r * Math.cos(aDeg * DEG),
];

/** Rest height of the water surface. The stage top is y = 0, so the stage is under a 7 cm film. */
export const WATER_LEVEL = 0.07;

/** The pale circular stage plinth. Beyond `radius` the floor falls away into the pool / sea. */
export const STAGE = {
  radius: 9.6,
  /** radial width of the slope from stage top (y=0) down to the pool floor (a rounded step: bullnose → riser → foot) */
  lipWidth: 1.0,
  /** pool / sea floor is at y = -poolDepth */
  poolDepth: 0.85,
};

/**
 * Rotunda (the curved back wall with three stepped stages). Each tier's `r` is the radius of its INNER face;
 * walls extend outward from there. The rotunda is a "C": the arc is open toward the front (+Z). Upper tiers step
 * IN toward the oculus, so the ledges between them read as broad soffits from below.
 */
export const ROTUNDA = {
  /** wall arc, polar degrees (see convention above) */
  arcStart: -122,
  arcEnd: 103,
  /** thickness of the lower (arcade) wall; the gallery walls are thinner (see `gallery*.t`) */
  wallThickness: 0.6,
  /** stage 1 — blind arcade (recessed arched niches with thin gold trim, slim pilasters) */
  lower: { r: 7.6, y0: 0, y1: 3.6, bays: 15 },
  /** projecting ledge over the arcade; its underside is a broad soffit reaching in from the arcade face */
  cornice1: { y0: 3.6, y1: 3.95 },
  /** stage 2 — lower window gallery (real openings: sky and sunlight pass through, under the canopy) */
  gallery1: { r: 7.0, y0: 3.95, y1: 5.45, bays: 17, t: 0.5 },
  /** ledge between the galleries: a broad soffit from gallery 1 in to gallery 2 */
  cornice2: { y0: 5.45, y1: 5.78 },
  /**
   * stage 3 — upper window gallery: a drum standing inside the canopy's hole (the oculus), so its windows open onto
   * a light well with sky above; its coping at `y1` is the rim of the oculus seen from inside.
   */
  gallery2: { r: 5.6, y0: 5.78, y1: 7.08, bays: 20, t: 0.45 },
};

/**
 * The annular roof slab. The hole (`innerR`) is the oculus: open sky over the light well around the drum of
 * gallery 2. The soffit is a shallow cone: `soffitIn` at the hole rising to `y0` at the rim, so the underside reads
 * as one smooth sweep from the fascia to the oculus. Use `canopyUnderside(r)` for the soffit height at radius r.
 * `y1` = top of the (thick, plain) fascia on the visible (front/side) arc; behind the rotunda the rim drops to
 * `y1Back` so the upper windows see sky. `crown` = the stepped top over the visible arc (polar 180° ± `halfArc`,
 * fading out behind): the fascia's top steps back by `lip` to a shadowed neck rising to `y0`, then a second plain
 * disc of radius `outerR` from `y0` to `y1`, then a last, smaller tier of radius `topR` up to `top`. From the low
 * hero camera these read as concentric bands above the fascia with a dark recess between them.
 */
export const CANOPY = {
  innerR: 6.2,
  outerR: 10.0,
  soffitIn: 6.1,
  y0: 6.75,
  y1: 7.28,
  y1Back: 6.95,
  /** top of the slab at the hole */
  slabTop: 6.5,
  crown: { lip: 0.55, y0: 7.52, outerR: 9.84, y1: 7.84, topR: 9.3, top: 8.02, halfArc: 112 },
};

/** soffit (underside) height of the canopy at radius r from the rotunda centre */
export function canopyUnderside(r: number): number {
  const t = Math.min(1, Math.max(0, (r - CANOPY.innerR) / (CANOPY.outerR - CANOPY.innerR)));
  return CANOPY.soffitIn + (CANOPY.y0 - CANOPY.soffitIn) * t;
}

/** Smooth cylindrical column carrying the canopy, front-right (stands on the stage, just past the wall's end). */
export const COLUMN = { x: 5.85, z: 3.0, radius: 1.0, baseRadius: 1.2, baseHeight: 0.8 };

/** Curved outer arcade on the left: follows the canopy rim from the pier round to the side. */
export const ARCADE = {
  r: 9.6,
  aStart: -144,
  aEnd: -100,
  thickness: 0.76,
  /** two tall round-headed openings with gold-leaf reveals (height = from the stage top to the crown of the arch) */
  openings: [
    { a: -135.3, width: 2.0, height: 5.2 },
    { a: -113, width: 2.0, height: 5.2 },
  ],
};

/** Rectangular pier carrying the canopy, front-left: the front end of the arcade, standing in the water. */
export const PIER = (() => {
  const [x, z] = polar(ARCADE.r, ARCADE.aStart);
  return { x, z, sx: 0.75, sz: 1.2 };
})();

/**
 * Rock bodies: footprint circle (x, z, r) + peak height h. Entries sharing a name prefix form one mass of columnar-
 * jointed basalt (Voronoi columns over the union of their circles, height = max of the entries' profiles). The prefix
 * picks the style: `cliff` (tall, narrow columns, capped under the canopy soffit), `shelf` (broad, paler, slumped
 * slabs), `mass-left` / `mass-back` (dark heaps), `boulder` (small faceted stones on the stage). Geometry continues down to y ≈ −1.3 (below the pool floor).
 * Used for collision (obstacles(): circle at 0.82 r, dome profile) and by the set to generate the geometry.
 */
export const ROCKS = [
  // right cliff: one craggy wall of columnar basalt beside the column, rising to the canopy rim, lower outward
  { name: 'cliff-a', x: 8.5, z: 1.4, r: 1.15, h: 7.2 },
  { name: 'cliff-b', x: 9.3, z: 3.7, r: 1.2, h: 6.0 },
  { name: 'cliff-c', x: 9.9, z: -0.4, r: 1.3, h: 7.4 },
  { name: 'cliff-d', x: 10.9, z: 2.0, r: 1.35, h: 7.2 },
  { name: 'cliff-e', x: 11.4, z: 4.6, r: 1.3, h: 6.0 },
  { name: 'cliff-f', x: 11.6, z: -2.0, r: 1.4, h: 6.4 },
  { name: 'cliff-g', x: 12.6, z: 0.6, r: 1.4, h: 6.6 },
  { name: 'cliff-h', x: 10.3, z: 6.4, r: 1.2, h: 4.2 },
  { name: 'cliff-i', x: 13.2, z: 3.4, r: 1.4, h: 5.6 },
  { name: 'cliff-j', x: 12.4, z: 6.6, r: 1.3, h: 4.4 },
  { name: 'cliff-k', x: 13.9, z: -1.6, r: 1.5, h: 5.2 },
  // right front shelf: big, paler, slumped slabs in the water in front of the cliff
  { name: 'shelf-a', x: 7.1, z: 11.3, r: 2.3, h: 2.5 },
  { name: 'shelf-b', x: 9.4, z: 10.0, r: 2.5, h: 2.9 },
  { name: 'shelf-c', x: 11.7, z: 8.4, r: 2.3, h: 2.8 },
  { name: 'shelf-d', x: 8.8, z: 13.1, r: 1.8, h: 1.2 },
  // left front mass: one dark heap rising toward the left edge of the frame, stepping down toward the pier
  { name: 'mass-left-a', x: -10.6, z: 10.4, r: 2.6, h: 6.1 },
  { name: 'mass-left-b', x: -8.9, z: 9.0, r: 2.0, h: 3.4 },
  { name: 'mass-left-c', x: -12.4, z: 7.4, r: 2.6, h: 7.0 },
  { name: 'mass-left-d', x: -10.0, z: 13.2, r: 2.2, h: 2.2 },
  { name: 'mass-left-e', x: -7.6, z: 11.2, r: 1.3, h: 1.4 },
  // behind the rotunda on the left (seen through the arcade and the open side)
  { name: 'mass-back-a', x: -11.6, z: -1.6, r: 2.4, h: 5.2 },
  { name: 'mass-back-b', x: -12.4, z: -5.2, r: 2.6, h: 4.2 },
  { name: 'mass-back-c', x: -9.8, z: -6.8, r: 1.8, h: 2.6 },
  // small boulders on the stage
  { name: 'boulder-right', x: 5.0, z: -3.7, r: 0.7, h: 0.55 },
  { name: 'boulder-left', x: -6.0, z: -2.6, r: 0.6, h: 0.5 },
  { name: 'boulder-col-a', x: 4.7, z: 5.0, r: 0.55, h: 0.42 },
  { name: 'boulder-col-b', x: 5.5, z: 6.5, r: 0.75, h: 0.6 },
  { name: 'boulder-col-c', x: 7.0, z: 5.5, r: 0.6, h: 0.5 },
];

/**
 * Curtain rails. Owned by the cloth module.
 * `a`/`b` are the rail centreline ends (world metres). Both ends are meant to land ON architecture: at run time the
 * cloth module ray-casts from the rail toward each end and snaps it onto the built surface it finds within ~0.8 m
 * (fitting a wall flange there); an end that finds nothing gets a drop rod up to the canopy soffit instead.
 * `drop` = fabric length below the rings, `gather` = fabric width / rail length (fullness → pleats),
 * `hangers` = extra drop rods from the soffit along the span.
 * Positions are derived from the other layout numbers so they follow the walls if those move.
 */
export interface CurtainSpec {
  name: string;
  a: readonly [number, number, number];
  b: readonly [number, number, number];
  drop: number;
  gather: number;
  hangers: number;
  /** shelter factor on the air reaching this curtain (1 = full scene wind + bay draft) */
  wind?: number;
  /** simulation detail (1 = full; lower = coarser grid, for curtains mostly seen from afar) */
  detail?: number;
}
const railAt = (r: number, aDeg: number, y: number): [number, number, number] => {
  const [x, z] = polar(r, aDeg);
  return [x, y, z];
};
// left (the reference curtain): drawn across the end bay of the blind arcade, just inside the rotunda's left wall end.
// The rail runs radially inward under the cornice-1 soffit, from a flange on the wall's inner face out to a drop rod
// from the cornice-2 soffit (which reaches in to gallery 2). From the hero camera it sits just right of the pier,
// over the first bays, like the reference.
const LEFT_A = ROTUNDA.arcStart + 1.2;
const LEFT_Y = ROTUNDA.cornice1.y0 - 0.14;
export const CURTAINS: readonly CurtainSpec[] = [
  {
    name: 'left',
    a: railAt(ROTUNDA.lower.r, LEFT_A, LEFT_Y),
    b: railAt(ROTUNDA.gallery2.r + 0.2, LEFT_A, LEFT_Y),
    drop: LEFT_Y - 0.04,
    gather: 2.0,
    hangers: 0,
    wind: 0.8,
  },
];

/**
 * Hero composition: reproduces the wide reference frame. `fitWidth` metres must fit across the frame at the target.
 * `portrait` composes tall screens (phones) deliberately instead of letterboxing the wide frame in sky: as the aspect
 * falls from `from` to `to`, the fitted width narrows to `width` metres (pier to column) and the view pitches down
 * until the highest point of the canopy crown (`top`) sits `margin` (fraction of the frame height) below the top
 * edge — the rotunda large and high, sky trimmed, and a generous foreground of water under the thumb.
 */
export const CAMERA = {
  hero: {
    pos: [-0.6, 1.9, 34.5], target: [-1.1, 3.95, 0.0], fitWidth: 28.3, fitHeight: 13.6, minWidth: 24,
    portrait: { from: 1.0, to: 0.62, width: 16.4, top: [0.0, CANOPY.crown.top, CANOPY.crown.topR], margin: 0.11 },
  },
  /** closest dolly position (scroll moves hero → near). You can never pull back further than hero. */
  near: { pos: [0.6, 1.15, 12.5], target: [0.0, 2.6, 0.0] },
} as const;

/** The square patch of water that is physically simulated (world XZ). Outside it the sea is procedural. */
export const SIM_DOMAIN = { minX: -20, minZ: -12, size: 40 };

// ---------------------------------------------------------------------------------------------
// Bathymetry + solids (analytic; mirrored in GLSL by core/glsl.ts → FLOOR_GLSL)
// ---------------------------------------------------------------------------------------------

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Height (y) of the solid floor under the water at world (x, z). Stage top = 0, pool floor = -poolDepth. */
export function floorHeight(x: number, z: number): number {
  const r = Math.hypot(x, z);
  return -STAGE.poolDepth * smooth(STAGE.radius, STAGE.radius + STAGE.lipWidth, r);
}

export type Obstacle =
  | { kind: 'circle'; x: number; z: number; r: number }
  | { kind: 'box'; x: number; z: number; hx: number; hz: number; rot: number }
  /** annular wall segment between polar angles a0..a1 (degrees), radii r0..r1 */
  | { kind: 'arc'; r0: number; r1: number; a0: number; a1: number };

/** Solid footprints at water level — water and spray must not pass through these. */
export function obstacles(): Obstacle[] {
  const list: Obstacle[] = [
    { kind: 'circle', x: COLUMN.x, z: COLUMN.z, r: COLUMN.baseRadius },
    { kind: 'box', x: PIER.x, z: PIER.z, hx: PIER.sx / 2, hz: PIER.sz / 2, rot: 0 },
    {
      kind: 'arc',
      r0: ROTUNDA.lower.r,
      r1: ROTUNDA.lower.r + ROTUNDA.wallThickness,
      a0: ROTUNDA.arcStart,
      a1: ROTUNDA.arcEnd,
    },
  ];
  // arcade wall, minus its openings
  const halfT = ARCADE.thickness / 2;
  let a = ARCADE.aStart;
  const ops = [...ARCADE.openings].sort((p, q) => p.a - q.a);
  for (const o of ops) {
    const halfA = (o.width / 2 / ARCADE.r) / DEG;
    if (o.a - halfA > a) list.push({ kind: 'arc', r0: ARCADE.r - halfT, r1: ARCADE.r + halfT, a0: a, a1: o.a - halfA });
    a = o.a + halfA;
  }
  if (a < ARCADE.aEnd) list.push({ kind: 'arc', r0: ARCADE.r - halfT, r1: ARCADE.r + halfT, a0: a, a1: ARCADE.aEnd });
  for (const k of ROCKS) list.push({ kind: 'circle', x: k.x, z: k.z, r: k.r * 0.82 });
  return list;
}
