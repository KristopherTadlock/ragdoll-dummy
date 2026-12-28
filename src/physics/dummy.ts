/**
 * Builds the 15-body ragdoll from src/skeleton.ts into a PhysicsWorld,
 * owns the grab spring, and exposes plain-type state for rendering/tests.
 */

import {
  type Quat,
  type Vec3,
  deg,
  qConj,
  qRotate,
  rad,
  swingTwistAngles,
  vAdd,
  vIsFinite,
  vLen,
  vScale,
  vSub,
  vec,
} from '../math';
import {
  JOINTS,
  SEGMENTS,
  type JointDef,
  type SegmentDef,
  type SegmentId,
  adjacentPairs,
  segmentById,
  segmentCom,
  segmentLength,
  segmentSpawnQuat,
  shapeOffsetLocal,
} from '../skeleton';
import { LAYER_MOVING, type JoltBody, type JoltConstraint, type PhysicsWorld, readQuat, readVec } from './jolt';

export interface SegmentState {
  def: SegmentDef;
  /** Center-of-mass position / orientation, current physics state. */
  position: Vec3;
  rotation: Quat;
  /** Previous physics state, for render interpolation. */
  prevPosition: Vec3;
  prevRotation: Quat;
  linearVelocity: Vec3;
  angularVelocity: Vec3;
  active: boolean;
}

interface BodyRecord {
  state: SegmentState;
  body: JoltBody;
  /** Shape settings/result wrappers kept referenced for the body's
   * lifetime: destroying them frees the shape even after body creation
   * (verified against the WASM build). Released with the record. */
  shapeDisposables: unknown[];
}

export interface JointAngles {
  joint: JointDef;
  twistDeg: number;
  flexDeg: number;
  lateralDeg: number;
}

/** Spawn height above ground so tilted foot boxes clear y=0. */
const SPAWN_LIFT = 0.03;

const AXIS = {
  translationX: 0,
  translationY: 1,
  translationZ: 2,
  rotationX: 3,
  rotationY: 4,
  rotationZ: 5,
} as const;

export class Dummy {
  private readonly world: PhysicsWorld;
  private bodies = new Map<SegmentId, BodyRecord>();
  private constraints: Array<{ joint: JointDef; constraint: JoltConstraint }> = [];
  private groupFilter: InstanceType<PhysicsWorld['jolt']['GroupFilterTable']> | null = null;
  private grabState: {
    segmentId: SegmentId;
    localPoint: Vec3;
    target: Vec3;
    anchorPosition: Vec3;
    anchorBody: JoltBody;
    constraint: JoltConstraint;
  } | null = null;
  /**
   * Grab spring frequency/damping for the SixDOF limit springs. The
   * constraint solver integrates the spring implicitly, which stays
   * stable where an explicit PD force on a 0.4 kg hand at 120 Hz does
   * not (verified: explicit PD oscillated to >20 m/s in the lift test).
   */
  readonly grabSpring = { damping: 1 };

  /**
   * Spring frequency for a segment mass, targeting ~40 kN/m stiffness:
   * a fixed 20 Hz on the 23.5 kg chest would be ~370 kN/m, while the
   * same stiffness on a 0.4 kg hand needs ~22 Hz. Stretch under the
   * dummy's full weight is then ~4 cm regardless of what you grab.
   */
  private grabFrequency(mass: number): number {
    const frequency = Math.sqrt(40000 / mass) / (2 * Math.PI);
    return Math.max(3, Math.min(40, frequency));
  }

  constructor(world: PhysicsWorld) {
    this.world = world;
    this.build();
  }

  // ---------------------------------------------------------------- build

