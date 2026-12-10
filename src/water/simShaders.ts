import { FLOOR_GLSL, NOISE_GLSL } from '../core/glsl';

/**
 * GPU shallow-water solver, staggered (MAC) grid, after Chentanez & Müller 2010
 * ("Real-time simulation of large bodies of water with small scale details"):
 *
 *   internal state texel (i,j):  r = η (surface elevation above rest, m) at the cell centre (i+½, j+½);
 *                                    depth h = max(η + rest − b, 0) with b the analytic floor height
 *   (half-float everywhere: storing η instead of h keeps ~1e-5 m precision even over the deep pool, halves the
 *    bandwidth of a bandwidth-bound solver, and lets advection use hardware bilinear filtering)
 *                                g = u  (x-velocity, m/s)           on the east face  (i+1, j+½)
 *                                b = w  (z-velocity, m/s)           on the north face (i+½, j+1)
 *                                a = foam 0..1                      at the cell centre
 *   bed texel:                   r = floor height b, g = signed distance to nearest solid (m),
 *                                b = sponge 0..1 (absorbing edge), a = solid flag
 *
 * One sub-step = two passes:
 *   VELOCITY  semi-Lagrangian advection of u, w, foam; pressure gradient −g∇η; bodies + splats; friction;
 *             wet/dry and wall conditions; sponge toward the incoming swell; CFL clamp.
 *   HEIGHT    h ← h − Δt ∇·(h̃ u)  with upwind face depth h̃ = h_donor + boost, and every donor's outflow
 *             scaled so it can never export more water than it holds (positivity, exact conservation);
 *             foam sources; conservative smoothing; sponge.
 */

export const SIM_COMMON = /* glsl */ `
precision highp float;
precision highp int;
uniform highp sampler2D tState;
uniform highp sampler2D tBed;
uniform vec2 uN;
uniform float uDx;
uniform float uDt;
uniform float uG;
uniform float uRest;
uniform float uTime;
uniform vec4 uDomain; // minX, minZ, size, 0
ivec2 cl(ivec2 c){ return clamp(c, ivec2(0), ivec2(uN) - 1); }
${FLOOR_GLSL}
/** analytic floor at the centre of cell c (exactly what FLOOR_GLSL gives every other shader) */
float bedAt(ivec2 c){ return floorHeight(uDomain.xy + (vec2(cl(c)) + 0.5) * uDx); }
float depthOf(float eta, float b){ return max(eta + uRest - b, 0.0); }
vec4 S(ivec2 c){ return texelFetch(tState, cl(c), 0); }
vec4 Bd(ivec2 c){ return texelFetch(tBed, cl(c), 0); }
/** p in cell-corner units (cell i spans [i, i+1]) → world xz */
vec2 toWorld(vec2 p){ return uDomain.xy + p * uDx; }

uniform vec4 uSwell[3]; // dir.x, dir.z, k, amp
uniform float uSwellC;  // phase speed
uniform float uSwellH;  // carrier depth (H + boost)
float swellEta(vec2 xz, out vec2 vel){
  float e = 0.0; vel = vec2(0.0);
  for (int i = 0; i < 3; i++){
    vec4 s = uSwell[i];
    float ph = s.z * (dot(s.xy, xz) - uSwellC * uTime);
    float h = s.w * cos(ph);
    e += h;
    vel += s.xy * h * uSwellC / uSwellH;
  }
  return e;
}
`;

