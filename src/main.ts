import * as THREE from 'three';
import './ui/style.css';
import { CAMERA, SIM_DOMAIN, WATER_LEVEL } from './core/layout';
import { Pipeline } from './core/pipeline';
import { detectQuality } from './core/quality';
import { Rig } from './core/rig';
import type { Bus, Ctx, Events, KickEvent, Module, PresetName, SharedUniforms } from './core/types';
import { initUI } from './ui/ui';

const params = new URLSearchParams(location.search);
const off = new Set((params.get('off') ?? '').split(',').filter(Boolean));
// `?wallpaper`: the page is being shown as a desktop wallpaper (see wallpaper/). No interface; the host app feeds the
// pointer in through `__imago.pointer` and sets the frame-rate cap and run state.
const wallpaper = params.has('wallpaper');
if (wallpaper) document.documentElement.dataset.wallpaper = '';

function createBus(): Bus {
  const map = new Map<string, Set<(e: any) => void>>();
  return {
    on(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type)!.add(fn);
      return () => map.get(type)!.delete(fn);
    },
    emit(type, e) {
      map.get(type)?.forEach((fn) => fn(e));
    },
  };
}

function createUniforms(camera: THREE.PerspectiveCamera): SharedUniforms {
  // Defaults approximate the lilac daylight look so every module renders sensibly before the light module lands.
  return {
    time: { value: 0 },
    resolution: { value: new THREE.Vector2(1, 1) },
    cameraPos: { value: camera.position },
    cameraNear: { value: camera.near },
    cameraFar: { value: camera.far },
    viewMatrix: { value: camera.matrixWorldInverse },
    viewInverse: { value: camera.matrixWorld },
    projMatrix: { value: camera.projectionMatrix },
    projInverse: { value: camera.projectionMatrixInverse },
    sceneColor: { value: null },
    sceneDepth: { value: null },
    sunDir: { value: new THREE.Vector3(-0.55, 0.62, 0.42).normalize() },
    sunColor: { value: new THREE.Color(3.4, 3.15, 2.9) },
    skyZenith: { value: new THREE.Color(0.11, 0.42, 0.74) },
    skyHorizon: { value: new THREE.Color(0.55, 0.8, 0.92) },
    ambientSky: { value: new THREE.Color(0.42, 0.5, 0.78) },
    ambientGround: { value: new THREE.Color(0.3, 0.3, 0.46) },
    fogColor: { value: new THREE.Color(0.6, 0.78, 0.9) },
    fogDensity: { value: 0.006 },
    waterTint: { value: new THREE.Color(0.55, 0.78, 0.9) },
    waterDeep: { value: new THREE.Color(0.02, 0.16, 0.34) },
    wind: { value: new THREE.Vector3(1.2, 0, 0.5) },
    exposure: { value: 1.0 },
    envMap: { value: null },
    sunShadowMap: { value: null },
    sunShadowMatrix: { value: new THREE.Matrix4() },
    presetMix: { value: 0 },
    waterState: { value: null },
    waterBounds: { value: new THREE.Vector4(SIM_DOMAIN.minX, SIM_DOMAIN.minZ, 1 / SIM_DOMAIN.size, WATER_LEVEL) },
    waterCaustics: { value: null },
  };
}

