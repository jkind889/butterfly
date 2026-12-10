import * as THREE from 'three';
import { CANOPY, ROTUNDA, STAGE, WATER_LEVEL } from '../core/layout';
import { NOISE_GLSL } from '../core/glsl';
import { enhanceMaterial } from '../core/materialFx';
import type { Ctx } from '../core/types';

/**
 * Set materials. Albedo only (no baked light or sky colour) — the light module's two presets drive the look.
 * Each material gets a small world-space procedural patch (mottling, staining, joints, bump) and is then routed
 * through enhanceMaterial() for water-bounce light + wetness.
 */

const VERT_PARS = /* glsl */ `
varying vec3 vSetPos;
varying vec3 vSetNrm;
`;
const VERT_MAIN = /* glsl */ `
{
  vec4 sw = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    sw = instanceMatrix * sw;
  #endif
  vSetPos = (modelMatrix * sw).xyz;
  vSetNrm = normalize(mat3(modelMatrix) * objectNormal);
}
`;

const FRAG_COMMON = /* glsl */ `
varying vec3 vSetPos;
varying vec3 vSetNrm;
${NOISE_GLSL}
// perturb a view-space normal by the screen-space gradient of a scalar height (three's perturbNormalArb)
vec3 setBump(vec3 surfPos, vec3 surfNorm, float h, float scale){
  vec3 vSigmaX = dFdx(surfPos);
  vec3 vSigmaY = dFdy(surfPos);
  vec3 vN = surfNorm;
  vec3 R1 = cross(vSigmaY, vN);
  vec3 R2 = cross(vN, vSigmaX);
  float fDet = dot(vSigmaX, R1);
  vec2 dH = vec2(dFdx(h), dFdy(h)) * scale;
  vec3 vGrad = sign(fDet) * (dH.x * R1 + dH.y * R2);
  return normalize(abs(fDet) * surfNorm - vGrad);
}
float setRidge(float v, float w){ return 1.0 - smoothstep(0.0, w, abs(v - 0.5)); }
`;

