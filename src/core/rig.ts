import * as THREE from 'three';
import { CAMERA, DEG } from './layout';
import type { Ctx } from './types';

const v3 = (a: readonly number[]) => new THREE.Vector3(a[0], a[1], a[2]);
const damp = (current: number, target: number, lambda: number, dt: number) => current + (target - current) * (1 - Math.exp(-lambda * dt));

/**
 * Camera rig.
 *  - The hero frame (the reference composition) is the WIDEST view there is. You can only move in from it.
 *  - Scroll / pinch dollies along hero → near. Pointer position adds a little parallax. Right-drag (or two-finger
 *    drag) looks around within a small cone. The primary pointer is left free for the water.
 *  - `override()` pins an arbitrary camera for screenshots/debugging.
 */
export class Rig {
  /** 0 = hero, 1 = near */
  dolly = 0;
  private dollyTarget = 0;
  private parallax = new THREE.Vector2();
  private parallaxTarget = new THREE.Vector2();
  private look = new THREE.Vector2();
  private lookTarget = new THREE.Vector2();
  private pinned: { pos: THREE.Vector3; target: THREE.Vector3; fov?: number } | null = null;
  private heroPos = v3(CAMERA.hero.pos);
  private heroTarget = v3(CAMERA.hero.target);
  private nearPos = v3(CAMERA.near.pos);
  private nearTarget = v3(CAMERA.near.target);
  private pos = new THREE.Vector3();
  private target = new THREE.Vector3();
  private touches = new Map<number, { x: number; y: number }>();
  private pinchDist = 0;
  private rightDrag: { x: number; y: number } | null = null;

