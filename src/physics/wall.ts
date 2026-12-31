/**
 * Destructible brick wall behind the dummy (docs/DESIGN.md section 13).
 *
 * Each brick is its own Jolt body. Intact bricks are Dynamic but added
 * asleep (mortared in place): perfectly stable, near-zero solver cost,
 * and the dummy collides with them. (Static bodies have zero inverse
 * mass and never move when switched to Dynamic — learned the hard way.) A hammer hit damages intact bricks in a radius with
 * distance falloff; at zero health a brick breaks free as a Dynamic
 * body with an impulse. After every hit a support check frees bricks
 * left with nothing underneath, so holes grow upward and the wall
 * genuinely breaks apart instead of leaving bricks floating.
 *
 * Reset teleports the existing bodies back and restores health, the
 * same reuse pattern as Dummy.reset (rebuilding bodies leaks heap).
 */

import {
  type Quat,
  type Vec3,
  quat,
  vAdd,
  vLen,
  vNorm,
  vScale,
  vSub,
  vec,
} from '../math';
import {
  LAYER_MOVING,
  type JoltBody,
  type PhysicsWorld,
  readQuat,
  readVec,
} from './jolt';

export const WALL = {
  /** Center of the wall slab; front face is at centerZ + depth / 2. */
  centerZ: -3.2,
  width: 4.8,
  height: 2.6,
  depth: 0.22,
  brickWidth: 0.38,
  brickHeight: 0.18,
  /** Center-to-center spacing; the difference from brick size is mortar. */
  pitchX: 0.4,
  pitchY: 0.2,
  courses: 13,
  brickMass: 12,
  maxHealth: 100,
  /** Hammer damage: full at the impact point, zero at this radius. */
  hitRadius: 0.55,
  hitDamage: 85,
} as const;

export const WALL_FRONT_Z = WALL.centerZ + WALL.depth / 2;

/** Player must be this close to the wall face for the hammer to appear. */
export const HAMMER_EQUIP_RANGE = 3.0;
/** A swing connects if the impact point is within this of the camera. */
export const HAMMER_SWING_RANGE = 3.75;

/**
 * Damage a hammer hit deals to a brick whose center is `distance`
 * meters from the impact point. Pure, for unit tests: full damage at
 * the impact point, smooth falloff to zero at WALL.hitRadius, so the
 * struck brick breaks in two direct hits while neighbors visibly
 * deteriorate first.
 */
export function damageFalloff(distance: number): number {
  if (distance >= WALL.hitRadius) return 0;
  const k = 1 - Math.max(0, distance) / WALL.hitRadius;
  return WALL.hitDamage * Math.pow(k, 1.2);
}

/** Distance from a point to the wall's front-face rectangle. */
export function distanceToWallFace(point: Vec3): number {
  const x = Math.max(-WALL.width / 2, Math.min(WALL.width / 2, point.x));
  const y = Math.max(0, Math.min(WALL.height, point.y));
  return vLen(vSub(point, vec(x, y, WALL_FRONT_Z)));
}

export interface BrickSpawn {
  index: number;
  course: number;
  /** Spawn center. */
  position: Vec3;
  /** Brick width (half bricks close the offset courses). */
  width: number;
  half: boolean;
}

/** Staggered-course layout: even courses full bricks, odd courses offset
 * by half a brick with half bricks at both edges. */
export function wallLayout(): BrickSpawn[] {
  const bricks: BrickSpawn[] = [];
  const perCourse = Math.round(WALL.width / WALL.pitchX); // 12
  for (let course = 0; course < WALL.courses; course++) {
    const y = WALL.pitchY / 2 + course * WALL.pitchY;
    const offset = course % 2 === 1;
    const count = offset ? perCourse + 1 : perCourse;
    for (let i = 0; i < count; i++) {
      const half = offset && (i === 0 || i === count - 1);
      const width = half ? WALL.brickWidth / 2 - 0.01 : WALL.brickWidth;
      // Left edge of this brick's slot, then center within the slot.
      // Offset courses: half slot at each edge, full slots between.
      const slotLeft =
        -WALL.width / 2 +
        (offset ? (i === 0 ? 0 : (i - 0.5) * WALL.pitchX) : i * WALL.pitchX);
      const slotWidth = half ? WALL.pitchX / 2 : WALL.pitchX;
      const x = slotLeft + slotWidth / 2;
      bricks.push({
        index: bricks.length,
        course,
        position: vec(x, y, WALL.centerZ),
        width,
        half,
      });
    }
  }
  return bricks;
}

