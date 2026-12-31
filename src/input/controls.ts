/**
 * First-person camera + grab input for mouse/keyboard and iPad touch
 * (docs/DESIGN.md section 7).
 *
 * Desktop: click captures the mouse (pointer lock); mouse movement pans,
 * WASD/QE move, hold left button to grab the limb under the crosshair,
 * wheel adjusts grab distance, Esc releases the mouse. Near the brick
 * wall the sledgehammer is equipped: left-click with the crosshair on
 * the wall (and no limb nearer) swings instead of grabbing. Touch:
 * finger on a limb grabs, finger on empty space pans, a quick tap on
 * the wall while near it swings (dragging from the wall still pans),
 * second finger adjusts grab depth, pinch dollies, virtual thumbstick
 * moves. Multi-touch tracked per pointer ID; one grab at a time.
 */

import {
  type Vec3,
  vAdd,
  vDot,
  vLen,
  vNorm,
  vScale,
  vSub,
  vec,
} from '../math';
import type { SegmentId } from '../skeleton';
import type { PickResult, WallPickResult } from '../render/scene';

export interface ControlCallbacks {
  pick(ndcX: number, ndcY: number): PickResult | null;
  pickWall(ndcX: number, ndcY: number): WallPickResult | null;
  /** True when the player is near enough to the wall to hold the hammer. */
  hammerEquipped(): boolean;
  /**
   * Attempt a hammer swing at a wall point; false if on cooldown/out of
   * reach. reAim=true (desktop crosshair) re-picks the wall at impact
   * time, so turning away mid-swing whiffs; touch taps hit the tapped
   * point.
   */
  onSwing(point: Vec3, reAim: boolean): boolean;
  rayThrough(ndcX: number, ndcY: number): { origin: Vec3; direction: Vec3 };
  cameraBasis(): { forward: Vec3; right: Vec3 };
  onGrab(segmentId: SegmentId, point: Vec3): void;
  onGrabTarget(target: Vec3): void;
  onReleaseGrab(): void;
  onHover(segmentId: SegmentId | null): void;
  onReset(): void;
  onEscape(): void;
  onFirstInteraction(): void;
  onPointerLockChange(locked: boolean): void;
}

/**
 * Grab target for pointer-lock mode: a point at `distance` from the
 * camera along the crosshair ray, so looking up lifts the dummy and
 * looking down lowers it. Clamped to the same bounds as cursor dragging.
 */
export function crosshairTarget(
  position: Vec3,
  yaw: number,
  pitch: number,
  distance: number,
): Vec3 {
  const cosPitch = Math.cos(pitch);
  const forward = vec(
    -Math.sin(yaw) * cosPitch,
    Math.sin(pitch),
    -Math.cos(yaw) * cosPitch,
  );
  const point = vAdd(position, vScale(forward, distance));
  point.y = clamp(point.y, 0.03, 4.5);
  const horizontal = Math.hypot(point.x, point.z);
  if (horizontal > 8) {
    point.x *= 8 / horizontal;
    point.z *= 8 / horizontal;
  }
  return point;
}

type PointerRole = 'grab' | 'pan' | 'depth' | 'pinch' | 'wallTap';

interface TrackedPointer {
  id: number;
  x: number;
  y: number;
  role: PointerRole;
  pointerType: string;
  /** wallTap bookkeeping: where/when the finger landed, and on what. */
  startX?: number;
  startY?: number;
  startTime?: number;
  wallPoint?: Vec3;
}

/** Touch tap-vs-drag: release within this time/distance counts as a tap. */
const TAP_MAX_MS = 350;
const TAP_MAX_PX = 14;

const clamp = (v: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, v));

export const CAMERA_SPAWN = { position: vec(0, 1.7, 3.4), yaw: 0, pitch: -0.12 };

export class Controls {
  position: Vec3 = { ...CAMERA_SPAWN.position };
  yaw = CAMERA_SPAWN.yaw; // facing -Z at yaw 0
  pitch = CAMERA_SPAWN.pitch;
  sensitivity = 1;

  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: ControlCallbacks;
  private readonly pointers = new Map<number, TrackedPointer>();
  private readonly keys = new Set<string>();
  private grabPointerId: number | null = null;
  private dragPlanePoint: Vec3 = vec();
  private dragPlaneNormal: Vec3 = vec(0, 0, 1);
  private desiredTarget: Vec3 | null = null;
  private depthOffset = 0;
  private pinchDistance = 0;
  private interacted = false;
  private pointerLocked = false;
  private grabDistance = 0; // pointer-lock grab: camera-to-target distance
  stickVector: Vec3 = vec(); // x = strafe, z = forward, set by thumbstick

