import { describe, expect, it } from 'vitest';
import {
  JOINTS,
  SEGMENTS,
  TOTAL_MASS,
  adjacentPairs,
  longAxis,
  segmentById,
  segmentCom,
  segmentLength,
  segmentSpawnQuat,
  shapeOffsetLocal,
} from '../src/skeleton';
import { qRotate, swingTwistAngles, vCross, vDot, vLen, vec } from '../src/math';

describe('skeleton table', () => {
  it('has 15 segments and 14 joints', () => {
    expect(SEGMENTS).toHaveLength(15);
    expect(JOINTS).toHaveLength(14);
  });

  it('masses sum to 70 kg', () => {
    expect(TOTAL_MASS).toBeCloseTo(70, 6);
    for (const seg of SEGMENTS) expect(seg.mass).toBeGreaterThan(0);
  });

  it('every joint references real segments and matches the tree parent', () => {
    for (const joint of JOINTS) {
      expect(segmentById.has(joint.parent)).toBe(true);
      expect(segmentById.has(joint.child)).toBe(true);
      expect(segmentById.get(joint.child)!.parent).toBe(joint.parent);
    }
    // Every non-root segment has exactly one joint.
    const children = JOINTS.map((j) => j.child).sort();
    const nonRoot = SEGMENTS.filter((s) => s.parent !== null).map((s) => s.id).sort();
    expect(children).toEqual(nonRoot);
  });

  it('joint axes are unit length and mutually perpendicular', () => {
    for (const joint of JOINTS) {
      expect(vLen(joint.twistAxis)).toBeCloseTo(1, 6);
      expect(vLen(joint.flexAxis)).toBeCloseTo(1, 6);
      expect(Math.abs(vDot(joint.twistAxis, joint.flexAxis))).toBeLessThan(1e-6);
      // Twist axis is the child long axis.
      const axis = longAxis(segmentById.get(joint.child)!);
      expect(vDot(axis, joint.twistAxis)).toBeCloseTo(1, 6);
    }
  });

  it('positive flexion rotation moves the distal end forward (+Z)', () => {
    // For every joint except the ankle (foot points forward already),
    // angular velocity about flexAxis must give the distal end a +Z
    // velocity component: that is what makes positive = flexion.
    for (const joint of JOINTS) {
      // Ankle flexion lifts toes; knee flexion moves the heel backward.
      if (joint.id.startsWith('ankle') || joint.id.startsWith('knee')) continue;
      const child = segmentById.get(joint.child)!;
      const r = {
        x: child.distal.x - joint.position.x,
        y: child.distal.y - joint.position.y,
        z: child.distal.z - joint.position.z,
      };
      const velocity = vCross(joint.flexAxis, r);
      expect(velocity.z, joint.id).toBeGreaterThan(0);
    }
  });

  it('knee positive flexion moves the heel backward', () => {
    for (const id of ['kneeL', 'kneeR']) {
      const joint = JOINTS.find((j) => j.id === id)!;
      const child = segmentById.get(joint.child)!;
      const r = {
        x: child.distal.x - joint.position.x,
        y: child.distal.y - joint.position.y,
        z: child.distal.z - joint.position.z,
      };
      expect(vCross(joint.flexAxis, r).z).toBeLessThan(0);
    }
  });

  it('ankle positive flexion lifts the toes (dorsiflexion)', () => {
    for (const id of ['ankleL', 'ankleR']) {
      const joint = JOINTS.find((j) => j.id === id)!;
      const child = segmentById.get(joint.child)!;
      const r = {
        x: child.distal.x - joint.position.x,
        y: child.distal.y - joint.position.y,
        z: child.distal.z - joint.position.z,
      };
      expect(vCross(joint.flexAxis, r).y).toBeGreaterThan(0);
    }
  });

  it('ankle inversion/eversion is twist, yaw is near-locked', () => {
    // Twist about the foot's long axis rolls the sole; left foot
    // inverts further than it everts, right foot mirrors.
    const left = JOINTS.find((j) => j.id === 'ankleL')!;
    const right = JOINTS.find((j) => j.id === 'ankleR')!;
    expect(left.limitsDeg.twist).toEqual([-35, 15]);
    expect(right.limitsDeg.twist).toEqual([-15, 35]);
    for (const joint of [left, right]) {
      expect(Math.abs(joint.limitsDeg.lateral[0])).toBeLessThanOrEqual(5);
      expect(Math.abs(joint.limitsDeg.lateral[1])).toBeLessThanOrEqual(5);
    }
  });

  it('elbows and knees cannot hyperextend', () => {
    for (const id of ['elbowL', 'elbowR', 'kneeL', 'kneeR']) {
      const joint = JOINTS.find((j) => j.id === id)!;
      expect(joint.limitsDeg.flex[0]).toBe(0);
      expect(joint.limitsDeg.flex[1]).toBeGreaterThan(90);
    }
  });

  it('spawn pose stands 1.75 m tall with feet at the ground', () => {
    const head = segmentById.get('head')!;
    expect(head.distal.y).toBeCloseTo(1.75, 6);
    for (const id of ['footL', 'footR'] as const) {
      const foot = segmentById.get(id)!;
      expect(foot.center.y).toBeLessThan(0.06);
    }
  });

  it('spawn quaternions align local +Y with the long axis', () => {
    for (const seg of SEGMENTS) {
      const rotated = qRotate(segmentSpawnQuat(seg), vec(0, 1, 0));
      expect(vDot(rotated, longAxis(seg))).toBeCloseTo(1, 6);
      expect(segmentLength(seg)).toBeGreaterThan(0.1);
      const com = segmentCom(seg);
      expect(com.y).toBeGreaterThanOrEqual(0);
      expect(vLen(shapeOffsetLocal(seg))).toBeLessThan(0.1);
    }
  });

  it('adjacent pairs cover every joint exactly once', () => {
    const pairs = adjacentPairs();
    expect(pairs).toHaveLength(14);
    const seen = new Set(pairs.map(([a, b]) => `${Math.min(a, b)}-${Math.max(a, b)}`));
    expect(seen.size).toBe(14);
  });
});

describe('swingTwistAngles', () => {
  it('decomposes pure twist and pure flexion', () => {
    const twistQ = { x: Math.sin(0.3), y: 0, z: 0, w: Math.cos(0.3) };
    const t = swingTwistAngles(twistQ);
    expect(t.twist).toBeCloseTo(0.6, 6);
    expect(t.flex).toBeCloseTo(0, 6);
    const flexQ = { x: 0, y: Math.sin(0.4), z: 0, w: Math.cos(0.4) };
    const f = swingTwistAngles(flexQ);
    expect(f.twist).toBeCloseTo(0, 6);
    expect(f.flex).toBeCloseTo(0.8, 6);
    expect(f.lateral).toBeCloseTo(0, 6);
  });
});
