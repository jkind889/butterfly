import type * as THREE from 'three';
import type { Ctx } from './types';

export interface WorldFxOptions {
  /** receives light bounced off the moving water (rippling caustic light on walls and soffits). default true */
  waterBounce?: boolean;
  /** darker, glossier band near the waterline + splash-wet look. default true */
  wetness?: boolean;
}

/**
 * Hook every lit world material through this (set, rocks, cloth hardware …):
 *
 *     const plaster = enhanceMaterial(new THREE.MeshStandardMaterial({ … }), ctx);
 *
 * It patches the material (onBeforeCompile) so the surface reacts to the environment:
 * water-bounced caustic light, a wet band at the waterline, aerial perspective.
 *
 * OWNER: the light module. This scaffold version is a no-op so everyone can call it from day one.
 * Contract: returns the same material instance; safe to call once per material; must keep working
 * for MeshStandardMaterial and MeshPhysicalMaterial.
 */
export function enhanceMaterial<T extends THREE.Material>(material: T, _ctx: Ctx, _opts: WorldFxOptions = {}): T {
  return material;
}
