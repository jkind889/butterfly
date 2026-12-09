import { SIM_DOMAIN, WATER_LEVEL } from '../core/layout';
import type { Ctx, Impulse, Module, Stroke, WaterAPI } from '../core/types';
import { Reflection } from './reflection';
import { WaterSim } from './sim';
import { Surface } from './surface';

/**
 * WATER — GPU shallow-water simulation of the flooded stage + the reflective surface that shows it.
 * See sim.ts / simShaders.ts for the solver, surface*.ts for shading, params.ts for every tuning knob.
 */
export default function createWater(): Module {
  let sim: WaterSim;
  let refl: Reflection;
  let surface: Surface;

  return {
    name: 'water',
    init(ctx: Ctx) {
      sim = new WaterSim(ctx);
      refl = new Reflection(ctx);
      surface = new Surface(ctx, sim, refl, { u: sim.swellU, c: sim.swellC });
      ctx.u.waterState.value = sim.exported.texture;
      ctx.u.waterCaustics.value = sim.caustics.texture;
      ctx.u.waterBounds.value.set(SIM_DOMAIN.minX, SIM_DOMAIN.minZ, 1 / SIM_DOMAIN.size, WATER_LEVEL);

      const api: WaterAPI = {
        level: WATER_LEVEL,
        domain: { ...SIM_DOMAIN, res: sim.N },
        splats: sim.splats,
        addStroke: (s: Stroke) => sim.addStroke(s),
        addImpulse: (i: Impulse) => sim.addImpulse(i),
        heightAt: (x: number, z: number) => sim.heightAt(x, z),
      };
      ctx.water = api;
      // Kicks are normally turned into strokes by the splash module's interaction layer. When that module is absent
      // (disabled, failed, `?off=splash`), the water still answers a kick with the same body motion — so the wave is
      // never lost with the spray.
      ctx.bus.on('kick', (k) => {
        if (ctx.splash) return;
        const l = Math.hypot(k.dx, k.dz) || 1;
        const dx = k.dx / l, dz = k.dz / l;
        const p = Math.max(0, Math.min(1, k.power));
        const speed = Math.min(11.5, Math.max(2, k.speed));
        const a0 = -0.6, a1 = 1.5, n = 6;
        for (let i = 0; i < n; i++) {
          const s0 = a0 + ((a1 - a0) * i) / n, s1 = a0 + ((a1 - a0) * (i + 1)) / n;
          sim.addStroke({ ax: k.x + dx * s0, az: k.z + dz * s0, bx: k.x + dx * s1, bz: k.z + dz * s1, radius: 0.32, vx: dx * speed, vz: dz * speed, power: p });
        }
        sim.addImpulse({ x: k.x + dx * 0.9, z: k.z + dz * 0.9, radius: 0.7, dh: 0.05 * p, dvx: dx * speed * 0.35 * p, dvz: dz * speed * 0.35 * p, foam: 0.25 * p });
        sim.addImpulse({ x: k.x - dx * 0.2, z: k.z - dz * 0.2, radius: 0.45, dh: -0.06 * p, foam: 0.3 * p });
      });
      (window as any).__water = { sim, refl, surface };
    },
    update(dt: number) {
      sim.update(dt);
    },
    prePass() {
      refl.render();
    },
    resize() {
      refl.resize();
      surface.setReflection(refl);
    },
    dispose() {
      sim.dispose();
      refl.dispose();
      surface.dispose();
    },
  };
}
