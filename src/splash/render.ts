import * as THREE from 'three';
import { FULLSCREEN_VERT } from '../core/glsl';
import { WATER_LEVEL } from '../core/layout';
import { FullscreenPass } from '../core/pipeline';
import { SUN_SHADOW_GLSL, sunShadowUniforms } from '../core/shadow';
import type { Ctx, EffectIO } from '../core/types';
import { SPLASH } from './config';
import { PARTICLE_GLSL, type ParticleSim } from './sim';

/** Shared vertex logic for particle sprites: fetch state, expand a camera-facing quad with a minimum pixel size. */
const SPRITE_VERT = /* glsl */ `
uniform sampler2D tPos, tVel, tAux;
uniform float uSide, uMinPx, uFocal, uFocalFull, uBeadPx;
${PARTICLE_GLSL}
out vec2 vQ;
out vec3 vCenter;
out float vRad;
out float vTrue;
out float vFlat;
out float vBlur;
void main(){
  int id = gl_InstanceID; int side = int(uSide);
  ivec2 c = ivec2(id % side, id / side);
  vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0);
  float kind = pKind(V);
  if (P.w < 0. || kind == K_MIST) { gl_Position = vec4(2., 2., 2., 1.); return; }
  float rad0 = pRad(V);
  float rad = rad0;
  // a sheet particle stands for a patch of membrane that grows as the sheet stretches, until it tears
  float memb = kind == K_SHEET ? texelFetch(tAux, c, 0).g : 1.;
  if (kind == K_SHEET) rad = clamp(memb * P.w * 1.5, rad, 0.11);
  // ropes (torn membrane) and drops streak along their motion
  vec4 vc = viewMatrix * vec4(P.xyz, 1.);
  float dist = max(0.05, -vc.z);
  // beads smaller than a pixel or so are drawn by the bead/glint pass instead (smoothing them makes cotton)
  if (kind == K_DROP && rad0 * uFocalFull / dist < uBeadPx) { gl_Position = vec4(2., 2., 2., 1.); return; }
  float rEff = max(rad, uMinPx * dist / uFocal);
  // fast drops streak a little along their motion (screen-aligned stretch keeps beads round when slow)
  vec3 vv = (viewMatrix * vec4(V.xyz, 0.)).xyz;
  vec2 sv = vv.xy; float sl = length(sv);
  vec2 ax = sl > 1e-4 ? sv / sl : vec2(1., 0.);
  float rope = kind == K_SHEET && memb < 1e-5 ? 1. : 0.;
  float stretch = 1. + min(sl * 0.004 / rEff, 0.6) * step(K_DROP - 0.5, kind) * step(kind, K_DROP + 0.5) + min(sl * 0.012 / rEff, 1.8) * rope;
  vFlat = kind == K_SHEET ? 0.35 : 0.85;
  // smoothing radius: a sheet is a smooth film, a bead stays round
  vBlur = kind == K_SHEET ? 1.25 : 0.45;
  vec2 q = position.xy;
  vec2 off = ax * (dot(q, ax) * stretch) + vec2(-ax.y, ax.x) * dot(q, vec2(-ax.y, ax.x));
  vQ = q;
  vCenter = vc.xyz;
  vRad = rEff;
  vTrue = rad0;
  // the quad sits at the sphere's front so hardware depth picks the nearest without writing gl_FragDepth
  // (writing it would disable hidden-surface removal on tile-based GPUs)
  gl_Position = projectionMatrix * vec4(vc.xyz + vec3(off * rEff, rEff * vFlat), 1.);
}`;

const LINEARIZE_GLSL = /* glsl */ `
uniform float uNear, uFar;
float linDepth(float d){ return uNear * uFar / (uFar - d * (uFar - uNear)); }
`;

function rt(w: number, h: number, type: THREE.TextureDataType, opts: { depth?: boolean; linear?: boolean; rg?: boolean } = {}) {
  const t = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type,
    format: opts.rg ? THREE.RGFormat : THREE.RedFormat,
    minFilter: opts.linear ? THREE.LinearFilter : THREE.NearestFilter,
    magFilter: opts.linear ? THREE.LinearFilter : THREE.NearestFilter,
    depthBuffer: !!opts.depth,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  t.texture.colorSpace = THREE.NoColorSpace;
  return t;
}

/**
 * Screen-space fluid rendering of the airborne water + soft lit mist on top.
 *   1. sphere sprites → linear depth (R32F, nearest surface; occluded by the scene depth)
 *   2. sprites → additive thickness (R16F, half res)
 *   3. separable bilateral smoothing of the depth (radius ∝ particle size in pixels)
 *   4. composite: normals from depth, refraction of `input`, Fresnel env reflection, HDR sun glint, thickness tint,
 *      aerated white cores, sun shadow, fog
 *   5. mist / fine spray as back-scattering points
 */
export class FluidRenderer {
  private fsq = new FullscreenPass();
  private depthRT!: THREE.WebGLRenderTarget;
  private blurA!: THREE.WebGLRenderTarget;
  private blurB!: THREE.WebGLRenderTarget;
  private thickRT!: THREE.WebGLRenderTarget;
  private shadowRT!: THREE.WebGLRenderTarget;
  private depthMat: THREE.ShaderMaterial;
  private thickMat: THREE.ShaderMaterial;
  private blurMat: THREE.ShaderMaterial;
  private compMat: THREE.ShaderMaterial;
  private mistMat: THREE.ShaderMaterial;
  private beadMat: THREE.ShaderMaterial;
  private beadScene = new THREE.Scene();
  private shadowMat: THREE.ShaderMaterial;
  private shadowScene = new THREE.Scene();
  private sprites: THREE.Mesh;
  private mist: THREE.Points;
  private spriteScene = new THREE.Scene();
  private mistScene = new THREE.Scene();
  private scale: number;
  private floatType: THREE.TextureDataType;
  private envKind = '';
  private iterations: number;
  private w = 1;
  private h = 1;
  private black = new THREE.Color(0, 0, 0);

