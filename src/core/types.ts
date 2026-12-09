import type * as THREE from 'three';
import type { Pipeline } from './pipeline';
import type { Rig } from './rig';

/** Render layers. Lights must call `light.layers.enableAll()` so they affect every layer. */
export const LAYER_WORLD = 0; // opaque world: set, rocks, sky dome, cloth. Rendered first, and into reflections.
export const LAYER_WATER = 1; // the water surface. Rendered second, on top of a copy of the world pass.
export const LAYER_FX = 2; //    never rendered by the pipeline; modules draw these themselves.

export type PresetName = 'lilac' | 'coral';

export interface Quality {
  tier: 'low' | 'mid' | 'high';
  /** max device pixel ratio the renderer may use (the pipeline may drop below it adaptively) */
  dpr: number;
  /** side of the square water simulation grid */
  simRes: number;
  /** side of the square particle state texture (count = side²) */
  particleSide: number;
  shadowRes: number;
  /** planar reflection resolution relative to the drawing buffer */
  reflectionScale: number;
  volumetrics: boolean;
  mobile: boolean;
}

type U<T> = { value: T };

/**
 * Shared uniforms: ONE object per value, shared by reference between every material that uses it.
 * The owner mutates `.value` (or the Vector/Color in place) once per frame; everyone else only reads.
 * Use them directly:  new ShaderMaterial({ uniforms: { uSunDir: ctx.u.sunDir, uTime: ctx.u.time } })
 */
export interface SharedUniforms {
  // ---- owner: core
  time: U<number>; //                    seconds of simulated time (stops while paused)
  resolution: U<THREE.Vector2>; //        drawing-buffer size in pixels
  cameraPos: U<THREE.Vector3>;
  cameraNear: U<number>;
  cameraFar: U<number>;
  viewMatrix: U<THREE.Matrix4>; //        world → view   (main camera)
  viewInverse: U<THREE.Matrix4>; //       view → world
  projMatrix: U<THREE.Matrix4>;
  projInverse: U<THREE.Matrix4>;
  sceneColor: U<THREE.Texture | null>; // linear HDR colour of the opaque world pass (no water) — for refraction
  sceneDepth: U<THREE.Texture | null>; // depth texture of the opaque world pass

  // ---- owner: light  (everything is linear, HDR; colours already include their intensity)
  sunDir: U<THREE.Vector3>; //            unit vector pointing FROM the scene TOWARD the sun
  sunColor: U<THREE.Color>;
  skyZenith: U<THREE.Color>;
  skyHorizon: U<THREE.Color>;
  ambientSky: U<THREE.Color>; //          hemisphere irradiance from above
  ambientGround: U<THREE.Color>; //       … and bounced from below
  fogColor: U<THREE.Color>;
  fogDensity: U<number>;
  waterTint: U<THREE.Color>; //           colour of the shallow water body / what it does to the floor
  waterDeep: U<THREE.Color>; //           colour of the deep pool and sea
  wind: U<THREE.Vector3>; //              world-space wind velocity in m/s, gusting over time
  exposure: U<number>;
  envMap: U<THREE.Texture | null>; //     sky radiance, equirect or PMREM, for cheap glossy reflections
  sunShadowMap: U<THREE.Texture | null>;
  sunShadowMatrix: U<THREE.Matrix4>; //   world → shadow-map UV+depth (see core/shadow.ts)
  /** 0 → 1 progress of the current preset blend; `presetMix` = 0 for lilac, 1 for coral */
  presetMix: U<number>;

  // ---- owner: water
  waterState: U<THREE.Texture | null>; // RGBA float: r = η surface elevation above rest level (m), g = vx, b = vz (m/s), a = foam 0..1
  waterBounds: U<THREE.Vector4>; //       (minX, minZ, 1/size, restLevel)
  waterCaustics: U<THREE.Texture | null>; // R: light focusing factor over the sim domain (1 = neutral), same UVs as waterState
}

export interface Stroke {
  /** a solid body (foot, hand) swept through the water from (ax,az) to (bx,bz) during this frame */
  ax: number; az: number; bx: number; bz: number;
  /** body radius in metres */
  radius: number;
  /** body velocity, m/s */
  vx: number; vz: number;
  /** 0..1 — how hard/deep the body digs in */
  power: number;
}

