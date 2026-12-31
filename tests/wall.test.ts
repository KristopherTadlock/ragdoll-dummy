import { beforeAll, describe, expect, it } from 'vitest';
import { createWorld, loadJolt, type JoltModule, type PhysicsWorld } from '../src/physics/jolt';
import {
  BrickWall,
  WALL,
  WALL_FRONT_Z,
  damageFalloff,
  distanceToWallFace,
  wallLayout,
} from '../src/physics/wall';
import { vec, vLen, vSub } from '../src/math';
import { Dummy } from '../src/physics/dummy';

const DT = 1 / 120;
let jolt: JoltModule;

beforeAll(async () => {
  jolt = await loadJolt();
});

function makeWall(): { world: PhysicsWorld; wall: BrickWall } {
  const world = createWorld(jolt);
  return { world, wall: new BrickWall(world) };
}

function simulate(wall: BrickWall, seconds: number): void {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) wall.step(DT);
}

/** Hit the wall face at (x, y) as a player in front of it would. */
function hitAt(wall: BrickWall, x: number, y: number) {
  return wall.hit(vec(x, y, WALL_FRONT_Z), vec(0, 0, -1));
}

describe('damage falloff', () => {
  it('is full at the impact point and zero at/beyond the radius', () => {
    expect(damageFalloff(0)).toBeCloseTo(WALL.hitDamage);
    expect(damageFalloff(WALL.hitRadius)).toBe(0);
    expect(damageFalloff(WALL.hitRadius + 1)).toBe(0);
  });

  it('decreases monotonically and damages neighbors less than the struck brick', () => {
    const samples = [0, 0.1, 0.2, 0.35, 0.5].map(damageFalloff);
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]!).toBeLessThan(samples[i - 1]!);
      expect(samples[i]!).toBeGreaterThan(0);
    }
    // Two direct hits break the struck brick; one does not.
    expect(damageFalloff(0)).toBeLessThan(WALL.maxHealth);
    expect(damageFalloff(0) * 2).toBeGreaterThan(WALL.maxHealth);
    // A brick one course away deteriorates heavily and breaks within
    // a few hits at the same spot (first-play tuning: the wall must
    // visibly collapse, not just darken).
    expect(damageFalloff(WALL.pitchY)).toBeLessThan(WALL.maxHealth);
    expect(damageFalloff(WALL.pitchY) * 3).toBeGreaterThan(WALL.maxHealth);
    expect(damageFalloff(WALL.pitchY)).toBeGreaterThan(10);
  });

  it('layout is a staggered wall of the advertised size', () => {
    const layout = wallLayout();
    expect(layout.length).toBeGreaterThan(140);
    expect(layout.length).toBeLessThan(180);
    const maxY = Math.max(...layout.map((b) => b.position.y));
    expect(maxY + WALL.brickHeight / 2).toBeCloseTo(WALL.height - 0.01, 1);
    const minX = Math.min(...layout.map((b) => b.position.x - b.width / 2));
    const maxX = Math.max(...layout.map((b) => b.position.x + b.width / 2));
    expect(maxX - minX).toBeCloseTo(WALL.width - 0.02, 1);
    // Odd courses are offset: brick centers differ from even courses.
    const even = layout.filter((b) => b.course === 0).map((b) => b.position.x);
    const odd = layout.filter((b) => b.course === 1).map((b) => b.position.x);
    expect(odd).not.toEqual(even);
  });

  it('distanceToWallFace measures to the face rectangle', () => {
    expect(distanceToWallFace(vec(0, 1.7, WALL_FRONT_Z + 3))).toBeCloseTo(3);
    expect(distanceToWallFace(vec(0, 1.7, 3.4))).toBeGreaterThan(6);
    // Beyond the side edge: distance grows diagonally.
    expect(distanceToWallFace(vec(5, 1.7, WALL_FRONT_Z))).toBeCloseTo(5 - WALL.width / 2);
  });
});