  constructor(private ctx: Ctx, private sim: ParticleSim) {
    const gl = ctx.renderer.getContext() as WebGL2RenderingContext;
    this.floatType = gl.getExtension('EXT_color_buffer_float') ? THREE.FloatType : THREE.HalfFloatType;
    const tier = ctx.quality.tier;
    this.scale = SPLASH.render.scale[tier];
    this.iterations = 1;
    const R = SPLASH.render;

    const quad = new THREE.InstancedBufferGeometry();
    quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    quad.instanceCount = sim.count;

    const spriteUniforms = {
      tPos: { value: null as THREE.Texture | null }, tVel: { value: null as THREE.Texture | null }, tAux: { value: null as THREE.Texture | null },
      uSide: { value: sim.side }, uMinPx: { value: R.minPx[tier] }, uFocal: { value: 1 }, uFocalFull: { value: 1 }, uBeadPx: { value: R.beadPx },
      tScene: { value: null as THREE.Texture | null }, uSceneScale: { value: 1 }, uSheetT: { value: R.sheetThickness },
      uNear: ctx.u.cameraNear, uFar: ctx.u.cameraFar, uProj: ctx.u.projMatrix,
    };
    this.depthMat = new THREE.ShaderMaterial({
      uniforms: spriteUniforms,
      vertexShader: SPRITE_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tScene; uniform float uSceneScale; uniform mat4 uProj;
        ${LINEARIZE_GLSL}
        in vec2 vQ; in vec3 vCenter; in float vRad; in float vTrue; in float vFlat; in float vBlur;
        void main(){
          float d2 = dot(vQ, vQ);
          if (d2 > 1.) discard;
          vec3 vp = vCenter + vec3(0., 0., sqrt(1. - d2) * vRad * vFlat);
          float lin = -vp.z;
          float scene = linDepth(texelFetch(tScene, ivec2(gl_FragCoord.xy * uSceneScale), 0).r);
          if (lin > scene + 0.02) discard;
          gl_FragColor = vec4(lin, vRad * vBlur, 0., 1.);
        }`,
      depthTest: true,
      depthWrite: true,
    });
    this.thickMat = new THREE.ShaderMaterial({
      uniforms: spriteUniforms,
      vertexShader: SPRITE_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tScene; uniform float uSceneScale, uSheetT;
        ${LINEARIZE_GLSL}
        in vec2 vQ; in vec3 vCenter; in float vRad; in float vTrue; in float vFlat; in float vBlur;
        void main(){
          float d2 = dot(vQ, vQ);
          if (d2 > 1.) discard;
          float lin = -vCenter.z;
          float scene = linDepth(texelFetch(tScene, ivec2(gl_FragCoord.xy * uSceneScale), 0).r);
          if (lin > scene + 0.05) discard;
          // conserve water: an enlarged (distant) sprite spreads the same volume thinner, with a floor so it still reads
          float k = max((vTrue * vTrue) / (vRad * vRad), 0.08);
          // a sheet patch is a few mm of film (thinning as it stretches); drops are spheres
          float t = vFlat < 0.5 ? uSheetT * sqrt(clamp(vTrue / vRad, 0.15, 1.)) * (1. - d2) * 1.6
                                : 2. * vTrue * sqrt(1. - d2) * k;
          gl_FragColor = vec4(t, 0., 0., 1.);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    this.sprites = new THREE.Mesh(quad, this.depthMat);
    this.sprites.frustumCulled = false;
    this.spriteScene.add(this.sprites);

    const taps = R.blurTaps[tier];
    this.blurMat = new THREE.ShaderMaterial({
      defines: { TAPS: taps },
      uniforms: { tDepth: { value: null }, uDir: { value: new THREE.Vector2(1, 0) }, uFocal: { value: 1 }, uBlur: { value: R.blurRadius } },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tDepth; uniform vec2 uDir; uniform float uFocal, uBlur;
        void main(){
          ivec2 c = ivec2(gl_FragCoord.xy);
          vec2 dc = texelFetch(tDepth, c, 0).rg;
          float d = dc.r;
          if (d <= 0.) { gl_FragColor = vec4(0.); return; }
          float uWorldR = dc.g * uBlur;
          float rpx = clamp(uWorldR * uFocal / d, 1.0, 26.0);
          float stepPx = max(1.0, rpx / float(TAPS));
          float sigS = float(TAPS) * 0.55;
          float thr = uWorldR * 1.6 + d * 0.004;     // depth range treated as the same surface
          float sum = d, wsum = 1.0;
          ivec2 size = textureSize(tDepth, 0);
          // per-pixel jitter of the tap positions hides the stepping when taps are sparser than pixels
          float jit = (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) * (stepPx - 1.0);
          for (int k = -TAPS; k <= TAPS; k++) {
            if (k == 0) continue;
            ivec2 sc = clamp(c + ivec2(floor(uDir * (float(k) * stepPx + jit) + 0.5)), ivec2(0), size - 1);
            float s = texelFetch(tDepth, sc, 0).r;
            if (s <= 0.) continue;
            float dz = s - d;
            if (dz > thr) continue;                     // much further: a different surface behind
            s = max(s, d - thr);                        // narrow range: clamp what is in front
            float fk = float(k) / sigS;
            float w = exp(-fk * fk) * exp(-dz * dz / (thr * thr));
            sum += s * w; wsum += w;
          }
          gl_FragColor = vec4(sum / wsum, dc.g, 0., 1.);
        }`,
      depthTest: false,
      depthWrite: false,
    });

    this.compMat = new THREE.ShaderMaterial({
      defines: { ENV_NONE: 1 },
      uniforms: {
        tInput: { value: null }, tFluid: { value: null }, tThick: { value: null }, tScene: { value: null }, tShadow: { value: null },
        uShadowMax: { value: R.shadowMax }, uShadowOn: { value: 0 },
        tEnv: { value: null }, tEnvCube: { value: null }, uEnvFlip: { value: 1 },
        uFluidRes: { value: new THREE.Vector2(1, 1) }, uRect: { value: new THREE.Vector4(0, 0, 1, 1) },
        uNear: ctx.u.cameraNear, uFar: ctx.u.cameraFar,
        uProjInverse: ctx.u.projInverse, uViewInverse: ctx.u.viewInverse, uViewMatrix: ctx.u.viewMatrix,
        uCameraPos: ctx.u.cameraPos,
        uSunDir: ctx.u.sunDir, uSunColor: ctx.u.sunColor,
        uSkyZenith: ctx.u.skyZenith, uSkyHorizon: ctx.u.skyHorizon,
        uAmbSky: ctx.u.ambientSky, uAmbGround: ctx.u.ambientGround,
        uFogColor: ctx.u.fogColor, uFogDensity: ctx.u.fogDensity,
        uWaterTint: ctx.u.waterTint, uWaterDeep: ctx.u.waterDeep,
        uDebug: { value: Number(new URLSearchParams(location.search).get('sdebug') ?? 0) },
        uAbsorb: { value: R.absorb }, uAeration: { value: R.aeration }, uRefract: { value: R.refraction }, uGlint: { value: R.glint },
        ...sunShadowUniforms(ctx),
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D tInput, tFluid, tThick, tScene, tShadow;
        uniform float uShadowMax, uShadowOn;
        uniform sampler2D tEnv; uniform samplerCube tEnvCube; uniform float uEnvFlip;
        uniform vec2 uFluidRes; uniform vec4 uRect;
        uniform mat4 uProjInverse, uViewInverse, uViewMatrix;
        uniform vec3 uCameraPos, uSunDir, uSunColor, uSkyZenith, uSkyHorizon, uAmbSky, uAmbGround, uFogColor, uWaterTint, uWaterDeep;
        uniform float uFogDensity, uAbsorb, uAeration, uRefract, uDebug, uGlint;
        ${LINEARIZE_GLSL}
        ${SUN_SHADOW_GLSL}

        vec3 viewPos(vec2 uv, float lin){
          vec4 r = uProjInverse * vec4(uv * 2. - 1., 1., 1.);
          vec3 dir = r.xyz / r.w;
          return dir / -dir.z * lin;
        }
        float fluidAt(ivec2 c){ return texelFetch(tFluid, clamp(c, ivec2(0), ivec2(uFluidRes) - 1), 0).r; }
        vec3 skyRad(vec3 r){
          #if defined(ENV_CUBE)
            return textureLod(tEnvCube, vec3(uEnvFlip * r.x, r.yz), 2.0).rgb;
          #elif defined(ENV_EQUI)
            vec2 uv = vec2(atan(r.z, r.x) * 0.15915494 + 0.5, asin(clamp(r.y, -1., 1.)) * 0.31830989 + 0.5);
            return textureLod(tEnv, uv, 0.).rgb;
          #else
            float h = clamp(r.y, 0., 1.);
            vec3 sky = mix(uSkyHorizon, uSkyZenith, pow(h, 0.45));
            vec3 below = mix(uSkyHorizon * 0.85, uSkyZenith * 0.45 + uAmbGround * 0.5, clamp(-r.y * 2., 0., 1.));
            return r.y >= 0. ? sky : below;
          #endif
        }

        void main(){
          vec3 base = texture2D(tInput, vUv).rgb;
          // sun shadow of the airborne water on the surface below it (saturates softly: water is mostly clear)
          if (uShadowOn > 0.5) base *= 1. - uShadowMax * (1. - exp(-texture2D(tShadow, vUv).r));
          ivec2 fc = ivec2(vUv * uFluidRes);
          if (float(fc.x) < uRect.x || float(fc.y) < uRect.y || float(fc.x) >= uRect.z || float(fc.y) >= uRect.w) { gl_FragColor = vec4(base, 1.); return; }
          float lin = fluidAt(fc);
          if (lin <= 0.) { gl_FragColor = vec4(base, 1.); return; }
          float scene = linDepth(texture2D(tScene, vUv).r);
          if (lin > scene + 0.03) { gl_FragColor = vec4(base, 1.); return; }

          // normal from the smoothed depth: take the smaller-difference neighbour on each axis
          vec2 px = 1. / uFluidRes;
          vec2 uvc = (vec2(fc) + 0.5) * px;
          vec3 P = viewPos(uvc, lin);
          float dr = fluidAt(fc + ivec2(1, 0)), dl = fluidAt(fc - ivec2(1, 0));
          float du = fluidAt(fc + ivec2(0, 1)), dd = fluidAt(fc - ivec2(0, 1));
          vec3 ddx = (dr > 0. && (abs(dr - lin) < abs(dl - lin) || dl <= 0.)) ? viewPos(uvc + vec2(px.x, 0.), dr) - P
                   : (dl > 0. ? P - viewPos(uvc - vec2(px.x, 0.), dl) : vec3(1., 0., 0.));
          vec3 ddy = (du > 0. && (abs(du - lin) < abs(dd - lin) || dd <= 0.)) ? viewPos(uvc + vec2(0., px.y), du) - P
                   : (dd > 0. ? P - viewPos(uvc - vec2(0., px.y), dd) : vec3(0., 1., 0.));
          vec3 nV = normalize(cross(ddx, ddy));
          if (nV.z < 0.) nV = -nV;

          vec3 N = normalize((uViewInverse * vec4(nV, 0.)).xyz);
          vec3 W = (uViewInverse * vec4(P, 1.)).xyz;
          vec3 Vw = normalize(uCameraPos - W);
          vec3 L = normalize(uSunDir);

          float T = texture2D(tThick, vUv).r;                 // metres of water along the ray
          float cover = smoothstep(0.0, 0.002, T);

          // refraction: a thin film barely bends the background (it stays crisp); thick rims and beads act as
          // lenses and pull in — and invert — what is around them
          float lens = smoothstep(0.003, 0.035, T);
          vec2 ruv = clamp(vUv - nV.xy * uRefract * (0.12 + 0.88 * lens), vec2(0.001), vec2(0.999));
          vec3 behind = texture2D(tInput, ruv).rgb;
          vec3 absorb = exp(-(vec3(1.) - uWaterTint) * uAbsorb * min(T, 0.12));
          vec3 trans = behind * absorb;

          float shadow = sunShadow(W);
          float NdotV = clamp(dot(N, Vw), 0., 1.);
          float F = 0.02 + 0.98 * pow(1. - NdotV, 5.);
          vec3 R = reflect(-Vw, N);
          vec3 refl = skyRad(R);

          // hard HDR sun glint (GGX, glassy): bright enough to fire bloom
          vec3 H = normalize(L + Vw);
          float NdotH = clamp(dot(N, H), 0., 1.), NdotL = clamp(dot(N, L), 0., 1.);
          // unresolved curvature at a distance widens the glint lobe, so far sheets still sparkle
          float a2 = mix(0.0016, 0.012, smoothstep(6., 22., length(W - uCameraPos)));
          float D = a2 / (3.14159 * pow(NdotH * NdotH * (a2 - 1.) + 1., 2.));
          float Fs = 0.05 + 0.95 * pow(1. - clamp(dot(H, Vw), 0., 1.), 5.);
          vec3 spec = uSunColor * min(D * Fs * NdotL * uGlint, 250.) * shadow;

          // only genuinely aerated (thick) cores scatter white
          vec3 amb = mix(uAmbGround, uAmbSky, N.y * 0.5 + 0.5);
          vec3 lit = amb * 1.1 + behind * 0.35 + uSunColor * (0.3 + 0.7 * NdotL) * shadow * 0.3;
          float dense = uAeration * smoothstep(0.05, 0.3, T);
          vec3 white = lit * mix(uWaterTint, vec3(1.), 0.7);
          // light through a thin sheet toward the viewer (back-lit glow against a low sun)
          float back = pow(clamp(dot(-Vw, L), 0., 1.), 6.);
          vec3 glow = uSunColor * uWaterTint * back * shadow * (1. - exp(-T * 60.)) * 0.9;

          vec3 body = mix(trans, white, dense) + glow;
          // thin tearing edges and rims catch the light: a bright reflective outline around the film
          float edge = (1. - smoothstep(0.0008, 0.005, T)) * smoothstep(0.0, 0.0006, T);
          float Fe = max(F, edge * 0.45);
          vec3 col = body * (1. - Fe) + refl * Fe * 1.15 + spec;

          if (uDebug > 0.5) {
            gl_FragColor = vec4(uDebug < 1.5 ? N * 0.5 + 0.5 : uDebug < 2.5 ? vec3(T * 30.) : uDebug < 3.5 ? vec3(shadow) : refl, 1.);
            return;
          }
          float dist = length(W - uCameraPos);
          col = mix(col, uFogColor, 1. - exp(-uFogDensity * dist));
          gl_FragColor = vec4(mix(base, col, max(cover, 0.35)), 1.);
        }`,
      depthTest: false,
      depthWrite: false,
    });

    // ---- mist / fine spray points
    const mgeo = new THREE.BufferGeometry();
    mgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(sim.count * 3), 3));
    mgeo.setDrawRange(0, sim.count);
    this.mistMat = new THREE.ShaderMaterial({
      uniforms: {
        tPos: { value: null }, tVel: { value: null }, tAux: { value: null }, tScene: { value: null }, tFluid: { value: null },
        uSide: { value: sim.side }, uFocal: { value: 1 }, uRes: { value: new THREE.Vector2(1, 1) }, uFluidScale: { value: 1 },
        uNear: ctx.u.cameraNear, uFar: ctx.u.cameraFar,
        uSunDir: ctx.u.sunDir, uSunColor: ctx.u.sunColor, uAmbSky: ctx.u.ambientSky, uCameraPos: ctx.u.cameraPos,
        uWaterTint: ctx.u.waterTint, uFogColor: ctx.u.fogColor, uFogDensity: ctx.u.fogDensity,
        uSize: { value: R.mistSize }, uGain: { value: R.mistGain },
        ...sunShadowUniforms(ctx),
      },
      vertexShader: /* glsl */ `
        uniform sampler2D tPos, tVel, tAux;
        uniform float uSide, uFocal, uSize, uGain;
        uniform vec3 uSunDir, uSunColor, uAmbSky, uCameraPos, uWaterTint, uFogColor;
        uniform float uFogDensity;
        ${PARTICLE_GLSL}
        ${SUN_SHADOW_GLSL}
        out vec3 vCol; out float vA; out float vLin;
        void main(){
          int id = gl_VertexID; int side = int(uSide);
          ivec2 c = ivec2(id % side, id / side);
          vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0);
          float kind = pKind(V);
          bool mist = kind == K_MIST;
          bool drop = false;
          if (P.w < 0. || !mist) { gl_Position = vec4(2., 2., 2., 1.); gl_PointSize = 0.; return; }
          vec4 A = texelFetch(tAux, c, 0);
          vec4 vc = viewMatrix * vec4(P.xyz, 1.);
          float dist = max(0.1, -vc.z);
          float rad = pRad(V);
          float life = mist ? clamp(P.w / max(A.x, 0.1), 0., 1.) : 0.;
          float fade = mist ? smoothstep(0., 0.08, P.w) * (1. - smoothstep(0.55, 1., life)) : 1.;
          float sizeW = mist ? rad * uSize * (1. + 1.6 * life) : rad * 1.4;
          float px = sizeW * uFocal / dist;
          float minPx = mist ? 2.2 : 1.4;
          // keep the energy of sub-pixel sprites when they are clamped up to the minimum size
          float cover = min(1., (px * px) / (minPx * minPx));
          px = max(px, minPx);
          vec3 Vw = normalize(uCameraPos - P.xyz);
          float cosT = dot(-Vw, normalize(uSunDir));
          float g = 0.62;
          float hg = (1. - g * g) / pow(1. + g * g - 2. * g * cosT, 1.5) * 0.25;  // Henyey–Greenstein, forward
          float sh = sunShadow(P.xyz);
          vec3 col = uSunColor * hg * sh + uAmbSky * 0.6;
          col *= mix(vec3(1.), uWaterTint, 0.35);
          col = mix(col, uFogColor, 1. - exp(-uFogDensity * dist));
          vCol = col * (mist ? 1. : 0.7);
          vA = fade * cover * (mist ? uGain : 0.6);
          vLin = dist;
          gl_Position = projectionMatrix * vc;
          gl_PointSize = min(px * 2., 96.);
        }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tScene, tFluid; uniform vec2 uRes; uniform float uFluidScale;
        ${LINEARIZE_GLSL}
        in vec3 vCol; in float vA; in float vLin;
        void main(){
          vec2 q = gl_PointCoord * 2. - 1.;
          float r2 = dot(q, q);
          if (r2 > 1.) discard;
          float scene = linDepth(texelFetch(tScene, ivec2(gl_FragCoord.xy), 0).r);
          float occ = clamp((scene - vLin) / 0.25 + 0.5, 0., 1.);
          float fl = texelFetch(tFluid, ivec2(gl_FragCoord.xy * uFluidScale), 0).r;
          if (fl > 0. && fl < vLin - 0.05) occ *= 0.35;
          float a = vA * occ * exp(-3.5 * r2);
          if (a < 0.002) discard;
          gl_FragColor = vec4(vCol * a, a * 0.25);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    // ---- beads: sub-pixel drops as tiny lenses + HDR sun glints (what makes thrown water glitter at a distance)
    this.beadMat = new THREE.ShaderMaterial({
      uniforms: {
        tPos: { value: null }, tVel: { value: null }, tInput: { value: null }, tScene: { value: null }, tFluid: { value: null },
        uSide: { value: sim.side }, uFocal: { value: 1 }, uBeadPx: { value: R.beadPx }, uFluidScale: { value: 1 },
        uNear: ctx.u.cameraNear, uFar: ctx.u.cameraFar, uTime: ctx.u.time,
        uSunDir: ctx.u.sunDir, uSunColor: ctx.u.sunColor, uSkyZenith: ctx.u.skyZenith, uSkyHorizon: ctx.u.skyHorizon, uCameraPos: ctx.u.cameraPos,
        uFogColor: ctx.u.fogColor, uFogDensity: ctx.u.fogDensity, uWaterTint: ctx.u.waterTint,
        uGlintGain: { value: R.beadGlint }, uTwinkle: { value: R.beadTwinkle }, uSparse: { value: R.beadSparse }, uBody: { value: R.beadBody }, uBeadFloor: { value: R.beadFloor }, uSkyGlint: { value: R.beadSkyGlint },
        ...sunShadowUniforms(ctx),
      },
      vertexShader: /* glsl */ `
        uniform sampler2D tPos, tVel;
        uniform float uSide, uFocal, uBeadPx, uTime, uGlintGain, uTwinkle, uSparse, uBody, uBeadFloor, uSkyGlint, uFogDensity;
        uniform vec3 uSunDir, uSunColor, uSkyZenith, uSkyHorizon, uCameraPos, uFogColor, uWaterTint;
        ${PARTICLE_GLSL}
        ${SUN_SHADOW_GLSL}
        out vec3 vGlint; out vec3 vSky; out float vA; out float vLin; out float vFog;
        float h11(float x){ return fract(sin(x * 91.3458) * 47453.5453); }
        void main(){
          int id = gl_VertexID; int side = int(uSide);
          ivec2 c = ivec2(id % side, id / side);
          vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0);
          float kind = pKind(V);
          if (P.w < 0. || kind != K_DROP) { gl_Position = vec4(2., 2., 2., 1.); gl_PointSize = 0.; return; }
          vec4 vc = viewMatrix * vec4(P.xyz, 1.);
          float dist = max(0.1, -vc.z);
          float rad = pRad(V);
          float px = rad * uFocal / dist;
          if (px >= uBeadPx) { gl_Position = vec4(2., 2., 2., 1.); gl_PointSize = 0.; return; }
          vec3 Vw = normalize(uCameraPos - P.xyz);
          vec3 L = normalize(uSunDir);
          float cosA = dot(-Vw, L);                       // 1 = looking toward the sun through the drop
          // a sphere always shows the sun somewhere: external reflection (weak, stronger at grazing) plus light
          // refracted through the drop (strong when back-lit) and the internal-reflection bow (~42° from the antisolar point)
          float bow = exp(-pow((cosA + 0.74) / 0.06, 2.)) * 0.35;
          float G = 0.1 + 1.6 * pow(max(cosA, 0.), 3.) + bow;
          float sh = sunShadow(P.xyz);
          // drops wobble: the glint flickers. Mean stays 1, a few flare.
          float h = h11(float(id) * 0.7131 + floor(uTime * 22. + float(id) * 0.37) * 1.731);
          float tw = mix(1., pow(h, uSparse) * (uSparse + 1.), uTwinkle);
          // apparent glint brightness falls off slower than physical (px²) so distant throws still glitter
          float k = uGlintGain * tw * pow(px, 0.55);
          vec3 sky = mix(uSkyHorizon, uSkyZenith, 0.5);
          // in shade a drop still mirrors the bright sky
          vec3 ge = uSunColor * (G * sh * k) + sky * (k * uSkyGlint);
          float e = dot(ge, vec3(0.2126, 0.7152, 0.0722));
          float spritePx = clamp(1.0 + 0.55 * sqrt(e), 1.0, 2.6);
          vGlint = ge / (spritePx * spritePx * 0.8);
          float fog = 1. - exp(-uFogDensity * dist);
          vGlint *= 1. - fog;
          vFog = fog;
          vSky = mix(uSkyHorizon, uSkyZenith, 0.35);
          vA = uBody * clamp((px * px) / (spritePx * spritePx) * 4., uBeadFloor, 1.);
          vLin = dist;
          gl_Position = projectionMatrix * vc;
          gl_PointSize = spritePx * 2.;
        }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tInput, tScene, tFluid; uniform float uFluidScale; uniform vec3 uFogColor;
        ${LINEARIZE_GLSL}
        in vec3 vGlint; in vec3 vSky; in float vA; in float vLin; in float vFog;
        void main(){
          vec2 q = gl_PointCoord * 2. - 1.;
          float r2 = dot(q, q);
          if (r2 > 1.) discard;
          ivec2 fc = ivec2(gl_FragCoord.xy);
          float scene = linDepth(texelFetch(tScene, fc, 0).r);
          if (vLin > scene + 0.05) discard;
          float fl = texelFetch(tFluid, ivec2(gl_FragCoord.xy * uFluidScale), 0).r;
          float occ = (fl > 0. && fl < vLin - 0.05) ? 0.4 : 1.;
          // a drop is a tiny inverting lens: it shows what is above/below it swapped, ringed by sky reflection
          vec3 inv = texelFetch(tInput, fc + ivec2(0, int(q.y * -9.)), 0).rgb;
          vec3 body = mix(inv * 1.05, vSky, 0.3 + 0.4 * r2);
          body = mix(body, uFogColor, vFog);
          float a = vA * smoothstep(1., 0.35, r2) * occ;
          vec3 glint = vGlint * exp(-4.5 * r2) * occ;
          gl_FragColor = vec4(body * a + glint, a);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    const bgeo = new THREE.BufferGeometry();
    bgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(sim.count * 3), 3));
    bgeo.setDrawRange(0, sim.count);
    const beads = new THREE.Points(bgeo, this.beadMat);
    beads.frustumCulled = false;
    this.beadScene.add(beads);

    // ---- the thrown water's shadow on the floor / water surface: each particle projected along the sun onto the
    // rest plane, darkening what the camera sees there (only where that spot is itself in sun). A sheet of water
    // reads against a pale sunlit floor by its shadow far more than by its own (mostly transparent) colour.
    this.shadowMat = new THREE.ShaderMaterial({
      uniforms: {
        tPos: { value: null }, tVel: { value: null }, tAux: { value: null }, tScene: { value: null }, tFluid: { value: null },
        uSide: { value: sim.side }, uFocal: { value: 1 }, uFluidScale: { value: 1 }, uGain: { value: R.shadow },
        uNear: ctx.u.cameraNear, uFar: ctx.u.cameraFar, uSunDir: ctx.u.sunDir,
        ...sunShadowUniforms(ctx),
      },
      vertexShader: /* glsl */ `
        uniform sampler2D tPos, tVel, tAux;
        uniform float uSide, uFocal, uGain;
        uniform vec3 uSunDir;
        ${PARTICLE_GLSL}
        ${SUN_SHADOW_GLSL}
        out float vA; out float vLin;
        void main(){
          int id = gl_VertexID; int side = int(uSide);
          ivec2 c = ivec2(id % side, id / side);
          vec4 P = texelFetch(tPos, c, 0), V = texelFetch(tVel, c, 0);
          float kind = pKind(V);
          vec3 L = normalize(uSunDir);
          float hgt = P.y - ${WATER_LEVEL.toFixed(3)};
          if (P.w < 0. || kind == K_MIST || L.y < 0.05 || hgt < 0.02) { gl_Position = vec4(2., 2., 2., 1.); gl_PointSize = 0.; return; }
          float rad = pRad(V);
          float cov;
          if (kind == K_SHEET) { float m = texelFetch(tAux, c, 0).g; rad = m > 0. ? clamp(m * P.w * 1.5, rad, 0.11) : rad * 1.6; cov = m > 0. ? 1. : 0.8; }
          else cov = clamp(rad / 0.012, 0.15, 1.) * 0.6;
          vec3 G = P.xyz - L * (hgt / L.y);
          float lit = sunShadowHard(G + vec3(0., 0.02, 0.));
          vec4 vc = viewMatrix * vec4(G, 1.);
          float dist = max(0.1, -vc.z);
          // the penumbra widens with height above the floor (the sun is ~0.5° wide; scattering widens it more)
          float r = rad * 1.6 + hgt * 0.02;
          float px = r * uFocal / dist;
          float k = min(1., (px * px) / 2.25);
          px = max(px, 1.5);
          vA = uGain * cov * k * lit;
          vLin = dist;
          gl_Position = projectionMatrix * vc;
          gl_PointSize = min(px * 2., 64.);
        }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tScene, tFluid; uniform float uFluidScale;
        ${LINEARIZE_GLSL}
        in float vA; in float vLin;
        void main(){
          vec2 q = gl_PointCoord * 2. - 1.;
          float r2 = dot(q, q);
          if (r2 > 1.) discard;
          ivec2 fc = ivec2(gl_FragCoord.xy * 2.);
          float scene = linDepth(texelFetch(tScene, fc, 0).r);
          if (abs(scene - vLin) > 0.35 + vLin * 0.01) discard;     // only on the surface the shadow falls on
          float fl = texelFetch(tFluid, ivec2(gl_FragCoord.xy * 2. * uFluidScale), 0).r;
          if (fl > 0. && fl < vLin - 0.1) discard;                   // not on airborne water in front of it
          float a = vA * (1. - r2) * (1. - r2);
          gl_FragColor = vec4(a, 0., 0., 1.);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    const sgeo = new THREE.BufferGeometry();
    sgeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(sim.count * 3), 3));
    sgeo.setDrawRange(0, sim.count);
    const shadows = new THREE.Points(sgeo, this.shadowMat);
    shadows.frustumCulled = false;
    this.shadowScene.add(shadows);

    this.mist = new THREE.Points(mgeo, this.mistMat);
    this.mist.frustumCulled = false;
    this.mistScene.add(this.mist);

    this.resize(ctx.size.width, ctx.size.height);
  }

  resize(width: number, height: number) {
    this.w = Math.max(1, Math.round(width * this.scale));
    this.h = Math.max(1, Math.round(height * this.scale));
    for (const t of [this.depthRT, this.blurA, this.blurB, this.thickRT, this.shadowRT]) t?.dispose();
    this.depthRT = rt(this.w, this.h, this.floatType, { depth: true, rg: true });
    this.blurA = rt(this.w, this.h, this.floatType, { rg: true });
    this.blurB = rt(this.w, this.h, this.floatType, { rg: true });
    const tw = Math.max(1, Math.round(width * 0.5)), th = Math.max(1, Math.round(height * 0.5));
    this.thickRT = rt(tw, th, THREE.HalfFloatType, { linear: true });
    this.shadowRT = rt(tw, th, THREE.HalfFloatType, { linear: true });
  }

  private box = new THREE.Box3();
  private corner = new THREE.Vector3();
  /** fluid-target pixel rect [x, y, w, h] covering everything that can be airborne (scissor for the passes) */
  private screenRect(cam: THREE.PerspectiveCamera): [number, number, number, number] {
    const full: [number, number, number, number] = [0, 0, this.w, this.h];
    const b = this.sim.bounds(this.box);
    if (!b) return full;
    let x0 = 1, y0 = 1, x1 = -1, y1 = -1;
    for (let i = 0; i < 8; i++) {
      this.corner.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z);
      this.corner.applyMatrix4(cam.matrixWorldInverse);
      if (this.corner.z > -cam.near) return full; // box reaches behind the camera
      this.corner.applyMatrix4(cam.projectionMatrix);
      x0 = Math.min(x0, this.corner.x); x1 = Math.max(x1, this.corner.x);
      y0 = Math.min(y0, this.corner.y); y1 = Math.max(y1, this.corner.y);
    }
    const px = (v: number, n: number) => Math.round((Math.min(1, Math.max(-1, v)) * 0.5 + 0.5) * n);
    const pad = 6;
    const X0 = Math.max(0, px(x0, this.w) - pad), X1 = Math.min(this.w, px(x1, this.w) + pad);
    const Y0 = Math.max(0, px(y0, this.h) - pad), Y1 = Math.min(this.h, px(y1, this.h) + pad);
    if (X1 <= X0 || Y1 <= Y0) return [0, 0, 1, 1];
    return [X0, Y0, X1 - X0, Y1 - Y0];
  }

  private syncEnv() {
    const env = this.ctx.u.envMap.value as (THREE.Texture & { isCubeTexture?: boolean; isRenderTargetTexture?: boolean }) | null;
    let kind = 'ENV_NONE';
    if (env) {
      const cube = env.isCubeTexture || env.mapping === THREE.CubeReflectionMapping || env.mapping === THREE.CubeRefractionMapping || Array.isArray(env.image);
      kind = cube ? 'ENV_CUBE' : 'ENV_EQUI';
    }
    const u = this.compMat.uniforms;
    u.tEnv.value = kind === 'ENV_EQUI' ? env : null;
    u.tEnvCube.value = kind === 'ENV_CUBE' ? env : null;
    u.uEnvFlip.value = env && (env as { isCubeTexture?: boolean }).isCubeTexture && !env.isRenderTargetTexture ? -1 : 1;
    if (kind !== this.envKind) {
      this.envKind = kind;
      this.compMat.defines = { [kind]: 1 };
      this.compMat.needsUpdate = true;
    }
  }

  render(io: EffectIO) {
    const { renderer, input, output, ctx } = io;
    const cam = ctx.camera;
    const sceneDepth = ctx.pipeline.main.depthTexture!;
    const fullH = ctx.size.height;
    const focalFull = cam.projectionMatrix.elements[5] * fullH * 0.5;
    const focal = focalFull * this.scale;
    this.syncEnv();
    const dbg = (globalThis as { __splashDebug?: number }).__splashDebug;
    if (dbg !== undefined) this.compMat.uniforms.uDebug.value = dbg;

    const prevClear = renderer.getClearColor(new THREE.Color());
    const prevAlpha = renderer.getClearAlpha();
    renderer.setClearColor(this.black, 0);
    const [rx, ry, rw, rh] = this.screenRect(cam);
    const scissor = (rt: THREE.WebGLRenderTarget, k = 1) => {
      rt.scissor.set(Math.floor(rx * k), Math.floor(ry * k), Math.ceil(rw * k) + 1, Math.ceil(rh * k) + 1);
      rt.scissorTest = true;
    };
    const clearFull = (rt: THREE.WebGLRenderTarget, depth = false) => {
      rt.scissorTest = false;
      renderer.setRenderTarget(rt);
      renderer.clear(true, depth, false);
    };

    // 1 — depth
    const su = this.depthMat.uniforms;
    su.tPos.value = this.sim.pos;
    su.tVel.value = this.sim.vel;
    su.tAux.value = this.sim.aux;
    su.uFocal.value = focal;
    su.uFocalFull.value = focalFull;
    su.tScene.value = sceneDepth;
    su.uSceneScale.value = 1 / this.scale;
    this.sprites.material = this.depthMat;
    clearFull(this.depthRT, true);
    scissor(this.depthRT);
    renderer.setRenderTarget(this.depthRT);
    renderer.render(this.spriteScene, cam);

    // 2 — thickness (half res): uniforms are shared with the depth material, only focal/scene scale differ
    su.uFocal.value = focalFull * 0.5;
    su.uSceneScale.value = 2;
    this.sprites.material = this.thickMat;
    clearFull(this.thickRT);
    scissor(this.thickRT, this.thickRT.width / this.w);
    renderer.setRenderTarget(this.thickRT);
    renderer.render(this.spriteScene, cam);

    // 3 — smooth (H, V)
    const bu = this.blurMat.uniforms;
    bu.uFocal.value = focal;
    bu.tDepth.value = this.depthRT.texture;
    clearFull(this.blurA);
    clearFull(this.blurB);
    scissor(this.blurA);
    scissor(this.blurB);
    bu.uDir.value.set(1, 0);
    this.fsq.render(renderer, this.blurA, this.blurMat);
    bu.tDepth.value = this.blurA.texture;
    bu.uDir.value.set(0, 1);
    this.fsq.render(renderer, this.blurB, this.blurMat);
    if (this.iterations > 1) {
      bu.uBlur.value = SPLASH.render.blurRadius * 0.45;
      bu.tDepth.value = this.blurB.texture;
      bu.uDir.value.set(1, 0);
      this.fsq.render(renderer, this.blurA, this.blurMat);
      bu.tDepth.value = this.blurA.texture;
      bu.uDir.value.set(0, 1);
      this.fsq.render(renderer, this.blurB, this.blurMat);
      bu.uBlur.value = SPLASH.render.blurRadius;
    }

    // 3b — shadow of the airborne water on the surface it falls on
    if (SPLASH.render.shadow > 0) {
      const sh = this.shadowMat.uniforms;
      sh.tPos.value = this.sim.pos;
      sh.tVel.value = this.sim.vel;
      sh.tAux.value = this.sim.aux;
      sh.tScene.value = sceneDepth;
      sh.tFluid.value = this.blurB.texture;
      sh.uFluidScale.value = this.scale;
      sh.uFocal.value = focalFull * 0.5;
      clearFull(this.shadowRT);
      renderer.setRenderTarget(this.shadowRT);
      renderer.render(this.shadowScene, cam);
    }
    this.compMat.uniforms.tShadow.value = this.shadowRT.texture;
    this.compMat.uniforms.uShadowOn.value = SPLASH.render.shadow > 0 ? 1 : 0;

    // 4 — composite into the output
    const cu = this.compMat.uniforms;
    cu.tInput.value = input;
    cu.tFluid.value = this.blurB.texture;
    cu.tThick.value = this.thickRT.texture;
    cu.tScene.value = sceneDepth;
    cu.uFluidRes.value.set(this.w, this.h);
    cu.uRect.value.set(rx, ry, rx + rw, ry + rh);
    this.fsq.render(renderer, output, this.compMat);

    // 5 — beads + glints, then mist on top
    const bd = this.beadMat.uniforms;
    bd.tPos.value = this.sim.pos;
    bd.tVel.value = this.sim.vel;
    bd.tInput.value = input;
    bd.tScene.value = sceneDepth;
    bd.tFluid.value = this.blurB.texture;
    bd.uFluidScale.value = this.scale;
    bd.uFocal.value = focalFull;
    renderer.setRenderTarget(output);
    const ac0 = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.beadScene, cam);
    renderer.autoClear = ac0;

    const mu = this.mistMat.uniforms;
    mu.tPos.value = this.sim.pos;
    mu.tVel.value = this.sim.vel;
    mu.tAux.value = this.sim.aux;
    mu.tScene.value = sceneDepth;
    mu.tFluid.value = this.blurB.texture;
    mu.uFluidScale.value = this.scale;
    mu.uFocal.value = focalFull;
    mu.uRes.value.set(ctx.size.width, ctx.size.height);
    renderer.setRenderTarget(output);
    const ac = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.mistScene, cam);
    renderer.autoClear = ac;

    renderer.setClearColor(prevClear, prevAlpha);
  }
}