  constructor(canvas: HTMLCanvasElement, callbacks: ControlCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    try {
      const stored = Number(localStorage.getItem('ragdoll.sensitivity'));
      if (stored > 0) this.sensitivity = clamp(stored, 0.3, 2.5);
    } catch {
      // Storage blocked: keep default sensitivity, game still runs.
    }

    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointercancel', this.onPointerUp);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    canvas.addEventListener('lostpointercapture', this.onPointerUp);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
  }

  get locked(): boolean {
    return this.pointerLocked;
  }

  private onPointerLockChange = (): void => {
    this.pointerLocked = document.pointerLockElement === this.canvas;
    if (!this.pointerLocked) {
      // Esc / focus loss: drop any grab so the dummy is never left
      // hanging from a mouse the player no longer controls.
      this.releaseGrab();
      this.keys.clear();
      this.callbacks.onHover(null);
    }
    this.callbacks.onPointerLockChange(this.pointerLocked);
  };

  private requestPointerLock(): void {
    // unadjustedMovement disables OS mouse acceleration where supported
    // (Chromium); fall back to a plain request where it is not.
    const options = { unadjustedMovement: true } as PointerLockOptions;
    try {
      const result = this.canvas.requestPointerLock(options) as
        | Promise<void>
        | undefined;
      result?.catch(() => {
        try {
          this.canvas.requestPointerLock();
        } catch {
          // Pointer lock unavailable: cursor-mode controls still work.
        }
      });
    } catch {
      try {
        this.canvas.requestPointerLock();
      } catch {
        // Pointer lock unavailable: cursor-mode controls still work.
      }
    }
  }

  setSensitivity(value: number): void {
    this.sensitivity = clamp(value, 0.3, 2.5);
    try {
      localStorage.setItem('ragdoll.sensitivity', String(this.sensitivity));
    } catch {
      // Non-fatal: sensitivity just won't persist.
    }
  }

  get grabbing(): boolean {
    return this.grabPointerId !== null;
  }

  releaseGrab(): void {
    if (this.grabPointerId === null) return;
    this.pointers.delete(this.grabPointerId);
    this.grabPointerId = null;
    this.desiredTarget = null;
    this.depthOffset = 0;
    // A depth finger left behind becomes a pan finger, not an orphan.
    for (const pointer of this.pointers.values()) {
      if (pointer.role === 'depth') pointer.role = 'pan';
    }
    this.callbacks.onReleaseGrab();
  }

  // ------------------------------------------------------------- pointers

  private markInteracted(): void {
    if (!this.interacted) {
      this.interacted = true;
      this.callbacks.onFirstInteraction();
    }
  }