describe('headless brick wall physics', () => {
  it('untouched wall stays exactly put', () => {
    const { world, wall } = makeWall();
    simulate(wall, 2);
    expect(wall.freedCount).toBe(0);
    expect(wall.allFinite()).toBe(true);
    for (const brick of wall.bricks) {
      expect(vLen(vSub(brick.position, brick.spawn.position))).toBeLessThan(0.001);
      expect(brick.health).toBe(WALL.maxHealth);
    }
    wall.dispose();
    world.destroy();
  });

  it('repeated hits at one spot deteriorate then break bricks free', () => {
    const { world, wall } = makeWall();
    const first = hitAt(wall, 0, 1.1);
    expect(first.damaged).toBeGreaterThan(3);
    expect(first.freed).toBe(0); // deteriorates before it breaks
    const hurt = wall.bricks.filter((b) => b.health < WALL.maxHealth);
    expect(hurt.length).toBeGreaterThan(3);

    let freed = 0;
    for (let i = 0; i < 6 && freed === 0; i++) {
      freed += hitAt(wall, 0, 1.1).freed;
    }
    expect(freed).toBeGreaterThan(0);
    expect(wall.freedCount).toBeGreaterThan(0);

    // Freed bricks fall and come to rest on the ground, finite.
    simulate(wall, 3);
    expect(wall.allFinite()).toBe(true);
    const fallen = wall.bricks.filter((b) => b.freed);
    expect(fallen.length).toBeGreaterThan(0);
    for (const brick of fallen) {
      expect(brick.position.y).toBeGreaterThan(-0.05);
      // No longer in its wall slot (may rest on the rubble pile).
      expect(vLen(vSub(brick.position, brick.spawn.position))).toBeGreaterThan(0.2);
    }
    wall.dispose();
    world.destroy();
  });

  it('bricks above a hole lose support and fall (cascade)', () => {
    const { world, wall } = makeWall();
    // Knock out a wide section low on the wall; courses above must not
    // be left floating.
    for (let round = 0; round < 10; round++) {
      hitAt(wall, -0.4, 0.3);
      hitAt(wall, 0.4, 0.3);
    }
    simulate(wall, 3);
    expect(wall.allFinite()).toBe(true);
    // Everything still intact is either low or genuinely supported:
    // no intact brick floats above the hole in the middle columns.
    const floating = wall.bricks.filter(
      (b) =>
        !b.freed &&
        Math.abs(b.spawn.position.x) < 0.6 &&
        b.spawn.course >= 4,
    );
    expect(floating.length).toBe(0);
    expect(wall.freedCount).toBeGreaterThan(20);
    wall.dispose();
    world.destroy();
  });

  it('coexists with the dummy: dummy falls, wall breaks, all finite', () => {
    const world = createWorld(jolt);
    const dummy = new Dummy(world);
    const wall = new BrickWall(world);
    // Dummy collapses in front of the wall without disturbing it.
    for (let i = 0; i < 3 / DT; i++) {
      wall.beginStep();
      dummy.step(DT);
      wall.endStep();
    }
    expect(wall.freedCount).toBe(0);
    expect(dummy.allFinite()).toBe(true);
    // Break the wall over/near the dummy; rubble and ragdoll interact.
    for (let i = 0; i < 6; i++) hitAt(wall, 0, 1.1);
    expect(wall.freedCount).toBeGreaterThan(0);
    for (let i = 0; i < 3 / DT; i++) {
      wall.beginStep();
      dummy.step(DT);
      wall.endStep();
    }
    expect(wall.allFinite()).toBe(true);
    expect(dummy.allFinite()).toBe(true);
    expect(dummy.lowestCenterY()).toBeGreaterThan(-0.05);
    dummy.dispose();
    wall.dispose();
    world.destroy();
  });

  it('reset restores every brick to spawn, health, and intact', () => {
    const { world, wall } = makeWall();
    for (let i = 0; i < 8; i++) hitAt(wall, 0, 1.1);
    simulate(wall, 2);
    expect(wall.freedCount).toBeGreaterThan(0);

    wall.reset();
    expect(wall.freedCount).toBe(0);
    expect(wall.intactCount).toBe(wall.brickCount);
    for (const brick of wall.bricks) {
      expect(brick.health).toBe(WALL.maxHealth);
      expect(vLen(vSub(brick.position, brick.spawn.position))).toBeLessThan(0.001);
    }
    // And it stays put again, and can be broken again.
    simulate(wall, 1);
    expect(wall.freedCount).toBe(0);
    hitAt(wall, 0, 1.1);
    const again = hitAt(wall, 0, 1.1);
    expect(again.freed).toBeGreaterThan(0);
    wall.dispose();
    world.destroy();
  });
});