/** plaster / stone: mottling, vertical rain streaks, tide line, grime runs below the ledges, niche occlusion */
const FRAG_PLASTER_COLOR = /* glsl */ `
{
  vec3 p = vSetPos;
  float mott = vnoise3(p * 0.55) * 0.6 + vnoise3(p * 1.4 + 7.0) * 0.4 - 0.5;
  float fine = vnoise3(p * 7.0) - 0.5;
  float streak = vnoise3(vec3(p.x * 2.6, p.y * 0.18, p.z * 2.6)) * 0.65 + vnoise3(vec3(p.x * 6.3, p.y * 0.42, p.z * 6.3)) * 0.35 - 0.5;
  float lowMask = 1.0 - smoothstep(0.4, 4.5, p.y);
  float vert = 1.0 - abs(vSetNrm.y);
  // tide line: water staining that rises a little above the present waterline, with a ragged top
  vec2 tq = vec2(p.x + p.z, p.x - p.z);
  float tideTop = ${WATER_LEVEL.toFixed(3)} + 0.42 + 0.22 * (vnoise(tq * 0.7) * 0.65 + vnoise(tq * 1.9) * 0.35);
  float tide = (1.0 - smoothstep(tideTop - 0.08, tideTop, p.y)) * vert;
  float saltLine = setRidge(clamp((p.y - tideTop) * 6.0 + 0.5, 0.0, 1.0), 0.18) * vert;
  // age: grime washed down from each ledge (cornices, sills, canopy) in narrow vertical runs that fade downward
  float runs = smoothstep(0.55, 0.9, vnoise3(vec3(p.x * 3.0, p.y * 0.25, p.z * 3.0)) * 0.8 + vnoise3(vec3(p.x * 8.0, p.y * 0.5, p.z * 8.0)) * 0.2);
  float dl1 = ${ROTUNDA.cornice1.y0.toFixed(3)} - p.y, dl2 = ${ROTUNDA.cornice2.y0.toFixed(3)} - p.y;
  float drip = 0.0;
  drip = max(drip, step(0.0, dl1) * exp(-dl1 / 0.9));
  drip = max(drip, step(0.0, dl2) * exp(-dl2 / 0.6));
  drip *= runs * vert;
  vec3 c = diffuseColor.rgb;
  c *= 1.0 + uSetMott * (0.11 * mott + 0.035 * fine);
  c *= 1.0 - uSetMott * (0.16 * max(streak, 0.0) * (0.35 + 0.65 * lowMask) * vert);
  c = mix(c, c * vec3(0.72, 0.74, 0.80), tide * 0.55 * uSetMott);
  c += saltLine * 0.05 * uSetMott;
  c *= 1.0 - drip * 0.09 * uSetMott;
  diffuseColor.rgb = c;
  setRough = 0.06 * mott + 0.12 * tide;
  // cheap ambient occlusion on vertical faces: floor contact and the zones tucked under each overhang
  float r = length(p.xz);
  float inRot = 1.0 - smoothstep(${(ROTUNDA.lower.r + ROTUNDA.wallThickness).toFixed(2)}, ${(ROTUNDA.lower.r + ROTUNDA.wallThickness + 0.3).toFixed(2)}, r);
  float soffit = ${CANOPY.soffitIn.toFixed(3)} + ${(CANOPY.y0 - CANOPY.soffitIn).toFixed(3)} * clamp((r - ${CANOPY.innerR.toFixed(2)}) / ${(CANOPY.outerR - CANOPY.innerR).toFixed(2)}, 0.0, 1.0);
  float occ = 0.38 * exp(-max(p.y, 0.0) / 0.3);
  occ += inRot * 0.32 * exp(-abs(${ROTUNDA.cornice1.y0.toFixed(3)} - p.y) / 0.35) * step(p.y, ${ROTUNDA.cornice1.y0.toFixed(3)});
  occ += inRot * 0.32 * exp(-abs(${ROTUNDA.cornice2.y0.toFixed(3)} - p.y) / 0.35) * step(p.y, ${ROTUNDA.cornice2.y0.toFixed(3)});
  occ += 0.3 * exp(-max(soffit - p.y, 0.0) / 0.45) * step(p.y, soffit) * step(${CANOPY.innerR.toFixed(2)} - 0.6, r);
  setAO = 1.0 - clamp(occ, 0.0, 0.6) * vert;
  // back of the blind-arcade niches: a little darker and more occluded than the face
  float nicheR = ${(ROTUNDA.lower.r + 0.4).toFixed(3)};
  float niche = (1.0 - smoothstep(0.02, 0.05, abs(r - nicheR))) * step(0.8, dot(vSetNrm.xz, -p.xz / max(r, 1e-3))) * step(p.y, 2.7);
  diffuseColor.rgb *= 1.0 - 0.1 * niche;
  setAO *= 1.0 - 0.28 * niche;
  // the canopy soffit: a 4 m deep overhang only sees a sliver of bright floor and sky → a broad dark band from below
  float down = smoothstep(0.3, 0.9, -vSetNrm.y);
  float underCanopy = step(${(CANOPY.soffitIn - 0.15).toFixed(3)}, p.y) * step(${(CANOPY.innerR - 0.05).toFixed(2)}, r);
  float deep = smoothstep(${CANOPY.outerR.toFixed(2)} + 0.1, ${CANOPY.outerR.toFixed(2)} - 1.6, r);
  setAO *= 1.0 - down * underCanopy * (0.3 + 0.32 * deep);
  // shadowed recess between the fascia and the second disc of the stepped top
  float recess = step(${(CANOPY.y1 - 0.02).toFixed(3)}, p.y) * step(p.y, ${(CANOPY.crown.y0 + 0.02).toFixed(3)})
    * step(r, ${(CANOPY.crown.outerR + 0.02).toFixed(3)}) * step(${(CANOPY.outerR - CANOPY.crown.lip - 0.05).toFixed(3)}, r) * (1.0 - step(0.5, vSetNrm.y));
  diffuseColor.rgb *= 1.0 - 0.45 * recess;
  setAO *= 1.0 - 0.5 * recess;
}
`;
const FRAG_PLASTER_BUMP = /* glsl */ `
{
  vec3 p = vSetPos;
  float h = vnoise3(p * 2.2) * 0.6 + vnoise3(p * 9.0) * 0.25;
  normal = setBump(-vViewPosition, normal, h, 0.018 * uSetMott);
}
`;

