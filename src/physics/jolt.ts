/**
 * The only module that touches the Jolt WASM bindings directly.
 * Everything above this layer speaks in plain TypeScript types
 * (src/math.ts). The wasm-compat build embeds the WASM in the JS bundle:
 * one file to cache for the PWA, no separate fetch, no threads and no
 * SharedArrayBuffer (GitHub Pages cannot set COOP/COEP headers).
 *
 * Memory: this embind build finalizes JS wrappers itself. Manually
 * destroying value temporaries, returned Vec3/Quat wrappers, or shape
 * settings double-frees and corrupts the WASM heap (verified in the
 * headless tests: memory-access crashes), so this codebase deliberately
 * does not call jolt.destroy on them; bodies/constraints are removed
 * from the physics system and wrappers are left to finalization. Only
 * JoltSettings and the JoltInterface itself are destroyed explicitly.
 */

import initJolt from 'jolt-physics';
import { type Quat, type Vec3, quat, vec } from '../math';

export type JoltModule = Awaited<ReturnType<typeof initJolt>>;
export type JoltBody = InstanceType<JoltModule['Body']>;
export type JoltConstraint = InstanceType<JoltModule['SixDOFConstraint']>;

let cached: Promise<JoltModule> | null = null;

export function loadJolt(): Promise<JoltModule> {
  cached ??= initJolt().catch((error: unknown) => {
    cached = null; // allow retry after a transient load failure
    throw error;
  });
  return cached;
}

export const LAYER_STATIC = 0;
export const LAYER_MOVING = 1;

export interface PhysicsWorld {
  jolt: JoltModule;
  system: InstanceType<JoltModule['PhysicsSystem']>;
  bodyInterface: InstanceType<JoltModule['BodyInterface']>;
  step(dt: number): number;
  destroy(): void;
}

export function createWorld(jolt: JoltModule): PhysicsWorld {
  const settings = new jolt.JoltSettings();
  const pairFilter = new jolt.ObjectLayerPairFilterTable(2);
  pairFilter.EnableCollision(LAYER_STATIC, LAYER_MOVING);
  pairFilter.EnableCollision(LAYER_MOVING, LAYER_MOVING);
  const broadPhase = new jolt.BroadPhaseLayerInterfaceTable(2, 2);
  const bpStatic = new jolt.BroadPhaseLayer(0);
  const bpMoving = new jolt.BroadPhaseLayer(1);
  broadPhase.MapObjectToBroadPhaseLayer(LAYER_STATIC, bpStatic);
  broadPhase.MapObjectToBroadPhaseLayer(LAYER_MOVING, bpMoving);
  settings.mObjectLayerPairFilter = pairFilter;
  settings.mBroadPhaseLayerInterface = broadPhase;
  settings.mObjectVsBroadPhaseLayerFilter =
    new jolt.ObjectVsBroadPhaseLayerFilterTable(broadPhase, 2, pairFilter, 2);
  // 15 dummy segments + grab anchor + ground + ~162 wall bricks.
  settings.mMaxBodies = 512;
  settings.mMaxBodyPairs = 4096;
  settings.mMaxContactConstraints = 4096;

  const joltInterface = new jolt.JoltInterface(settings);
  jolt.destroy(settings);

  const system = joltInterface.GetPhysicsSystem();
  const gravity = new jolt.Vec3(0, -9.81, 0);
  system.SetGravity(gravity);

  const physicsSettings = system.GetPhysicsSettings();
  physicsSettings.mNumVelocitySteps = 12;
  physicsSettings.mNumPositionSteps = 3;
  physicsSettings.mTimeBeforeSleep = 0.6;
  physicsSettings.mPointVelocitySleepThreshold = 0.05;
  system.SetPhysicsSettings(physicsSettings);

  // Ground: infinite plane at y=0.
  const bodyInterface = system.GetBodyInterface();
  const groundNormal = new jolt.Vec3(0, 1, 0);
  const plane = new jolt.Plane(groundNormal, 0);
  const groundShape = new jolt.PlaneShape(plane);
  const groundPos = new jolt.RVec3(0, 0, 0);
  const groundRot = new jolt.Quat(0, 0, 0, 1);
  const groundSettings = new jolt.BodyCreationSettings(
    groundShape, groundPos, groundRot, jolt.EMotionType_Static, LAYER_STATIC,
  );
  groundSettings.mFriction = 0.9;
  groundSettings.mRestitution = 0;
  const groundBody = bodyInterface.CreateBody(groundSettings);
  bodyInterface.AddBody(groundBody.GetID(), jolt.EActivation_DontActivate);

  system.OptimizeBroadPhase();

  let destroyed = false;
  return {
    jolt,
    system,
    bodyInterface,
    step(dt: number): number {
      const start = performance.now();
      joltInterface.Step(dt, 1);
      return performance.now() - start;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      jolt.destroy(joltInterface);
    },
  };
}

/** Copy a Jolt Vec3/RVec3 into a plain Vec3. */
export function readVec(_jolt: JoltModule, v: { GetX(): number; GetY(): number; GetZ(): number }): Vec3 {
  // Do not destroy returned wrappers: the embind build finalizes them
  // itself, and manual destroy double-frees (verified: memory-access
  // crash in the headless tests).
  return vec(v.GetX(), v.GetY(), v.GetZ());
}

/** Copy a Jolt Quat into a plain Quat. */
export function readQuat(_jolt: JoltModule, q: { GetX(): number; GetY(): number; GetZ(): number; GetW(): number }): Quat {
  return quat(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
}