  private ndc(event: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * 2 - 1,
      y: -(((event.clientY - rect.top) / rect.height) * 2 - 1),
    };
  }

  private onBlur = (): void => {
    this.keys.clear();
    this.releaseGrab();
    this.pointers.clear();
    this.callbacks.onHover(null);
  };

  private onPointerLeave = (): void => {
    if (!this.grabbing) this.callbacks.onHover(null);
  };

  private onPointerDown = (event: PointerEvent): void => {
    this.markInteracted();
    if (event.pointerType === 'mouse' && !this.pointerLocked) {
      // First click captures the mouse; it does not also grab, so the
      // player is never surprised by a grab they aimed with a cursor
      // that is about to disappear. Right-click in cursor mode still
      // pans (fallback if pointer lock is denied).
      if (event.button === 0) {
        this.requestPointerLock();
        return;
      }
    }
    if (!this.pointerLocked) {
      this.canvas.setPointerCapture(event.pointerId);
    }
    if (event.pointerType === 'pen' && event.button !== 0) return;
    const isTouch = event.pointerType === 'touch' || event.pointerType === 'pen';

    // Second finger while grabbing: depth control (only one).
    if (
      isTouch && this.grabbing &&
      ![...this.pointers.values()].some((p) => p.role === 'depth')
    ) {
      this.pointers.set(event.pointerId, {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        role: 'depth', pointerType: event.pointerType,
      });
      return;
    }
    // Second finger while panning: pinch dolly.
    if (isTouch && this.pointers.size === 1 && !this.grabbing) {
      const [first] = this.pointers.values();
      first!.role = 'pinch';
      this.pointers.set(event.pointerId, {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        role: 'pinch', pointerType: event.pointerType,
      });
      this.pinchDistance = Math.hypot(
        event.clientX - first!.x, event.clientY - first!.y,
      );
      return;
    }
    if (this.pointers.size > 0) return;

    if (event.pointerType === 'mouse' && event.button === 2) {
      if (this.pointerLocked) return; // mouse movement already pans
      this.pointers.set(event.pointerId, {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        role: 'pan', pointerType: event.pointerType,
      });
      return;
    }
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    // Pointer-lock mode grabs whatever is under the crosshair.
    const { x, y } = this.pointerLocked ? { x: 0, y: 0 } : this.ndc(event);
    const hit = this.callbacks.pick(x, y);
    // Hammer precedence: equipped + wall under the crosshair/finger and
    // no limb nearer than the wall. A limb in front of the wall still
    // grabs, so the dummy stays grabbable while standing at the wall.
    const wallHit = this.callbacks.hammerEquipped()
      ? this.callbacks.pickWall(x, y)
      : null;
    const wallNearer =
      wallHit !== null &&
      (hit === null ||
        vLen(vSub(wallHit.point, this.position)) <
          vLen(vSub(hit.point, this.position)) - 0.05);
    if (wallHit && wallNearer && !this.grabbing) {
      if (isTouch) {
        // Tap vs drag is decided on release/movement: a quick tap
        // swings, dragging from the wall pans like empty space.
        this.pointers.set(event.pointerId, {
          id: event.pointerId, x: event.clientX, y: event.clientY,
          role: 'wallTap', pointerType: event.pointerType,
          startX: event.clientX, startY: event.clientY,
          startTime: performance.now(), wallPoint: wallHit.point,
        });
      } else {
        // Desktop click swings immediately; holding does not repeat
        // (cooldown in the swing handler, one swing per click).
        this.callbacks.onSwing(wallHit.point, true);
      }
      return;
    }
    if (hit && !this.grabbing) {
      this.grabPointerId = event.pointerId;
      this.pointers.set(event.pointerId, {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        role: 'grab', pointerType: event.pointerType,
      });
      const { forward } = this.callbacks.cameraBasis();
      // Vertical drag plane through the grab point, facing the camera:
      // pointer up = lift, pointer sideways = drag sideways.
      const horizontal = vNorm(vec(forward.x, 0, forward.z));
      this.dragPlaneNormal = vLen(horizontal) > 0.01 ? horizontal : vec(0, 0, 1);
      this.dragPlanePoint = { ...hit.point };
      this.desiredTarget = { ...hit.point };
      this.depthOffset = 0;
      this.grabDistance = clamp(vLen(vSub(hit.point, this.position)), 0.5, 8);
      this.callbacks.onGrab(hit.segmentId, hit.point);
      this.callbacks.onHover(hit.segmentId);
    } else if (isTouch) {
      // Finger on empty space pans the camera.
      this.pointers.set(event.pointerId, {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        role: 'pan', pointerType: event.pointerType,
      });
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (this.pointerLocked && event.pointerType === 'mouse') {
      // Captured mouse: movement always pans, buttons or not. The grab
      // target follows the crosshair in update().
      this.pan(event.movementX, event.movementY);
      if (!this.grabbing) {
        this.callbacks.onHover(this.callbacks.pick(0, 0)?.segmentId ?? null);
      }
      return;
    }
    const pointer = this.pointers.get(event.pointerId);
    if (!pointer) {
      if (event.pointerType === 'mouse') {
        const { x, y } = this.ndc(event);
        this.callbacks.onHover(this.callbacks.pick(x, y)?.segmentId ?? null);
      }
      return;
    }
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;

    switch (pointer.role) {
      case 'wallTap': {
        // Dragging from the wall is a pan, not a swing.
        const moved = Math.hypot(
          pointer.x - (pointer.startX ?? pointer.x),
          pointer.y - (pointer.startY ?? pointer.y),
        );
        if (moved > TAP_MAX_PX) {
          pointer.role = 'pan';
          this.pan(dx, dy);
        }
        break;
      }
      case 'pan':
        this.pan(dx, dy);
        break;
      case 'grab': {
        const { x, y } = this.ndc(event);
        const target = this.dragPlaneTarget(x, y);
        if (target) this.desiredTarget = target;
        break;
      }
      case 'depth':
        this.adjustDepth(-dy * 0.004);
        break;
      case 'pinch': {
        const others = [...this.pointers.values()].filter((p) => p.id !== pointer.id);
        if (others.length === 1) {
          const other = others[0]!;
          const distance = Math.hypot(pointer.x - other.x, pointer.y - other.y);
          if (this.pinchDistance > 0) {
            this.dolly((distance - this.pinchDistance) * 0.006);
          }
          this.pinchDistance = distance;
          this.pan(dx / 2, dy / 2);
        }
        break;
      }
    }
  };

  private onPointerUp = (event: PointerEvent): void => {
    const pointer = this.pointers.get(event.pointerId);
    if (!pointer) return;
    // Mouse buttons share one pointerId: releasing the other button must
    // not end an active grab/pan while its own button is still held.
    if (event.pointerType === 'mouse') {
      if (pointer.role === 'grab' && (event.buttons & 1) !== 0) return;
      if (pointer.role === 'pan' && (event.buttons & 2) !== 0) return;
    }
    this.pointers.delete(event.pointerId);
    if (pointer.role === 'wallTap') {
      const quick =
        performance.now() - (pointer.startTime ?? 0) <= TAP_MAX_MS;
      const still =
        Math.hypot(
          event.clientX - (pointer.startX ?? event.clientX),
          event.clientY - (pointer.startY ?? event.clientY),
        ) <= TAP_MAX_PX;
      if (quick && still && pointer.wallPoint && event.type === 'pointerup') {
        this.callbacks.onSwing(pointer.wallPoint, false);
      }
    }
    if (pointer.role === 'grab') {
      this.grabPointerId = null;
      this.desiredTarget = null;
      this.depthOffset = 0;
      for (const remaining of this.pointers.values()) {
        if (remaining.role === 'depth') remaining.role = 'pan';
      }
      this.callbacks.onReleaseGrab();
      this.callbacks.onHover(null);
    }
    if (pointer.role === 'pinch') {
      // Remaining finger goes back to panning.
      for (const remaining of this.pointers.values()) {
        if (remaining.role === 'pinch') remaining.role = 'pan';
      }
      this.pinchDistance = 0;
    }
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.markInteracted();
    // deltaMode 1 is lines (Firefox), 2 is pages; normalize to pixels.
    const pixels =
      event.deltaY * (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1);
    if (this.grabbing && this.pointerLocked) {
      this.grabDistance = clamp(this.grabDistance - pixels * 0.0022, 0.5, 8);
    } else if (this.grabbing) {
      this.adjustDepth(-pixels * 0.0022);
    } else {
      this.dolly(-pixels * 0.0022);
    }
  };

  // -------------------------------------------------------------- actions

  private pan(dx: number, dy: number): void {
    const speed = 0.0035 * this.sensitivity;
    this.yaw -= dx * speed;
    this.pitch = clamp(this.pitch - dy * speed, -1.45, 1.45);
  }

  private dolly(distance: number): void {
    const { forward } = this.callbacks.cameraBasis();
    this.position = vAdd(this.position, vScale(forward, distance));
    this.clampCamera();
  }

  private adjustDepth(delta: number): void {
    if (!this.desiredTarget) return;
    // Move along the drag plane's horizontal normal: moving along the
    // pitched camera forward would be partly discarded by the next
    // ray/plane intersection. Total offset is clamped, not just per-event.
    const nextOffset = clamp(this.depthOffset + delta, -2.5, 2.5);
    const applied = nextOffset - this.depthOffset;
    this.depthOffset = nextOffset;
    const move = vScale(this.dragPlaneNormal, applied);
    this.dragPlanePoint = vAdd(this.dragPlanePoint, move);
    this.desiredTarget = vAdd(this.desiredTarget, move);
    this.desiredTarget.y = clamp(this.desiredTarget.y, 0.03, 4.5);
    const horizontal = Math.hypot(this.desiredTarget.x, this.desiredTarget.z);
    if (horizontal > 8) {
      this.desiredTarget.x *= 8 / horizontal;
      this.desiredTarget.z *= 8 / horizontal;
    }
  }

  private dragPlaneTarget(ndcX: number, ndcY: number): Vec3 | null {
    const { origin, direction } = this.callbacks.rayThrough(ndcX, ndcY);
    const denominator = vDot(direction, this.dragPlaneNormal);
    if (Math.abs(denominator) < 1e-6) return null;
    const t = vDot(vSub(this.dragPlanePoint, origin), this.dragPlaneNormal) / denominator;
    if (t < 0) return null;
    const point = vAdd(origin, vScale(direction, t));
    point.y = clamp(point.y, 0.03, 4.5);
    const horizontal = Math.hypot(point.x, point.z);
    if (horizontal > 8) {
      point.x *= 8 / horizontal;
      point.z *= 8 / horizontal;
    }
    return point;
  }

  private clampCamera(): void {
    this.position.y = clamp(this.position.y, 0.5, 6);
    const horizontal = Math.hypot(this.position.x, this.position.z);
    if (horizontal > 12) {
      this.position.x *= 12 / horizontal;
      this.position.z *= 12 / horizontal;
    }
  }

  /** Back to spawn viewpoint, keys cleared. Reset must include the
   * camera: Q/Ctrl/wheel can put the eye at floor level, and a reset
   * that only rebuilt the dummy/wall left the player stuck there
   * (first-play report). */
  resetCamera(): void {
    this.releaseGrab();
    this.position = { ...CAMERA_SPAWN.position };
    this.yaw = CAMERA_SPAWN.yaw;
    this.pitch = CAMERA_SPAWN.pitch;
    this.keys.clear();
    this.stickVector = vec();
  }

  // ------------------------------------------------------------- keyboard

  private onKeyDown = (event: KeyboardEvent): void => {
    // Only Space/Enter/arrows belong to a focused form control; WASD/R
    // must keep working after clicking a HUD button.
    const target = event.target as HTMLElement | null;
    const inFormControl =
      target instanceof HTMLInputElement ||
      target instanceof HTMLButtonElement ||
      target instanceof HTMLTextAreaElement;
    if (
      inFormControl &&
      (event.code === 'Space' || event.code === 'Enter' || event.code.startsWith('Arrow'))
    ) {
      return;
    }
    if (event.code === 'Space') event.preventDefault();
    if (event.repeat) return;
    this.markInteracted();
    if (event.code === 'KeyR') {
      this.releaseGrab();
      this.callbacks.onReset();
      return;
    }
    if (event.code === 'Escape') {
      this.releaseGrab();
      this.callbacks.onEscape();
      return;
    }
    this.keys.add(event.code);
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  // ----------------------------------------------------------------- loop

  /** Advance camera movement and grab-target smoothing. */
  update(dt: number): void {
    const speed = (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? 6 : 2.4) * dt;
    const forward = vec(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    const right = vec(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const move = vec();
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) move.z += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) move.z -= 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) move.x -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) move.x += 1;
    if (this.keys.has('KeyE') || this.keys.has('Space')) move.y += 1;
    if (this.keys.has('KeyQ') || this.keys.has('ControlLeft') || this.keys.has('ControlRight')) move.y -= 1;
    move.x += this.stickVector.x;
    move.z += this.stickVector.z;
    const length = Math.hypot(move.x, move.z);
    if (length > 1) {
      move.x /= length;
      move.z /= length;
    }
    this.position = vAdd(
      this.position,
      vAdd(
        vAdd(vScale(forward, move.z * speed), vScale(right, move.x * speed)),
        vec(0, move.y * speed, 0),
      ),
    );
    this.clampCamera();

    // Pointer-lock grab: target rides the crosshair ray, so panning
    // up lifts the dummy, panning sideways swings it, WASD carries it.
    if (this.grabbing && this.pointerLocked) {
      this.desiredTarget = crosshairTarget(
        this.position, this.yaw, this.pitch, this.grabDistance,
      );
    }
    // The dummy rate-limits the anchor per physics step; here we just
    // forward the desired target.
    if (this.grabbing && this.desiredTarget) {
      this.callbacks.onGrabTarget(this.desiredTarget);
    }
  }
}