/**
 * floor: a pale, polished stone stage laid in concentric courses (the building's own vocabulary: rings under the
 * ring canopy). From the centre out: a small medallion (lilac core, gold ring) inside a 16-petal rose of alternating
 * tones; then courses of slabs separated by narrow border bands of deeper lilac stone, each with a gold inlay line —
 * one under the drum of the oculus, one following the rotunda wall, one following the stage edge — and a bright
 * polished coping whose bullnose rolls over into a lilac-grey riser and the dark slate pool floor below.
 * All lines are box-filtered against the pixel footprint measured across each line (radial or tangential), so the
 * pattern stays crisp up close and averages out cleanly at the grazing hero angle instead of shimmering.
 */
const FLOOR_RINGS = [0.9, 2.55, 2.75, 3.65, 4.55, 5.45, 5.75, 6.85, 7.6, 8.75, STAGE.radius - 0.3];
const FLOOR_BANDS = [[2.55, 2.75], [5.45, 5.75], [6.85, 7.6], [8.75, STAGE.radius - 0.3]];
const FLOOR_GOLD = [0.78, 2.65, 5.6, 6.97, 8.87];
const glslArr = (a: number[]) => `float[${a.length}](${a.map((v) => v.toFixed(3)).join(', ')})`;
const FLOOR_COMMON = /* glsl */ `
// exact box-filter coverage of a line of half-width hw at distance d, for a pixel footprint fp (same units)
float flLine(float d, float hw, float fp){ return max(0.0, min(hw, d + 0.5 * fp) - max(-hw, d - 0.5 * fp)) / fp; }
float flJoint = 0.0;
`;
const FRAG_FLOOR_COLOR = /* glsl */ `
{
  const float R = ${STAGE.radius.toFixed(3)};
  const float LIP = ${STAGE.lipWidth.toFixed(3)};
  const float RINGS[${FLOOR_RINGS.length}] = ${glslArr(FLOOR_RINGS)};
  const float GOLD[${FLOOR_GOLD.length}] = ${glslArr(FLOOR_GOLD)};
  vec3 p = vSetPos;
  vec2 xz = p.xz;
  float r = max(length(xz), 1e-4);
  vec2 rd = xz / r, td = vec2(-rd.y, rd.x);
  vec2 gx = dFdx(xz), gy = dFdy(xz);
  // footprint across a ring line / across a radial line (metres), floored so lines never get wider than they are
  float fr = abs(dot(gx, rd)) + abs(dot(gy, rd)) + 1e-4;
  float ft = abs(dot(gx, td)) + abs(dot(gy, td)) + 1e-4;
  float ang = atan(xz.x, -xz.y) * 0.15915494 + 0.5; // 0..1 around
  // ---- which course are we in
  float rIn = 0.0, rOut = RINGS[0];
  float zi = 0.0;
  for (int i = 0; i < ${FLOOR_RINGS.length}; i++) {
    if (r >= RINGS[i]) { rIn = RINGS[i]; rOut = i + 1 < ${FLOOR_RINGS.length} ? RINGS[i + 1] : R + 0.02; zi = float(i + 1); }
  }
  float isBand = 0.0;
  ${FLOOR_BANDS.map(([a, b]) => `isBand = max(isBand, step(${a.toFixed(3)}, r) * step(r, ${b.toFixed(3)}));`).join('\n  ')}
  float rose = step(RINGS[0], r) * step(r, RINGS[1]);
  float rMid = 0.5 * (rIn + rOut);
  // slabs per course: 16 petals in the rose, ~1.0 m slabs in the bands, ~1.35 m in the fields; staggered per course
  float per = rose > 0.5 ? 16.0 : max(8.0, floor(6.2831853 * rMid / mix(1.35, 1.0, isBand) + 0.5));
  float off = rose > 0.5 ? 0.0 : hash11(zi * 13.71 + 0.3);
  float u = ang * per + off;
  float slab = floor(u);
  float au = fract(u);
  float dA = min(au, 1.0 - au) * 6.2831853 * r / per;
  float dR = min(r - rIn, rOut - r);
  float stage = step(r, R - 0.3);
  float joint = max(flLine(dR, 0.005, fr), flLine(dA, 0.005, ft) * step(RINGS[0], r));
  joint *= 1.0 - step(R + 0.02, r);
  // gold inlay lines
  float gold = 0.0;
  for (int i = 0; i < ${FLOOR_GOLD.length}; i++) gold = max(gold, flLine(abs(r - GOLD[i]), i == 0 ? 0.022 : 0.016, fr));
  // ---- polished stone: per-slab tone, soft cloud, a few thin veins whose direction changes slab to slab
  float h1 = hash12(vec2(zi, slab));
  float cloud = vnoise(xz * 0.45 + h1 * 7.0) * 0.6 + vnoise(xz * 1.7 + 3.1) * 0.4 - 0.5;
  float va = h1 * 6.2831853;
  float w = dot(xz, vec2(cos(va), sin(va))) * 1.1 + vnoise(xz * 0.8 + h1 * 11.0) * 3.0;
  float vein = flLine(abs(fract(w) - 0.5), 0.018, fwidth(w) + 1e-4) * smoothstep(0.35, 0.75, vnoise(xz * 0.5 - h1 * 5.0));
  vec3 base = diffuseColor.rgb;
  vec3 c = base;
  c *= 1.0 + 0.045 * (h1 - 0.5) + 0.05 * cloud;
  c = mix(c, c * vec3(0.86, 0.85, 0.93), vein * 0.55);
  // rose petals alternate pale / lilac; the medallion core is lilac
  float petal = rose * step(0.5, fract(slab * 0.5));
  c = mix(c, base * vec3(0.84, 0.82, 0.96), petal * 0.85);
  c = mix(c, base * vec3(0.76, 0.73, 0.93), 1.0 - smoothstep(0.34, 0.36, r));
  // border bands: deeper lilac stone
  c = mix(c, base * vec3(0.66, 0.63, 0.88) * (1.0 + 0.04 * cloud), isBand);
  // coping: the brightest stone, polished
  float cope = step(R - 0.3, r) * (1.0 - smoothstep(R + 0.12, R + 0.2, r));
  c = mix(c, base * 1.06, cope);
  c = mix(c, vec3(0.80, 0.56, 0.24), gold * stage);
  c *= 1.0 - 0.5 * joint;
  // ---- lip: the bullnose rolls over into a lilac-grey riser (vertical joints), shading darker toward its foot,
  // with a narrow shadowed reglet just under the nosing
  float t = clamp((r - R) / LIP, 0.0, 1.0);
  float riser = smoothstep(R + 0.1, R + 0.22, r) * (1.0 - step(R + LIP, r));
  float rj = fract(ang * floor(6.2831853 * R / 0.75));
  float rJoint = flLine(min(rj, 1.0 - rj) * 6.2831853 * R / floor(6.2831853 * R / 0.75), 0.006, ft);
  vec3 rc = base * vec3(0.50, 0.50, 0.64) * mix(1.0, 0.55, t) * (1.0 + 0.06 * cloud);
  rc *= 1.0 - 0.45 * rJoint - 0.35 * flLine(abs(r - (R + 0.2)), 0.012, fr);
  c = mix(c, rc, riser);
  // ---- pool / sea floor: dark slate with drifts of pale sediment, simpler with distance
  float sed = vnoise(xz * 0.35) * 0.6 + vnoise(xz * 1.1 + 4.0) * 0.4;
  vec3 sea = base * vec3(0.40, 0.45, 0.54) * (0.78 + 0.45 * sed);
  float pool = smoothstep(R + LIP - 0.05, R + LIP + 0.25, r);
  c = mix(c, sea, pool);
  diffuseColor.rgb = c;
  flJoint = joint + rJoint * riser * 0.6;
  setRough = stage * (-0.09 + 0.03 * isBand - 0.04 * gold + 0.42 * joint + 0.03 * cloud) + cope * -0.1
           + riser * 0.18 + pool * 0.42;
}
`;
const FRAG_FLOOR_BUMP = /* glsl */ `
{
  // joints are shallow V-grooves: their bevels catch the sun up close
  normal = setBump(-vViewPosition, normal, -0.003 * flJoint, 1.0);
}
`;

