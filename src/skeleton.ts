/**
 * The dummy skeleton: single source of truth for physics bodies, colliders,
 * visual meshes, and tests (docs/DESIGN.md section 5).
 *
 * Spawn pose: standing A-pose, facing +Z (toward the starting camera),
 * feet on y=0, total height 1.75 m, total mass 70 kg. Segment masses are
 * the Dempster/Winter biomechanics fractions with the trunk split into
 * pelvis + chest so the spine can bend. Lengths are proximal-joint to
 * distal-joint distances in the spawn pose.
 *
 * Joint frames follow Jolt's SixDOF convention, verified empirically
 * against the WASM build: constraint axis X is the twist axis (the child
 * segment's long axis), rotation about axis Y is flexion, rotation about
 * axis Z is lateral motion. `flexAxis` is chosen so positive flexion
 * rotation is anatomical flexion for every joint. Lateral limit signs are
 * per-joint (see comments) because abduction flips sign by side.
 */

import {
  type Quat,
  type Vec3,
  qFromBasis,
  qRotate,
  qConj,
  vAdd,
  vCross,
  vLen,
  vNorm,
  vScale,
  vSub,
  vec,
} from './math';

export type SegmentId =
  | 'pelvis' | 'chest' | 'head'
  | 'upperArmL' | 'forearmL' | 'handL'
  | 'upperArmR' | 'forearmR' | 'handR'
  | 'thighL' | 'shankL' | 'footL'
  | 'thighR' | 'shankR' | 'footR';

export type ShapeDef =
  | { kind: 'taperedCapsule'; radiusProximal: number; radiusDistal: number }
  | { kind: 'box'; halfExtents: Vec3 }
  | { kind: 'sphere'; radius: number };

export interface SegmentDef {
  id: SegmentId;
  label: string;
  /** Tree parent segment (null for pelvis, the root). */
  parent: SegmentId | null;
  /** Spawn-pose joint/end positions, world space. */
  proximal: Vec3;
  distal: Vec3;
  /** Spawn-pose geometric center of the collider, world space. */
  center: Vec3;
  /** Fraction of proximal->distal where the center of mass sits. */
  comFraction: number;
  mass: number;
  shape: ShapeDef;
}

export interface JointDef {
  id: string;
  label: string;
  parent: SegmentId;
  child: SegmentId;
  /** Spawn-pose joint position, world space. */
  position: Vec3;
  /** Constraint axis X (twist): child long axis, proximal -> distal. */
  twistAxis: Vec3;
  /** Constraint axis Y: positive rotation is anatomical flexion. */
  flexAxis: Vec3;
  /** Anatomical limits in degrees, in constraint-axis terms. */
  limitsDeg: {
    twist: [number, number];
    /** [extension (negative), flexion (positive)] */
    flex: [number, number];
    lateral: [number, number];
  };
  /** Passive joint friction torque (N*m), the wooden-dummy stiffness. */
  frictionTorque: number;
}

const FORWARD = vec(0, 0, 1);

// A-pose arm geometry: arms angled 35 degrees below horizontal.
const armDir = (side: 1 | -1): Vec3 =>
  vNorm(vec(side * Math.cos((35 * Math.PI) / 180), -Math.sin((35 * Math.PI) / 180), 0));
const shoulder = (side: 1 | -1): Vec3 => vec(side * 0.21, 1.42, 0);
const elbow = (side: 1 | -1): Vec3 => vAdd(shoulder(side), vScale(armDir(side), 0.33));
const wrist = (side: 1 | -1): Vec3 => vAdd(elbow(side), vScale(armDir(side), 0.26));
const fingertip = (side: 1 | -1): Vec3 => vAdd(wrist(side), vScale(armDir(side), 0.19));
const mid = (a: Vec3, b: Vec3): Vec3 => vScale(vAdd(a, b), 0.5);

function armSegments(side: 1 | -1, s: 'L' | 'R'): SegmentDef[] {
  return [
    {
      id: `upperArm${s}` as SegmentId, label: `Upper arm ${s}`, parent: 'chest',
      proximal: shoulder(side), distal: elbow(side), center: mid(shoulder(side), elbow(side)),
      comFraction: 0.436, mass: 2.0,
      shape: { kind: 'taperedCapsule', radiusProximal: 0.055, radiusDistal: 0.045 },
    },
    {
      id: `forearm${s}` as SegmentId, label: `Forearm ${s}`, parent: `upperArm${s}` as SegmentId,
      proximal: elbow(side), distal: wrist(side), center: mid(elbow(side), wrist(side)),
      comFraction: 0.43, mass: 1.1,
      shape: { kind: 'taperedCapsule', radiusProximal: 0.045, radiusDistal: 0.035 },
    },
    {
      id: `hand${s}` as SegmentId, label: `Hand ${s}`, parent: `forearm${s}` as SegmentId,
      proximal: wrist(side), distal: fingertip(side), center: mid(wrist(side), fingertip(side)),
      comFraction: 0.506, mass: 0.4,
      shape: { kind: 'box', halfExtents: vec(0.04, 0.095, 0.02) },
    },
  ];
}