/** Stroke (swept body) helpers shared by the velocity, height and ripple passes. */
export const STROKE_GLSL = /* glsl */ `
#define MAX_STROKES 8
uniform vec4 uStrokeA[MAX_STROKES]; // ax, az, bx, bz
uniform vec4 uStrokeB[MAX_STROKES]; // radius, vx, vz, power
uniform int uStrokeN;
uniform vec2 uStrokeT;              // body path parameter at the start / end of this sub-step
uniform float uBowGain;

/**
 * Along-path weight of one sub-step's segment p0→p1 at path coordinate sA: a trapezoid whose ramps (fixed width
 * W = R/2) are centred on the segment ends, so the weights of consecutive sub-steps sum to exactly 1 at every point of
 * the path whatever their lengths — no seam (and no row of teeth) where one sub-step's segment meets the next.
 * Scaled by R/L so the total a point receives as a body passes stays ~R/L, as it was with per-capsule forcing.
 */
float alongWeight(float sA, float L, float R){
  float W = 0.5 * R;
  return (clamp(sA / W + 0.5, 0.0, 1.0) - clamp((sA - L) / W + 0.5, 0.0, 1.0)) * R / max(L, 0.25 * R);
}

/** sharp ring at the body's rim (m per sub-step): the high-frequency kick that seeds dispersive ripple trains */
float strokeRim(vec2 x, float gain){
  float dh = 0.0;
  for (int i = 0; i < MAX_STROKES; i++){
    if (i >= uStrokeN) break;
    vec4 A = uStrokeA[i]; vec4 B = uStrokeB[i];
    float R = B.x; float spd = length(B.yz);
    vec2 p0 = mix(A.xy, A.zw, uStrokeT.x), p1 = mix(A.xy, A.zw, uStrokeT.y);
    vec2 pa = x - p0, ba = p1 - p0;
    float L = length(ba);
    if (L < 1e-5) continue;
    vec2 pdir = ba / L;
    float sA = dot(pa, pdir);
    float dl = length(pa - pdir * sA);
    if (dl > 2.0 * R) continue;
    // a ring running along both sides of the path, hollow along its centre (the wake)
    float ring = exp(-pow((dl - 0.8 * R) / (0.28 * R + 0.05), 2.0));
    dh += B.w * min(spd / 5.0, 1.6) * gain * alongWeight(sA, L, R) * (ring - 0.6 * exp(-pow(dl / (0.5 * R), 2.0)));
  }
  return dh;
}

/** direct displacement (m) of all bodies during this sub-step at world point x: water heaped ahead of the body,
 *  a trough behind. Proportional to the distance swept (not time), so it is frame-rate independent. */
float strokeBow(vec2 x){
  float dh = 0.0;
  for (int i = 0; i < MAX_STROKES; i++){
    if (i >= uStrokeN) break;
    vec4 A = uStrokeA[i]; vec4 B = uStrokeB[i];
    float R = B.x; vec2 vb = B.yz; float spd = length(vb);
    if (spd < 1e-3) continue;
    vec2 dir = vb / spd;
    vec2 p0 = mix(A.xy, A.zw, uStrokeT.x), p1 = mix(A.xy, A.zw, uStrokeT.y);
    float swept = length(p1 - p0) / R;
    // cheap reject against the swept capsule
    vec2 pa = x - p0, ba = p1 - p0;
    float hh = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
    vec2 rq = pa - ba * hh;
    if (dot(rq, rq) > 16.0 * R * R) continue;
    // the body's displacement is spread along the path it swept this sub-step (4 positions), so a fast drag leaves
    // one continuous bow wave rather than a bead per sub-step
    float acc = 0.0;
    for (int k = 1; k <= 4; k++){
      vec2 rel = x - mix(p0, p1, float(k) * 0.25);
      vec2 loc = vec2(dot(rel, dir), dot(rel, vec2(-dir.y, dir.x))) / R;
      // crescent heaped ahead, hollow behind — equal areas, so the bow moves water rather than creating it
      float ahead = exp(-((loc.x - 1.1) * (loc.x - 1.1) * 2.0 + loc.y * loc.y * 0.8));
      float behind = exp(-((loc.x + 0.5) * (loc.x + 0.5) * 2.0 + loc.y * loc.y * 0.8));
      acc += 0.25 * (ahead - behind);
    }
    dh += B.w * uBowGain * min(swept, 1.0) * min(spd / 5.0, 1.4) * acc;
  }
  return dh;
}
`;