/** basalt: near-black blue-teal, wet. Per-block tint (vertex colour); multi-scale fracture network (cellular
 *  noise: open joints at ~0.4 m, hairline cracks at ~0.12 m, vertically stretched so the grain runs up the columns);
 *  salt/sky-lit crust on up-facing ledges; dark glossy band at the waterline. */
const ROCK_COMMON = /* glsl */ `
vec2 setCell(vec3 p){
  vec3 i = floor(p), f = fract(p);
  float f1 = 8.0, f2 = 8.0;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++){
    vec3 g = vec3(float(x), float(y), float(z));
    vec3 o = vec3(hash13(i + g), hash13(i + g + 17.31), hash13(i + g + 41.7));
    vec3 d = g + o - f;
    float l = dot(d, d);
    if (l < f1){ f2 = f1; f1 = l; } else if (l < f2) f2 = l;
  }
  return sqrt(vec2(f1, f2));
}
// 0 on a crack, 1 away from it; w = crack half-width in cell units. Only a sparse, irregular subset of the cell
// edges is open (a slow mask), and the width wanders, so it reads as fracture rather than a crackle glaze.
float setCrack(vec3 p, float w, float density){
  vec2 c = setCell(p);
  float open = smoothstep(1.0 - density, 1.0 - density + 0.2, vnoise3(p * 0.37 + 9.1));
  float ww = w * (0.35 + 0.9 * vnoise3(p * 1.7));
  return 1.0 - open * (1.0 - smoothstep(0.0, ww, c.y - c.x));
}
`;
const FRAG_ROCK_COLOR = /* glsl */ `
// shared with the bump stage (normal_fragment_maps runs after color_fragment)
vec3 rkP = vSetPos;
float rkPix = length(fwidth(rkP));
float rkJ = 1.0, rkHr = 1.0;
float rkGrain = vnoise3(rkP * vec3(9.0, 1.6, 9.0) + vnoise3(rkP * 3.0)) * 0.7 + vnoise3(rkP * 23.0 + 5.0) * 0.3;
float rkPatchy = vnoise3(rkP * 0.55) * 0.62 + vnoise3(rkP * 1.2 + 7.3) * 0.38;
{
  // fracture network, only where it can be resolved (the cellular search is the expensive part)
  vec3 wq = rkP + vec3((rkPatchy - 0.5) * 0.7);
  if (rkPix < 0.04) rkJ = mix(setCrack(wq * vec3(1.6, 0.55, 1.6), 0.06, 0.45), 1.0, smoothstep(0.012, 0.04, rkPix));
  if (rkPix < 0.014) rkHr = mix(setCrack(wq * vec3(5.0, 1.8, 5.0) + 3.7, 0.045, 0.55), 1.0, smoothstep(0.004, 0.014, rkPix));
}
{
  vec3 p = rkP;
  float up = smoothstep(0.25, 0.85, vSetNrm.y);
  float vert = 1.0 - abs(vSetNrm.y);
  vec3 c = diffuseColor.rgb;
  c *= 0.8 + 0.4 * rkPatchy;
  c *= 0.88 + 0.22 * rkGrain;
  c *= mix(0.72, 1.0, rkJ);
  // weathered, salt-bleached crust on ledges and heads (sky- and sun-facing): a distinctly paler grey-blue
  c = mix(c, c * vec3(1.35, 1.45, 1.5) + vec3(0.012, 0.016, 0.02), up * (0.35 + 0.45 * rkPatchy) * rkJ);
  c *= 1.0 - 0.16 * vert * (1.0 - rkPatchy);
  // dark wet band just above the water, ragged top; everything below is soaked
  float tq = vnoise(p.xz * 1.3) * 0.6 + vnoise(p.xz * 4.1) * 0.4;
  float wetTop = ${WATER_LEVEL.toFixed(3)} + 0.4 + 0.45 * tq;
  float foot = 1.0 - smoothstep(wetTop - 0.18, wetTop, p.y);
  c = mix(c, c * vec3(0.3, 0.38, 0.42), foot * 0.88);
  // crevices stay dark under direct light too: the baked crevice term darkens albedo (vertex colour) and also
  // gates the sheen below
  float vAo = smoothstep(0.12, 0.75, dot(vColor.rgb, vec3(0.3333)));
  diffuseColor.rgb = c;
  // wet sheen: patches of still-wet rock (seepage, spray) are glossy enough to flash in the sun; heads catch the
  // sky; the waterline is glossiest; cracks and crevices are matte
  float seep = smoothstep(0.5, 0.75, vnoise3(p * vec3(0.9, 0.35, 0.9) + 3.3));
  setRough = 0.06 * vert - 0.14 * up - 0.3 * foot - 0.2 * seep + 0.1 * (rkPatchy - 0.5) + 0.4 * (1.0 - rkJ) + 0.3 * (1.0 - vAo);
  setAO = mix(0.35, 1.0, rkJ) * mix(0.8, 1.0, rkHr) * mix(0.25, 1.0, vAo);
}
`;
const FRAG_ROCK_BUMP = /* glsl */ `
{
  float h = rkJ * 0.3 + rkHr * 0.1 + rkGrain * 0.1 + (vnoise3(rkP * 3.0) * 0.6 + vnoise3(rkP * 6.3 + 2.0) * 0.4) * 0.28;
  normal = setBump(-vViewPosition, normal, h, 0.05);
}
`;

