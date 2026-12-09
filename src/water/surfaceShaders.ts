import { DEPTH_GLSL, FLOOR_GLSL, NOISE_GLSL, WATER_GLSL } from '../core/glsl';
import { SUN_SHADOW_GLSL } from '../core/shadow';

/** Open sea: the swell the simulation is fed with + short wind chop. Shared by vertex and fragment stages. */
const SEA_GLSL = /* glsl */ `
uniform vec4 uSwell[3];   // dir.x, dir.z, k, amp
uniform float uSwellC;
uniform float uTime;
uniform vec3 uWind;
// swell height + gradient (exactly what the sponge feeds the solver)
vec3 swell(vec2 xz){
  vec3 r = vec3(0.0);
  for (int i = 0; i < 3; i++){
    vec4 s = uSwell[i];
    float ph = s.z * (dot(s.xy, xz) - uSwellC * uTime);
    r.x += s.w * cos(ph);
    r.yz += -s.w * s.z * sin(ph) * s.xy;
  }
  return r;
}
// wind chop: deep-water dispersion ω = √(g k), directions fanned around the wind
vec3 chop(vec2 xz, float lod){
  vec2 wd = length(uWind.xz) > 0.01 ? normalize(uWind.xz) : vec2(0.8, 0.6);
  float ws = clamp(length(uWind.xz), 0.3, 6.0);
  vec3 r = vec3(0.0);
  const float L[6] = float[6](3.3, 2.1, 1.37, 0.93, 0.61, 0.41);
  const float A[6] = float[6](-0.45, 0.6, -0.15, 0.95, -0.8, 0.3);
  for (int i = 0; i < 6; i++){
    float k = 6.2831853 / L[i];
    float a = A[i];
    vec2 d = vec2(wd.x * cos(a) - wd.y * sin(a), wd.x * sin(a) + wd.y * cos(a));
    float w = sqrt(9.81 * k);
    float amp = 0.0055 * L[i] * (0.35 + 0.18 * ws) * (1.0 - smoothstep(0.6, 1.0, lod * L[i] * 0.0)) ;
    float ph = k * dot(d, xz) - w * uTime + float(i) * 1.7;
    r.x += amp * cos(ph);
    r.yz += -amp * k * sin(ph) * d;
  }
  return r;
}
`;

export const SURFACE_VERT = /* glsl */ `
${WATER_GLSL}
${FLOOR_GLSL}
${SEA_GLSL}
uniform float uDispGain;
varying vec3 vWorld;
void main(){
  vec2 xz = position.xz;
  vec2 uv = waterUv(xz);
  float m = waterDomainMask(uv);
  float eta = m > 0.0 ? textureLod(uWaterState, clamp(uv, 0.0, 1.0), 0.0).r : 0.0;
  float sea = swell(xz).x * uDispGain;
  // chop displacement only out on the open sea (inside, the solver owns the shape)
  float far = 1.0 - m;
  sea += chop(xz, 0.0).x * far * 0.6;
  float y;
  if (m > 0.0){
    float eg = eta * uDispGain;
    if (eg > 0.0) eg = 0.75 * tanh(eg / 0.75); // exaggerate swells, but keep piled-up heaps from towering
    float yGain = uWaterBounds.w + eg;
    float yTrue = uWaterBounds.w + eta;
    // exaggerate crests freely; never push a thin film down through its floor
    if (eta < 0.0) yGain = max(yGain, mix(floorHeight(xz), yTrue, 0.75));
    y = mix(uWaterBounds.w + sea, yGain, m);
  } else {
    y = uWaterBounds.w + sea;
  }
  vWorld = vec3(xz.x, y, xz.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0);
}
`;

