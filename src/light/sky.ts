import * as THREE from 'three';
import { LAYER_WORLD, type Ctx } from '../core/types';

export interface SkyUniforms {
  uZenith: { value: THREE.Color };
  uHorizon: { value: THREE.Color };
  uHaze: { value: THREE.Color };
  uSunGlow: { value: THREE.Color };
  uSunColor: { value: THREE.Color };
  uSunDir: { value: THREE.Vector3 };
  uDisc: { value: number };
  uGround: { value: THREE.Color };
  uTime: { value: number };
  uClouds: { value: number };
}

const VERT = /* glsl */ `
varying vec3 vDir;
void main(){
  vDir = position;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p.xyww; // on the far plane
}
`;

const FRAG = /* glsl */ `
uniform vec3 uZenith, uHorizon, uHaze, uSunGlow, uSunColor, uSunDir, uGround;
uniform float uDisc, uTime, uClouds;
varying vec3 vDir;
float sh(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float sn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(sh(i), sh(i + vec2(1, 0)), f.x), mix(sh(i + vec2(0, 1)), sh(i + vec2(1, 1)), f.x), f.y); }
float sfbm(vec2 p){ float a = .5, s = 0.; for (int i = 0; i < 4; i++){ s += a * sn(p); p = p * 2.07 + 11.3; a *= .5; } return s; }
void main(){
  vec3 d = normalize(vDir);
  float h = d.y;
  float hp = max(h, 0.0);
  // gradient: saturated zenith → paler horizon, then a bright haze band hugging the horizon
  vec3 col = mix(uHorizon, uZenith, pow(hp, 0.42));
  col = mix(col, uHaze, exp(-hp * 9.0) * 0.85);
  float mu = dot(d, uSunDir);
  float mu0 = max(mu, 0.0);
  // forward-scatter glow around the sun (broad + tight), strongest near the horizon
  float hz = exp(-hp * 3.0);
  col += uSunGlow * (0.10 * pow(mu * 0.5 + 0.5, 4.0) * (0.6 + hz) + 0.28 * pow(mu0, 12.0) + 0.9 * pow(mu0, 180.0));
  // soft streaks of high cloud, lit from the sun side
  if (uClouds > 0.0 && h > 0.0){
    vec2 cp = d.xz / (h + 0.18) * 1.6;
    float cl = sfbm(cp * vec2(0.6, 2.4) + vec2(uTime * 0.004, 0.0));
    cl = smoothstep(0.52, 0.85, cl) * smoothstep(0.0, 0.12, h) * (1.0 - smoothstep(0.35, 0.8, h));
    col = mix(col, uHaze * 1.1 + uSunGlow * 0.25 * pow(mu0, 3.0), cl * uClouds);
  }
  #ifdef SKY_ENV
    // environment capture: no sun disc (the DirectionalLight already provides the highlight);
    // below the horizon the env sees the pale floor / water bounce
    col = mix(col, uGround, smoothstep(0.02, -0.12, h));
  #else
    // sun disc with limb darkening, carrying real HDR intensity for glitter and bloom
    float ang = acos(clamp(mu, -1.0, 1.0));
    float rad = 0.0105;
    float disc = 1.0 - smoothstep(rad * 0.82, rad, ang);
    float limb = sqrt(max(0.0, 1.0 - pow(ang / rad, 2.0)));
    col += uSunColor * uDisc * disc * (0.55 + 0.45 * limb);
    col = mix(col, uHaze, smoothstep(0.0, -0.25, h) * 0.6);
  #endif
  gl_FragColor = vec4(col, 1.0);
}
`;

export function createSky(ctx: Ctx) {
  const uniforms: SkyUniforms = {
    uZenith: ctx.u.skyZenith,
    uHorizon: ctx.u.skyHorizon,
    uHaze: { value: new THREE.Color() },
    uSunGlow: { value: new THREE.Color() },
    uSunColor: ctx.u.sunColor,
    uSunDir: ctx.u.sunDir,
    uDisc: { value: 60 },
    uGround: ctx.u.ambientGround,
    uTime: ctx.u.time,
    uClouds: { value: 0 },
  };
  const geo = new THREE.SphereGeometry(900, 64, 32);
  const mat = new THREE.ShaderMaterial({
    uniforms: uniforms as any,
    vertexShader: VERT,
    fragmentShader: FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
  const dome = new THREE.Mesh(geo, mat);
  dome.layers.set(LAYER_WORLD);
  dome.frustumCulled = false;
  dome.renderOrder = -1000;
  dome.name = 'sky';
  // keep the dome centred on whichever camera renders it (main or reflection)
  dome.onBeforeRender = (_r, _s, camera) => {
    dome.position.setFromMatrixPosition(camera.matrixWorld);
    dome.updateMatrixWorld();
  };
  ctx.scene.add(dome);

  // ---- environment: sky without the sun disc, rendered into a small cube and prefiltered (PMREM)
  const envScene = new THREE.Scene();
  const envMat = mat.clone();
  envMat.uniforms = uniforms as any; // share by reference
  envMat.defines = { SKY_ENV: 1 };
  const envDome = new THREE.Mesh(geo, envMat);
  envDome.frustumCulled = false;
  envScene.add(envDome);
  const cubeRT = new THREE.WebGLCubeRenderTarget(64, { type: THREE.HalfFloatType, generateMipmaps: false });
  const cubeCam = new THREE.CubeCamera(1, 1000, cubeRT);
  envScene.add(cubeCam);
  const pmrem = new THREE.PMREMGenerator(ctx.renderer);
  let pmremRT: THREE.WebGLRenderTarget | null = null;

  const refreshEnv = () => {
    const r = ctx.renderer;
    const prevTarget = r.getRenderTarget();
    const shadowAuto = r.shadowMap.autoUpdate;
    r.shadowMap.autoUpdate = false;
    cubeCam.update(r, envScene);
    pmremRT = pmrem.fromCubemap(cubeRT.texture, pmremRT as any);
    r.shadowMap.autoUpdate = shadowAuto;
    r.setRenderTarget(prevTarget);
    ctx.scene.environment = pmremRT.texture;
    ctx.u.envMap.value = pmremRT.texture;
  };

  return { dome, uniforms, refreshEnv };
}