export const VELOCITY_FRAG = /* glsl */ `
${SIM_COMMON}
${STROKE_GLSL}
uniform highp sampler2D tForce;
uniform float uForceScale;
uniform float uFricLin, uFricQuad, uVMax, uDryEps;
uniform float uBodyRate, uBodyGain, uBodyPush, uFoamStroke, uBodyDig, uBoostV;
uniform float uSpongeRate;

const vec4 FMAX = vec4(0.08, 3.0, 3.0, 0.3);
vec4 forceRaw(ivec2 c){ return texelFetch(tForce, cl(c), 0); }
vec4 forceAt(ivec2 c){
  vec4 f = 4.0 * forceRaw(c)
         + 2.0 * (forceRaw(c + ivec2(1, 0)) + forceRaw(c + ivec2(-1, 0)) + forceRaw(c + ivec2(0, 1)) + forceRaw(c + ivec2(0, -1)))
         + forceRaw(c + ivec2(1, 1)) + forceRaw(c + ivec2(-1, 1)) + forceRaw(c + ivec2(1, -1)) + forceRaw(c + ivec2(-1, -1));
  f /= 16.0;
  f.a *= 0.35;
  return clamp(f, -FMAX, FMAX);
}

// hardware-bilinear lookups of the staggered fields (p in cell-corner units)
float sampleU(vec2 p){ return texture2D(tState, (p - vec2(0.5, 0.0)) / uN).g; }
float sampleW(vec2 p){ return texture2D(tState, (p - vec2(0.0, 0.5)) / uN).b; }
float sampleFoam(vec2 p){ return texture2D(tState, p / uN).a; }

/** bodies drag the water at world point x toward their velocity, and shove it aside; returns foam rate */
float applyBodies(vec2 x, float depth, inout vec2 vel){
  float foam = 0.0;
  float k = 1.0 - exp(-uBodyRate * uDt);
  for (int i = 0; i < MAX_STROKES; i++){
    if (i >= uStrokeN) break;
    vec4 A = uStrokeA[i]; vec4 B = uStrokeB[i];
    float R = B.x; vec2 vb = B.yz; float pw = B.w;
    vec2 p0 = mix(A.xy, A.zw, uStrokeT.x), p1 = mix(A.xy, A.zw, uStrokeT.y);
    float spd = length(vb);
    vec2 dir = vb / max(spd, 1e-4);
    vec2 ba = p1 - p0;
    float L = length(ba);
    vec2 pdir = L > 1e-4 ? ba / L : dir;
    // core: the body's capsule, extended back by half a radius so consecutive sub-steps overlap (dragging toward the
    // body's velocity is nearly idempotent, so overlap is harmless — a gap would leave a notch per sub-step)
    vec2 p0e = p0 - pdir * 0.5 * R;
    vec2 pe = x - p0e, be = p1 - p0e;
    float hh = clamp(dot(pe, be) / max(dot(be, be), 1e-8), 0.0, 1.0);
    float d = length(pe - be * hh);
    if (d > 2.4 * R) continue;
    float core = 1.0 - smoothstep(0.5 * R, R, d);
    // a foot only drives the top of the column: depth-averaged momentum = v · dig / depth
    float dig = uBodyDig * (0.4 + 0.6 * pw);
    float share = min(1.0, dig / max(depth, 0.02));
    vel = mix(vel, vb * uBodyGain * share, core * k * pw);
    // water shoved aside: lateral to the path, weighted along it by a partition of unity across sub-steps (additive,
    // so it must not double up or notch where segments meet)
    vec2 pa = x - p0;
    float sA = dot(pa, pdir);
    vec2 perp = pa - pdir * sA;
    float dl = length(perp);
    vec2 rad = dl > 1e-4 ? perp / dl : vec2(-pdir.y, pdir.x);
    float rim = smoothstep(0.45 * R, R, dl) * (1.0 - smoothstep(R, 2.4 * R, dl));
    float wA = L > 1e-4 ? alongWeight(sA, L, R) : 0.0;
    vel += rad * spd * uBodyPush * share * rim * 0.45 * wA * pw * k;
    foam += pw * (core * 0.6 + rim * 0.45 * min(wA, 1.0)) * min(spd / 4.0, 1.5);
  }
  return foam;
}

void main(){
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 s = S(c);
  vec4 bC = Bd(c);
  float solidE = Bd(c + ivec2(1, 0)).a, solidN = Bd(c + ivec2(0, 1)).a;
  vec4 sE = S(c + ivec2(1, 0)), sN = S(c + ivec2(0, 1));
  vec4 sS = S(c + ivec2(0, -1)), sW = S(c + ivec2(-1, 0));
  vec4 sSE = S(c + ivec2(1, -1)), sNW = S(c + ivec2(-1, 1));
  float b0 = bedAt(c);
  float hC = depthOf(s.r, b0), hE = depthOf(sE.r, bedAt(c + ivec2(1, 0))), hN = depthOf(sN.r, bedAt(c + ivec2(0, 1)));
  float ex = uDt / uDx;

  // --- semi-Lagrangian advection on the staggered grid
  vec2 pu = vec2(c) + vec2(1.0, 0.5);
  vec2 vU = vec2(s.g, 0.25 * (s.b + sE.b + sS.b + sSE.b));
  float u = sampleU(pu - ex * vU);
  vec2 pw = vec2(c) + vec2(0.5, 1.0);
  vec2 vW = vec2(0.25 * (s.g + sW.g + sN.g + sNW.g), s.b);
  float w = sampleW(pw - ex * vW);
  vec2 pc = vec2(c) + 0.5;
  vec2 vC = vec2(0.5 * (s.g + sW.g), 0.5 * (s.b + sS.b));
  float foam = sampleFoam(pc - ex * vC);

  // --- pressure gradient (surface slope); the loose limit only matters for absurd cliffs next to dry cells
  u -= uG * uDt * clamp(sE.r - s.r, -1.0, 1.0) / uDx;
  w -= uG * uDt * clamp(sN.r - s.r, -1.0, 1.0) / uDx;
  // --- selective grid-scale viscosity: a face velocity far from its neighbours' average is a 2Δx mode
  // (non-propagating in this scheme) — relax it; smooth flow is untouched
  float uAvg = 0.25 * (sW.g + sE.g + sN.g + sS.g), wAvg = 0.25 * (sW.b + sE.b + sN.b + sS.b);
  u = mix(u, uAvg, 0.5 * smoothstep(0.3, 1.5, abs(u - uAvg)));
  w = mix(w, wAvg, 0.5 * smoothstep(0.3, 1.5, abs(w - wAvg)));

  // --- external forcing: splats (Δ per frame, spread over the sub-steps) and bodies
  float eta = s.r;
  if (uForceScale > 0.0){
    // external splats: tent-filtered (no grid-scale content reaches the solver) and clamped per frame,
    // so no input, however violent or point-like, can inject a spike
    vec4 fC = forceAt(c), fE = forceAt(c + ivec2(1, 0)), fN = forceAt(c + ivec2(0, 1));
    u += 0.5 * (fC.g + fE.g) * uForceScale;
    w += 0.5 * (fC.b + fN.b) * uForceScale;
    eta += fC.r * uForceScale;
    foam += fC.a * uForceScale;
  }
  if (uStrokeN > 0){
    vec2 vu = vec2(u, vU.y), vw = vec2(vW.x, w);
    applyBodies(toWorld(pu), 0.5 * (hC + hE) + uBoostV, vu);
    applyBodies(toWorld(pw), 0.5 * (hC + hN) + uBoostV, vw);
    u = vu.x; w = vw.y;
    vec2 vc = vC;
    foam += uFoamStroke * uDt * applyBodies(toWorld(pc), hC + uBoostV, vc);
    // the heap is a surface feature: in deep water it is a smaller fraction of the column
    eta += clamp(strokeBow(toWorld(pc)), -0.03, 0.03) * min(1.0, 0.45 / max(hC + uBoostV, 0.05));
  }
  eta = clamp(eta, b0 - uRest, 1.2); // never below the floor; never an absurd tower

  // --- friction: linear + bottom drag ∝ |u|/h (implicit, unconditionally stable)
  float hu = max(0.5 * (hC + hE), 0.02), hw = max(0.5 * (hC + hN), 0.02);
  u /= 1.0 + uDt * (uFricLin + uFricQuad * abs(u) / hu);
  w /= 1.0 + uDt * (uFricLin + uFricQuad * abs(w) / hw);

  // --- wet/dry: no flow out of a dry donor, none between two dry cells
  if ((u > 0.0 && hC < uDryEps) || (u < 0.0 && hE < uDryEps)) u = 0.0;
  if ((w > 0.0 && hC < uDryEps) || (w < 0.0 && hN < uDryEps)) w = 0.0;
  // --- walls: faces touching a solid cell carry no flow (perfect reflection)
  if (bC.a > 0.5 || solidE > 0.5) u = 0.0;
  if (bC.a > 0.5 || solidN > 0.5) w = 0.0;

  // --- absorbing edge, relaxing toward the incoming swell
  float sp = bC.b;
  if (sp > 0.0){
    float k = 1.0 - exp(-uSpongeRate * sp * sp * uDt);
    vec2 vs; swellEta(toWorld(pu), vs); u = mix(u, vs.x, k);
    swellEta(toWorld(pw), vs); w = mix(w, vs.y, k);
    foam *= 1.0 - k;
  }

  // --- CFL + hard cap
  float vcap = min(uVMax, 0.8 * uDx / uDt);
  u = clamp(u, -vcap, vcap);
  w = clamp(w, -vcap, vcap);
  if (!(abs(u) < 1e4)) u = 0.0; // NaN guard
  if (!(abs(w) < 1e4)) w = 0.0;
  if (!(abs(eta) < 1e3)) eta = max(0.0, b0 - uRest);
  gl_FragColor = vec4(eta, u, w, clamp(foam, 0.0, 1.0));
}
`;

