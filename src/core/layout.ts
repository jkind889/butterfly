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
  /** radial width of the slope from stage top (y=0) down to the pool floor */
  lipWidth: 1.5,
  /** pool / sea floor is at y = -poolDepth */
  poolDepth: 0.85,
};

/** Rotunda (the curved back wall with three stepped stages). */
export const ROTUNDA = {
  /** wall arc, polar degrees (see convention above) */
  arcStart: -120,
  arcEnd: 115,
  wallThickness: 0.6,
  /** stage 1 — blind arcade (recessed arched niches with thin gold trim, slim pilasters) */
  lower: { r: 7.5, y0: 0, y1: 3.8, bays: 20 },
  cornice1: { y0: 3.8, y1: 4.1 },
  /** stage 2 — lower window gallery (real openings: sky and sunlight pass through) */
  gallery1: { r: 7.2, y0: 4.1, y1: 6.0 },
  cornice2: { y0: 6.0, y1: 6.25 },
  /** stage 3 — upper window gallery, stepped further in toward the oculus */
  gallery2: { r: 6.3, y0: 6.25, y1: 7.9 },
};

/** The massive annular roof slab with the open oculus. */
export const CANOPY = {
  innerR: 4.2,
  outerR: 12.0,
  y0: 7.9,
  y1: 9.3,
  /** smaller raised ring on top (stepped silhouette) */
  crown: { innerR: 4.2, outerR: 7.2, y0: 9.3, y1: 10.0 },
};

/** Smooth cylindrical column carrying the canopy, front-right. */
export const COLUMN = { x: 7.7, z: 7.85, radius: 1.2, baseRadius: 1.42, baseHeight: 0.9 };

/** Rectangular pier carrying the canopy, front-left (stands at the stage edge, in the water). */
export const PIER = { x: -6.9, z: 9.0, sx: 1.3, sz: 1.6 };

/** Curved outer arcade on the left: follows the canopy rim from the pier round to the side. */
export const ARCADE = {
  r: 11.3,
  aStart: -142,
  aEnd: -96,
  thickness: 0.85,
  /** two tall round-headed openings with gold-leaf reveals */
  openings: [
    { a: -131, width: 2.1, height: 6.1 },
    { a: -110, width: 2.1, height: 6.1 },
  ],
};

/** Approximate rock masses: footprint circles + peak height. Used for collision and as a brief for the set. */
export const ROCKS = [
  { name: 'cliff-right', x: 12.6, z: 5.2, r: 4.4, h: 8.6 },
  { name: 'shelf-right-front', x: 11.6, z: 12.6, r: 3.6, h: 3.3 },
  { name: 'mass-left-front', x: -15.6, z: 9.4, r: 5.2, h: 5.6 },
  { name: 'mass-left-back', x: -13.2, z: -2.6, r: 3.2, h: 3.6 },
  { name: 'boulder-right', x: 5.4, z: 4.3, r: 0.75, h: 0.6 },
  { name: 'boulder-left', x: -5.9, z: 0.4, r: 0.6, h: 0.5 },
];

/** Curtain rails: fabric is pinned along a→b and hangs `drop` metres. Owned by the cloth module. */
export const CURTAINS = [
  { name: 'left', a: [-6.55, 4.0, 3.7], b: [-8.3, 4.0, 5.7], drop: 4.0 },
  { name: 'arcade', a: [-9.35, 6.6, 6.4], b: [-8.0, 6.6, 8.1], drop: 6.2 },
  { name: 'right', a: [6.5, 4.0, 3.2], b: [7.2, 4.0, 4.6], drop: 3.9 },
] as const;

/** Hero composition: reproduces the wide reference frame. `fitWidth` metres must fit across the frame at the target. */
export const CAMERA = {
  hero: { pos: [0.0, 1.55, 31.0], target: [0.2, 4.15, 0.0], fitWidth: 33.5 },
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