async function boot() {
  const canvas = document.getElementById('stage') as HTMLCanvasElement;
  const fallback = document.getElementById('fallback')!;
  const veil = document.getElementById('veil')!;

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance', stencil: false });
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) throw new Error('float render targets unavailable');
  } catch (err) {
    console.error(err);
    fallback.hidden = false;
    veil.classList.add('gone');
    return;
  }
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // the pipeline's output effect does tone-mapping + encoding
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.info.autoReset = false;

  const quality = detectQuality();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.3, 1200);
  camera.position.set(CAMERA.hero.pos[0], CAMERA.hero.pos[1], CAMERA.hero.pos[2]);
  const scene = new THREE.Scene();
  const bus = createBus();
  const u = createUniforms(camera);
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -WATER_LEVEL);

  const ctx = {
    canvas, renderer, scene, camera, quality, u, bus,
    size: { width: 1, height: 1, dpr: 1 },
    clock: { time: 0, dt: 1 / 60, frame: 0, paused: false },
    preset: (params.get('preset') === 'coral' ? 'coral' : 'lilac') as PresetName,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    pickWater(clientX: number, clientY: number, out: THREE.Vector3) {
      const rect = canvas.getBoundingClientRect();
      ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      const hit = raycaster.ray.intersectPlane(waterPlane, out);
      return !!hit && raycaster.ray.origin.distanceTo(out) < 140;
    },
  } as Ctx;
  u.presetMix.value = ctx.preset === 'coral' ? 1 : 0;

  // Adaptive resolution: `resScale` drops when frames run long and recovers when there is headroom.
  let resScale = 1;
  const measure = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, quality.dpr) * resScale;
    const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    ctx.size.width = w;
    ctx.size.height = h;
    ctx.size.dpr = dpr;
    renderer.setPixelRatio(1);
    renderer.setSize(w, h, false);
    u.resolution.value.set(w, h);
  };
  measure();
  ctx.rig = new Rig(ctx);
  ctx.pipeline = new Pipeline(ctx);

  // ---- modules (order = init order = update order) -------------------------------------------------
  const loaders: Array<[string, () => Promise<{ default: () => Module }>]> = [
    ['light', () => import('./light/index')],
    ['set', () => import('./set/index')],
    ['water', () => import('./water/index')],
    ['splash', () => import('./splash/index')],
    ['cloth', () => import('./cloth/index')],
  ];
  const modules: Module[] = [];
  const failed: string[] = [];
  for (const [name, load] of loaders) {
    if (off.has(name)) continue;
    try {
      const mod = (await load()).default();
      await mod.init(ctx);
      modules.push(mod);
    } catch (err) {
      failed.push(name);
      console.error(`[imago] module "${name}" failed to initialise`, err);
    }
  }

  const resize = () => {
    measure();
    ctx.rig.update(0);
    ctx.pipeline.resize();
    for (const m of modules) m.resize?.(ctx);
    bus.emit('resize', { ...ctx.size });
  };
  new ResizeObserver(resize).observe(canvas);

  const setPreset = (name: PresetName) => {
    if (ctx.preset === name) return;
    ctx.preset = name;
    document.documentElement.dataset.preset = name;
    bus.emit('preset', name);
  };
  document.documentElement.dataset.preset = ctx.preset;
  const setPaused = (p: boolean) => {
    ctx.clock.paused = p;
    bus.emit('pause', p);
  };

  // One module throwing must never take the whole frame down (other modules are developed in parallel).
  const broken = new Set<string>();
  const guard = (m: Module, phase: string, fn: () => void) => {
    if (broken.has(m.name)) return;
    try {
      fn();
    } catch (err) {
      broken.add(m.name);
      failed.push(`${m.name}:${phase}`);
      console.error(`[imago] module "${m.name}" threw in ${phase}; disabled`, err);
    }
  };
  const guarded: Module[] = modules.map((m) => ({ name: m.name, init() {}, prePass: m.prePass ? (c) => guard(m, 'prePass', () => m.prePass!(c)) : undefined }));

  const step = (dt: number) => {
    ctx.clock.dt = dt;
    ctx.clock.time += dt;
    ctx.clock.frame++;
    u.time.value = ctx.clock.time;
    for (const m of modules) guard(m, 'update', () => m.update?.(dt, ctx));
  };
  const render = () => {
    renderer.info.reset();
    u.cameraNear.value = camera.near;
    u.cameraFar.value = camera.far;
    ctx.pipeline.render(guarded);
  };

  let last = performance.now();
  let frames = 0;
  let fps = 60;
  let fpsT = last;
  let slow = 0;
  let fast = 0;
  let upshifts = 0; // bounded, so a machine on the edge settles instead of oscillating
  const adaptive = !navigator.webdriver && !params.has('fixed');
  /** frames per second to draw at most (0 = every display frame); `active` false stops drawing altogether */
  let fpsCap = Math.max(0, Number(params.get('fps')) || 0);
  let active = true;
  const loop = (now: number) => {
    requestAnimationFrame(loop);
    if (!active || document.hidden) { last = now; return; }
    if (fpsCap && now - last < 1000 / fpsCap - 3) return;
    const raw = Math.min(0.1, (now - last) / 1000);
    last = now;
    ctx.rig.update(raw);
    if (!ctx.clock.paused) step(Math.min(raw, 1 / 30));
    render();
    frames++;
    if (now - fpsT > 1000) {
      fps = (frames * 1000) / (now - fpsT);
      frames = 0;
      fpsT = now;
      if (adaptive) {
        // under a frame-rate cap there is no way to see headroom, so only ever step down against the cap
        const goal = fpsCap ? Math.min(60, fpsCap) : 60;
        slow = fps < goal * 0.8 ? slow + 1 : 0;
        fast = goal >= 60 && fps > 58 ? fast + 1 : 0;
        if (slow >= 2 && resScale > 0.55) { resScale = Math.max(0.55, resScale * 0.85); slow = 0; resize(); }
        else if (fast >= 8 && resScale < 1 && upshifts < 2) { resScale = Math.min(1, resScale / 0.9); fast = 0; upshifts++; resize(); }
      }
    }
    if (ctx.clock.frame === 3 || (ctx.clock.paused && frames === 3)) veil.classList.add('gone');
  };

  initUI(ctx, { setPreset, setPaused });
  if (ctx.reducedMotion) setPaused(false); // motion is the point of the piece; honour the preference by starting calm instead (modules read ctx.reducedMotion)

  // ---- debug / automation API (used by scripts/shot.mjs) -------------------------------------------
  (window as any).__imago = {
    ready: true,
    ctx,
    failed,
    modules: modules.map((m) => m.name),
    get fps() { return fps; },
    setPreset,
    setPaused,
    /** scripted kick at world (x,z) travelling along (dx,dz); speed in m/s, power 0..1 */
    kick(k: Partial<KickEvent> = {}) {
      const e: KickEvent = { x: 0, z: 6, dx: 0.3, dz: -1, speed: 7, power: 1, ...k };
      const l = Math.hypot(e.dx, e.dz) || 1;
      e.dx /= l;
      e.dz /= l;
      bus.emit('kick', e);
    },
    /** pin the camera: cam([x,y,z],[tx,ty,tz], fov?)  — cam(null) releases it */
    cam(pos: number[] | null, target?: number[], fov?: number) {
      ctx.rig.override(pos ? { pos, target: target ?? [0, 3, 0], fov } : null);
    },
    dolly(t: number) { ctx.rig.setDolly(t, true); },
    /** run the simulation forward synchronously (fixed 1/60 s steps), then draw one frame */
    advance(seconds: number) {
      const n = Math.max(1, Math.round(seconds * 60));
      for (let i = 0; i < n; i++) { ctx.rig.update(1 / 60); step(1 / 60); if (i % 2 === 1) render(); }
      render();
    },
    render,
    /** stop / resume drawing entirely (wallpaper host: desktop covered, display asleep) */
    setActive(a: boolean) { active = !!a; },
    /** cap the frame rate (0 = uncapped) */
    setFps(n: number) { fpsCap = Math.max(0, Number(n) || 0); },
    /** feed the pointer in from outside the page (the wallpaper window itself receives no mouse events) */
    pointer(type: 'move' | 'down' | 'up' | 'leave', x: number, y: number, buttons = 0) {
      const name = ({ move: 'pointermove', down: 'pointerdown', up: 'pointerup', leave: 'pointerleave' } as const)[type];
      if (!name) return;
      canvas.dispatchEvent(new PointerEvent(name, {
        bubbles: type !== 'leave', cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
        clientX: x, clientY: y, button: type === 'down' || type === 'up' ? 0 : -1, buttons,
      }));
    },
    /** rough cost of a full frame (update + render) in ms, measured over n frames with a forced GPU sync */
    bench(n = 60) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const px = new Uint8Array(4);
      const sync = () => { renderer.setRenderTarget(null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); };
      for (let i = 0; i < 5; i++) { step(1 / 60); render(); }
      sync();
      const t0 = performance.now();
      for (let i = 0; i < n; i++) { step(1 / 60); render(); }
      sync();
      return +((performance.now() - t0) / n).toFixed(2);
    },
  };

  requestAnimationFrame(loop);
}

boot();
