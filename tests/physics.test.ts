import { beforeAll, describe, expect, it } from 'vitest';
import { createWorld, loadJolt, type JoltModule, type PhysicsWorld } from '../src/physics/jolt';
import { Dummy } from '../src/physics/dummy';
import { qConj, qRotate, vec, vLen, vSub } from '../src/math';

const DT = 1 / 120;
let jolt: JoltModule;

beforeAll(async () => {
  jolt = await loadJolt();
});

function makeDummy(): { world: PhysicsWorld; dummy: Dummy } {
  const world = createWorld(jolt);
  return { world, dummy: new Dummy(world) };
}

function simulate(dummy: Dummy, seconds: number, onStep?: (t: number) => void): void {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) {
    onStep?.(i * DT);
    dummy.step(DT);
  }
}

/**
 * Joint-limit check via swing-twist decomposition. Note the decomposition
 * misattributes combined swing somewhat (see math.ts), so per-step
 * tolerances during impacts are looser than settled ones; measured worst
 * per-step overshoot across drop+lift+throw is ~16 degrees, mostly
 * decomposition artifact on wrist/ankle/elbow at large flexion.
 */
function expectJointLimits(dummy: Dummy, toleranceDeg: number): void {
  for (const angles of dummy.jointAngles()) {
    const { limitsDeg, id } = angles.joint;
    expect(angles.twistDeg, `${id} twist`).toBeGreaterThanOrEqual(limitsDeg.twist[0] - toleranceDeg);
    expect(angles.twistDeg, `${id} twist`).toBeLessThanOrEqual(limitsDeg.twist[1] + toleranceDeg);
    expect(angles.flexDeg, `${id} flex`).toBeGreaterThanOrEqual(limitsDeg.flex[0] - toleranceDeg);
    expect(angles.flexDeg, `${id} flex`).toBeLessThanOrEqual(limitsDeg.flex[1] + toleranceDeg);
    expect(angles.lateralDeg, `${id} lateral`).toBeGreaterThanOrEqual(limitsDeg.lateral[0] - toleranceDeg);
    expect(angles.lateralDeg, `${id} lateral`).toBeLessThanOrEqual(limitsDeg.lateral[1] + toleranceDeg);
  }
}