  private build(): void {
    const { jolt, system, bodyInterface } = this.world;

    // Self-collision: adjacent segments never collide, non-adjacent do.
    this.groupFilter = new jolt.GroupFilterTable(SEGMENTS.length);
    for (const [a, b] of adjacentPairs()) {
      this.groupFilter.DisableCollision(a, b);
    }

    SEGMENTS.forEach((def, index) => {
      const { shape, disposables } = this.createShape(def);
      const com = segmentCom(def);
      com.y += SPAWN_LIFT;
      const spawnQuat = segmentSpawnQuat(def);
      const pos = new jolt.RVec3(com.x, com.y, com.z);
      const rot = new jolt.Quat(spawnQuat.x, spawnQuat.y, spawnQuat.z, spawnQuat.w);
      const settings = new jolt.BodyCreationSettings(
        shape, pos, rot, jolt.EMotionType_Dynamic, LAYER_MOVING,
      );
      settings.mOverrideMassProperties = jolt.EOverrideMassProperties_CalculateInertia;
      settings.mMassPropertiesOverride.mMass = def.mass;
      settings.mMotionQuality = jolt.EMotionQuality_LinearCast;
      settings.mFriction = 0.6;
      settings.mRestitution = 0.05;
      settings.mLinearDamping = 0.02;
      settings.mAngularDamping = 0.05;
      settings.mMaxLinearVelocity = 30;
      settings.mMaxAngularVelocity = 40;
      const group = new jolt.CollisionGroup(this.groupFilter!, 1, index);
      settings.mCollisionGroup = group;

      const body = bodyInterface.CreateBody(settings);
      bodyInterface.AddBody(body.GetID(), jolt.EActivation_Activate);
      jolt.destroy(settings);

      this.bodies.set(def.id, {
        body,
        shapeDisposables: disposables,
        state: {
          def,
          position: com,
          rotation: spawnQuat,
          prevPosition: com,
          prevRotation: spawnQuat,
          linearVelocity: vec(),
          angularVelocity: vec(),
          active: true,
        },
      });
    });

    for (const joint of JOINTS) {
      this.constraints.push({ joint, constraint: this.createJoint(joint) });
    }
    system.OptimizeBroadPhase();
    this.snapshot(true);
  }

  private createShape(def: SegmentDef) {
    const { jolt } = this.world;
    let inner;
    switch (def.shape.kind) {
      case 'taperedCapsule': {
        const { radiusProximal, radiusDistal } = def.shape;
        const halfHeight = Math.max(
          0.01,
          segmentLength(def) / 2 - Math.max(radiusProximal, radiusDistal),
        );
        // Local +Y runs proximal -> distal, so top radius is distal.
        inner = new jolt.TaperedCapsuleShapeSettings(halfHeight, radiusDistal, radiusProximal);
        break;
      }
      case 'box': {
        const he = def.shape.halfExtents;
        const halfExtent = new jolt.Vec3(he.x, he.y, he.z);
        inner = new jolt.BoxShapeSettings(halfExtent, Math.min(0.01, he.z * 0.5));
        break;
      }
      case 'sphere':
        inner = new jolt.SphereShapeSettings(def.shape.radius);
        break;
    }
    const offset = shapeOffsetLocal(def);
    const offsetVec = new jolt.Vec3(offset.x, offset.y, offset.z);
    const identity = new jolt.Quat(0, 0, 0, 1);
    const translated = new jolt.RotatedTranslatedShapeSettings(offsetVec, identity, inner);
    // Body origin is the biomechanics COM; without this wrapper Jolt
    // would put the COM at the geometric center and every joint/grab
    // anchor (declared LocalToBodyCOM) would be offset by up to 26 mm.
    const comOffset = new jolt.Vec3(-offset.x, -offset.y, -offset.z);
    const wrapped = new jolt.OffsetCenterOfMassShapeSettings(comOffset, translated);
    const result = wrapped.Create();
    const shape = result.Get();
    return { shape, disposables: [result, wrapped, translated, inner] };
  }