/** gold leaf / brass: the env map is sky-only, so add the surroundings a reveal actually mirrors (pale stage and
 *  water below, sunlit lilac walls around the horizon) and a soft vertical brushed streak across its width */
const FRAG_GOLD_ENV = /* glsl */ `
#if defined( RE_IndirectSpecular )
{
  vec3 Rw = normalize((vec4(reflect(-geometryViewDir, geometryNormal), 0.0) * viewMatrix).xyz);
  float ry = Rw.y;
  // sunlit lilac walls: close to the floor's brightness and only slightly cooler, so jamb (sees walls) and arch head
  // (sees the floor) stay one continuous warm gold
  vec3 wallC = uSetSun * vec3(0.66, 0.6, 0.8) * 0.42 + uSetAmb * 0.5;
  vec3 floorC = uSetSun * vec3(0.8, 0.77, 0.86) * 0.36 + uSetAmb * 0.6;
  // broad, overlapping ramps: a reveal curving from jamb into arch head sweeps its reflection through these bands,
  // and narrow ones would print a hard line at the springing
  // (the floor term must cover everything below the horizon: the sky-only env map is dark down there)
  float floorM = 1.0 - smoothstep(-0.1, 0.12, ry);
  float wallM = smoothstep(-0.5, -0.06, ry) * (1.0 - smoothstep(0.3, 1.05, ry));
  // break the wall band up a little (bays, openings, sky through the arches)
  float az = atan(Rw.x, Rw.z);
  wallM *= 0.75 + 0.25 * smoothstep(0.3, 0.7, vnoise(vec2(az * 5.0, ry * 3.0)));
  vec3 env = radiance;
  env = mix(env, floorC, floorM * 0.9);
  env = mix(env, wallC, wallM * 0.85);
  // brushed: streaks run along the reveal (vertical / along the arch), varying across its width
  float rr = length(vSetPos.xz);
  float across = rr * 17.0 + vSetPos.y * 0.05;
  float streak = 0.88 + 0.26 * pow(vnoise(vec2(across, vSetPos.y * 0.35)), 2.0) + 0.1 * (vnoise(vec2(rr * 75.0, vSetPos.y * 0.9)) - 0.5);
  radiance = env * streak;
}
#endif
`;