  constructor(private ctx: Ctx) {
    const el = ctx.canvas;
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.dollyTarget = THREE.MathUtils.clamp(this.dollyTarget - e.deltaY * 0.0011, 0, 1);
    }, { passive: false });
    window.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse') {
        this.parallaxTarget.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
        if (this.rightDrag) {
          this.lookTarget.x = THREE.MathUtils.clamp(this.lookTarget.x - (e.clientX - this.rightDrag.x) * 0.0022, -0.5, 0.5);
          this.lookTarget.y = THREE.MathUtils.clamp(this.lookTarget.y + (e.clientY - this.rightDrag.y) * 0.0018, -0.12, 0.3);
          this.rightDrag = { x: e.clientX, y: e.clientY };
        }
      } else if (this.touches.has(e.pointerId)) {
        const prev = this.touches.get(e.pointerId)!;
        if (this.touches.size === 2) {
          this.lookTarget.x = THREE.MathUtils.clamp(this.lookTarget.x - (e.clientX - prev.x) * 0.0016, -0.5, 0.5);
          this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
          const [a, b] = [...this.touches.values()];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (this.pinchDist > 0) this.dollyTarget = THREE.MathUtils.clamp(this.dollyTarget + (d - this.pinchDist) * 0.004, 0, 1);
          this.pinchDist = d;
        } else this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
    });
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button === 2) this.rightDrag = { x: e.clientX, y: e.clientY };
      if (e.pointerType !== 'mouse') {
        this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        this.pinchDist = 0;
      }
    });
    const up = (e: PointerEvent) => {
      this.rightDrag = null;
      this.touches.delete(e.pointerId);
      this.pinchDist = 0;
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    this.update(1);
  }

  /** True while two fingers are down (the gesture belongs to the camera, not the water). */
  get gesturing() {
    return this.touches.size >= 2 || !!this.rightDrag;
  }

  setDolly(t: number, immediate = false) {
    this.dollyTarget = THREE.MathUtils.clamp(t, 0, 1);
    if (immediate) this.dolly = this.dollyTarget;
  }

  /** Pin the camera (pass null to release back to the rig). */
  override(pin: { pos: number[]; target: number[]; fov?: number } | null) {
    this.pinned = pin ? { pos: v3(pin.pos), target: v3(pin.target), fov: pin.fov } : null;
  }

  update(dt: number) {
    const cam = this.ctx.camera;
    const aspect = this.ctx.size.width / Math.max(1, this.ctx.size.height);
    cam.aspect = aspect;

    if (this.pinned) {
      cam.position.copy(this.pinned.pos);
      if (this.pinned.fov) cam.fov = this.pinned.fov;
      cam.updateProjectionMatrix();
      cam.lookAt(this.pinned.target);
      cam.updateMatrixWorld();
      return;
    }

    this.dolly = damp(this.dolly, this.dollyTarget, 3.2, dt);
    this.parallax.x = damp(this.parallax.x, this.parallaxTarget.x, 2.5, dt);
    this.parallax.y = damp(this.parallax.y, this.parallaxTarget.y, 2.5, dt);
    this.look.x = damp(this.look.x, this.lookTarget.x, 5, dt);
    this.look.y = damp(this.look.y, this.lookTarget.y, 5, dt);
    if (!this.rightDrag && this.touches.size < 2) {
      this.lookTarget.x = damp(this.lookTarget.x, 0, 0.6, dt);
      this.lookTarget.y = damp(this.lookTarget.y, 0, 0.6, dt);
    }

    const t = this.dolly * this.dolly * (3 - 2 * this.dolly);
    this.pos.lerpVectors(this.heroPos, this.nearPos, t);
    this.target.lerpVectors(this.heroTarget, this.nearTarget, t);

    // Fit: the hero frame always shows `fitWidth` metres across at the target on landscape screens;
    // on tall screens the vertical field is capped and the frame closes in on the rotunda instead.
    const dist = this.heroPos.distanceTo(this.heroTarget);
    const halfW = CAMERA.hero.fitWidth / 2;
    let vfov = (2 * Math.atan(halfW / dist / aspect)) / DEG;
    // optional `fitHeight`: on screens less wide than the reference, don't open up more than this many metres
    // vertically (crop the flanks instead), but never show less than `minWidth` of the width
    // optional `portrait` (layout.ts): on tall screens narrow the fitted width and pitch down (see below)
    const por = (CAMERA.hero as { portrait?: { from: number; to: number; width: number; top: readonly number[]; margin: number } }).portrait;
    const pw = por ? THREE.MathUtils.smoothstep(aspect, por.to, por.from) : 0;
    const portraitW = por ? 1 - pw : 0; // 1 at `to` and taller, 0 at `from` and wider
    const fitH = (CAMERA.hero as { fitHeight?: number }).fitHeight;
    if (fitH) {
      let minW = ((CAMERA.hero as { minWidth?: number }).minWidth ?? CAMERA.hero.fitWidth * 0.8) / 2;
      if (por) minW = THREE.MathUtils.lerp(minW, por.width / 2, portraitW);
      vfov = Math.min(vfov, Math.max((2 * Math.atan(fitH / 2 / dist)) / DEG, (2 * Math.atan(minW / dist / aspect)) / DEG));
    }
    vfov = THREE.MathUtils.clamp(vfov, 12, 58);
    cam.fov = THREE.MathUtils.lerp(vfov, Math.min(58, vfov * 1.25), t);
    cam.updateProjectionMatrix();

    if (por && portraitW > 0) {
      // pitch down until the crown's highest point sits `margin` below the top edge (never pitch up)
      const hz = Math.hypot(por.top[0] - this.pos.x, por.top[2] - this.pos.z);
      const e = Math.atan2(por.top[1] - this.pos.y, hz);
      const want = e - Math.atan((1 - 2 * por.margin) * Math.tan((cam.fov * DEG) / 2));
      const th = Math.hypot(this.target.x - this.pos.x, this.target.z - this.pos.z);
      const cur = Math.atan2(this.target.y - this.pos.y, th);
      const pitch = THREE.MathUtils.lerp(cur, Math.min(cur, want), portraitW * (1 - t));
      this.target.y = this.pos.y + Math.tan(pitch) * th;
    }

    const sway = 1 - t * 0.5;
    cam.position.copy(this.pos);
    cam.position.x += this.parallax.x * 0.9 * sway + Math.sin(this.look.x) * 6 * (1 - t * 0.6);
    cam.position.y += Math.max(-0.25, -this.parallax.y * 0.35 * sway) + this.look.y * 5;
    cam.position.y = Math.max(0.45, cam.position.y);
    cam.lookAt(this.target.x + this.look.x * 3, this.target.y + this.look.y * 2, this.target.z);
    cam.updateMatrixWorld();
  }
}