export interface BrickState {
  spawn: BrickSpawn;
  position: Vec3;
  rotation: Quat;
  prevPosition: Vec3;
  prevRotation: Quat;
  /** 0..maxHealth; render tint darkens as this drops. */
  health: number;
  /** True once the brick has broken free of the wall. */
  freed: boolean;
}

export interface HitResult {
  /** Bricks that took damage. */
  damaged: number;
  /** Bricks freed by this hit, including support-cascade fallers. */
  freed: number;
}

interface BrickRecord {
  state: BrickState;
  body: JoltBody;
  shapeDisposables: unknown[];
}

/** Deterministic per-brick pseudo-random in [0, 1), so tint variation
 * and break-free jitter are stable across resets. */
export function brickRandom(index: number, salt = 0): number {
  let h = (index + 1) * 2654435761 + salt * 40503;
  h = (h ^ (h >> 13)) * 1274126177;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}

export class BrickWall {
  private readonly world: PhysicsWorld;
  private readonly records: BrickRecord[] = [];

  constructor(world: PhysicsWorld) {
    this.world = world;
    const { jolt, system, bodyInterface } = world;

    // Two shared shapes (full / half); settings kept referenced for the
    // bodies' lifetime, per the embind rules in jolt.ts.
    const makeShape = (width: number) => {
      const halfExtent = new jolt.Vec3(width / 2, WALL.brickHeight / 2, WALL.depth / 2);
      const settings = new jolt.BoxShapeSettings(halfExtent, 0.008);
      const result = settings.Create();
      return { shape: result.Get(), disposables: [result, settings] as unknown[] };
    };
    const fullShape = makeShape(WALL.brickWidth);
    const halfShape = makeShape(WALL.brickWidth / 2 - 0.01);

    for (const spawn of wallLayout()) {
      const { shape, disposables } = spawn.half ? halfShape : fullShape;
      const settings = new jolt.BodyCreationSettings(
        shape,
        new jolt.RVec3(spawn.position.x, spawn.position.y, spawn.position.z),
        new jolt.Quat(0, 0, 0, 1),
        // Dynamic but added asleep: a Static body has zero inverse
        // mass, and SetMotionType does not recompute it, so bricks
        // "freed" that way never moved (first-play report: the wall
        // only darkened). Asleep dynamic bricks are perfectly stable
        // until woken, and freed bricks actually fall.
        jolt.EMotionType_Dynamic,
        LAYER_MOVING,
      );
      settings.mOverrideMassProperties = jolt.EOverrideMassProperties_CalculateInertia;
      settings.mMassPropertiesOverride.mMass = spawn.half ? WALL.brickMass / 2 : WALL.brickMass;
      settings.mFriction = 0.85;
      settings.mRestitution = 0.02;
      settings.mLinearDamping = 0.01;
      settings.mAngularDamping = 0.05;
      settings.mMaxLinearVelocity = 30;
      settings.mMaxAngularVelocity = 40;
      const body = bodyInterface.CreateBody(settings);
      bodyInterface.AddBody(body.GetID(), jolt.EActivation_DontActivate);
      jolt.destroy(settings);

      this.records.push({
        body,
        shapeDisposables: disposables,
        state: {
          spawn,
          position: { ...spawn.position },
          rotation: quat(),
          prevPosition: { ...spawn.position },
          prevRotation: quat(),
          health: WALL.maxHealth,
          freed: false,
        },
      });
    }
    system.OptimizeBroadPhase();
  }

  get bricks(): BrickState[] {
    return this.records.map((r) => r.state);
  }

  get brickCount(): number {
    return this.records.length;
  }

  get freedCount(): number {
    return this.records.reduce((n, r) => n + (r.state.freed ? 1 : 0), 0);
  }

  get intactCount(): number {
    return this.brickCount - this.freedCount;
  }

  isIntact(index: number): boolean {
    return !this.records[index]!.state.freed;
  }