/** floor mirror: the env map is sky-only, but a reflection off the stage mostly sees the rotunda — trace the
 *  reflected ray against the wall cylinder (within its arc, below the canopy) and the canopy soffit, and mirror
 *  their lilac there; only the open front, the oculus and the sky beyond the rim stay sky. */
const FRAG_FLOOR_ENV = /* glsl */ `
#if defined( RE_IndirectSpecular )
{
  vec3 Rw = normalize((vec4(reflect(-geometryViewDir, geometryNormal), 0.0) * viewMatrix).xyz);
  vec2 o = vSetPos.xz;
  float dl = length(Rw.xz);
  float wallHit = 0.0, soffitHit = 0.0;
  if (dl > 1e-3 && Rw.y > 0.0 && length(o) < ${(STAGE.radius + 0.5).toFixed(2)}) {
    vec2 d = Rw.xz / dl;
    float slope = Rw.y / dl; // rise per metre travelled horizontally
    float b = dot(o, d), c = dot(o, o) - ${(ROTUNDA.lower.r * ROTUNDA.lower.r).toFixed(3)};
    float disc = b * b - c;
    if (disc > 0.0) {
      float t = -b + sqrt(disc);
      if (t > 0.0) {
        vec2 h = o + d * t;
        float ang = degrees(atan(h.x, -h.y));
        float inArc = smoothstep(${ROTUNDA.arcStart.toFixed(1)} - 2.0, ${ROTUNDA.arcStart.toFixed(1)} + 2.0, ang) * (1.0 - smoothstep(${ROTUNDA.arcEnd.toFixed(1)} - 2.0, ${ROTUNDA.arcEnd.toFixed(1)} + 2.0, ang));
        float y = vSetPos.y + t * slope;
        wallHit = inArc * (1.0 - smoothstep(${(CANOPY.soffitIn - 0.4).toFixed(2)}, ${CANOPY.soffitIn.toFixed(2)}, y));
      }
    }
    // canopy soffit: where the ray reaches soffit height, is it under the ring?
    float ts = (${(CANOPY.soffitIn + 0.3).toFixed(2)} - vSetPos.y) / max(slope, 1e-3);
    float rq = length(o + d * ts);
    soffitHit = (1.0 - wallHit) * smoothstep(${(CANOPY.innerR - 0.2).toFixed(2)}, ${(CANOPY.innerR + 0.2).toFixed(2)}, rq) * (1.0 - smoothstep(${(CANOPY.outerR - 0.2).toFixed(2)}, ${(CANOPY.outerR + 0.3).toFixed(2)}, rq));
  }
  vec3 wallC = uSetSun * vec3(0.6, 0.56, 0.82) * 0.3 + uSetAmb * 0.7;
  vec3 soffitC = uSetSun * vec3(0.5, 0.47, 0.72) * 0.08 + uSetAmb * 0.45;
  radiance = mix(radiance, wallC, wallHit * 0.92);
  radiance = mix(radiance, soffitC, soffitHit * 0.9);
}
#endif
`;