export const HEIGHT_FRAG = /* glsl */ `
${SIM_COMMON}
uniform float uBoost, uDryEps, uSmooth, uSpongeRate, uHCap, uHyper;
uniform float uFoamDecay, uFoamSteep, uFoamSteepT, uFoamConv, uFoamConvT, uFoamSpeed, uFoamSpeedT;

// flux-carrying depth: + virtual boost on wet cells, capped so the local gravity-wave speed √(g·h̃) can never
// exceed the sub-step's CFL limit even where water piles up (the cap is what keeps violent input stable)
float hEff(float h){ return min(h + uBoost * smoothstep(0.003, 0.03, h), uHCap); }
/** donor scale: fraction of its outflow a cell can actually supply this step */
float donor(float h, float uE, float uW, float wN, float wS){
  float out_ = uDt / uDx * hEff(h) * (max(uE, 0.0) + max(-uW, 0.0) + max(wN, 0.0) + max(-wS, 0.0));
  return out_ > h ? h / max(out_, 1e-12) : 1.0;
}

void main(){
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 C = S(c), E = S(c + ivec2(1, 0)), W = S(c + ivec2(-1, 0)), N = S(c + ivec2(0, 1)), So = S(c + ivec2(0, -1));
  vec4 SE = S(c + ivec2(1, -1)), WW = S(c + ivec2(-2, 0)), SW = S(c + ivec2(-1, -1)), NW = S(c + ivec2(-1, 1)), SS = S(c + ivec2(0, -2));
  vec4 bC = Bd(c);
  float b0 = bedAt(c);
  float hC = depthOf(C.r, b0);
  float hE = depthOf(E.r, bedAt(c + ivec2(1, 0))), hW = depthOf(W.r, bedAt(c + ivec2(-1, 0)));
  float hN = depthOf(N.r, bedAt(c + ivec2(0, 1))), hS = depthOf(So.r, bedAt(c + ivec2(0, -1)));
  float hSE = depthOf(SE.r, bedAt(c + ivec2(1, -1))), hWW = depthOf(WW.r, bedAt(c + ivec2(-2, 0)));
  float hSW = depthOf(SW.r, bedAt(c + ivec2(-1, -1))), hNW = depthOf(NW.r, bedAt(c + ivec2(-1, 1)));
  float hSS = depthOf(SS.r, bedAt(c + ivec2(0, -2)));
  float NE = S(c + ivec2(1, 1)).r, EE = S(c + ivec2(2, 0)).r, NN = S(c + ivec2(0, 2)).r;

  float sC = donor(hC, C.g, W.g, C.b, So.b);
  float sE = donor(hE, E.g, C.g, E.b, SE.b);
  float sW = donor(hW, W.g, WW.g, W.b, SW.b);
  float sN = donor(hN, N.g, NW.g, N.b, C.b);
  float sS = donor(hS, So.g, SW.g, So.b, SS.b);

  float Fe = C.g > 0.0 ? C.g * hEff(hC) * sC : C.g * hEff(hE) * sE;
  float Fw = W.g > 0.0 ? W.g * hEff(hW) * sW : W.g * hEff(hC) * sC;
  float Fn = C.b > 0.0 ? C.b * hEff(hC) * sC : C.b * hEff(hN) * sN;
  float Fs = So.b > 0.0 ? So.b * hEff(hS) * sS : So.b * hEff(hC) * sC;
  float dh = -uDt / uDx * (Fe - Fw + Fn - Fs);

  // conservative smoothing of η between wet fluid neighbours (pairwise symmetric → mass-exact)
  if (bC.a < 0.5 && hC > uDryEps){
    float acc = 0.0;
    float sE_ = Bd(c + ivec2(1, 0)).a, sW_ = Bd(c + ivec2(-1, 0)).a, sN_ = Bd(c + ivec2(0, 1)).a, sS_ = Bd(c + ivec2(0, -1)).a;
    // pair-symmetric limiter (what C gains, the neighbour loses — exactly): never move more than 20 % of the
    // donor's depth
    if (sE_ < 0.5 && hE > uDryEps) acc += clamp(E.r - C.r, -0.2 * hC, 0.2 * hE);
    if (sW_ < 0.5 && hW > uDryEps) acc += clamp(W.r - C.r, -0.2 * hC, 0.2 * hW);
    if (sN_ < 0.5 && hN > uDryEps) acc += clamp(N.r - C.r, -0.2 * hC, 0.2 * hN);
    if (sS_ < 0.5 && hS > uDryEps) acc += clamp(So.r - C.r, -0.2 * hC, 0.2 * hS);
    dh += min(uSmooth * uDt, 0.2) * acc;
    // hyper-diffusion −κ∇⁴η in flux form: kills the 2Δx modes the staggered forward-backward scheme leaves
    // undamped (and that violent input excites) while leaving metre-scale waves essentially untouched
    if (sE_ + sW_ + sN_ + sS_ < 0.5 && min(min(hE, hW), min(hN, hS)) > uDryEps){
      float lC = E.r + W.r + N.r + So.r - 4.0 * C.r;
      float lE = EE + C.r + NE + SE.r - 4.0 * E.r;
      float lW = C.r + WW.r + NW.r + SW.r - 4.0 * W.r;
      float lN = NE + NW.r + NN + C.r - 4.0 * N.r;
      float lS = SE.r + SW.r + C.r + SS.r - 4.0 * So.r;
      float bih = lE + lW + lN + lS - 4.0 * lC;
      dh -= uHyper * clamp(bih, -4.0 * hC, 4.0 * hC);
    }
  }
  float h = max(hC + dh, 0.0);
  if (bC.a > 0.5) h = max(uRest - b0, 0.0);

  // foam: steep fronts, convergence (impacts, collisions), fast shallow flow
  float foam = C.a;
  if (hC > uDryEps){
    vec2 grad = vec2(E.r - W.r, N.r - So.r) / (2.0 * uDx);
    float div = (C.g - W.g + C.b - So.b) / uDx;
    vec2 vel = vec2(0.5 * (C.g + W.g), 0.5 * (C.b + So.b));
    float shallow = 1.0 - smoothstep(0.1, 0.6, hC);
    float src = uFoamSteep * max(length(grad) - uFoamSteepT, 0.0)
              + uFoamConv * max(-div - uFoamConvT, 0.0)
              + uFoamSpeed * shallow * max(length(vel) - uFoamSpeedT, 0.0);
    foam += uDt * min(src, 6.0);
  }
  foam *= exp(-uDt / uFoamDecay);

  // absorbing edge: relax the depth toward the incoming swell
  float sp = bC.b;
  if (sp > 0.0){
    vec2 vs;
    float target = max(uRest + swellEta(toWorld(vec2(c) + 0.5), vs) - b0, 0.0);
    h = mix(h, target, 1.0 - exp(-uSpongeRate * sp * sp * uDt));
  }
  float eta = h + b0 - uRest;
  if (!(abs(eta) < 1e3)) eta = max(0.0, b0 - uRest);
  gl_FragColor = vec4(eta, C.g, C.b, clamp(foam, 0.0, 1.0));
}
`;

