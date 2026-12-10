import { WATER_LEVEL } from '../core/layout';
import type { Ctx, Effect, Module, SplashAPI, SplashEmit } from '../core/types';
import { SPLASH } from './config';
import { Interaction } from './interact';
import { Landing } from './landing';
import { FluidRenderer } from './render';
import { Choreo, kickResponse } from './kick';
import { EM, ParticleSim } from './sim';

/**
 * SPLASH — airborne water and the pointer as a hand/foot in the pool.
 *   sim.ts       GPU particle state + procedural emission of coherent sheets / crowns / spray / mist
 *   landing.ts   landed particles → water.splats (Δη, Δv, foam)
 *   render.ts    screen-space fluid surface + lit mist, as post effect 100
 *   interact.ts  gestures → strokes, kicks, stomps
 */
export default function createSplash(): Module {
  let sim: ParticleSim;
  let choreo: Choreo;
  let landing: Landing | null = null;
  let fluid: FluidRenderer;
  let interaction: Interaction;
  let effect: Effect;
  let attractDone = false;
  let attractAllowed = false;

  return {
    name: 'splash',
    init(ctx: Ctx) {
      sim = new ParticleSim(ctx);
      choreo = new Choreo(ctx, sim);
      const N = sim.count;
      const surfaceY = (x: number, z: number) => ctx.water?.heightAt(x, z) ?? WATER_LEVEL;

      const api: SplashAPI = {
        get activeCount() { return sim.liveEstimate; },
        emit(e: SplashEmit) {
          const p = Math.max(0, Math.min(1, e.power));
          const y = surfaceY(e.x, e.z);
          const l = Math.hypot(e.dirX, e.dirZ) || 1;
          const dirX = e.dirX / l, dirZ = e.dirZ / l;
          if (e.kind === 'fan') {
            // same sizing as a kick of that body speed, without driving a foot through the water
            const { size, launch } = kickResponse(e.speed, p);
            choreo.kick(e.x, e.z, dirX, dirZ, launch, size, false);
          } else if (e.kind === 'crown') {
            const C = SPLASH.crown;
            choreo.crown(e.x, e.z, e.speed * C.speedGain * (0.7 + 0.3 * p), p, e.width ?? C.radius);
          } else {
            const speed = Math.max(1, e.speed);
            sim.emit({ type: EM.SPRAY, count: N * 0.03 * (0.3 + 0.7 * p), x: e.x, y, z: e.z, width: e.width ?? 0.3, dirX, dirZ, speed, power: p, e3: [0.75, 0.5, 0, 0] }, 2.5);
          }
        },
      };
      ctx.splash = api;
      Object.defineProperty(api, '_debug', { value: { sim, SPLASH, get landing() { return landing; }, get fluid() { return fluid; }, get interaction() { return interaction; } }, enumerable: false });

      if (ctx.water) {
        landing = new Landing(ctx, sim);
        ctx.water.splats.add(landing.points);
      }
      fluid = new FluidRenderer(ctx, sim);
      effect = {
        name: 'splash',
        order: 100,
        enabled: false,
        render: (io) => fluid.render(io),
        resize: (w, h) => fluid.resize(w, h),
      };
      ctx.pipeline.addEffect(effect);
      interaction = new Interaction(ctx, sim, choreo);

      // one unprompted kick after the reveal; automated captures (navigator.webdriver) opt in with ?attract
      const params = new URLSearchParams(location.search);
      attractAllowed = !ctx.reducedMotion && (!navigator.webdriver || params.has('attract'));
    },

    update(dt: number, ctx: Ctx) {
      interaction.update();
      if (attractAllowed && !attractDone && ctx.clock.time > SPLASH.attract.at) {
        attractDone = true;
        if (!interaction.interacted) {
          const a = SPLASH.attract;
          ctx.bus.emit('kick', { x: a.x, z: a.z, dx: a.dx, dz: a.dz, speed: a.speed, power: 1 });
        }
      }
      choreo.update(ctx.clock.time);
      const ran = sim.update(dt);
      landing?.sync(ran);
      effect.enabled = (ran || sim.active) && !(globalThis as { __splashHide?: boolean }).__splashHide;
    },

    dispose() {
      sim.dispose();
    },
  };
}