type Kind = 'plaster' | 'floor' | 'rock' | 'plain' | 'gold';

function patch(m: THREE.MeshStandardMaterial, kind: Kind, mott = 1, ctx?: Ctx) {
  const uSetMott = { value: mott };
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uSetMott = uSetMott;
    if (ctx) { shader.uniforms.uSetSun = ctx.u.sunColor; shader.uniforms.uSetAmb = ctx.u.ambientGround; }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${VERT_MAIN}`);
    let color = '';
    let bump = '';
    if (kind === 'plaster') { color = FRAG_PLASTER_COLOR; bump = FRAG_PLASTER_BUMP; }
    if (kind === 'floor') { color = FRAG_FLOOR_COLOR; bump = FRAG_FLOOR_BUMP; }
    if (kind === 'rock') { color = FRAG_ROCK_COLOR; bump = FRAG_ROCK_BUMP; }
    const extra = kind === 'rock' ? ROCK_COMMON : kind === 'floor' ? FLOOR_COMMON : '';
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uSetMott;\nuniform vec3 uSetSun;\nuniform vec3 uSetAmb;\n${FRAG_COMMON}\n${extra}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\nfloat setRough = 0.0;\nfloat setAO = 1.0;\n${color}`)
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>\nreflectedLight.indirectDiffuse *= setAO;\nreflectedLight.indirectSpecular *= mix(1.0, setAO, 0.7);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + setRough, ${kind === 'rock' ? '0.2' : '0.04'}, 1.0);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${bump}`)
      .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${kind === 'gold' ? FRAG_GOLD_ENV : kind === 'floor' ? FRAG_FLOOR_ENV : ''}`);
  };
  m.customProgramCacheKey = () => `set-${kind}`;
}

