import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Curtain hardware, built once per curtain as one merged mesh:
 *   rail (tube) · wall flanges with a socket cup where a rail end meets a wall · soffit drop rods with a ceiling
 *   rosette and a saddle clamp round the rail · rings on the rail · a hook + clip from each ring to the fabric.
 */

export const HW = {
  railR: 0.024,
  ringR: 0.045, // torus centre-line radius
  ringTube: 0.007,
  hookLen: 0.05,
  flangeR: 0.085,
  flangeT: 0.022,
  socketR: 0.036,
  socketL: 0.07,
  rodR: 0.011,
  rosetteR: 0.075,
};

const UP = new THREE.Vector3(0, 1, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);

/** cylinder from a to b */
function rod(a: THREE.Vector3, b: THREE.Vector3, r0: number, r1 = r0, seg = 12) {
  const d = new THREE.Vector3().subVectors(b, a);
  const len = d.length();
  const g = new THREE.CylinderGeometry(r1, r0, len, seg, 1, false);
  g.translate(0, len / 2, 0);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(Y, d.normalize()));
  g.translate(a.x, a.y, a.z);
  return g;
}

/** torus centred at c with its axis along `axis` */
function ring(c: THREE.Vector3, axis: THREE.Vector3, R: number, tube: number) {
  const g = new THREE.TorusGeometry(R, tube, 6, 18);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(Z, axis.clone().normalize()));
  g.translate(c.x, c.y, c.z);
  return g;
}

export interface RailEnd {
  p: THREE.Vector3;
  /** outward normal of the wall the end is fixed into, or null → hung from the soffit at `soffitY` */
  wallNormal: THREE.Vector3 | null;
  soffitY: number | null;
}

export interface HardwareSpec {
  a: RailEnd;
  b: RailEnd;
  /** distances along the rail (from a) of the rings */
  rings: number[];
  /** distances along the rail of intermediate drop rods, with the soffit height above each */
  hangers: { s: number; topY: number }[];
}

/** where the fabric hooks on, for a ring at distance s along the rail */
export function hookPoint(a: THREE.Vector3, dir: THREE.Vector3, s: number, out = new THREE.Vector3()) {
  // the ring hangs on top of the rail: ring centre sits below the rail centre by (ringR − tube − railR)
  const drop = HW.ringR - HW.ringTube - HW.railR + HW.ringR + HW.ringTube + HW.hookLen;
  return out.copy(a).addScaledVector(dir, s).addScaledVector(UP, -drop);
}

export function buildHardware(spec: HardwareSpec): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const A = spec.a.p, B = spec.b.p;
  const dir = new THREE.Vector3().subVectors(B, A).normalize();
  // rail: runs into the socket cups
  parts.push(rod(A, B, HW.railR, HW.railR, 14));

  const end = (e: RailEnd, inward: THREE.Vector3) => {
    if (e.wallNormal) {
      // flange disc flat on the wall + socket cup that receives the rail
      const n = e.wallNormal;
      const base = e.p.clone();
      parts.push(rod(base.clone().addScaledVector(n, -0.01), base.clone().addScaledVector(n, HW.flangeT), HW.flangeR, HW.flangeR * 0.92, 20));
      parts.push(rod(base.clone().addScaledVector(inward, 0.0), base.clone().addScaledVector(inward, HW.socketL), HW.socketR, HW.socketR * 0.9, 14));
      // a collar where the cup ends
      parts.push(ring(base.clone().addScaledVector(inward, HW.socketL), inward, HW.socketR * 0.92, 0.006));
    } else {
      // free end: finial + a drop rod to the soffit
      parts.push(rod(e.p, e.p.clone().addScaledVector(inward, -0.06), HW.railR * 1.2, HW.railR * 1.6, 12));
      const fin = new THREE.SphereGeometry(HW.railR * 2.2, 12, 8);
      const fc = e.p.clone().addScaledVector(inward, -0.09);
      fin.translate(fc.x, fc.y, fc.z);
      parts.push(fin);
      if (e.soffitY !== null) hanger(e.p.clone().addScaledVector(inward, 0.05), e.soffitY, inward);
    }
  };
  const hanger = (p: THREE.Vector3, topY: number, along: THREE.Vector3) => {
    const top = new THREE.Vector3(p.x, topY, p.z);
    parts.push(rod(p.clone().addScaledVector(UP, HW.railR + 0.015), top, HW.rodR, HW.rodR, 10));
    parts.push(rod(top.clone().addScaledVector(UP, -0.03), top.clone().addScaledVector(UP, 0.01), HW.rosetteR * 1.05, HW.rosetteR, 18));
    // saddle clamp: a band round the rail and a little block on top
    parts.push(ring(p, along, HW.railR + 0.008, 0.009));
    const blk = new THREE.BoxGeometry(0.05, 0.03, 0.05);
    blk.translate(p.x, p.y + HW.railR + 0.012, p.z);
    parts.push(blk);
  };
  end(spec.a, dir);
  end(spec.b, dir.clone().negate());
  for (const h of spec.hangers) hanger(A.clone().addScaledVector(dir, h.s), h.topY, dir);

  // rings + hooks
  const rc = new THREE.Vector3();
  const hp = new THREE.Vector3();
  for (const s of spec.rings) {
    rc.copy(A).addScaledVector(dir, s).addScaledVector(UP, -(HW.ringR - HW.ringTube - HW.railR));
    parts.push(ring(rc, dir, HW.ringR, HW.ringTube));
    hookPoint(A, dir, s, hp);
    const ringBottom = rc.clone().addScaledVector(UP, -(HW.ringR + HW.ringTube * 0.5));
    // eyelet + hook wire + clip
    parts.push(ring(ringBottom.clone().addScaledVector(UP, -0.008), new THREE.Vector3().crossVectors(dir, UP), 0.008, 0.0028));
    parts.push(rod(hp.clone().addScaledVector(UP, 0.01), ringBottom.clone().addScaledVector(UP, -0.014), 0.0032, 0.0032, 6));
    const clip = new THREE.BoxGeometry(0.03, 0.03, 0.012);
    clip.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir));
    clip.translate(hp.x, hp.y + 0.005, hp.z);
    parts.push(clip);
  }
  const clean = parts.map((g) => {
    const ng = g;
    for (const k of Object.keys(ng.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') ng.deleteAttribute(k);
    return ng;
  });
  const merged = mergeGeometries(clean, false)!;
  for (const g of parts) g.dispose();
  return merged;
}
