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
uniform float uMaxSlope;
uniform float uMeshDx;
varying vec3 vWorld;
float etaAt(vec2 uv){ return textureLod(uWaterState, uv, 0.0).r; }
void main(){
  vec2 xz = position.xz;
  vec2 uv = waterUv(xz);
  float m = waterDomainMask(uv);
  float sea = swell(xz).x * uDispGain;
  // chop displacement only out on the open sea (inside, the solver owns the shape)
  sea += chop(xz, 0.0).x * (1.0 - m) * 0.6;
  float y = uWaterBounds.w + sea;
  if (m > 0.0){
    // The mesh only gets what it can represent: η low-passed with a 3×3 tent at the mesh spacing (no grid-scale
    // spikes at any quality tier), and the displaced slope is soft-limited. Everything steeper or finer than the
    // mesh — ring trains, the kick heap's edge — lives in the per-pixel normals, which sample η at full resolution.
    vec2 c = clamp(uv, 0.0, 1.0);
    float o = uMeshDx * uWaterBounds.z;
    float e0 = etaAt(c);
    float eL = etaAt(c - vec2(o, 0.0)), eR = etaAt(c + vec2(o, 0.0)), eD = etaAt(c - vec2(0.0, o)), eU = etaAt(c + vec2(0.0, o));
    float eLD = etaAt(c - vec2(o)), eRU = etaAt(c + vec2(o)), eLU = etaAt(c + vec2(-o, o)), eRD = etaAt(c + vec2(o, -o));
    float eta = (4.0 * e0 + 2.0 * (eL + eR + eD + eU) + eLD + eRU + eLU + eRD) / 16.0;
    vec2 grad = vec2(eR - eL + 0.5 * (eRU + eRD - eLU - eLD), eU - eD + 0.5 * (eLU + eRU - eLD - eRD)) / (4.0 * uMeshDx);
    float s = length(grad) * uDispGain / uMaxSlope;
    float gain = uDispGain / sqrt(1.0 + s * s);
    float eg = eta * gain;
    if (eg > 0.0) eg = 0.38 * tanh(eg / 0.38); // exaggerate swells, but keep piled-up heaps from towering
    float yGain = uWaterBounds.w + eg;
    float yTrue = uWaterBounds.w + eta;
    // exaggerate crests freely; never push a thin film down through its floor
    if (eta < 0.0) yGain = max(yGain, mix(floorHeight(xz), yTrue, 0.75));
    y = mix(y, yGain, m);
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
uniform float uRefract, uCaustic, uCausticSim, uCausticScale, uGlitter, uFoam, uFoamScale, uWindRipple, uBreath;
uniform float uFresMaxShallow, uFresPow, uDeepFrom, uDeepTo, uCrest, uPoolSat, uPoolGain, uLipFoam;
uniform float uChop, uFilmNormal, uPoolAbsorb, uFresPowDeep, uFresMaxDeep, uFresAct, uFilmLook, uFilmTint, uPoolTint, uPoolReflTint, uPace;
uniform float uDebug;
varying vec3 vWorld;

// fine wind ripples: gradient of a few scrolling noise octaves (cheap, no tiling)
vec2 rippleGrad(vec2 p, float fade){
  if (fade < 0.01) return vec2(0.0);
  vec2 wd = uWind.xz;
  float ws = clamp(length(wd), 0.2, 6.0);
  vec2 g = vec2(0.0);
  float amp = 1.0, f = 2.2;
  for (int i = 0; i < 3; i++){
    vec2 q = p * f - wd * (uTime * uPace) * (0.5 / f) + float(i) * 7.3;
    float e = 0.07;
    float c = vnoise(q), cx = vnoise(q + vec2(e, 0.0)), cz = vnoise(q + vec2(0.0, e));
    g += amp * vec2(cx - c, cz - c) / e * f;
    amp *= 0.5; f *= 2.13;
  }
  return g * 0.006 * (0.4 + 0.3 * ws) * fade;
}

// slow breathing of the sheltered stage: a few long, gentle waves (slope units), wandering in strength
vec2 breathGrad(vec2 p){
  const vec3 W[4] = vec3[4](vec3(0.94, 0.34, 3.6), vec3(-0.5, 0.87, 5.1), vec3(0.2, -0.98, 2.5), vec3(-0.83, -0.56, 7.3));
  vec2 g = vec2(0.0);
  float env = vnoise(p * 0.11 + vec2(0.0, uTime * 0.03));
  for (int i = 0; i < 4; i++){
    float k = 6.2831853 / W[i].z;
    float e = 0.55 + 0.9 * (1.0 - abs(2.0 * fract(env * 1.7 + float(i) * 0.31) - 1.0));
    g += -sin(k * dot(W[i].xy, p) - 0.85 * k * uTime + float(i) * 2.3) * W[i].xy * e;
  }
  return g * 0.0035;
}

// animated cellular noise: (F1, F2) distances in cell units
vec2 voro(vec2 p, float t){
  vec2 i = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++){
    vec2 o = vec2(float(x), float(y));
    vec2 h = hash22(i + o);
    vec2 pt = o + 0.5 + 0.38 * sin(t * (0.6 + h.yx) + 6.2831853 * h);
    float d = length(pt - f);
    if (d < d1){ d2 = d1; d1 = d; } else if (d < d2) d2 = d;
  }
  return vec2(d1, d2);
}

// fine sun caustics on the stage floor: an iterated-trig caustic (curved filaments meeting at bright nodes), two
// rotated layers of different size interfering; mean ≈ 1 (calibrated offline: one layer has mean ≈ 0.122).
// \`fade\` → 1 blends to the mean once filaments get thinner than a pixel.
float causticLayer(vec2 xz, float tile, float t){
  vec2 p = mod(xz * (6.2831853 / tile), 6.2831853) - 250.0;
  vec2 i = p;
  float c = 1.0;
  for (int n = 0; n < 4; n++){
    float tt = t * (1.0 - 3.5 / float(n + 1));
    i = p + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
    c += 1.0 / length(vec2(p.x / (sin(i.x + tt) / 0.005), p.y / (cos(i.y + tt) / 0.005)));
  }
  c = 1.17 - pow(c * 0.25, 1.4);
  return pow(abs(c), 8.0);
}
float causticFine(vec2 p, float t, float fade){
  if (fade > 0.99) return 1.0;
  vec2 w = p + 0.12 * vec2(vnoise(p * 1.7 + t * 0.2), vnoise(p * 1.7 - t * 0.2 + 7.3));
  float a = causticLayer(w, uCausticScale * 8.0, t * 0.55 + 23.0);
  float b = causticLayer(mat2(0.8, -0.6, 0.6, 0.8) * w + 3.1, uCausticScale * 5.7, t * 0.47 + 61.0);
  float c = 0.7 + 1.23 * (a + b);
  return mix(c, 1.0, fade);
}

// foam as lace: a net of bubble walls. Dense foam = fat walls with bubble holes; thinning foam keeps only the lines
// of a coarser net, which breaks into streaks along the flow.
float laceAt(vec2 q, float amt, vec2 sdir, float stretch){
  // stretch along the flow: bubbles drawn into streaks
  vec2 qs = vec2(dot(q, sdir) / stretch, dot(q, vec2(-sdir.y, sdir.x)));
  vec2 f = voro(qs, uTime * 0.7 * uPace);
  vec2 g = voro(qs * 0.27 + 5.3, uTime * 0.25 * uPace);
  float wall = 1.0 - smoothstep(0.0, 0.32, f.y - f.x);      // bubble walls
  float net = 1.0 - smoothstep(0.0, 0.7, g.y - g.x);         // coarse net the foam gathers along
  float pat = 0.58 * wall + 0.42 * net;
  // dense foam: everything but the bubble holes; thinning foam: only the strongest lines of the net survive
  float th = 1.0 - min(amt, 0.92) * 1.05;
  float m = smoothstep(th, th + 0.12, pat);
  // a few loose bubbles sprinkled through thin foam
  float spark = (1.0 - smoothstep(0.05, 0.11, f.x)) * step(0.8, hash12(floor(qs) + 3.1)) * smoothstep(0.05, 0.3, amt);
  return clamp(m + spark * 0.8, 0.0, 1.0);
}
float foamLace(vec2 p, vec2 vel, float amt){
  if (amt < 0.01) return 0.0;
  const float T = 1.6;
  float ph0 = fract(uTime / T), ph1 = fract(uTime / T + 0.5);
  float w0 = 1.0 - abs(2.0 * ph0 - 1.0);
  float sp = length(vel);
  vec2 sdir = sp > 0.02 ? vel / sp : vec2(1.0, 0.0);
  float stretch = 1.0 + min(sp, 3.0) * 0.6;
  vec2 q = p / uFoamScale;
  vec2 v = vel / uFoamScale;
  float l0 = laceAt(q - v * (ph0 - 0.5) * T + floor(uTime / T) * vec2(17.3, 9.1), amt, sdir, stretch);
  float l1 = laceAt(q - v * (ph1 - 0.5) * T + floor(uTime / T + 0.5) * vec2(-11.7, 5.3) + 31.0, amt, sdir, stretch);
  return mix(l1, l0, w0);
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
  // slope at full sim resolution, widened to the pixel footprint far away (no shimmering aliasing)
  float tx = 1.0 / uSimN;
  float fp = length(fwidth(P.xz)) * uWaterBounds.z;
  float ts = clamp(fp * 0.5, tx, 3.0 * tx);
  float eL = texture2D(uWaterState, cuv - vec2(ts, 0.0)).r, eR = texture2D(uWaterState, cuv + vec2(ts, 0.0)).r;
  float eD = texture2D(uWaterState, cuv - vec2(0.0, ts)).r, eU = texture2D(uWaterState, cuv + vec2(0.0, ts)).r;
  float dxs = ts / uWaterBounds.z;
  vec2 gSim = vec2(eR - eL, eU - eD) / (2.0 * dxs);
  // curvature: crests (−) and troughs (+)
  float curv = (eL + eR + eD + eU - 4.0 * st.r) / (dxs * dxs);
  float floorY = floorHeight(P.xz);
  float depth = mix(uWaterBounds.w - floorY, uWaterBounds.w + st.r - floorY, m);
  // dry patches (water kicked away): a wet, glossy floor rather than water
  float cover = m > 0.5 ? smoothstep(0.0005, 0.012, depth) : 1.0;

  vec3 sw = swell(P.xz);
  float lodFade = 1.0 - smoothstep(25.0, 140.0, dist);
  vec3 ch = chop(P.xz, 0.0);
  float deep = smoothstep(uDeepFrom, uDeepTo, depth);
  float rr = length(P.xz);
  float stage = 1.0 - smoothstep(9.0, 10.8, rr);

  // activity: how disturbed the water is here
  vec2 vel = st.gb * m;
  float speed = length(vel);
  float foamAmt = st.a * m;
  // whitewater riding the steep face of a bore (no advection lag: it lives exactly on the front)
  float steep = length(gSim) * m;
  foamAmt = max(foamAmt, smoothstep(0.2, 0.55, steep) * smoothstep(0.015, 0.06, st.r) * (1.0 - smoothstep(0.3, 0.9, depth)) * 0.7);
  float act = clamp(speed * 0.6 + foamAmt * 1.5 + steep * 4.0, 0.0, 1.0);

  // waves on the thin film are short and steep for their height: shade them steeper, so a passing ring shears the
  // floor image and the sheen even 30 m away (the pool keeps the plain gain)
  vec2 g = mix(sw.yz, gSim, m) * uNormalGain * mix(1.0, uFilmNormal, (1.0 - deep) * m);
  g += ch.yz * deep * mix(1.0, uChop, m) * mix(1.0, 0.4, m * stage) * (0.35 + 0.65 * lodFade);
  float shelter = mix(1.0, 0.12, stage);
  // churned water (and the thin film rushing back into a kicked-out trench) is rough at the centimetre scale
  float thinFlow = (1.0 - smoothstep(0.012, 0.04, depth)) * smoothstep(0.15, 0.8, speed) * m;
  g += rippleGrad(P.xz, lodFade) * (uWindRipple * shelter + act * 2.5 + thinFlow * 6.0);
  g += breathGrad(P.xz) * uBreath * m * (0.5 + 0.5 * stage);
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
  float look = mix(uFilmLook, 1.0, deep);
  float thick0 = clamp(P.y - F0w.y, 0.0, 2.0) * look;
  vec2 off = Nv.xy * uRefract * clamp(thick0 * 3.0, 0.0, 1.0) / max(dist * 0.06, 1.0);
  vec2 ruv2 = clamp(suv + off, vec2(0.001), vec2(0.999));
  float d2 = texture2D(uSceneDepth, ruv2).r;
  vec3 Fw = worldPosFromDepth(ruv2, d2);
  if (Fw.y > P.y - 0.002 || d2 >= 1.0) { ruv2 = suv; Fw = F0w; }
  vec3 floorCol = texture2D(uSceneColor, ruv2).rgb;
  float path = d2 >= 1.0 && d0 >= 1.0 ? 50.0 : length(Fw - P);
  float vdepthTrue = max(P.y - Fw.y, 0.0);
  float vdepth = vdepthTrue * look;   // optical depth: the stage film looks like a thin skin

  // caustics on the floor: light enters the surface toward the sun from the floor point. Energy-conserving
  // (mean ≈ 1) so the sunlit floor keeps its tone; centimetre-scale net from the wind ripples + the simulated
  // wave focusing (moving bands under every ring)
  vec3 L = normalize(uSunDir);
  vec2 entry = Fw.xz + L.xz / max(L.y, 0.2) * vdepthTrue;
  vec2 euv = waterUv(entry);
  float cSim = mix(1.0, texture2D(tCaustics, clamp(euv, 0.0, 1.0)).r, waterDomainMask(euv));
  float floorLit = sunShadowHard(Fw + vec3(0.0, 0.02, 0.0));
  float cGate0 = floorLit * smoothstep(0.002, 0.02, vdepthTrue) * (1.0 - smoothstep(0.16, 0.5, vdepthTrue));
  // the fine net fades out by mid-distance; the wave-focused bands (sim resolution, no aliasing) carry on to the hero
  // camera: bright bands sliding over the sunlit floor under every passing swell are the surest sign of a thin film
  float cGate = cGate0 * (1.0 - smoothstep(12.0, 45.0, dist));
  float cGateSim = cGate0 * (1.0 - 0.5 * smoothstep(20.0, 60.0, dist));
  float cTerm = 1.0;
  if (cGate0 > 0.002){
    float cf = cGate > 0.002 ? causticFine(entry, uTime * uPace, smoothstep(0.12, 0.45, length(fwidth(P.xz)) / uCausticScale)) : 1.0;
    // calm film → a soft net; disturbed water focuses light much harder
    float cAct = 0.55 + 0.45 * vnoise(entry * 0.35 + uTime * 0.07) + act * 1.2;
    cTerm = 1.0 + (cf - 1.0) * uCaustic * cAct * cGate + (cSim - 1.0) * uCausticSim * cGateSim;
    cTerm = clamp(cTerm, 0.55, 1.75);
    floorCol *= cTerm;
  }

  // absorption + in-scatter
  vec3 sigma = ((1.0 - clamp(uWaterTint, 0.0, 1.0)) * uAbsorb + uAbsorbBase) * mix(1.0, uPoolAbsorb, deep);
  // art: absorb along a path capped by a few times the vertical depth, so the stage film stays pale and clear
  // even at grazing angles while the pool and sea go deep saturated blue
  float pathEff = min(path * look, vdepth * 4.0 + 0.01);
  vec3 T = exp(-sigma * pathEff);
  float litP = sunShadowHard(P);
  // in-scatter: the pool's own colour, pushed deeper and more saturated than the preset's base
  vec3 deepCol = uWaterDeep * mix(vec3(1.0), clamp(uWaterTint, 0.0, 1.0), uPoolSat);
  vec3 scatter = deepCol * (0.42 + 0.48 * litP) * uPoolGain;
  vec3 refr = floorCol * T + scatter * (1.0 - T);
  // the film over pale stone barely tints it; the pool beyond the lip goes saturated
  refr *= mix(vec3(1.0), clamp(uWaterTint * 1.1, 0.0, 1.2), (1.0 - deep) * uFilmTint + deep * uPoolTint);

  // ---------------- Fresnel (art-directed: clear when looking down, a strong mirror toward grazing)
  // The film is held to a sheen at grazing angles (the floor reads first); disturbed water breaks into a brighter,
  // broken mirror (many tilted facets) — the strongest cue for a kick from the hero camera; the pool keeps a mirror.
  float f0 = mix(uF0Shallow, uF0Deep, deep);
  float fresMax = mix(uFresMaxShallow, uFresMaxDeep, deep);
  // (keyed on activity and on the simulated slope, so passing rings read as moving bands of mirror over the floor)
  float actF = (1.0 - deep) * max(smoothstep(0.05, 0.7, act), smoothstep(0.02, 0.12, steep));
  fresMax = mix(fresMax, max(fresMax, uFresAct), actF);
  float fres = clamp(f0 + (fresMax - f0) * pow(1.0 - NdV, mix(uFresPow, uFresPowDeep, deep)), 0.0, 1.0);
  vec3 reflC = refl * uReflGain;
  float lum = dot(reflC, vec3(0.299, 0.587, 0.114));
  reflC = max(mix(vec3(lum), reflC, 1.12), 0.0);
  // deep water: the mirror takes on a little of the water's own colour (reads as depth, not as glass)
  reflC = mix(reflC, reflC * clamp(uWaterTint * 1.25, 0.0, 1.3), deep * uPoolReflTint);
  vec3 col = mix(refr, reflC, fres);

  // ---------------- sun glitter (HDR, shadowed by the canopy)
  vec3 H = normalize(L + V);
  float NdH = max(dot(N, H), 0.0);
  float sharp = pow(NdH, 2200.0) * 220.0;
  float broad = pow(NdH, 160.0) * 3.0;
  // glints: tiny random facets riding on the surface, livelier where the water is disturbed
  vec2 cell = floor(P.xz * 9.0);
  vec2 rnd = hash22(cell + floor(uTime * 5.0 * uPace)) - 0.5;
  vec3 Ng = normalize(N + vec3(rnd.x, 0.0, rnd.y) * (0.12 + 0.25 * act));
  float glint = pow(max(dot(Ng, H), 0.0), 3000.0) * 500.0 * lodFade;
  float sunF = 0.25 + 0.75 * fres;
  col += uSunColor * (sharp + broad + glint) * sunF * litP * uGlitter;
  // ring crests catch a thin bright line of sky; troughs go a touch darker (reads the waves at grazing angles)
  // (at a grazing view the stage mirrors a near-uniform lilac wall, so shearing alone can't carry a ring: the crest
  // lines and trough shadows do)
  float cr = clamp(-curv * uCrest, -1.0, 1.0) * m * smoothstep(0.004, 0.03, depth);
  vec3 skyLine = mix(uSkyHorizon, uSkyZenith, 0.6) * 0.9 + uSunColor * litP * 0.06;
  col = cr > 0.0 ? mix(col, max(col, skyLine) * 1.15, cr * 0.55 * (0.55 + 0.45 * fres)) : col * (1.0 + 0.3 * cr);

  // ---------------- foam / whitewater + contact lines (lace, never paint)
  vec3 foamCol = (uSunColor * litP * max(dot(N, L), 0.0) * 0.8 + uAmbSky * 0.85) * 0.85;
  // contact with solids: obstacle distance field (simulated domain) — a wet run-up band that grows with the local
  // water level and flow, and laps irregularly
  float sdf = texture2D(tBed, cuv).g;
  float objDepth = P.y - F0w.y;
  float isObj = step(floorHeight(F0w.xz) + 0.03, F0w.y);
  // lapping noise only where there is an edge to lap at
  bool nearEdge = sdf < 0.8 || isObj > 0.5 || abs(rr - 9.7) < 0.7;
  float lapN = nearEdge ? vnoise3(vec3(P.xz * 1.9, uTime * 0.6 * uPace)) : 0.5;
  float runup = (0.035 + max(st.r, 0.0) * 1.6 + speed * 0.05) * (0.45 + 1.1 * lapN);
  float contact = m * exp(-max(sdf, 0.0) / max(runup, 0.01)) * (0.35 + act * 0.9 + max(st.r, 0.0) * 8.0);
  // … and with anything else poking through (rocks, plinth): the opaque surface just under the water
  contact = max(contact, isObj * (1.0 - smoothstep(0.0, 0.025 + 0.06 * lapN, objDepth)) * (0.45 + act));
  // the pool laps onto the stage lip, pulsing with each swell crest
  // the stage edge: where the film meets the pool, small waves trip over the lip and break into a thin, broken line
  float lipW = 0.07 + 0.09 * lapN + max(st.r, 0.0) * 1.5;
  float lip = exp(-pow((rr - 9.66 - 0.12 * lapN) / lipW, 2.0)) * m;
  float lap = (0.5 + 0.5 * smoothstep(-0.004, 0.015, st.r)) * smoothstep(0.3, 0.65, vnoise(P.xz * 1.6 + uTime * uPace * vec2(0.23, -0.15)));
  float foamTot = clamp(max(foamAmt, max(contact * 0.75, min(lip * lap * uLipFoam, 0.6))), 0.0, 1.0);
  // lace where bubbles are resolvable; its average coverage once they shrink below a couple of pixels
  float fpw = length(fwidth(P.xz));
  float laceLod = smoothstep(0.25, 0.8, fpw / uFoamScale);
  float lace = foamTot > 0.01 ? (laceLod < 0.99 ? foamLace(P.xz, vel, foamTot) : 0.0) : 0.0;
  lace = mix(lace, smoothstep(0.05, 0.9, foamTot) * 0.75, laceLod);
  float foamA = lace * (0.38 + 0.47 * foamTot) * uFoam;
  // aerated water under and around foam: milkier, lit from inside
  col = mix(col, uWaterTint * (uAmbSky + uSunColor * litP * 0.25) * 0.9, clamp(foamTot * 0.25, 0.0, 0.3) * (1.0 - fres * 0.5));
  col = mix(col, foamCol, clamp(foamA, 0.0, 0.88));

  // ---------------- distance: fog, then dissolve into the horizon
  float fog = 1.0 - exp(-uFogDensity * dist);
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  col = mix(col, uSkyHorizon, smoothstep(350.0, 820.0, dist));

  if (cover < 1.0){
    // kicked-away patch: bare wet stone. With the film this clear, the floor under it already reads as wet stone, so
    // the patch is only a little darker (water still in the pores) with a patchy, broken gloss and draining streaks —
    // it must not punch a dark hole into the pale floor
    float sheen = 0.45 + 0.55 * vnoise(P.xz * 7.0 + vel * 0.3);
    vec3 wetFloor = texture2D(uSceneColor, suv).rgb * 0.72 * (1.0 - 0.6 * fres) + reflC * fres * 0.9 * sheen;
    wetFloor = mix(wetFloor, foamCol, clamp(foamA, 0.0, 0.8));
    col = mix(wetFloor, col, cover);
  }

  // uDebug: 1 η/foam map · 2 reflection · 3 refraction · 4 normal · 5 Fresnel · 6 path/depth · 7 foam (alpha, amount,
  // lace) · 8 (cover, depth×10, speed/2) · 9 caustic term
  if (uDebug > 1.5){
    col = uDebug < 2.5 ? refl : uDebug < 3.5 ? refr : uDebug < 4.5 ? N * 0.5 + 0.5 : uDebug < 5.5 ? vec3(fres)
        : uDebug < 6.5 ? vec3(path / 10.0, vdepth, d0 > 0.9999 ? 1.0 : 0.0) : uDebug < 7.5 ? vec3(foamA, foamTot, lace) : uDebug < 8.5 ? vec3(cover, depth * 10.0, speed * 0.5) : vec3(cTerm * 0.5);
  } else if (uDebug > 0.5){
    float e = st.r * m * 12.0;
    col = vec3(0.5 + e, 0.5 - abs(e) * 0.5, 0.5 - e) * 0.7 + vec3(foamAmt) + vec3(0.0, 0.0, 0.3) * deep;
    col = mix(col, vec3(0.0), m * (1.0 - step(0.0, texture2D(tBed, cuv).g)));
  }
  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;