  allFinite(): boolean {
    return this.records.every(
      (r) =>
        Number.isFinite(r.state.position.x + r.state.position.y + r.state.position.z) &&
        Number.isFinite(
          r.state.rotation.x + r.state.rotation.y + r.state.rotation.z + r.state.rotation.w,
        ),
    );
  }

  /**
   * Apply a hammer hit at `point`, swung along `direction` (from the
   * player toward the wall). Damages intact bricks in radius, frees
   * bricks at zero health with an impulse, then cascades support.
   */
  hit(point: Vec3, direction: Vec3): HitResult {
    const dir = vNorm(vec(direction.x, 0, direction.z));
    const swingDir = vLen(dir) > 0.01 ? dir : vec(0, 0, -1);
    let damaged = 0;
    let freed = 0;
    for (const record of this.records) {
      const { state } = record;
      if (state.freed) continue;
      // Planar distance on the wall face: the impact point sits on the
      // front surface, so 3D distance to the brick center would tax
      // every hit by the half-depth and bricks would only darken
      // without breaking (first-play report).
      const distance = Math.hypot(
        state.position.x - point.x,
        state.position.y - point.y,
      );
      const damage = damageFalloff(distance);
      if (damage <= 0) continue;
      damaged++;
      state.health = Math.max(0, state.health - damage);
      if (state.health <= 0) {
        this.freeBrick(record, swingDir, 1);
        freed++;
      }
    }
    freed += this.cascadeSupport(swingDir);
    return { damaged, freed };
  }

  /**
   * Free intact bricks left without structural support. Each brick has
   * a support score: bottom course 1; above that, the fraction of its
   * width resting on intact bricks below, times the best supporter's
   * score. A staggered brick losing one of its two supports keeps
   * ~0.47 (mortared to the other, stays), but a wall trying to arch /
   * cantilever over a wide hole decays by ~half per course and falls
   * below the 0.35 threshold within a course or two — so holes eat
   * upward without one missing brick avalanching the whole wall.
   * Loops until stable.
   */
  private cascadeSupport(swingDir: Vec3): number {
    let freedTotal = 0;
    let changed = true;
    while (changed) {
      changed = false;
      const scores = this.supportScores();
      for (const record of this.records) {
        const { state } = record;
        if (state.freed || state.spawn.course === 0) continue;
        if ((scores.get(state.spawn.index) ?? 0) < 0.35) {
          // Mostly gravity: a gentle nudge toward the player side so it
          // topples out of the wall plane instead of sliding straight
          // down through the hole it came from.
          this.freeBrick(record, vScale(swingDir, -1), 1);
          freedTotal++;
          changed = true;
        }
      }
    }
    return freedTotal;
  }

  private supportScores(): Map<number, number> {
    const scores = new Map<number, number>();
    // Records are built course by course, so below-course scores exist.
    for (const { state } of this.records) {
      if (state.freed) continue;
      if (state.spawn.course === 0) {
        scores.set(state.spawn.index, 1);
        continue;
      }
      const left = state.spawn.position.x - state.spawn.width / 2;
      const right = state.spawn.position.x + state.spawn.width / 2;
      let overlapWidth = 0;
      let bestSupporter = 0;
      for (const other of this.records) {
        const o = other.state;
        if (o.freed || o.spawn.course !== state.spawn.course - 1) continue;
        const oLeft = o.spawn.position.x - o.spawn.width / 2;
        const oRight = o.spawn.position.x + o.spawn.width / 2;
        const overlap = Math.min(right, oRight) - Math.max(left, oLeft);
        if (overlap > 0) {
          overlapWidth += overlap;
          bestSupporter = Math.max(bestSupporter, scores.get(o.spawn.index) ?? 0);
        }
      }
      const fraction = Math.min(1, overlapWidth / state.spawn.width);
      scores.set(state.spawn.index, fraction * bestSupporter);
    }
    return scores;
  }

