import * as THREE from 'three';
import type { Ctx, Module, SplashAPI } from '../core/types';

/**
 * PLACEHOLDER — replaced by the splash + interaction module's real implementation.
 * Maps the primary pointer to water strokes and forwards scripted kicks, so the water can be exercised.
 */
export default function createSplash(): Module {
  return {
    name: 'splash',
    init(ctx: Ctx) {
      const api: SplashAPI = { emit() {}, activeCount: 0 };
      ctx.splash = api;

      const p = new THREE.Vector3();
      let last: { x: number; z: number; t: number } | null = null;
      const move = (e: PointerEvent) => {
        if (ctx.rig.gesturing || !ctx.pickWater(e.clientX, e.clientY, p)) { last = null; return; }
        const now = performance.now() / 1000;
        if (last) {
          const dt = Math.max(1 / 240, now - last.t);
          ctx.water?.addStroke({ ax: last.x, az: last.z, bx: p.x, bz: p.z, radius: 0.35, vx: (p.x - last.x) / dt, vz: (p.z - last.z) / dt, power: e.buttons ? 1 : 0.45 });
        }
        last = { x: p.x, z: p.z, t: now };
      };
      ctx.canvas.addEventListener('pointermove', move);
      ctx.canvas.addEventListener('pointerleave', () => (last = null));
      ctx.bus.on('kick', (k) => {
        const len = 1.4;
        ctx.water?.addStroke({ ax: k.x, az: k.z, bx: k.x + k.dx * len, bz: k.z + k.dz * len, radius: 0.4, vx: k.dx * k.speed, vz: k.dz * k.speed, power: k.power });
        api.emit({ kind: 'fan', x: k.x, z: k.z, dirX: k.dx, dirZ: k.dz, speed: k.speed, power: k.power });
      });
    },
  };
}
