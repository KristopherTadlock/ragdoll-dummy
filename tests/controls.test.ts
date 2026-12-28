import { describe, expect, it } from 'vitest';
import { crosshairTarget } from '../src/input/controls';
import { vec } from '../src/math';

describe('crosshairTarget (pointer-lock grab)', () => {
  const camera = vec(0, 1.7, 3.4);

  it('places the target straight ahead at grab distance when level', () => {
    const target = crosshairTarget(camera, 0, 0, 3);
    expect(target.x).toBeCloseTo(0);
    expect(target.y).toBeCloseTo(1.7);
    expect(target.z).toBeCloseTo(0.4);
  });

  it('looking up lifts the target, looking down lowers it', () => {
    const up = crosshairTarget(camera, 0, 0.6, 3);
    const down = crosshairTarget(camera, 0, -0.6, 3);
    expect(up.y).toBeGreaterThan(1.7);
    expect(down.y).toBeLessThan(1.7);
  });

  it('panning sideways swings the target sideways', () => {
    const left = crosshairTarget(camera, 0.8, 0, 3);
    const right = crosshairTarget(camera, -0.8, 0, 3);
    expect(left.x).toBeLessThan(0);
    expect(right.x).toBeGreaterThan(0);
  });

  it('clamps target height and horizontal range', () => {
    const high = crosshairTarget(vec(0, 6, 0), 0, 1.45, 8);
    expect(high.y).toBeLessThanOrEqual(4.5);
    const far = crosshairTarget(vec(0, 1.7, 0), 0, 0, 20);
    expect(Math.hypot(far.x, far.z)).toBeLessThanOrEqual(8.001);
    const low = crosshairTarget(vec(0, 0.25, 0), 0, -1.45, 8);
    expect(low.y).toBeGreaterThanOrEqual(0.03);
  });
});