/** Ripple layer:  r = η_r, g = ∂η_r/∂t.  Symplectic Euler, 13-point stencil. */
export const RIPPLE_FRAG = /* glsl */ `
${SIM_COMMON}
${STROKE_GLSL}
${NOISE_GLSL}
uniform highp sampler2D tRip;
uniform highp sampler2D tForce;
uniform float uForceScale, uShare;
uniform float uC2, uBeta, uDamp, uVisc, uDryEps, uThinDamp, uRimGain, uMaxEta;
uniform vec2 uWind; uniform float uWindForce, uShelter, uChurn;
float e(ivec2 c){ return texelFetch(tRip, cl(c), 0).r; }
vec2 R(ivec2 c){ return texelFetch(tRip, cl(c), 0).rg; }
void main(){
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 bC = Bd(c);
  vec4 s = S(c);
  float hC = depthOf(s.r, bedAt(c));
  if (bC.a > 0.5 || hC < 0.002){ gl_FragColor = vec4(0.0); return; }
  vec2 C = R(c), E = R(c + ivec2(1, 0)), W = R(c + ivec2(-1, 0)), N = R(c + ivec2(0, 1)), So = R(c + ivec2(0, -1));
  float lapC = E.x + W.x + N.x + So.x - 4.0 * C.x;
  float lapE = e(c + ivec2(2, 0)) + C.x + e(c + ivec2(1, 1)) + e(c + ivec2(1, -1)) - 4.0 * E.x;
  float lapW = C.x + e(c + ivec2(-2, 0)) + e(c + ivec2(-1, 1)) + e(c + ivec2(-1, -1)) - 4.0 * W.x;
  float lapN = e(c + ivec2(1, 1)) + e(c + ivec2(-1, 1)) + e(c + ivec2(0, 2)) + C.x - 4.0 * N.x;
  float lapS = e(c + ivec2(1, -1)) + e(c + ivec2(-1, -1)) + C.x + e(c + ivec2(0, -2)) - 4.0 * So.x;
  float bih = lapE + lapW + lapN + lapS - 4.0 * lapC;
  float lapV = E.y + W.y + N.y + So.y - 4.0 * C.y;
  float dx2 = uDx * uDx;
  float acc = uC2 * lapC / dx2 - uBeta * bih / (dx2 * dx2) - uDamp * C.y + uVisc * lapV / dx2;
  // a film thinner than a few cm (wet/dry edges, kicked-away patches) damps ripples hard; the 7 cm stage film
  // itself rings freely so a kick crosses the whole stage and comes back off the walls
  acc -= uThinDamp * (1.0 - smoothstep(0.012, 0.035, hC)) * C.y;
  float v = C.y + uDt * acc;
  // forcing: share of splat + body displacement
  float fr = clamp(texelFetch(tForce, c, 0).r, -0.12, 0.12);
  v += uShare * fr * uForceScale / uDt;
  vec2 x = toWorld(vec2(c) + 0.5);
  if (uStrokeN > 0) v += (uShare * strokeBow(x) + strokeRim(x, uRimGain)) / uDt;
  // churned water stays rough: stochastic forcing where the shallow-water flow is violent (foam, shear, convergence)
  vec4 sW = S(c + ivec2(-1, 0)), sS = S(c + ivec2(0, -1));
  float div = (s.g - sW.g + s.b - sS.b) / uDx;
  float churn = clamp(s.a * 1.2 + abs(div) * 0.12 + length(vec2(s.g, s.b)) * 0.15 - 0.05, 0.0, 1.0);
  // band-limited noise (≥ 3 cells): white per-cell noise would excite the grid-scale modes the stencil
  // can't propagate, which read as a chain-mail shimmer instead of chop
  float nsc = 1.0 / max(0.22, 3.0 * uDx);
  vec2 seed = hash22(vec2(floor(uTime * 30.0), 7.0)) * 517.0;
  float perStep = uDt * 60.0; // stochastic forcing is defined per 1/60 s, independent of the sub-step count
  if (churn > 0.001) v += uChurn * churn * (vnoise(x * nsc + seed) - 0.5) * perStep;
  // wind: stochastic forcing, gusty patches moving with the wind
  float ws = length(uWind);
  if (ws > 0.01){
    float gust = vnoise(x * 0.18 - uWind * uTime * 0.18) * vnoise(x * 0.07 + 3.1 - uWind * uTime * 0.06);
    float shelter = mix(uShelter, 1.0, smoothstep(9.0, 11.0, length(x)));
    float n = vnoise(x * nsc * 0.8 + seed.yx + 91.0) - 0.5;
    v += uWindForce * 1.8 * ws * ws * shelter * (0.25 + 2.5 * gust * gust) * n * perStep;
  }
  float eta = C.x + uDt * v;
  // selective hyper-diffusion: removes the 2Δx (checkerboard) mode that hard edges and the 13-point stencil can
  // excite, while metre-scale rings are untouched (damping ∝ (kΔx)⁴)
  eta -= 0.009 * clamp(bih, -0.5, 0.5);
  // edges absorb
  float k = bC.b; eta *= 1.0 - k * 0.2; v *= 1.0 - k * 0.2;
  eta = clamp(eta, -uMaxEta, uMaxEta);
  v = clamp(v, -3.0, 3.0);
  if (!(abs(eta) < 1.0)) { eta = 0.0; v = 0.0; }
  gl_FragColor = vec4(eta, v, 0.0, 0.0);
}
`;

