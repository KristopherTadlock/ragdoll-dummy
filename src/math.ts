/** Small plain-object vector/quaternion math. No dependencies, so the
 * physics and skeleton code can run headless in Node tests. */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export const vec = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });
export const quat = (x = 0, y = 0, z = 0, w = 1): Quat => ({ x, y, z, w });

export const vAdd = (a: Vec3, b: Vec3): Vec3 => vec(a.x + b.x, a.y + b.y, a.z + b.z);
export const vSub = (a: Vec3, b: Vec3): Vec3 => vec(a.x - b.x, a.y - b.y, a.z - b.z);
export const vScale = (a: Vec3, s: number): Vec3 => vec(a.x * s, a.y * s, a.z * s);
export const vDot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
export const vCross = (a: Vec3, b: Vec3): Vec3 =>
  vec(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
export const vLen = (a: Vec3): number => Math.hypot(a.x, a.y, a.z);
export const vNorm = (a: Vec3): Vec3 => {
  const l = vLen(a);
  return l > 0 ? vScale(a, 1 / l) : vec();
};
export const vLerp = (a: Vec3, b: Vec3, t: number): Vec3 =>
  vec(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t);
export const vIsFinite = (a: Vec3): boolean =>
  Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.z);

export const qMul = (a: Quat, b: Quat): Quat => ({
  x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
  y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
  z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
});

export const qConj = (q: Quat): Quat => quat(-q.x, -q.y, -q.z, q.w);

export const qNorm = (q: Quat): Quat => {
  const l = Math.hypot(q.x, q.y, q.z, q.w);
  return l > 0 ? quat(q.x / l, q.y / l, q.z / l, q.w / l) : quat();
};

export const qRotate = (q: Quat, v: Vec3): Vec3 => {
  const u = vec(q.x, q.y, q.z);
  const s = q.w;
  return vAdd(
    vAdd(vScale(u, 2 * vDot(u, v)), vScale(v, s * s - vDot(u, u))),
    vScale(vCross(u, v), 2 * s),
  );
};

export const qFromAxisAngle = (axis: Vec3, angleRad: number): Quat => {
  const a = vNorm(axis);
  const s = Math.sin(angleRad / 2);
  return quat(a.x * s, a.y * s, a.z * s, Math.cos(angleRad / 2));
};

/** Quaternion rotating local axes onto the given orthonormal basis columns. */
export const qFromBasis = (xAxis: Vec3, yAxis: Vec3, zAxis: Vec3): Quat => {
  const m00 = xAxis.x, m01 = yAxis.x, m02 = zAxis.x;
  const m10 = xAxis.y, m11 = yAxis.y, m12 = zAxis.y;
  const m20 = xAxis.z, m21 = yAxis.z, m22 = zAxis.z;
  const trace = m00 + m11 + m22;
  let q: Quat;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    q = quat((m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4);
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = quat(s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s);
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = quat((m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s);
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = quat((m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s);
  }
  return qNorm(q);
};

export const qSlerp = (a: Quat, b: Quat, t: number): Quat => {
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  let bb = b;
  if (dot < 0) {
    dot = -dot;
    bb = quat(-b.x, -b.y, -b.z, -b.w);
  }
  if (dot > 0.9995) {
    return qNorm(quat(
      a.x + (bb.x - a.x) * t,
      a.y + (bb.y - a.y) * t,
      a.z + (bb.z - a.z) * t,
      a.w + (bb.w - a.w) * t,
    ));
  }
  const theta = Math.acos(Math.min(1, dot));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return quat(
    a.x * wa + bb.x * wb,
    a.y * wa + bb.y * wb,
    a.z * wa + bb.z * wb,
    a.w * wa + bb.w * wb,
  );
};

/**
 * Decompose a constraint-space rotation into twist about the constraint X
 * axis plus swing. Returns angles in radians: twist, and the swing
 * rotation-vector components about Y (flexion) and Z (lateral).
 * q = qSwing * qTwist, matching Jolt's SixDOF swing-twist decomposition.
 * Note: for combined swing the flex/lateral split is the swing rotation
 * vector's components, an approximation of Jolt's pyramid-limit axes;
 * exact for pure-axis rotations.
 */
export function swingTwistAngles(qIn: Quat): { twist: number; flex: number; lateral: number } {
  const q = qNorm(qIn);
  let twist = 2 * Math.atan2(q.x, q.w);
  if (twist > Math.PI) twist -= 2 * Math.PI;
  if (twist < -Math.PI) twist += 2 * Math.PI;
  const qTwist = qNorm(quat(q.x, 0, 0, q.w));
  const qSwing = qMul(q, qConj(qTwist));
  // Rotation vector of the swing part.
  const w = Math.max(-1, Math.min(1, qSwing.w));
  const angle = 2 * Math.acos(Math.abs(w));
  const s = Math.sqrt(Math.max(0, 1 - w * w));
  if (s < 1e-6 || angle < 1e-9) {
    return { twist, flex: 0, lateral: 0 };
  }
  const sign = w < 0 ? -1 : 1;
  const scale = (angle * sign) / s;
  return { twist, flex: qSwing.y * scale, lateral: qSwing.z * scale };
}

export const deg = (rad: number): number => (rad * 180) / Math.PI;
export const rad = (degrees: number): number => (degrees * Math.PI) / 180;
