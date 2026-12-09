import * as THREE from 'three';
import { WATER_LEVEL } from '../core/layout';
import { LAYER_WORLD, type Ctx } from '../core/types';

/**
 * Planar reflection of LAYER_WORLD about the rest plane y = WATER_LEVEL.
 * Mirrored camera + oblique near plane (Lengyel) so nothing below the water leaks into the mirror.
 * `textureMatrix` maps world positions to reflection-texture UVs (projective).
 */
export class Reflection {
  rt: THREE.WebGLRenderTarget;
  readonly textureMatrix = new THREE.Matrix4();
  private cam = new THREE.PerspectiveCamera();
  private plane = new THREE.Plane();
  private clip = new THREE.Vector4();
  private q = new THREE.Vector4();
  private v = new THREE.Vector3();
  private t = new THREE.Vector3();
  private n = new THREE.Vector3(0, 1, 0);
  /** the oblique clip sits a little under the rest plane (still above the stage top): wave-tilted lookups near a
   *  waterline then find the base of the wall / rock rather than a sky-coloured gap under it */
  private p0 = new THREE.Vector3(0, WATER_LEVEL - 0.05, 0);
  private rot = new THREE.Matrix4();
  enabled = true;

  constructor(private ctx: Ctx) {
    this.rt = this.makeRT();
    this.cam.layers.set(LAYER_WORLD);
  }

  private makeRT() {
    const s = this.ctx.quality.reflectionScale;
    const r = new THREE.WebGLRenderTarget(Math.max(1, Math.round(this.ctx.size.width * s)), Math.max(1, Math.round(this.ctx.size.height * s)), {
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, stencilBuffer: false, generateMipmaps: false,
    });
    r.texture.colorSpace = THREE.LinearSRGBColorSpace;
    return r;
  }

  resize() {
    const s = this.ctx.quality.reflectionScale;
    this.rt.setSize(Math.max(1, Math.round(this.ctx.size.width * s)), Math.max(1, Math.round(this.ctx.size.height * s)));
  }

  render() {
    const { renderer, scene, camera } = this.ctx;
    if (!this.enabled) return;
    const cam = this.cam;
    camera.updateMatrixWorld();
    const camPos = this.v.setFromMatrixPosition(camera.matrixWorld);
    if (camPos.y < WATER_LEVEL + 0.01) return;

    // mirror position + look target
    const pos = camPos.clone();
    pos.y = 2 * WATER_LEVEL - pos.y;
    this.rot.extractRotation(camera.matrixWorld);
    const look = this.t.set(0, 0, -1).applyMatrix4(this.rot).add(camPos);
    look.y = 2 * WATER_LEVEL - look.y;
    cam.position.copy(pos);
    cam.up.set(0, 1, 0).applyMatrix4(this.rot).reflect(this.n);
    cam.lookAt(look);
    cam.near = camera.near;
    cam.far = camera.far;
    cam.updateMatrixWorld();
    cam.projectionMatrix.copy(camera.projectionMatrix);
    cam.projectionMatrix.elements[8] *= -1;
    cam.projectionMatrix.elements[12] *= -1;
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();

    this.textureMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    this.textureMatrix.multiply(cam.projectionMatrix).multiply(cam.matrixWorldInverse);

    // oblique clip at the water plane
    this.plane.setFromNormalAndCoplanarPoint(this.n, this.p0);
    this.plane.applyMatrix4(cam.matrixWorldInverse);
    const clip = this.clip.set(this.plane.normal.x, this.plane.normal.y, this.plane.normal.z, this.plane.constant);
    const pm = cam.projectionMatrix.elements;
    const q = this.q.set((Math.sign(clip.x) + pm[8]) / pm[0], (Math.sign(clip.y) + pm[9]) / pm[5], -1, (1 + pm[10]) / pm[14]);
    clip.multiplyScalar(2 / clip.dot(q));
    pm[2] = clip.x;
    pm[6] = clip.y;
    pm[10] = clip.z + 1 - 0.003;
    pm[14] = clip.w;

    const prevTarget = renderer.getRenderTarget();
    const prevShadow = renderer.shadowMap.autoUpdate;
    const prevAuto = renderer.autoClear;
    renderer.shadowMap.autoUpdate = false;
    renderer.autoClear = true;
    renderer.setRenderTarget(this.rt);
    renderer.state.buffers.depth.setMask(true);
    renderer.render(scene, cam);
    renderer.shadowMap.autoUpdate = prevShadow;
    renderer.autoClear = prevAuto;
    renderer.setRenderTarget(prevTarget);
  }

  dispose() {
    this.rt.dispose();
  }
}