/** Collocated, filterable export: r = η (sim + ripples), g = vx, b = vz, a = foam. */
export const EXPORT_FRAG = /* glsl */ `
${SIM_COMMON}
uniform highp sampler2D tRip;
uniform float uDryEps;
float etaAt(ivec2 c, out float ok){
  vec4 s = S(c);
  ok = Bd(c).a < 0.5 ? 1.0 : 0.0;
  float h = depthOf(s.r, bedAt(c));
  return s.r + (h > uDryEps ? max(texelFetch(tRip, cl(c), 0).r, -0.7 * h) : 0.0);
}
void main(){
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 s = S(c); vec4 b = Bd(c);
  if (b.a > 0.5){
    // inside a solid: extrapolate the neighbours so filtered lookups meet walls cleanly
    float sum = 0.0, wsum = 0.0, ok, foam = 0.0;
    for (int k = 0; k < 8; k++){
      ivec2 o = k == 0 ? ivec2(1,0) : k == 1 ? ivec2(-1,0) : k == 2 ? ivec2(0,1) : k == 3 ? ivec2(0,-1)
              : k == 4 ? ivec2(2,0) : k == 5 ? ivec2(-2,0) : k == 6 ? ivec2(0,2) : ivec2(0,-2);
      float e = etaAt(c + o, ok);
      sum += e * ok; wsum += ok; foam += S(c + o).a * ok;
    }
    gl_FragColor = vec4(wsum > 0.0 ? sum / wsum : 0.0, 0.0, 0.0, wsum > 0.0 ? foam / wsum : 0.0);
    return;
  }
  float ok;
  float eta = etaAt(c, ok);
  vec2 vel = vec2(0.5 * (s.g + S(c + ivec2(-1, 0)).g), 0.5 * (s.b + S(c + ivec2(0, -1)).b));
  if (depthOf(s.r, bedAt(c)) < uDryEps) vel = vec2(0.0);
  gl_FragColor = vec4(eta, vel, s.a);
}
`;