  private createJoint(joint: JointDef): JoltConstraint {
    const { jolt, system } = this.world;
    const parentDef = segmentById.get(joint.parent)!;
    const childDef = segmentById.get(joint.child)!;
    const parentBody = this.bodies.get(joint.parent)!.body;
    const childBody = this.bodies.get(joint.child)!.body;

    const toLocal = (def: SegmentDef, worldPoint: Vec3): Vec3 =>
      qRotate(qConj(segmentSpawnQuat(def)), vSub(worldPoint, segmentCom(def)));
    const axisToLocal = (def: SegmentDef, worldAxis: Vec3): Vec3 =>
      qRotate(qConj(segmentSpawnQuat(def)), worldAxis);

    const settings = new jolt.SixDOFConstraintSettings();
    settings.mSpace = jolt.EConstraintSpace_LocalToBodyCOM;
    settings.mSwingType = jolt.ESwingType_Pyramid;
    settings.mNumVelocityStepsOverride = 12;
    settings.mNumPositionStepsOverride = 3;

    const rvec = (v: Vec3) => new jolt.RVec3(v.x, v.y, v.z);
    const vec3 = (v: Vec3) => new jolt.Vec3(v.x, v.y, v.z);

    settings.mPosition1 = rvec(toLocal(parentDef, joint.position));
    settings.mPosition2 = rvec(toLocal(childDef, joint.position));
    settings.mAxisX1 = vec3(axisToLocal(parentDef, joint.twistAxis));
    settings.mAxisY1 = vec3(axisToLocal(parentDef, joint.flexAxis));
    settings.mAxisX2 = vec3(axisToLocal(childDef, joint.twistAxis));
    settings.mAxisY2 = vec3(axisToLocal(childDef, joint.flexAxis));

    // SixDOF axes are free by default; translation must be fixed or the
    // joint does not hold the bodies together at all.
    settings.MakeFixedAxis(jolt.SixDOFConstraintSettings_EAxis_TranslationX);
    settings.MakeFixedAxis(jolt.SixDOFConstraintSettings_EAxis_TranslationY);
    settings.MakeFixedAxis(jolt.SixDOFConstraintSettings_EAxis_TranslationZ);
    const rotationAxes = [
      { axis: jolt.SixDOFConstraintSettings_EAxis_RotationX, index: AXIS.rotationX, limits: joint.limitsDeg.twist },
      { axis: jolt.SixDOFConstraintSettings_EAxis_RotationY, index: AXIS.rotationY, limits: joint.limitsDeg.flex },
      { axis: jolt.SixDOFConstraintSettings_EAxis_RotationZ, index: AXIS.rotationZ, limits: joint.limitsDeg.lateral },
    ];
    for (const { axis, index, limits } of rotationAxes) {
      settings.set_mMaxFriction(index, joint.frictionTorque);
      if (limits[0] === 0 && limits[1] === 0) {
        // Truly locked (knee/elbow lateral, wrist twist): a fixed axis
        // deflects far less than a zero-width spring limit.
        settings.MakeFixedAxis(axis);
      } else {
        settings.SetLimitedAxis(axis, rad(limits[0]), rad(limits[1]));
        const spring = settings.get_mLimitsSpringSettings(index);
        spring.mMode = jolt.ESpringMode_FrequencyAndDamping;
        spring.mFrequency = 25;
        spring.mDamping = 1;
        settings.set_mLimitsSpringSettings(index, spring);
      }
    }

    const constraint = jolt.castObject(
      settings.Create(parentBody, childBody),
      jolt.SixDOFConstraint,
    ) as JoltConstraint;
    system.AddConstraint(constraint);
    jolt.destroy(settings);
    return constraint;
  }

  private teardown(): void {
    const { system, bodyInterface } = this.world;
    this.releaseGrab();
    for (const { constraint } of this.constraints) {
      system.RemoveConstraint(constraint);
    }
    this.constraints = [];
    for (const { body, shapeDisposables } of this.bodies.values()) {
      bodyInterface.RemoveBody(body.GetID());
      bodyInterface.DestroyBody(body.GetID());
    }
    this.bodies.clear();
    this.groupFilter = null;
  }

  /**
   * Respawn by teleporting bodies to the standing pose. Rebuilding
   * bodies/constraints per reset leaks retained JS heap (~28 KB/reset
   * measured; embind wrapper finalization does not keep up), so bodies,
   * shapes, and constraints are reused.
   */
  reset(): void {
    this.releaseGrab();
    const { jolt, bodyInterface } = this.world;
    for (const def of SEGMENTS) {
      const record = this.bodies.get(def.id)!;
      const com = segmentCom(def);
      com.y += SPAWN_LIFT;
      const spawnQuat = segmentSpawnQuat(def);
      bodyInterface.SetPositionAndRotation(
        record.body.GetID(),
        new jolt.RVec3(com.x, com.y, com.z),
        new jolt.Quat(spawnQuat.x, spawnQuat.y, spawnQuat.z, spawnQuat.w),
        jolt.EActivation_Activate,
      );
      bodyInterface.SetLinearVelocity(record.body.GetID(), new jolt.Vec3(0, 0, 0));
      bodyInterface.SetAngularVelocity(record.body.GetID(), new jolt.Vec3(0, 0, 0));
    }
    this.snapshot(true);
  }

  dispose(): void {
    this.teardown();
  }

  // ---------------------------------------------------------------- state