export const SURFACE_FRAG = /* glsl */ `
precision highp float;
${NOISE_GLSL}
${WATER_GLSL}
${FLOOR_GLSL}
${DEPTH_GLSL}
${SUN_SHADOW_GLSL}
${SEA_GLSL}
uniform sampler2D tRefl;
uniform mat4 uReflMatrix;
uniform sampler2D uSceneColor;
uniform sampler2D uSceneDepth;
uniform sampler2D tCaustics;
uniform sampler2D tBed;
uniform mat4 uViewMatrix;
uniform vec3 uCamPos;
uniform vec2 uRes;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
uniform vec3 uAmbSky;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uWaterTint;
uniform vec3 uWaterDeep;
uniform float uSimN;
uniform float uDx;
uniform float uNormalGain, uReflDist, uF0Shallow, uF0Deep, uReflGain, uAbsorb, uAbsorbBase;
uniform float uRefract, uCaustic, uGlitter, uFoam, uWindRipple;
uniform float uDebug;
uniform float uFresMaxShallow;
varying vec3 vWorld;

// fine wind ripples: gradient of a few scrolling noise octaves (cheap, no tiling)
vec2 rippleGrad(vec2 p, float fade){
  if (fade < 0.01) return vec2(0.0);
  vec2 wd = uWind.xz;
  float ws = clamp(length(wd), 0.2, 6.0);
  vec2 g = vec2(0.0);
  float amp = 1.0, f = 2.2;
  for (int i = 0; i < 3; i++){
    vec2 q = p * f - wd * uTime * (0.55 / f) + float(i) * 7.3;
    float e = 0.07;
    float c = vnoise(q), cx = vnoise(q + vec2(e, 0.0)), cz = vnoise(q + vec2(0.0, e));
    g += amp * vec2(cx - c, cz - c) / e * f;
    amp *= 0.5; f *= 2.13;
  }
  return g * 0.006 * (0.4 + 0.3 * ws) * fade;
}

// procedural caustic net, mean ≈ 1
float causticNet(vec2 p, float t){
  vec2 q = p * 1.9;
  q += 0.35 * vec2(vnoise(q * 0.7 + t * 0.3), vnoise(q * 0.7 - t * 0.27 + 5.2));
  float a = 1.0 - abs(vnoise(q + vec2(t * 0.41, -t * 0.23)) * 2.0 - 1.0);
  float b = 1.0 - abs(vnoise(q * 1.37 + vec2(-t * 0.33, t * 0.37) + 11.0) * 2.0 - 1.0);
  float c = pow(a, 7.0) + pow(b, 7.0);
  return 0.45 + 2.6 * c;
}

void main(){
  vec3 P = vWorld;
  vec3 toCam = uCamPos - P;
  float dist = length(toCam);
  vec3 V = toCam / dist;
  vec2 suv = gl_FragCoord.xy / uRes;

  // ---------------- simulated state
  vec2 uv = waterUv(P.xz);
  float m = waterDomainMask(uv);
  vec2 cuv = clamp(uv, 0.0, 1.0);
  vec4 st = texture2D(uWaterState, cuv);
  float tx = 1.0 / uSimN;
  float eL = texture2D(uWaterState, cuv - vec2(tx, 0.0)).r, eR = texture2D(uWaterState, cuv + vec2(tx, 0.0)).r;
  float eD = texture2D(uWaterState, cuv - vec2(0.0, tx)).r, eU = texture2D(uWaterState, cuv + vec2(0.0, tx)).r;
  vec2 gSim = vec2(eR - eL, eU - eD) / (2.0 * uDx);
  float floorY = floorHeight(P.xz);
  float depth = mix(uWaterBounds.w - floorY, uWaterBounds.w + st.r - floorY, m);
  // dry patches (water kicked away): a wet, glossy floor rather than water
  float cover = m > 0.5 ? smoothstep(0.0008, 0.006, depth) : 1.0;

  vec3 sw = swell(P.xz);
  float lodFade = 1.0 - smoothstep(25.0, 140.0, dist);
  vec3 ch = chop(P.xz, 0.0);
  float deep = smoothstep(0.15, 0.7, depth);
  float stage = 1.0 - smoothstep(9.0, 10.8, length(P.xz));

  // activity: how disturbed the water is here
  float speed = length(st.gb) * m;
  float foamAmt = st.a * m;
  // whitewater riding the steep face of a bore (no advection lag: it lives exactly on the front)
  float steep = length(gSim) * m;
  foamAmt = max(foamAmt, smoothstep(0.16, 0.45, steep) * smoothstep(0.015, 0.06, st.r) * (1.0 - smoothstep(0.3, 0.9, depth)));
  float act = clamp(speed * 0.6 + foamAmt * 1.5 + length(gSim) * m * 4.0, 0.0, 1.0);

  vec2 g = mix(sw.yz, gSim, m) * uNormalGain;
  g += ch.yz * deep * mix(1.0, 0.4, m * stage) * (0.35 + 0.65 * lodFade);
  float shelter = mix(1.0, 0.35, stage);
  g += rippleGrad(P.xz, lodFade) * uWindRipple * (shelter + act * 2.5);
  vec3 N = normalize(vec3(-g.x, 1.0, -g.y));
  float NdV = max(dot(N, V), 0.0);

  // ---------------- reflection (planar mirror, ray-distorted by the surface normal)
  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.015);
  vec3 Q = P + R * uReflDist;
  vec4 rc = uReflMatrix * vec4(Q, 1.0);
  vec2 ruv = clamp(rc.xy / rc.w, vec2(0.002), vec2(0.998));
  vec3 refl = texture2D(tRefl, ruv).rgb;
  // above the mirror's top edge, fall back to the sky
  float skyT = smoothstep(0.95, 1.0, rc.y / rc.w);
  refl = mix(refl, mix(uSkyHorizon, uSkyZenith, clamp(R.y * 1.5, 0.0, 1.0)), skyT);

  // ---------------- refraction: the floor seen through the water
  float d0 = texture2D(uSceneDepth, suv).r;
  vec3 F0w = worldPosFromDepth(suv, d0);
  vec3 Nv = (uViewMatrix * vec4(N, 0.0)).xyz;
  float thick0 = clamp(P.y - F0w.y, 0.0, 2.0);
  vec2 off = Nv.xy * uRefract * clamp(thick0 * 3.0, 0.0, 1.0) / max(dist * 0.06, 1.0);
  vec2 ruv2 = clamp(suv + off, vec2(0.001), vec2(0.999));
  float d2 = texture2D(uSceneDepth, ruv2).r;
  vec3 Fw = worldPosFromDepth(ruv2, d2);
  if (Fw.y > P.y - 0.002 || d2 >= 1.0) { ruv2 = suv; Fw = F0w; }
  vec3 floorCol = texture2D(uSceneColor, ruv2).rgb;
  float path = d2 >= 1.0 && d0 >= 1.0 ? 50.0 : length(Fw - P);
  float vdepth = max(P.y - Fw.y, 0.0);

  // caustics on the floor: light enters the surface toward the sun from the floor point
  vec3 L = normalize(uSunDir);
  vec2 entry = Fw.xz + L.xz / max(L.y, 0.2) * vdepth;
  vec2 euv = waterUv(entry);
  float cSim = mix(1.0, texture2D(tCaustics, clamp(euv, 0.0, 1.0)).r, waterDomainMask(euv));
  float floorLit = sunShadowHard(Fw + vec3(0.0, 0.02, 0.0));
  float cGate = floorLit * smoothstep(0.004, 0.05, vdepth) * mix(1.0, 0.3, smoothstep(0.15, 0.8, vdepth)) * lodFade;
  if (cGate > 0.002){
    float cProc = mix(1.0, causticNet(entry, uTime), 0.55 + 0.45 * shelter);
    floorCol *= 1.0 + (cSim * cProc - 1.0) * uCaustic * cGate;
  }

  // absorption + in-scatter
  vec3 sigma = (1.0 - clamp(uWaterTint, 0.0, 1.0)) * uAbsorb + uAbsorbBase;
  // art: absorb along a path capped by a few times the vertical depth, so the stage film stays pale and clear
  // even at grazing angles while the pool and sea go deep saturated blue
  float pathEff = min(path, vdepth * 4.0 + 0.03);
  vec3 T = exp(-sigma * pathEff);
  float litP = sunShadowHard(P);
  vec3 scatter = uWaterDeep * (0.55 + 0.45 * litP);
  vec3 refr = floorCol * T + scatter * (1.0 - T);
  // the shallow film over a pale floor picks up the tint even where it is thin
  refr *= mix(vec3(1.0), clamp(uWaterTint * 1.12, 0.0, 1.2), (1.0 - deep) * 0.45);

  // ---------------- Fresnel (art-directed: strong, saturated mirror even on the thin stage film)
  float f0 = mix(uF0Shallow, uF0Deep, deep);
  float fresMax = mix(uFresMaxShallow, 1.0, deep);
  float fres = f0 + (fresMax - f0) * pow(1.0 - NdV, 5.0);
  fres = clamp(fres, 0.0, 1.0);
  vec3 reflC = refl * uReflGain;
  float lum = dot(reflC, vec3(0.299, 0.587, 0.114));
  reflC = max(mix(vec3(lum), reflC, 1.18), 0.0);
  vec3 col = mix(refr, reflC, fres);
  // crests: thicker, aerated water lit by the sun glows with the water's own colour (reads the swell's shape)
  float crest = clamp(max(st.r, 0.0) * m / max(0.05 + depth * 0.15, 0.04), 0.0, 1.5);
  col += uSunColor * uWaterTint * crest * 0.06 * (0.4 + 0.6 * litP) * (1.0 - 0.5 * fres);

  // ---------------- sun glitter (HDR, shadowed by the canopy)
  vec3 H = normalize(L + V);
  float NdH = max(dot(N, H), 0.0);
  float sharp = pow(NdH, 2200.0) * 260.0;
  float broad = pow(NdH, 160.0) * 5.0;
  // glints: tiny random facets riding on the surface
  vec2 cell = floor(P.xz * 9.0 + uTime * 0.0);
  vec2 rnd = hash22(cell + floor(uTime * 6.0)) - 0.5;
  vec3 Ng = normalize(N + vec3(rnd.x, 0.0, rnd.y) * (0.12 + 0.25 * act));
  float glint = pow(max(dot(Ng, H), 0.0), 3000.0) * 500.0 * lodFade;
  float sunF = 0.25 + 0.75 * fres;
  col += uSunColor * (sharp + broad + glint) * sunF * litP * uGlitter;

  // ---------------- foam / whitewater + contact lines
  vec3 foamCol = (uSunColor * litP * max(dot(N, L), 0.0) * 0.85 + uAmbSky * 0.9) * 0.9;
  vec2 flow = st.gb * 0.12;
  float pat = vnoise(P.xz * 5.5 - flow * uTime) * 0.6 + vnoise(P.xz * 13.0 + 3.7) * 0.4;
  // foam breaks up into patches and streaks; only the densest water goes fully white
  float pat2 = vnoise(P.xz * 2.1 + flow * 0.5 + 7.0);
  float foamM = smoothstep(0.2, 0.75, foamAmt * (0.25 + 0.9 * pat) * (0.5 + pat2));
  foamM += smoothstep(0.75, 1.0, foamAmt) * 0.2;
  // the pool laps onto the stage: a broken white line along the lip, pulsing with each swell crest
  float rr = length(P.xz);
  float lip = exp(-pow((rr - 9.75) / 0.35, 2.0)) * m;
  float lap = smoothstep(-0.004, 0.02, st.r) * (0.35 + 0.65 * pat) * smoothstep(0.2, 0.75, vnoise(P.xz * 1.3 + uTime * 0.2));
  foamM = max(foamM, lip * lap * 0.75);
  // contact with solids: obstacle distance field (simulated domain) …
  float sdf = texture2D(tBed, cuv).g;
  float contact = m * exp(-max(sdf, 0.0) / 0.05) * (0.35 + act * 1.2 + max(st.r, 0.0) * 10.0);
  // … and with anything else poking through (rocks, plinth): the opaque surface just under the water
  float objDepth = P.y - F0w.y;
  float isObj = step(floorHeight(F0w.xz) + 0.03, F0w.y);
  contact += isObj * (1.0 - smoothstep(0.0, 0.07, objDepth)) * 0.8;
  contact = clamp(contact * (0.6 + 0.4 * pat), 0.0, 1.0);
  col = mix(col, foamCol, clamp((foamM + contact * 0.5) * uFoam, 0.0, 0.85));

  // ---------------- distance: fog, then dissolve into the horizon
  float fog = 1.0 - exp(-uFogDensity * dist);
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  col = mix(col, uSkyHorizon, smoothstep(350.0, 820.0, dist));

  if (cover < 1.0){
    vec3 wetFloor = texture2D(uSceneColor, suv).rgb * 0.82 + texture2D(tRefl, ruv).rgb * 0.14 * uReflGain;
    wetFloor = mix(wetFloor, foamCol, clamp(foamM * uFoam, 0.0, 0.8));
    col = mix(wetFloor, col, cover);
  }

  if (uDebug > 1.5){
    col = uDebug < 2.5 ? refl : uDebug < 3.5 ? refr : uDebug < 4.5 ? N * 0.5 + 0.5 : uDebug < 5.5 ? vec3(fres) : vec3(path / 10.0, vdepth, d0 > 0.9999 ? 1.0 : 0.0);
  } else if (uDebug > 0.5){
    float e = st.r * m * 12.0;
    col = vec3(0.5 + e, 0.5 - abs(e) * 0.5, 0.5 - e) * 0.7 + vec3(foamAmt) + vec3(0.0, 0.0, 0.3) * deep;
    col = mix(col, vec3(0.0), m * (1.0 - step(0.0, texture2D(tBed, cuv).g)));
  }
  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;