export interface Impulse {
  x: number; z: number; radius: number;
  /** change in surface elevation (m), +up */
  dh?: number;
  /** change in horizontal velocity (m/s) */
  dvx?: number; dvz?: number;
  /** radial outward velocity kick (m/s) — a stomp */
  radial?: number;
  foam?: number;
}

export interface WaterAPI {
  /** rest level of the surface (y) */
  readonly level: number;
  readonly domain: { minX: number; minZ: number; size: number; res: number };
  /**
   * Anything added to this scene is drawn additively into the simulation's forcing buffer once per frame.
   * Output colour = (Δη m, Δvx m/s, Δvz m/s, Δfoam). Compute clip position with `waterClip(xz)` from WATER_GLSL
   * (no camera involved), set `frustumCulled = false`, use additive blending, no depth test.
   * This is how spray lands back in the pool and how cloth hems drag ripples.
   */
  readonly splats: THREE.Scene;
  addStroke(s: Stroke): void;
  addImpulse(i: Impulse): void;
  /** CPU estimate of the surface height (y) at a point; may lag a few frames. Returns `level` if unknown. */
  heightAt(x: number, z: number): number;
}

export interface SplashEmit {
  /** fan: a thrown sheet in a direction (kick / hand sweep). crown: radial ring (stomp). spray: loose droplets. */
  kind: 'fan' | 'crown' | 'spray';
  x: number; z: number;
  /** horizontal unit direction of the throw (ignored for crown) */
  dirX: number; dirZ: number;
  /** speed of the body that hit the water, m/s */
  speed: number;
  /** 0..1 overall energy */
  power: number;
  /** lateral width of the emitter in metres */
  width?: number;
}

export interface SplashAPI {
  emit(e: SplashEmit): void;
  readonly activeCount: number;
}

export interface KickEvent { x: number; z: number; dx: number; dz: number; speed: number; power: number }

export interface Events {
  preset: PresetName;
  resize: { width: number; height: number; dpr: number };
  /** scripted kick (debug API, keyboard, attract mode). The interaction module turns it into strokes + spray. */
  kick: KickEvent;
  pause: boolean;
}

export interface Bus {
  on<K extends keyof Events>(type: K, fn: (e: Events[K]) => void): () => void;
  emit<K extends keyof Events>(type: K, e: Events[K]): void;
}

export interface Ctx {
  canvas: HTMLCanvasElement;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: Quality;
  u: SharedUniforms;
  pipeline: Pipeline;
  rig: Rig;
  bus: Bus;
  /** drawing-buffer size in pixels */
  size: { width: number; height: number; dpr: number };
  clock: { time: number; dt: number; frame: number; paused: boolean };
  preset: PresetName;
  reducedMotion: boolean;
  /** Intersect a pointer position (CSS client coords) with the rest water plane. Returns false if it misses. */
  pickWater(clientX: number, clientY: number, out: THREE.Vector3): boolean;
  // module APIs, present once that module has initialised
  water?: WaterAPI;
  splash?: SplashAPI;
}

export interface Module {
  name: string;
  init(ctx: Ctx): void | Promise<void>;
  /** simulation step; `dt` is clamped (≤ 1/30 s) and is 0 never — update is skipped while paused */
  update?(dt: number, ctx: Ctx): void;
  /** offscreen renders that must happen before the main scene render (reflections, shadow passes, …) */
  prePass?(ctx: Ctx): void;
  resize?(ctx: Ctx): void;
  dispose?(): void;
}

export interface EffectIO {
  renderer: THREE.WebGLRenderer;
  /** linear HDR colour from the previous stage */
  input: THREE.Texture;
  /** render here. `null` = the canvas (only the last effect gets null). */
  output: THREE.WebGLRenderTarget | null;
  ctx: Ctx;
}

/**
 * A full-screen post effect. Effects run in ascending `order` after the water pass:
 *   100 splash composite · 200 volumetric light · 300 bloom · 1000 output (tone-map + sRGB, built in; replaceable by name)
 * Scene depth incl. water is `ctx.pipeline.main.depthTexture`.
 */
export interface Effect {
  name: string;
  order: number;
  enabled?: boolean;
  render(io: EffectIO): void;
  resize?(width: number, height: number): void;
}