  private freeBrick(record: BrickRecord, impulseDir: Vec3, strength: number): void {
    const { jolt, bodyInterface } = this.world;
    const { state, body } = record;
    state.freed = true;
    state.health = 0;
    // No interpolation streak from the wall slot to the physics pose.
    state.prevPosition = { ...state.position };
    state.prevRotation = { ...state.rotation };

    // Nudge out of the wall plane along the impulse: a freed brick
    // wedged between static neighbors with 2 cm gaps and high friction
    // otherwise absorbs the impulse in the contact solver and sleeps
    // in place, freed but visually still part of the wall.
    const nudge = vScale(vNorm(impulseDir), 0.1);
    state.position = vAdd(state.position, nudge);
    state.prevPosition = { ...state.position };
    bodyInterface.SetPositionAndRotation(
      body.GetID(),
      new jolt.RVec3(state.position.x, state.position.y, state.position.z),
      new jolt.Quat(state.rotation.x, state.rotation.y, state.rotation.z, state.rotation.w),
      jolt.EActivation_Activate,
    );
    bodyInterface.SetObjectLayer(body.GetID(), LAYER_MOVING);
    bodyInterface.SetMotionType(
      body.GetID(),
      jolt.EMotionType_Dynamic,
      jolt.EActivation_Activate,
    );
    const jitter = vec(
      (brickRandom(state.spawn.index, 1) - 0.5) * 0.6,
      0.35 + brickRandom(state.spawn.index, 2) * 0.3,
      (brickRandom(state.spawn.index, 3) - 0.5) * 0.6,
    );
    const velocity = vAdd(vScale(impulseDir, 2.4 * strength), vScale(jitter, strength));
    // Set velocity directly (and wake): AddImpulse on a just-converted
    // static body was absorbed without motion in headless tests —
    // freed bricks slept in their slots.
    bodyInterface.SetLinearVelocity(
      body.GetID(),
      new jolt.Vec3(velocity.x, velocity.y, velocity.z),
    );
    bodyInterface.ActivateBody(body.GetID());
    bodyInterface.SetAngularVelocity(
      body.GetID(),
      new jolt.Vec3(
        (brickRandom(state.spawn.index, 4) - 0.5) * 4 * strength,
        (brickRandom(state.spawn.index, 5) - 0.5) * 4 * strength,
        (brickRandom(state.spawn.index, 6) - 0.5) * 4 * strength,
      ),
    );
  }

  /** Rebuild the wall pristine by reusing the existing bodies. */
  reset(): void {
    const { jolt, bodyInterface } = this.world;
    for (const record of this.records) {
      const { state, body } = record;
      bodyInterface.SetLinearVelocity(body.GetID(), new jolt.Vec3(0, 0, 0));
      bodyInterface.SetAngularVelocity(body.GetID(), new jolt.Vec3(0, 0, 0));
      bodyInterface.SetPositionAndRotation(
        body.GetID(),
        new jolt.RVec3(state.spawn.position.x, state.spawn.position.y, state.spawn.position.z),
        new jolt.Quat(0, 0, 0, 1),
        jolt.EActivation_DontActivate,
      );
      bodyInterface.SetMotionType(
        body.GetID(),
        jolt.EMotionType_Dynamic,
        jolt.EActivation_DontActivate,
      );
      bodyInterface.SetObjectLayer(body.GetID(), LAYER_MOVING);
      bodyInterface.DeactivateBody(body.GetID());
      state.position = { ...state.spawn.position };
      state.rotation = quat();
      state.prevPosition = { ...state.spawn.position };
      state.prevRotation = quat();
      state.health = WALL.maxHealth;
      state.freed = false;
    }
  }

  dispose(): void {
    const { bodyInterface } = this.world;
    for (const { body } of this.records) {
      bodyInterface.RemoveBody(body.GetID());
      bodyInterface.DestroyBody(body.GetID());
    }
    this.records.length = 0;
  }

  // ----------------------------------------------------------------- step

  /** Call before the world steps (main loop: around dummy.step). */
  beginStep(): void {
    for (const { state } of this.records) {
      state.prevPosition = state.position;
      state.prevRotation = state.rotation;
    }
  }

  /** Call after the world steps; reads freed bricks' poses back. */
  endStep(): void {
    const { jolt } = this.world;
    for (const record of this.records) {
      if (!record.state.freed) continue; // intact bricks never move
      record.state.position = readVec(jolt, record.body.GetPosition());
      record.state.rotation = readQuat(jolt, record.body.GetRotation());
    }
  }

  /** Standalone step for headless tests (no dummy in the world). */
  step(dt: number): void {
    this.beginStep();
    this.world.step(dt);
    this.endStep();
  }
}