describe('headless ragdoll physics', () => {
  it('falls from standing, settles on the ground, joints within limits', () => {
    const { world, dummy } = makeDummy();
    let energyEarly = 0;
    simulate(dummy, 0.5, () => expectJointLimits(dummy, 12));
    energyEarly = dummy.energy();
    simulate(dummy, 7.5, () => expectJointLimits(dummy, 12));

    expect(dummy.allFinite()).toBe(true);
    // No segment center below the ground plane.
    expect(dummy.lowestCenterY()).toBeGreaterThan(-0.01);
    // It actually collapsed: head is no longer up at standing height.
    expect(dummy.getSegment('head').position.y).toBeLessThan(0.6);
    // Settled, not jittering forever.
    expect(dummy.maxSpeed()).toBeLessThan(0.1);
    expect(dummy.energy()).toBeLessThan(energyEarly);
    expectJointLimits(dummy, 8);
    dummy.dispose();
    world.destroy();
  });

  it('grab spring lifts the whole dummy by one hand and holds it clear', () => {
    const { world, dummy } = makeDummy();
    simulate(dummy, 3); // let it collapse and settle

    // Grab at the wrist (midpoint of forearm/hand centers), not the hand
    // center of mass: the harder, design-specified case.
    const hand = dummy.getSegment('handL');
    const forearm = dummy.getSegment('forearmL');
    const grabPoint = vec(
      (hand.position.x + forearm.position.x) / 2,
      (hand.position.y + forearm.position.y) / 2,
      (hand.position.z + forearm.position.z) / 2,
    );
    dummy.grab('handL', grabPoint);

    // Raise the target to 2.8 m over 2 s (smoothstep), then hold 2 s.
    const start = { ...grabPoint };
    simulate(dummy, 4, (t) => {
      const k = Math.min(1, t / 2);
      const smooth = k * k * (3 - 2 * k);
      const y = start.y + (2.8 - start.y) * smooth;
      dummy.setGrabTarget(vec(start.x, y, start.z));
      expectJointLimits(dummy, 18);
    });

    expect(dummy.allFinite()).toBe(true);
    // Whole dummy clear of the ground, dangling from the grabbed hand.
    expect(dummy.lowestCenterY()).toBeGreaterThan(0.25);
    const point = dummy.grabPointWorld()!;
    expect(Math.abs(point.y - 2.8)).toBeLessThan(0.4);
    expectJointLimits(dummy, 15);

    // Release: it falls back and settles on the ground.
    dummy.releaseGrab();
    simulate(dummy, 4);
    expect(dummy.allFinite()).toBe(true);
    expect(dummy.lowestCenterY()).toBeGreaterThan(-0.01);
    expect(dummy.lowestCenterY()).toBeLessThan(0.3);
    expect(dummy.maxSpeed()).toBeLessThan(0.15);
    expectJointLimits(dummy, 8);
    dummy.dispose();
    world.destroy();
  });

  it('fast drag and release throws without tunneling or exploding', () => {
    const { world, dummy } = makeDummy();
    simulate(dummy, 3);
    const comBefore = dummy.centerOfMass();

    const forearm = dummy.getSegment('forearmR');
    const start = { ...forearm.position };
    dummy.grab('forearmR', start);
    // Whip the target up and sideways over 0.5 s, release while moving.
    simulate(dummy, 0.5, (t) => {
      const k = t / 0.5;
      dummy.setGrabTarget(vec(start.x + 1.2 * k, start.y + 1.4 * k, start.z + 0.6 * k));
    });
    dummy.releaseGrab();

    let minY = Infinity;
    for (let i = 0; i < 5 / DT; i++) {
      dummy.step(DT);
      minY = Math.min(minY, dummy.lowestCenterY());
      expectJointLimits(dummy, 18);
    }
    expect(dummy.allFinite()).toBe(true);
    expect(minY).toBeGreaterThan(-0.05); // never tunneled through the floor
    expect(dummy.maxSpeed()).toBeLessThan(0.15);
    const moved = vLen(vSub(dummy.centerOfMass(), comBefore));
    expect(moved).toBeGreaterThan(0.4);
    expectJointLimits(dummy, 10);
    dummy.dispose();
    world.destroy();
  });

  it('knee flexes backward (heel toward butt), not forward', () => {
    const { world, dummy } = makeDummy();
    // Torque about the knee flex axis (+X world) on the left shank.
    simulate(dummy, 0.4, () => dummy.applyTorque('shankL', vec(25, 0, 0)));
    const knee = dummy.jointAngles().find((a) => a.joint.id === 'kneeL')!;
    expect(knee.flexDeg).toBeGreaterThan(10);
    // In the thigh's frame, the shank long axis tilts backward (-Z):
    // the heel moves toward the butt, which is knee flexion. (World
    // frame would be confounded by the whole dummy tipping over.)
    const shankAxisWorld = qRotate(dummy.getSegment('shankL').rotation, vec(0, 1, 0));
    const shankAxisInThigh = qRotate(
      qConj(dummy.getSegment('thighL').rotation),
      shankAxisWorld,
    );
    expect(shankAxisInThigh.z).toBeLessThan(-0.1);
    dummy.dispose();
    world.destroy();
  });

  it('elbow flexes forward and cannot hyperextend under reverse torque', () => {
    const { world, dummy } = makeDummy();
    const elbowJoint = dummy.jointAngles().find((a) => a.joint.id === 'elbowL')!.joint;
    const axis = elbowJoint.flexAxis;
    // Reverse (extension) torque first: flex must stay >= ~0.
    simulate(dummy, 0.5, () =>
      dummy.applyTorque('forearmL', vec(-axis.x * 15, -axis.y * 15, -axis.z * 15)),
    );
    let elbow = dummy.jointAngles().find((a) => a.joint.id === 'elbowL')!;
    expect(elbow.flexDeg).toBeGreaterThan(-8);

    dummy.reset();
    simulate(dummy, 0.4, () =>
      dummy.applyTorque('forearmL', vec(axis.x * 15, axis.y * 15, axis.z * 15)),
    );
    elbow = dummy.jointAngles().find((a) => a.joint.id === 'elbowL')!;
    expect(elbow.flexDeg).toBeGreaterThan(10);
    dummy.dispose();
    world.destroy();
  });

  it('reset respawns standing and collapses again', () => {
    const { world, dummy } = makeDummy();
    simulate(dummy, 4);
    expect(dummy.getSegment('head').position.y).toBeLessThan(0.6);
    dummy.reset();
    expect(dummy.getSegment('head').position.y).toBeGreaterThan(1.5);
    simulate(dummy, 4);
    expect(dummy.allFinite()).toBe(true);
    expect(dummy.getSegment('head').position.y).toBeLessThan(0.6);
    expect(dummy.maxSpeed()).toBeLessThan(0.15);
    dummy.dispose();
    world.destroy();
  });
});