/** One-off: bathymetry, obstacle SDF, sponge. */
export const BED_FRAG = /* glsl */ `
precision highp float;
${FLOOR_GLSL}
#define MAX_OBS 24
uniform vec4 uObsA[MAX_OBS]; // kind, p0, p1, p2
uniform vec4 uObsB[MAX_OBS]; // p3, p4, -, -
uniform int uObsN;
uniform vec2 uN;
uniform vec4 uDomain;
uniform float uSponge;
const float DEG = 0.017453292519943295;
float sdObs(vec2 p, vec4 A, vec4 B){
  if (A.x < 0.5){ // circle x z r
    return length(p - A.yz) - A.w;
  } else if (A.x < 1.5){ // box x z hx hz rot
    vec2 d = p - A.yz;
    float cr = cos(B.y), sr = sin(B.y);
    d = vec2(cr * d.x + sr * d.y, -sr * d.x + cr * d.y);
    vec2 q = abs(d) - vec2(A.w, B.x);
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
  } else { // arc r0 r1 a0 a1 (deg), polar a from -Z toward +X
    float r0 = A.y, r1 = A.z, a0 = A.w * DEG, a1 = B.x * DEG;
    float r = length(p);
    float a = atan(p.x, -p.y);
    float am = 0.5 * (a0 + a1), ah = 0.5 * (a1 - a0);
    float da = a - am; da = mod(da + 3.14159265, 6.2831853) - 3.14159265;
    if (abs(da) <= ah){
      float din = max(r0 - r, r - r1);
      float side = r * sin(ah - abs(da));
      return din < 0.0 ? max(din, -side) : din;
    }
    float ae = am + sign(da) * ah;
    vec2 dirE = vec2(sin(ae), -cos(ae));
    float t = clamp(dot(p, dirE), r0, r1);
    return length(p - dirE * t);
  }
}
void main(){
  vec2 uv = gl_FragCoord.xy / uN;
  vec2 p = uDomain.xy + uv * uDomain.z;
  float sd = 1e3;
  for (int i = 0; i < MAX_OBS; i++){ if (i >= uObsN) break; sd = min(sd, sdObs(p, uObsA[i], uObsB[i])); }
  vec2 e = min(uv, 1.0 - uv) * uDomain.z;
  float edge = min(e.x, e.y);
  float sponge = 1.0 - smoothstep(0.0, uSponge, edge);
  gl_FragColor = vec4(floorHeight(p), sd, sponge, sd < 0.0 ? 1.0 : 0.0);
}
`;

