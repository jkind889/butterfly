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