export interface SetMaterials {
  plaster: THREE.MeshStandardMaterial;
  pale: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  gold: THREE.MeshStandardMaterial;
  floor: THREE.MeshStandardMaterial;
  rock: THREE.MeshStandardMaterial;
}

const srgb = (hex: number) => new THREE.Color().setHex(hex, THREE.SRGBColorSpace);

export function createMaterials(ctx: Ctx): SetMaterials {
  const plaster = new THREE.MeshStandardMaterial({ color: srgb(0xb8b0e0), roughness: 0.86, metalness: 0 });
  patch(plaster, 'plaster', 1);
  const pale = new THREE.MeshStandardMaterial({ color: srgb(0xe2ddf2), roughness: 0.7, metalness: 0 });
  patch(pale, 'plaster', 0.6);
  const trim = new THREE.MeshStandardMaterial({ color: srgb(0xf3f1f8), roughness: 0.5, metalness: 0 });
  patch(trim, 'plain');
  const gold = new THREE.MeshStandardMaterial({ color: srgb(0xeccb8c), roughness: 0.17, metalness: 1.0, envMapIntensity: 1.0 });
  patch(gold, 'gold', 1, ctx);
  const floor = new THREE.MeshStandardMaterial({ color: srgb(0xebe8f6), roughness: 0.2, metalness: 0 });
  patch(floor, 'floor', 1, ctx);
  const rock = new THREE.MeshStandardMaterial({ color: srgb(0x627680), roughness: 0.4, metalness: 0, vertexColors: true });
  patch(rock, 'rock');
  for (const m of [plaster, pale, trim, gold, rock]) enhanceMaterial(m, ctx);
  enhanceMaterial(floor, ctx, { waterBounce: false, wetness: false });
  return { plaster, pale, trim, gold, floor, rock };
}