/** Light focusing factor from surface curvature (+ procedural wind ripples so calm water still plays light). */
export const CAUSTIC_FRAG = /* glsl */ `
precision highp float;
${NOISE_GLSL}
${FLOOR_GLSL}
uniform sampler2D tWater;
uniform vec2 uN;
uniform vec4 uDomain;
uniform float uDx, uTime, uGain, uRest;
uniform vec2 uWind;
varying vec2 vUv;
float H(vec2 uv){ return texture2D(tWater, uv).r; }
// cheap procedural ripple height (metres) for calm-water light play
float windH(vec2 p){
  vec2 w = uWind; float ws = length(w) + 0.4;
  float t = uTime * 0.6; // slow drift: these stand in for gentle wind ripples on a sheltered film
  float h = 0.0;
  h += sin(dot(p, vec2(1.9, 1.2)) + t * 2.1) * 0.5;
  h += sin(dot(p, vec2(-1.3, 2.3)) - t * 1.7) * 0.4;
  h += sin(dot(p, vec2(2.9, -1.1)) + t * 2.9) * 0.3;
  h += (vnoise(p * 2.2 - w * t * 0.5) - 0.5) * 1.2;
  return h * 0.0025 * ws;
}
void main(){
  vec2 t = 1.0 / uN;
  float c = H(vUv);
  float lap = (H(vUv + vec2(2.0 * t.x, 0.0)) + H(vUv - vec2(2.0 * t.x, 0.0)) + H(vUv + vec2(0.0, 2.0 * t.y)) + H(vUv - vec2(0.0, 2.0 * t.y)) - 4.0 * c) / (4.0 * uDx * uDx);
  vec2 p = uDomain.xy + vUv * uDomain.z;
  float d = 0.12;
  float wl = (windH(p + vec2(d, 0.0)) + windH(p - vec2(d, 0.0)) + windH(p + vec2(0.0, d)) + windH(p - vec2(0.0, d)) - 4.0 * windH(p)) / (d * d);
  float depth = clamp(uRest + c - floorHeight(p), 0.0, 1.5);
  float k = uGain * (0.12 + depth * 0.35);
  float x = clamp(k * (lap + wl), -0.7, 0.72);
  float focus = 1.0 / (1.0 - x);
  gl_FragColor = vec4(clamp(focus, 0.25, 4.0), 0.0, 0.0, 1.0);
}
`;

/** Coarse 16-bit η for CPU readback. */
export const READ_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tWater;
varying vec2 vUv;
void main(){
  vec4 s = texture2D(tWater, vUv);
  float v = clamp(s.r * 0.5 + 0.5, 0.0, 1.0) * 65535.0;
  float hi = floor(v / 256.0);
  float lo = v - hi * 256.0;
  gl_FragColor = vec4(hi / 255.0, lo / 255.0, clamp(s.a, 0.0, 1.0), 1.0);
}
`;

/** Impulses drawn into the forcing buffer (same convention as WaterAPI.splats). */
export const IMPULSE_VERT = /* glsl */ `
attribute vec4 iA; // x z radius dh
attribute vec4 iB; // dvx dvz radial foam
uniform vec4 uBounds;
varying vec2 vLocal;
varying vec4 vA;
varying vec4 vB;
void main(){
  vLocal = position.xy * 2.2;
  vA = iA; vB = iB;
  vec2 xz = iA.xy + vLocal * iA.z;
  vec2 uv = (xz - uBounds.xy) * uBounds.z;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}
`;
export const IMPULSE_FRAG = /* glsl */ `
precision highp float;
varying vec2 vLocal;
varying vec4 vA;
varying vec4 vB;
void main(){
  float r2 = dot(vLocal, vLocal);
  float prof = exp(-r2 * 2.0);
  vec2 dir = r2 > 1e-6 ? vLocal / sqrt(r2) : vec2(0.0);
  float ring = sqrt(r2) * exp(-r2 * 1.2) * 1.6;
  vec2 dv = vB.xy * prof + dir * vB.z * ring;
  gl_FragColor = vec4(vA.w * prof, dv, vB.w * prof);
}
`;
