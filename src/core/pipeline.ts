import * as THREE from 'three';
import { FULLSCREEN_VERT } from './glsl';
import { LAYER_WATER, LAYER_WORLD, type Ctx, type Effect, type Module } from './types';

/** Draws one material over the whole target with a single oversized triangle. */
export class FullscreenPass {
  private static geo: THREE.BufferGeometry | null = null;
  private static cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private mesh: THREE.Mesh;

  constructor(material?: THREE.Material) {
    if (!FullscreenPass.geo) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
      FullscreenPass.geo = g;
    }
    this.mesh = new THREE.Mesh(FullscreenPass.geo, material);
    this.mesh.frustumCulled = false;
  }

  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null, material?: THREE.Material) {
    if (material) this.mesh.material = material;
    renderer.setRenderTarget(target);
    renderer.render(this.mesh, FullscreenPass.cam);
  }
}

/** HDR colour target; pass `depth: true` to attach a sampleable depth texture. */
export function makeTarget(width: number, height: number, opts: { depth?: boolean; samples?: number; type?: THREE.TextureDataType; filter?: THREE.MagnificationTextureFilter } = {}) {
  const rt = new THREE.WebGLRenderTarget(Math.max(1, width), Math.max(1, height), {
    type: opts.type ?? THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: opts.filter ?? THREE.LinearFilter,
    magFilter: opts.filter ?? THREE.LinearFilter,
    depthBuffer: !!opts.depth,
    stencilBuffer: false,
    samples: opts.samples ?? 0,
    generateMipmaps: false,
  });
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  if (opts.depth) {
    const dt = new THREE.DepthTexture(Math.max(1, width), Math.max(1, height));
    dt.type = THREE.UnsignedIntType;
    dt.minFilter = dt.magFilter = THREE.NearestFilter;
    rt.depthTexture = dt;
  }
  return rt;
}

/**
 * Frame flow
 *   1. module.prePass()                      reflections, shadow passes, sims that render
 *   2. world pass   (LAYER_WORLD) → opaque   linear HDR + depth              → ctx.u.sceneColor / sceneDepth
 *   3. copy opaque → main (colour + depth), then water pass (LAYER_WATER) on top → main
 *   4. effects in ascending order, ping-ponging HDR targets; the last one ('output', order 1000) writes the canvas
 */
export class Pipeline {
  opaque!: THREE.WebGLRenderTarget;
  main!: THREE.WebGLRenderTarget;
  private ping!: THREE.WebGLRenderTarget;
  private pong!: THREE.WebGLRenderTarget;
  private effects: Effect[] = [];
  private fsq = new FullscreenPass();
  private copyMat: THREE.ShaderMaterial;
  private outputMat: THREE.ShaderMaterial;
  private clearColor = new THREE.Color(0, 0, 0);

  constructor(private ctx: Ctx) {
    this.copyMat = new THREE.ShaderMaterial({
      uniforms: { tColor: { value: null }, tDepth: { value: null } },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tColor; uniform sampler2D tDepth; varying vec2 vUv;
        void main(){ gl_FragColor = texture2D(tColor, vUv); gl_FragDepth = texture2D(tDepth, vUv).r; }`,
      depthTest: true,
      depthWrite: true,
      depthFunc: THREE.AlwaysDepth,
      toneMapped: false,
    });
    this.outputMat = new THREE.ShaderMaterial({
      uniforms: { tColor: { value: null }, uExposure: ctx.u.exposure },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tColor; uniform float uExposure; varying vec2 vUv;
        vec3 aces(vec3 x){ return clamp((x * (2.51 * x + .03)) / (x * (2.43 * x + .59) + .14), 0., 1.); }
        void main(){
          vec3 c = texture2D(tColor, vUv).rgb * uExposure;
          c = aces(c);
          c = pow(c, vec3(1. / 2.2));
          gl_FragColor = vec4(c, 1.);
        }`,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    // Default final stage. Replace it by adding an effect with the same name ('output').
    this.addEffect({
      name: 'output',
      order: 1000,
      render: ({ renderer, input, output }) => {
        this.outputMat.uniforms.tColor.value = input;
        this.fsq.render(renderer, output, this.outputMat);
      },
    });
    this.resize();
  }

  /** Adds an effect; an existing effect with the same name is replaced. */
  addEffect(effect: Effect) {
    this.effects = this.effects.filter((e) => e.name !== effect.name);
    this.effects.push(effect);
    this.effects.sort((a, b) => a.order - b.order);
    effect.resize?.(this.ctx.size.width, this.ctx.size.height);
  }

  getEffect(name: string) {
    return this.effects.find((e) => e.name === name);
  }

  resize() {
    const { width, height } = this.ctx.size;
    for (const rt of [this.opaque, this.main, this.ping, this.pong]) {
      rt?.depthTexture?.dispose();
      rt?.dispose();
    }
    this.opaque = makeTarget(width, height, { depth: true });
    this.main = makeTarget(width, height, { depth: true });
    this.ping = makeTarget(width, height);
    this.pong = makeTarget(width, height);
    this.ctx.u.sceneColor.value = this.opaque.texture;
    this.ctx.u.sceneDepth.value = this.opaque.depthTexture;
    for (const e of this.effects) e.resize?.(width, height);
  }

  render(modules: Module[]) {
    const { ctx } = this;
    const { renderer, scene, camera } = ctx;

    for (const m of modules) m.prePass?.(ctx);

    // 2 — opaque world
    renderer.autoClear = true;
    renderer.setClearColor(this.clearColor, 1);
    camera.layers.set(LAYER_WORLD);
    renderer.setRenderTarget(this.opaque);
    renderer.render(scene, camera);

    // 3 — copy, then water on top
    this.copyMat.uniforms.tColor.value = this.opaque.texture;
    this.copyMat.uniforms.tDepth.value = this.opaque.depthTexture;
    this.fsq.render(renderer, this.main, this.copyMat);
    renderer.autoClear = false;
    camera.layers.set(LAYER_WATER);
    const bg = scene.background;
    scene.background = null;
    renderer.setRenderTarget(this.main);
    renderer.render(scene, camera);
    scene.background = bg;
    renderer.autoClear = true;
    camera.layers.set(LAYER_WORLD);

    // 4 — effects
    const active = this.effects.filter((e) => e.enabled !== false);
    let input: THREE.Texture = this.main.texture;
    let flip = false;
    for (let i = 0; i < active.length; i++) {
      const last = i === active.length - 1;
      const output = last ? null : flip ? this.pong : this.ping;
      active[i].render({ renderer, input, output, ctx });
      if (output) {
        input = output.texture;
        flip = !flip;
      }
    }
    renderer.setRenderTarget(null);
  }
}