  private snapshot(both = false): void {
    const { jolt } = this.world;
    for (const record of this.bodies.values()) {
      const { state, body } = record;
      if (!both) {
        state.prevPosition = state.position;
        state.prevRotation = state.rotation;
      }
      state.position = readVec(jolt, body.GetPosition());
      state.rotation = readQuat(jolt, body.GetRotation());
      state.linearVelocity = readVec(jolt, body.GetLinearVelocity());
      state.angularVelocity = readVec(jolt, body.GetAngularVelocity());
      state.active = body.IsActive();
      if (both) {
        state.prevPosition = state.position;
        state.prevRotation = state.rotation;
      }
    }
  }

  getSegment(id: SegmentId): SegmentState {
    return this.bodies.get(id)!.state;
  }

  get segments(): SegmentState[] {
    return SEGMENTS.map((def) => this.bodies.get(def.id)!.state);
  }

  get jointCount(): number {
    return this.constraints.length;
  }

  jointAngles(): JointAngles[] {
    const { jolt } = this.world;
    return this.constraints.map(({ joint, constraint }) => {
      const q = readQuat(jolt, constraint.GetRotationInConstraintSpace());
      const angles = swingTwistAngles(q);
      return {
        joint,
        twistDeg: deg(angles.twist),
        flexDeg: deg(angles.flex),
        lateralDeg: deg(angles.lateral),
      };
    });
  }

  /** Lowest segment center height; the lift test's clearance measure. */
  lowestCenterY(): number {
    return Math.min(...this.segments.map((s) => s.position.y));
  }

  maxSpeed(): number {
    return Math.max(...this.segments.map((s) => vLen(s.linearVelocity)));
  }

  allFinite(): boolean {
    return this.segments.every(
      (s) =>
        vIsFinite(s.position) &&
        vIsFinite(s.linearVelocity) &&
        vIsFinite(s.angularVelocity) &&
        Number.isFinite(s.rotation.x + s.rotation.y + s.rotation.z + s.rotation.w),
    );
  }

  /** Kinetic (linear) + potential energy, for settle/decay checks. */
  energy(): number {
    let total = 0;
    for (const s of this.segments) {
      total += 0.5 * s.def.mass * vLen(s.linearVelocity) ** 2;
      total += s.def.mass * 9.81 * s.position.y;
    }
    return total;
  }

  centerOfMass(): Vec3 {
    let sum = vec();
    let mass = 0;
    for (const s of this.segments) {
      sum = vAdd(sum, vScale(s.position, s.def.mass));
      mass += s.def.mass;
    }
    return vScale(sum, 1 / mass);
  }

  // ----------------------------------------------------------------- grab

  get grabbedSegment(): SegmentId | null {
    return this.grabState?.segmentId ?? null;
  }

  get grabTarget(): Vec3 | null {
    return this.grabState?.target ?? null;
  }

  /** Spring stretch in meters; the HUD's grab-feedback measure. */
  get grabStretch(): number {
    if (!this.grabState) return 0;
    const point = this.grabPointWorld();
    return point ? vLen(vSub(this.grabState.anchorPosition, point)) : 0;
  }

  /** Current world position of the grab point, or null when not grabbing. */
  grabPointWorld(): Vec3 | null {
    if (!this.grabState) return null;
    const state = this.getSegment(this.grabState.segmentId);
    return vAdd(state.position, qRotate(state.rotation, this.grabState.localPoint));
  }