function legSegments(side: 1 | -1, s: 'L' | 'R'): SegmentDef[] {
  const hip = vec(side * 0.1, 0.95, 0);
  const knee = vec(side * 0.1, 0.52, 0);
  const ankle = vec(side * 0.1, 0.09, -0.01);
  const toe = vec(side * 0.1, 0.035, 0.2);
  return [
    {
      id: `thigh${s}` as SegmentId, label: `Thigh ${s}`, parent: 'pelvis',
      proximal: hip, distal: knee, center: mid(hip, knee),
      comFraction: 0.433, mass: 7.0,
      shape: { kind: 'taperedCapsule', radiusProximal: 0.085, radiusDistal: 0.06 },
    },
    {
      id: `shank${s}` as SegmentId, label: `Shank ${s}`, parent: `thigh${s}` as SegmentId,
      proximal: knee, distal: ankle, center: mid(knee, ankle),
      comFraction: 0.433, mass: 3.3,
      shape: { kind: 'taperedCapsule', radiusProximal: 0.06, radiusDistal: 0.04 },
    },
    {
      id: `foot${s}` as SegmentId, label: `Foot ${s}`, parent: `shank${s}` as SegmentId,
      proximal: ankle, distal: toe, center: vec(side * 0.1, 0.045, 0.065),
      comFraction: 0.43, mass: 1.0,
      shape: { kind: 'box', halfExtents: vec(0.045, 0.135, 0.04) },
    },
  ];
}

export const SEGMENTS: SegmentDef[] = [
  {
    id: 'pelvis', label: 'Pelvis', parent: null,
    proximal: vec(0, 0.92, 0), distal: vec(0, 1.12, 0), center: vec(0, 1.02, 0),
    comFraction: 0.5, mass: 11.2,
    shape: { kind: 'box', halfExtents: vec(0.16, 0.1, 0.11) },
  },
  {
    id: 'chest', label: 'Chest', parent: 'pelvis',
    proximal: vec(0, 1.12, 0), distal: vec(0, 1.475, 0), center: vec(0, 1.3, 0),
    comFraction: 0.45, mass: 23.5,
    shape: { kind: 'box', halfExtents: vec(0.185, 0.175, 0.115) },
  },
  {
    id: 'head', label: 'Head', parent: 'chest',
    proximal: vec(0, 1.48, 0), distal: vec(0, 1.75, 0), center: vec(0, 1.625, 0),
    comFraction: 0.45, mass: 5.7,
    shape: { kind: 'sphere', radius: 0.125 },
  },
  ...armSegments(1, 'L'),
  ...armSegments(-1, 'R'),
  ...legSegments(1, 'L'),
  ...legSegments(-1, 'R'),
];

export const segmentById = new Map<SegmentId, SegmentDef>(SEGMENTS.map((s) => [s.id, s]));

/** Child long axis (proximal -> distal) in spawn pose. */
export const longAxis = (seg: SegmentDef): Vec3 => vNorm(vSub(seg.distal, seg.proximal));

export const segmentLength = (seg: SegmentDef): number => vLen(vSub(seg.distal, seg.proximal));

/** Spawn-pose center of mass, world space. */
export const segmentCom = (seg: SegmentDef): Vec3 =>
  vAdd(seg.proximal, vScale(vSub(seg.distal, seg.proximal), seg.comFraction));

/**
 * Spawn orientation: local +Y along the long axis, local +Z as close to
 * world forward (+Z) as the axis allows.
 */
export function segmentSpawnQuat(seg: SegmentDef): Quat {
  const y = longAxis(seg);
  const ref = Math.abs(y.z) < 0.9 ? FORWARD : vec(0, 1, 0);
  const x = vNorm(vCross(y, ref));
  const z = vCross(x, y);
  return qFromBasis(x, y, z);
}

/** Collider center offset from the center of mass, in body-local space. */
export function shapeOffsetLocal(seg: SegmentDef): Vec3 {
  return qRotate(qConj(segmentSpawnQuat(seg)), vSub(seg.center, segmentCom(seg)));
}

