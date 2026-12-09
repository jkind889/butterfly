import { CANOPY, ROCKS, obstacles, type Obstacle } from '../core/layout';

const f = (n: number) => {
  const s = n.toFixed(4);
  return s.includes('.') ? s : `${s}.0`;
};

/** Height of each solid footprint (y of its top) — water flying higher than this passes over. */
function topOf(o: Obstacle): { top: number; dome: boolean } {
  if (o.kind === 'circle') {
    const rock = ROCKS.find((k) => Math.abs(k.x - o.x) < 1e-3 && Math.abs(k.z - o.z) < 1e-3);
    if (rock) return { top: rock.h, dome: true };
  }
  return { top: CANOPY.y1, dome: false };
}

/**
 * GLSL for the solids in `layout.obstacles()`:
 *   float solidSdf(vec3 p)   signed horizontal distance to the nearest solid at height p.y (negative inside)
 *   vec2  solidNormal(vec3 p) outward horizontal normal (numeric gradient; call only near a surface)
 */
export function obstaclesGlsl(): string {
  const terms: string[] = [];
  for (const o of obstacles()) {
    const { top, dome } = topOf(o);
    const above = `p.y > ${f(top)}`;
    if (o.kind === 'circle') {
      const r = dome ? `${f(o.r)} * sqrt(max(0.0, 1.0 - (p.y / ${f(top)}) * (p.y / ${f(top)})))` : f(o.r);
      terms.push(`if (!(${above})) d = min(d, length(p.xz - vec2(${f(o.x)}, ${f(o.z)})) - ${r});`);
    } else if (o.kind === 'box') {
      const c = Math.cos(o.rot), s = Math.sin(o.rot);
      terms.push(`if (!(${above})) { vec2 q = p.xz - vec2(${f(o.x)}, ${f(o.z)}); q = vec2(${f(c)} * q.x + ${f(s)} * q.y, ${f(-s)} * q.x + ${f(c)} * q.y);
        vec2 w = abs(q) - vec2(${f(o.hx)}, ${f(o.hz)}); d = min(d, length(max(w, 0.0)) + min(max(w.x, w.y), 0.0)); }`);
    } else {
      terms.push(`if (!(${above})) d = min(d, sdArc(p.xz, ${f(o.r0)}, ${f(o.r1)}, ${f(o.a0)}, ${f(o.a1)}));`);
    }
  }
  return /* glsl */ `
float sdArc(vec2 xz, float r0, float r1, float a0, float a1){
  float r = length(xz);
  float a = degrees(atan(xz.x, -xz.y));
  float dr = max(r0 - r, r - r1);
  if (a >= a0 && a <= a1) {
    float dAng = radians(min(a - a0, a1 - a)) * r;
    return max(dr, -dAng);
  }
  // nearest end cap segment
  float ae = radians(abs(a - a0) < abs(a - a1) ? a0 : a1);
  vec2 dir = vec2(sin(ae), -cos(ae));
  float t = clamp(dot(xz, dir), r0, r1);
  return length(xz - dir * t);
}
float solidSdf(vec3 p){
  float d = 1e3;
  ${terms.join('\n  ')}
  return d;
}
vec2 solidNormal(vec3 p){
  const float e = 0.02;
  float d0 = solidSdf(p);
  vec2 g = vec2(solidSdf(p + vec3(e, 0.0, 0.0)) - d0, solidSdf(p + vec3(0.0, 0.0, e)) - d0);
  float l = length(g);
  return l > 1e-6 ? g / l : normalize(p.xz + 1e-4);
}
`;
}

/**
 * Points along the faces of every solid that stands in the water, with outward normals: (x, z, nx, nz) per sample,
 * about `step` metres apart. The sim's obstacle-spray slots pick from these and look at the water flowing into them.
 */
export function perimeterSamples(step = 0.16): Float32Array {
  const out: number[] = [];
  const push = (x: number, z: number, nx: number, nz: number) => out.push(x, z, nx, nz);
  for (const o of obstacles()) {
    if (o.kind === 'circle') {
      const n = Math.max(8, Math.round((2 * Math.PI * o.r) / step));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * 2 * Math.PI, c = Math.cos(a), s = Math.sin(a);
        push(o.x + c * o.r, o.z + s * o.r, c, s);
      }
    } else if (o.kind === 'box') {
      const c = Math.cos(o.rot), s = Math.sin(o.rot);
      const edge = (ax: number, az: number, bx: number, bz: number, nx: number, nz: number) => {
        const len = Math.hypot(bx - ax, bz - az), n = Math.max(2, Math.round(len / step));
        for (let i = 0; i < n; i++) {
          const t = (i + 0.5) / n, lx = ax + (bx - ax) * t, lz = az + (bz - az) * t;
          // local → world (inverse of the sdf's rotation)
          push(o.x + c * lx - s * lz, o.z + s * lx + c * lz, c * nx - s * nz, s * nx + c * nz);
        }
      };
      edge(-o.hx, -o.hz, o.hx, -o.hz, 0, -1);
      edge(o.hx, -o.hz, o.hx, o.hz, 1, 0);
      edge(o.hx, o.hz, -o.hx, o.hz, 0, 1);
      edge(-o.hx, o.hz, -o.hx, -o.hz, -1, 0);
    } else {
      const DEG = Math.PI / 180;
      for (const [r, sgn] of [[o.r0, -1], [o.r1, 1]] as const) {
        const len = (o.a1 - o.a0) * DEG * r, n = Math.max(2, Math.round(len / step));
        for (let i = 0; i < n; i++) {
          const a = (o.a0 + ((o.a1 - o.a0) * (i + 0.5)) / n) * DEG;
          const dx = Math.sin(a), dz = -Math.cos(a);
          push(dx * r, dz * r, dx * sgn, dz * sgn);
        }
      }
    }
  }
  return new Float32Array(out);
}