  grab(segmentId: SegmentId, worldPoint: Vec3): void {
    this.releaseGrab();
    const { jolt, system, bodyInterface } = this.world;
    const state = this.getSegment(segmentId);
    worldPoint = { ...worldPoint };
    const localPoint = qRotate(qConj(state.rotation), vSub(worldPoint, state.position));

    // Kinematic anchor at the target point; a SixDOF constraint with
    // springy zero-length translation limits ties the grab point to it.
    // Rotation is free, so the limb can twist in your grip. The anchor is
    // a sensor so it never collides with the dummy.
    const anchorShape = new jolt.SphereShape(0.01);
    const anchorSettings = new jolt.BodyCreationSettings(
      anchorShape,
      new jolt.RVec3(worldPoint.x, worldPoint.y, worldPoint.z),
      new jolt.Quat(0, 0, 0, 1),
      jolt.EMotionType_Kinematic,
      LAYER_MOVING,
    );
    anchorSettings.mIsSensor = true;
    const anchorBody = bodyInterface.CreateBody(anchorSettings);
    bodyInterface.AddBody(anchorBody.GetID(), jolt.EActivation_Activate);

    const settings = new jolt.SixDOFConstraintSettings();
    settings.mSpace = jolt.EConstraintSpace_LocalToBodyCOM;
    settings.mPosition1 = new jolt.RVec3(0, 0, 0);
    settings.mPosition2 = new jolt.RVec3(localPoint.x, localPoint.y, localPoint.z);
    settings.mAxisX1 = new jolt.Vec3(1, 0, 0);
    settings.mAxisY1 = new jolt.Vec3(0, 1, 0);
    settings.mAxisX2 = new jolt.Vec3(1, 0, 0);
    settings.mAxisY2 = new jolt.Vec3(0, 1, 0);
    settings.mNumVelocityStepsOverride = 12;
    settings.mNumPositionStepsOverride = 3;
    for (const axis of [AXIS.translationX, AXIS.translationY, AXIS.translationZ]) {
      settings.SetLimitedAxis(axis, 0, 0);
      const spring = settings.get_mLimitsSpringSettings(axis);
      spring.mMode = jolt.ESpringMode_FrequencyAndDamping;
      spring.mFrequency = this.grabFrequency(state.def.mass);
      spring.mDamping = this.grabSpring.damping;
      settings.set_mLimitsSpringSettings(axis, spring);
    }
    const constraint = jolt.castObject(
      settings.Create(anchorBody, this.bodies.get(segmentId)!.body),
      jolt.SixDOFConstraint,
    ) as JoltConstraint;
    constraint.SetConstraintPriority(1);
    system.AddConstraint(constraint);

    this.grabState = { segmentId, localPoint, target: worldPoint, anchorPosition: worldPoint, anchorBody, constraint };
    this.wakeAll();
  }

  setGrabTarget(target: Vec3): void {
    if (!this.grabState) return;
    this.grabState.target = target;
  }

  releaseGrab(): void {
    if (!this.grabState) return;
    const { system, bodyInterface } = this.world;
    system.RemoveConstraint(this.grabState.constraint);
    bodyInterface.RemoveBody(this.grabState.anchorBody.GetID());
    bodyInterface.DestroyBody(this.grabState.anchorBody.GetID());
    this.grabState = null;
  }

  private wakeAll(): void {
    const { bodyInterface } = this.world;
    for (const { body } of this.bodies.values()) {
      bodyInterface.ActivateBody(body.GetID());
    }
  }

  /** Test/debug helper: apply a world-space torque for one step. */
  applyTorque(segmentId: SegmentId, torque: Vec3): void {
    const { jolt } = this.world;
    const record = this.bodies.get(segmentId)!;
    const t = new jolt.Vec3(torque.x, torque.y, torque.z);
    record.body.AddTorque(t);
  }

  // ----------------------------------------------------------------- step

  /** Advance one fixed physics step; returns physics time in ms. */
  step(dt: number): number {
    this.moveGrabAnchor(dt);
    const ms = this.world.step(dt);
    this.snapshot();
    return ms;
  }

  private moveGrabAnchor(dt: number): void {
    if (!this.grabState) return;
    const { jolt, bodyInterface } = this.world;
    // Rate-limit the anchor per physics step, not per rendered frame, so
    // grab/throw dynamics are identical at 30/60/120 Hz displays.
    const delta = vSub(this.grabState.target, this.grabState.anchorPosition);
    const distance = vLen(delta);
    const maxStep = 7 * dt;
    this.grabState.anchorPosition =
      distance <= maxStep
        ? { ...this.grabState.target }
        : vAdd(this.grabState.anchorPosition, vScale(delta, maxStep / distance));
    // Force cap: capping anchor-to-point stretch at 0.15 m bounds spring
    // force (stiffness ~40 kN/m nominal, less in effective-mass terms)
    // and stops a fast flick from storing slingshot energy. A tighter
    // cap cannot lift the dummy by one wrist through the arm chain.
    const point = this.grabPointWorld()!;
    const stretch = vSub(this.grabState.anchorPosition, point);
    const stretchLength = vLen(stretch);
    if (stretchLength > 0.15) {
      this.grabState.anchorPosition = vAdd(point, vScale(stretch, 0.15 / stretchLength));
    }
    const target = this.grabState.anchorPosition;
    bodyInterface.MoveKinematic(
      this.grabState.anchorBody.GetID(),
      new jolt.RVec3(target.x, target.y, target.z),
      new jolt.Quat(0, 0, 0, 1),
      dt,
    );
    const record = this.bodies.get(this.grabState.segmentId)!;
    if (!record.body.IsActive()) this.wakeAll();
  }
}