function joint(
  id: string,
  label: string,
  parent: SegmentId,
  child: SegmentId,
  position: Vec3,
  limitsDeg: JointDef['limitsDeg'],
  frictionTorque: number,
  flexAxisOverride?: Vec3,
): JointDef {
  const twistAxis = longAxis(segmentById.get(child)!);
  // Positive rotation about cross(twist, forward) moves the distal end
  // toward +Z for downward/upward segments alike, which is anatomical
  // flexion for neck/spine/shoulder/elbow/wrist/hip/knee. The ankle's
  // long axis points forward, so it gets an explicit axis instead.
  const flexAxis = flexAxisOverride ?? vNorm(vCross(twistAxis, FORWARD));
  return { id, label, parent, child, position, twistAxis, flexAxis, limitsDeg, frictionTorque };
}

export const JOINTS: JointDef[] = [
  joint('spine', 'Lumbar spine', 'pelvis', 'chest', vec(0, 1.12, 0),
    { twist: [-25, 25], flex: [-25, 50], lateral: [-25, 25] }, 3),
  joint('neck', 'Neck', 'chest', 'head', vec(0, 1.48, 0),
    { twist: [-60, 60], flex: [-40, 40], lateral: [-35, 35] }, 1.5),
  // Shoulder lateral: negative is abduction on the left, positive on the
  // right (constraint Z axis points backward on both sides).
  joint('shoulderL', 'Shoulder L', 'chest', 'upperArmL', shoulder(1),
    { twist: [-80, 80], flex: [-50, 160], lateral: [-160, 30] }, 2),
  joint('elbowL', 'Elbow L', 'upperArmL', 'forearmL', elbow(1),
    { twist: [-75, 75], flex: [0, 145], lateral: [0, 0] }, 0.8),
  joint('wristL', 'Wrist L', 'forearmL', 'handL', wrist(1),
    { twist: [0, 0], flex: [-60, 70], lateral: [-25, 25] }, 0.3),
  joint('shoulderR', 'Shoulder R', 'chest', 'upperArmR', shoulder(-1),
    { twist: [-80, 80], flex: [-50, 160], lateral: [-30, 160] }, 2),
  joint('elbowR', 'Elbow R', 'upperArmR', 'forearmR', elbow(-1),
    { twist: [-75, 75], flex: [0, 145], lateral: [0, 0] }, 0.8),
  joint('wristR', 'Wrist R', 'forearmR', 'handR', wrist(-1),
    { twist: [0, 0], flex: [-60, 70], lateral: [-25, 25] }, 0.3),
  // Hip lateral: negative is abduction on the left, positive on the right.
  joint('hipL', 'Hip L', 'pelvis', 'thighL', vec(0.1, 0.95, 0),
    { twist: [-40, 40], flex: [-25, 115], lateral: [-40, 25] }, 2.5),
  // Knee flexion moves the shank distal end backward, opposite to hip
  // flexion, so its flex axis is +X where the hip's is -X.
  joint('kneeL', 'Knee L', 'thighL', 'shankL', vec(0.1, 0.52, 0),
    { twist: [0, 0], flex: [0, 135], lateral: [0, 0] }, 1, vec(1, 0, 0)),
  // Ankle flex: positive is dorsiflexion, negative plantarflexion.
  // Twist about the foot's long axis is inversion/eversion (positive is
  // eversion on the left, inversion on the right); lateral yaw is small.
  joint('ankleL', 'Ankle L', 'shankL', 'footL', vec(0.1, 0.09, -0.01),
    { twist: [-35, 15], flex: [-45, 18], lateral: [-5, 5] }, 0.4, vec(-1, 0, 0)),
  joint('hipR', 'Hip R', 'pelvis', 'thighR', vec(-0.1, 0.95, 0),
    { twist: [-40, 40], flex: [-25, 115], lateral: [-25, 40] }, 2.5),
  joint('kneeR', 'Knee R', 'thighR', 'shankR', vec(-0.1, 0.52, 0),
    { twist: [0, 0], flex: [0, 135], lateral: [0, 0] }, 1, vec(1, 0, 0)),
  joint('ankleR', 'Ankle R', 'shankR', 'footR', vec(-0.1, 0.09, -0.01),
    { twist: [-15, 35], flex: [-45, 18], lateral: [-5, 5] }, 0.4, vec(-1, 0, 0)),
];

/** Segment index pairs that must not self-collide (joint-adjacent). */
export function adjacentPairs(): Array<[number, number]> {
  const index = new Map(SEGMENTS.map((s, i) => [s.id, i]));
  return JOINTS.map((j) => [index.get(j.parent)!, index.get(j.child)!]);
}

export const TOTAL_MASS = SEGMENTS.reduce((sum, s) => sum + s.mass, 0);
